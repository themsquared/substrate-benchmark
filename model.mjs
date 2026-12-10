#!/usr/bin/env node
// Pods vs Substrate at scale: what N agents reserve as always-on Deployments
// and as Substrate actors, and how many nodes each needs. No dependencies.
//
// Inputs come from model-inputs.json: measured values from data
// (marked "measured" there), config read from the charts, and stated
// assumptions. A sizing profile sets the requests/limits on both sides; any
// flag overrides any profile value. Plug in your own:
//
//   node model.mjs                                    # every profile, the default scenarios
//   node model.mjs --profile same-size --active 0.05,0.15,0.30
//   node model.mjs --agents 1000 --nodes 100 --node-cpu 16 --node-mem 64Gi \
//        --aon-cpu 500m --aon-mem 1Gi --aon-cpu-limit 1 --aon-mem-limit 1Gi \
//        --actor-cpu 500m --actor-mem 1Gi --worker-cpu-limit 4 --worker-mem-limit 8Gi \
//        --active 0.15
//   node model.mjs --profile same-size --turns-per-hour 6,30,120   # activity as turns per agent per hour
//   node model.mjs --markdown                         # the tables in REPORT.md
//   node model.mjs --json
//
// Formulas:
//   always-on reserved   = N × (per-agent request)
//   C (actors to size)   = ceil(N·a + z·sqrt(N·a·(1−a)))        a = share concurrently active, z = 2.326 (p99)
//   slots per worker     = min( floor(worker CPU limit / actor CPU), floor((worker memory limit − reserve) / actor memory) )
//   W (worker pods)      = ceil(C / slots per worker)
//   Substrate reserved   = W × worker request + control plane requests + DaemonSet nodes × atelet requests
//   nodes                = max( ceil(CPU / (node CPU × fill)), ceil(memory / (node memory × fill)), ceil(pods / max pods per node) )
//   turn rate            = N·a / mean turn time (s)
//   modeled use, always-on = (Go and, when measured, Python runtime) CPU: N × idle + turn rate × CPU-s per turn;  memory: N × idle + N·a × (active − idle)
//   nodes for use        = the nodes formula on modeled use instead of requests (what you need if requests were set to real use)
//   modeled use, Substrate = CPU: W × empty worker + control plane idle + atelet idle × DaemonSet nodes
//                                 + turn rate × (worker + control plane + atelet CPU-s per turn)
//                            memory: W × empty worker + N·a × per-active-actor + control plane + atelet × DaemonSet nodes
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arg, flag, cpuMillis, memMi } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const D = JSON.parse(fs.readFileSync(arg('inputs', path.join(here, 'model-inputs.json')), 'utf8'));
const v = x => (x && typeof x === 'object' && 'value' in x ? x.value : x);
const has = n => process.argv.includes(`--${n}`);
const nArg = (n, d) => (has(n) ? Number(arg(n)) : v(d));
const cArg = (n, d) => (has(n) ? cpuMillis(arg(n)) : v(d));
const mArg = (n, d) => (has(n) ? memMi(arg(n)) : v(d));

const common = {
  agents: nArg('agents', D.agents), nodes: nArg('nodes', D.nodes),
  nodeCpuM: cArg('node-cpu', D.node.cpuM), nodeMemMi: mArg('node-mem', D.node.memMi),
  fill: nArg('fill', D.node.fill), maxPods: nArg('max-pods', D.node.maxPods),
  dsNodes: has('ds-nodes') ? Number(arg('ds-nodes')) : null,         // null = every node in the cluster
  z: nArg('z', D.sizingZ),
  m: Object.fromEntries(Object.entries(D.measured).filter(([k]) => !k.startsWith('_')).map(([k, x]) => [k, nArg(`m-${k}`, x)])),
  cp: { cpuM: nArg('cp-cpu-m', D.substrateFixed.controlPlaneRequestCpuM), memMi: nArg('cp-mem-mi', D.substrateFixed.controlPlaneRequestMemMi) },
  ds: { cpuM: nArg('ds-cpu-m', D.substrateFixed.ateletRequestCpuM), memMi: nArg('ds-mem-mi', D.substrateFixed.ateletRequestMemMi) },
  reserveMemMi: nArg('worker-reserve-mem-mi', D.substrateFixed.workerReserveMemMi),
};
// --turns-per-hour 10,60: activity as turns per agent per hour instead of a share;
// a = turns per hour × mean Substrate turn time (measured) / 3600
const actives = has('turns-per-hour') ? arg('turns-per-hour').split(',').map(t => Number(t) * common.m.substrateMeanTurnS / 3600)
  : has('active') ? arg('active').split(',').map(Number) : v(D.scenarios);

