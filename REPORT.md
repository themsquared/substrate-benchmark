# Always-on pods vs Substrate actors at scale: benchmark and model

This report compares what kagent agents cost in CPU and memory as always-on Deployments (one pod per agent) and as Agent Substrate actors. It measures both on a small cluster and models the result at scale. The worked example is 1,000 agents on 100 nodes; `model.mjs` takes any agent count, node size, activity rate and per-agent requests and limits (README.md).

Every number in this report carries one of four labels:

- MEASURED: read from this benchmark's raw data in `data/`.
- MODELED: computed by `model.mjs` from measured inputs, chart configuration and the assumptions in sections 5.2 and 7.
- CONFIG: read from a Helm chart, a CRD or kagent source.
- ASSUMPTION: chosen for the model. Replace these with your own values.

## 1. Summary

Whether Substrate saves resources depends on two things: what you reserve (requests, which set the node count) and what you use (real CPU and memory).

### Reserved capacity (MODELED)

Substrate reserves much less than always-on pods whenever each always-on agent reserves as much as an actor does. Substrate reserves worker slots only for the agents active at the same moment, sized for the 99th percentile, while always-on reserves every agent all the time. For 1,000 agents with 1 CPU / 1 GiB per agent on both sides (guaranteed QoS):

| Concurrently active | Always-on reserved | Substrate reserved | Nodes (16 CPU / 64 GiB, 80% packed): always-on / Substrate |
|---|---|---|---|
| 5% | 1000 CPU / 1000 GiB | 73.5 CPU / 103 GiB | 79 / 6 |
| 15% | 1000 CPU / 1000 GiB | 183 CPU / 226 GiB | 79 / 14 |
| 30% | 1000 CPU / 1000 GiB | 339 CPU / 402 GiB | 79 / 27 |

The advantage shrinks as activity rises, and it can reverse: when both sides are cut down to the measured footprint, Substrate reserves more CPU than always-on at 15% and 30% (section 5).

### Real use (MEASURED per turn, MODELED at scale)

Substrate spends more CPU per turn than an always-on pod, because every turn restores the agent from a snapshot into a gVisor sandbox and checkpoints it afterwards.

| Per turn (MEASURED) | CPU-seconds |
|---|---|
| Always-on, kagent 0.10.5 Go runtime | 0.010 |
| Always-on, kagent 0.10.5 Python runtime | 0.048 |
| Substrate worker (restore, run, checkpoint inside gVisor) | 0.586 |
| Substrate control plane (ate-api-server, atenet-egress, rustfs, router, …) | 0.336 |
| atelet DaemonSet | 0.024 |
| kagent controller + postgres on the Substrate path (not in the model, see 7.4) | 0.371 |

Memory goes the other way. An idle Substrate agent holds no pod memory, only a snapshot of about 62 KiB in object storage. An idle always-on pod holds 15 MiB (Go runtime) or 237 MiB (Python runtime, the 0.10.5 default).

With these agents, which call an LLM and use no tools, Substrate spends CPU to save memory and reserved capacity. At 15% concurrently active, 1,000 agents (MODELED real use):

| | CPU used | Memory used |
|---|---|---|
| Always-on, Go runtime | 0.7 CPU | 15.7 GiB |
| Always-on, Python runtime | 3.8 CPU | 232 GiB |
| Substrate | 49.6 CPU | 19.5 GiB |

15% concurrently active is a busy fleet, about 188 turns per agent per hour (section 5.3). Substrate's CPU falls with the turn rate.

### Latency (MEASURED)

Substrate adds a restore before each turn. Restore p50 was 114 to 172 ms and p99 308 to 814 ms, depending on load. A one-line question took 1.06 to 1.16 s (p50) on Substrate and 0.84 to 0.89 s on always-on Go. When slots run out, requests wait: with 4 slots and about 6 turns in flight on average, the router wait was p50 0.6 s, p95 8.8 s, p99 28.5 s, and no turn failed.

## 2. Setup (MEASURED / CONFIG)

| | |
|---|---|
| Cluster | kind, one node, `kind-substrate-day-ga` |
| Kubernetes | v1.37.0 (kubelet), containerd 2.3.4, kernel 7.0.14-linuxkit, arm64 |
| Node allocatable | 12 CPU, 32810676 KiB (31.3 GiB) |
| Host | Docker Desktop 29.10.1, 12 CPUs, 31.3 GiB, shared with up to 10 other containers: other kind clusters and a local registry (section 7.1) |
| kagent | Helm chart `kagent` 1.0.0-rc3, controller and UI images 1.0.0-rc3 |
| Agent Substrate | Helm charts `substrate`, `substrate-atelet`, `substrate-crds`, `substrate-podcert` 1.0.0 (images v1.0.0) |
| Actor harness | `ghcr.io/kagent-dev/kagent/golang-adk@sha256:51859027b42b…` (the kagent 1.0 runtime) |
| Worker image | `ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0` |
| Actor size | kagent `runtimeDefaults` cpu 1, memory 1Gi; actors are placed at their limits |
| Worker pool `kagent-default` | requests 250m / 512Mi, limits 2 / 2304Mi → 2 actor slots per worker (the worker keeps 64 MiB) |
| Router parking budget | 60 s (`atenetRouter.requestParking.budget`) |
| Always-on, Go | `ghcr.io/kagent-dev/kagent/golang-adk:0.10.5`, requests 100m / 384Mi, limits 2 / 1Gi (kagent 0.10.5 defaults) |
| Always-on, Python | `ghcr.io/kagent-dev/kagent/app:0.10.5` (`kagent-adk static`), same requests and limits |
| Model | Anthropic `claude-haiku-4-5` through the cluster's `default-model-config` |
| Agents | the 13 agents in `fleet/agents.yaml` (label `scope.demo/pool=default`), each a system prompt and the model, no tools |

