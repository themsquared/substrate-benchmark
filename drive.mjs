#!/usr/bin/env node
// Load driver: simulated users talk to N agents with a defined activity
// pattern, against either Substrate actors (kagent 1.0 A2A gateway) or the
// always-on Deployments from always-on.mjs. Every turn is a real LLM call on
// the cluster's ModelConfig (billable): always set --max-turns.
//
// Activity pattern, per agent (one simulated user each):
//   idle   ~ Exponential(mean --idle s)        between conversations
//   conversation of K turns, K ~ Geometric(mean --turns)
//   think  ~ Exponential(mean --think s)       between turns of one conversation
//   each conversation is one Session (contextId); its turns continue it
//   prompts: --long share are long-form (~200 words out), the rest one-liners
// The driver reports the share of agents with a turn in flight (time-weighted),
// which is the "concurrently active" figure the model uses.
//
//   KUBE_CONTEXT=<context> node drive.mjs --mode substrate --out data/<run> \
//     --duration 900 --idle 60 --think 15 --turns 3 --long 0.5 --max-turns 600 [--poll-actors 500]
//   KUBE_CONTEXT=<context> node drive.mjs --mode always-on --out data/<run> ...
import fs from 'node:fs';
import { kubectl, arg, flag, sleep, expMs, geom, jsonl, freePort, background, NS, round } from './lib.mjs';
import { kagent, STATE, deSuffix } from './lib/kagent.mjs';

const MODE = arg('mode');
const OUT = arg('out');
if (!['substrate', 'always-on'].includes(MODE) || !OUT) {
  console.error('usage: drive.mjs --mode substrate|always-on --out <dir> [--duration s] [--idle s] [--think s] [--turns n] [--long 0..1] [--max-turns n]');
  process.exit(2);
}
const DURATION = Number(arg('duration', 600)) * 1000;
const IDLE = Number(arg('idle', 60));
const THINK = Number(arg('think', 15));
const TURNS = Number(arg('turns', 3));
const LONG = Number(arg('long', 0.5));
const MAX_TURNS = Number(arg('max-turns', 300));
const POLL_ACTORS = Number(arg('poll-actors', 0));
const SELECTOR = arg('selector', 'scope.demo/pool=default');
const KINDS = arg('kinds', '');   // e.g. quick: every first turn is a one-liner (overrides --long)
const AON_PREFIX = arg('aon-prefix', 'aon');   // always-on Services <prefix>-<agent> (aonpy for the Python runtime)
const RUN = arg('run', `bench-${Date.now().toString(36)}`);
const USER = 'admin@kagent.dev';
fs.mkdirSync(OUT, { recursive: true });

const QUICK = [
  'In one short sentence, what is your job?',
  'Give me one tip from your specialty. One sentence.',
  'What would you check first during an incident? One sentence.',
  'One sentence: what is the most common mistake you see?',
  'Name one metric you watch and why, in one sentence.',
];
const LONG_P = [
  'Write a 10-step runbook for a failed rollout, one sentence per step.',
  'Draft a ~200-word incident postmortem for a fictional cache outage.',
  'Explain in ~200 words how you would triage rising p99 latency.',
  'List 12 things to check after a Kubernetes upgrade, one line each.',
  'Write a ~200-word briefing on how you would reduce on-call noise.',
];
const FOLLOW = [
  'Thanks. Expand on your first point in three sentences.',
  'What would you do differently in a regulated environment? Two sentences.',
  'Summarize what we discussed so far in one sentence.',
  'Give me a concrete example of that.',
];
const rand = a => a[Math.floor(Math.random() * a.length)];

const agents = (await kubectl(['get', 'agents.api.kagent.dev', '-n', NS, '-l', SELECTOR, '-o', 'json'])).items
  .filter(a => (a.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True'))
  .map(a => a.metadata.name)
  .filter(n => !arg('only') || arg('only').split(',').includes(n));   // --only a,b: drive just these agents
if (!agents.length) { console.error('no Ready agents'); process.exit(1); }

// ── transport ────────────────────────────────────────────────────────────────
let turnFn;
let kg = null;
if (MODE === 'substrate') {
  const port = await freePort();
  await background(['port-forward', '-n', NS, 'svc/kagent-controller', `${port}:8083`], /Forwarding from/);
  kg = kagent({ apiBase: `http://127.0.0.1:${port}`, user: USER });
  turnFn = async (agent, text, ctx, id) => {
    const r = await kg.converse(NS, agent, text, { id, contextId: ctx, sessionName: `bench ${RUN}` });
    return { ok: r.ok, contextId: r.contextId, tries: r.tries, error: r.error, chars: (r.text ?? '').length };
  };
} else {
  const port = await freePort();
  await background(['proxy', '--port', String(port)], /Starting to serve/);
  const base = a => `http://127.0.0.1:${port}/api/v1/namespaces/${NS}/services/${AON_PREFIX}-${a}:8080/proxy/`;
  turnFn = async (agent, text, ctx, id) => {
    const message = { kind: 'message', role: 'user', messageId: `${id}-1`, parts: [{ kind: 'text', text }], ...(ctx && { contextId: ctx }) };
    try {
      const r = await fetch(base(agent), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'message/send', params: { message } }),
        signal: AbortSignal.timeout(180_000) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.error) return { ok: false, error: (j?.error?.message ?? `HTTP ${r.status}`).slice(0, 300), tries: 1 };
      const res = j.result ?? {};
      const state = res.status?.state ?? (res.kind === 'message' ? 'completed' : '');
      const text_ = [...(res.artifacts ?? []).flatMap(x => x.parts ?? []), ...(res.parts ?? [])].map(p => p.text ?? '').join('');
      // input-required: the agent finished its turn by asking the user something
      // (its built-in ask-user tool); the Substrate path counts that as ok too
      const done_ = /completed|input-required/i.test(state);
      return { ok: done_, contextId: res.contextId, tries: 1, chars: text_.length, state,
               error: done_ ? undefined : `state ${state}: ${text_.slice(0, 200)}` };
    } catch (e) { return { ok: false, error: String(e.message).slice(0, 300), tries: 1 }; }
  };
}

