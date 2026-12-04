# TenderHub – Backlink Distribution Engine: Architecture Audit & Implementation Plan

_Date: 2026-12-04 · Status: plan, awaiting go-ahead · Mode: test only (nothing pushed or deployed)_

---

## 1. Audit – what already exists

**Where the code lives**

| Location | What it is |
|---|---|
| TenderHub monorepo | The main TenderHub repository (not part of this repo). Contains `marketing-engine/` and the Next.js `web/` admin. |
| Older engine copy | A copy of the engine outside git (not included here). **8 source files differ** from the repo copy, so it is not a clean snapshot. |

**Marketing Engine (`marketing-engine/`)**: Node 22 + TypeScript + Express, port 4000.

| Piece | File | Reuse for backlinks |
|---|---|---|
| SQLite store (sql.js, atomic save, additive migrations) | `src/db/database.ts` | ✅ Add new `backlink_*` tables with the same migration pattern |
| `queryAll / queryOne / execute` helpers | `src/db/database.ts` | ✅ |
| AES-256-GCM sealing (fails closed, per-purpose key derivation) | `src/services/secret-box.ts` | ✅ Pattern reused with a **dedicated** `BACKLINK_CREDENTIAL_KEY` (no fallback to the social key) |
| Tender sync from TenderHub API | `src/services/tender-adapter.ts` | ✅ Source of active tenders |
| AI copy (Gemini + deterministic fallback) | `src/services/ai-service.ts` | ✅ Extend with a per-platform listing/article variant |
| Branding enforcement (TenderHub-only, strips competitor names/URLs) | `src/services/marketing-brand.ts` | ✅ Applied to every backlink text |
| Poster generation (official template + logo) | `src/services/poster-generator.ts`, `poster-compositor.ts` | ✅ Reused as-is |
| Draft pipeline with in-flight dedupe | `src/services/queue-service.ts` | ✅ Reused for tender drafts |
| Worker pattern: claim/lease, `attempt_count`, `next_attempt_at`, idempotency keys | `src/services/social/automation.ts`, `social_post_targets` table | ✅ Same pattern for publications |
| Ambiguous-publish safety (no auto-retry when the platform may have published) | `src/services/social/platform-error.ts` | ✅ Reused |
| Audit log table | `audit_logs` | ✅ Activity history |
| API auth (`x-marketing-key`, timing-safe) | `src/index.ts` | ✅ New routes mount under `/api/v1/backlinks/*` |
| Facebook / Instagram / TikTok publishing (official APIs) | `src/services/social/*` | ✅ Stays as is; backlink engine does not duplicate it |

**Admin UI**: `web/src/app/(portal)/console/marketing/page.tsx`, proxied through `web/src/app/api/admin/marketing/[...path]/route.ts` (requires a live administrator, forwards actor ID). A new **Backlinks** tab goes here. No other admin or user screens change.

**Repo governance (AGENTS.md) that applies**: zero mock data; TenderHub-only branding; secrets only via CI/CD; and every task must be finished end-to-end. Here the user has scoped this to **test only**, so there is no deploy.

**Not present yet**: browser automation (no Playwright/Puppeteer), a site registry, a credential vault for third-party sites, egress/IP config, link monitoring. Microsoft Edge (Chromium) is installed on this PC and can drive tests through `playwright-core` (channel `msedge`).

---

## 2. Safety boundaries (built into the design, not optional)

1. **No bypass of Cloudflare, CAPTCHA, Turnstile or any bot check.** The probe only *detects* them. When one appears, the job stops and the site is marked `NEEDS_HUMAN`. An admin can open a **visible** browser window, complete the check and log in themselves. The engine then saves that session (sealed) and continues.
2. **No stealth or fingerprint spoofing, no rotating proxies.** A single, honest, static egress IP and a normal identifying browser.
3. **Automated publishing only where the site permits it.** Each site has `automation_policy`:
   - `api`: official API (e.g. dev.to, Hashnode, existing Facebook). Automated.
   - `browser_permitted`: an admin has confirmed the site's terms allow it, and that confirmation is recorded with who and when. Automated browser flow.
   - `manual` (**default**): the engine prepares everything; a person submits and pastes the live URL.
4. **Editorial approval gate:** sites flagged `requires_approval` never publish without an admin approval on that specific item.
5. **One listing per site, no duplicates:** an idempotency key per (site, content) and a content-similarity check across sites.
6. **Credentials are never logged and never returned to the frontend.** The API exposes only `has_credential`, a hint (e.g. `…@tenderhub.lk`), and verification status.

> Note: Google's spam policy names "automated programs or services that create links". The value here is the **monitoring, content preparation and tracking**. Keep publishing volume low and quality high.

---

## 3. Module design (`marketing-engine/src/services/backlinks/`)

