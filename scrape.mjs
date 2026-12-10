#!/usr/bin/env node
// Snapshot Substrate's own Prometheus histograms (through the API server's pod
// proxy, no Prometheus needed). Run it before and after a load run; analyze.mjs
// diffs the two, so only that run's restores, checkpoints and routes count.
//
//   KUBE_CONTEXT=<context> node scrape.mjs --out data/<run> --label before
//
// Families kept:
//   ateapi  (ate-api-server :9090) ate_actor_lifecycle_operation_duration_seconds   resume / suspend / create
//                                  ate_scheduler_assignment_duration_seconds        by outcome (ok, no_capacity)
//   atelet  (DaemonSet :9090)      ate_actor_restore_duration_seconds               by phase (total, ...)
//                                  ate_actor_checkpoint_duration_seconds            by phase (total, persist, ...)
//                                  atelet_snapshot_size_bytes
//   router  (atenet-router :15020) agentgateway_atenet_router_route_duration_seconds  request -> worker endpoint, incl. parking
//                                  agentgateway_substrate_request_parking_active
import fs from 'node:fs';
import { kubectl, arg } from './lib.mjs';

const OUT = arg('out'), LABEL = arg('label');
if (!OUT || !LABEL) { console.error('--out <dir> --label <before|after> required'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const KEEP = /^(ate_actor_lifecycle_operation_duration_seconds|ate_scheduler_assignment_duration_seconds|ate_actor_restore_duration_seconds|ate_actor_checkpoint_duration_seconds|atelet_snapshot_size_bytes|agentgateway_atenet_router_route_duration_seconds|agentgateway_substrate_request_parking_active)/;
const targets = [[/^ate-api-server-/, 9090], [/^atelet-/, 9090], [/^atenet-router-/, 15020]];
const pods = (await kubectl(['get', 'pods', '-n', 'ate-system', '-o', 'json'])).items
  .filter(p => p.status.phase === 'Running').map(p => p.metadata.name);
let text = `# scraped ${new Date().toISOString()}\n`, n = 0;
for (const pod of pods) {
  const t = targets.find(([re]) => re.test(pod));
  if (!t) continue;
  try {
    const body = await kubectl(['get', '--raw', `/api/v1/namespaces/ate-system/pods/${pod}:${t[1]}/proxy/metrics`], { json: false, timeout: 20_000 });
    const lines = body.split('\n').filter(l => KEEP.test(l));
    text += `# POD ${pod}\n${lines.join('\n')}\n`; n += lines.length;
  } catch (e) { text += `# POD ${pod} ERROR ${String(e.message).slice(0, 200)}\n`; console.error(`${pod}: ${e.message}`); }
}
fs.writeFileSync(`${OUT}/prom-${LABEL}.txt`, text);
console.error(`scraped ${n} series → ${OUT}/prom-${LABEL}.txt`);
