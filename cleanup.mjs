#!/usr/bin/env node
// Delete the Sessions (and with them their Substrate actors) that drive.mjs
// created: every Session named "bench <run>". Touches nothing else. Dry run
// unless --yes.
//
//   KUBE_CONTEXT=<context> node cleanup.mjs          # list
//   KUBE_CONTEXT=<context> node cleanup.mjs --yes    # delete
import { flag, freePort, background, NS } from './lib.mjs';
import { kagent } from './lib/kagent.mjs';

const port = await freePort();
await background(['port-forward', '-n', NS, 'svc/kagent-controller', `${port}:8083`], /Forwarding from/);
const kg = kagent({ apiBase: `http://127.0.0.1:${port}` });
const { sessions, truncated } = await kg.sessions();
const mine = sessions.filter(s => /^bench /.test(s.name ?? ''));
const byRun = {};
for (const s of mine) byRun[s.name] = (byRun[s.name] ?? 0) + 1;
console.log(`${sessions.length} Sessions in the cluster${truncated ? ' (list truncated)' : ''}, ${mine.length} from bench runs:`);
for (const [k, n] of Object.entries(byRun)) console.log(`  ${k}: ${n}`);
if (!flag('yes')) { console.log('dry run: pass --yes to delete them'); process.exit(0); }
let ok = 0, failed = 0;
for (const s of mine) {
  try { await kg.deleteSession(s.id, { force: true }); ok++; }
  catch (e) { failed++; console.log(`  ${s.id}: ${String(e.message).slice(0, 120)}`); }
}
console.log(`deleted ${ok}, failed ${failed}`);
process.exit(failed ? 1 : 0);