`data/versions.txt` has the full list of Helm releases and image references.

The benchmark ran on kind. It did not run on OpenShift or on a vendor distribution of kagent (section 7).

## 3. Method

### 3.1 The two sides

On the Substrate side the 13 agents run as kagent 1.0 Agents. Each conversation is one kagent Session, and each Session is one Substrate actor. A turn goes to the kagent controller's A2A endpoint; the actor is restored into a free worker slot, answers, and is checkpointed and suspended.

On the always-on side the same 13 agents run as kagent 0.10.5-style Deployments, one pod per agent, all the time. kagent 1.0's runtime cannot run as a plain Deployment: it boots from a bundle the controller signs and keeps its tasks in the controller. So the baseline uses the 0.10.5 runtime images, configured the way the 0.10.5 controller configured them: the same model, system prompt and description from each Agent, the same arguments, and kagent 0.10.5's default requests and limits. `always-on.mjs` generates these manifests from the live Agents.

- The Go runtime keeps sessions in a SQLite file on an `emptyDir`.
- The Python runtime (0.10.5's default for declarative agents) also saves A2A tasks through the kagent API. kagent 1.0's controller no longer serves that API, so `lib/task-stub/` stands in for it: an in-memory Node server with the same three endpoints. Its CPU and memory are not counted.
- The driver reaches always-on pods through the Kubernetes API server proxy, so turns do not pass through the kagent controller (section 7.4).

### 3.2 Activity pattern

`drive.mjs` runs one simulated user per agent:

- idle between conversations ~ Exponential(mean *idle* s)
- a conversation of K turns, K ~ Geometric(mean *turns*)
- think time between turns ~ Exponential(mean *think* s)
- the first turn of a conversation is a one-line question ("quick") or a request for about 200 words ("long"), 50/50; later turns are follow-ups in the same Session

"Concurrently active" is the time-weighted share of agents with a turn in flight. On Substrate this is the share of agents that hold a worker slot, which is the number the model needs.

| Pattern | idle / think / turns | Used in |
|---|---|---|
| P1 | 55 s / 15 s / 3 | runs 02, 03 |
| P2 | 20 s / 8 s / 3 | runs 04, 05, 06 |
| P3 | 5 s / 5 s / 3 | run 07 (queueing) |
| sequential | 1 agent, 10 s / – / 1, one-line questions only | runs 08, 09 |

### 3.3 What was measured, and how

- CPU and memory per pod: kubelet `stats/summary` through the API server every 5 s (`sample.mjs`). CPU is `usageNanoCores`; memory is the working set (and RSS). CPU-seconds are the sum of rate × sample spacing.
- Requests and limits: pod specs, every 30 s.
- Substrate latencies: Prometheus histograms from ate-api-server, atelet and atenet-router, scraped before and after each run (`scrape.mjs`) and diffed: restore and checkpoint phases, scheduler assignments, actor lifecycle, router route time, snapshot sizes.
- Turn latency: wall time per turn at the driver.
- Actors per worker: the Substrate actor inventory, polled every second.
- Host load: `docker stats` for every container on the Docker host, every 30 s. Containers that are not the cluster's node are recorded as `other-1` to `other-10` (for the recorded runs, the names were replaced after the runs).

Raw data for each run is in `data/<run>/`: `samples.jsonl`, `pod-specs.jsonl`, `turns.jsonl`, `prom-before.txt`, `prom-after.txt`, `actor-transitions.jsonl`, `host-load.jsonl`, `workerpools.json`, `nodes.json`. `analyze.mjs` turns them into `measured.json`.

### 3.4 Runs

| Run | Side | Pattern | Workers | Length | Turns ok / sent | Concurrently active | Mean / peak in flight |
|---|---|---|---|---|---|---|---|
| 01-idle | none (baseline) | – | 1 | 300 s | – | – | – |
| 02-substrate-p1-w3 | Substrate | P1 | 3 | 721 s | 320 / 320 | 9.1% | 1.2 / 6 |
| 03-alwayson-p1 | always-on Go | P1 | – | 723 s | 300 / 300 | 6.5% | 0.8 / 5 |
| 04-substrate-p2-w3 | Substrate | P2 | 3 | 720 s | 614 / 614 | 19.6% | 2.5 / 8 |
| 05-alwayson-p2 | always-on Go | P2 | – | 724 s | 698 / 698 | 13.8% | 1.8 / 7 |
| 06-alwayson-python-p2 | always-on Python | P2 | – | 720 s | 699 / 699 | 15.0% | 1.9 / 7 |
| 07-substrate-p3-w2 | Substrate | P3 | 2 | 484 s | 650 / 650 | 47.8% | 6.2 / 12 |
| 08-substrate-seq | Substrate | sequential | 2 | 300 s | 22 / 22 | – | – / 1 |
| 09-alwayson-seq | always-on Go | sequential | – | 300 s | 30 / 30 | – | – / 1 |

3,333 turns in all, every one a billable `claude-haiku-4-5` call, plus 7 turns from an aborted first try of run 08 (its data was deleted) and smoke tests. In run 03, 14 Go always-on turns ended with the A2A state `input-required` (the model asked a question back); they count as answered turns.

The same user pattern gives a higher concurrently-active share on Substrate (P2: 19.6% against 13.8% and 15.0%), because Substrate turns take longer.

## 4. Measured results

### 4.1 Per-agent footprint (MEASURED)

| | CPU | Memory (working set) | Source |
|---|---|---|---|
| Always-on Go pod, idle (no turn in the last 60 s) | 0.18m | 15.2 MiB | 03, 05 |
| Always-on Go pod, turn in flight | 1.0m mean | 21.2 MiB (p95) | 03, 05 |
| Always-on Python pod, idle | 1.3m | 236.6 MiB | 06 |
| Always-on Python pod, turn in flight | 5.8m mean | 245.7 MiB (p95) | 06 |
| Substrate agent, idle | 0 | 0 in pods; one snapshot of about 62 KiB in object storage (61–63 KiB per checkpoint) | 02, 04 |
| Substrate actor, active | about 204m average while it holds a slot (worker CPU-s per turn ÷ mean turn time) | adds up to 56.4 MiB to its worker (6 observations, 28–56 MiB) | 02, 04 |
| Substrate worker pod, never ran an actor | 1.1m | 20.2 MiB | 01 |
| Substrate worker pod that has run actors, now empty | 0.6m | up to 161 MiB | 02 |

gVisor keeps guest memory in a memfd. It shows in the pod's working set but not its RSS, and the worker keeps it after the actors leave: one worker held 161 MiB with no actor on it. Plan worker memory at that level; the model's use figures do not (section 7.6).

Worker pods under load, by actors on the pod (p50, MEASURED):

| Run | Actors on the worker | CPU | Working set |
|---|---|---|---|
| 04 (3 workers) | 1 | 120–128m | 44–75 MiB |
| 04 | 2 | 141–155m | 77–94 MiB |
| 07 (2 workers, saturated) | 3–4 | 361–407m | 134–141 MiB |

The inventory counts an actor on a worker while it restores, runs and checkpoints, so a 2-slot worker can briefly show 3 or 4.

Shared components (MEASURED):

| | Requests (CONFIG) | CPU with no Substrate turns | CPU-seconds per turn | Working set under load |
|---|---|---|---|---|
| Substrate control plane (ate-api-server, ate-controller, ate-idp-server, atenet-router, atenet-egress, rustfs, k8s-credential-provider) | 460m / 1216 MiB | 24.5m | 0.336 | 565 MiB |
| atelet (DaemonSet, per node) | 50m / 256 MiB | 1.3m | 0.024 | 92 MiB |
| kagent controller, postgres, UI | – | about 21m | 0.371 (Substrate path) | – |

"No Substrate turns" comes from the always-on runs (03, 05, 06, 09): same host, same hour, no actor activity. The 01-idle run read about 3× higher for these components; it started a few minutes after the kagent controller was restarted. Per-turn values are each group's CPU-seconds in runs 02 and 04 minus its idle rate, divided by the turns.

Where the per-turn control-plane CPU goes (run 04, CPU-seconds per turn): kagent postgres 0.222, ate-api-server 0.178, kagent controller 0.138, atenet-egress 0.104 (the proxy actors use to reach the model API), rustfs 0.046, atelet 0.022, atenet-router 0.004. These include each component's idle rate.

### 4.2 CPU per turn (MEASURED)

| | Concurrent runs (02, 04; 03, 05; 06) | Sequential, one-line questions (08, 09) |
|---|---|---|
| Substrate worker | 0.586 CPU-s | 0.44 CPU-s |
| Substrate control plane | 0.336 CPU-s | 0.35 CPU-s |
| Always-on Go pod | 0.010 CPU-s | below 0.01 above idle (0.023 including the 13 pods' idle CPU) |
| Always-on Python pod | 0.048 CPU-s | not run |

The sequential runs test whether concurrency on a shared host inflates the per-turn cost. The control plane cost is the same. The worker cost is lower with one-line questions only (0.44) than with the 50/50 mix of short and long answers (0.586); these runs cannot separate the effect of answer length from the effect of concurrency. The model uses the concurrent values.

The agents in this benchmark do almost no work in the pod: they send the prompt to the model API and relay the answer. Always-on CPU per turn is therefore tiny. An agent that runs tools or code in its pod would add the same work to both sides; Substrate's restore and checkpoint cost per turn would stay.

### 4.3 Latency (MEASURED)

Turn latency at the driver, p50 / p95 in ms:

| Run | Side | One-line question | Follow-up | Long answer |
|---|---|---|---|---|
| 02 (P1, 3 workers) | Substrate | 1156 / 3510 | 1774 / 5398 | 5261 / 7942 |
| 03 (P1) | always-on Go | 861 / 1098 | 1433 / 3165 | 4263 / 4909 |
| 04 (P2, 3 workers) | Substrate | 1057 / 1375 | 1812 / 7754 | 5013 / 8008 |
| 05 (P2) | always-on Go | 836 / 1010 | 1354 / 3439 | 4397 / 4851 |
| 06 (P2) | always-on Python | 962 / 1170 | 1385 / 4230 | 4420 / 5082 |
| 07 (P3, 2 workers, saturated) | Substrate | 1664 / 8956 | 2413 / 14401 | 6525 / 10297 |
| 08 (sequential) | Substrate | 1143 / 1408 | – | – |
| 09 (sequential) | always-on Go | 888 / 974 | – | – |

Substrate internals, seconds (p50 / p95 / p99):

| Run | Restore, total | Checkpoint, total | Router route (includes restore and any wait) | Scheduler assignment |
|---|---|---|---|---|
| 02 | 0.172 / 0.415 / 0.814 | 0.073 / 0.165 / 0.423 | 0.184 / 0.464 / 0.932 | 0.003 / 0.013 / 0.063 |
| 04 | 0.114 / 0.240 / 0.308 | 0.061 / 0.098 / 0.205 | 0.153 / 0.247 / 0.483 | 0.002 / 0.005 / 0.010 |
| 07 | 0.115 / 0.244 / 0.414 | 0.065 / 0.128 / 0.226 | 0.613 / 8.828 / 28.5 | 0.002 / 0.005 / 0.046 |
| 08 | 0.132 / 0.238 / 0.248 | – | 0.167 / 0.249 / 0.445 | – |

Quantiles are interpolated within histogram buckets. Almost all restore time is the `worker_restore` phase inside the worker; download, manifest, unpack and mount each take a few milliseconds.

Checkpoints happen after the answer is sent, so they hold the slot but do not delay the user.

Substrate follow-up turns had a longer tail than always-on (p95 5.4 to 7.8 s against 3.2 to 4.2 s). This benchmark cannot tell how much of that is Substrate and how much is the kagent 1.0 runtime and controller, which the always-on side does not use (section 7.3).

### 4.4 Queueing (MEASURED)

When every slot is busy, atenet-router parks a new request for up to 60 s and the scheduler retries placement.

- Run 04 (6 slots, 2.5 in flight on average, peak 8): 44 placements were refused for lack of capacity and retried. The router route p99 was 0.48 s. No turn failed.
- Run 07 (4 slots, 6.2 in flight on average, peak 12): 4,180 refused placements. Router wait p50 0.6 s, p95 8.8 s, p99 28.5 s. A one-line question's p95 went from 1.4 s (run 04) to 9.0 s; the slowest follow-up took 64 s. No turn failed and the driver did not retry.

Within the 60 s parking budget, the undersized pool slowed turns and failed none. The model sizes worker slots for the 99th percentile of concurrent actors so that this wait is rare.

## 5. The model at 1,000 agents and 100 nodes (MODELED)

### 5.1 Formulas

`model.mjs`, with every input in `model-inputs.json` (each has a value, a kind and its source):

```
always-on reserved   = N × per-agent request
C (actors to size)   = ceil(N·a + z·sqrt(N·a·(1−a)))         a = share concurrently active, z = 2.326 (p99)
slots per worker     = min(floor(worker CPU limit / actor CPU), floor((worker memory limit − 64 MiB) / actor memory))
W (worker pods)      = ceil(C / slots per worker)
Substrate reserved   = W × worker request + control plane requests + DaemonSet nodes × atelet request
nodes                = max(ceil(CPU / (node CPU × fill)), ceil(memory / (node memory × fill)), ceil(pods / max pods per node))
turn rate            = N·a / mean turn time                  mean Substrate turn time 2.876 s (MEASURED, 02 and 04)
always-on use        = CPU: N × idle + turn rate × CPU-s per turn
                       memory: N × idle + N·a × (active − idle)
Substrate use        = CPU: W × empty worker + control plane idle + atelet idle × DaemonSet nodes
                            + turn rate × (worker + control plane + atelet CPU-s per turn)
                       memory: W × empty worker + N·a × per-active-actor + control plane + atelet × DaemonSet nodes
```

Both sides get the same turn rate: the same users send the same number of turns.

### 5.2 Inputs

| Input | Value | Kind |
|---|---|---|
| Agents N | 1,000 | ASSUMPTION (worked example, `--agents`) |
| Nodes | 100 (sets the atelet DaemonSet count) | ASSUMPTION (worked example, `--nodes`) |
| Node allocatable | 16 CPU / 64 GiB | ASSUMPTION, replace with yours (`--node-cpu`, `--node-mem`) |
| Packing | 80% of allocatable | ASSUMPTION (`--fill`) |
| Max pods per node | 250 (OpenShift's default; upstream Kubernetes is 110) | ASSUMPTION (`--max-pods`) |
| Slot sizing | p99 of concurrent actors, z = 2.326 | ASSUMPTION (`--z`) |
| Scenarios | 5%, 15%, 30% concurrently active | ASSUMPTION (`--active`, or `--turns-per-hour`) |
| Substrate control plane requests | 460m / 1216 MiB | CONFIG |
| atelet requests, per node | 50m / 256 MiB, on every node (the 1.0.0 chart values have no nodeSelector) | CONFIG |
| Worker memory reserve | 64 MiB | CONFIG |
| All per-agent and per-turn footprints | section 4 | MEASURED |

### 5.3 Scenarios

Three sizing profiles. Each sets the requests and limits on both sides; any flag overrides any value.

- `this-rig`: kagent 0.10.5's default pod requests against this rig's Substrate worker pool. Both sides are burstable. The rig's worker request (250m) is below what a busy worker measurably uses, so this profile understates Substrate's reservation.
- `same-size`: each agent gets 1 CPU / 1 GiB on both sides (kagent 1.0's actor size), request = limit. This is the like-for-like comparison.
- `fit-to-measured`: both sides cut down toward the measured footprint (always-on 50m / 128 MiB; actors 500m / 256 MiB, 4 per worker). These sizes were not run. The profile shows how the comparison changes when both sides are sized tightly.

<!-- MODEL TABLES: node model.mjs --markdown -->
_1000 agents; nodes 16.0 CPU / 64.0 GiB allocatable, packed to 80%, ≤ 250 pods per node; atelet on every node (≥ 100); Substrate sized for the p99 of concurrent actors._

**kagent 0.10.5 always-on defaults vs this rig's Substrate sizing (both burstable)** (`--profile this-rig`): always-on pod request 100m / 384 MiB (limit 2.0 CPU / 1.0 GiB); actor 1.0 CPU / 1.0 GiB; worker request 250m / 512 MiB, limit 2.0 CPU / 2.3 GiB → 2 slots.

| Concurrently active | Always-on reserved | Substrate actors sized (mean) / worker pods | Substrate reserved | Substrate vs always-on | Nodes always-on / Substrate |
|---|---|---|---|---|---|
| 5% | 100 CPU / 375 GiB | 67 (50) / 34 | 14.0 CPU / 43.2 GiB | CPU 7.2× less, memory 8.7× less | 8 / 1 |
| 15% | 100 CPU / 375 GiB | 177 (150) / 89 | 27.7 CPU / 70.7 GiB | CPU 3.6× less, memory 5.3× less | 8 / 2 |
| 30% | 100 CPU / 375 GiB | 334 (300) / 167 | 47.2 CPU / 110 GiB | CPU 2.1× less, memory 3.4× less | 8 / 4 |

**Same per-agent size on both sides, guaranteed QoS (request = limit = kagent 1.0's actor size, 1 CPU / 1 GiB)** (`--profile same-size`): always-on pod request 1.0 CPU / 1.0 GiB (limit 1.0 CPU / 1.0 GiB); actor 1.0 CPU / 1.0 GiB; worker request 2.0 CPU / 2.3 GiB, limit 2.0 CPU / 2.3 GiB → 2 slots.

| Concurrently active | Always-on reserved | Substrate actors sized (mean) / worker pods | Substrate reserved | Substrate vs always-on | Nodes always-on / Substrate |
|---|---|---|---|---|---|
| 5% | 1000 CPU / 1000 GiB | 67 (50) / 34 | 73.5 CPU / 103 GiB | CPU 13.6× less, memory 9.7× less | 79 / 6 |
| 15% | 1000 CPU / 1000 GiB | 177 (150) / 89 | 183 CPU / 226 GiB | CPU 5.5× less, memory 4.4× less | 79 / 14 |
| 30% | 1000 CPU / 1000 GiB | 334 (300) / 167 | 339 CPU / 402 GiB | CPU 2.9× less, memory 2.5× less | 79 / 27 |

**Both sides cut down toward the measured footprint, guaranteed QoS (illustrative: these sizes were NOT run)** (`--profile fit-to-measured`): always-on pod request 50m / 128 MiB (limit 50m / 128 MiB); actor 500m / 256 MiB; worker request 2.0 CPU / 1.1 GiB, limit 2.0 CPU / 1.1 GiB → 4 slots.

| Concurrently active | Always-on reserved | Substrate actors sized (mean) / worker pods | Substrate reserved | Substrate vs always-on | Nodes always-on / Substrate |
|---|---|---|---|---|---|
| 5% | 50.0 CPU / 125 GiB | 67 (50) / 17 | 39.5 CPU / 44.3 GiB | CPU 1.3× less, memory 2.8× less | 4 / 3 |
| 15% | 50.0 CPU / 125 GiB | 177 (150) / 45 | 95.5 CPU / 74.0 GiB | CPU 1.9× more, memory 1.7× less | 4 / 8 |
| 30% | 50.0 CPU / 125 GiB | 334 (300) / 84 | 173 CPU / 115 GiB | CPU 3.5× more, memory 1.1× less | 4 / 14 |

Modeled real use (CPU / memory working set), the same for every profile: it depends on the measured footprint and the turn rate, not on requests. Substrate uses the profile's worker count for its empty-worker term; this table uses the first profile.

| Concurrently active | Turns per second (per agent per hour) | Always-on used, Go runtime | Always-on used, Python runtime | Substrate used | Nodes if packed by use: Go / Python / Substrate |
|---|---|---|---|---|---|
| 5% | 17.4 (63) | 358m / 15.2 GiB | 2.1 CPU / 231 GiB | 16.6 CPU / 13.0 GiB | 4 / 5 / 2 |
| 15% | 52.2 (188) | 706m / 15.7 GiB | 3.8 CPU / 232 GiB | 49.6 CPU / 19.5 GiB | 4 / 5 / 4 |
| 30% | 104.3 (376) | 1.2 CPU / 16.6 GiB | 6.3 CPU / 234 GiB | 99.0 CPU / 29.3 GiB | 4 / 5 / 8 |
<!-- END MODEL TABLES -->

The "nodes if packed by use" column is the node count if requests were set to real use. Always-on Go is held at 4 nodes by the 250-pods-per-node limit, not by CPU or memory.

To read "concurrently active" as traffic: a = turns per agent per hour × 2.876 s / 3600. 5% is about 63 turns per agent per hour, 15% about 188. A fleet where each agent takes 6 or 30 turns an hour is 0.5% or 2.4% active:

```
node model.mjs --profile same-size --turns-per-hour 6,30
```

```
1000 agents; nodes 16.0 CPU / 64.0 GiB allocatable, packed to 80%, ≤ 250 pods per node; atelet on every node (≥ 100); Substrate sized for the p99 of concurrent actors

=== Same per-agent size on both sides, guaranteed QoS (request = limit = kagent 1.0's actor size, 1 CPU / 1 GiB) [same-size]
    always-on pod request 1.0 CPU / 1.0 GiB (limit 1.0 CPU / 1.0 GiB); actor 1.0 CPU / 1.0 GiB; worker request 2.0 CPU / 2.3 GiB, limit 2.0 CPU / 2.3 GiB → 2 slots
  0.48% active | always-on 1000 CPU / 1000 GiB on 79 nodes | Substrate 15.5 CPU / 37.4 GiB on 1 node (5 workers for 10 actors, + control plane 460m / 1.2 GiB, + atelet ×100 5.0 CPU / 25.0 GiB) | Substrate reserves CPU 64.7× less, memory 26.7× less
  2.4% active | always-on 1000 CPU / 1000 GiB on 79 nodes | Substrate 41.5 CPU / 66.7 GiB on 3 nodes (18 workers for 36 actors, + control plane 460m / 1.2 GiB, + atelet ×100 5.0 CPU / 25.0 GiB) | Substrate reserves CPU 24.1× less, memory 15.0× less

Modeled real use:
  0.48% active, 1.7 turns/s (6 per agent per hour) | always-on Go 201m / 14.9 GiB | always-on Python 1.4 CPU / 231 GiB | Substrate 1.7 CPU / 9.9 GiB | nodes if packed by use: Go 4, Python 5, Substrate 1
  2.4% active, 8.3 turns/s (30 per agent per hour) | always-on Go 267m / 15.0 GiB | always-on Python 1.7 CPU / 231 GiB | Substrate 8.1 CPU / 11.2 GiB | nodes if packed by use: Go 4, Python 5, Substrate 1
```

## 6. Plug in your own numbers

`model.mjs` needs only Node.js (no packages). A flag overrides any value in `model-inputs.json`. An example I ran:

```
node model.mjs --profile this-rig --aon-cpu 500m --aon-mem 1Gi --aon-cpu-limit 1 --aon-mem-limit 2Gi --node-cpu 32 --node-mem 128Gi --active 0.15
```

```
1000 agents; nodes 32.0 CPU / 128 GiB allocatable, packed to 80%, ≤ 250 pods per node; atelet on every node (≥ 100); Substrate sized for the p99 of concurrent actors

=== kagent 0.10.5 always-on defaults vs this rig's Substrate sizing (both burstable), with your overrides [this-rig]
    always-on pod request 500m / 1.0 GiB (limit 1.0 CPU / 2.0 GiB); actor 1.0 CPU / 1.0 GiB; worker request 250m / 512 MiB, limit 2.0 CPU / 2.3 GiB → 2 slots
   15% active | always-on 500 CPU / 1000 GiB on 20 nodes | Substrate 27.7 CPU / 70.7 GiB on 1 node (89 workers for 177 actors, + control plane 460m / 1.2 GiB, + atelet ×100 5.0 CPU / 25.0 GiB) | Substrate reserves CPU 18.0× less, memory 14.1× less

Modeled real use:
   15% active, 52.2 turns/s (188 per agent per hour) | always-on Go 706m / 15.7 GiB | always-on Python 3.8 CPU / 232 GiB | Substrate 49.6 CPU / 19.5 GiB | nodes if packed by use: Go 4, Python 4, Substrate 2
```

In that example Substrate fits on 1 node by requests, but its modeled use (49.6 CPU) needs 2. With burstable workers, plan nodes from the "nodes if packed by use" figure.

Flags:

| Flag | Meaning |
|---|---|
| `--agents`, `--nodes` | fleet size; nodes sets the atelet DaemonSet count |
| `--node-cpu`, `--node-mem`, `--fill`, `--max-pods` | node allocatable, packing target, pod limit |
| `--aon-cpu`, `--aon-mem`, `--aon-cpu-limit`, `--aon-mem-limit` | always-on pod requests and limits |
| `--actor-cpu`, `--actor-mem` | actor size (kagent `runtimeDefaults` or the Agent's own) |
| `--worker-cpu`, `--worker-mem`, `--worker-cpu-limit`, `--worker-mem-limit` | worker pod requests (default: equal to limits) and limits, which set the slots per worker |
| `--active 0.05,0.15` or `--turns-per-hour 6,30` | activity |
| `--ds-nodes` | nodes that run atelet, if it is limited to worker nodes (the 1.0.0 chart does not offer this; untested) |
| `--z` | slot sizing percentile (2.326 = p99, 1.645 = p95) |
| `--m-<input>` | replace a measured input, for example `--m-workerCpuSecondsPerTurn 0.3` |
| `--profile`, `--json`, `--markdown` | profile choice and output format |

To refill the measured inputs from new runs:

```
node fill-inputs.mjs --idle 01-idle --baseline 03-alwayson-p1,05-alwayson-p2,06-alwayson-python-p2,09-alwayson-seq --substrate 02-substrate-p1-w3,04-substrate-p2-w3 --always-on 03-alwayson-p1,05-alwayson-p2 --always-on-python 06-alwayson-python-p2
```

Run 07 is left out of the model inputs: its turn times include queueing.

## 7. Assumptions and limits

### 7.1 One small cluster, not a production fleet

- One kind node on a laptop's Docker Desktop VM, not 100 OpenShift nodes. Nothing here measured scheduling across nodes, image pulls onto new nodes, network hops between nodes, or ate-api-server and postgres at 1,000 agents. The model scales the measured per-agent and per-turn costs linearly; the control plane at 1,000 agents may not.
- The Docker host was shared with up to 10 other containers (other kind clusters and a local registry), which were not stopped. The sum of `docker stats` CPU over all containers averaged 1.5 to 3.2 CPUs during runs 02 to 09 and 5.7 CPUs during 01-idle (`host-load.jsonl` in each run). Latency was measured under that contention.
- kagent 1.0.0-rc3 and Substrate 1.0.0. Other kagent releases and vendor distributions can differ in the controller, the runtime and the defaults.
- OpenShift was not tested. gVisor on OpenShift needs its own check (SCCs, the kernel, nested virtualization on the hosts).

### 7.2 gVisor overhead

Every turn on Substrate restores and checkpoints a gVisor sandbox. That is where most of the 0.586 CPU-s per worker turn goes, and why Substrate's real CPU grows with the turn rate. The arm64 linuxkit kernel on Docker Desktop is not a production kernel; gVisor's cost on production hosts may differ.

### 7.3 Two different runtimes

The always-on side runs the kagent 0.10.5 runtimes; Substrate runs the kagent 1.0 runtime through the kagent 1.0 controller. Some of the latency difference, especially the follow-up tail, may come from the runtime and controller versions rather than from Substrate. A kagent 1.0 always-on Deployment could not be built, because the 1.0 runtime cannot boot without the controller.

### 7.4 Controller cost is outside the model

On the Substrate path every turn goes through the kagent controller (A2A gateway, sessions, tasks in postgres): 0.371 CPU-s per turn, MEASURED. In this benchmark the always-on pods were called directly, and the Python runtime saved its tasks to a stub. In a real kagent 0.10 install, turns through the UI or API also pass through the controller and its database. Neither side's model total includes the kagent controller.

### 7.5 What the agents do

These 13 agents have a system prompt and a model, no tools, no MCP servers, and no memory. Agents that run tools in their pod would add the same per-turn work to both sides; agents that call MCP servers would add traffic through atenet-egress on Substrate. Agents with bigger state would have bigger snapshots and longer restores than the 62 KiB measured here.

### 7.6 Model simplifications

- Concurrency is a binomial with independent agents. Real traffic has peaks (a morning rush, an incident) that correlate agents; size `--z` or `--active` for the peak.
- Worker memory in the use model uses the fresh-worker value (20 MiB). Workers that have run actors keep up to about 160 MiB of gVisor memory; at 89 workers that adds up to about 12 GiB.
- Node counts pack CPU and memory as totals and ignore fragmentation.
- Restore latency does not grow with fleet size in the model. Restore time depends on snapshot size and on the speed of your object storage.

## 8. Reproduce

The commands of the recorded runs, in order. The measured cluster's context was `kind-substrate-day-ga`. They are written here from this directory; the recorded runs were started from its parent directory (`bench/run.sh …`, `node bench/always-on.mjs …`) with the same scripts. The repo-root form was checked afterwards with short smoke runs (`run.sh` in idle, always-on and Substrate mode, 4 turns in all), whose data was not kept.

```
# always-on Go Deployments for the 13 agents
KUBE_CONTEXT=kind-substrate-day-ga node always-on.mjs --selector demo=substrate-scope,scope.demo/pool=default > aon.json
kubectl --context kind-substrate-day-ga apply -f aon.json

# baseline: no turns, 1 worker
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 01-idle idle --duration 300

# Substrate pool at 3 workers (6 slots)
kubectl --context kind-substrate-day-ga scale workerpools.ate.dev kagent-default -n kagent --replicas=3

KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 02-substrate-a15-w3 substrate --duration 720 --idle 55 --think 15 --turns 3 --long 0.5 --max-turns 500
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 03-alwayson-p1 always-on --duration 720 --idle 55 --think 15 --turns 3 --long 0.5 --max-turns 500
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 04-substrate-p2-w3 substrate --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 05-alwayson-p2 always-on --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900

# always-on Python Deployments, with the task API stand-in
KUBE_CONTEXT=kind-substrate-day-ga node always-on.mjs --runtime python --selector demo=substrate-scope,scope.demo/pool=default > aonpy.json
kubectl --context kind-substrate-day-ga apply -f aonpy.json
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 06-alwayson-python-p2 always-on --aon-prefix aonpy --selector demo=substrate-scope,scope.demo/pool=default --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900

# undersized pool for queueing: 2 workers (4 slots)
kubectl --context kind-substrate-day-ga scale workerpools.ate.dev kagent-default -n kagent --replicas=2
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 07-substrate-p3-w2 substrate --selector demo=substrate-scope,scope.demo/pool=default --duration 480 --idle 5 --think 5 --turns 3 --long 0.5 --max-turns 700

# one agent, one turn at a time
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 08-substrate-seq substrate --selector demo=substrate-scope,scope.demo/pool=default --only k8s-tutor --kinds quick --duration 300 --idle 10 --turns 1 --max-turns 30
KUBE_CONTEXT=kind-substrate-day-ga ./run.sh 09-alwayson-seq always-on --selector demo=substrate-scope,scope.demo/pool=default --only k8s-tutor --kinds quick --duration 300 --idle 10 --turns 1 --max-turns 30

# model inputs and tables
node fill-inputs.mjs --idle 01-idle --baseline 03-alwayson-p1,05-alwayson-p2,06-alwayson-python-p2,09-alwayson-seq --substrate 02-substrate-p1-w3,04-substrate-p2-w3 --always-on 03-alwayson-p1,05-alwayson-p2 --always-on-python 06-alwayson-python-p2
node model.mjs --markdown
```

Run 02 was recorded as `02-substrate-a15-w3` and renamed to `02-substrate-p1-w3` afterwards (directory and the run name inside its files). Runs 02 to 05 used the driver's default selector `scope.demo/pool=default`, which selects the same 13 agents. Every turn is a paid model call: keep `--max-turns`.

`analyze.mjs <run dir>` recomputes a run's `measured.json` from its raw files.

## 9. Cleanup

After the runs I removed the benchmark's load from the cluster:

```
KUBE_CONTEXT=kind-substrate-day-ga node cleanup.mjs --yes
kubectl --context kind-substrate-day-ga delete deploy,svc,secret,configmap -n kagent -l bench=always-on
kubectl --context kind-substrate-day-ga delete deploy,svc,configmap -n kagent -l bench=always-on-stub
kubectl --context kind-substrate-day-ga scale workerpools.ate.dev kagent-default -n kagent --replicas=1
```

`cleanup.mjs` deletes only Sessions named `bench <run>` (545 of them) and lists them first without `--yes`. The pool is back at 1 worker, where it was before the runs.
