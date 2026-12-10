#!/usr/bin/env bash
# One benchmark run: histogram snapshot, resource sampler, load driver,
# histogram snapshot, analysis. Everything lands in data/<name>/.
#
#   KUBE_CONTEXT=<context> ./run.sh <name> substrate  --duration 720 --idle 55 --think 15 --turns 3 --max-turns 500
#   KUBE_CONTEXT=<context> ./run.sh <name> always-on  --duration 720 --idle 55 --think 15 --turns 3 --max-turns 500
#   KUBE_CONTEXT=<context> ./run.sh <name> idle       --duration 300      # sample only, no load
#
# Every turn is a billable call to the cluster's ModelConfig: keep --max-turns.
set -euo pipefail
cd "$(dirname "$0")"
NAME=${1:?run name}; MODE=${2:?substrate|always-on|idle}; shift 2
export KUBE_CONTEXT=${KUBE_CONTEXT:?set KUBE_CONTEXT to the kube context of the cluster to measure}
OUT=data/$NAME
mkdir -p "$OUT"
DUR=600; prev=""
for a in "$@"; do [ "$prev" = "--duration" ] && DUR=$a; prev=$a; done

kubectl --context "$KUBE_CONTEXT" get workerpools.ate.dev -n kagent -o json > "$OUT/workerpools.json"
kubectl --context "$KUBE_CONTEXT" version -o json > "$OUT/k8s-version.json" 2>/dev/null || true
node scrape.mjs --out "$OUT" --label before
node sample.mjs --out "$OUT" --every 5 --duration $((DUR + 120)) & SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT
sleep 10   # a few samples before the first turn
if [ "$MODE" = idle ]; then
  printf '{"mode":"idle","run":"%s","agents":[],"startedAt":"%s"}\n' "$NAME" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$OUT/drive-meta.json"
  sleep "$DUR"
  printf '{"endedAt":"%s","elapsedS":%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$DUR" > "$OUT/drive-summary.json"
else
  POLL=""; [ "$MODE" = substrate ] && POLL="--poll-actors 1000"
  node drive.mjs --mode "$MODE" --out "$OUT" --run "$NAME" $POLL "$@" 2>&1 | tee "$OUT/drive.log"
fi
sleep 20   # let CPU rates and memory settle into the last samples
kill -INT $SAMPLER; wait $SAMPLER || true
node scrape.mjs --out "$OUT" --label after
node analyze.mjs "$OUT" > /dev/null
echo "done: $OUT/measured.json"
