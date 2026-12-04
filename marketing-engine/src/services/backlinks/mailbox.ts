import { ImapFlow, type MessageStructureObject } from "imapflow";
import { CONFIG } from "../../config/env.js";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkCredentials } from "./credentials.js";
import { egressProxy } from "./network.js";
import { BacklinkBrowser, NAV_TIMEOUT, launchBrowser, newSiteContext, pageChallenge, record, shot } from "./browser.js";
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
const VERIFY_WORDS = /verif|confirm|activat|validat|complete.{0,20}(registration|sign.?up)|registration/i;
const AVOID_WORDS = /unsubscribe|opt.?out|preferences|privacy|terms|logout|sign.?out|reset.{0,10}password|forgot|report|abuse|help|support|contact/i;

export interface MailboxRow { id: number; email: string; host: string; port: number; secret_cipher: string; status: string; last_checked_at: string | null; last_error: string | null }

export interface VerificationLink { url: string; score: number; text: string }

/** Links in a message that point at the site's own domain and look like a verification link. */
export function extractVerificationLinks(body: string, siteDomains: string[]): VerificationLink[] {
  const domains = siteDomains.filter(Boolean).map((d) => d.toLowerCase().replace(/^www\./, ""));
  const found = new Map<string, VerificationLink>();
  const consider = (raw: string, text: string) => {
    const href = raw.replace(/&amp;/g, "&").trim();
    let u: URL;
    try { u = new URL(href); } catch { return; }
    if (u.protocol !== "https:" && u.protocol !== "http:") return;
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (!domains.some((d) => host === d || host.endsWith(`.${d}`))) return;
    const hay = `${u.pathname} ${u.search} ${text}`;
    if (AVOID_WORDS.test(hay) && !VERIFY_WORDS.test(u.pathname + u.search)) return;
    const score = (VERIFY_WORDS.test(u.pathname + u.search) ? 2 : 0) + (VERIFY_WORDS.test(text) ? 1 : 0) + (u.search.length > 20 ? 1 : 0);
    if (score === 0) return;
    const prev = found.get(u.href);
    if (!prev || prev.score < score) found.set(u.href, { url: u.href, score, text: text.replace(/\s+/g, " ").trim().slice(0, 80) });
  };
  for (const m of body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) consider(m[1], m[2].replace(/<[^>]+>/g, " "));
  for (const m of body.replace(/<[^>]+>/g, " ").matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) consider(m[0], "");
  return [...found.values()].sort((a, b) => b.score - a.score);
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
  static async findVerification(siteId: number, since: Date) {
    const site = await BacklinkRegistry.get(siteId);
    const box = await this.forSite(siteId);
    if (!box) return { found: false as const, reason: "No connected Gmail mailbox matches this site's account email." };
    const domains = [site.domain, ...[site.registration_url, site.login_url, site.url].map((u: string | null) => { try { return u ? new URL(u).hostname : ""; } catch { return ""; } })];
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
            for (const p of textParts(msg.bodyStructure)) {
              const dl = await client.download(String(uid), p.part, { uid: true });
              const links = extractVerificationLinks(await streamText(dl.content), domains);
              if (links.length) {
                await this.mark(box.row, true, null);
                return {
                  found: true as const, url: links[0].url, folder,
                  subject: String(msg.envelope?.subject || "").slice(0, 140),
                  from: msg.envelope?.from?.[0]?.address || "",
                  received: msg.internalDate ? new Date(msg.internalDate).toISOString() : null,
                };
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
    const found = await this.findVerification(siteId, await this.registeredSince(siteId));
    if (!found.found) return { site_id: siteId, status: "waiting", detail: found.reason };
    const summary = { subject: found.subject, from: found.from, received: found.received, link: maskLink(found.url) };
    if (isTestMode()) {
      await logActivity("backlink_site", siteId, "VERIFICATION_EMAIL_FOUND", actor, { link: summary.link, opened: false });
      return { site_id: siteId, status: "found", detail: "Test mode: the verification link was found but not opened.", email: summary };
    }

    const started = Date.now();
    let status = "error"; let detail = ""; let challenge = "none"; let screenshot: string | null = null;
    const browser = await launchBrowser(true);
    try {
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      const res = await page.goto(found.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
      const check = await pageChallenge(page);
      const body = await page.content().catch(() => "");
      if (check.challenge !== "none") { status = "needs_human"; challenge = check.challenge; detail = `${check.reason} Open the verification email by hand.`; }
      else if (res && res.status() >= 400) { status = "failed"; detail = `The verification page returned HTTP ${res.status()}.`; }
      else if (/expired|invalid (link|token)|no longer valid/i.test(body)) { status = "failed"; detail = "The site says the verification link is invalid or expired. Request a new one by hand."; }
      else { status = "verified"; detail = "Verification link opened."; }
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
    if (status === "verified" && (site.login_url || site.login_config_json)) login = await BacklinkBrowser.testLogin(siteId, actor);
    return { site_id: siteId, status: login?.outcome === "success" ? "signed_in" : status, detail, email: summary, screenshot, login: login && { outcome: login.outcome, detail: login.detail } };
  }
}
