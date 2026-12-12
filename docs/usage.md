# User guide

## Connections and compatibility

Pick one trusted Git workspace. Bgent receives documented command-hook events for that repository. **Installed**, **discovered**, and **receipt verified** represent different evidence. Freshness comes from the last received event.

| Source | Available features |
| --- | --- |
| Local Codex Desktop and CLI hooks | Event receipts, reported model usage, repeat detection, exact file-read denials, patch scope, and test-integrity decisions on supported calls |
| Bgent-managed Codex | Official quota windows, streamed turns, manual steering, authorized interruption, and resuming Bgent-owned sessions |
| Claude Code project hooks | Read receipts, scoped Write/Edit/NotebookEdit, command failure evidence and authorized repeat-read denials for verified full reads |
| Selected local JSONL and PID | Incremental read-only log metadata and process memory sampling |

Install and remove hooks from **Connections**. The confirmation shows the affected path. Existing configuration gets a byte-preserving backup. Bgent merges its Codex entries into a project's `.codex/hooks.json` or the Codex user hook file. The Claude adapter uses `.claude/settings.local.json`. Each client keeps its own hook review and ordinary permissions. Windows Claude hooks use the documented PowerShell shell form. [Codex Hooks](https://learn.chatgpt.com/docs/hooks) · [Claude Code Hooks](https://code.claude.com/docs/en/hooks)

Codex's official protocol controls supported tools and Bgent-owned turns. Cloud sessions, specialized tool paths, shell pipelines and shell-driven edits may have different event coverage. Codex unified execution may deliver only tool output. Exact matched bytes can establish read delivery, while an absent exit code remains unknown. Bgent can report later changes through the Git scanner. Claude Code test-integrity review is available through the common Git scanner, while pre-tool test protection targets supported Codex patches. For persistent Linux hooks, use the installed Deb build with a stable command path. [Codex App Server](https://learn.chatgpt.com/docs/app-server)

## Choose an intervention level

- **Observe** records receipts and advisory findings.
- **Balanced** allows verified repeated full-file read denials when the operator enables the permission. The per-turn limit and cooldown bound the number of interventions.
- **Strict** adds optional failed test retry, scope, test-integrity, and managed interruption permissions.

A decision requires all its evidence. A verified read matches the same file contents, tool input, and pre/post receipts. File changes invalidate the match. A large or progressing task may require another repeat. Command repetition and identical failures with incomplete evidence produce advisory signals. Use **Pause** to suspend supervision, or **Interrupt turn** to pause work on a managed turn. Resume that session explicitly from its entry in Managed Codex.

For protected test changes, a Codex patch can be denied when the supported syntax establishes a deletion, new focus or skip affecting existing tests, or an obvious literal assertion replacement. Uncertain hunks stay reviewable in the incremental scanner. For an intended change, open its denial in **Activity** and approve one exact retry. The retry is bound to the workspace, checkpoint, session, turn, patch and the file contents that underlie the decision. It expires after five minutes.

### Failed test retries

In **Protection**, select **Strict**, enable **In Strict, block retries of repeatedly failing tests on unchanged files** and save. The switch defaults to off and resets when you select another workspace. The **Identical failure threshold** defaults to three. After three matching failures, Bgent can decline the next attempt. A denial ends that sequence. Test retries and redundant reads share the same per-turn limit and cooldown.

The guard covers standalone `npm test`, `pnpm test`, `yarn test`, `node --test`, `pytest`, `python -m pytest`, `python3 -m pytest` and `cargo test` commands. Extra command arguments, pipelines, redirects and multi-command scripts stay advisory. Each attempt needs a matching pre/post pair with a distinct tool ID, the same tool input, a reported failure exit code and identical non-empty output. Bgent compares a digest of the reported output without saving the output itself. Missing exit codes, cancellations, marked truncation and incomplete Git evidence leave the command available.

Only consecutive attempts within 20 minutes in the same session, agent, turn, working directory and checkpoint qualify. Bgent checks the Git commit, status, tracked changes and bounded untracked files before and after each attempt. Another tool call or a changed revision breaks the sequence. Cross-turn failure alerts remain advisory. Git cannot track ignored dependencies, external services or flaky tests. For a deliberate retry, review the previous error and start a new turn or turn off this permission. **Activity** and the efficiency report record a denial as `blocked-test-retry`.

## Keep usable evidence

1. Capture a baseline before asking the agent to edit. Enter the task goal, acceptance criteria and any narrower task-specific paths. Workspace rules also apply.
2. Scan after the agent finishes. Inspect changed paths, newly introduced findings, test changes and dependency changes. Widespread formatting candidates, broad types and apparently unused abstractions call for human review.
3. Run an existing project check using an absolute executable path and a JSON argument array. Confirm the command. Bgent records its actual exit code and the before/after worktree state. On Windows, npm checks can use `node.exe` with the absolute `npm-cli.js` path as the first argument.
4. Review the evidence and record acceptance. A fresh matching passing check may mark the task **Evidence ready for review**. Record acceptance after deciding whether the change meets the goal.

Enable **Keep a local recovery copy** before taking a checkpoint if you need the captured bytes. Bgent caps the data at 8 MiB, omits links and common credential files, and counts exclusions. **Export recovery copy** creates a fresh subdirectory with captured files and a SHA-256 manifest. The original workspace and any changes made since capture stay in place. A new checkpoint replaces the preceding local recovery copy.

## Budget and reporting

Official account windows can include use from other sessions or devices. A token count belongs to the receipt or managed turn that reported it. Quota estimates use accepted samples from the same active window. Estimates appear only with sufficient evidence and inform review. Measured windows and configured budgets govern hard actions. Quota estimates have no role in a denial.

On **Activity**, choose **Export efficiency report** for a new JSON file. It includes event and decision counts, source-specific token fields, missing usage counts, measured quota windows, latest scan evidence, and coverage start. Model-request and managed-turn records can cover the same use. Keep those totals separate. The SQLite database also retains task descriptions, optionally saved recovery bytes, and bounded output of explicitly run checks.

To start fresh with a concise handoff, select **Add checkpoint brief** and review the draft. This action appends a bounded summary of goal, criteria and latest verification evidence. Starting a managed turn remains an explicit action.

