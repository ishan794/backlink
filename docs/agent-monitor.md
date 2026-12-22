# Monitor the backlink engine with Claude Code or another agent

## Start on Windows

Use the launchers at the repository root. Node 22, the marketing engine dependencies and Playwright Chromium are required for local operation. Install them with the README setup steps. The watcher uses Node built-ins. Install and authenticate your chosen agent CLI separately.

1. Open `Sign-In-Claude.cmd` once to authenticate Claude Code. This project checks the local CLI under `%LOCALAPPDATA%\TenderHub\agent-tools`, then the command on PATH. Set `BACKLINK_CLAUDE_BIN` to use another native executable. Keep tokens out of chat, source files and arguments.
2. Open `Start-Local-Automation.cmd` to build and launch the local engine with monitoring. This starts the existing automation with the configured mode, timers and permissions. Check the local mode before starting. To attach to a running local engine, use `Start-Monitor.cmd --local` instead.
3. For an existing engine set BACKLINK_ENGINE_URL and MARKETING_API_KEY in the process environment, then use `Start-Monitor.cmd` alone. It only watches. Confirm the displayed target, mode and first successful status before relying on it. Leave the window open. Ctrl+C stops the watcher and any engine it launched. It does not stop a separate running engine or the VPS.

For Claude on every local startup set `BACKLINK_AGENT_MONITOR=claude` in the ignored local `.env`. After a build, `npm start` starts the local pair. Set it to `codex` or `custom` to change the local agent, `none` for polling only or `off` for the engine alone. Fresh installs default to off. Container entry points continue using `dist/index.js`. From `marketing-engine`, `npm run start:monitored` builds first and explicitly starts the watcher. Use a single writer per database. Do not launch another instance against an open database.

## Choose an agent

Run these from the repository root. Add `--local` to monitor the existing local engine. Replace it with `--start-local` to launch the built engine with the watcher.

| Command | Result |
| --- | --- |
| `node scripts/watch-backlinks.mjs --once` | One MCP check, no model invocation. A connection failure exits with code 2. |
| `node scripts/watch-backlinks.mjs --local --agent claude` | Start the Claude Code watcher. Claude is the default agent. |
| `node scripts/watch-backlinks.mjs --local --agent codex` | Use the authenticated Codex CLI. |
| `node scripts/watch-backlinks.mjs --local --agent none` | Keep monitoring without model calls or repairs. |
| `node scripts/watch-backlinks.mjs --local --print-config` | Print the portable read-only stdio configuration for another MCP client. |
| `node scripts/watch-backlinks.mjs --local --agent custom` | Run an adapter at the absolute path in `BACKLINK_AGENT_BIN`. |

For a custom adapter, provide a trusted executable or an `.mjs` file. It receives one prompt argument, a working folder, `BACKLINK_MCP_CONFIG` pointing to a JSON configuration with `mcpServers.backlink_monitor`, and `BACKLINK_MONITOR_STATUS` pointing to the initial snapshot. Load that configuration, initialize MCP, call `backlinks_monitor`, follow the supplied rules, print a short report and exit zero. An agent with no MCP client needs an adapter. Hosts can still require their own initial login or project trust.

Opening the repository in Claude Code also loads `CLAUDE.md` and the project `.mcp.json` after any host approval. That project connection retains the existing operator tools. The supervised Claude command uses a separate, restricted [MCP configuration](https://code.claude.com/docs/en/cli-reference) that only exposes the status tool. The monitoring process runs independently of an interactive chat.

## What happens automatically

The watcher initializes MCP, checks the tool list and makes an authenticated status request. It polls every 60 seconds by default. Use `--interval 120` to change the polling interval. Network failures restart the MCP session with delays from five seconds to five minutes. Access refusal stops the watcher. If you use an SSH tunnel, verify host key changes independently through a trusted hosting console.

The local target reads `marketing-engine/.env` in the MCP process. Without an engine URL the watcher defaults to the local engine. For a remote engine use a trusted HTTPS endpoint or verified loopback tunnel. Supply `BACKLINK_ENGINE_URL` and `MARKETING_API_KEY` in the process environment. Never put a key in the MCP file. There is no automatic switch between local and remote.

The agent reviews startup once and runs again on a repeated, supported stage failure. Ordinary ticks do not consume model calls. If the CLI is unavailable, polling continues and checks for a signed-in agent every five minutes. Model usage is billed through the selected account. Inspect the latest status and rotating event log in `marketing-engine/storage/agent-watch/<target>/latest.json` and `events.jsonl`. An old timestamp means the watcher may have stopped.

The watcher reports counts, stage names and alerts. It omits mailbox addresses, page text, tokens, remote error strings and URLs. Verify disabled schedules, manual approvals, email challenges, unavailable sites and network issues separately. A historical failed publication alone does not trigger a code change.

## Repair and retry

Two or more consecutive failures of the same scheduler job can trigger one repair session per stage per hour. The nine scheduler jobs use the scheduler test suite. Other failures, including those reported by older brands deployments, need review. The agent edits a copy. The supervisor takes changes from at most five existing backlink TypeScript files, builds a fresh copy with the original compiler settings, and runs the original focused fixture tests in test mode. A failed candidate gets one correction attempt. Reports, compiler output and a passing `candidate.patch` remain under the ignored sessions directory. Review these private artifacts before sharing them.

The validation directory separates the candidate from the working tree. Tests run with the current OS user?s permissions. Use trusted adapters and a least-privilege user. Review the patch and run the full suite before promoting a change. A successful test does not deploy, edit the running service, re-enable publishing, approve content or repeat a live request. After deployment, check the next successful engine cycle.

Run `npm run test:monitor` from `marketing-engine` to exercise the read-only transport, real engine endpoints on a temporary database, reconnection, holds and a simulated two-attempt repair.
