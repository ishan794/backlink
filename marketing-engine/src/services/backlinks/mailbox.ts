import { ImapFlow, type MessageStructureObject } from "imapflow";
import { CONFIG } from "../../config/env.js";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkCredentials } from "./credentials.js";
import { egressProxy } from "./network.js";
import { BacklinkBrowser, NAV_TIMEOUT, launchBrowser, newSiteContext, pageChallenge, record, shot, storeState, type LoginConfig } from "./browser.js";
import { BacklinkError, emailHint, isTestMode, logActivity, openSecret, sealSecret, sqlNow } from "./common.js";

/**
 * Gmail mailbox used to finish email verification after a registration.
 * Connected with a Google App Password over IMAP (imap.gmail.com:993). The
 * app password is sealed like every other credential and never returned.
 *
 * Mail is untrusted input: the engine only reads messages that arrived after
 * the registration attempt, only follows a link whose host is the site's own
 * domain, and never returns message bodies or full links to the API.
 */
const GMAIL_HOST = "imap.gmail.com";
const GMAIL_PORT = 993;
const MAX_MESSAGES = 30;
const MAX_PART_BYTES = 400_000;
const VERIFY_WORDS = /verif|confirm|activat|validat|complete.{0,20}(registration|sign.?up)|registration|验证|驗證|确认|確認|激活|注册|註冊/i;
// Chinese sites write "verification code" as 验证码 (simplified) or 驗證碼 (traditional).
const CODE_WORDS = /\b(code|otp|one.?time)\b|验证码|驗證碼|校验码|动态码|動態碼/i;
/** Words of an emailed sign-in ("magic") link. */
const SIGNIN_WORDS = /sign.?in|log.?in|magic|auth|callback|token|session/i;
const AVOID_WORDS = /unsubscribe|opt.?out|preferences|privacy|terms|logout|sign.?out|reset.{0,10}password|forgot|report|abuse|help|support|contact/i;

export interface MailboxRow { id: number; email: string; host: string; port: number; secret_cipher: string; status: string; last_checked_at: string | null; last_error: string | null }

export interface VerificationLink { url: string; score: number; text: string }

/**
 * An href as written in HTML mail: WordPress and others encode "&" as "&#038;" (or "&#38;", "&#x26;"),
 * not only "&amp;". Left undecoded, "#038;key=..." becomes a URL fragment and the link loses its key.
 */
