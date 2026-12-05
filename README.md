# TenderHub Backlink Distribution Engine

This is a standalone copy of the backlink automation built on the TenderHub Marketing Engine. It has no connection to the production TenderHub repository or its deployment.

| Path | What it is |
|---|---|
| `marketing-engine/` | The Node 22 / TypeScript engine. The backlink module is in `src/services/backlinks/`, and its API is under `/api/v1/backlinks/*`. |
| `marketing-engine/mcp/backlinks-mcp.mjs` | The `tenderhub-backlinks` MCP server for Claude (stdio, no dependencies). |
| `web/src/components/portal/backlinks-panel.tsx` | The admin console panel, for reference. It needs the TenderHub Next.js console to render. |
| `docs/` | Setup, safety rules, configs and the build plan. |
| `research/` | The researched backlink opportunity lists. Import `tenderhub-backlink-opportunities.csv` in the panel or via the API. |

## Run locally (test mode, nothing is submitted)

```bash
cd marketing-engine
npm ci
cp .env.example .env   # set MARKETING_API_KEY and a 32+ char BACKLINK_CREDENTIAL_KEY
npm run build && npm start
npm test               # needs Edge or Chrome installed for the browser tests
```

## Connect to Claude

Set `MARKETING_API_KEY` (and `BACKLINK_ENGINE_URL` if the engine isn't on `http://127.0.0.1:4000`). Then open Claude Code in this folder and approve the `tenderhub-backlinks` server from `.mcp.json`.

## Safety rules

- Cloudflare, CAPTCHA, 2FA and email verification are never bypassed. The run stops and a person completes them.
- Every connection uses one static egress IP. Rotating proxies are rejected.
- Credentials are sealed with AES-256-GCM and are never returned by the API or the MCP server.
- Automated publishing and automatic registration each need an admin's confirmation that the site's terms allow them. Content needs approval.
- `BACKLINK_MODE=test` (the default) fills and prepares but never submits.

Use **Add researched websites** in the standalone admin panel to add twelve
additional candidates. The import preserves existing profiles. New candidates
start with manual publishing until their account, link and posting rules are set.

See the [engine guide](docs/backlink-engine.md) and the
[VPS SEO review timer](deploy/seo-review/README.md).