function profile(name) {
  const P = D.profiles[name];
  if (!P) throw new Error(`no profile ${name}; have ${Object.keys(D.profiles).join(', ')}`);
  const p = {
    name, label: P.label + (['aon-cpu', 'aon-mem', 'aon-cpu-limit', 'aon-mem-limit', 'actor-cpu', 'actor-mem', 'worker-cpu', 'worker-mem', 'worker-cpu-limit', 'worker-mem-limit'].some(has) ? ', with your overrides' : ''),
    aonReqCpuM: cArg('aon-cpu', P.alwaysOn.requestCpuM), aonReqMemMi: mArg('aon-mem', P.alwaysOn.requestMemMi),
    aonLimCpuM: cArg('aon-cpu-limit', P.alwaysOn.limitCpuM), aonLimMemMi: mArg('aon-mem-limit', P.alwaysOn.limitMemMi),
    actorCpuM: cArg('actor-cpu', P.substrate.actorCpuM), actorMemMi: mArg('actor-mem', P.substrate.actorMemMi),
    wLimCpuM: cArg('worker-cpu-limit', P.substrate.workerLimitCpuM), wLimMemMi: mArg('worker-mem-limit', P.substrate.workerLimitMemMi),
  };
  // worker requests: given, else guaranteed (request = limit)
  p.wReqCpuM = has('worker-cpu') ? cpuMillis(arg('worker-cpu')) : v(P.substrate.workerRequestCpuM) ?? p.wLimCpuM;
  p.wReqMemMi = has('worker-mem') ? memMi(arg('worker-mem')) : v(P.substrate.workerRequestMemMi) ?? p.wLimMemMi;
  p.slots = Math.max(1, Math.min(Math.floor(p.wLimCpuM / p.actorCpuM), Math.floor((p.wLimMemMi - common.reserveMemMi) / p.actorMemMi)));
  return p;
}

function nodesFor(cpuM, memMi_, pods) {
  return Math.max(Math.ceil(cpuM / (common.nodeCpuM * common.fill)), Math.ceil(memMi_ / (common.nodeMemMi * common.fill)),
                  Math.ceil(pods / common.maxPods));
}

