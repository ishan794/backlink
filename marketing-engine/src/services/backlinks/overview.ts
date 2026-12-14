import { queryAll, queryOne } from "../../db/database.js";
import { BacklinkSchedule, colombo } from "./schedule.js";
import { PosterLibrary } from "./posters.js";
import { ACTIVE_LISTING, SiteLocks } from "./locks.js";
import { isPaidOnly } from "./common.js";

/**
 * Where every website stands, for the admin overview. One state per site:
 *   excluded        taken out for good (paid-only or by staff); history kept
 *   live            a verified live link or a published listing
 *   pending         submitted or queued, waiting for the website (or for approval)
 *   failed          last live attempt failed and nothing is pending
 *   manual_action   needs a person to post: sign-in, CAPTCHA/Cloudflare or terms against bots
 *   needs_review    the automatic check could not clear it (no form found, account, badge, payment unclear)
 *   awaiting_staff  checked clean ("ready to map"), waiting for staff to map and enable it
 *   available       eligible for the next daily poster
 *   not_automated   recorded but not cleared for automation
 *   disabled        switched off
 */
export type SiteState = "excluded" | "live" | "pending" | "failed" | "manual_action" | "needs_review" | "awaiting_staff" | "available" | "not_automated" | "disabled";

const PENDING = ["QUEUED", "RETRY", "PUBLISHING", "SUBMITTED_PENDING_REVIEW", "NEEDS_REVIEW", "AWAITING_MANUAL"];

/** State of one website from its facts. Pure. */
export function siteState(x: {
  excluded: boolean; paidOnly?: boolean; enabled: boolean; liveLink: boolean; published: boolean; pending: boolean; waitingApproval: boolean;
  failed: boolean; needsHuman: boolean; verdict: string | null; automated: boolean; eligible: boolean;
}): SiteState {
  if (x.excluded || x.paidOnly) return "excluded";
  if (x.liveLink || x.published) return "live";
  if (x.pending || x.waitingApproval) return "pending";
  if (!x.enabled) return "disabled";
  if (x.needsHuman) return "manual_action";
  if (x.failed) return "failed";
  if (x.eligible) return "available";
  if (!x.automated && x.verdict === "ready_to_map") return "awaiting_staff";
  if (!x.automated && x.verdict === "blocked") return "manual_action";
  if (!x.automated && x.verdict === "needs_review") return "needs_review";
  return "not_automated";
}

