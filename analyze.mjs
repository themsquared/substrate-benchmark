#!/usr/bin/env node
// Turn one run directory (drive.mjs + sample.mjs output) into measured numbers.
//
//   node analyze.mjs data/<run>            # prints and writes <run>/measured.json
//
// What it computes:
//   turns      latency percentiles, failures, retries (a retry = the pool was full)
//   activity   share of agents with a turn in flight (time-weighted, from turns.jsonl)
//   always-on  per agent pod: CPU / memory while idle (no turn for that agent in the
//              sample's window) and while active (a turn in flight), requests/limits
//   substrate  per worker pod: CPU / memory by number of actors on it, so the
//              per-actor increment and the empty-worker cost fall out; restore and
//              checkpoint durations from the actor state poller; control plane use
import fs from 'node:fs';
import { readJsonl, pct, mean, round } from './lib.mjs';

const dir = process.argv[2];
if (!dir || !fs.existsSync(`${dir}/drive-meta.json`)) { console.error('usage: analyze.mjs <run dir>'); process.exit(2); }
const meta = JSON.parse(fs.readFileSync(`${dir}/drive-meta.json`, 'utf8'));
const summary = fs.existsSync(`${dir}/drive-summary.json`) ? JSON.parse(fs.readFileSync(`${dir}/drive-summary.json`, 'utf8')) : {};
// a turn that ended input-required (the agent asked the user a question) is a
// finished turn; drive.mjs counts it as ok since run 04, older runs are fixed here
const turns = readJsonl(`${dir}/turns.jsonl`).map(t => (!t.ok && /input-required/.test(t.error ?? '') ? { ...t, ok: true, inputRequired: true, error: null } : t));
const samples = readJsonl(`${dir}/samples.jsonl`).filter(s => s.kind !== 'node');
const nodeSamples = readJsonl(`${dir}/samples.jsonl`).filter(s => s.kind === 'node');
const specs = readJsonl(`${dir}/pod-specs.jsonl`);
const trans = readJsonl(`${dir}/actor-transitions.jsonl`);
const specOf = new Map(specs.map(s => [`${s.ns}/${s.pod}`, s]));
const stats = xs => xs.length ? { n: xs.length, mean: round(mean(xs)), p50: round(pct(xs, 50)), p95: round(pct(xs, 95)), max: round(Math.max(...xs)) } : null;

// Only samples inside the drive window (plus the sampler's own warm-up excluded)
const tStart = Date.parse(meta.startedAt), tEnd = summary.endedAt ? Date.parse(summary.endedAt) : Infinity;
const inRun = s => s.t >= tStart && s.t <= tEnd;

