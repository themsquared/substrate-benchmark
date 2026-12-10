// Stand-in for kagent 0.10's task API, so the 0.10.5 Python runtime can run
// as an always-on pod next to a kagent 1.0 controller (which no longer serves
// /api/tasks). In memory, no auth. It only lets the agent save and read back
// its A2A tasks; it is not part of what the benchmark measures.
//   POST /api/tasks        save a task (body = task JSON)
//   GET  /api/tasks/{id}   {"data": task} or 404
//   DELETE /api/tasks/{id}
import http from 'node:http';
const tasks = new Map();
http.createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body ?? {})); };
  const m = req.url.match(/^\/api\/tasks(?:\/([^/?]+))?/);
  if (req.url === '/healthz') return send(200, { ok: true });
  if (!m) return send(404, { error: 'not found' });
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    if (req.method === 'POST' && !m[1]) { try { const t = JSON.parse(body); tasks.set(t.id, t); return send(201, { data: t }); } catch { return send(400, { error: 'bad json' }); } }
    if (req.method === 'GET' && m[1]) return tasks.has(m[1]) ? send(200, { data: tasks.get(m[1]) }) : send(404, { error: 'not found' });
    if (req.method === 'DELETE' && m[1]) { tasks.delete(m[1]); return send(200, {}); }
    send(405, { error: 'method not allowed' });
  });
}).listen(8080, () => console.log('task stub on :8080'));
