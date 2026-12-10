#!/usr/bin/env node
// The always-on baseline: the same agents (same system prompt, description and
// model) as plain Kubernetes Deployments, one pod per agent, running all the
// time. Prints a v1 List; pipe it to `kubectl apply -f -`.
//
//   KUBE_CONTEXT=<context> node always-on.mjs | kubectl --context <context> apply -f -
//   kubectl --context <context> delete deploy,svc,secret,configmap -n kagent -l bench=always-on
//   kubectl --context <context> delete deploy,svc,configmap -n kagent -l bench=always-on-stub   # --runtime python only
//
// Why kagent 0.10.5's runtime: kagent 1.0 no longer creates always-on agent
// Deployments. Its runtime (golang-adk 1.0) boots from a controller-signed
// bootstrap bundle and keeps its task store in the controller under the
// calling actor's Substrate JWT, so it does not run outside Substrate.
// kagent 0.10.5 was the last release that ran each Agent as a Deployment.
// The pod spec below is what its controller generated for a Go-runtime
// Agent (go/core/internal/controller/translator/agent/deployments.go at
// v0.10.5), with its default resources (requests 100m / 384Mi, limits
// 2000m / 1Gi) unless --cpu-request etc. override them.
// Differences from a 0.10.5 controller-managed pod, all to keep it standalone:
// no KAGENT_URL and no projected kagent token; sessions live in a SQLite file
// on an emptyDir in the pod (the store kagent 1.0 actors use too) instead of
// in the controller's database.
//
// --runtime python: kagent 0.10.5's DEFAULT runtime for declarative agents
// (ghcr.io/kagent-dev/kagent/app:0.10.5, `kagent-adk static`). It needs
// KAGENT_URL and saves its A2A tasks through /api/tasks, which kagent 1.0's
// controller no longer serves, so this also deploys lib/task-stub (an
// in-memory stand-in for that API; not part of what is measured).
//   KUBE_CONTEXT=<context> node always-on.mjs --runtime python | kubectl --context <context> apply -f -     # pods aonpy-<agent>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kubectl, arg, NS } from './lib.mjs';

const RUNTIME = arg('runtime', 'go');
const PY = RUNTIME === 'python';
const IMAGE = arg('image', PY ? 'ghcr.io/kagent-dev/kagent/app:0.10.5' : 'ghcr.io/kagent-dev/kagent/golang-adk:0.10.5');
const PREFIX = arg('prefix', PY ? 'aonpy' : 'aon');
const SELECTOR = arg('selector', 'scope.demo/pool=default');
const COPIES = Number(arg('copies', 1));     // >1: N pods per agent (aon-<agent>-<i>), to measure more pods
const res = {
  requests: { cpu: arg('cpu-request', '100m'), memory: arg('mem-request', '384Mi') },
  limits: { cpu: arg('cpu-limit', '2000m'), memory: arg('mem-limit', '1Gi') },
};

