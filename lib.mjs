// Shared helpers for the pods-vs-Substrate benchmark. Zero npm dependencies.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import net from 'node:net';

const pexec = promisify(execFile);
// The cluster to measure. Required for anything that talks to a cluster, so a
// benchmark never loads whatever kubectl's current context happens to be.
export const CTX = process.env.KUBE_CONTEXT || '';
export const NS = process.env.BENCH_NS || 'kagent';
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function kubectl(args, { timeout = 30_000, json = true } = {}) {
  if (!CTX) throw new Error('set KUBE_CONTEXT to the kube context of the cluster to measure');
  const { stdout } = await pexec('kubectl', ['--context', CTX, ...args], { timeout, maxBuffer: 256 << 20 });
  return json ? JSON.parse(stdout) : stdout;
}
export const raw = (path, timeout = 10_000) => kubectl(['get', '--raw', path], { timeout });

export const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
export const flag = name => process.argv.includes(`--${name}`);

// exponential sample with the given mean (seconds -> ms)
export const expMs = meanS => -Math.log(1 - Math.random()) * meanS * 1000;
// geometric number of turns >= 1 with the given mean
export const geom = mean => { let k = 1; while (Math.random() > 1 / mean) k++; return k; };

export function cpuMillis(s) {
  if (s == null) return 0;
  s = String(s);
  if (s.endsWith('m')) return parseFloat(s);
  if (s.endsWith('n')) return parseFloat(s) / 1e6;
  if (s.endsWith('u')) return parseFloat(s) / 1e3;
  return parseFloat(s) * 1000;
}
export function memMi(s) {
  if (s == null) return 0;
  const m = String(s).match(/^([\d.]+)\s*([KMGTPE]i?)?$/);
  if (!m) return 0;
  const mult = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[m[2]] ?? 1;
  return parseFloat(m[1]) * mult / 2 ** 20;
}

export function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });
}

// kubectl port-forward / proxy that dies with this process
export async function background(args, readyRe, timeoutMs = 20_000) {
  if (!CTX) throw new Error('set KUBE_CONTEXT to the kube context of the cluster to measure');
  const p = spawn('kubectl', ['--context', CTX, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  process.on('exit', () => { try { p.kill(); } catch {} });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`kubectl ${args.join(' ')}: not ready in ${timeoutMs} ms`)), timeoutMs);
    const on = d => { if (readyRe.test(String(d))) { clearTimeout(t); res(); } };
    p.stdout.on('data', on); p.stderr.on('data', on);
    p.on('exit', c => { clearTimeout(t); rej(new Error(`kubectl ${args[0]} exited ${c}`)); });
  });
  return p;
}

export function jsonl(path) {
  const s = fs.createWriteStream(path, { flags: 'a' });
  return { write: o => s.write(JSON.stringify(o) + '\n'), end: () => new Promise(r => s.end(r)) };
}
export function readJsonl(path) {
  if (!fs.existsSync(path)) return [];
  return fs.readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}

export const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil(p / 100 * s.length) - 1));
  return s[i];
};
export const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
export const round = (x, d = 1) => x == null ? null : Math.round(x * 10 ** d) / 10 ** d;
