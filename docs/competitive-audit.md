# Competitive and engineering audit

Reviewed on 2026-12-11. The benchmark scope is the three requested competitors. Each overlaps with a different part of Bgent. The conclusions below come from the pinned source trees, project documentation, and Bgent's baseline test run. Comparator tests and live model benchmarks have separate evidence requirements.

| Project and pinned revision | Architecture and strongest feature | Trade-off relevant to Bgent |
| --- | --- | --- |
| [LoopGuard at 903e611](https://github.com/loop-eng/loopguard/tree/903e6117f2d023c2b928bb0fa586964316fadae0) | Go daemon watches local agent transcripts, normalizes parsed events, detects repeated calls, repeated errors, stalls and spending velocity, and dispatches alerts or process controls. The bounded tool and error buffers are inexpensive. | Its supported enforcement paths depend on transcript schemas and operating-system signals or sentinels. The repeated-call fingerprint covers tool name and input. It lacks a verified content revision for the tool target. |
| [AgentLint at 1fff2d5](https://github.com/mauhpr/agentlint/tree/1fff2d5990ede5895e3e0a4fe2d6ffd4e9883e1c) | Python packages separate agent adapters, normalized events, rule packs, formatters, scoped approvals and evidence. The Codex patch adapter reconstructs proposed content, identifies ambiguous hunks and handles both sides of a move. | Its strengths are breadth of tool guards and policy review. Account quota management and owning a managed Codex session lie outside that core. Reconstructing ambiguous hunks requires precise matching rules, and some shell operations remain outside tool coverage. |
| [agent-quota-guard at 03ca8cc](https://github.com/raysonmeng/agent-quota-guard/tree/03ca8cc6854d69475283ee3635f12b91c5716d94) | Node hook and probe code estimate quota consumption from timestamped windows. Watchdog scripts coordinate checkpointing and resumption. The trend reducer discards duplicate timestamps and checks for reset or regression. | Its Codex probe reads local authentication data and calls a backend route. Its unattended resume path adds shell and terminal dependencies. Bgent's official protocol remains the source for account windows and managed turn lifecycle. |

LoopGuard's repository records E2E passes for its own suite. AgentLint documents tool coverage and limitations. Those findings support design choices. Comparable distributions for live token savings, false positives, completion, and newcomer setup are still needed for a ranking. [LoopGuard audit](https://github.com/loop-eng/loopguard/blob/903e6117f2d023c2b928bb0fa586964316fadae0/FINDINGS.md) · [AgentLint coverage](https://github.com/mauhpr/agentlint/blob/1fff2d5990ede5895e3e0a4fe2d6ffd4e9883e1c/docs/coverage.md)

## Bgent v0.1.0 audit

- Hooks already merged and backed up their configuration. Received events and installed configuration had distinct status. Hook handlers retained no raw prompts or shell output.
- The loop detector compared exact patterns and workspace/file hashes. A post-read could count without matching a pre-read. Its same-turn history could miss repeated repair attempts across a task. Duplicate pre-event delivery lost the original decision.
- Workspace scope could reject known out-of-scope Codex patches. Incremental AST analysis reported test removal and assertion changes after the fact. The pre-tool path lacked a protected-test rule.
- Git checkpoints preserved a baseline of hashes, findings and known dirty paths. Acceptance relied on a manually recorded status. Reports lacked a reconstructable view of matching test evidence, decisions and model usage provenance.
- The official managed Codex path already supported quota windows, streaming, turn interruption and resume. A partial quota update could replace other windows. Many different quota pools cannot be attributed to a single conversation. Hook payload formats and policy were coupled.
- Baseline regression run on Windows passed 15 tests. The installed-Codex integration test is opt-in and was skipped in that baseline run.

## Implementation phases and gates

1. Fix repeat evidence and decision idempotence. Add lightweight task progress signals and test-integrity protection on the official pre-tool boundary. Gate each denial on concrete evidence and user authorization, with conflict and ambiguity cases in the suite.
2. Record task progress and source-labeled efficiency data. Wire official managed-quota updates to an independent estimate, keep hard actions based on measured evidence, and make session recovery user-driven.
3. Add a resource-bounded Claude Code adapter using its documented command hooks, keeping the Codex path as the primary integration. Judge the adapter by actual received events or fixtures labeled as such.
4. Run local paired comparisons, optional credentialed Codex trials, integration tests and packaging. Report any performance goal without matching evidence as unverified.

## Provenance

All three pinned repositories declare MIT. Only the pure time-weighted EWMA reducer from agent-quota-guard is reused here. Bgent supplies official quota-window observations, resets the estimator on changed windows, and limits the estimate to reporting. LoopGuard and AgentLint informed design decisions. Their code is absent from the distribution. [Third-party notices](../THIRD_PARTY_NOTICES.md)

## Final review against v0.1.0

### Standards

Readiness now counts critical findings before the display limit. Audit exports use a consistent database snapshot and keep advisory signals separate from decisions. A replay respects revoked permissions. Hunk limits include failed comparisons, and multiline templates remain advisory when their contents are ambiguous.

### Spec

The independent integrity permission evaluates mixed patches even when scope itself is advisory. The live benchmark acceptance oracle verifies the requested alphabetical order and counts receipts by trial thread and turn. The Windows installed clients exercised a confirmed Codex repeat denial and Claude Code scope denial against loopback test endpoints. The live model performance goals still require metered comparative runs.