// ── actor state poller (Substrate only): restore / checkpoint timings ───────
const transitions = jsonl(`${OUT}/actor-transitions.jsonl`);
const actorState = new Map();
let polling = POLL_ACTORS > 0 && MODE === 'substrate';
async function pollActors() {
  while (polling) {
    const t = Date.now();
    try {
      const inv = await kg.inventory();
      for (const x of inv.actors) {
        const id = x.metadata?.name, st = STATE[x.status?.state] ?? 'Unknown';
        const prev = actorState.get(id);
        if (prev !== st) {
          actorState.set(id, st);
          transitions.write({ t, actor: id, template: deSuffix(x.actor_template?.name), from: prev ?? null, to: st,
                              workerPod: x.status?.worker_assignment?.worker_pod ?? null });
        }
      }
      if (inv.workers) transitions.write({ t, kind: 'workers', n: inv.workers.length });
    } catch (e) { transitions.write({ t, kind: 'error', error: String(e.message).slice(0, 200) }); }
    const wait = POLL_ACTORS - (Date.now() - t);
    if (wait > 0) await sleep(wait);
  }
}

// ── simulated users ──────────────────────────────────────────────────────────
const turns = jsonl(`${OUT}/turns.jsonl`);
let started = 0, done = 0, failed = 0, inFlight = 0;
const t0 = Date.now(), end = t0 + DURATION;
let busyIntegral = 0, lastT = t0;   // agent-seconds with a turn in flight
const tick = () => { const now = Date.now(); busyIntegral += inFlight * (now - lastT) / 1000; lastT = now; };
let stop = false;
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop = true; console.log('stopping: no new turns'); });
const canStart = () => !stop && Date.now() < end && started < MAX_TURNS;
// sleep, but never past the end of the run (or a stop)
async function nap(ms) { const until = Math.min(Date.now() + ms, end); while (!stop && Date.now() < until) await sleep(Math.min(1000, until - Date.now())); }

async function user(agent, idx) {
  // start at a random point of an idle gap so agents do not begin in lockstep
  await nap(Math.random() * expMs(IDLE));
  let conv = 0;
  while (canStart()) {
    conv++;
    const k = geom(TURNS);
    let ctx;
    for (let i = 1; i <= k && canStart(); i++) {
      const kind = i > 1 ? 'follow' : KINDS ? KINDS : Math.random() < LONG ? 'long' : 'quick';
      const text = kind === 'follow' ? rand(FOLLOW) : kind === 'long' ? rand(LONG_P) : rand(QUICK);
      const id = `${RUN}-${idx}-${conv}-${i}-${Math.random().toString(36).slice(2, 6)}`;
      started++; tick(); inFlight++;
      const ts = Date.now();
      const r = await turnFn(agent, text, ctx, id);
      tick(); inFlight--;
      const ms = Date.now() - ts;
      if (r.ok) done++; else failed++;
      if (r.contextId) ctx = r.contextId;
      turns.write({ mode: MODE, run: RUN, agent, conv, turn: i, kind, t0: ts, t1: ts + ms, ms, ok: r.ok,
                    tries: r.tries, contextId: r.contextId ?? null, chars: r.chars ?? 0, error: r.error ?? null });
      if (!r.ok) console.log(`✗ ${agent} conv ${conv} turn ${i} (${(ms / 1000).toFixed(1)} s): ${r.error}`);
      if (i < k) await nap(expMs(THINK));
    }
    await nap(expMs(IDLE));
  }
}

const meta = { mode: MODE, run: RUN, agents, aonPrefix: MODE === 'always-on' ? AON_PREFIX : null, idleMeanS: IDLE, thinkMeanS: THINK, turnsMean: TURNS, longShare: LONG,
               durationS: DURATION / 1000, maxTurns: MAX_TURNS, pollActorsMs: POLL_ACTORS, startedAt: new Date(t0).toISOString(),
               context: process.env.KUBE_CONTEXT };
fs.writeFileSync(`${OUT}/drive-meta.json`, JSON.stringify(meta, null, 1));
console.log(`${MODE}: ${agents.length} agents, idle ${IDLE}s, think ${THINK}s, ${TURNS} turns/conv, ${Math.round(LONG * 100)}% long, ` +
            `${DURATION / 1000}s, max ${MAX_TURNS} turns → ${OUT}`);
const poller = polling ? pollActors() : null;
const progress = setInterval(() => { tick();
  console.log(`[${Math.round((Date.now() - t0) / 1000)}s] started ${started} ok ${done} failed ${failed} in flight ${inFlight}` +
              ` active share so far ${round(100 * busyIntegral / ((Date.now() - t0) / 1000) / agents.length)}%`); }, 30_000);
await Promise.all(agents.map((a, i) => user(a, i)));
tick();
clearInterval(progress);
polling = false; await poller;
const elapsed = (Date.now() - t0) / 1000;
const summary = { ...meta, endedAt: new Date().toISOString(), elapsedS: round(elapsed), turnsStarted: started, ok: done, failed,
                  meanInFlight: round(busyIntegral / elapsed, 3), activeShare: round(busyIntegral / elapsed / agents.length, 4) };
fs.writeFileSync(`${OUT}/drive-summary.json`, JSON.stringify(summary, null, 1));
await turns.end(); await transitions.end();
console.log(JSON.stringify(summary));
process.exit(0);
