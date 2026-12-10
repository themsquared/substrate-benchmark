// Minimal kagent 1.0 client for the benchmark: A2A chat (one Session per
// conversation), the Substrate actor inventory, and Session cleanup. Trimmed
// from Substrate Scope's lib/kagent.mjs; checked against kagent 1.0.0-rc3 +
// Substrate 1.0.0.
//
// kagent 1.0 serves its API as gRPC-Web under /api (lib/grpcweb.mjs) and chat
// as A2A 1.0 JSON-RPC: POST /agents/{ns}/{name}, method SendMessage, header
// A2A-Version: 1.0. Reach the controller with
//   kubectl port-forward svc/kagent-controller <port>:8083 -n kagent
import { client } from './grpcweb.mjs';

const SYS = 'kagent.api.v1.SystemService/';
const SESS = 'kagent.api.v1.SessionService/';

// ateapi ActorState -> short names
export const STATE = {
  ACTOR_STATE_RESUMING: 'Resuming', ACTOR_STATE_RUNNING: 'Running',
  ACTOR_STATE_SUSPENDING: 'Suspending', ACTOR_STATE_SUSPENDED: 'Suspended',
  ACTOR_STATE_CRASHED: 'Crashed', ACTOR_STATE_DELETING: 'Deleting',
  ACTOR_STATE_REVERTING: 'Reverting', ACTOR_STATE_UNSPECIFIED: 'Unknown',
};

// Generated ActorTemplate names are "<agent>-<12 hex>" (kagent 1.0); strip it.
export const deSuffix = n => typeof n === 'string' ? n.replace(/-(?:[0-9a-f]{16}|[0-9a-f]{12})$/, '') : n;

// a send the pool could not place (no free worker slot within the router's parking budget)
const POOL_FULL = /KAGENT_SEND_NOT_ACCEPTED|input was not accepted|retry after the session|no worker has room|router at capacity|resource.?exhausted|no free workers|worker is full/i;
const SESSION_BUSY = /cannot accept work during a lifecycle operation/i;

const textOf = parts => (parts ?? []).map(p => p.text ?? '').join('');
const replyOf = task => (task?.artifacts ?? []).map(a => textOf(a.parts)).filter(Boolean).join('\n') || textOf(task?.status?.message?.parts);

