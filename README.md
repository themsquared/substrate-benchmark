# Always-on pods vs Substrate actors at scale

A benchmark and a sizing model for kagent agents. The same agents run two ways:

- as always-on Deployments, one pod per agent, the way kagent 0.10 ran them
- as Agent Substrate actors on kagent 1.0: an agent is restored into a shared worker pod for each turn, then checkpointed and suspended

The benchmark measures CPU, memory and latency for both on a real cluster. The model (`model.mjs`) turns those measurements into reserved capacity, real use and node counts for any number of agents, node size and activity rate. It also takes your own requests and limits.

[REPORT.md](REPORT.md) has the results of one run: 13 agents on a single-node kind cluster, plus a worked example at 1,000 agents on 100 nodes. Every number there is labeled MEASURED, MODELED, CONFIG or ASSUMPTION.

## Run the model with your own numbers

The model needs only Node.js (tested with 26.12.0) and no npm packages. It reads `model-inputs.json`, where every input has a value, a kind (measured, config or assumption) and its source. Any flag overrides any input.

```
node model.mjs                                   # every sizing profile, 5% / 15% / 30% concurrently active
node model.mjs --profile same-size --turns-per-hour 6,30
node model.mjs --profile this-rig --aon-cpu 500m --aon-mem 1Gi --aon-cpu-limit 1 --aon-mem-limit 2Gi --node-cpu 32 --node-mem 128Gi --active 0.15
node model.mjs --markdown                        # the tables in REPORT.md
```

