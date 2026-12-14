import { identifyVerification } from "./verification-identification.js";
import type { Page } from "playwright-core";
import { execute } from "../../db/database.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkCredentials, type SiteSecret } from "./credentials.js";
import { BacklinkNetwork } from "./network.js";
import { BacklinkBrowser, NAV_TIMEOUT, isSignedIn, settleAfterSubmit,launchBrowser, newSiteContext, pageChallenge, record, shot, storeState, savedState, type LoginConfig } from "./browser.js";
import { BacklinkError, isTestMode, logActivity, redact, sqlNow } from "./common.js";
import { BacklinkMailbox, passwordLinkConfig } from "./mailbox.js";
import { phoneE164, phoneIntl, phoneLocal } from "./publishers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Registration form description for one site. `fields` maps a CSS selector to
 * a template such as "{{email}}"; `check` lists checkboxes to tick (terms the
 * admin already confirmed). Without `fields` only the obvious email, username
 * and password inputs are filled.
 */
export interface RegisterConfig {
  url?: string;
  fields?: Record<string, string>;
  check?: string[];
  submit_selector?: string;
  success_selector?: string;
  success_url_pattern?: string;
  failure_selector?: string;
  /** Clicks / waits that reveal the sign-up form first (e.g. a "Register" tab next to the login form). */
  open_steps?: Array<{ action: "click" | "wait"; selector: string }>;
  /** Sites that ask for the emailed code on the same page right after sign-up (no link, no separate code page).
   *  The engine reads the code from the connected Gmail and enters it there; the code is never logged. */
  inline_code?: { code_selector: string; submit_selector: string; success_selector?: string };
}

/** Wait for the emailed code (sent after `since`) and enter it on the open page. Returns what happened; never the code. */
async function enterInlineCode(page: any, siteId: number, ic: NonNullable<RegisterConfig["inline_code"]>, since: Date): Promise<{ entered: boolean; confirmed?: boolean | null; reason?: "no_field" | "no_email" }> {
  const field = page.locator(`${ic.code_selector} >> visible=true`).first();
  if (!await field.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) return { entered: false, reason: "no_field" };
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(15_000);
    const found = await BacklinkMailbox.findVerification(siteId, since, false, true).catch(() => null);
    if (found?.found && found.code) {
      await field.fill(found.code);
      const submit = page.locator(`${ic.submit_selector} >> visible=true`).first();
      await Promise.all([
        page.waitForLoadState("domcontentloaded", { timeout: NAV_TIMEOUT }).catch(() => undefined),
        submit.click({ timeout: 10_000 }),
      ]);
      await settleAfterSubmit(page);
      if (!ic.success_selector) return { entered: true, confirmed: null };
      const ok = await page.locator(ic.success_selector).first().waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false);
      return { entered: true, confirmed: ok };
    }
  }
  return { entered: false, reason: "no_email" };
}

export type RegisterOutcome = "dry_run" | "registered" | "pending_verification" | "needs_human" | "blocked" | "failed" | "unclear" | "error";

const PLACEHOLDERS = ["email", "username", "password", "company", "website", "full_name", "first_name", "last_name", "phone", "phone_local", "phone_intl", "phone_e164", "address", "city", "district", "description"] as const;
const EMAIL_INPUT = 'input[type="email"], input[name*="email" i], input[id*="email" i]';
const USER_INPUT = 'input[name*="user" i]:not([type="email"]):not([type="password"]), input[id*="user" i]:not([type="email"]):not([type="password"])';
const SUBMIT = 'button[type="submit"], input[type="submit"], button:has-text("Sign up"), button:has-text("Register"), button:has-text("Create account")';

/** "This email is already registered": the account exists, so it is never registered again. */
export const EXISTING_ACCOUNT = /already (exists|registered|taken|in use|have an account)|account exists|email (is )?(taken|in use)/i;
const REFUSAL_TEXT = /error|invalid|must|exceed|limit|required|too (short|long|weak)|at least|failed|not allowed|incorrect|already|try again|unable/i;

