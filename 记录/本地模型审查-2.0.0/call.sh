#!/bin/bash
# bash: capture $? after python call = PowerShell $LASTEXITCODE equivalent
set -u
PROMPT="${1:?prompt file}"
OUT="${2:?out file}"
MAXTOK="${3:-2500}"
MODEL="${LOCAL_REVIEW_MODEL:-strata-swift-iq3xxs-text}"
export PROMPT OUT MAXTOK MODEL
python3 - <<'PY'
import json, os, time, urllib.request
prompt = open(os.environ['PROMPT'], encoding='utf-8').read()
body = {
    "model": os.environ['MODEL'],
    "messages": [
        {"role": "system", "content": "You are a meticulous senior code and UI reviewer. Reply in concise Chinese. Only report findings you can tie to a concrete file/line or a concrete observed behavior; mark severity P0/P1/P2 and category. If uncertain, say so."},
        {"role": "user", "content": prompt},
    ],
    "temperature": 0.1,
    "max_tokens": int(os.environ['MAXTOK']),
    "stream": False,
}
req = urllib.request.Request("http://127.0.0.1:1234/v1/chat/completions", data=json.dumps(body).encode('utf-8'), headers={"Content-Type": "application/json"})
op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
t0 = time.time()
raw = op.open(req, timeout=2400).read().decode('utf-8', 'replace')
d = json.loads(raw)
text = d.get('choices', [{}])[0].get('message', {}).get('content', '')
usage = d.get('usage', {})
open(os.environ['OUT'], 'w', encoding='utf-8').write(text)
open(os.environ['OUT'] + '.meta.json', 'w', encoding='utf-8').write(json.dumps({"model": os.environ['MODEL'], "elapsed_s": round(time.time()-t0, 1), "usage": usage, "prompt_chars": len(prompt), "out_chars": len(text)}, ensure_ascii=False))
print("OK model=%s elapsed=%.1fs prompt_chars=%d out_chars=%d usage=%s" % (os.environ['MODEL'], time.time()-t0, len(prompt), len(text), json.dumps(usage)))
assert os.path.getsize(os.environ['OUT']) > 0, 'empty output'
PY
rc=$?
if [ $rc -eq 0 ]; then
  if [ ! -s "$OUT" ]; then echo "empty output"; rc=1; fi
fi
if [ $rc -eq 0 ]; then echo "marker=ok"; else echo "marker=fail"; exit 1; fi
echo "GATE cmd='bash /tmp/local-review/call.sh' exit=$rc files=$OUT"
exit $rc
