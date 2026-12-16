# Bgent

**Budget Guard Agent** · **Less waste. Better code.**

Bgent is a local-first desktop supervisor for AI coding agents. It uses official Codex hooks and App Server APIs, Git evidence, and static analysis. Its supervision loop makes zero extra model requests. The desktop interface supports English and Simplified Chinese.

## Quick start

1. Install Bgent and click **Start monitoring Codex** in **Overview**. Confirm the addition to your Codex user settings. No project selection or Git setup is required.
2. Review and trust Bgent in Codex Desktop **Settings → Hooks** or CLI `/hooks`. Start a local task in any project.
3. Check **Codex usage today** and **Recent Codex tasks**. Select a task number for token counts and the estimated USD equivalent at OpenAI Standard API rates. The first task appears after Bgent receives a turn event.

Open **Calculation details** to see model rates, cached input, output and pricing coverage. For records without a model, choose an assumed model or **Exclude**. This [offline estimate](docs/usage.md#api-equivalent-in-usd) is independent of your actual bill and subscription quota.

Task monitoring alone observes activity without reading files or blocking tools. **Workspace** adds optional file checks and scoped protection. Existing folder-only connections stay restricted until you explicitly switch. See [setup, coverage and advanced controls](docs/usage.md).

Claude Code users can install project-local hooks in **Connections** and review them in Claude Code. The managed session interface is for Codex. [Codex hook documentation](https://learn.chatgpt.com/docs/hooks) · [Claude Code hook documentation](https://code.claude.com/docs/en/hooks)

## Automatic model selection

Open **Managed Codex → Connect App Server**, leave **Auto · task and price** selected, and type a question. Preview the model before sending. With no workspace selected, each question starts a temporary read-only session. To edit project files, create a workspace checkpoint first.

Bgent uses local English and Chinese rules to classify the task and compares standard API prices among suitable models listed by Codex. Expand **Compare other eligible models** to see the sample cost for each alternative and switch models before sending. [Selection details and limits](docs/usage.md#automatic-model-selection) explain the comparison. External Codex tasks show suggestions only.

## What it does

- **Repeat detection** links successful reads to a matching pre-call receipt, file revision, and output. Identical failures with unchanged inputs can be correlated across turns of one task. Progress and task size raise the threshold when additional caution is warranted.
- **Failed test retries** can be declined in Strict with separate permission. With the default threshold, three consecutive matching failures can block the fourth identical test command in the same turn. A changed Git revision or missing exit code lets the test run. [Supported commands and limits](docs/usage.md#failed-test-retries)
- **Scope and test integrity** inspect supported proposed edits. Strict has separate permissions for scope and confirmed test weakening. An operator can approve one exact test patch retry. The normal agent permissions still govern execution.
- **Quality and progress** compare the working tree with a checkpoint, flag newly introduced issues, and tie check exit evidence to a particular workspace revision. The user records acceptance after review.
- **Recovery** can export an opt-in checkpoint copy to a new folder. Bgent-managed Codex sessions can resume through App Server.
- **Budget and efficiency** keep provider token receipts, official account windows, statistical estimates, and local interventions visibly separate. JSON reports omit prompts, source files, and raw shell output.
- **Context control** offers a short checkpoint brief and concise responses when an authorized policy declines a tool. Existing external conversations retain the provider's normal context.

## Build and verify

Install Node.js 22.12 or later and Git. On Windows, use `npm.cmd` if PowerShell blocks the npm script shim.

    npm ci
    npm test
    npm run dev
    npm run dist

The package is built into `work/packages`. GitHub Actions builds Windows, macOS and Linux artifacts and creates a draft release for version tags after successful checks. Signing and publication depend on the maintainer's release setup.

    npm run test:coverage
    npm run test:codex
    npm run benchmark

The Codex integration tests use the installed client and a local protocol fixture. The paired local benchmark measures actual file reads and test process launches, including a passing run after a fix. For live, metered comparisons, follow the explicit opt-in workflow in the benchmark guide.

## Documentation and license

- [User guide](docs/usage.md)
- [Reproducible benchmarks and measurement boundaries](docs/benchmarks.md)
- [Competitive and engineering audit](docs/competitive-audit.md)
- [Third-party notices and exact upstream revision](THIRD_PARTY_NOTICES.md)
- [MIT license](LICENSE)