const ok = turns.filter(t => t.ok), bad = turns.filter(t => !t.ok);
const out = {
  run: meta.run, mode: meta.mode, dir, agents: meta.agents.length, pattern: {
    idleMeanS: meta.idleMeanS, thinkMeanS: meta.thinkMeanS, turnsMean: meta.turnsMean, longShare: meta.longShare },
  elapsedS: summary.elapsedS, activeShare: summary.activeShare, meanInFlight: summary.meanInFlight,
  turns: { total: turns.length, ok: ok.length, failed: bad.length, inputRequired: turns.filter(t => t.inputRequired).length,
    latencyMs: stats(ok.map(t => t.ms)), retried: turns.filter(t => (t.tries ?? 1) > 1).length,
    byKind: Object.fromEntries(['quick', 'long', 'follow'].map(k => [k, stats(ok.filter(t => t.kind === k).map(t => t.ms))])),
    errors: [...new Set(bad.map(t => String(t.error).slice(0, 120)))].slice(0, 10) },
};
// peak concurrency seen by the driver (turns overlapping), per second
{
  const ev = turns.flatMap(t => [[t.t0, 1], [t.t1, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let c = 0, peak = 0; for (const [, d] of ev) { c += d; peak = Math.max(peak, c); }
  out.turns.peakInFlight = peak;
}

const podsBy = pred => [...new Set(samples.filter(s => inRun(s) && pred(s)).map(s => `${s.ns}/${s.pod}`))];
const series = key => samples.filter(s => inRun(s) && `${s.ns}/${s.pod}` === key);
const specSum = keys => keys.reduce((a, k) => { const s = specOf.get(k) ?? {}; return {
  reqCpuM: a.reqCpuM + (s.reqCpuM ?? 0), reqMemMi: a.reqMemMi + (s.reqMemMi ?? 0),
  limCpuM: a.limCpuM + (s.limCpuM ?? 0), limMemMi: a.limMemMi + (s.limMemMi ?? 0) }; }, { reqCpuM: 0, reqMemMi: 0, limCpuM: 0, limMemMi: 0 });
// CPU-seconds a set of pods burned over the run (sum of rate × sample spacing)
function cpuSeconds(keys) {
  const byT = new Map();
  for (const s of samples) if (inRun(s) && keys.includes(`${s.ns}/${s.pod}`)) byT.set(s.t, (byT.get(s.t) ?? 0) + s.cpuM);
  const ts = [...byT.keys()].sort((a, b) => a - b);
  let cs = 0;
  for (let i = 1; i < ts.length; i++) cs += byT.get(ts[i]) / 1000 * (ts[i] - ts[i - 1]) / 1000;
  return { cpuSeconds: round(cs, 1), windowS: ts.length > 1 ? round((ts.at(-1) - ts[0]) / 1000) : 0 };
}
// mean over time of the SUM over a set of pods
function groupUse(keys) {
  const byT = new Map();
  for (const s of samples) if (inRun(s) && keys.includes(`${s.ns}/${s.pod}`)) {
    const e = byT.get(s.t) ?? { cpu: 0, mem: 0 }; e.cpu += s.cpuM; e.mem += s.wsMi; byT.set(s.t, e);
  }
  const v = [...byT.values()];
  return { samples: v.length, cpuM: stats(v.map(x => x.cpu)), wsMi: stats(v.map(x => x.mem)) };
}

// control plane pieces (the same in both modes, unless noted)
const ateSys = podsBy(s => s.ns === 'ate-system');
const atelet = ateSys.filter(k => /\/atelet-/.test(k));
const ateCP = ateSys.filter(k => !/\/atelet-|bucket-init/.test(k));
out.substrateControlPlane = { pods: ateCP.map(k => k.split('/')[1]), spec: specSum(ateCP), use: groupUse(ateCP), cpu: cpuSeconds(ateCP) };
out.substrateDaemonSet = { pods: atelet.map(k => k.split('/')[1]), spec: specSum(atelet), use: groupUse(atelet), cpu: cpuSeconds(atelet) };
const kagentCP = podsBy(s => s.ns === 'kagent' && /kagent-controller|kagent-postgresql|kagent-ui/.test(s.pod));
out.kagentControlPlane = { pods: kagentCP.map(k => k.split('/')[1]), spec: specSum(kagentCP), use: groupUse(kagentCP), cpu: cpuSeconds(kagentCP) };
// per component (pod name without its ReplicaSet/pod hash): where the control-plane CPU goes
{
  const comp = k => k.replace(/-[a-z0-9]{8,10}-[a-z0-9]{5}$/, '').replace(/-[a-z0-9]{5}$/, '').replace(/-\d+$/, '');
  const groups = new Map();
  for (const k of [...ateCP, ...atelet, ...kagentCP]) { const c = comp(k); groups.set(c, [...(groups.get(c) ?? []), k]); }
  out.components = Object.fromEntries([...groups].map(([c, keys]) => { const u = groupUse(keys), cs = cpuSeconds(keys);
    return [c, { pods: keys.length, cpuMMean: u.cpuM.mean, wsMiMean: u.wsMi.mean, cpuSeconds: cs.cpuSeconds,
      cpuSecondsPerTurn: turns.length ? round(cs.cpuSeconds / turns.length, 3) : null }]; }).sort((a, b) => b[1].cpuSeconds - a[1].cpuSeconds));
}
if (nodeSamples.length) out.node = { cpuM: stats(nodeSamples.filter(inRun).map(s => s.cpuM)), wsMi: stats(nodeSamples.filter(inRun).map(s => s.wsMi)) };

// always-on pods: in an always-on run they carry the load; in a Substrate or idle
// run they sit idle the whole time (no turns go to them), which is the idle number
// One block per always-on runtime (bench/runtime label: go, python); only the
// set the driver talked to (meta.aonPrefix) gets turns, the other sits idle.
const runtimeOf = key => specOf.get(key)?.labels?.['bench/runtime'] ?? 'go';
const aonAll = podsBy(s => s.ns === 'kagent' && /^aon(py)?-/.test(s.pod) && !/task-stub/.test(s.pod));
out.alwaysOnByRuntime = {};
for (const rt of [...new Set(aonAll.map(runtimeOf))]) {
  const aon = aonAll.filter(k => runtimeOf(k) === rt);
  const driven = meta.mode === 'always-on' && aon.some(k => k.split('/')[1].startsWith(`${meta.aonPrefix ?? 'aon'}-`));
  // a sample's CPU is a rate over roughly the previous 10-15 s: call a sample
  // "active" if a turn of that pod's agent was in flight in [t-15s, t], "idle" if
  // none was in [t-60s, t] (so memory has settled after a turn too)
  const byAgent = new Map();
  for (const t of (driven ? turns : [])) { const a = byAgent.get(t.agent) ?? []; a.push(t); byAgent.set(t.agent, a); }
  const idleCpu = [], idleMem = [], actCpu = [], actMem = [], perPodIdleMem = [];
  for (const key of aon) {
    const agent = specOf.get(key)?.labels?.['bench/agent'] ?? key.split('/')[1].replace(/^aon-/, '').replace(/-[a-z0-9]+-[a-z0-9]+$/, '');
    const ts = byAgent.get(agent) ?? [];
    const podIdle = [];
    for (const s of series(key)) {
      const active = ts.some(t => t.t0 <= s.t && t.t1 >= s.t - 15_000);
      const recent = ts.some(t => t.t0 <= s.t && t.t1 >= s.t - 60_000);
      if (active) { actCpu.push(s.cpuM); actMem.push(s.wsMi); }
      else if (!recent) { idleCpu.push(s.cpuM); idleMem.push(s.wsMi); podIdle.push(s.wsMi); }
    }
    if (podIdle.length) perPodIdleMem.push(mean(podIdle));
  }
  const firstSpec = specOf.get(aon[0]) ?? {};
  const block = { runtime: rt, driven, pods: aon.length, perPodSpec: { reqCpuM: firstSpec.reqCpuM, reqMemMi: firstSpec.reqMemMi, limCpuM: firstSpec.limCpuM, limMemMi: firstSpec.limMemMi,
                   image: firstSpec.containers?.[0]?.image },
    idle: { cpuM: stats(idleCpu), wsMi: stats(idleMem), perPodMeanWsMi: stats(perPodIdleMem) },
    active: { cpuM: stats(actCpu), wsMi: stats(actMem) },
    allPods: groupUse(aon), cpu: cpuSeconds(aon),
    cpuSecondsPerTurn: driven && turns.length ? round(cpuSeconds(aon).cpuSeconds / turns.length, 3) : null };
  out.alwaysOnByRuntime[rt] = block;
  if (driven || (!out.alwaysOn && rt === 'go')) out.alwaysOn = block;
}

if (meta.mode === 'substrate' || meta.mode === 'idle') {
  const POOL = process.argv[3] || 'kagent-default';   // the pool the driven agents run on
  const workers = podsBy(s => s.ns === 'kagent' && specOf.get(`${s.ns}/${s.pod}`)?.labels?.['ate.dev/worker-pool'] === POOL);
  // actors on each worker over time, from the state poller
  const onWorker = new Map();   // actor -> {pod, state}
  const timeline = [];          // [t, Map(pod -> running count)]
  const restore = [], checkpoint = [], held = [];
  const enter = new Map();
  for (const e of trans) {
    if (!e.actor) continue;
    const prev = onWorker.get(e.actor);
    onWorker.set(e.actor, { pod: e.workerPod, state: e.to });
    if (e.to === 'Resuming') enter.set(e.actor, { resume: e.t });
    if (e.to === 'Running' && enter.get(e.actor)?.resume && prev?.state === 'Resuming') { restore.push(e.t - enter.get(e.actor).resume); enter.get(e.actor).run = e.t; }
    if (e.to === 'Suspending') { const x = enter.get(e.actor) ?? {}; x.suspend = e.t; enter.set(e.actor, x); }
    if (e.to === 'Suspended' && prev?.state === 'Suspending' && enter.get(e.actor)?.suspend) {
      checkpoint.push(e.t - enter.get(e.actor).suspend);
      if (enter.get(e.actor).resume) held.push(e.t - enter.get(e.actor).resume);
      enter.delete(e.actor);
    }
    const counts = new Map();
    for (const v of onWorker.values()) if (v.pod && ['Resuming', 'Running', 'Suspending'].includes(v.state)) counts.set(v.pod, (counts.get(v.pod) ?? 0) + 1);
    timeline.push([e.t, counts]);
  }
  const countAt = (pod, t) => { let c = 0; for (const [tt, m] of timeline) { if (tt > t) break; c = m.get(pod) ?? 0; } return c; };
  // max actors on the pod across the sample's ~15 s CPU window
  const maxIn = (pod, t) => { let c = countAt(pod, t - 15_000); for (const [tt, m] of timeline) { if (tt < t - 15_000) continue; if (tt > t) break; c = Math.max(c, m.get(pod) ?? 0); } return c; };
  const byCount = {}, perPod = {};
  for (const key of workers) {
    const pod = key.split('/')[1];
    const mine = (perPod[pod] = {});
    for (const s of series(key)) {
      const c = trans.length ? maxIn(pod, s.t) : null;
      const k = c == null ? 'unknown' : String(c);
      (byCount[k] ??= { cpu: [], mem: [] }); byCount[k].cpu.push(s.cpuM); byCount[k].mem.push(s.wsMi);
      (mine[k] ??= { cpu: [], mem: [], rss: [] }); mine[k].cpu.push(s.cpuM); mine[k].mem.push(s.wsMi); mine[k].rss.push(s.rssMi);
    }
  }
  // gVisor keeps guest memory in a memfd: it shows in the working set, not RSS,
  // and a worker can hold it for a while after its actors leave. Per pod, so a
  // worker that kept memory from earlier runs does not blur the others.
  const perPodOut = Object.fromEntries(Object.entries(perPod).map(([pod, m]) => [pod, Object.fromEntries(Object.entries(m).sort()
    .map(([k, v]) => [k, { n: v.cpu.length, cpuMp50: round(pct(v.cpu, 50)), wsMiP50: round(pct(v.mem, 50)), wsMiP95: round(pct(v.mem, 95)), wsMiMax: round(Math.max(...v.mem)), rssMiP50: round(pct(v.rss, 50)) }]))]));
  const firstSpec = specOf.get(workers[0]) ?? {};
  out.substrate = { pool: POOL, workerPods: workers.map(k => k.split('/')[1]),
    perWorkerSpec: { reqCpuM: firstSpec.reqCpuM, reqMemMi: firstSpec.reqMemMi, limCpuM: firstSpec.limCpuM, limMemMi: firstSpec.limMemMi,
                     runtimeClass: firstSpec.runtimeClass, image: firstSpec.containers?.[0]?.image },
    workerUseByActorsOnIt: Object.fromEntries(Object.entries(byCount).sort().map(([k, v]) => [k, { cpuM: stats(v.cpu), wsMi: stats(v.mem) }])),
    workerUseByPod: perPodOut,
    allWorkers: groupUse(workers), cpu: cpuSeconds(workers),
    cpuSecondsPerTurn: turns.length ? round(cpuSeconds(workers).cpuSeconds / turns.length, 3) : null,
    restoreMs: stats(restore), checkpointMs: stats(checkpoint), onWorkerPerTurnMs: stats(held),
    pollerIntervalMs: meta.pollActorsMs,
    workerCountSeen: stats(trans.filter(e => e.kind === 'workers').map(e => e.n)) };
}

// ── Substrate's own histograms: prom-after minus prom-before ────────────────
function parseProm(file) {
  const m = new Map(); let pod = '';
  if (!fs.existsSync(file)) return null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.startsWith('# POD ')) { pod = line.slice(6).split(' ')[0]; continue; }
    const r = line.match(/^([a-zA-Z_:][\w:]*)(\{(.*)\})?\s+(\S+)$/);
    if (!r) continue;
    const labels = Object.fromEntries([...(r[3] ?? '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map(x => [x[1], x[2]]));
    m.set(`${pod}|${line.slice(0, line.lastIndexOf(' '))}`, { pod, name: r[1], labels, value: Number(r[4]) });
  }
  return m;
}
function histDelta(before, after, family, groupBy) {
  const groups = {};
  for (const [k, a] of after) {
    if (!a.name.startsWith(family + '_')) continue;
    const suffix = a.name.slice(family.length + 1);
    if (!['bucket', 'sum', 'count'].includes(suffix)) continue;
    const b = before.get(k)?.value ?? 0;
    const d = a.value >= b ? a.value - b : a.value;   // a counter reset (pod restart) counts from 0
    const g = groupBy(a.labels);
    if (g == null) continue;
    const e = (groups[g] ??= { count: 0, sum: 0, buckets: {} });
    if (suffix === 'count') e.count += d;
    else if (suffix === 'sum') e.sum += d;
    else e.buckets[a.labels.le] = (e.buckets[a.labels.le] ?? 0) + d;
  }
  const q = (e, p) => {
    const bs = Object.entries(e.buckets).map(([le, c]) => [le === '+Inf' ? Infinity : Number(le), c]).sort((x, y) => x[0] - y[0]);
    const target = p * e.count; let prevLe = 0, prevC = 0;
    for (const [le, c] of bs) {
      if (c >= target) return le === Infinity ? prevLe : prevLe + (le - prevLe) * (c > prevC ? (target - prevC) / (c - prevC) : 0);
      prevLe = le; prevC = c;
    }
    return null;
  };
  return Object.fromEntries(Object.entries(groups).filter(([, e]) => e.count > 0).map(([g, e]) =>
    [g, { count: e.count, meanS: round(e.sum / e.count, 3), p50S: round(q(e, 0.5), 3), p95S: round(q(e, 0.95), 3), p99S: round(q(e, 0.99), 3) }]));
}
{
  const before = parseProm(`${dir}/prom-before.txt`), after = parseProm(`${dir}/prom-after.txt`);
  if (before && after) {
    out.substrateHistograms = {
      note: 'histogram deltas over the run (after minus before); quantiles interpolated inside Prometheus buckets',
      lifecycle: histDelta(before, after, 'ate_actor_lifecycle_operation_duration_seconds',
        l => `${l.ate_actor_operation_name}${l.error_type ? ' error=' + l.error_type : ''}`),
      scheduler: histDelta(before, after, 'ate_scheduler_assignment_duration_seconds', l => l.ate_scheduler_outcome ?? 'all'),
      restorePhases: histDelta(before, after, 'ate_actor_restore_duration_seconds', l => l.ate_snapshot_phase ?? l.ate_restore_phase ?? 'all'),
      checkpointPhases: histDelta(before, after, 'ate_actor_checkpoint_duration_seconds', l => l.ate_snapshot_phase ?? 'all'),
      routerRoute: histDelta(before, after, 'agentgateway_atenet_router_route_duration_seconds',
        l => `${l.ate_router_outcome ?? ''} resume=${l.ate_router_resume ?? ''}`),
    };
    // snapshot files written per checkpoint (uncompressed allocated bytes), by file
    const snap = histDelta(before, after, 'atelet_snapshot_size_bytes', l => l.file_name ?? 'all');
    const ckpts = out.substrateHistograms.checkpointPhases.total?.count ?? 0;
    out.substrateHistograms.snapshotFilesKiB = Object.fromEntries(Object.entries(snap).map(([f, e]) =>
      [f, { count: e.count, meanKiB: round(e.meanS / 1024, 1) }]));
    const totalBytes = Object.values(snap).reduce((a, e) => a + e.meanS * e.count, 0);
    out.substrateHistograms.snapshotBytesPerCheckpointKiB = ckpts ? round(totalBytes / ckpts / 1024, 1) : null;
  }
}

fs.writeFileSync(`${dir}/measured.json`, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
