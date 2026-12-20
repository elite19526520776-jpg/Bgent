# User guide

## Claude Code and Antigravity

Choose **Monitor Claude Code** or **Monitor Antigravity** on first launch. On an existing installation, use **Connections**. Both monitors work alongside Codex without changing your workspace or requiring Git. Bgent shows the destination before writing and backs up existing files alongside the original. Keep backups private, especially if your settings contain credentials.

- **Claude Code** uses `~/.claude/settings.json` or the directory in `CLAUDE_CONFIG_DIR`. Review the connection with `/hooks` and start a fresh session. To switch between project protection and cross-project monitoring, disconnect the previous Claude connection first. [Claude Code hooks](https://code.claude.com/docs/en/hooks)
- **Antigravity** uses a named Bgent entry in `~/.gemini/config/hooks.json`, shared by the app, IDE and CLI. Start a new conversation. If you customized that entry, Bgent leaves it alone and reports a conflict. [Antigravity hooks](https://antigravity.google/docs/hooks/)

**Overview** separates the last twelve tasks for each agent. Claude prompts and Antigravity loop boundaries group events into tasks. Antigravity model calls count completed invocation events. A background stop keeps the task open. Missing or out-of-order events can make the summaries incomplete. **Pause** suspends collection for all agents. Use **Connections** to disconnect one agent independently.

These user hooks observe tool activity and failures. They do not block actions, change the model in an external session, or provide full token and cost receipts. Seeing a connection configured does not confirm delivery. If no events arrive, check your client version, hook settings and organization policy.

### Direct questions

In **Ask an agent**, choose an installed and signed-in CLI. Preview the model or override it before sending. The selection uses local rules, with no price comparison across providers. Each question starts in a temporary directory. The client's own policies, data retention and account limits apply. Cancelling a local request cannot reverse usage already incurred.

- [Claude Code](https://code.claude.com/docs/en/cli-reference) uses Haiku for simple questions, Sonnet for writing and regular coding, and Opus for complex tasks. Tools are disabled for this request. Model access depends on your account.
- [Antigravity CLI](https://antigravity.google/docs/cli/headless/) uses Plan mode with your CLI permissions. Bgent looks for Gemini Flash for simple questions and writing, or Gemini Pro for coding and complex tasks, among IDs returned by `agy models`. If no match is available it leaves model selection to the CLI. Plan mode does not guarantee read-only execution.

Bgent displays the final CLI receipt when available. The efficiency report groups successful direct questions in `usage.clients`. Claude totals include fresh input, cache reads, cache writes and output. Antigravity totals use the final reported count once. USD amounts are client estimates only where reported. Missing amounts remain unknown. No OpenAI rates are applied to these requests. Bgent saves receipt metadata locally and omits question and answer text from the audit log.

## Monitor Codex without a workspace

Click **Overview → Start monitoring Codex**. Review the proposed change to your Codex user hooks, then trust Bgent in Codex Desktop **Settings → Hooks** or CLI `/hooks`. Start a new task in any local project. If Bgent cannot locate Codex, open **Connections** to select a compatible Codex executable.

If Overview shows **Monitoring one project** after upgrading, choose **Switch to task monitoring only** to reuse an existing user connection without changing its hook definitions. A project-local connection must be removed under **Connections** before installing **All local Codex tasks**. Switching stops file checks, clears blocking permissions and stores the checkpoint and any recovery copy locally. **Workspace → Resume folder checks** restores the saved checkpoint. Review permissions again before enabling blocking. Choosing a different folder replaces the saved checkpoint after confirmation.

**Recent Codex tasks** summarizes up to twelve recent turns, identified by short local hashes. Select a task number to see model requests and token details. **Only repeats or failures** filters this list. The first stop or interruption stays visible even if model or tool results arrive later. A stopped turn still needs review. Model receipts without a turn ID count toward the daily summary but cannot be attributed to a task. Managed sessions have their own view. Events from before setup are not imported.

**Codex usage today** counts retained local Codex model receipts since local midnight. Bgent excludes known managed sessions and never adds the separate App Server totals. A single turn may span midnight. Its detail includes earlier receipts too. Bgent keeps roughly 10,000 audit events, so a busy day can lose older receipts. The coverage count compares receipts with a reported total against all retained model receipts for the day. A partial label indicates missing fields. A dash means no value was available. Uncached input is calculated only when the same receipt reports both input and cached input, with cached input no larger than input. The displayed totals are provider reports, independent of billing or subscription limits.

Tool counts use pre-tool events. Failures require reported evidence. Outside a selected workspace, matching tool inputs in the same session, turn, working directory and agent are flagged from the configured repeat threshold onward. These are advisory signals. The monitor stores event metadata and hashes locally, without saving raw prompts, commands or output. Reported token totals sum model request receipts, including retries. Missing counts stay unknown. These totals do not measure remaining subscription quota.

User hooks remain installed when Bgent closes. Use **Pause** to suspend collection or **Connections → Remove hooks** to disconnect. Removal clears the recent task summary and leaves the local audit history in place. A separately selected workspace enables file analysis and any explicitly authorized protections within that folder only.

## Optional file checks

Choose **Workspace → Choose folder**. Select the folder you edit, even if it is empty. **Create empty folder in Documents** creates a unique Bgent folder and **Open folder** shows it in your file manager. Bgent records a local starting point and turns on automatic checks. It leaves project files untouched and never initializes a repository. The starting point does not include a recovery copy.

Save a change and wait about 20–25 seconds while Bgent is running, or click **Check now**. Open **Details and settings** for the full report. **Pause** suspends background checks. Reopening Bgent keeps the current starting point. Switching projects replaces the previous checkpoint, including any stored recovery copy, after confirmation. Export that copy first if needed.

When the chosen folder is a Git root and Git is available, Bgent uses tracked and non-ignored files and records pre-existing edits. Selecting a subfolder keeps checks inside that subfolder. Ordinary folder checks skip dot-prefixed entries, symbolic links, common key files, and directories named `node_modules`, `vendor`, `dist`, `build`, `target`, `out`, `coverage`, `__pycache__` or `venv`. They do not interpret Git ignore rules, identify earlier uncommitted edits or block failed retries using Git evidence. Choose a smaller folder if it exceeds 3,000 eligible files or 20,000 directory entries. Files above 512 KiB or beyond the 64 MiB total budget receive metadata checks only. Create a new checkpoint if the tracking method changes.

File checks show changes made by any program. Connect an agent separately for tool events and reported usage. The project connection needs your permission to write the local hooks configuration. Review it in Codex before starting a session.

## Connections and compatibility

**Installed**, **discovered**, and **receipt verified** represent different evidence. Freshness comes from the last received event.

| Source | Available features |
| --- | --- |
| Local Codex Desktop and CLI hooks | Event receipts, reported model usage, repeat detection, exact file-read denials, patch scope, and test-integrity decisions on supported calls |
| Bgent-managed Codex | Official quota windows, streamed turns, manual steering, authorized interruption, and resuming Bgent-owned sessions |
| Claude Code and Antigravity user hooks | Cross-project task summaries, repeat flags and reported failures |
| Direct Claude Code and Antigravity CLI questions | Model preview, manual selection and reported token totals |
| Claude Code project hooks | Read receipts, scoped Write/Edit/NotebookEdit, command failure evidence and authorized repeat-read denials for verified full reads |
| Selected local JSONL and PID | Incremental read-only log metadata and process memory sampling |

Install and remove hooks from **Connections**. The confirmation shows the affected path. Existing configuration gets a byte-preserving backup. Bgent merges its Codex entries into a project's `.codex/hooks.json` or the Codex user hook file. The Claude project adapter uses `.claude/settings.local.json`. Each client keeps its own hook review and ordinary permissions. Windows Claude hooks use the documented PowerShell shell form. [Codex Hooks](https://learn.chatgpt.com/docs/hooks) · [Claude Code Hooks](https://code.claude.com/docs/en/hooks)

Codex's official protocol controls supported tools and Bgent-owned turns. Cloud sessions, specialized tool paths, shell pipelines and shell-driven edits may have different event coverage. Codex unified execution may deliver only tool output. Exact matched bytes can establish read delivery, while an absent exit code remains unknown. Bgent can report later changes through the workspace scanner. Claude Code test-integrity review is available through the common workspace scanner, while pre-tool test protection targets supported Codex patches. For persistent Linux hooks, use the installed Deb build with a stable command path. [Codex App Server](https://learn.chatgpt.com/docs/app-server)

## Choose an intervention level

- **Observe** records receipts and advisory findings.
- **Balanced** allows verified repeated full-file read denials when the operator enables the permission. The per-turn limit and cooldown bound the number of interventions.
- **Strict** adds optional failed test retry, scope, test-integrity, and managed interruption permissions.

A decision requires all its evidence. A verified read matches the same file contents, tool input, and pre/post receipts. File changes invalidate the match. A large or progressing task may require another repeat. Command repetition and identical failures with incomplete evidence produce advisory signals. Use **Pause** to suspend supervision, or **Interrupt turn** to pause work on a managed turn. Resume that session explicitly from its entry in **Ask an agent → Codex**.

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

Enable **Keep a local recovery copy** before taking a checkpoint if you need the captured bytes. Bgent caps the data at 8 MiB, omits links and common credential files, and counts omitted entries from the scan. Files skipped by the folder filters are outside this count. **Export recovery copy** creates a fresh subdirectory with captured files and a SHA-256 manifest. The original workspace and any changes made since capture stay in place. A new checkpoint replaces the preceding local recovery copy.

## Automatic model selection

Choose **Overview → Ask with auto model** or open **Ask an agent → Codex** directly. Connect the App Server and type your task. **Auto · task and price** previews the choice locally. Sending a question uses your Codex allowance. To choose yourself, select a specific model or **Codex default** before submitting.

When several priced models qualify, expand **Compare other eligible models** to see the alternatives ordered by sample cost. **Use model** changes the selection without sending the task. Choose **Auto · task and price** again to resume automatic selection. A short definition such as “What is a deadlock?” can use a lightweight model. A request to diagnose and fix a deadlock requires the complex group.

Without a workspace, Bgent requests a temporary read-only thread in a new temporary directory. Each question starts fresh. Bgent checks the sandbox and thread settings before submitting. The directory gives Codex a working location and does not restrict all file reads. For file edits and resumable conversations, select a workspace and capture its checkpoint.

Bgent checks the prompt for English and Chinese task cues. Translation, arithmetic and small edits can use lightweight models. Writing tasks can use writing or coding models. Ordinary implementation and ambiguous prompts use the coding group or higher. Complex work such as concurrency, migrations, authentication and architecture requires the strongest group. A short continuation like “continue” keeps the previous model if available.

Bgent filters the [Codex App Server model list](https://learn.chatgpt.com/docs/app-server) to supported candidates. It ranks them using the bundled Standard API prices for a fixed comparison of 1,000 fresh input, 4,000 cached input and 500 output tokens. Equal prices follow Bgent's model preference order. These rules can misclassify a task. The sample cost does not predict the total bill, subscription usage or task success. If no priced candidate qualifies, Bgent lets Codex choose. A rejected choice does not trigger a second model turn.

For tasks started in another Codex client, expand a new task on **Overview**. Bgent records a local category when the prompt hook supplies text and a turn ID. It does not store the prompt for this feature. While disconnected, the suggestion uses the bundled catalog and may include unavailable models. [Codex model hooks](https://learn.chatgpt.com/docs/hooks) only provide diagnostic events, so Bgent cannot switch the external client's model.

## API equivalent in USD

**Overview → Codex usage today** and expanded tasks display the estimated cost of sending the reported text tokens through the OpenAI API. **Calculation details** shows the three cost components, model and context tiers, request counts and unit rates. Bgent uses a local snapshot of [OpenAI Standard API pricing](https://developers.openai.com/api/docs/pricing) checked on 2026-12-13. No API key, network lookup or model call is required. The pricing link opens the official website in your browser.

For each request Bgent subtracts cached input from total input, multiplies each of uncached input, cached input and output by its own per-million price, then divides the sum by one million. Reported output already includes reasoning. For [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra), those prices are $8, $0.40 and $40. Above 272,000 input tokens including cache hits, the full request uses $16, $0.80 and $60. A day or turn with several short requests stays at short-context prices. Bgent adds costs before rounding for display.

Bgent uses the supported public model ID from each Codex request. Older records and receipts with no model use **gpt-6.3-astra** by default. The model selector changes this assumption across all missing-model records. Choose **Exclude** to count only supported reported models. This setting persists locally and leaves Codex settings unchanged. Unsupported model IDs are stored as an unsupported marker. Requests with unknown rates, missing input, cached input or output, or inconsistent counts are omitted from the estimate. A dash means no requests could be priced. Check the coverage before comparing totals.

The estimate uses the bundled rates even for historical events. It excludes tool charges, explicit cache writes, nonstandard service tiers, regional pricing, discounts and taxes. It cannot determine subscription charges, remaining quota or savings. The JSON report's `apiCostEstimate.hook` uses the report's retained hook interval, which can differ from today's task view. Managed turn totals are never added to that estimate.

## Budget and reporting

Official account windows can include use from other sessions or devices. A token count belongs to the receipt or managed turn that reported it. Quota estimates use accepted samples from the same active window. Estimates appear only with sufficient evidence and inform review. Measured windows and configured budgets govern hard actions. Quota estimates have no role in a denial.

On **Activity**, choose **Export efficiency report** for a new JSON file. It includes event and decision counts, source-specific token fields, missing usage counts, measured quota windows, latest scan evidence, and coverage start. Model-request and managed-turn records can cover the same use. Keep those totals separate. The SQLite database also retains task descriptions, optionally saved recovery bytes, and bounded output of explicitly run checks.

To start fresh with a concise handoff, select **Add checkpoint brief** and review the draft. This action appends a bounded summary of goal, criteria and latest verification evidence. Starting a managed turn remains an explicit action.

