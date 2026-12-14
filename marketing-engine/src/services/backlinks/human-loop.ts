import { execute, queryAll, queryOne } from "../../db/database.js";
import { BacklinkError, logActivity, sqlNow } from "./common.js";
import { BacklinkBrowser } from "./browser.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkWorker } from "./worker.js";
import { ChromiumVerification } from "./chromium-verification.js";
import { listWorkflows } from "./workflow-learning.js";
import { FIRST_LIVE_CHECK, needsFirstLiveApproval } from "./first-approval.js";

/** The person step a website needs. Staff can set it explicitly (human_step); otherwise it is read from the site's records. */
export const HUMAN_STEPS: Record<string, string> = {
  google_sign_in: "Sign in with Google",
  captcha_signup: "Register / sign in past a CAPTCHA",
  security_check: "Pass a security check (Cloudflare / CAPTCHA)",
  email_password_link: "Set the password from the site's email link",
  email_code: "Enter the code the site emails",
  sms_code: "Enter the SMS code sent to a phone",
  domain_verification: "Prove ownership of tenderhub.lk",
  session_expired: "Sign in again (saved session expired)",
  sign_in: "Sign in once",
};
const SECURITY = ["cloudflare_challenge", "cloudflare_block", "recaptcha", "hcaptcha", "turnstile", "captcha_other", "human_pending"];

export function classifyHumanStep(site: any, session?: { status: string } | null): { kind: string; why: string; posting_may_still_block: boolean } | null {
  const notes = String(site.notes || "");
  const head = notes.split("\n")[0] || "";
  if (site.human_step && HUMAN_STEPS[site.human_step]) return { kind: site.human_step, why: site.human_step_note || head.slice(0, 220), posting_may_still_block: false };
  if (session?.status === "expired" || site.login_status === "reauth_required") return { kind: "session_expired", why: "The saved sign-in no longer works.", posting_may_still_block: false };
  if (/google sign-in only|google-only|google sign-?in|continue with google/i.test(head) && site.login_status !== "success") return { kind: "google_sign_in", why: head.slice(0, 220), posting_may_still_block: false };
  if (/password-setup link|password from the email|set the shared password from the email/i.test(notes)) return { kind: "email_password_link", why: head.slice(0, 220), posting_may_still_block: false };
  if (/domain verification|dns txt|meta tag/i.test(head)) return { kind: "domain_verification", why: head.slice(0, 220), posting_may_still_block: false };
  if (/\bsms\b|mobile number verified|sms pin/i.test(head)) return { kind: "sms_code", why: head.slice(0, 220), posting_may_still_block: false };
  if (/6-digit|email-code|email code check/i.test(head)) return { kind: "email_code", why: head.slice(0, 220), posting_may_still_block: false };
  if (/(sign-?in|sign-?up|account) page.*(recaptcha|turnstile|captcha)|(recaptcha|turnstile).*(sign-?in|sign-?up|account page)/i.test(head)) return { kind: "captcha_signup", why: head.slice(0, 220), posting_may_still_block: false };
  if (SECURITY.includes(site.challenge_status)) return { kind: "security_check", why: head.slice(0, 220) || `Security check: ${site.challenge_status}`, posting_may_still_block: true };
  if (site.login_status === "needs_human") return { kind: "sign_in", why: site.last_error || head.slice(0, 220), posting_may_still_block: false };
  return null;
}

