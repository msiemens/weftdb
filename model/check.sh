#!/usr/bin/env bash
# Weft Quint verification suite.
#   ./check.sh              typecheck + tests + invariants + mutation
#   ./check.sh quick        typecheck + tests
#   ./check.sh vacuity      report reached theorem antecedents
#   ./check.sh mutation     verify §8.1 defect detection
#   ./check.sh soak         run deep relations
#   ./check.sh all          everything
# Tunables
#   SAMPLES=800 STEPS=120 SEEDS="5 13 29" ./check.sh
#   CHECK_LOG=path

set -uo pipefail
cd "$(dirname "$0")"

LOG="${CHECK_LOG:-check.log}"

# Mirror output to the terminal and an ANSI-free, line-buffered log.
# GNU sed: -u unbuffered. BSD/macOS sed: -l line-buffered. GNU -l is --line-length.
strip_ansi() {
  if sed --version >/dev/null 2>&1; then
    sed -u 's/\x1b\[[0-9;]*m//g'
  else
    sed -l 's/\x1b\[[0-9;]*m//g'
  fi
}
exec > >(tee >(strip_ansi > "$LOG")) 2>&1

printf 'weft check.sh - %s\n' "$(date '+%Y-%m-%d %H:%M:%S')"
printf 'mode=%s log=%s\n' "${1:-default}" "$LOG"
printf 'quint %s\n' "$(quint --version 2>/dev/null || echo '(version unknown)')"

# Record completion status on exit or interruption.
finish() {
  status=$?
  printf '\nfinished %s (exit %s)\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$status"
  # Allow tee to flush the log.
  sleep 0.2
}
trap finish EXIT

# Preserve explicit soak parameters.
SAMPLES_SET="${SAMPLES:+yes}"
STEPS_SET="${STEPS:+yes}"
SEEDS_SET="${SEEDS:+yes}"

SAMPLES="${SAMPLES:-500}"
STEPS="${STEPS:-100}"
SEEDS="${SEEDS:-5 13 29}"
MODE="${1:-default}"

