#!/usr/bin/env node
// Write the "measured" block of model-inputs.json from analyzed runs, so
// every measured model input points at the run and the field it came from.
//
//   node fill-inputs.mjs --idle 01-idle --substrate 02-substrate-p1-w3,04-substrate-p2-w3 --always-on 03-alwayson-p1,05-alwayson-p2 \
//     [--always-on-python 06-alwayson-python-p2] [--baseline 03-alwayson-p1,05-alwayson-p2,...]
//
// Pools several runs of a mode by turn-weighted averages.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arg, round } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = r => JSON.parse(fs.readFileSync(path.join(here, 'data', r, 'measured.json'), 'utf8'));
const idle = load(arg('idle'));
const subs = arg('substrate').split(',').map(r => ({ r, m: load(r) }));
const aons = arg('always-on').split(',').map(r => ({ r, m: load(r) }));
const pys = arg('always-on-python', '') ? arg('always-on-python').split(',').map(r => ({ r, m: load(r) })) : [];
const file = path.join(here, 'model-inputs.json');
const D = JSON.parse(fs.readFileSync(file, 'utf8'));

const wavg = (xs, f, w) => { let a = 0, b = 0; for (const x of xs) { const ww = w(x); a += f(x) * ww; b += ww; } return b ? a / b : null; };
const turnsOf = x => x.m.turns.ok;
const names = xs => xs.map(x => x.r).join(', ');
const meas = (value, source) => ({ value: round(value, 3), kind: 'measured', source });

// per-turn CPU-seconds above the group's idle rate
const perTurnAboveIdle = (x, grp, idleCpuM) => {
  const g = x.m[grp];
  return (g.cpu.cpuSeconds - idleCpuM / 1000 * g.cpu.windowS) / x.m.turns.ok;
};
// Idle CPU of the shared components: --baseline runs (no Substrate turns: the
// always-on runs, same host and hour) if given, else the --idle run. 01-idle
// ran minutes after a controller restart and reads about 3× higher.
const base = arg('baseline', '') ? arg('baseline').split(',').map(r => ({ r, m: load(r) })) : [{ r: arg('idle'), m: idle }];
const winOf = g => x => x.m[g].cpu.windowS;
const cpIdle = wavg(base, x => x.m.substrateControlPlane.use.cpuM.mean, winOf('substrateControlPlane'));
const dsIdle = wavg(base, x => x.m.substrateDaemonSet.use.cpuM.mean, winOf('substrateDaemonSet'));
const kIdle = wavg(base, x => x.m.kagentControlPlane.use.cpuM.mean, winOf('kagentControlPlane'));

// empty worker: fresh workers in the idle run (memory p50 over the run), CPU mean
const idleWorkers = Object.values(idle.substrate.workerUseByPod ?? {}).map(p => p.unknown ?? p['0']).filter(Boolean);
// an active actor's memory: per pod, worker working set p95 with 1 actor minus the same pod's p50 with 0
const incs = [];
for (const x of subs) for (const [pod, by] of Object.entries(x.m.substrate.workerUseByPod)) {
  if (by['0'] && by['1']) incs.push({ run: x.r, pod, inc: by['1'].wsMiP95 - by['0'].wsMiP50 });
  if (by['0'] && by['2']) incs.push({ run: x.r, pod, inc: (by['2'].wsMiMax - by['0'].wsMiP50) / 2 });
}
const meanTurnS = wavg(subs, x => x.m.turns.latencyMs.mean / 1000, turnsOf);
const workerCpuPerTurn = wavg(subs, x => x.m.substrate.cpuSecondsPerTurn, turnsOf);