export async function setHumanStep(siteId: number, kind: string | null, note: string, actor: string) {
  if (kind && !HUMAN_STEPS[kind]) throw new BacklinkError(`Unknown step. Use one of: ${Object.keys(HUMAN_STEPS).join(", ")}.`);
  await BacklinkRegistry.get(siteId);
  await execute("UPDATE backlink_sites SET human_step = ?, human_step_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [kind, kind ? String(note || "").slice(0, 300) : null, siteId]);
  await logActivity("backlink_site", siteId, "HUMAN_STEP_SET", actor, { kind });
  return { site_id: siteId, human_step: kind };
}

/** Per-site human-workflow status, in order of progress. */
export const HUMAN_STATUSES = ["NEEDS_HUMAN", "BROWSER_OPEN", "HUMAN_VERIFIED", "SESSION_SAVED", "TEST_FILLED", "AWAITING_APPROVAL", "PUBLISHED", "BLOCKED", "FAILED"] as const;
export type HumanStatus = typeof HUMAN_STATUSES[number];

/**
 * Work out each site's status from facts the engine has checked itself:
 * an open browser is only BROWSER_OPEN; HUMAN_VERIFIED needs cookies saved by
 * "Check & save session"; SESSION_SAVED also needs a confirmed sign-in;
 * PUBLISHED needs a live publication the engine marked PUBLISHED. BLOCKED is
 * the only status staff set by hand.
 */
export function deriveHumanStatus(f: {
  blocked: string | null; published: boolean; browserOpen: boolean; liveStatus: string | null; liveError: string | null; liveId: number;
  testId: number; firstLiveApproved: boolean; session: string | null; signedIn: boolean; needsHuman: boolean; noLogin: boolean;
}): { status: HumanStatus; note: string } | null {
  if (f.blocked) return { status: "BLOCKED", note: f.blocked };
  if (f.published) return { status: "PUBLISHED", note: "A live post was published and verified by the engine." };
  if (f.browserOpen) return { status: "BROWSER_OPEN", note: "VPS browser open for a person. Not verified until the session is checked and saved." };
  if (f.liveStatus && ["SUBMITTED_PENDING_REVIEW", "PUBLISHING", "QUEUED", "NEEDS_REVIEW"].includes(f.liveStatus) && f.liveId > f.testId) {
    return { status: "AWAITING_APPROVAL", note: f.liveStatus === "SUBMITTED_PENDING_REVIEW" ? "Submitted; waiting for the website's own review." : `Live post ${f.liveStatus.toLowerCase().replace(/_/g, " ")}.` };
  }
  if (f.liveStatus && ["FAILED", "REJECTED", "NOT_FOUND", "LOST"].includes(f.liveStatus) && f.liveId > f.testId) {
    return { status: "FAILED", note: String(f.liveError || `Live post ${f.liveStatus}.`).slice(0, 300) };
  }
  if (f.testId) {
    return f.firstLiveApproved ? { status: "TEST_FILLED", note: "Form test-filled (not submitted); first post already approved." }
      : { status: "AWAITING_APPROVAL", note: "Form test-filled (not submitted). Check the screenshot and approve the first post." };
  }
  if (f.session === "active" && (f.signedIn || f.noLogin)) return { status: "SESSION_SAVED", note: "Session saved and sign-in confirmed by the engine." };
  if (f.session === "active") return { status: "HUMAN_VERIFIED", note: "Verification passed and cookies saved; sign-in not confirmed yet." };
  if (f.needsHuman) return { status: "NEEDS_HUMAN", note: f.session === "expired" ? "Saved session expired; sign in again." : "Needs a person step." };
  return null;
}

/** Recompute and persist every enabled site's status; status changes are logged. */
export async function refreshHumanStatuses() {
  const sites = await queryAll<any>(`SELECT id, name, domain, notes, challenge_status, login_status, account_status, human_step, human_step_note, last_error, first_live_approved_at,
    publish_config_json, human_status, human_status_note, human_status_at, human_status_blocked FROM backlink_sites WHERE enabled = 1`);
  const sessions = new Map((await queryAll<any>("SELECT site_id, status FROM backlink_sessions")).map(r => [r.site_id, r.status]));
  const open = new Set(ChromiumVerification.list().open.map(o => o.site_id));
  const published = new Set((await queryAll<any>("SELECT DISTINCT site_id FROM backlink_publications WHERE mode = 'live' AND status = 'PUBLISHED'")).map(r => r.site_id));
  const live = new Map((await queryAll<any>(`SELECT id, site_id, status, last_error FROM backlink_publications WHERE id IN (SELECT MAX(id) FROM backlink_publications WHERE mode = 'live'
    AND NOT (status = 'FAILED_VERIFICATION' AND last_error LIKE ?) GROUP BY site_id)`, [`%${FIRST_LIVE_CHECK}%`])).map(r => [r.site_id, r]));
  const tests = new Map((await queryAll<any>("SELECT site_id, MAX(id) AS id FROM backlink_publications WHERE mode = 'test' AND status = 'DRY_RUN' AND artifact_path IS NOT NULL GROUP BY site_id")).map(r => [r.site_id, Number(r.id)]));
  const out: Array<{ site_id: number; name: string; domain: string; status: HumanStatus; note: string; since: string | null }> = [];
  for (const s of sites) {
    const l = live.get(s.id);
    let noLogin = false; try { noLogin = !!JSON.parse(s.publish_config_json || "null")?.no_login; } catch { /* unparsable config */ }
    const d = deriveHumanStatus({
      blocked: s.human_status_blocked || null, published: published.has(s.id), browserOpen: open.has(s.id),
      liveStatus: l?.status || null, liveError: l?.last_error || null, liveId: Number(l?.id || 0), testId: tests.get(s.id) || 0,
      firstLiveApproved: !!s.first_live_approved_at, session: sessions.get(s.id) || null, signedIn: s.login_status === "success", noLogin,
      needsHuman: !!classifyHumanStep(s, sessions.has(s.id) ? { status: sessions.get(s.id) } : null),
    });
    let since = s.human_status_at || null;
    if ((d?.status || null) !== (s.human_status || null) || (d?.note || null) !== (s.human_status_note || null)) {
      since = d?.status !== s.human_status ? sqlNow() : since;
      await execute("UPDATE backlink_sites SET human_status = ?, human_status_note = ?, human_status_at = ? WHERE id = ?", [d?.status || null, d?.note || null, d ? since : null, s.id]);
      if (d?.status !== s.human_status) await logActivity("backlink_site", s.id, "HUMAN_STATUS", "engine", { from: s.human_status || null, to: d?.status || null });
    }
    if (d) out.push({ site_id: s.id, name: s.name, domain: s.domain, status: d.status, note: d.note, since });
  }
  return { statuses: HUMAN_STATUSES, sites: out.sort((a, b) => HUMAN_STATUSES.indexOf(a.status) - HUMAN_STATUSES.indexOf(b.status) || a.name.localeCompare(b.name)) };
}

/** Staff mark a site BLOCKED (with the reason) or clear it; every other status comes from checked facts. */
export async function setBlocked(siteId: number, blocked: boolean, note: string, actor: string) {
  await BacklinkRegistry.get(siteId);
  if (blocked && !note.trim()) throw new BacklinkError("Give the reason the website is blocked.");
  await execute("UPDATE backlink_sites SET human_status_blocked = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [blocked ? note.trim().slice(0, 300) : null, siteId]);
  await logActivity("backlink_site", siteId, blocked ? "HUMAN_STATUS_BLOCKED" : "HUMAN_STATUS_UNBLOCKED", actor, blocked ? { note: note.trim().slice(0, 300) } : {});
  const all = await refreshHumanStatuses();
  return all.sites.find(x => x.site_id === siteId) || { site_id: siteId, status: null };
}

// Keep the persisted statuses current even when nobody has the Human page open.
setInterval(() => { void refreshHumanStatuses().catch(() => undefined); }, 60_000).unref();

/** Everything the Human steps page shows, in one read. Never includes session cookies or credentials. */
export async function humanOverview() {
  const statusRows = await refreshHumanStatuses().catch(() => ({ statuses: HUMAN_STATUSES, sites: [] as any[] }));
  const statusBy = new Map(statusRows.sites.map(x => [x.site_id, x]));
  const sites = await queryAll<any>(`SELECT id, name, domain, notes, challenge_status, login_status, account_status, automation_policy, enabled, human_step, human_step_note, last_error, first_live_approved_by, first_live_approved_at FROM backlink_sites WHERE enabled = 1`);
  const sessionRows = await queryAll<any>("SELECT site_id, status, established_by, established_at, last_checked_at, expires_at FROM backlink_sessions");
  const sessionBy = new Map(sessionRows.map(r => [r.site_id, r]));
  const workflows = await listWorkflows();
  const workflowBy = new Map(workflows.map(w => [w.site_id, w]));
  const browser = ChromiumVerification.list();
  const openBy = new Map(browser.open.map(o => [o.site_id, o.session_id]));
  const name = new Map(sites.map(s => [s.id, s]));

  const needs = sites.map(s => {
    const session = sessionBy.get(s.id) || null;
    const step = classifyHumanStep(s, session);
    if (!step) return null;
    const w = workflowBy.get(s.id);
    return { site_id: s.id, name: s.name, domain: s.domain, kind: step.kind, label: HUMAN_STEPS[step.kind], why: step.why, posting_may_still_block: step.posting_may_still_block,
      explicit: !!s.human_step, session: session ? { status: session.status, expires_at: session.expires_at } : null,
      workflow: w ? { status: w.status, step_count: w.step_count } : null, open_session_id: openBy.get(s.id) || null,
      status: statusBy.get(s.id)?.status || "NEEDS_HUMAN", status_note: statusBy.get(s.id)?.note || "" };
  }).filter(Boolean).sort((a: any, b: any) => Number(a.posting_may_still_block) - Number(b.posting_may_still_block) || Number(b.explicit) - Number(a.explicit) || a.name.localeCompare(b.name));

  const sessions = sessionRows.map(r => ({ ...r, name: name.get(r.site_id)?.name || `#${r.site_id}`, domain: name.get(r.site_id)?.domain || "" }))
    .sort((a, b) => String(b.established_at).localeCompare(String(a.established_at)));

  const tests = await queryAll<any>(`SELECT p.id, p.site_id, p.status, p.last_error, p.created_at, p.updated_at, (p.artifact_path IS NOT NULL) AS has_screenshot, s.name, s.domain
    FROM backlink_publications p JOIN backlink_sites s ON s.id = p.site_id
    WHERE p.mode = 'test' AND p.id IN (SELECT MAX(id) FROM backlink_publications WHERE mode = 'test' GROUP BY site_id) ORDER BY p.id DESC LIMIT 60`);
  const testBy = new Map(tests.map(t => [t.site_id, t]));

  const approvals = [];
  for (const s of sites.filter(x => ["browser_permitted", "api"].includes(x.automation_policy))) {
    if (!await needsFirstLiveApproval(s)) continue;
    const held = await queryOne<any>(`SELECT id FROM backlink_publications WHERE site_id = ? AND mode = 'live' AND status = 'FAILED_VERIFICATION' AND last_error LIKE ? ORDER BY id DESC LIMIT 1`, [s.id, `%${FIRST_LIVE_CHECK}%`]);
    const t = testBy.get(s.id);
    approvals.push({ site_id: s.id, name: s.name, domain: s.domain, test: t ? { id: t.id, status: t.status, has_screenshot: !!t.has_screenshot, at: t.updated_at } : null, held_publication_id: held?.id || null });
  }

  const failedPubs = await queryAll<any>(`SELECT p.id, p.site_id, p.mode, p.status, p.last_error, p.updated_at, s.name, s.domain FROM backlink_publications p JOIN backlink_sites s ON s.id = p.site_id
    WHERE p.status IN ('NEEDS_HUMAN','FAILED','FAILED_VERIFICATION') AND p.updated_at > datetime('now','-14 days') ORDER BY p.id DESC LIMIT 40`);
  return {
    steps: HUMAN_STEPS, statuses: statusRows, needs_person: needs, browser: { ...browser, queue: browser.queue.map(id => ({ site_id: id, name: name.get(id)?.name || `#${id}` })) },
    sessions, workflows: workflows.map(({ steps, ...w }) => ({ ...w, roles: steps.map((x: any) => x.role), steps })),
    tests, approvals,
    failed: { sessions: sessions.filter(s => s.status !== "active"), publications: failedPubs.map(p => ({ ...p, last_error: String(p.last_error || "").slice(0, 300) })) },
  };
}

/** Check a saved session now (opens the site with it, never publishes). */
export async function checkSavedSession(siteId: number) { return BacklinkBrowser.checkSession(siteId); }

/** Forget a site's saved sign-in (cookies only; the account on the site is unchanged). */
export async function forgetSession(siteId: number, actor: string) {
  await BacklinkRegistry.get(siteId);
  const res = await execute("DELETE FROM backlink_sessions WHERE site_id = ?", [siteId]);
  await execute("UPDATE backlink_sites SET login_status = CASE WHEN login_status = 'success' THEN 'untested' ELSE login_status END, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [siteId]);
  await logActivity("backlink_site", siteId, "SESSION_FORGOTTEN", actor);
  return { site_id: siteId, removed: res.changes > 0 };
}

/**
 * Staff approve the first live post on a website after seeing its test-fill
 * screenshot. Live posts held only by this check are queued again.
 */
export async function approveFirstLive(siteId: number, actor: string) {
  const site = await BacklinkRegistry.get(siteId);
  if (!["browser_permitted", "api"].includes(site.automation_policy)) throw new BacklinkError("Automation is not allowed on this website, so nothing would be published.", 409);
  const test = await queryOne<any>("SELECT id FROM backlink_publications WHERE site_id = ? AND mode = 'test' AND status = 'DRY_RUN' AND artifact_path IS NOT NULL ORDER BY id DESC LIMIT 1", [siteId]);
  if (!test) throw new BacklinkError("Run a test fill first and check its screenshot before approving the first live post.", 409);
  await execute("UPDATE backlink_sites SET first_live_approved_by = ?, first_live_approved_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [actor, sqlNow(), siteId]);
  const held = await execute(`UPDATE backlink_publications SET status = 'QUEUED', attempt_count = 0, next_attempt_at = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE site_id = ? AND mode = 'live' AND status = 'FAILED_VERIFICATION' AND last_error LIKE ?`, [sqlNow(), siteId, `%${FIRST_LIVE_CHECK}%`]);
  await logActivity("backlink_site", siteId, "FIRST_LIVE_APPROVED", actor, { test_publication: test.id, requeued: held.changes });
  return { site_id: siteId, approved: true, based_on_test: test.id, requeued: held.changes };
}

/**
 * Test fill with the saved session: uses an approved post for this site that
 * has not been test-filled yet, fills the form and takes a screenshot. Never
 * submits. Content is never approved here.
 */
export async function testFill(siteId: number, actor: string) {
  await BacklinkRegistry.get(siteId);
  const content = await queryOne<any>(`SELECT c.id FROM backlink_content c WHERE c.site_id = ? AND c.status = 'APPROVED'
    AND NOT EXISTS (SELECT 1 FROM backlink_publications p WHERE p.content_id = c.id AND p.mode = 'test') ORDER BY c.id DESC LIMIT 1`, [siteId]);
  if (!content) throw new BacklinkError("No approved post is waiting for a test on this website. Generate a post for it and approve it in Posts, then run the test fill.", 409);
  const pub: any = await BacklinkWorker.queue(content.id, "test", actor);
  const run = await BacklinkWorker.runDue(1, actor, { publicationIds: [pub.id] });
  const after = await queryOne<any>("SELECT id, status, last_error, (artifact_path IS NOT NULL) AS has_screenshot FROM backlink_publications WHERE id = ?", [pub.id]);
  return { publication: after, run };
}