export async function backlinkOverview() {
  const today = colombo(new Date()).dayKey;
  const settings = await BacklinkSchedule.settings();
  const eligible = new Set((await BacklinkSchedule.eligible(today, settings)).map((s: any) => s.id));
  const sites = await queryAll<any>(`SELECT s.id, s.name, s.domain, s.enabled, s.excluded_at, s.excluded_reason, s.automation_policy, s.login_status, s.human_step, s.cost,
      c.verdict, c.verdict_reason,
      EXISTS(SELECT 1 FROM backlink_links l WHERE l.site_id = s.id AND l.status = 'LIVE') AS live_link,
      EXISTS(SELECT 1 FROM backlink_publications p WHERE p.site_id = s.id AND p.mode = 'live' AND p.status = 'PUBLISHED') AS published,
      EXISTS(SELECT 1 FROM backlink_publications p WHERE p.site_id = s.id AND p.mode = 'live' AND p.status IN (${PENDING.map(() => "?").join(",")})) AS pending,
      EXISTS(SELECT 1 FROM backlink_publications p WHERE p.site_id = s.id AND p.mode = 'live' AND p.status = 'NEEDS_HUMAN') AS pub_needs_human,
      EXISTS(SELECT 1 FROM backlink_schedule_runs r WHERE r.site_id = s.id AND r.status = 'pending_approval') AS waiting_approval,
      (SELECT p.status FROM backlink_publications p WHERE p.site_id = s.id AND p.mode = 'live' ORDER BY p.id DESC LIMIT 1) AS last_status
    FROM backlink_sites s LEFT JOIN backlink_discovery_candidates c ON c.site_id = s.id`, PENDING);
  const rows = sites.map((s) => {
    const state = siteState({
      excluded: !!s.excluded_at, paidOnly: isPaidOnly(s.cost), enabled: !!s.enabled, liveLink: !!s.live_link, published: !!s.published, pending: !!s.pending,
      waitingApproval: !!s.waiting_approval, failed: ["FAILED", "FAILED_VERIFICATION"].includes(s.last_status),
      needsHuman: !!s.pub_needs_human || ["needs_human", "blocked"].includes(s.login_status) || !!s.human_step,
      verdict: s.verdict, automated: ["browser_permitted", "api"].includes(s.automation_policy), eligible: eligible.has(s.id),
    });
    return { id: s.id, name: s.name, domain: s.domain, state, verdict: s.verdict, reason: s.excluded_reason || (state === "excluded" && isPaidOnly(s.cost) ? "paid listing (free plans only)" : null) || s.verdict_reason || null, last_status: s.last_status };
  });
  const count = (st: SiteState) => rows.filter((r) => r.state === st).length;

  const links = await queryOne<any>(`SELECT SUM(status = 'LIVE') AS live, SUM(status = 'LIVE' AND rel LIKE '%nofollow%') AS nofollow,
      SUM(status = 'UNVERIFIABLE') AS unverifiable, SUM(status = 'LOST') AS lost, SUM(status = 'MENTION') AS mention, SUM(status = 'EXPIRED') AS expired,
      SUM(status = 'NOT_FOUND') AS no_link FROM backlink_links`);
  const pubs = await queryOne<any>(`SELECT SUM(status IN ('FAILED','FAILED_VERIFICATION')) AS failed, SUM(status IN (${PENDING.map(() => "?").join(",")})) AS pending
    FROM backlink_publications WHERE mode = 'live'`, PENDING);
  const refused = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_schedule_runs WHERE detail LIKE 'Not submitted:%'"))?.n || 0;
  const blockedQueue = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_publications WHERE status = 'CANCELLED' AND last_error LIKE '%accepts one listing%'"))?.n || 0;
  const verificationQueue = await queryAll<any>(`SELECT l.id, l.page_url, l.status, l.last_error, l.last_checked_at, s.domain FROM backlink_links l
    JOIN backlink_sites s ON s.id = l.site_id WHERE l.status = 'UNVERIFIABLE' ORDER BY l.last_checked_at DESC LIMIT 50`);
  const discoveryRuns = await queryAll<any>("SELECT id, actor, status, scanned, matched, already_known, added, error, started_at, finished_at FROM backlink_discovery_runs ORDER BY id DESC LIMIT 14");
  const sources = await queryOne<any>(`SELECT COUNT(*) AS total, SUM(status = 'new') AS waiting, SUM(status = 'added') AS added, SUM(status = 'known') AS known,
    SUM(status = 'inactive') AS inactive, SUM(status = 'excluded') AS excluded FROM backlink_discovery_sources WHERE kind = 'site'`);
  const status = await BacklinkSchedule.status();

  return {
    today, mode: status.mode, auto_approve: settings.auto_approve,
    totals: {
      discovered_websites: rows.length, available: count("available"), used: count("live") + count("pending"),
      pending_submissions: pubs?.pending || 0,
      waiting_approval: (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_schedule_runs WHERE status = 'pending_approval'"))?.n || 0,
      live_backlinks: links?.live || 0, live_nofollow: links?.nofollow || 0, failed_submissions: pubs?.failed || 0,
      manual_attention: count("manual_action"), needs_review: count("needs_review"), awaiting_staff: count("awaiting_staff"), excluded: count("excluded"),
      unverifiable_links: links?.unverifiable || 0, lost_links: links?.lost || 0, text_mentions: links?.mention || 0, expired_listings: links?.expired || 0, pages_without_link: links?.no_link || 0,
    },
    states: Object.fromEntries(["available", "awaiting_staff", "pending", "live", "failed", "manual_action", "needs_review", "not_automated", "disabled", "excluded"].map((st) => [st, count(st as SiteState)])),
    duplicate_prevention: {
      one_listing_locks: await SiteLocks.count(), duplicates_refused: refused + blockedQueue,
      unique_posters: (await PosterLibrary.stats()).total, active_listing_states: ACTIVE_LISTING,
    },
    posters: await PosterLibrary.stats(),
    daily_history: status.history,
    queues: {
      staff_review: rows.filter((r) => r.state === "awaiting_staff"),
      manual_action: rows.filter((r) => r.state === "manual_action").slice(0, 100),
      needs_review: rows.filter((r) => r.state === "needs_review").slice(0, 100),
      failed: rows.filter((r) => r.state === "failed"),
      verification_review: verificationQueue,
    },
    discovery: { runs: discoveryRuns, staff_sources: sources },
    reports: await BacklinkSchedule.reports(7),
  };
}