D.measured = {
  _baseline: `idle CPU of control plane, atelet and kagent from ${names(base)}`,
  _doc: `written by fill-inputs.mjs from data: idle ${arg('idle')}; substrate ${names(subs)}; always-on ${names(aons)}${pys.length ? `; always-on Python ${names(pys)}` : ''}`,
  aonIdleCpuM: meas(wavg(aons, x => x.m.alwaysOn.idle.cpuM.mean, x => x.m.alwaysOn.idle.cpuM.n), `always-on pods with no turn in the last 60 s, mean (alwaysOn.idle.cpuM, ${names(aons)})`),
  aonIdleMemMi: meas(wavg(aons, x => x.m.alwaysOn.idle.wsMi.mean, x => x.m.alwaysOn.idle.wsMi.n), `always-on pod working set with no turn in the last 60 s, after sessions accumulated (alwaysOn.idle.wsMi, ${names(aons)})`),
  aonActiveMemMi: meas(wavg(aons, x => x.m.alwaysOn.active.wsMi.p95, x => x.m.alwaysOn.active.wsMi.n), `always-on pod working set while a turn is in flight, p95 (alwaysOn.active.wsMi, ${names(aons)})`),
  aonCpuSecondsPerTurn: meas(wavg(aons, x => perTurnAboveIdle(x, 'alwaysOn', x.m.alwaysOn.idle.cpuM.mean * x.m.alwaysOn.pods), turnsOf), `CPU-seconds the agent pods burned per turn above their idle rate (alwaysOn.cpu, ${names(aons)})`),
  workerEmptyCpuM: meas(idleWorkers.length ? idleWorkers.reduce((a, p) => a + p.cpuMp50, 0) / idleWorkers.length : 1, `worker pod with no actor, p50 (${arg('idle')} substrate.workerUseByPod)`),
  workerEmptyMemMi: meas(idleWorkers.length ? idleWorkers.reduce((a, p) => a + p.wsMiP50, 0) / idleWorkers.length : 0, `worker pod working set with no actor, p50 (${arg('idle')}); a worker that ran actors can keep 150+ MiB of gVisor memory afterwards`),
  actorActiveMemMi: meas(Math.max(...incs.map(i => i.inc)), `largest per-actor increase of a worker's working set (p95 with 1 actor minus p50 with 0, or max with 2 halved), over ${incs.length} pod observations in ${names(subs)}`),
  workerCpuSecondsPerTurn: meas(workerCpuPerTurn, `worker pod CPU-seconds per turn, restore + run + checkpoint inside gVisor (substrate.cpuSecondsPerTurn, ${names(subs)})`),
  substrateMeanTurnS: meas(meanTurnS, `mean turn latency on Substrate (turns.latencyMs.mean, ${names(subs)})`),
  actorActiveCpuM: meas(workerCpuPerTurn / meanTurnS * 1000, 'workerCpuSecondsPerTurn ÷ substrateMeanTurnS: average CPU of a worker slot while it holds an actor'),
  cpIdleCpuM: meas(cpIdle, `Substrate control plane (ate-system minus atelet), mean with no Substrate turns (${names(base)})`),
  cpIdleMemMi: meas(wavg(subs, x => x.m.substrateControlPlane.use.wsMi.mean, turnsOf), `Substrate control plane working set under load, mean (${names(subs)})`),
  cpCpuSecondsPerTurn: meas(wavg(subs, x => perTurnAboveIdle(x, 'substrateControlPlane', cpIdle), turnsOf), `Substrate control plane CPU-seconds per turn above its idle rate (${names(subs)}; idle from ${names(base)})`),
  ateletIdleCpuM: meas(dsIdle, `atelet DaemonSet pod, mean with no Substrate turns (${names(base)})`),
  ateletMemMi: meas(wavg(subs, x => x.m.substrateDaemonSet.use.wsMi.mean, turnsOf), `atelet working set under load, mean (${names(subs)})`),
  ateletCpuSecondsPerTurn: meas(wavg(subs, x => perTurnAboveIdle(x, 'substrateDaemonSet', dsIdle), turnsOf), `atelet CPU-seconds per turn above its idle rate (${names(subs)}; idle from ${names(base)})`),
  kagentControllerCpuSecondsPerTurnSubstrate: meas(wavg(subs, x => perTurnAboveIdle(x, 'kagentControlPlane', kIdle), turnsOf),
    `kagent controller + postgres + UI CPU-seconds per turn on the Substrate path (A2A gateway, sessions, tasks); reported, not in either model total (${names(subs)})`),
};
if (pys.length) Object.assign(D.measured, {
  aonPyIdleCpuM: meas(wavg(pys, x => x.m.alwaysOn.idle.cpuM.mean, x => x.m.alwaysOn.idle.cpuM.n), `Python runtime (kagent 0.10.5 app image): pods with no turn in the last 60 s, mean (alwaysOn.idle.cpuM, ${names(pys)})`),
  aonPyIdleMemMi: meas(wavg(pys, x => x.m.alwaysOn.idle.wsMi.mean, x => x.m.alwaysOn.idle.wsMi.n), `Python runtime: pod working set with no turn in the last 60 s (alwaysOn.idle.wsMi, ${names(pys)})`),
  aonPyActiveMemMi: meas(wavg(pys, x => x.m.alwaysOn.active.wsMi.p95, x => x.m.alwaysOn.active.wsMi.n), `Python runtime: pod working set while a turn is in flight, p95 (alwaysOn.active.wsMi, ${names(pys)})`),
  aonPyCpuSecondsPerTurn: meas(wavg(pys, x => perTurnAboveIdle(x, 'alwaysOn', x.m.alwaysOn.idle.cpuM.mean * x.m.alwaysOn.pods), turnsOf), `Python runtime: CPU-seconds per turn above the idle rate (alwaysOn.cpu, ${names(pys)})`),
});
D.substrateFixed = {
  controlPlaneRequestCpuM: { value: idle.substrateControlPlane.spec.reqCpuM, kind: 'config', source: `sum of ate-system pod requests except atelet: ${idle.substrateControlPlane.pods.map(p => p.replace(/-[a-z0-9]+-[a-z0-9]+$/, '')).join(', ')} (${arg('idle')} pod-specs)` },
  controlPlaneRequestMemMi: { value: idle.substrateControlPlane.spec.reqMemMi, kind: 'config', source: 'same pods' },
  ateletRequestCpuM: { value: idle.substrateDaemonSet.spec.reqCpuM, kind: 'config', source: 'atelet DaemonSet pod requests (substrate-atelet 1.0.0 chart)' },
  ateletRequestMemMi: { value: idle.substrateDaemonSet.spec.reqMemMi, kind: 'config', source: 'atelet DaemonSet pod requests' },
  workerReserveMemMi: D.substrateFixed?.workerReserveMemMi ?? { value: 64, kind: 'config', source: 'the worker keeps 64 MiB for itself when it reports capacity (Substrate 1.0 worker capacity is its pod limits minus 64 MiB: limits 2 CPU / 2304Mi gave 2 slots of 1 CPU / 1Gi on the measured cluster)' },
};
fs.writeFileSync(file, JSON.stringify(D, null, 1) + '\n');
console.log(JSON.stringify({ measured: Object.fromEntries(Object.entries(D.measured).filter(([k]) => !k.startsWith('_')).map(([k, x]) => [k, x.value])), substrateFixed: Object.fromEntries(Object.entries(D.substrateFixed).map(([k, x]) => [k, x.value])), incs }, null, 1));