| Module | Responsibility |
|---|---|
| `registry.ts` | Site CRUD: name, URL, login/registration URL, category, account email, account status, backlink availability, DoFollow/NoFollow (verified flag + evidence URL), automation policy, requires_approval, Cloudflare status, login status, publishing capability, last verified. Seeded from the **real** research CSV (`tenderhub-backlink-opportunities.csv`). No dummy sites. |
| `credentials.ts` | Sealed credential vault. Supports a **shared identity** (one sealed email/password) that a site can *reference*, plus per-site overrides. Each site's login result is stored separately; the shared identity is never assumed to work anywhere. |
| `network.ts` | Egress config: `BACKLINK_EGRESS_PROXY` (optional single static proxy) and `BACKLINK_EXPECTED_EGRESS_IP`. Health check compares the observed outbound IP with the expected one and logs every check. One fixed route, no rotation. Used by both HTTP probes and Chromium. |
| `probe.ts` | HTTP inspection: reachability, status, TLS, Cloudflare detection (`cf-ray`, `server: cloudflare`, `cf-mitigated: challenge`, challenge page markers), CAPTCHA markers (reCAPTCHA/hCaptcha/Turnstile), login form present. Result is stored as a verification record. |
| `browser.ts` | `playwright-core` driving installed Chromium/Edge. Per-site persistent context; storage state sealed at rest. `testLogin(site)` fills the login form with real credentials and detects success, failure, a challenge or 2FA. `openForHuman(site)` starts a **headed** window for an admin. Expired sessions are detected on the next check and set to `REAUTH_REQUIRED`. |
| `content.ts` | Ranks active tenders (time to deadline, value band, category demand, has-image), picks top N, calls existing AI + branding + poster generator, produces **per-platform variants** (title, description, keywords, anchor text, tags). Stores a content hash; rejects near-duplicates across sites. |
| `verify.ts` | Final pre-publish gate: session still valid, publish page reachable, content length/fields fit the site's rules, external links allowed, approval present if required. Any failure stops and records the reason. |
| `publishers/` | Adapter interface `{ verify, publish, test }`. Real adapters only: `devto` (official API), `hashnode` (official GraphQL API), `browser-form` (generic, config-driven, only for `browser_permitted` sites), `manual` (records a human-submitted URL). |
| `worker.ts` | Restart-safe job runner: leased claims, `attempt_count` with a cap (3), exponential backoff, ambiguous-submit never auto-retried, idempotency per (site, content). |
| `monitor.ts` | Fetches each live URL on a schedule, finds the link to `tenderhub.lk`, reads `rel` → `LIVE_DOFOLLOW` / `LIVE_NOFOLLOW` / `LOST`; records history and alerts on lost links. |

**Test mode:** `BACKLINK_MODE=test` is the default. Probes, login tests and monitoring run for real, because they are read-only. The publish step fills the form or prepares the API payload and stops before submitting, saving a screenshot or payload. It is recorded as `DRY_RUN` and is **never counted as published**. `BACKLINK_MODE=live` is required for real submissions.

---

## 4. Database (additive migrations)

`backlink_sites`, `backlink_credentials` (sealed), `backlink_sessions` (sealed storage state, expiry), `backlink_verifications` (probe/login results with timestamps and reasons), `backlink_egress_checks`, `backlink_content` (variants, hash, poster ID, tender ID), `backlink_publications` (status, idempotency_key UNIQUE, attempts, lease, live URL, dry-run artifact), `backlink_links` (monitor results and history). Activity is written to the existing `audit_logs`.

## 5. API (`/api/v1/backlinks/*`, behind existing key auth + admin proxy)

Sites CRUD · import from CSV · credentials set/clear (write-only) · egress health · probe site · test login · open human session · generate content · approve · publish (test/live) · record manual URL · monitor run · summary/stats · activity log.

## 6. Admin dashboard (Backlinks tab in `console/marketing`)

Counts: discovered, verified, successful logins, failed logins, needs human verification, content generated, published, pending, failed, live, lost, DoFollow/NoFollow. Tables: sites (with actions), publication queue (approve / dry-run / publish / record URL), link monitor, activity timeline with failure reasons. Every number comes from real queries; when there is no data it shows an empty state.

## 7. Tests

Unit: probe classification (with saved real response fixtures), sealing, dedupe/similarity, idempotency and retry/lease logic, rel parsing. Integration: end-to-end in `test` mode against real sites (probe + login check + dry-run fill) and the monitor against real URLs from the research (e.g. contacts.lk profile). Existing engine tests must keep passing (`npm test`).

## 8. Build order

1. Schema + registry + CSV import → 2. credentials vault → 3. egress + probe → 4. Chromium login test + human session → 5. content variants → 6. verify + worker + publishers (dev.to, Hashnode, browser-form, manual) → 7. monitor → 8. API → 9. dashboard tab → 10. tests + end-to-end test-mode run.