FAILURES=0
pass() { printf '  \033[32mok\033[0m   %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
head1() { printf '\n\033[1m%s\033[0m\n' "$1"; }

# Typecheck
head1 "Typecheck"
for f in basicSpells.qnt weft_types.qnt weft.qnt weft_tests.qnt; do
  if quint typecheck "$f" >/dev/null 2>&1; then pass "$f"; else fail "$f"; fi
done

# Scenarios
head1 "Scenario runs (reachability witnesses)"
TEST_OUT=$(quint test weft_tests.qnt 2>&1)
if printf '%s' "$TEST_OUT" | grep -qE '^\s+[0-9]+\) '; then
  fail "quint test"
  printf '%s\n' "$TEST_OUT" | grep -E '^\s+[0-9]+\) '
else
  pass "$(printf '%s' "$TEST_OUT" | grep -oE '[0-9]+ passing' | head -1)"
fi

# Invariants
# main | step relation | invariant | depth multiplier
# Tombstone and quarantine relations use greater search depth.
CONFIGS='
weftSmall|step|allInvariants|1
weftSmall|stepBenign|benignInvariants|1
weftSmall|stepConflict|allTheorems|1
weftSmall|stepTombstone|allTheorems|3
weftSmall|stepRecovery|allTheorems|1
weftSmall|stepLinearize|allTheorems|1
weftSmall|stepQuarantine|allTheorems|4
weftSmall|stepClientTxn|allInvariants|1
weftTiny|step|allInvariants|1
weftTiny|stepBenign|benignInvariants|1
'

run_invariants() {
  head1 "${2:-Invariants}  (samples=$SAMPLES steps=$STEPS seeds='$SEEDS')"
  printf '%s\n' "$1" | while IFS='|' read -r main relation inv mult; do
    [ -z "$main" ] && continue
    depth=$((STEPS * mult))
    for seed in $SEEDS; do
      label="$main / $relation / $inv / seed $seed"
      # Suppress final states and isolate Quint from the configuration stream.
      out=$(quint run weft.qnt --main="$main" --step="$relation" \
              --invariant="$inv" --max-steps="$depth" --verbosity=1 \
              --max-samples="$SAMPLES" --seed="$seed" 2>&1 </dev/null)
      if printf '%s' "$out" | grep -q '\[violation\]'; then
        printf '  \033[31mFAIL\033[0m %s\n' "$label"
        printf '%s\n' "$out" | grep -E 'reproduce' | head -1
        echo FAILED >> .check_failures
      else
        printf '  \033[32mok\033[0m   %s\n' "$label"
      fi
    done
  done
}

# Vacuity
# Report each antecedent under its targeted step relation.
VACUITY='
weftSmall|stepBenign|1|w_ante_8_2 w_ante_8_3 w_ante_8_8 w_ante_8_9 w_ante_8_12 w_ante_8_17 w_ante_8_22 w_ante_8_31 w_ante_8_33 w_ante_8_41 w_ante_notify_1 w_ante_notify_coalesce
weftSmall|step|1|w_ante_8_4 w_ante_8_6 w_ante_8_7 w_ante_8_19 w_ante_8_34 w_ante_8_38 w_ante_8_40
weftSmall|stepStale|4|w_ante_8_1
weftSmall|stepRecovery|1|w_ante_8_5 w_ante_8_16 w_ante_8_18 w_ante_multi_writer_records w_ante_local_record_gc
weftSmall|stepConflict|1|w_ante_8_9b w_ante_8_13 w_ante_8_21 w_ante_8_25 w_ante_8_35 w_ante_8_36
weftSmall|stepTombstone|3|w_ante_8_20 w_ante_8_26 w_ante_8_27 w_ante_8_28
weftSmall|stepQuarantine|4|w_missing_row w_ante_8_24
'

run_vacuity() {
  head1 "Theorem antecedents reached  (0% = the theorem passes vacuously; seeds='$SEEDS')"
  printf '%s\n' "$VACUITY" | while IFS='|' read -r main relation mult wits; do
    [ -z "$main" ] && continue
    samples_file=$(mktemp "${TMPDIR:-/tmp}/vacuity.XXXXXX")
    for seed in $SEEDS; do
      out=$(quint run weft.qnt --main="$main" --step="$relation" \
              --invariant=allInvariants --max-steps="$((STEPS * mult))" \
              --verbosity=1 --max-samples="$SAMPLES" --seed="$seed" \
              --witnesses $wits 2>&1 </dev/null)
      printf '%s\n' "$out" | strip_ansi | grep -E 'was witnessed' \
        | sed -E "s/^([A-Za-z0-9_]+) was witnessed in ([0-9]+) trace\(s\) out of ([0-9]+) explored.*/\1 $seed \2 \3/" \
        >> "$samples_file"
    done
    for witness in $wits; do
      awk -v w="$witness" '
        $1 == w {
          n = $3 + 0; m = $4 + 0
          pct = (m > 0) ? (100.0 * n / m) : 0
          printf "%s:%d/%d(%.2f%%) ", $2, n, m, pct
          sumN += n; sumM += m
          if (!seen || pct < minp) minp = pct
          if (!seen || pct > maxp) maxp = pct
          seen = 1
        }
        END {
          if (seen) {
            pooled = (sumM > 0) ? (100.0 * sumN / sumM) : 0
            printf " pooled %d/%d(%.2f%%) range %.2f%%-%.2f%%\n", sumN, sumM, pooled, minp, maxp
          } else {
            printf " not reported by quint\n"
          }
        }
      ' "$samples_file" | sed "s|^|    $relation  $witness  |"
    done
    rm -f "$samples_file"
  done
  printf '\n  Antecedents at 0%% pooled across every seed rest entirely on the\n'
  printf '  scripted runs in weft_tests.qnt. See README.md for why the\n'
  printf '  conflict-dependent ones need their own step relation.\n\n'
  printf '  Four are expected to read 0%% pooled across every seed and are\n'
  printf '  covered by assertion instead:\n'
  printf '    w_ante_8_16   restoreBeforeFloorTest             needs a second\n'
  printf '                  row aged out to lift the floor past a restored\n'
  printf '                  generation\n'
  printf '    w_ante_8_9b   hlcReuseIsRejectedTest             needs a client\n'
  printf '                  clock rollback, which is scaffolding, not a step\n'
  printf '                  action\n'
  printf '    w_ante_8_24   setAfterHardPurgeIsMissingRowTest  needs a create,\n'
  printf '                  send, admit, and pull/apply round trip before the\n'
  printf '                  scaffolded purge, then the same round trip again\n'
  printf '                  after it, to carry the rejection into TxQuarantined\n'
  printf '    w_ante_8_41   visibleProjectionConvergesForSameSchemaClientsTest\n'
  printf '                  needs two clients simultaneously quiescent, which a\n'
  printf '                  random walk of competing actions almost never lands\n'
  printf '                  on exactly\n'
  printf '  All four runs assert the state their witness names, so none can\n'
  printf '  silently stop covering its theorem. A witness at 0%% on some seeds\n'
  printf '  but not others is spread, not a finding; only 0%% pooled across\n'
  printf '  every seed calls for investigation.\n'
}

# Mutation detection
# Require detection of a commit using stale pre-lock authority.
MUTATION_MIN_SAMPLES=500
MUTATION_MIN_DEPTH=800

run_mutation() {
  head1 "Mutation detection  (a violation is the PASSING result)"
  depth=$((STEPS * 8))
  [ "$depth" -lt "$MUTATION_MIN_DEPTH" ] && depth=$MUTATION_MIN_DEPTH
  samples=$SAMPLES
  [ "$samples" -lt "$MUTATION_MIN_SAMPLES" ] && samples=$MUTATION_MIN_SAMPLES
  out=$(quint run weft.qnt --main=weftSmall --step=stepStale \
          --invariant=allTheorems --max-steps="$depth" --verbosity=1 \
          --max-samples="$samples" --seed=5 2>&1 </dev/null)
  if printf '%s' "$out" | grep -q '\[violation\]'; then
    pass "stale-authority commit detected by allTheorems"
  else
    fail "stale-authority commit NOT detected - flags are dead, theorems vacuous"
  fi
}

# Deep invariant configurations
SOAK_CONFIGS='
weftSmall|step|allInvariants|1
weftSmall|stepConflict|allTheorems|2
weftSmall|stepTombstone|allTheorems|4
weftSmall|stepQuarantine|allTheorems|5
weftSmall|stepRecovery|allTheorems|2
weftSmall|stepClientTxn|allInvariants|2
'
SOAK_SEEDS="${SOAK_SEEDS:-5 13 29 41}"

rm -f .check_failures
case "$MODE" in
  quick)    ;;
  vacuity)  run_vacuity ;;
  mutation) run_mutation ;;
  soak)     [ -z "$SAMPLES_SET" ] && SAMPLES=1200
            [ -z "$STEPS_SET" ]   && STEPS=250
            [ -z "$SEEDS_SET" ]   && SEEDS="$SOAK_SEEDS"
            run_invariants "$SOAK_CONFIGS" "Soak"; run_mutation ;;
  all)      run_invariants "$CONFIGS"; run_mutation; run_vacuity ;;
  *)        run_invariants "$CONFIGS"; run_mutation ;;
esac

[ -f .check_failures ] && FAILURES=$((FAILURES + $(wc -l < .check_failures)))
rm -f .check_failures
rm -rf _apalache-out

head1 "Summary"
if [ "$FAILURES" -eq 0 ]; then
  printf '  \033[32mall checks passed\033[0m\n\n'
  exit 0
else
  printf '  \033[31m%d check(s) failed\033[0m\n\n' "$FAILURES"
  exit 1
fi
