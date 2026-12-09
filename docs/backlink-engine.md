# Backlink distribution engine (Marketing Engine)

The Marketing Engine (`marketing-engine/`) has a backlink module under `src/services/backlinks/`, exposed at `/backlinks/*` and shown in the Staff Console at **Marketing → Backlinks**. It reuses the engine's database, auth (`x-marketing-key`), AI provider, branding rules and poster generator. There is no second engine.

This is separate from [backlink-monitoring.md](backlink-monitoring.md), which covers the PHP SEO evidence store. This engine tracks only the links that it prepared itself.

## Safety boundaries

- **Security checks are never bypassed.** Cloudflare challenges, Turnstile, reCAPTCHA, hCaptcha and 2FA are detected and the site is set to `needs_human`. An operator then signs in by hand in a headed browser ("human session"), and the engine saves that session sealed.
- **One static egress, no rotation.** `BACKLINK_EGRESS_PROXY` accepts a single proxy URL and rejects lists. Every outbound check is compared with `BACKLINK_EXPECTED_EGRESS_IP` and logged in `backlink_egress_checks`. A static IP does not guarantee that a login will succeed, and it does not lift any site's restrictions.
- **The user agent is honest.** It is `TenderHubBacklinkEngine/1.0`, and real browsers keep their own user agent.
- **Credentials are separate per site.** Each site either uses its own sealed credential or has explicitly opted in to the shared identity. Secrets are sealed with AES-256-GCM under `BACKLINK_CREDENTIAL_KEY`. They are never returned by the API and are redacted from logs and screenshots notes. Without the key, the vault fails closed.
- **Manual is the default.** A site becomes `api` (dev.to and Hashnode official APIs) or `browser_permitted` only after an admin confirms that the site's terms allow it. Who confirmed it and when is recorded.
- **Approval and final verification come first.** Content needs approval when the site requires it, which is the default. Before every submission, the final checks re-verify the following:
  - The site is enabled.
  - The content is approved.
  - The content rules are met.
  - Links are permitted, and the TenderHub link is present.
  - The tender is still open.
  - The egress IP is correct.
  - Credentials are in place, and the session is authenticated.
  - The publisher's preflight passes.
- **Submissions are never duplicated.** The idempotency key is `site:content_hash:mode`. Claims are leased, and there are at most 3 attempts with backoff. A submission with an unknown outcome (for example, a timeout after submit, or a challenge after submit) goes to `NEEDS_REVIEW` and is never retried automatically. Claims that were interrupted are reclaimed as `NEEDS_REVIEW` after 15 minutes.

## Modes

| `BACKLINK_MODE` | Behaviour |
|---|---|
| `test` (default) | These run for real: probes, login tests, session checks, egress checks, content generation, verification and monitoring. Publishing runs as `DRY_RUN`: the API payload is written to an artifact, or the browser form is filled and screenshotted but not submitted. Nothing in this mode counts as published. |
| `live` | Approved and verified content is submitted. Manual sites become `AWAITING_MANUAL` until an operator posts the item and records its URL. |

## Configuration

Set these through the CI/CD secret store. Never commit them.

| Variable | Purpose |
|---|---|
| `BACKLINK_CREDENTIAL_KEY` | 32+ characters, dedicated to this vault. Do not reuse `SOCIAL_TOKEN_KEY`. |
| `BACKLINK_EGRESS_PROXY` | Optional single proxy, e.g. `http://user:pass@static-proxy:3128`. |
| `BACKLINK_EXPECTED_EGRESS_IP` | The static IP that sites will see. A mismatch blocks publishing. |
| `BACKLINK_EGRESS_CHECK_URL` | IP echo endpoint (default `https://api.ipify.org?format=json`). |
| `BACKLINK_BROWSER_CHANNEL` / `BACKLINK_BROWSER_PATH` | The Chromium used for login tests. In Docker, install `chromium` in the image and set `BACKLINK_BROWSER_PATH=/usr/bin/chromium`. |
| `BACKLINK_ARTIFACTS_DIR` | Screenshots and dry-run payloads (default `storage/backlinks`, so keep it on the persistent volume). |

Headed "human session" sign-ins need a display. On a headless VPS, run that step from an operator workstation pointed at the same engine database and egress, or through a remote desktop session.

## Site setup

1. Import the researched list in **Backlinks → Import CSV**, using `marketing-engine/data/backlink-opportunities.csv`. The import is idempotent by domain and skips dead rows.
2. Run **Probe** to record the Cloudflare and captcha state and the reachability.
3. Set credentials: either the shared identity or a per-site secret.
4. For browser logins, set `login_config` on the site:

```json
{
  "url": "https://example.lk/login",
  "username_selector": "#email",
  "password_selector": "#password",
  "next_selector": null,
  "submit_selector": "button[type=submit]",
  "success_selector": "a[href*='logout']",
  "success_url_pattern": "/dashboard",
  "failure_selector": ".alert-danger",
  "check_url": "https://example.lk/dashboard"
}
```

5. For `browser_permitted` publishing, set `publish_config.form`:

```json
{
  "form": {
    "url": "https://example.lk/listing/new",
    "fields": { "#title": "{{title}}", "#description": "{{description}}", "#website": "{{target_url}}" },
    "file_selector": "input[type=file]",
    "submit_selector": "button[type=submit]",
    "success_selector": ".alert-success",
    "result_link_selector": "a.view-listing"
  }
}
```

   For the APIs: dev.to needs `api_token`. Hashnode needs `api_token` and `extra.publication_id`.

6. Optional `content_rules`: `{ "max_title": 80, "max_description": 1000, "min_description": 100, "allow_links": true }`.

## Adding a website by hand

Use **Backlinks → Add website** in the console, or `backlinks_add_site` in the MCP server. You need a name and a URL. The domain must be new, so a site from the CSV can't be added twice.

## Finding free websites

Enable `BACKLINK_DISCOVERY_ENABLED=true` for a daily search of [Where to Submit Your Startup](https://submitmystartup.com/api/), an MIT-licensed catalog maintained by mmmmingos. The VPS overlay enables it. **Find free sites** in the standalone panel and `backlinks_discover_free_sites` in Claude trigger a search immediately. Each search adds up to five new domains as manual candidates and retains their source links in the site notes.

Check each candidate's current submission rules and application page. Enable publishing only on sites that allow it, and approve the listing before it is sent. For mapped browser forms, run a dry run to verify the mapping. Discovery and the engine scheduler run on the VPS. The separate Claude SEO report requires its own Claude authentication.

The finder verdict is enforced by the server, including when an MCP or Claude client calls the API. A candidate that is blocked or needs review cannot be newly enabled for automation, and a later blocked verdict pauses publication even if staff enabled it earlier. The dashboard shows that state as **Automation paused**. A failed recheck leaves the last successful verdict intact. Mention of a paid upgrade alone asks for review; an explicit paid-only requirement blocks the free workflow. Actual security challenges and explicit bans on bots remain blocked. Recheck and resolve the site's current rules before enabling it again.

## Auto sign-in and automatic registration

**Auto sign-in** (a row button, **Auto sign-in next 3**, `POST /backlinks/sites/:id/ensure-account`, or the MCP tool `backlinks_auto_sign_in`) tries these steps in order:

1. Reuse the saved session.
2. Log in with the site's vault credential. This is its own credential, or the shared identity if the site opted in.
3. Register, only if all of these are true:
   - The login failed.
   - The site has never had an account (`account_status = none`).
   - An admin enabled **Registration → Allow automatic registration**, which records their terms confirmation.
4. Log in again.

These rules always apply:

- **A site is registered at most once.** After any submission, the site's account status moves to `registered`, `pending_verification` or `registration_unclear`, and the engine never submits again.
- **People handle security checks.** A CAPTCHA, Cloudflare, 2FA or email verification stops the run with `needs_human`. Use **Human sign-in** or the verification email.
- **Test mode doesn't submit.** The sign-up form is filled and screenshotted (`dry_run`) but not submitted.
- **Form values come from the credential.** Sign-up forms use only the credential's username and password plus the profile details stored with it (contact name, phone, company, address, city). If a required value is missing, the run stops and names it. Nothing is made up.
- **Sites with a publishing API are skipped.** Sites that publish through an official API (dev.to, Hashnode) don't need a browser sign-in.

`register_config` (optional; without it, only the email, username and password fields are filled):

```json
{
  "url": "https://example.lk/signup",
  "fields": { "#name": "{{full_name}}", "#email": "{{email}}", "#password": "{{password}}", "#password2": "{{password}}", "#phone": "{{phone}}" },
  "check": ["#accept-terms"],
  "submit_selector": "button[type=submit]",
  "success_selector": "a[href*='logout']",
  "failure_selector": ".alert-danger"
}
```

These placeholders are available: `email`, `username`, `password`, `company` (default TenderHub.lk), `website` (default https://tenderhub.lk), `full_name`, `first_name`, `last_name`, `phone`, `address`, `city` and `description`.

## Admin panel: accounts and Gmail

Open `/backlinks-admin` on the engine, for example `http://127.0.0.1:14001/backlinks-admin` through the SSH tunnel. Unlock it with the engine key (`MARKETING_API_KEY`). The key is kept only in that browser tab. The page sends a strict CSP and can't be framed.

- **Account identity:** the email and password used to sign in to and register on any site that opts in to the shared identity, plus optional profile details for sign-up forms. They are sealed with `BACKLINK_CREDENTIAL_KEY` and never shown again.
- **Gmail for verification emails:** a Gmail address and a 16-letter **Google App Password**. To get one, turn on 2-Step Verification, then go to Google Account → Security → App passwords. The normal Gmail password is refused. The engine reads mail over IMAP (imap.gmail.com:993):
  - read-only, from INBOX and Spam;
  - only mail that arrived after the registration;
  - only links whose host is the site's own domain.
  Link tokens are masked in every response.
- **Per site:** set a credential (shared identity or the site's own), login and sign-up URLs, allow automatic registration (needs the terms checkbox), Probe, Auto sign-in, Check email and Verify email.

Passwords are entered here only. They never go to Claude, the MCP server, logs or chat. In test mode, Verify email only reports that it found the link and doesn't open it.

## Backlinks MCP server (Claude)

`marketing-engine/mcp/backlinks-mcp.mjs` is a separate stdio MCP server, `tenderhub-backlinks`, with no dependencies. Each tool calls the engine's `/api/v1/backlinks` API, so the engine's gates apply unchanged. Every call is logged as `staff#mcp-claude` (or `BACKLINK_MCP_ACTOR`).

| Tools | Purpose |
|---|---|
| `backlinks_status`, `backlinks_list_sites`, `backlinks_get_site`, `backlinks_activity` | Overview, filters (including `needs_person`), history |
| `backlinks_add_site`, `backlinks_update_site` | Manual URLs and the login, registration and publish configs |
| `backlinks_discover_free_sites` | Save new free-directory candidates for staff review |
| `backlinks_probe_site`, `backlinks_probe_unchecked`, `backlinks_check_egress` | Security and reachability checks |
| `backlinks_auto_sign_in`, `backlinks_auto_sign_in_batch`, `backlinks_test_login`, `backlinks_open_human_sign_in` | Accounts |
| `backlinks_accounts_overview`, `backlinks_mailbox_status`, `backlinks_mailbox_test`, `backlinks_find_verification_email`, `backlinks_complete_email_verification` | Account overview and Gmail verification (email text is treated as untrusted) |
| `backlinks_ranked_tenders`, `backlinks_generate_content`, `backlinks_list_content`, `backlinks_verify_content` | Content |
| `backlinks_queue_test_publish`, `backlinks_run_worker`, `backlinks_list_publications`, `backlinks_record_live_url` | Publishing (test queue only) |
| `backlinks_track_link`, `backlinks_list_links`, `backlinks_run_monitor` | Monitoring |

Some actions are deliberately left out of the MCP server: passwords and tokens, approving content, enabling automation or automatic registration, live publishing, and deleting sites. Staff do those in the console.

To connect it, run Claude Code from the repository root. The `.mcp.json` there starts the server. Set `MARKETING_API_KEY` (and `BACKLINK_ENGINE_URL` if the engine isn't on `http://127.0.0.1:4000`) in your shell first, then approve the server when Claude asks. You can also add it by hand:

```bash
claude mcp add tenderhub-backlinks -e MARKETING_API_KEY=... -e BACKLINK_ENGINE_URL=http://127.0.0.1:4000 -- node /path/to/marketing-engine/mcp/backlinks-mcp.mjs
```

The engine's port isn't published on the production host. To use a production engine, reach it through an SSH tunnel to the server, not by exposing the port.

## Workflow

The flow runs **Probe → Test login → Generate content → Approve → Verify → Queue/Publish → Monitor**.

- **Generate content.** There are three kinds:
  - `company_profile`: wording that is unique per site and built from facts on tenderhub.lk.
  - `tender_promo`: the top-ranked open tender, using the AI copy and the branded poster.
  - `tender_roundup`.
  Content that is 55% or more similar (4-gram Jaccard) to content already prepared is refused.
- **Monitor.** It re-checks recorded pages and classifies TenderHub links as dofollow, nofollow, ugc, sponsored or redirect. The possible results are:
  - `LIVE`
  - `LOST`: only for a link that was seen live before.
  - `NOT_FOUND`
  - `UNVERIFIABLE`: challenge pages, 403/429 responses, and pages rendered by JavaScript.

Every action is written to `audit_logs`, and you can see it in the panel's Activity table.

## Tests

`node --test test/backlinks.test.mjs` runs the backlink tests. They cover a real Chromium login against a local fixture server (wrong password, correct password, sealed session, session check, and captcha set to `needs_human`), the vault, import, policy gates, the worker flow, NEEDS_REVIEW recovery, the monitor, and content uniqueness.

### Publication identification on the VPS

The identification worker starts with the engine and wakes every 15 minutes. Each pending live submission and tracked link is due every six hours, independent of the posting schedule. It only reads public pages; it does not submit a listing again.

`GET /api/v1/backlinks/identification` returns submission verification states and the latest 50 durable active/lost notifications. `POST /api/v1/backlinks/identification/run` processes due work; it respects the six hour interval. Both use the existing engine key.

For pending submissions the worker reads the site's homepage and root sitemap, then checks up to eight same-domain URLs with TenderHub in their path. It respects robots restrictions conservatively and pauses on protected pages. This bounded discovery cannot find every directory listing; record the live URL when the directory sends its approval email or its listing is not linked from those pages. A missing search result remains waiting, never rejected or lost. Once a public page contains a direct TenderHub backlink and the monitor independently confirms it, the submission becomes published and an active notification is recorded. Monitoring can subsequently report lost or unverifiable.

Posts & published shows verification state, last check, reasons and persistent notifications. The open dashboard polls once per minute and displays a toast for new notifications. These are dashboard notifications; no email or external notification service is configured. Activation confirms the listing's TenderHub link, not that an uploaded poster image is displayed.

### Live publication dashboard

The Posts & published page uses explicit live publication requests. Approved posts show Publish live, which queues and processes real work through the existing approval and verification checks. Posts on a site with an existing live submission show its state instead of another publish action. The publication table shows real records, verified listing URLs, clearly labelled website links for pending submissions, and poster preparation/upload configuration. Historical dry runs remain in the database and API audit history. Poster upload configuration is not evidence that an image is displayed publicly.

### Free lost-link rechecks

Previously verified links in LOST or UNVERIFIABLE state become due again after one hour; the background identification worker checks due work every 15 minutes. This uses the existing direct HTTP monitor and no paid search, AI or publishing service. A recovered backlink returns to LIVE and generates an active notification. No publication is repeated by this process.

The notification panel shows the latest active/lost transition for each currently tracked link, matching its current state. Events belonging to removed links and superseded lost events remain in the audit log but are excluded from current alerts.

### Chromium verification engine and human console

`ChromiumVerification` is a separate service inside the VPS engine. It uses the installed Chromium, existing fixed egress and isolated per-site browser state. `POST /sites/:id/verification/check` performs a rendered check and, when access is clear, attempts sign-in only if a site-specific credential and login URL already exist. Explicit denial is recorded. Security widgets are never solved by the worker.

A daily due queue rechecks up to three enabled sites with pending human verification, waking hourly. Sites explicitly refusing automated access are excluded from scheduled retries. Interactive sessions take precedence over queued checks.

Websites provides **Chromium check** and **Verify in browser**. The latter opens an authenticated live screenshot console: the user clicks the picture, types into a selected field, uses Tab/Enter and scroll controls, completes security checks, then chooses **Check & save session**. The console expires after ten minutes; two sessions may run simultaneously. Closing or locking the dashboard closes the associated browser. All frame and input requests use the existing API key. No remote debugging port or browser desktop is exposed publicly.

Completion rejects a remaining security check, inaccessible page or unrelated origin. Successful human access saves encrypted per-site cookies using the existing session store. Access clearance and account sign-in are tracked separately; only an explicit login success or visible sign-out control confirms sign-in. Existing credentials can then be used to resume login; publishing permissions and approval checks still apply.

API routes under `/api/v1/backlinks`: `POST /sites/:id/verification/open`, `POST /sites/:id/verification/check`, `GET /verification/sessions/:sessionId`, `GET /verification/sessions/:sessionId/frame`, `POST /verification/sessions/:sessionId/input`, `POST /verification/sessions/:sessionId/complete`, `DELETE /verification/sessions/:sessionId`. Input types are click, text, key and scroll; arbitrary scripts and arbitrary browser commands are not accepted. The existing human-session MCP route now opens this console rather than claiming to show a window on a headless VPS.

A remote Chromium session cannot guarantee acceptance by a site's security provider. If a challenge cannot be completed in the console, use the site's supported browser or official account/API process. Research: [Cloudflare challenge troubleshooting](https://developers.cloudflare.com/cloudflare-challenges/troubleshooting/challenge-solve-issues/), [Playwright screenshot API](https://playwright.dev/docs/screenshots), [Playwright keyboard API](https://playwright.dev/docs/api/class-keyboard).

### Login result detection

The browser waits for visible loading spinners as well as busy button labels before classifying login results. OTP detection uses rendered prompts and visible code fields; password-reset scripts and hidden OTP dialogs do not count as a current verification request. A visible code request takes precedence over a generic URL-based login success. A still-loading login request is recorded as unconfirmed/error and does not automatically proceed to account creation.

### Verification identification

`verification-identification.ts` centralizes detection for login, registration and the remote verification console. It returns a kind (`login_otp`, `email_verification`, `password_reset`, `ambiguous` or `none`), method, channel, confidence, visible field count and non-sensitive evidence labels. Code values, passwords and message text are not returned or logged.

Detection uses rendered controls and nearby instructions from the active verification dialog/form. It recognizes single code fields, grouped digit fields, visible verification iframes, email links and reset forms. Hidden/transparent/inert content, scripts, footer help, coupon fields, card security fields and CAPTCHA provider frames are excluded. Instructions without a confirmed input are marked ambiguous. English prompts and standard HTML code-field attributes are supported; unfamiliar wording may remain ambiguous.

The same result prevents a matching success URL or visible account element from confirming sign-in while a verification step remains. The human console cannot save an unfinished OTP/reset/email step as a completed login. Its live status displays the detected kind, method, channel and confidence. Login results include identification metadata, retain the site's visible rejection reason, and clear stale challenge flags only after a fresh browser observation. Registration uses this detector instead of scanning page HTML for email confirmation phrases.

The final login check limits lookup of a disappeared submit button to 300 ms after navigation. This avoids the default 30-second element wait after the login form has already been replaced; normal page/submit settling still happens before the result is classified.

### Selected automation runs

Today's automation is a separate dashboard page. `GET /api/v1/backlinks/bulk/targets` lists every registered site without a currently verified live TenderHub link, including older sites and submissions awaiting review. The picker searches and filters this full list. It defaults to sites with a configured publisher and no prior accepted submission. Select up to 500 websites for either a read-only rules check or creation/approval/live submission of TenderHub posters and posts. Next saves a persistent run and immediately shows pending items and per-site progress. The authenticated start endpoint accepts selected registered site IDs only while they have no verified live link.

`POST /api/v1/backlinks/bulk/start` accepts `site_ids`, `count`, `action` (`publish` or `check_only`) and explicit `approve_content` for publishing. `GET /api/v1/backlinks/bulk/status` returns the latest run, counts, site rows, content, publication and live-link state. Publishing a requested run approves its generated content without changing the daily schedule's auto-approve setting.

A check-only run can be continued as a live run with `POST /api/v1/backlinks/bulk/:id/promote` and `{ "approve_content": true }` only when at least one checked site is currently ready for a new submission. Only those ready items are reset to pending. `GET /bulk/status` reports `counts.promotable` so the admin page hides the action when there are none. Previously accepted submissions stay tracked and are never submitted again.

Runs/items are stored in `backlink_bulk_runs` and `backlink_bulk_items`. The VPS worker wakes every five seconds, processes up to five items at a time and resumes pending or retrying work after restart. This is independent of the daily three-poster cap. Per-site policy, free-plan checks, missing credentials, mapping and final publication verification still apply. Existing accepted or ambiguous submissions are not posted again. The worker processes only publication IDs belonging to the current item, keeping historical test jobs out of a live bulk run.

A site without a verified live link is not necessarily unsubmitted. The list distinguishes accepted submissions awaiting review, tracked links that need rechecking, configured publishers, and sites needing setup or a person. Unchecked manual sites are screened by the existing browser/terms checker when selected for a run. Protected, paid, prohibited or unconfigured sites retain their specific reason; they are not counted as successful submissions. Site review and verified-public-link stages continue to reflect actual publication/monitor data after submission. Status `completed_with_blockers` means processing finished with unresolved sites; it does not mean all selected sites were published.