| Flag | Meaning |
|---|---|
| `--agents`, `--nodes` | fleet size; nodes sets the atelet DaemonSet count |
| `--node-cpu`, `--node-mem`, `--fill`, `--max-pods` | node allocatable, packing target (0.8), pods per node (250) |
| `--aon-cpu`, `--aon-mem`, `--aon-cpu-limit`, `--aon-mem-limit` | always-on pod requests and limits |
| `--actor-cpu`, `--actor-mem` | actor size (kagent `runtimeDefaults`, or the Agent's own) |
| `--worker-cpu`, `--worker-mem`, `--worker-cpu-limit`, `--worker-mem-limit` | worker pod requests (default: equal to the limits) and limits; the limits set the actor slots per worker |
| `--active 0.05,0.15` or `--turns-per-hour 6,30` | activity: the share of agents with a turn in flight, or turns per agent per hour |
| `--z` | slot sizing percentile (2.326 = p99, 1.645 = p95) |
| `--ds-nodes` | nodes that run atelet, if fewer than all |
| `--m-<input>` | replace a measured input, for example `--m-workerCpuSecondsPerTurn 0.3` |
| `--profile`, `--json`, `--markdown` | sizing profile and output format |

The three profiles in `model-inputs.json` are `this-rig` (kagent 0.10.5 default pod requests against the measured worker pool), `same-size` (1 CPU / 1 GiB per agent on both sides, request = limit) and `fit-to-measured` (both sides cut down toward the measured footprint; not run). REPORT.md section 5 explains the formulas.

## Run the measurement on your cluster

### Prerequisites

- A Kubernetes cluster with kagent 1.0 and Agent Substrate 1.0 installed. Tested with the `kagent` Helm chart 1.0.0-rc3 and the `substrate`, `substrate-atelet`, `substrate-crds` and `substrate-podcert` charts 1.0.0 on kind (Kubernetes 1.37). Install them as their own documentation describes; this repo does not install them.
- A kagent ModelConfig the agents use. `always-on.mjs` maps the Anthropic provider only and reads the API key Secret the ModelConfig names. The measured run used `claude-haiku-4-5`.
- `kubectl`, and Node.js on the machine that drives the load. `docker` too if the cluster runs on Docker (kind): the sampler records `docker stats` to show how busy the host was, and names every container that is not one of the cluster's nodes `other-1`, `other-2`, and so on.
- The always-on baseline pulls `ghcr.io/kagent-dev/kagent/golang-adk:0.10.5`, `ghcr.io/kagent-dev/kagent/app:0.10.5` (Python runtime) and `node:22-alpine` (the task API stand-in).
- Every turn is a paid model call. The driver stops at `--max-turns`; always set it. The measured run sent 3,333 turns.

Set `KUBE_CONTEXT` to the cluster's kube context. Every script that touches a cluster refuses to run without it.

### 1. The agents and the worker pool

`fleet/agents.yaml` holds the 13 agents the run measured: a system prompt each on the `kagent` Harness and the `default-model-config` ModelConfig, with no tools.

```
kubectl --context <context> apply -f fleet/agents.yaml
```

A Substrate 1.0 worker reports its capacity from its pod limits, minus 64 MiB it keeps for itself, and actors are placed at their limits (1 CPU / 1 GiB by default). The measured pool had 2 slots per worker:

```
kubectl --context <context> patch workerpool.ate.dev kagent-default -n kagent --type merge -p '{"spec":{"template":{"resources":{"requests":{"cpu":"250m","memory":"512Mi"},"limits":{"cpu":"2","memory":"2304Mi"}}}}}'
kubectl --context <context> scale workerpools.ate.dev kagent-default -n kagent --replicas=3
```

A Helm upgrade of kagent resets a patched pool. To keep the sizing, set `substrateWorkerPool.template.resources` in the kagent chart's values; the measured cluster set it there, to the same numbers.

### 2. The always-on baseline

`always-on.mjs` reads the live Agents and prints a Deployment, Service and Secret per agent, configured the way kagent 0.10.5 configured them (same model, prompt and description; 0.10.5's default requests and limits). Pods are named `aon-<agent>` (Go runtime) or `aonpy-<agent>` (Python runtime).

```
KUBE_CONTEXT=<context> node always-on.mjs > aon.json
kubectl --context <context> apply -f aon.json

KUBE_CONTEXT=<context> node always-on.mjs --runtime python > aonpy.json
kubectl --context <context> apply -f aonpy.json
```

The Python runtime saves its A2A tasks through kagent 0.10's `/api/tasks`, which kagent 1.0 no longer serves. `--runtime python` therefore also deploys `aon-task-stub`, an in-memory stand-in from `lib/task-stub/`. The benchmark does not count its CPU or memory.

Flags: `--selector` (default `scope.demo/pool=default`), `--image`, `--cpu-request`, `--mem-request`, `--cpu-limit`, `--mem-limit`, `--copies`, `--prefix`.

### 3. Runs

`run.sh` does one run: Prometheus snapshot, resource sampler, load driver, second snapshot, analysis. Everything lands in `data/<name>/`.

```
KUBE_CONTEXT=<context> ./run.sh 01-idle idle --duration 300
KUBE_CONTEXT=<context> ./run.sh 04-substrate-p2-w3 substrate --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900
KUBE_CONTEXT=<context> ./run.sh 05-alwayson-p2 always-on --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900
KUBE_CONTEXT=<context> ./run.sh 06-alwayson-python-p2 always-on --aon-prefix aonpy --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900
```

The driver runs one simulated user per agent: idle ~ Exponential(`--idle` s) between conversations, Geometric(`--turns`) turns per conversation, think time ~ Exponential(`--think` s) between turns, and `--long` the share of first turns that ask for about 200 words. `--only a,b` limits the agents, `--kinds quick` makes every first turn a one-line question, and `--selector` picks the agents.

What each run records, and how `analyze.mjs` turns it into `measured.json`, is in REPORT.md section 3. To recompute a run: `node analyze.mjs data/<run>`.

### 4. Model inputs from your runs

```
node fill-inputs.mjs --idle 01-idle --baseline 03-alwayson-p1,05-alwayson-p2,06-alwayson-python-p2,09-alwayson-seq --substrate 02-substrate-p1-w3,04-substrate-p2-w3 --always-on 03-alwayson-p1,05-alwayson-p2 --always-on-python 06-alwayson-python-p2
```

This rewrites the `measured` block of `model-inputs.json`, with each value's source naming the runs and fields it came from. `--baseline` takes runs with no Substrate turns, for the idle CPU of the shared components.

### 5. Cleanup

```
KUBE_CONTEXT=<context> node cleanup.mjs --yes
kubectl --context <context> delete deploy,svc,secret,configmap -n kagent -l bench=always-on
kubectl --context <context> delete deploy,svc,configmap -n kagent -l bench=always-on-stub
kubectl --context <context> scale workerpools.ate.dev kagent-default -n kagent --replicas=1
```

`cleanup.mjs` deletes only the kagent Sessions the driver made (named `bench <run>`). Without `--yes` it lists them.

## Files

| Path | What |
|---|---|
| `REPORT.md` | results, the model, scenarios, assumptions and limits |
| `model.mjs`, `model-inputs.json` | the sizing model and its inputs |
| `run.sh` | one run, end to end |
| `drive.mjs` | load driver (Substrate through the kagent A2A gateway, always-on through the API server proxy) |
| `sample.mjs` | kubelet stats every 5 s, pod specs, host load |
| `scrape.mjs` | Substrate Prometheus histograms before and after |
| `analyze.mjs` | raw data to `measured.json` |
| `fill-inputs.mjs` | `measured.json` files to model inputs |
| `always-on.mjs` | always-on Deployments from the live Agents |
| `cleanup.mjs` | deletes the driver's Sessions |
| `fleet/agents.yaml` | the 13 measured agents |
| `lib/kagent.mjs`, `lib/grpcweb.mjs`, `lib/schema.json` | minimal kagent 1.0 client (A2A, gRPC-Web) |
| `lib/task-stub/` | stand-in for kagent 0.10's task API (Python always-on runtime) |
| `data/<run>/` | raw data and `measured.json` for each recorded run |
