# Benchmarks

## Local paired replay

Run `npm run benchmark`. Both lanes execute the same schedule of 40 independent turns, two file revisions per turn and six candidate reads per revision. Each declared first read is useful. The other five for that revision are redundant by construction. A permitted operation really reads the file. The harness verifies the bytes, the expected useful reads and the decision audit. The control uses Observe. The treatment uses the default Balanced threshold and a single authorized denial per turn.

The Windows run for v0.2.0 measured the following.

| Measure | Observe | Balanced |
| --- | ---: | ---: |
| Candidate reads | 480 | 480 |
| Useful reads executed | 80 | 80 |
| Redundant reads executed | 400 | 360 |
| Wrongful denials in this workload | 0 | 0 |
| Durably recorded denials | 0 | 40 |
| Core pre-tool latency P95 | 6.242 ms | 8.711 ms |
| Total replay time | 4.836 s | 5.530 s |

The measured reduction in redundant local reads is **10%** in this schedule. The 60% research goal remains above this result. P95 covers the handler core in one process. Full hook launch includes shell and runtime startup. These timings are one run on one Windows workstation. Each lane completed its local verification objectives and used zero model requests.

### Failed test retries

The same benchmark runs a second pair in temporary Git repositories. Each lane schedules four `npm test` attempts against a failing assertion, changes the implementation, then schedules a fifth test. Every allowed attempt launches the real command. The harness checks the exit status and assertion failure, requires the post-fix test to pass and reconciles the one expected denial with the audit log.

| Local replay on Linux | Observe | Strict with retry protection |
| --- | ---: | ---: |
| Test attempts scheduled | 5 | 5 |
| Test commands executed | 5 | 4 |
| Declined before the fix | 0 | 1 |
| Passing checks after the fix | 1 | 1 |

The fixture uses the default threshold of three. Bgent declined only the fourth attempt. This deterministic workload measures local test executions. It makes zero model requests and provides no estimate of token or subscription savings.

## Live paired Codex trials

This opt-in experiment uses real Codex model turns and can consume subscription quota. The local replay and normal Bgent supervision use no additional model endpoint.

1. Run `npm run benchmark:codex -- --prepare` from the source directory. It creates a dedicated Codex home, review workspace, and Bgent database under `work/benchmark-codex`.
2. Set `CODEX_HOME` to the dedicated path printed by prepare and sign in using the official Codex CLI. Open the printed review workspace and use the official `/hooks` screen to trust the fixture handlers.
3. Run `npm run benchmark:codex -- --run --model MODEL --rounds 2`. Use the same available model for all trials.

The runner preflights hook trust, account availability and the chosen model. Each matched pair uses independently initialized Git worktrees and the same task prompt. The runner alternates lane order by task and round. Its external acceptance assertions check exact JSON behavior and actual changed-file scope. It records official token fields, unknown usage, failures, timing, and a decision count for each run. With two rounds it starts up to eight model turns. At a timeout it requests interruption using App Server. Each run records partial results in a new directory.

Run these trials repeatedly across diverse coding tasks to assess the 30% token goal and completion-rate parity. The included tasks are small, machine-graded configuration changes. Subscription allowance is account-wide. The authentic model comparison and human setup-time distribution are still unmeasured for this release. The prepare step measured a 12.6 ms automated configuration write. Installation, sign-in, hook review and first event receipt are additional parts of the one-minute setup goal.

## Protocol tests

- `npm run test:codex` checks the installed Codex App Server's hook discovery and managed-session protocol using an isolated local Responses fixture.
- `node scripts/offline-codex.mjs --review-fixture --tool-fixture` prepares a loopback Responses test for actual Codex CLI tool hooks. Review the isolated profile's hooks with `/hooks`, then run a local prompt in the printed repository. The Windows fixture delivered two successful read receipts and denied the third identical read. The fixed protocol fixture's own token counts are test data.
- `node scripts/offline-claude.mjs PATH_TO_CLAUDE_EXECUTABLE` checks the installed Claude Code client against a local Messages fixture. It tests a full read receipt and the denial of an edit outside the configured scope.
- `node scripts/desktop-smoke.mjs` exercises the Windows packaging build, rendering, hook runner, database and scan workflow.