function scenario(p, a) {
  const N = common.agents, m = common.m;
  const meanC = N * a;
  const C = Math.min(N, Math.ceil(meanC + common.z * Math.sqrt(N * a * (1 - a))));
  const W = Math.ceil(C / p.slots);
  const aon = { reservedCpuM: N * p.aonReqCpuM, reservedMemMi: N * p.aonReqMemMi, limitCpuM: N * p.aonLimCpuM, limitMemMi: N * p.aonLimMemMi, pods: N,
    usedCpuM: N * m.aonIdleCpuM + meanC / m.substrateMeanTurnS * m.aonCpuSecondsPerTurn * 1000,
    usedMemMi: N * m.aonIdleMemMi + meanC * Math.max(0, m.aonActiveMemMi - m.aonIdleMemMi) };
  // the same fleet on kagent 0.10.5's Python runtime (its default), when measured
  if (m.aonPyIdleCpuM != null) {
    aon.py = { usedCpuM: N * m.aonPyIdleCpuM + meanC / m.substrateMeanTurnS * m.aonPyCpuSecondsPerTurn * 1000,
      usedMemMi: N * m.aonPyIdleMemMi + meanC * Math.max(0, m.aonPyActiveMemMi - m.aonPyIdleMemMi) };
  }
  aon.nodes = nodesFor(aon.reservedCpuM, aon.reservedMemMi, aon.pods);
  aon.nodesForUse = nodesFor(aon.usedCpuM, aon.usedMemMi, aon.pods);
  if (aon.py) aon.py.nodesForUse = nodesFor(aon.py.usedCpuM, aon.py.usedMemMi, aon.pods);
  const sub = { meanActors: meanC, sizedActors: C, slots: p.slots, workers: W,
    workerCpuM: W * p.wReqCpuM, workerMemMi: W * p.wReqMemMi, workerLimitCpuM: W * p.wLimCpuM, workerLimitMemMi: W * p.wLimMemMi,
    cpCpuM: common.cp.cpuM, cpMemMi: common.cp.memMi };
  // atelet runs on the nodes that host workers; by default count every node in the cluster (the chart's DaemonSet has no selector)
  const dsNodesFor = nodes => common.dsNodes ?? Math.max(common.nodes, nodes);
  let nodes = nodesFor(sub.workerCpuM + sub.cpCpuM, sub.workerMemMi + sub.cpMemMi, W);
  sub.dsNodes = dsNodesFor(nodes);
  sub.dsCpuM = sub.dsNodes * common.ds.cpuM; sub.dsMemMi = sub.dsNodes * common.ds.memMi;
  sub.reservedCpuM = sub.workerCpuM + sub.cpCpuM + sub.dsCpuM;
  sub.reservedMemMi = sub.workerMemMi + sub.cpMemMi + sub.dsMemMi;
  // nodes for the agents themselves: workers + control plane, plus atelet on each of those nodes
  const perNode = n => nodesFor(sub.workerCpuM + sub.cpCpuM + n * common.ds.cpuM, sub.workerMemMi + sub.cpMemMi + n * common.ds.memMi, W);
  nodes = perNode(nodes); nodes = perNode(nodes);
  sub.nodes = nodes;
  const turnRate = meanC / m.substrateMeanTurnS;   // turns per second the fleet runs
  sub.turnsPerSecond = turnRate;
  sub.usedCpuM = W * m.workerEmptyCpuM + m.cpIdleCpuM + sub.dsNodes * m.ateletIdleCpuM
               + turnRate * (m.workerCpuSecondsPerTurn + m.cpCpuSecondsPerTurn + m.ateletCpuSecondsPerTurn) * 1000;
  sub.usedMemMi = W * m.workerEmptyMemMi + meanC * m.actorActiveMemMi + m.cpIdleMemMi + sub.dsNodes * m.ateletMemMi;
  // nodes if packed by modeled use instead of requests (atelet's share counted on those nodes only)
  sub.nodesForUse = nodesFor(sub.usedCpuM - sub.dsNodes * m.ateletIdleCpuM, sub.usedMemMi - sub.dsNodes * m.ateletMemMi, W);
  return { active: a, aon, sub, cpuRatio: aon.reservedCpuM / sub.reservedCpuM, memRatio: aon.reservedMemMi / sub.reservedMemMi };
}

const names = has('profile') ? arg('profile').split(',') : Object.keys(D.profiles);
const runs = names.map(n => { const p = profile(n); return { p, results: actives.map(a => scenario(p, a)) }; });

const C = m => m >= 1000 ? `${(m / 1000).toFixed(m >= 100000 ? 0 : 1)} CPU` : `${Math.round(m)}m`;
const M = mi => mi >= 1024 ? `${(mi / 1024).toFixed(mi >= 102400 ? 0 : 1)} GiB` : `${Math.round(mi)} MiB`;
const R = r => r >= 1 ? `${r.toFixed(1)}× less` : `${(1 / r).toFixed(1)}× more`;
const pctS = a => a < 0.1 ? `${+(a * 100).toFixed(a < 0.01 ? 2 : 1)}%` : `${Math.round(a * 100)}%`;
const nodesS = n => `${n} node${n === 1 ? '' : 's'}`;
const perAgentHour = r => Math.round(r.sub.turnsPerSecond * 3600 / common.agents);

if (flag('json')) { console.log(JSON.stringify({ common, runs }, null, 1)); process.exit(0); }

const env = `${common.agents} agents; nodes ${C(common.nodeCpuM)} / ${M(common.nodeMemMi)} allocatable, packed to ${Math.round(common.fill * 100)}%, ` +
  `≤ ${common.maxPods} pods per node; atelet on ${common.dsNodes ?? `every node (≥ ${common.nodes})`}; Substrate sized for the p99 of concurrent actors`;
const sizing = p => `always-on pod request ${C(p.aonReqCpuM)} / ${M(p.aonReqMemMi)} (limit ${C(p.aonLimCpuM)} / ${M(p.aonLimMemMi)}); ` +
  `actor ${C(p.actorCpuM)} / ${M(p.actorMemMi)}; worker request ${C(p.wReqCpuM)} / ${M(p.wReqMemMi)}, limit ${C(p.wLimCpuM)} / ${M(p.wLimMemMi)} → ${p.slots} slots`;