/** Visible validation / error text the site showed after submit, if any (first 200 characters). */
export async function siteRefusal(page: any): Promise<string | null> {
  const selectors = ['[role="alert"]', ".alert-danger", ".alert-error", ".error", ".errors", ".invalid-feedback", ".field-error", ".form-error", ".text-danger", '[class*="text-red"]', '[class*="error" i]', '[aria-live="assertive"]'];
  for (const selector of selectors) {
    const items = page.locator(`${selector}:visible`);
    const count = Math.min(await items.count().catch(() => 0), 5);
    for (let i = 0; i < count; i++) {
      const text = (await items.nth(i).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      if (text && text.length < 400 && REFUSAL_TEXT.test(text)) return text.slice(0, 200);
    }
  }
  return null;
}

/** Values a template may use. Business details come only from the credential; nothing is invented. */
function profile(secret: SiteSecret): Record<string, string | undefined> {
  const x = secret.extra || {};
  return {
    email: x.email || (secret.username.includes("@") ? secret.username : undefined),
    username: secret.username,
    password: secret.password,
    company: x.company || "TenderHub.lk",
    website: x.website || "https://tenderhub.lk",
    full_name: x.full_name, first_name: x.first_name || x.full_name?.split(" ")[0], last_name: x.last_name || x.full_name?.split(" ").slice(1).join(" ") || undefined,
    phone: x.phone, phone_local: phoneLocal(x.phone), phone_intl: phoneIntl(x.phone), phone_e164: phoneE164(x.phone), address: x.address, city: x.city, district: x.district, description: x.description,
  };
}

export function fillTemplate(template: string, values: Record<string, string | undefined>) {
  const missing: string[] = [];
  const text = template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
    if (!(PLACEHOLDERS as readonly string[]).includes(key)) { missing.push(key); return ""; }
    const v = values[key];
    if (v === undefined || v === "") missing.push(key);
    return v ?? "";
  });
  return { text, missing };
}

async function fillDefaults(page: Page, values: Record<string, string | undefined>) {
  let filled = 0;
  const email = page.locator(EMAIL_INPUT).first();
  if (values.email && await email.isVisible().catch(() => false)) { await email.fill(values.email); filled++; }
  const user = page.locator(USER_INPUT).first();
  if (await user.isVisible().catch(() => false)) { await user.fill(values.username!); filled++; }
  const passwords = page.locator('input[type="password"]');
  const n = await passwords.count();
  for (let i = 0; i < n; i++) {
    const p = passwords.nth(i);
    if (await p.isVisible().catch(() => false)) { await p.fill(values.password!); filled++; }
  }
  return { filled, passwords: n };
}

