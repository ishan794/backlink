import { identifyVerification, type VerificationIdentification } from "./verification-identification.js";
import fs from "fs";
import path from "path";
import { chromium, Browser, BrowserContext, Page } from "playwright-core";
import { CONFIG } from "../../config/env.js";
import { queryOne, execute } from "../../db/database.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkCredentials } from "./credentials.js";
import { BacklinkNetwork, egressProxy } from "./network.js";
import { classifyResponse } from "./probe.js";
import { BacklinkError, logActivity, openSecret, redact, sealSecret, sqlNow } from "./common.js";

export interface LoginConfig {
  url?: string;
  username_selector?: string;
  password_selector?: string;
  /** Some sites ask for the email first and the password on a second step. */
  next_selector?: string;
  submit_selector?: string;
  success_selector?: string;
  success_url_pattern?: string;
  failure_selector?: string;
  /** Page used to check whether a saved session is still signed in. */
  check_url?: string;
}

const DEFAULT_USERNAME = 'input[type="email"], input[name*="email" i], input[id*="email" i], input[name*="user" i], input[id*="user" i], input[name="login" i]';
const DEFAULT_PASSWORD = 'input[type="password"]';
const DEFAULT_SUBMIT = 'button[type="submit"], input[type="submit"], button:has-text("Log in"), button:has-text("Login"), button:has-text("Sign in")';
export const NAV_TIMEOUT = 30_000;

export type LoginOutcome = "success" | "failed" | "needs_human" | "blocked" | "error";

/** Launch the installed Chromium/Edge through the fixed egress route. */
export async function launchBrowser(headless = true): Promise<Browser> {
  const proxy = egressProxy();
  const base = { headless, proxy: proxy || undefined, timeout: NAV_TIMEOUT };
  const attempts: Array<Record<string, string>> = [];
  if (CONFIG.BACKLINK_BROWSER_PATH) attempts.push({ executablePath: CONFIG.BACKLINK_BROWSER_PATH });
  if (CONFIG.BACKLINK_BROWSER_CHANNEL) attempts.push({ channel: CONFIG.BACKLINK_BROWSER_CHANNEL });
  if (!attempts.length) attempts.push({ channel: "msedge" }, { channel: "chrome" }, { channel: "chromium" });
  let last: Error | null = null;
  for (const a of attempts) {
    try { return await chromium.launch({ ...base, ...a }); }
    catch (e) { last = e as Error; }
  }
  throw new BacklinkError(`No Chromium browser could be started (set BACKLINK_BROWSER_PATH or BACKLINK_BROWSER_CHANNEL): ${last?.message.split("\n")[0]}`, 503);
}

export async function savedState(siteId: number) {
  const row = await queryOne<any>("SELECT state_cipher, status FROM backlink_sessions WHERE site_id = ?", [siteId]);
  if (!row || row.status !== "active") return undefined;
  try { return JSON.parse(openSecret(row.state_cipher)); } catch { return undefined; }
}

export async function storeState(siteId: number, context: BrowserContext, by: "automation" | "human") {
  const state = await context.storageState();
  // Session cookies usually expire within weeks; record the soonest known one.
  const expiries = state.cookies.map((c) => c.expires).filter((e) => e && e > 0);
  const expires = expiries.length ? new Date(Math.min(...expiries) * 1000).toISOString().slice(0, 19).replace("T", " ") : null;
  await execute(
    `INSERT INTO backlink_sessions (site_id, state_cipher, status, established_by, established_at, last_checked_at, expires_at)
     VALUES (?, ?, 'active', ?, ?, ?, ?)
     ON CONFLICT(site_id) DO UPDATE SET state_cipher = excluded.state_cipher, status = 'active', established_by = excluded.established_by,
       established_at = excluded.established_at, last_checked_at = excluded.last_checked_at, expires_at = excluded.expires_at`,
    [siteId, sealSecret(JSON.stringify(state)), by, sqlNow(), sqlNow(), expires]);
}

export async function newSiteContext(browser: Browser, siteId: number): Promise<BrowserContext> {
  return browser.newContext({
    storageState: await savedState(siteId),
    userAgent: undefined, // the real browser's own UA; no spoofing
    viewport: { width: 1366, height: 900 },
    locale: "en-GB",
  });
}

/** Security-check detection on a rendered page (same rules as the HTTP probe). */
export async function pageChallenge(page: Page) {
  const html = await page.content().catch(() => "");
  return classifyResponse({ status: 200, headers: {}, body: html });
}