export function kagent({ apiBase, user = 'admin@kagent.dev' }) {
  const grpc = () => client(`${apiBase}/api`, async () => ({ 'X-User-Id': user }));
  const unary = (m, req, opts) => grpc().unary(m, req, opts);

  async function listAll(method, key, maxPages = 50) {
    const out = []; let token = '';
    for (let i = 0; i < maxPages; i++) {
      const resp = await unary(method, { page: { limit: 100, page_token: token } }, { timeout: 5000 });
      out.push(...(resp[key] ?? []));
      token = resp.page?.next_page_token;
      if (!token) break;
    }
    return out;
  }

  // Substrate actors and workers as the controller reports them
  async function inventory() {
    const [workers, actors] = await Promise.all([
      listAll(SYS + 'ListSubstrateWorkers', 'workers'),
      listAll(SYS + 'ListSubstrateActors', 'actors'),
    ]);
    return { workers, actors };
  }

  // One A2A SendMessage. Returns { ok, poolFull, state, text, taskId, contextId, http, error, ms }.
  async function send(ns, name, text, { messageId, contextId, timeout = 180_000 } = {}) {
    const t0 = Date.now();
    const message = { messageId, role: 'ROLE_USER', parts: [{ text }], ...(contextId && { contextId }) };
    let r, body = '';
    try {
      r = await fetch(`${apiBase}/agents/${ns}/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'A2A-Version': '1.0', 'X-User-Id': user },
        body: JSON.stringify({ jsonrpc: '2.0', id: messageId, method: 'SendMessage', params: { message } }),
        signal: AbortSignal.timeout(timeout),
      });
      body = await r.text();
    } catch (e) {
      return { ok: false, network: true, error: String(e.cause?.code ?? e.message ?? e).slice(0, 300), ms: Date.now() - t0 };
    }
    const ms = Date.now() - t0;
    let j = null;
    try { j = JSON.parse(body); } catch {}
    if (!r.ok || !j) {
      const err = (j?.error?.message ?? body ?? '').slice(0, 300) || `HTTP ${r.status}`;
      return { ok: false, http: r.status, poolFull: r.status === 503 || r.status === 429 || POOL_FULL.test(err), error: `HTTP ${r.status}: ${err}`, ms };
    }
    if (j.error) {
      const err = `${j.error.code ?? ''} ${j.error.message ?? ''}`.trim();
      const all = err + ' ' + JSON.stringify(j.error.data ?? '');
      const busy = SESSION_BUSY.test(all);
      return { ok: false, http: r.status, poolFull: busy || POOL_FULL.test(all) || /unavailable/i.test(err), busy, error: err.slice(0, 300), ms };
    }
    const task = j.result?.task;
    if (!task) {
      const m = j.result?.message;
      return { ok: true, state: 'MESSAGE', text: textOf(m?.parts), contextId: m?.contextId, ms };
    }
    const state = task.status?.state ?? '';
    const reply = replyOf(task);
    const failed = /FAILED|REJECTED|CANCELED/.test(state);
    return { ok: !failed, state, text: reply, taskId: task.id, contextId: task.contextId, http: r.status,
             poolFull: failed && POOL_FULL.test(reply), error: failed ? (reply || state) : undefined, ms };
  }

  // SessionService/ListSessions, every creator, all pages
  async function sessions(maxPages = 200) {
    const out = []; let token = '';
    for (let i = 0; i < maxPages; i++) {
      const resp = await unary(SESS + 'ListSessions', { all_creators: true, page: { limit: 100, page_token: token } }, { timeout: 5000 });
      out.push(...(resp.sessions ?? []));
      token = resp.page?.next_page_token;
      if (!token) return { sessions: out, truncated: false };
    }
    return { sessions: out, truncated: true };
  }

  // SessionService/CreateSession; request_id makes it idempotent per creator
  async function createSession(ns, name, { requestId, sessionName = '' } = {}) {
    const r = await unary(SESS + 'CreateSession', { request_id: requestId, name: sessionName, agent: { namespace: ns, name } }, { timeout: 8000 });
    const contextId = r.session?.context_id || r.session?.id;
    if (!contextId) throw new Error('CreateSession returned no session id');
    return { contextId };
  }

  // SessionService/DeleteSession; force (kagent 1.0.0-rc3+) ends an active turn instead of refusing
  const deleteSession = (id, { force = false } = {}) =>
    unary(SESS + 'DeleteSession', { session_id: id, ...(force && { force: true }) }, { timeout: 15_000 });

  // One conversation turn. A new conversation gets its Session up front so a
  // pool-full retry lands in the same Session instead of creating another;
  // a pool-full send is retried with backoff up to maxTries.
  async function converse(ns, name, text, { id, contextId, sessionName, maxTries = 40,
                                            backoff = () => 1500 + Math.random() * 1500 } = {}) {
    let created = false, sessionError;
    if (!contextId) {
      try { ({ contextId } = await createSession(ns, name, { requestId: id, sessionName })); created = true; }
      catch (e) { sessionError = String(e.message ?? e).slice(0, 200); }
    }
    let result, tries = 0;
    for (;;) {
      tries++;
      const messageId = contextId ? `${id}-${tries}` : id;
      result = await send(ns, name, text, { messageId, contextId });
      if (!contextId && result.contextId) contextId = result.contextId;
      if (!result.poolFull || tries >= maxTries) break;
      await new Promise(r => setTimeout(r, backoff(tries)));
    }
    return { ...result, contextId: result.contextId ?? contextId, tries, created, sessionError };
  }

  return { inventory, send, sessions, createSession, deleteSession, converse };
}