export function decodeHref(raw: string): string {
  return raw
    .replace(/&(?:amp|#0*38|#x0*26);/gi, "&")
    .replace(/&#0*61;|&#x0*3d;/gi, "=")
    .replace(/&#0*63;|&#x0*3f;/gi, "?")
    .replace(/&#0*47;|&#x0*2f;/gi, "/")
    .trim();
}

/** Links in a message that point at the site's own domain and look like a verification link. */
export function extractVerificationLinks(body: string, siteDomains: string[], signIn = false): VerificationLink[] {
  const domains = siteDomains.filter(Boolean).map((d) => d.toLowerCase().replace(/^www\./, ""));
  const found = new Map<string, VerificationLink>();
  const consider = (raw: string, text: string) => {
    const href = decodeHref(raw);
    let u: URL;
    try { u = new URL(href); } catch { return; }
    if (u.protocol !== "https:" && u.protocol !== "http:") return;
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (!domains.some((d) => host === d || host.endsWith(`.${d}`))) return;
    const hay = `${u.pathname} ${u.search} ${text}`;
    if (AVOID_WORDS.test(hay) && !VERIFY_WORDS.test(u.pathname + u.search)) return;
    const score = (VERIFY_WORDS.test(u.pathname + u.search) ? 2 : 0) + (VERIFY_WORDS.test(text) ? 1 : 0) + (u.search.length > 20 ? 1 : 0)
      + (signIn && SIGNIN_WORDS.test(`${u.pathname} ${u.search} ${text}`) ? 2 : 0);
    if (score === 0) return;
    const prev = found.get(u.href);
    if (!prev || prev.score < score) found.set(u.href, { url: u.href, score, text: text.replace(/\s+/g, " ").trim().slice(0, 80) });
  };
  for (const m of body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) consider(m[1], m[2].replace(/<[^>]+>/g, " "));
  for (const m of body.replace(/<[^>]+>/g, " ").matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) consider(m[0], "");
  return [...found.values()].sort((a, b) => b.score - a.score);
}

/**
 * A one-time verification code in an email that names the site. Sign-up services such as AWS
 * Cognito send codes from their own domain (verificationemail.com), so the site is recognised by
 * the sender's domain or its name in the message, never by a guess.
 */
/** Every link on the site's own domain (for a configured link pattern, e.g. a password-setup link). */
export function extractSiteLinks(body: string, siteDomains: string[]): VerificationLink[] {
  const domains = siteDomains.filter(Boolean).map((d) => d.toLowerCase().replace(/^www\./, ""));
  const out = new Map<string, VerificationLink>();
  const add = (raw: string, text: string) => {
    try {
      const u = new URL(decodeHref(raw));
      const host = u.hostname.toLowerCase().replace(/^www\./, "");
      if (!/^https?:$/.test(u.protocol) || !domains.some((d) => host === d || host.endsWith(`.${d}`))) return;
      if (!out.has(u.href)) out.set(u.href, { url: u.href, score: 1, text: text.replace(/\s+/g, " ").trim().slice(0, 80) });
    } catch { /* not a URL */ }
  };
  for (const m of body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) add(m[1], m[2].replace(/<[^>]+>/g, " "));
  for (const m of body.replace(/<[^>]+>/g, " ").matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) add(m[0], "");
  return [...out.values()];
}

/** example.co for tools.example.co; example.com.lk for x.example.com.lk. Empty when too short to be specific. */
export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (parts.length < 2) return "";
  const generic = ["com", "co", "org", "net", "gov", "edu", "ac", "ltd", "plc", "sch"];
  const take = parts.length >= 3 && generic.includes(parts[parts.length - 2]) ? 3 : 2;
  const base = parts.slice(-take);
  return base[0].length >= 3 ? base.join(".") : "";
}

export function extractVerificationCode(subject: string, body: string, from: string, siteDomains: string[]): string | null {
  const text = body.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
  const hosts = siteDomains.filter(Boolean).map((d) => d.toLowerCase().replace(/^www\./, ""));
  const names = hosts.map((h) => h.split(".").slice(-2)[0]).filter((n) => n && n.length >= 4);
  const sender = from.toLowerCase().split("@")[1] || "";
  const hay = `${subject} ${text}`.toLowerCase();
  // A site on a subdomain (tools.example.co) often mails from its main domain (example.co).
  const senderBase = registrableDomain(sender);
  const namesSite = hosts.some((h) => sender === h || sender.endsWith(`.${h}`) || (!!senderBase && registrableDomain(h) === senderBase))
    || names.some((n) => hay.includes(n));
  if (!namesSite || !CODE_WORDS.test(hay) || !VERIFY_WORDS.test(hay)) return null;
  const m = `${subject} ${text}`.match(/(?:code|otp|验证码|驗證碼)\D{0,60}?\b(\d{6})\b/i) || `${subject} ${text}`.match(/(?:code|otp|验证码|驗證碼)\D{0,60}?\b(\d{4,8})\b/i);
  if (m) return m[1];
  // "Enter this code to verify your email and finish creating your account. 123456": the code sits
  // further from the word "code". Accept it only when the email has exactly one standalone 6-digit number.
  const six = new Set([...`${subject} ${text}`.replace(/https?:\/\/\S+/g, " ").matchAll(/(?<![\d.,:/+#-])\b(\d{6})\b(?![\d.,:/-])/g)].map((x) => x[1]));
  return six.size === 1 ? [...six][0] : null;
}

/** register_config.verify_code: the site's own page where an emailed code is entered. */
export interface VerifyCodeConfig { url: string; code_selector: string; email_selector?: string; submit_selector: string; success_selector?: string; success_url_pattern?: string; failure_selector?: string }
export function verifyCodeConfig(site: { register_config_json?: string | null }): VerifyCodeConfig | null {
  try {
    const v = site.register_config_json ? JSON.parse(site.register_config_json).verify_code : null;
    return v && typeof v.url === "string" && /^https:\/\//.test(v.url) && v.code_selector && v.submit_selector ? v : null;
  } catch { return null; }
}

/** register_config.password_link: the site emails a link to set the password (no password field at sign-up). */
export interface PasswordLinkConfig { link_pattern: string; password_selector: string; confirm_selector?: string; submit_selector: string; success_selector?: string }
export function passwordLinkConfig(site: { register_config_json?: string | null }): PasswordLinkConfig | null {
  try {
    const v = site.register_config_json ? JSON.parse(site.register_config_json).password_link : null;
    if (!v || typeof v.link_pattern !== "string" || !v.password_selector || !v.submit_selector) return null;
    new RegExp(v.link_pattern, "i");
    return v;
  } catch { return null; }
}

/** Show where a link goes without exposing its token. */
export const maskLink = (url: string) => { try { const u = new URL(url); return `${u.host}${u.pathname}${u.search ? "?…" : ""}`; } catch { return "(invalid link)"; } };

function textParts(node: MessageStructureObject | undefined, out: Array<{ part: string; type: string }> = []) {
  if (!node) return out;
  if (node.childNodes?.length) node.childNodes.forEach((c) => textParts(c, out));
  else if (/^text\/(html|plain)$/i.test(node.type || "") && (node.size || 0) <= MAX_PART_BYTES && node.disposition !== "attachment") out.push({ part: node.part || "1", type: node.type.toLowerCase() });
  return out;
}

async function streamText(stream: NodeJS.ReadableStream) {
  let size = 0; const chunks: Buffer[] = [];
  for await (const c of stream as AsyncIterable<Buffer>) { size += c.length; if (size > MAX_PART_BYTES) break; chunks.push(Buffer.from(c)); }
  return Buffer.concat(chunks).toString("utf8");
}

export class BacklinkMailbox {
  static async list() {
    const rows = await queryAll<MailboxRow>("SELECT id, email, host, port, status, last_checked_at, last_error FROM backlink_mailboxes ORDER BY email");
    return rows.map((r) => ({ ...r, email_hint: emailHint(r.email) }));
  }

  static async set(input: { email?: string; app_password?: string }, actor: string) {
    const email = String(input.email || "").trim().toLowerCase();
    const pass = String(input.app_password || "").replace(/\s+/g, "");
    if (!/^[^@\s]+@(gmail\.com|googlemail\.com|[a-z0-9.-]+\.[a-z]{2,})$/i.test(email) || email.length > 255) throw new BacklinkError("Enter the Gmail (or Google Workspace) address.");
    if (!/^[a-z]{16}$/i.test(pass)) throw new BacklinkError("Enter the 16-letter Google App Password (Google Account → Security → App passwords). The normal Gmail password is not accepted.");
    await execute(
      `INSERT INTO backlink_mailboxes (email, host, port, secret_cipher, status, updated_by) VALUES (?, ?, ?, ?, 'untested', ?)
       ON CONFLICT(email) DO UPDATE SET secret_cipher = excluded.secret_cipher, status = 'untested', last_error = NULL, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`,
      [email, GMAIL_HOST, GMAIL_PORT, sealSecret(pass), actor]);
    await logActivity("backlink_mailbox", emailHint(email), "MAILBOX_SET", actor);
    return this.test(email, actor);
  }

  static async remove(email: string, actor: string) {
    await execute("DELETE FROM backlink_mailboxes WHERE email = ?", [String(email).toLowerCase()]);
    await logActivity("backlink_mailbox", emailHint(email), "MAILBOX_REMOVED", actor);
  }

  private static async row(email: string) {
    return queryOne<MailboxRow>("SELECT * FROM backlink_mailboxes WHERE email = ?", [email.toLowerCase()]);
  }

  private static client(row: MailboxRow) {
    return new ImapFlow({
      host: row.host, port: row.port, secure: true,
      auth: { user: row.email, pass: openSecret(row.secret_cipher) },
      // Same single static egress as the browser (validated by egressProxy()).
      logger: false, proxy: egressProxy() ? CONFIG.BACKLINK_EGRESS_PROXY.trim() : undefined,
      connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 60_000,
    });
  }

  private static async mark(row: MailboxRow, ok: boolean, error: string | null) {
    await execute("UPDATE backlink_mailboxes SET status = ?, last_checked_at = ?, last_error = ? WHERE id = ?", [ok ? "connected" : "error", sqlNow(), error, row.id]);
  }

  /** Sign in over IMAP and open the inbox. Read-only. */
  static async test(email: string, actor = "SYSTEM") {
    const row = await this.row(email);
    if (!row) throw new BacklinkError("This mailbox is not connected.", 404);
    const client = this.client(row);
    try {
      await client.connect();
      const box = await client.mailboxOpen("INBOX", { readOnly: true });
      await this.mark(row, true, null);
      await logActivity("backlink_mailbox", emailHint(row.email), "MAILBOX_TESTED", actor, { ok: true });
      return { email: emailHint(row.email), ok: true, messages: box.exists };
    } catch (e) {
      const msg = /auth|credential|invalid/i.test(String((e as any)?.responseText || (e as Error).message))
        ? "Gmail refused the app password. Create a new App Password and save it again."
        : `Could not reach Gmail: ${(e as Error).message.split("\n")[0]}`;
      await this.mark(row, false, msg);
      await logActivity("backlink_mailbox", emailHint(row.email), "MAILBOX_TESTED", actor, { ok: false });
      return { email: emailHint(row.email), ok: false, error: msg };
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  /** The mailbox that receives this site's account emails, if one is connected. */
  static async forSite(siteId: number) {
    const secret = await BacklinkCredentials.resolve(siteId);
    if (!secret) return null;
    const email = (secret.extra?.email || (secret.username.includes("@") ? secret.username : "")).toLowerCase();
    if (!email) return null;
    const row = await this.row(email);
    return row ? { row, email } : null;
  }

  /**
   * Find the newest verification email for this site that arrived after
   * `since`. Read-only: nothing is opened or marked.
   */
  static async findVerification(siteId: number, since: Date, signIn = false, allowCode = false, linkPattern?: RegExp) {
    const site = await BacklinkRegistry.get(siteId);
    const box = await this.forSite(siteId);
    if (!box) return { found: false as const, reason: "No connected Gmail mailbox matches this site's account email." };
    const domains = [site.domain, ...[site.registration_url, site.login_url, site.url].map((u: string | null) => { try { return u ? new URL(u).hostname : ""; } catch { return ""; } })];
    const codeSite = allowCode || !!verifyCodeConfig(site);
    const client = this.client(box.row);
    try {
      await client.connect();
      for (const folder of ["INBOX", "[Gmail]/Spam"]) {
        const lock = await client.getMailboxLock(folder).catch(() => null);
        if (!lock) continue;
        try {
          const uids = (await client.search({ since }, { uid: true })) || [];
          for (const uid of uids.slice(-MAX_MESSAGES).reverse()) {
            const msg = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true, internalDate: true }, { uid: true });
            if (!msg || (msg.internalDate && new Date(msg.internalDate) < since)) continue;
            const meta = {
              folder,
              subject: String(msg.envelope?.subject || "").slice(0, 140),
              from: msg.envelope?.from?.[0]?.address || "",
              received: msg.internalDate ? new Date(msg.internalDate).toISOString() : null,
            };
            for (const p of textParts(msg.bodyStructure)) {
              const dl = await client.download(String(uid), p.part, { uid: true });
              const body = await streamText(dl.content);
              const links = linkPattern ? extractSiteLinks(body, domains).filter((l) => linkPattern.test(l.url)) : extractVerificationLinks(body, domains, signIn);
              if (links.length) {
                await this.mark(box.row, true, null);
                return { found: true as const, url: links[0].url, code: null as string | null, ...meta };
              }
              // Emailed codes are used only where the site's code-entry page is configured.
              const code = codeSite ? extractVerificationCode(meta.subject, body, meta.from, domains) : null;
              if (code) {
                await this.mark(box.row, true, null);
                return { found: true as const, url: "", code, ...meta };
              }
            }
          }
        } finally { lock.release(); }
      }
      await this.mark(box.row, true, null);
      return { found: false as const, reason: `No verification email from ${site.domain} since ${since.toISOString().slice(0, 16).replace("T", " ")} UTC.` };
    } catch (e) {
      await this.mark(box.row, false, (e as Error).message.split("\n")[0]);
      throw new BacklinkError(`Gmail check failed: ${(e as Error).message.split("\n")[0]}`, 502);
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  /** When the last registration for the site was attempted (verification emails are only read after it). */
  static async registeredSince(siteId: number) {
    const row = await queryOne<{ created_at: string }>("SELECT created_at FROM backlink_verifications WHERE site_id = ? AND kind = 'register' ORDER BY id DESC LIMIT 1", [siteId]);
    const t = row ? Date.parse(row.created_at.replace(" ", "T") + "Z") : Date.now() - 3 * 86400_000;
    return new Date(t - 10 * 60_000);
  }

  /**
   * Find the verification email and open its link in the site's browser
   * context. Test mode only reports what was found. A security check on the
   * verification page stops for a person, like everywhere else.
   */
  static async completeVerification(siteId: number, actor = "SYSTEM") {
    const site = await BacklinkRegistry.get(siteId);
    if (!["pending_verification", "registration_unclear"].includes(site.account_status)) {
      throw new BacklinkError(`This site is not waiting for email verification (account status: ${site.account_status}).`, 409);
    }
    const pl = passwordLinkConfig(site);
    const found = await this.findVerification(siteId, await this.registeredSince(siteId), false, false, pl ? new RegExp(pl.link_pattern, "i") : undefined);
    if (!found.found) return { site_id: siteId, status: "waiting", detail: found.reason };
    const summary = { subject: found.subject, from: found.from, received: found.received, link: found.code ? "(emailed code)" : maskLink(found.url) };
    if (isTestMode()) {
      await logActivity("backlink_site", siteId, "VERIFICATION_EMAIL_FOUND", actor, { link: summary.link, opened: false });
      return { site_id: siteId, status: "found", detail: "Test mode: the verification email was found but not used.", email: summary };
    }

    const started = Date.now();
    let status = "error"; let detail = ""; let challenge = "none"; let screenshot: string | null = null;
    const browser = await launchBrowser(true);
    try {
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      const vc = found.code ? verifyCodeConfig(site) : null;
      if (pl && found.url) {
        // Password-setup link: set the site's vault password on the site's own page (never shown or logged).
        const secret = await BacklinkCredentials.resolve(siteId);
        const res = await page.goto(found.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
        let check = await pageChallenge(page);
        const pw = page.locator(`${pl.password_selector} >> visible=true`).first();
        if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `${check.reason} Set the password by hand.`; }
        else if (res && res.status() >= 400) { status = "failed"; detail = `The password page returned HTTP ${res.status()}.`; }
        else if (!secret?.password) { status = "error"; detail = "The site's credential has no password to set."; }
        else if (!await pw.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) {
          const body = (await page.innerText("body").catch(() => "")).slice(0, 3000);
          status = "failed"; detail = /expired|invalid|no longer valid/i.test(body) ? "The site says the password link is invalid or expired. Request a new one." : `Password field ${pl.password_selector} not found. Fix register_config.password_link.`;
        } else {
          await pw.fill(secret.password);
          if (pl.confirm_selector) await page.locator(`${pl.confirm_selector} >> visible=true`).first().fill(secret.password).catch(() => undefined);
          await page.locator(`${pl.submit_selector} >> visible=true`).first().click({ timeout: 10_000 });
          await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
          await page.waitForTimeout(2_000);
          check = await pageChallenge(page);
          const text = (await page.innerText("body").catch(() => "")).slice(0, 5000);
          if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `After setting the password: ${check.reason}`; }
          else if (/(too weak|too short|at least \d+|must contain|do not match|invalid|expired)/i.test(text) && await pw.isVisible().catch(() => false)) { status = "failed"; detail = "The site did not accept the new password (rules or expired link)."; }
          else if ((pl.success_selector && await page.locator(pl.success_selector).first().isVisible().catch(() => false)) || !await pw.isVisible().catch(() => false)) { status = "verified"; detail = "Password set from the emailed link."; }
          else { status = "unclear"; detail = "Password entered; the page did not confirm it. Trying to sign in."; }
        }
      } else if (found.code && vc) {
        // Emailed code: enter it on the site's own verification page (never echoed anywhere).
        const secret = await BacklinkCredentials.resolve(siteId);
        const email = (secret?.extra as any)?.email || (secret?.username?.includes("@") ? secret.username : "");
        const res = await page.goto(vc.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
        let check = await pageChallenge(page);
        const codeInput = page.locator(vc.code_selector).first();
        if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `${check.reason} Enter the emailed code by hand.`; }
        else if (res && res.status() >= 400) { status = "failed"; detail = `The verification page returned HTTP ${res.status()}.`; }
        else if (!await codeInput.isVisible().catch(() => false)) { status = "error"; detail = `Code field ${vc.code_selector} not found. Fix register_config.verify_code.`; }
        else {
          if (vc.email_selector) {
            const e = page.locator(vc.email_selector).first();
            if (email && await e.isVisible().catch(() => false) && await e.isEditable().catch(() => false)) await e.fill(email);
          }
          await codeInput.fill(found.code);
          await page.locator(`${vc.submit_selector} >> visible=true`).first().click();
          await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
          await page.waitForTimeout(2_000);
          check = await pageChallenge(page);
          const text = (await page.innerText("body").catch(() => "")).slice(0, 5000);
          if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `After the code: ${check.reason}`; }
          else if ((vc.failure_selector && await page.locator(vc.failure_selector).first().isVisible().catch(() => false))
            || /(invalid|incorrect|wrong|expired|mismatch)[^.]{0,40}code|code[^.]{0,40}(invalid|incorrect|expired|mismatch)/i.test(text)) {
            status = "failed"; detail = "The site did not accept the emailed code (invalid or expired). Request a new code by hand.";
          }
          else if ((vc.success_selector && await page.locator(vc.success_selector).first().isVisible().catch(() => false))
            || (vc.success_url_pattern && new RegExp(vc.success_url_pattern, "i").test(page.url()))
            || !await codeInput.isVisible().catch(() => false)) { status = "verified"; detail = "Emailed code entered and accepted."; }
          else { status = "unclear"; detail = "Emailed code entered; the page did not confirm it. Trying to sign in."; }
        }
      } else if (found.code) {
        status = "error"; detail = "A verification code arrived, but the site has no register_config.verify_code page to enter it.";
      } else {
        const res = await page.goto(found.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
        const check = await pageChallenge(page);
        const body = await page.content().catch(() => "");
        if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `${check.reason} Open the verification email by hand.`; }
        else if (res && res.status() >= 400) { status = "failed"; detail = `The verification page returned HTTP ${res.status()}.`; }
        else if (/expired|invalid (link|token)|no longer valid/i.test(body)) { status = "failed"; detail = "The site says the verification link is invalid or expired. Request a new one by hand."; }
        else { status = "verified"; detail = "Verification link opened."; }
      }
      screenshot = await shot(page, siteId, `email-verify-${status}`);
      await context.close();
    } catch (e) {
      detail = (e as Error).message.split("\n")[0];
    } finally {
      await browser.close().catch(() => undefined);
    }
    await record(siteId, status, `${detail} (${summary.link})`, null, Date.now() - started, challenge, "email_verify");
    if (status === "verified") await execute("UPDATE backlink_sites SET account_status = 'registered', last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [siteId]);
    await logActivity("backlink_site", siteId, "EMAIL_VERIFICATION", actor, { status, link: summary.link });

    let login = null;
    // An entered code the page did not confirm is settled by one login (a members page must open).
    if ((status === "verified" || status === "unclear") && (site.login_url || site.login_config_json)) login = await BacklinkBrowser.testLogin(siteId, actor);
    return { site_id: siteId, status: login?.outcome === "success" ? "signed_in" : status, detail, email: summary, screenshot, login: login && { outcome: login.outcome, detail: login.detail } };
  }

  /**
   * Sign in with an emailed one-time link (sites without passwords): request the link on the site's
   * own page with the account email, read it from the connected Gmail (only a link on the site's own
   * domain, received after the request), open it and keep the session. A site that never had an account
   * creates one on first sign-in, so that needs the same admin terms confirmation as registration.
   * Security checks stop for a person.
   */
  static async magicLinkSignIn(siteId: number, actor = "SYSTEM") {
    const site = await BacklinkRegistry.get(siteId);
    const login: LoginConfig & { magic_link?: { url: string; email_selector: string; submit_selector: string; open_steps?: Array<{ action: "click" | "wait"; selector: string }> } } =
      site.login_config_json ? JSON.parse(site.login_config_json) : {};
    const ml = login.magic_link;
    if (!ml?.url || !ml.email_selector || !ml.submit_selector) throw new BacklinkError("Set login_config.magic_link (url, email_selector, submit_selector) first.");
    if (site.account_status === "none" && !site.auto_register_confirmed_by) throw new BacklinkError("Signing in here creates the account: enable automatic registration (admin confirms the terms) first.", 409);
    if (!await this.forSite(siteId)) throw new BacklinkError("No connected Gmail mailbox matches this site's account email.", 409);
    const secret = await BacklinkCredentials.resolve(siteId);
    const email = (secret?.extra as any)?.email || (secret?.username?.includes("@") ? secret.username : "");
    if (!email) throw new BacklinkError("The site's credential has no email address.");
    if (isTestMode()) return { site_id: siteId, status: "dry_run", detail: "Test mode: the sign-in link was not requested." };

    const started = Date.now();
    const requestedAt = new Date(Date.now() - 60_000);
    let status = "error"; let detail = ""; let challenge = "none"; let screenshot: string | null = null;
    const browser = await launchBrowser(true);
    try {
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      await page.goto(ml.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      let check = await pageChallenge(page);
      if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = check.reason; }
      else {
        for (const step of ml.open_steps || []) {
          const el = page.locator(`${step.selector} >> visible=true`).first();
          if (step.action === "click") await el.click({ timeout: 10_000 }); else await el.waitFor({ state: "visible", timeout: 10_000 });
          await page.waitForTimeout(500);
        }
        const field = page.locator(`${ml.email_selector} >> visible=true`).first();
        await field.waitFor({ state: "visible", timeout: 10_000 }).catch(() => undefined);
        if (!await field.isVisible().catch(() => false)) { status = "error"; detail = `Email field ${ml.email_selector} not found. Fix login_config.magic_link.`; }
        else {
          await field.fill(email);
          await page.locator(`${ml.submit_selector} >> visible=true`).first().click({ timeout: 10_000 });
          await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
          check = await pageChallenge(page);
          if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `After requesting the link: ${check.reason}`; }
          else {
            // Read the link from Gmail (up to ~2 minutes).
            let found: Awaited<ReturnType<typeof BacklinkMailbox.findVerification>> | null = null;
            for (let i = 0; i < 8 && !(found && found.found && found.url); i++) {
              await page.waitForTimeout(15_000);
              found = await this.findVerification(siteId, requestedAt, true);
            }
            if (!found || !found.found || !found.url) { status = "waiting"; detail = "The sign-in link has not arrived yet. Run Auto sign-in again later."; }
            else {
              await page.goto(found.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
              await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
              check = await pageChallenge(page);
              if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `On the sign-in link: ${check.reason}`; }
              else {
                // Signed in only when a members-only page opens without asking for the email again.
                const target = login.check_url || ml.url;
                await page.goto(target, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
                await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
                const askedAgain = new URL(page.url()).pathname === new URL(ml.url).pathname
                  || await page.locator(`${ml.email_selector} >> visible=true`).first().isVisible().catch(() => false)
                  || (!!login.failure_selector && await page.locator(login.failure_selector).first().isVisible().catch(() => false))
                  || (!!login.success_selector && !await page.locator(login.success_selector).first().isVisible().catch(() => false));
                if (askedAgain) { status = "failed"; detail = `The sign-in link was opened (${maskLink(found.url)}), but ${target} still asks to sign in.`; }
                else { status = "success"; detail = `Signed in with the emailed link (${maskLink(found.url)}).`; await storeState(siteId, context, "automation"); }
              }
            }
          }
        }
      }
      screenshot = await shot(page, siteId, `magic-login-${status}`);
      await context.close();
    } catch (e) {
      detail = (e as Error).message.split("\n")[0];
    } finally {
      await browser.close().catch(() => undefined);
    }
    await record(siteId, status, detail, null, Date.now() - started, challenge, "login");
    const loginStatus = status === "success" ? "success" : status === "needs_human" ? "needs_human" : status === "waiting" ? null : "failed";
    await execute(
      `UPDATE backlink_sites SET login_status = COALESCE(?, login_status), account_email = COALESCE(account_email, ?),
         account_status = CASE WHEN ? = 'success' THEN 'active' WHEN account_status = 'none' THEN 'registration_unclear' ELSE account_status END,
         challenge_status = CASE WHEN ? != 'none' THEN ? ELSE challenge_status END,
         last_verified_at = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [loginStatus, email, status, challenge, challenge, sqlNow(), status === "success" ? null : detail, siteId]);
    await logActivity("backlink_site", siteId, "MAGIC_LINK_SIGN_IN", actor, { status, challenge, duration_ms: Date.now() - started });
    return { site_id: siteId, status, detail, challenge, screenshot };
  }

}
