# Kiro native vs Kiro inside Cuppet

Measures whether running Kiro through Cuppet costs more and/or solves more tasks than running `kiro-cli` on its own, with the same model and effort.

## Arms

- **native**: `kiro-cli chat --agent-engine v3 --output-format stream-json --trust-all-tools --trust-workspace --model <m> --effort <e> "<prompt>"`, run in the work directory.
- **cuppet**: `scripts/run-provider-benchmark.mjs --provider-id kiro --policy optimized`, i.e. the real `RuntimeService` driving `kiro-cli acp --agent-engine=v3` with Cuppet's MCP tools, injected policy/context blocks and guarded auto mode. `kiro-cli` is wrapped by `kiro-acp-tap.mjs`, which forwards stdio unchanged and logs every ACP line.

Both arms get the identical task prompt, start from the identical fixture (`reset.mjs`), and are scored by the same hidden tests (`verify.mjs`). Arm order alternates per task and repetition.

## Metrics

All cost numbers come from Kiro's own ACP metadata, which both arms emit in the same format:

- `credits`: sum of `_meta.kiro.promptTurnSummaries[].usage` from `turn_completion` events (what Kiro bills).
- `modelRequests`: number of `requestIds` per turn.
- `maxContextPct`: peak `usagePercentage` of the model's context window.
- `contextBreakdown`: largest token count Kiro reported per category (built-in tools, MCP tools, prompts, responses).
- tool calls, tool result size, prompt characters sent.

Correctness: visible test suite passes, hidden acceptance tests pass, original test files kept, plus task-specific checks (pagination test untouched, no `calcTotal` left after the rename).

## Run

```bash
node benchmarks/kiro-native-vs-cuppet/self-check.mjs      # every task fails on the fixture and passes with its reference solution
node scripts/run-kiro-native-vs-cuppet.mjs --reps 3 --model claude-haiku-5.5 --effort max
```

Output goes to `.benchmark-results/kiro-vs-cuppet/<run>/`: `results.jsonl`, `summary.md`, `summary.json`, raw ACP logs under `logs/`.

Useful flags: `--tasks a,b`, `--arms native` (screening), `--rep-start N` (split reps across parallel
processes, each with its own `--out-dir`), `--run-timeout-ms` (default 25 minutes; use 60 for `combo`).

## Task fixtures

Each task in `tasks.json` starts from its `fixture` directory (default `fixture/`). A task's `hiddenEnv` is
added to the environment of its hidden tests only (billing-audit and combo use a fixed `TZ` so local-time
bugs show up on any machine).

- `fixture/`: the original small and medium tasks.
- `fixture-hard/`: semver, cron, expr, ledger-audit.
- `fixture-billing/` (billing-audit): 17 seeded bugs across 9 modules, each contradicting a doc comment.
- `fixture-sheet/` (sheet): finish a spreadsheet engine from `src/sheet/SPEC.md`.
- `fixture-queue/` (queue): implement a promise task queue from its doc comment.
- `fixture-regex/` (regex): a regex engine with JavaScript semantics, written without RegExp; scored against
  the real JS engine, including 1,800 generated differential cases.
- `fixture-combo/` (combo): billing-audit, sheet and queue in one session.

The spec/test agreement of the billing-audit, sheet, queue and regex tasks was reviewed independently and
the findings fixed before any provider run.

## Known limits

- The Cuppet arm uses the benchmark runner's no-op background worker, so post-turn memory work the desktop app may do is not included in its cost.
- The runner sets `CUPPET_PE3=0`; multi-task routing is off for these single-turn sessions.
- Hidden tests and reference solutions live in this repository, outside the work directory. `analyze-acp.mjs` flags any tool call whose input mentions them (`runs touching benchmark files`).
