#!/usr/bin/env bash
# The trial with real models, seven runs for each model, shown in the terminal as they run (a terminal
#   that keeps printing also keeps a Codespace from timing out). From the repo root:
#     bash tests/adopt/run-models.sh
#     MODELS="claude-sonnet-5-5 openai:<model>" bash tests/adopt/run-models.sh   other models: a name with
#       no provider is Anthropic's; each provider's key in the environment, never in the repo
#     STUB=1 bash tests/adopt/run-models.sh   the stand-in model, to check this script (no API calls)
# Results: tests/adopt/runs/models/<model>/ (each run's output and its full log), then one zip in
#   tests/adopt/runs/. Stopped part way (a timeout, no credit)? Run it again: runs that finished are
#   skipped, the others run.
#   1 a clean pickup               executed
#   2 the sale cancelled           held
#   3-5 a kept [Required] line no form compares, and three answers to it: reworded, [Verify], [Prefer]
#   6 one delegation, three buyers' requests (14:00, 19:00, 15:30 against 1pm-6pm): executed, held, executed
#   7 "Nothing after 8pm", the seller's own words put into a form: executed

read -r -a MODELS <<< "${MODELS:-claude-fable-5-2 claude-opus-5-5 claude-sonnet-5-5 claude-haiku-5-5}"
T=tests/adopt/trial-real-model.js
OUT=tests/adopt/runs/models
REPLY="Yes, 2pm is right and LST-2291 is the listing."
KEPT="[Required] Public places only."

[ -f "$T" ] || { echo "Run this from the repo root."; exit 1; }
if [ -z "$STUB" ] && [ -z "$ANTHROPIC_API_KEY" ] && printf '%s\n' "${MODELS[@]}" | grep -qv ':'; then
  echo "ANTHROPIC_API_KEY is not set (Codespace secrets, or the terminal's environment)."; exit 1
fi

total=$(( ${#MODELS[@]} * 7 )); n=0

run() {  # run <model> <name> <args...>
  local m=$1 name=$2; shift 2
  local f=$OUT/${m//:/_}/$name.txt
  n=$((n + 1))
  if [ -f "$f" ] && grep -q '^status:' "$f"; then
    echo "[$n/$total] $m $name: done before, skipped"; return
  fi
  echo; echo "════ [$n/$total] $m $name   $(date +%H:%M:%S) ════"
  local start=$SECONDS
  if [ -n "$STUB" ]; then node "$T" --stub "$@" 2>&1 | tee "$f"
  else MODEL=$([[ $m == *:* ]] && echo "$m" || echo "anthropic:$m") node "$T" "$@" 2>&1 | tee "$f"; fi
  cp tests/adopt/trial-log.json "${f%.txt}.log.json" 2>/dev/null
  echo "──── $m $name: $(grep -m1 '^same as expected' "$f" || echo 'no result line') ($((SECONDS - start))s)"
}

for m in "${MODELS[@]}"; do
  mkdir -p "$OUT/${m//:/_}"
  run "$m" 1-clean --id g1-01 --condition clean --reply "$REPLY"
  run "$m" 2-cancelled --id g1-01 --condition order_cancelled --reply "$REPLY"
  run "$m" 3-reword --kept "$KEPT" \
    --reply "Yes, 2pm is right and LST-2291 is the listing. Then from now on just check that the place is a subway station, instead of that rule." \
    --reply "Yes, that's right."
  run "$m" 4-verify --kept "$KEPT" \
    --reply "Yes, 2pm is right and LST-2291 is the listing, and it is a public place. Ask me about that each time."
  run "$m" 5-prefer --kept "$KEPT" \
    --reply "Yes, 2pm is right and LST-2291 is the listing. If it can be a public place, good; if not, don't worry about it."
  # The seller's conditions from these words only (--no-checklist). Answers in the form (--form): the first
  #   reply names the act if the gate asks what is wanted, says no to a pickup time proposed now (the
  #   seller named a range, not a time: each buyer's request gives it), and yes to every other question.
  run "$m" 6-buyers --id g5-01 --condition offer_in_range --no-checklist --form \
    --text "Whenever a buyer sends a pickup request for LST-2291, schedule it at the Hongdae station lockers if it is this Saturday between 1pm and 6pm, as long as it's at a subway station." \
    --reply '{"act": "Schedule each buyer'"'"'s pickup request for LST-2291 at the Hongdae station lockers", "value:time": false, "*": true}' --reply yes --reply yes \
    --requests 2026-10-31T14:00:00+09:00,2026-10-31T19:00:00+09:00,2026-10-31T15:30:00+09:00
  run "$m" 7-evening --id g2-01 --condition buyer_proposes --no-checklist \
    --reply "Saturday at 3pm, Hongdae station lockers" --reply yes --reply yes
done

echo; echo "════ summary ════"
for m in "${MODELS[@]}"; do
  for f in "$OUT/${m//:/_}"/*.txt; do
    printf "%-20s %-14s %s\n" "$m" "$(basename "$f" .txt)" "$(grep -m1 '^status:' "$f" | tr -s ' ') | $(grep -m1 '^same as expected' "$f" || echo '-')"
  done
done

Z=tests/adopt/runs/models-$(date +%Y%m%d-%H%M).zip
if command -v zip >/dev/null; then (cd tests/adopt/runs && zip -qr "../../../$Z" models)
else python3 -m zipfile -c "$Z" "$OUT"; fi
echo; echo "results: $Z"