function artifactDir(siteId: number) {
  const dir = path.join(CONFIG.BACKLINK_ARTIFACTS_DIR, `site-${siteId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function shot(page: Page, siteId: number, label: string) {
  const file = path.join(artifactDir(siteId), `${Date.now()}-${label}.png`);
  await page.screenshot({ path: file, fullPage: false }).catch(() => undefined);
  return fs.existsSync(file) ? file : null;
}

/**
 * Let a submitted form finish. Single-page apps keep a busy button
 * ("Signing in…", "Creating account…") while their API call runs, so wait
 * (up to ~25 s) for the success URL or for the busy label to go away.
 */
export async function settleAfterSubmit(page: Page, successUrlPattern?: string) {
  await page.waitForLoadState("networkidle", { timeout: 12_000 }).catch(() => undefined);
  if (successUrlPattern && await page.waitForURL(new RegExp(successUrlPattern, "i"), { timeout: 25_000 }).then(() => true).catch(() => false)) {
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    return;
  }
  await page.waitForFunction(() => !Array.from(document.querySelectorAll("button, input[type=submit]")).some((b) => {
    if (!(b as HTMLElement).getClientRects().length || getComputedStyle(b).visibility === 'hidden') return false;
    const spinner = Array.from(b.querySelectorAll('[role="progressbar"], .spinner-border, .spinner-grow, .v-progress-circular, .ant-spin-spinning')).some(e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
    if (spinner || b.getAttribute('aria-busy') === 'true') return true;
    const t = ((b as HTMLElement).innerText || (b as HTMLInputElement).value || "").trim();
    return /(\.\.\.|…)$|^(signing|logging|creating|submitting|saving|loading|please wait)/i.test(t);
  }), undefined, { timeout: 25_000, polling: 500 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
}

/** Only rendered prompts count; scripts and hidden reset dialogs do not. */
export async function needsVerificationCode(page: Page) {
  const identified = await identifyVerification(page);
  return identified.method === 'otp' && identified.confidence === 'high';
}

function verificationReason(v: VerificationIdentification) {
  if(v.kind === 'password_reset') return 'Password reset or account recovery is open. Complete recovery before retrying sign-in.';
  if(v.kind === 'email_verification') return 'The site requires email confirmation (' + v.method + '). Check the connected account mailbox.';
  if(v.kind === 'login_otp') return 'The site requires a login verification code (' + v.channel + '). Complete this verification to continue.';
  return 'Code instructions are visible, but an active verification form could not be confirmed. Wait for the page or inspect the browser.';
}
const verificationChallenge = (v: VerificationIdentification) => v.kind === 'login_otp' ? 'two_factor' : v.kind === 'ambiguous' ? 'verification_unknown' : v.kind;

export async function isSignedIn(page: Page, cfg: LoginConfig, loginUrl: string, identified?: VerificationIdentification) {
  if((identified || await identifyVerification(page)).kind !== 'none') return false;
  if (cfg.success_selector && await page.locator(cfg.success_selector).first().isVisible().catch(() => false)) return true;
  if (cfg.success_url_pattern && new RegExp(cfg.success_url_pattern, "i").test(page.url())) return true;
  const passwordVisible = await page.locator(cfg.password_selector || DEFAULT_PASSWORD).first().isVisible().catch(() => false);
  const leftLogin = new URL(page.url()).pathname !== new URL(loginUrl).pathname;
  // Without explicit config: no visible password field and we moved off the login page.
  return !cfg.success_selector && !cfg.success_url_pattern && !passwordVisible && leftLogin;
}

export async function record(siteId: number, outcome: string, detail: string, egressIp: string | null, duration: number, challenge = "none", kind = "login") {
  await execute(
    `INSERT INTO backlink_verifications (site_id, kind, outcome, challenge, egress_ip, detail, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [siteId, kind, outcome, challenge, egressIp, detail.slice(0, 1000), duration]);
}

export class BacklinkBrowser {
  /**
   * Real login test with the site's own credentials. Stops at the first
   * security check (Cloudflare, CAPTCHA, 2FA) and marks the site for human
   * verification; nothing is solved or worked around automatically.
   */
  static async testLogin(siteId: number, actor = "SYSTEM") {
    const site = await BacklinkRegistry.get(siteId);
    const cfg: LoginConfig = site.login_config_json ? JSON.parse(site.login_config_json) : {};
    const loginUrl = cfg.url || site.login_url;
    if (!loginUrl) throw new BacklinkError("Set the site's login URL first.");
    const secret = await BacklinkCredentials.resolve(siteId);
    if (!secret?.password) throw new BacklinkError("This site has no username/password credential.");
    const egressIp = await BacklinkNetwork.assertHealthy();

    const started = Date.now();
    let outcome: LoginOutcome = "error";
    let detail = "";
    let challenge = "none";
    let screenshot: string | null = null;
    let identification: VerificationIdentification | null = null;
    let observedChallenge = false;
    const browser = await launchBrowser(true);
    try {
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      const response = await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);

      let check = await pageChallenge(page);
      observedChallenge = true;
      identification = await identifyVerification(page);
      if (response && response.status() >= 500) { outcome = "error"; detail = `Login page returned HTTP ${response.status()}.`; }
      else if (check.outcome === "blocked") { outcome = "blocked"; challenge = check.challenge; detail = check.reason; }
      else if (check.challenge !== "none") { outcome = "needs_human"; challenge = check.challenge; detail = check.reason; }
      else if (identification.kind !== 'none') { outcome = identification.kind === 'ambiguous' ? 'error' : 'needs_human'; challenge = verificationChallenge(identification); detail = verificationReason(identification); }
      else if (await isSignedIn(page, cfg, loginUrl, identification)) { outcome = "success"; detail = "Already signed in with the saved session."; }
      else {
        const user = page.locator(cfg.username_selector || DEFAULT_USERNAME).first();
        if (!await user.isVisible().catch(() => false)) {
          outcome = "error"; detail = "Username/email field not found. Set login_config.username_selector.";
        } else {
          await user.fill(secret.username);
          if (cfg.next_selector) {
            await page.locator(cfg.next_selector).first().click();
            await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
          }
          const pass = page.locator(cfg.password_selector || DEFAULT_PASSWORD).first();
          if (!await pass.isVisible({ timeout: 10_000 }).catch(() => false)) {
            check = await pageChallenge(page);
            outcome = check.challenge !== "none" ? "needs_human" : "error";
            challenge = check.challenge;
            detail = check.challenge !== "none" ? check.reason : "Password field not found. Set login_config.password_selector.";
          } else {
            await pass.fill(secret.password);
            const submit = page.locator(cfg.submit_selector || DEFAULT_SUBMIT).first();
            await Promise.all([
              page.waitForLoadState("domcontentloaded", { timeout: NAV_TIMEOUT }).catch(() => undefined),
              submit.isVisible().then((v) => (v ? submit.click() : pass.press("Enter"))),
            ]);
            await settleAfterSubmit(page, cfg.success_url_pattern);

            check = await pageChallenge(page);
            identification = await identifyVerification(page);
            if (check.challenge !== "none") { outcome = "needs_human"; challenge = check.challenge; detail = `After submit: ${check.reason}`; }
            else if (await submit.locator('[role="progressbar"], .spinner-border, .spinner-grow, .v-progress-circular, .ant-spin-spinning').first().isVisible().catch(() => false) || await submit.getAttribute('aria-busy', { timeout: 300 }).catch(() => null) === 'true') { outcome = "error"; detail = "The site's login request is still loading; sign-in could not be confirmed. This is not an OTP prompt or a confirmed password rejection."; }
            else if (cfg.failure_selector && await page.locator(cfg.failure_selector).first().isVisible().catch(() => false)) { outcome = "failed"; detail = "The site refused sign-in: " + (await page.locator(cfg.failure_selector).first().innerText().catch(() => "Credentials not accepted.")).slice(0,300); }
            else if (identification.kind !== "none") { outcome = identification.kind === "ambiguous" ? "error" : "needs_human"; challenge = verificationChallenge(identification); detail = verificationReason(identification); }
            else if (await isSignedIn(page, cfg, loginUrl, identification)) { outcome = "success"; detail = "Signed in."; }
            else { outcome = "failed"; detail = "Still on the login page after submitting; credentials were not accepted or the page needs configuration."; }
          }
        }
      }
      // A members-only page settles it: a site that quietly drops the session (or never opened one)
      // sends us back to sign in there, however the page after submit looked.
      if (outcome === "success" && cfg.check_url) {
        await page.goto(cfg.check_url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT }).catch(() => undefined);
        await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
        const bounced = new URL(page.url()).pathname === new URL(loginUrl).pathname
          || await page.locator(cfg.password_selector || DEFAULT_PASSWORD).first().isVisible().catch(() => false);
        if (bounced) { outcome = "failed"; detail = `Login looked successful, but ${cfg.check_url} sent us back to sign in: the site did not accept the session.`; }
      }
      screenshot = await shot(page, siteId, `login-${outcome}`);
      if (outcome === "success") await storeState(siteId, context, "automation");
      await context.close();
    } catch (e) {
      outcome = "error";
      detail = (e as Error).message.split("\n")[0];
    } finally {
      await browser.close().catch(() => undefined);
    }

    detail = redact(detail, [secret.password, secret.username]);
    const duration = Date.now() - started;
    await record(siteId, outcome, detail, egressIp, duration, challenge);
    const status = outcome === "success" ? "success" : outcome === "needs_human" ? "needs_human" : outcome === "blocked" ? "blocked" : outcome === "failed" ? "failed" : "error";
    await execute(
      `UPDATE backlink_sites SET login_status = ?, challenge_status = CASE WHEN ? THEN ? ELSE challenge_status END,
         account_status = CASE WHEN ? = 'success' THEN 'active' ELSE account_status END,
         last_verified_at = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [status, observedChallenge ? 1 : 0, challenge, outcome, sqlNow(), outcome === "success" ? null : detail, siteId]);
    await logActivity("backlink_site", siteId, "LOGIN_TESTED", actor, { outcome, challenge, identification, duration_ms: duration });
    return { site_id: siteId, outcome, challenge, detail, duration_ms: duration, egress_ip: egressIp, screenshot, identification };
  }

  /** Is the saved session still signed in? Expired sessions ask for re-authentication. */
  static async checkSession(siteId: number) {
    const site = await BacklinkRegistry.get(siteId);
    const cfg: LoginConfig = site.login_config_json ? JSON.parse(site.login_config_json) : {};
    if (!await savedState(siteId)) return { site_id: siteId, valid: false, reason: "No saved session." };
    const egressIp = await BacklinkNetwork.assertHealthy();
    const started = Date.now();
    const browser = await launchBrowser(true);
    let valid = false;
    let reason = "";
    try {
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      const loginUrl = cfg.url || site.login_url || site.url;
      await page.goto(cfg.check_url || loginUrl, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      const check = await pageChallenge(page);
      if (check.challenge !== "none") reason = check.reason;
      else { valid = await isSignedIn(page, cfg, loginUrl); reason = valid ? "Session is signed in." : "Session expired."; }
      if (valid) await storeState(siteId, context, "automation");
      await context.close();
    } catch (e) {
      reason = (e as Error).message.split("\n")[0];
    } finally {
      await browser.close().catch(() => undefined);
    }
    await record(siteId, valid ? "session_valid" : "session_expired", reason, egressIp, Date.now() - started);
    await execute("UPDATE backlink_sessions SET status = ?, last_checked_at = ? WHERE site_id = ?", [valid ? "active" : "expired", sqlNow(), siteId]);
    if (!valid) await execute("UPDATE backlink_sites SET login_status = 'reauth_required', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [reason, siteId]);
    return { site_id: siteId, valid, reason };
  }

  /**
   * Opens a visible browser window for an authorised person to complete a
   * security check or sign in by hand. The engine only watches for the
   * signed-in state and then saves the session. Requires a desktop session
   * on the machine running the engine.
   */
  static async openForHuman(siteId: number, actor: string, timeoutMinutes = 10) {
    const site = await BacklinkRegistry.get(siteId);
    const cfg: LoginConfig = site.login_config_json ? JSON.parse(site.login_config_json) : {};
    const loginUrl = cfg.url || site.login_url || site.url;
    await logActivity("backlink_site", siteId, "HUMAN_SESSION_OPENED", actor, { timeoutMinutes });
    const browser = await launchBrowser(false);
    const deadline = Date.now() + Math.min(Math.max(timeoutMinutes, 1), 30) * 60_000;
    let signedIn = false;
    try {
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT }).catch(() => undefined);
      while (Date.now() < deadline && !page.isClosed()) {
        await page.waitForTimeout(3_000).catch(() => undefined);
        if (page.isClosed()) break;
        const check = await pageChallenge(page);
        if (check.challenge === "none" && await isSignedIn(page, cfg, loginUrl)) { signedIn = true; break; }
      }
      if (signedIn) await storeState(siteId, context, "human");
      await context.close().catch(() => undefined);
    } finally {
      await browser.close().catch(() => undefined);
    }
    await record(siteId, signedIn ? "success" : "needs_human", signedIn ? "Signed in by an authorised person." : "Human session closed or timed out before sign-in.", null, 0, signedIn ? "none" : "human_pending");
    await execute("UPDATE backlink_sites SET login_status = ?, last_verified_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [signedIn ? "success" : "needs_human", sqlNow(), siteId]);
    await logActivity("backlink_site", siteId, signedIn ? "HUMAN_SESSION_SIGNED_IN" : "HUMAN_SESSION_ENDED", actor);
    return { site_id: siteId, signed_in: signedIn };
  }
}