if (flag('markdown')) {
  console.log(`_${env}._\n`);
  for (const { p, results } of runs) {
    console.log(`**${p.label}** (\`--profile ${p.name}\`): ${sizing(p)}.\n`);
    console.log('| Concurrently active | Always-on reserved | Substrate actors sized (mean) / worker pods | Substrate reserved | Substrate vs always-on | Nodes always-on / Substrate |');
    console.log('|---|---|---|---|---|---|');
    for (const r of results) console.log(`| ${pctS(r.active)} | ${C(r.aon.reservedCpuM)} / ${M(r.aon.reservedMemMi)} | ${r.sub.sizedActors} (${Math.round(r.sub.meanActors)}) / ${r.sub.workers} | ` +
      `${C(r.sub.reservedCpuM)} / ${M(r.sub.reservedMemMi)} | CPU ${R(r.cpuRatio)}, memory ${R(r.memRatio)} | ${r.aon.nodes} / ${r.sub.nodes} |`);
    console.log('');
  }
  const py = runs[0].results[0].aon.py;
  console.log('Modeled real use (CPU / memory working set), the same for every profile: it depends on the measured footprint and the turn rate, not on requests. Substrate uses the profile\'s worker count for its empty-worker term; this table uses the first profile.\n');
  console.log(`| Concurrently active | Turns per second (per agent per hour) | Always-on used, Go runtime |${py ? ' Always-on used, Python runtime |' : ''} Substrate used | Nodes if packed by use: Go${py ? ' / Python' : ''} / Substrate |`);
  console.log(`|---|---|---|${py ? '---|' : ''}---|---|`);
  for (const r of runs[0].results) console.log(`| ${pctS(r.active)} | ${r.sub.turnsPerSecond.toFixed(1)} (${perAgentHour(r)}) | ${C(r.aon.usedCpuM)} / ${M(r.aon.usedMemMi)} |` +
    `${py ? ` ${C(r.aon.py.usedCpuM)} / ${M(r.aon.py.usedMemMi)} |` : ''} ${C(r.sub.usedCpuM)} / ${M(r.sub.usedMemMi)} | ${r.aon.nodesForUse}${py ? ` / ${r.aon.py.nodesForUse}` : ''} / ${r.sub.nodesForUse} |`);
  process.exit(0);
}

console.log(env);
for (const { p, results } of runs) {
  console.log(`\n=== ${p.label} [${p.name}]\n    ${sizing(p)}`);
  for (const r of results) {
    console.log(`  ${pctS(r.active).padStart(4)} active | always-on ${C(r.aon.reservedCpuM)} / ${M(r.aon.reservedMemMi)} on ${nodesS(r.aon.nodes)} | ` +
      `Substrate ${C(r.sub.reservedCpuM)} / ${M(r.sub.reservedMemMi)} on ${nodesS(r.sub.nodes)} ` +
      `(${r.sub.workers} workers for ${r.sub.sizedActors} actors, + control plane ${C(r.sub.cpCpuM)} / ${M(r.sub.cpMemMi)}, + atelet ×${r.sub.dsNodes} ${C(r.sub.dsCpuM)} / ${M(r.sub.dsMemMi)}) | ` +
      `Substrate reserves CPU ${R(r.cpuRatio)}, memory ${R(r.memRatio)}`);
  }
}
console.log('\nModeled real use:');
for (const r of runs[0].results)
  console.log(`  ${pctS(r.active).padStart(4)} active, ${r.sub.turnsPerSecond.toFixed(1)} turns/s (${perAgentHour(r)} per agent per hour) | always-on Go ${C(r.aon.usedCpuM)} / ${M(r.aon.usedMemMi)}` +
    `${r.aon.py ? ` | always-on Python ${C(r.aon.py.usedCpuM)} / ${M(r.aon.py.usedMemMi)}` : ''} | Substrate ${C(r.sub.usedCpuM)} / ${M(r.sub.usedMemMi)}` +
    ` | nodes if packed by use: Go ${r.aon.nodesForUse}${r.aon.py ? `, Python ${r.aon.py.nodesForUse}` : ''}, Substrate ${r.sub.nodesForUse}`);
