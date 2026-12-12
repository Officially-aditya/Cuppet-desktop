#!/usr/bin/env bash
# Zero-cost masked-policy smoke test: real Cuppet runtime + TST, fake Kiro agent.
set -u
cd "$(dirname "$0")/../.."
W=.benchmark-results/kiro-vs-cuppet/mask-smoke
TASK=${1:-csv-quoted}
rm -f "$W/report.json" "$W/record.jsonl"
node benchmarks/kiro-native-vs-cuppet/reset.mjs "$W/work" "$TASK" >/dev/null
(cd "$W/work" && npm install --silent >/dev/null 2>&1 || true)
FAKE_ACP_LOG="$PWD/.benchmark-results/kiro-vs-cuppet/masked-vs-cuppet-v2/logs/expr.r1.cuppet-masked.acp.jsonl" \
FAKE_ACP_REPORT="$PWD/$W/report.json" \
node scripts/run-provider-benchmark.mjs --task-id smoke --project "$W/work" --prompt smoke \
  --provider-id kiro --model claude-haiku-5.5 --effort max --policy masked \
  --cli-command "$PWD/benchmarks/kiro-native-vs-cuppet/fake-acp-agent.mjs" \
  --turn-timeout-ms 90000 --output "$W/record.jsonl" >"$W/stdout.log" 2>"$W/stderr.log"
echo "runner exit $?"
[ -f "$W/report.json" ] || { echo 'no report'; tail -c 1500 "$W/stderr.log"; tail -c 800 "$W/stdout.log"; exit 1; }
node -e '
const fs = require("fs");
const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
for (const c of r.checks) console.log(c.ok ? "PASS" : "FAIL", c.name, c.ok ? "" : "\n   " + c.detail.replace(/\n/g, "\n   "));
const rec = fs.existsSync(process.argv[2]) ? JSON.parse(fs.readFileSync(process.argv[2], "utf8").trim().split("\n").pop()) : null;
const e = rec?.execution ?? rec?.metrics ?? {};
console.log(Object.fromEntries(Object.entries(e).filter(([k]) => /mask|unmasked|rawReads|shellCalls/i.test(k))));
const failed = r.checks.filter((c) => !c.ok).length;
console.log(`${r.checks.length - failed}/${r.checks.length} checks passed`);
process.exit(failed ? 1 : 0);
' "$W/report.json" "$W/record.jsonl"
