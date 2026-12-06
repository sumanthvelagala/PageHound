#!/usr/bin/env bash
# runAllEval.sh — Run MemDev eval across all SWE-bench Verified repos
#
# Usage:
#   ./runAllEval.sh              # run all repos (skips already-completed tasks)
#   ./runAllEval.sh --score      # score all repos with Docker after eval
#   ./runAllEval.sh --tasks 5    # limit N tasks per repo (for testing)
#
# Runs with --resume so it's safe to stop and restart at any time.
# Results: browser/memdev-results/<repo>/

set -euo pipefail
cd "$(dirname "$0")"

SCORE=0
TASKS_FLAG=""

for arg in "$@"; do
  case "$arg" in
    --score)   SCORE=1 ;;
    --tasks=*) TASKS_FLAG="--tasks=${arg#--tasks=}" ;;
    --tasks)   shift; TASKS_FLAG="--tasks=$1" ;;
  esac
done

# Medium tier: small + medium repos (flask → xarray), excludes scikit-learn, matplotlib, sphinx, sympy, django
REPOS=(
  "pallets/flask"
  "mwaskom/seaborn"
  "psf/requests"
  "pylint-dev/pylint"
  "pytest-dev/pytest"
  "astropy/astropy"
  "pydata/xarray"
)

echo "=== MemDev Full Eval ==="
echo "Repos: ${#REPOS[@]} | score: $SCORE"
echo "Started: $(date)"
echo ""

for repo in "${REPOS[@]}"; do
  echo "━━━ $repo ━━━"
  npx tsx memdevEval.ts --repo="$repo" --resume $TASKS_FLAG
  echo ""
done

echo "=== Eval phase complete: $(date) ==="

if [ "$SCORE" -eq 1 ]; then
  for repo in "${REPOS[@]}"; do
    echo "━━━ scoring $repo ━━━"
    npx tsx memdevEval.ts --repo="$repo" --score
    # Clean up Docker images after scoring to save disk (~500MB per task)
    echo "  Cleaning up Docker images for $repo..."
    docker images --format '{{.Repository}}:{{.Tag}}' | grep "swebench/sweb.eval" | xargs -r docker rmi --force 2>/dev/null || true
    docker system prune -f 2>/dev/null || true
    echo "  Done."
    echo ""
  done
fi

echo "=== All repos done: $(date) ==="

if [ "$SCORE" -eq 1 ]; then
  # Print combined summary
  python3 - <<'PYEOF'
import json, glob, os

results_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'memdev-results')
repos = sorted(os.listdir(results_dir)) if os.path.exists(results_dir) else []

total_wo = total_wi = total_n = 0
print(f"\n{'Repo':<45} {'Without':>8} {'With':>6} {'Delta':>7}")
print('─' * 70)

for slug in repos:
    rdir = os.path.join(results_dir, slug)
    wo_files = sorted(glob.glob(os.path.join(rdir, '*without*.json')))
    wi_files = sorted(glob.glob(os.path.join(rdir, '*with-memory*.json')))
    if not wo_files or not wi_files:
        continue
    wo = json.load(open(wo_files[-1]))
    wi = json.load(open(wi_files[-1]))
    n  = wo['submitted_instances']
    r_wo = wo['resolved_instances']
    r_wi = wi['resolved_instances']
    delta = r_wi - r_wo
    sign = '+' if delta > 0 else ''
    print(f"{slug:<45} {r_wo}/{n:>2}    {r_wi}/{n:>2}  {sign}{delta:>4}")
    total_wo += r_wo
    total_wi += r_wi
    total_n  += n

print('─' * 70)
delta = total_wi - total_wo
sign = '+' if delta > 0 else ''
print(f"{'TOTAL':<45} {total_wo}/{total_n}  {total_wi}/{total_n}  {sign}{delta}")
pct_wo = 100*total_wo/total_n if total_n else 0
pct_wi = 100*total_wi/total_n if total_n else 0
print(f"\nWithout memory: {pct_wo:.1f}%")
print(f"With memory:    {pct_wi:.1f}%")
print(f"Delta:          {'+' if delta>=0 else ''}{pct_wi-pct_wo:.1f}pp")
PYEOF
fi
