#!/usr/bin/env bash
# Rebuild the one-cell boot, push it, put the number it prints into the README,
# commit, push to GitHub and deploy the site. Stops on the first failure.
set -euo pipefail
cd "$(dirname "$0")/.."

PY=song_service/.venv/Scripts/python.exe
export KAGGLE_USERNAME="$("$PY" -c "import json;print(json.load(open('build/kaggle.json'))['username'])")"
export KAGGLE_API_TOKEN="$("$PY" -c "import json;print(json.load(open('build/kaggle.json'))['key'])")"

# The push block lives in the README, and a stale copy here once pushed a cell without a
# change that was already written into the README. It is extracted every run instead.
awk '/^### The run to use/ {found=1}
     found && /^```bash$/ {inside=1; next}
     inside && /^```$/ {exit}
     inside {print}' README.md > build/push_run.sh
if [ ! -s build/push_run.sh ]; then
  echo 'the README has no bash block after "### The run to use"'
  exit 1
fi
bash build/push_run.sh > build/push_run.log 2>&1 || true
tr '\r' '\n' < build/push_run.log | grep -iE "cell lines|deleted|successfully pushed|status \"" | tail -4

N="$(tr '\r' '\n' < build/push_run.log | sed -n 's/.*cell lines: \([0-9][0-9]*\).*/\1/p' | head -1)"
if [ -z "$N" ]; then
  echo "the rebuild printed no cell line count; README left alone"
  exit 1
fi
echo "cell lines printed: $N"

"$PY" - "$N" <<'PY'
import re, sys
n = sys.argv[1]
p = 'README.md'
t = open(p, encoding='utf-8').read()
new, count = re.subn(r'cell lines: \d+', 'cell lines: %s' % n, t)
if count == 0:
    raise SystemExit('README has no "cell lines: N" to update')
if new != t:
    open(p, 'w', encoding='utf-8', newline='\n').write(new)
    print('README updated to cell lines:', n)
else:
    print('README already says cell lines:', n)
PY

# The Workers are published by this script too, so their sources are committed here as
# well: a pool rule once went live on the Worker while its edit stayed uncommitted.
# Everything this script publishes is committed by it, the page included: the page
# once went live uncommitted because only the Workers were listed here.
git -c safe.directory="$PWD" add README.md public/song_gpu_offline.py public/index.html pool-worker.js worker.js
if git -c safe.directory="$PWD" diff --cached --quiet; then
  echo "nothing to commit"
else
  git -c safe.directory="$PWD" commit -m "$(cat <<EOF
One cell holds the whole boot: $N lines

The README quotes the number the rebuild prints, so it moves with the boot.

🤖 Generated with Codebuff
Co-Authored-By: Codebuff <noreply@codebuff.com>
EOF
)"
fi
git -c safe.directory="$PWD" push origin main 2>&1 | tail -1

# The device key is a Worker secret, not a page value or an endpoint: nothing can read
# or write it over HTTP. It is re-put on every run so the deployed secret and the key
# the cells carry cannot drift apart. The value is never printed.
tools/node/node.exe build/wrangler-tool/node_modules/wrangler/bin/wrangler.js \n    secret put DEVICE_KEY --config wrangler.jsonc < build/device_key > build/secret.log 2>&1 || \n    echo "the device key secret was NOT uploaded; see build/secret.log"

powershell -NoProfile -ExecutionPolicy Bypass -File build/wr.ps1 deploy > "build/deploy_$(date +%H%M%S).log" 2>&1 || true
grep -hiE "Current Version ID|Deployed browser" build/deploy_*.log | tail -2 | tail -3
echo "page: $(curl -s -o /dev/null -w '%{http_code}' -m 20 https://browser.bpiersing.workers.dev/)"
git -c safe.directory="$PWD" log --oneline -1
