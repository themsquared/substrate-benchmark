#!/usr/bin/env node
// Resource sampler: every --every seconds, read the kubelet's stats/summary
// (through the API server, no metrics-server needed) and write one line per
// pod: CPU (millicores, kubelet's usageNanoCores) and memory (working set and
// RSS, MiB). Also writes every sampled pod's requests and limits once.
//
//   KUBE_CONTEXT=<context> node sample.mjs --out data/<run> --every 5 [--duration 900]
//
// Runs until --duration seconds pass or SIGINT/SIGTERM.
import fs from 'node:fs';
import { kubectl, raw, arg, sleep, jsonl, cpuMillis, memMi } from './lib.mjs';

const OUT = arg('out');
if (!OUT) { console.error('--out <dir> is required'); process.exit(2); }
const EVERY = Number(arg('every', 5)) * 1000;
const DURATION = Number(arg('duration', 0)) * 1000;
const NAMESPACES = new Set(arg('namespaces', 'kagent,ate-system,kube-system').split(','));
fs.mkdirSync(OUT, { recursive: true });
const samples = jsonl(`${OUT}/samples.jsonl`);
const specs = jsonl(`${OUT}/pod-specs.jsonl`);

let stop = false;
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop = true; });
const nodes = (await kubectl(['get', 'nodes', '-o', 'json'])).items.map(n => ({
  name: n.metadata.name, allocatable: n.status.allocatable, capacity: n.status.capacity }));
fs.writeFileSync(`${OUT}/nodes.json`, JSON.stringify(nodes, null, 1));

const seen = new Set();
async function recordSpecs() {
  const pods = (await kubectl(['get', 'pods', '-A', '-o', 'json'])).items;
  for (const p of pods) {
    const key = `${p.metadata.namespace}/${p.metadata.name}`;
    if (seen.has(key) || !NAMESPACES.has(p.metadata.namespace)) continue;
    seen.add(key);
    let rc = 0, rm = 0, lc = 0, lm = 0, noLim = false;
    for (const c of p.spec.containers) {
      const r = c.resources ?? {};
      rc += cpuMillis(r.requests?.cpu); rm += memMi(r.requests?.memory);
      if (r.limits?.cpu == null || r.limits?.memory == null) noLim = true;
      lc += cpuMillis(r.limits?.cpu); lm += memMi(r.limits?.memory);
    }
    specs.write({ t: Date.now(), ns: p.metadata.namespace, pod: p.metadata.name, labels: p.metadata.labels ?? {},
      owner: p.metadata.ownerReferences?.[0]?.kind, runtimeClass: p.spec.runtimeClassName ?? null,
      reqCpuM: rc, reqMemMi: rm, limCpuM: lc, limMemMi: lm, someContainerUnlimited: noLim,
      containers: p.spec.containers.map(c => ({ name: c.name, image: c.image, resources: c.resources ?? {} })) });
  }
}

// host load: every kind cluster on this Docker VM competes for the same CPUs,
// so record what the whole VM was doing (docker stats, every 30 s). Containers
// that are not this cluster's nodes are recorded as other-1, other-2, ... so
// the data never carries the names of unrelated environments.
const hostLoad = jsonl(`${OUT}/host-load.jsonl`);
const ownNodes = new Set(nodes.map(n => n.name));
const others = new Map();
const nameOf = n => ownNodes.has(n) ? n : others.get(n) ?? (others.set(n, `other-${others.size + 1}`), others.get(n));
const { execFile } = await import('node:child_process');
async function dockerLoad() {
  while (!stop) {
    const t = Date.now();
    await new Promise(res => execFile('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'],
      { timeout: 25_000 }, (err, out) => {
        if (!err) {
          const rows = out.trim().split('\n').map(l => { const [name, cpu, mem] = l.split(' '); return { name: nameOf(name), cpuPct: parseFloat(cpu), mem }; });
          hostLoad.write({ t, totalCpuPct: Math.round(rows.reduce((a, r) => a + (r.cpuPct || 0), 0)), containers: rows.length, rows });
        }
        res();
      }));
    const wait = 30_000 - (Date.now() - t);
    for (let i = 0; i < wait && !stop; i += 1000) await sleep(1000);
  }
}
const hostLoop = dockerLoad();
const t0 = Date.now();
let n = 0;
while (!stop && (!DURATION || Date.now() - t0 < DURATION)) {
  const t = Date.now();
  try {
    if (n % 6 === 0) await recordSpecs();
    for (const node of nodes) {
      const s = await raw(`/api/v1/nodes/${node.name}/proxy/stats/summary`, 15_000);
      const nodeRow = { t, node: node.name, kind: 'node', cpuM: (s.node.cpu?.usageNanoCores ?? 0) / 1e6,
        wsMi: (s.node.memory?.workingSetBytes ?? 0) / 2 ** 20 };
      samples.write(nodeRow);
      for (const p of s.pods ?? []) {
        if (!NAMESPACES.has(p.podRef.namespace)) continue;
        samples.write({ t, ns: p.podRef.namespace, pod: p.podRef.name,
          cpuM: (p.cpu?.usageNanoCores ?? 0) / 1e6,
          wsMi: (p.memory?.workingSetBytes ?? 0) / 2 ** 20,
          rssMi: (p.memory?.rssBytes ?? 0) / 2 ** 20 });
      }
    }
    n++;
  } catch (e) { console.error(`sample failed: ${String(e.message).slice(0, 200)}`); }
  const wait = EVERY - (Date.now() - t);
  if (wait > 0) await sleep(wait);
}
stop = true; await hostLoop;
await samples.end(); await specs.end(); await hostLoad.end();
console.error(`sampler: ${n} samples in ${Math.round((Date.now() - t0) / 1000)} s → ${OUT}`);
process.exit(0);