const agents = (await kubectl(['get', 'agents.api.kagent.dev', '-n', NS, '-l', SELECTOR, '-o', 'json'])).items
  .filter(a => (a.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True'));
const mcName = agents[0]?.spec?.template?.inline?.modelConfig?.name ?? 'default-model-config';
const mc = await kubectl(['get', 'modelconfigs.api.kagent.dev', mcName, '-n', NS, '-o', 'json']);
if (mc.spec.provider !== 'Anthropic') throw new Error(`ModelConfig ${mcName}: provider ${mc.spec.provider}, this script maps Anthropic only`);
const keySecret = mc.spec.apiKeySecret || 'kagent-anthropic';
const keyKey = mc.spec.apiKeySecretKey || 'ANTHROPIC_API_KEY';

const items = [];
for (const a of agents) {
  const inl = a.spec.template.inline;
  for (let i = 0; i < COPIES; i++) {
    const name = COPIES > 1 ? `${PREFIX}-${a.metadata.name}-${i}` : `${PREFIX}-${a.metadata.name}`;
    const labels = { bench: 'always-on', 'bench/agent': a.metadata.name, 'bench/runtime': RUNTIME, app: name };
    const config = { model: { type: 'anthropic', model: mc.spec.model }, description: inl.description,
                     instruction: inl.systemPrompt, stream: false,
                     // without a controller (KAGENT_URL) 0.10.5 has no session store and every
                     // turn fails "session not found"; use the local SQLite store 0.10.5 gave Go
                     // agents on Substrate (sandboxbackend/substrate: sqlite:////data/sessions.db).
                     // kagent 1.0 actors keep their sessions the same way (adkconfig/builder.go).
                     session_db_url: PY ? 'sqlite+aiosqlite:////data/sessions.db' : 'sqlite:////data/sessions.db' };
    const card = { name: name.replace(/-/g, '_'), description: inl.description, version: '', url: 'http://127.0.0.1:8080/',
                   defaultInputModes: ['text'], defaultOutputModes: ['text'], capabilities: { streaming: true },
                   skills: [], protocolVersion: '0.3.0', preferredTransport: 'JSONRPC' };
    items.push({ apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace: NS, labels },
      stringData: { 'config.json': JSON.stringify(config), 'agent-card.json': JSON.stringify(card) } });
    items.push({ apiVersion: 'v1', kind: 'Service', metadata: { name, namespace: NS, labels },
      spec: { selector: { app: name }, ports: [{ name: 'http', port: 8080, targetPort: 8080 }] } });
    items.push({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace: NS, labels },
      spec: { replicas: 1, selector: { matchLabels: { app: name } },
        template: { metadata: { labels }, spec: {
          containers: [{ name: 'kagent', image: IMAGE, imagePullPolicy: 'IfNotPresent',
            args: ['--host', '0.0.0.0', '--port', '8080', '--filepath', '/config'],
            env: [
              { name: 'ANTHROPIC_API_KEY', valueFrom: { secretKeyRef: { name: keySecret, key: keyKey } } },
              { name: 'OTEL_LOGGING_ENABLED', value: 'false' }, { name: 'OTEL_TRACING_ENABLED', value: 'false' },
              { name: 'KAGENT_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
              { name: 'KAGENT_NAME', value: name },
              ...(PY ? [{ name: 'KAGENT_URL', value: `http://aon-task-stub.${NS}:8080` }] : []),
            ],
            ports: [{ name: 'http', containerPort: 8080 }],
            readinessProbe: { httpGet: { path: '/.well-known/agent-card.json', port: 'http' }, initialDelaySeconds: 1, periodSeconds: 5 },
            resources: res,
            volumeMounts: [{ name: 'config', mountPath: '/config' }, { name: 'data', mountPath: '/data' }] }],
          volumes: [{ name: 'config', secret: { secretName: name } }, { name: 'data', emptyDir: {} }] } } } });
  }
}
if (PY) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const labels = { bench: 'always-on-stub', app: 'aon-task-stub' };
  items.push({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'aon-task-stub', namespace: NS, labels },
    data: { 'server.mjs': fs.readFileSync(path.join(here, 'lib/task-stub/server.mjs'), 'utf8') } });
  items.push({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'aon-task-stub', namespace: NS, labels },
    spec: { selector: { app: 'aon-task-stub' }, ports: [{ name: 'http', port: 8080, targetPort: 8080 }] } });
  items.push({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'aon-task-stub', namespace: NS, labels },
    spec: { replicas: 1, selector: { matchLabels: { app: 'aon-task-stub' } }, template: { metadata: { labels }, spec: {
      containers: [{ name: 'stub', image: 'node:22-alpine', command: ['node', '/app/server.mjs'], ports: [{ containerPort: 8080 }],
        readinessProbe: { httpGet: { path: '/healthz', port: 8080 } },
        resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
        volumeMounts: [{ name: 'src', mountPath: '/app' }] }],
      volumes: [{ name: 'src', configMap: { name: 'aon-task-stub' } }] } } } });
}
process.stdout.write(JSON.stringify({ apiVersion: 'v1', kind: 'List', items }, null, 1) + '\n');
console.error(`${agents.length} agents × ${COPIES} → ${agents.length * COPIES} always-on ${RUNTIME} Deployments (${IMAGE}, requests ${res.requests.cpu}/${res.requests.memory}, limits ${res.limits.cpu}/${res.limits.memory})`);