export class BacklinkRegistration {
  /**
   * Create the site account with the vault credential. Allowed only where an
   * admin confirmed the site's terms, and only once: a site whose account
   * status is anything but "none" is never registered again. CAPTCHA,
   * Cloudflare and email verification stop the run for a person. In test
   * mode the form is filled and screenshotted but not submitted.
   */
  static async register(siteId: number, actor = "SYSTEM") {
    const site = await BacklinkRegistry.get(siteId);
    if (!site.auto_register_confirmed_by) throw new BacklinkError("Automatic registration is not enabled for this site. An admin must confirm its terms allow it.", 409);
    if (site.account_status !== "none") throw new BacklinkError(`This site already has an account record (${site.account_status}); it is never registered twice. Use Test login or a human session.`, 409);
    const cfg: RegisterConfig = site.register_config_json ? JSON.parse(site.register_config_json) : {};
    const url = cfg.url || site.registration_url;
    if (!url) throw new BacklinkError("Set the site's registration URL first.");
    const secret = await BacklinkCredentials.resolve(siteId);
    if (!secret?.password) throw new BacklinkError("Set a username/password credential (or opt in to the shared identity) before registering.");
    const values = profile(secret);
    const dryRun = isTestMode();
    const egressIp = await BacklinkNetwork.assertHealthy();

    const started = Date.now();
    let outcome: RegisterOutcome = "error";
    let detail = "";
    let challenge = "none";
    let screenshot: string | null = null;
    const browser = await launchBrowser(true);
    try {
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      let check = await pageChallenge(page);
      if (response && response.status() >= 400) { outcome = "error"; detail = `Registration page returned HTTP ${response.status()}.`; }
      else if (check.outcome === "blocked") { outcome = "blocked"; challenge = check.challenge; detail = check.reason; }
      else if (check.challenge !== "none") { outcome = "needs_human"; challenge = check.challenge; detail = `${check.reason} Register in a human session.`; }
      else {
        let problem = "";
        for (const step of cfg.open_steps || []) {
          const el = page.locator(`${step.selector} >> visible=true`).first();
          const ok = step.action === "click" ? await el.click({ timeout: 10_000 }).then(() => true, () => false)
            : await el.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
          if (!ok) { problem = `Could not open the sign-up form (${step.selector}). Fix register_config.open_steps.`; break; }
          await page.waitForTimeout(500);
        }
        if (problem) { /* reported below */ }
        else if (cfg.fields && Object.keys(cfg.fields).length) {
          for (const [selector, template] of Object.entries(cfg.fields)) {
            const { text, missing } = fillTemplate(template, values);
            if (missing.length) { problem = `Add ${missing.join(", ")} to the credential's profile details (nothing is made up).`; break; }
            const field = page.locator(selector).first();
            if (!await field.isVisible().catch(() => false)) { problem = `Field ${selector} not found on the registration page.`; break; }
            const tag = await field.evaluate((el) => el.tagName.toLowerCase()).catch(() => "input");
            if (tag === "select") await field.selectOption({ label: text }).catch(async () => field.selectOption(text));
            else await field.fill(text);
          }
        } else {
          const r = await fillDefaults(page, values);
          if (!r.passwords) problem = "No password field on the registration page. Set register_config.fields for this site.";
          else if (!r.filled) problem = "No email or username field found. Set register_config.fields for this site.";
        }
        for (const selector of cfg.check || []) {
          if (problem) break;
          const box = page.locator(selector).first();
          if (await box.isVisible().catch(() => false)) await box.check().catch(() => undefined);
          else problem = `Checkbox ${selector} not found.`;
        }
        // A CAPTCHA widget inside the form is a security check: stop for a person.
        check = await pageChallenge(page);
        if (problem) { outcome = "error"; detail = problem; }
        else if (check.challenge !== "none") { outcome = "needs_human"; challenge = check.challenge; detail = `The registration form has a ${check.challenge}. Register in a human session.`; }
        else if (dryRun) { outcome = "dry_run"; detail = "Test mode: the form was filled and screenshotted, not submitted."; }
        else {
          // The first *visible* match, given a moment to render: pages often keep a hidden copy of the
          // form (mobile menu, pre-hydration markup) ahead of the one on screen.
          const submit = page.locator(`${cfg.submit_selector || SUBMIT} >> visible=true`).first();
          await submit.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
          if (!await submit.isVisible().catch(() => false)) { outcome = "error"; detail = "Submit button not found. Set register_config.submit_selector."; }
          else {
            const submittedAt = new Date(Date.now() - 60_000);
            await Promise.all([
              page.waitForLoadState("domcontentloaded", { timeout: NAV_TIMEOUT }).catch(() => undefined),
              submit.click(),
            ]);
            await settleAfterSubmit(page, cfg.success_url_pattern);
            check = await pageChallenge(page);
            let verification = await identifyVerification(page);
            let inlineNote = "";
            if (cfg.inline_code && check.challenge === "none") {
              const r = await enterInlineCode(page, siteId, cfg.inline_code, submittedAt);
              if (r.entered) {
                check = await pageChallenge(page);
                verification = await identifyVerification(page);
                inlineNote = r.confirmed === false ? " The emailed code was entered but the success marker did not appear." : " The emailed code was entered.";
                if (r.confirmed === true) verification = { ...verification, kind: "none" };
              } else if (r.reason === "no_email") inlineNote = " No code email arrived within 2 minutes.";
            }
            const loginCfg: LoginConfig = { success_selector: cfg.success_selector, success_url_pattern: cfg.success_url_pattern };
            if (check.challenge !== "none") { outcome = "needs_human"; challenge = check.challenge; detail = `After submit: ${check.reason} The account may or may not exist; check by hand.`; }
            else if (cfg.failure_selector && await page.locator(cfg.failure_selector).first().isVisible().catch(() => false)) {
              outcome = "failed";
              detail = `The site refused the registration: ${(await page.locator(cfg.failure_selector).first().innerText().catch(() => "")).slice(0, 200)}`;
            }
            else if (verification.kind === 'email_verification') { outcome = 'pending_verification'; detail = 'Account submission reached email confirmation (' + verification.method + ').' + (inlineNote || ' Check the connected mailbox.'); }
            else if (verification.kind !== 'none') { outcome = 'needs_human'; challenge = verification.kind === 'login_otp' ? 'two_factor' : verification.kind; detail = 'After submit: verification step ' + verification.kind + ' (' + verification.method + ') is incomplete.' + inlineNote; }
            else if (await isSignedIn(page, loginCfg, url)) { outcome = "registered"; detail = "Account created." + inlineNote; }
            else {
              // The site's own error message decides: a clear refusal ("too short", "invalid", quota exceeded)
              // means no account was made, so the attempt may be repeated once the cause is fixed.
              const refusal = await siteRefusal(page);
              if (refusal && !EXISTING_ACCOUNT.test(refusal)) { outcome = "failed"; detail = `The site refused the registration: ${refusal}`; }
              else { outcome = "unclear"; detail = refusal ? `The site says: ${refusal}` : "Submitted, but the result page did not confirm success. Check the inbox and the site by hand."; }
            }
            if (outcome === "registered") await storeState(siteId, context, "automation");
            // The site emails a password-setup link: the account is finished only after that link is used.
            if (passwordLinkConfig(site) && ["registered", "unclear"].includes(outcome)) {
              outcome = "pending_verification"; detail = `${detail} The site emails a password-setup link; the engine sets the password from it.`;
            }
          }
        }
      }
      screenshot = await shot(page, siteId, `register-${outcome}`);
      await context.close();
    } catch (e) {
      outcome = "error";
      detail = (e as Error).message.split("\n")[0];
    } finally {
      await browser.close().catch(() => undefined);
    }

    detail = redact(detail, [secret.password!, secret.username]);
    const duration = Date.now() - started;
    await record(siteId, outcome, detail, egressIp, duration, challenge, "register");
    // Once anything was submitted, the account status leaves "none" so the engine never submits again.
    const accountStatus = { registered: "registered", pending_verification: "pending_verification", unclear: "registration_unclear" }[outcome as string]
      ?? (outcome === "needs_human" && detail.startsWith("After submit") ? "registration_unclear" : null);
    await execute(
      `UPDATE backlink_sites SET account_status = COALESCE(?, account_status), account_email = COALESCE(account_email, ?),
         login_status = CASE WHEN ? IN ('needs_human', 'pending_verification') THEN 'needs_human' ELSE login_status END,
         challenge_status = CASE WHEN ? != 'none' THEN ? ELSE challenge_status END,
         last_verified_at = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [accountStatus, accountStatus ? values.email ?? null : null, outcome, challenge, challenge, sqlNow(), ["registered", "dry_run"].includes(outcome) ? null : detail, siteId]);
    await logActivity("backlink_site", siteId, dryRun ? "REGISTRATION_DRY_RUN" : "REGISTRATION_ATTEMPTED", actor, { outcome, challenge, duration_ms: duration });
    return { site_id: siteId, outcome, challenge, detail, duration_ms: duration, egress_ip: egressIp, screenshot, mode: dryRun ? "test" : "live" };
  }
}

export interface AccountStep { step: "session" | "login" | "register" | "email_verification" | "login_after_register"; outcome: string; detail: string }

/**
 * Get a site signed in with the least effort: reuse the saved session, else
 * log in with the vault credential, else (only when allowed and the site has
 * never had an account) register and log in. Stops at the first step that
 * needs a person.
 */
export class BacklinkAccounts {
  static async ensure(siteId: number, actor = "SYSTEM") {
    const site = await BacklinkRegistry.get(siteId);
    const steps: AccountStep[] = [];
    const done = (status: string, next: string) => ({ site_id: siteId, domain: site.domain, status, next, steps });
    if (String(site.publishing_capability).startsWith("api:")) return done("api", "This site publishes through its official API; no browser sign-in is needed.");

    // An account waiting for its verification email: finish that first, if Gmail is connected.
    const magicLogin = site.login_config_json ? !!JSON.parse(site.login_config_json).magic_link?.url : false;
    if (!magicLogin && ["pending_verification", "registration_unclear"].includes(site.account_status) && await BacklinkMailbox.forSite(siteId)) {
      const v = await BacklinkMailbox.completeVerification(siteId, actor);
      steps.push({ step: "email_verification", outcome: v.status, detail: v.detail });
      if (v.status === "signed_in") return done("signed_in", "Nothing to do.");
      if (v.status === "waiting" || v.status === "found") return done(v.status === "found" ? "verification_found" : "verification_waiting", v.detail);
      if (v.status === "needs_human") return done("needs_human", v.detail);
    }

    if (await savedState(siteId)) {
      const s = await BacklinkBrowser.checkSession(siteId);
      steps.push({ step: "session", outcome: s.valid ? "valid" : "expired", detail: s.reason });
      if (s.valid) return done("signed_in", "Nothing to do.");
    }

    // Sites that sign in with an emailed link instead of a password.
    const magic = site.login_config_json ? JSON.parse(site.login_config_json).magic_link : null;
    if (magic?.url) {
      const m = await BacklinkMailbox.magicLinkSignIn(siteId, actor);
      steps.push({ step: "login", outcome: m.status, detail: m.detail });
      if (m.status === "success") return done("signed_in", "Nothing to do.");
      if (m.status === "needs_human") return done("needs_human", "Use Human sign-in to pass the security check; it is never bypassed.");
      return done(m.status === "waiting" ? "verification_waiting" : m.status, m.detail);
    }

    const secret = await BacklinkCredentials.resolve(siteId);
    const loginUrl = site.login_url || (site.login_config_json ? JSON.parse(site.login_config_json).url : null);
    if (secret?.password && loginUrl) {
      const l = await BacklinkBrowser.testLogin(siteId, actor);
      steps.push({ step: "login", outcome: l.outcome, detail: l.detail });
      if (l.outcome === "success") return done("signed_in", "Nothing to do.");
      if (l.outcome === "error") return done("error", l.detail);
      if (l.outcome === "needs_human" || l.outcome === "blocked") return done(l.outcome, "Use Human sign-in to pass the security check; it is never bypassed.");
    } else if (!secret?.password) {
      return done("no_credential", "Set a credential for this site or opt it in to the shared identity.");
    }

    const fresh = await BacklinkRegistry.get(siteId);
    if (fresh.account_status !== "none") {
      return done("login_failed", `An account already exists (${fresh.account_status}); it is never registered twice. Fix the credential, finish email verification, or use Human sign-in.`);
    }
    if (!fresh.auto_register_confirmed_by || !fresh.registration_url) {
      return done("no_account", "No working login. Enable automatic registration for this site (admin confirms its terms) or register by hand.");
    }

    const r = await BacklinkRegistration.register(siteId, actor);
    steps.push({ step: "register", outcome: r.outcome, detail: r.detail });
    // The site emailed a verification link: read it from the connected Gmail (up to ~2 minutes).
    if (r.outcome === "pending_verification" && await BacklinkMailbox.forSite(siteId)) {
      for (let i = 0; i < 6; i++) {
        await sleep(20_000);
        const v = await BacklinkMailbox.completeVerification(siteId, actor);
        if (v.status === "waiting") continue;
        steps.push({ step: "email_verification", outcome: v.status, detail: v.detail });
        return done(v.status, v.status === "signed_in" ? "Nothing to do." : v.detail);
      }
      steps.push({ step: "email_verification", outcome: "waiting", detail: "No verification email yet. Run Auto sign-in again later." });
      return done("verification_waiting", "No verification email yet. Run Auto sign-in again later.");
    }
    if (r.outcome === "registered" && loginUrl) {
      const l = await BacklinkBrowser.testLogin(siteId, actor);
      steps.push({ step: "login_after_register", outcome: l.outcome, detail: l.detail });
      return done(l.outcome === "success" ? "signed_in" : l.outcome, l.outcome === "success" ? "Nothing to do." : l.detail);
    }
    // Many sites send a new account to their sign-in page instead of confirming on screen. One login
    // attempt settles it: success marks the account active; otherwise it stays "unclear" (never re-registered).
    if (r.outcome === "unclear" && loginUrl) {
      const l = await BacklinkBrowser.testLogin(siteId, actor);
      steps.push({ step: "login_after_register", outcome: l.outcome, detail: l.detail });
      if (l.outcome === "success") return done("signed_in", "Account created and signed in.");
      if (l.outcome === "needs_human" || l.outcome === "blocked") return done(l.outcome, "Use Human sign-in to pass the security check; it is never bypassed.");
    }
    const next: Record<string, string> = {
      dry_run: "Test mode: registration was prepared, not submitted. Check the screenshot.",
      registered: "Account created and signed in.",
      pending_verification: "Open the verification email, then run Test login.",
      needs_human: "Register in a Human sign-in session.",
      unclear: "Check the inbox and the site by hand, then set the account status.",
    };
    return done(r.outcome === "registered" ? "signed_in" : r.outcome, next[r.outcome] || r.detail);
  }

  /** Run ensure() over enabled sites that have a credential and are not signed in yet. */
  static async runDue(limit: number, actor = "SYSTEM") {
    const sites = (await BacklinkRegistry.list()).filter((s: any) =>
      s.enabled && s.has_credential && !String(s.publishing_capability).startsWith("api:") && s.login_status !== "success" && s.login_status !== "needs_human" && s.login_status !== "blocked");
    const results = [];
    for (const s of sites.slice(0, Math.min(Math.max(limit, 1), 20))) {
      try { results.push(await this.ensure(s.id, actor)); }
      catch (e) { results.push({ site_id: s.id, domain: s.domain, status: "error", next: (e as Error).message, steps: [] }); }
    }
    return { processed: results.length, results };
  }
}
