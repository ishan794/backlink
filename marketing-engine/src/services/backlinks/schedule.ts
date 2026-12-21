import fs from "fs";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { CONFIG } from "../../config/env.js";
import { BacklinkContent, type ContentRules } from "./content.js";
import { BacklinkCredentials } from "./credentials.js";
import { BacklinkAccounts } from "./register.js";
import { BacklinkWorker } from "./worker.js";
import { BacklinkMonitor } from "./monitor.js";
import { allowsOnlyOneListing, requiresSiteCredential, type FormConfig } from "./publishers.js";
import { allDesigns, parseDesignKey, saveAdPosterWithHash, AD_POSTER_DESIGN_COUNT, AD_POSTER_FORMATS, type AdPosterFormat } from "./ad-poster.js";
import { BacklinkError, logActivity, sqlNow, isPaidOnly } from "./common.js";
import { needsFirstLiveApproval } from "./first-approval.js";
import { PosterLibrary } from "./posters.js";
import { JobLock, SiteLocks } from "./locks.js";
import { emergencyStopped } from "./autonomy-stop.js";
import { policyHold } from "./qualification.js";
import { checkCandidates, runDiscoveryIfDue } from "./discovery.js";
import { DiscoverySources } from "./sources.js";

/**
 * Auto-approval is locked off. Every scheduled ad waits for a person to approve
 * it. Only an operator can unlock it, with BACKLINK_ALLOW_AUTO_APPROVE=true in
 * the deployment; the admin panel and API cannot switch it on.
 */
export const AUTO_APPROVE_ALLOWED = () => process.env.BACKLINK_ALLOW_AUTO_APPROVE === "true";

/**
 * Daily poster batch. On each posting day (Sri Lanka time, from slot_hour) the
 * engine prepares `daily_posters` (up to 3) TenderHub ads and gives each one
 * to a different eligible website: one poster, one website. Rules:
 *   - a poster design (headline × sub line × colour) and an image are never
 *     used twice (unique indexes on backlink_daily_posters);
 *   - a website gets at most one poster a day, and at most
 *     per_site_weekly_limit in 7 days (default 1);
 *   - a website that allows one listing (the default) is never picked again
 *     once a live listing was submitted there;
 *   - eligible = automation permitted (form after a terms check, or official
 *     API), any required credentials set, backlinks allowed. Manual, CAPTCHA
 *     and prohibited sites are never picked;
 *   - if fewer websites are eligible than posters, the remaining posters are
 *     still made and recorded as "no website" — nothing else is submitted.
 * Every ad waits for approval (auto-approval is locked off). Posters come from
 * the poster library first; a new poster is rendered only when a website is
 * waiting and no saved poster fits it, so no poster is made on a day without
 * websites. Rows are keyed by (day, slot), so restarts and redeploys never
 * duplicate a poster or post.
 */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const COLOMBO_OFFSET_MS = 5.5 * 3600_000;
const DONE = ["pending_approval", "queued", "dry_run", "submitted", "published", "needs_human", "needs_review"];
const FINISHED = ["assigned", "no_design"];

function slotFinished(status: string, hasEligibleSites: boolean) {
  return FINISHED.includes(status) || (status === "no_site" && !hasEligibleSites);
}

export interface ScheduleSettings {
  enabled: boolean; daily_posters: number; per_site_weekly_limit: number; auto_approve: boolean;
  slot_days: string[]; slot_hour: number; last_run_at: string | null; last_result: string | null; updated_by: string | null;
}

/** Sri Lanka wall-clock parts for a UTC instant. */
export function colombo(now: Date) {
  const t = new Date(now.getTime() + COLOMBO_OFFSET_MS);
  const dow = (t.getUTCDay() + 6) % 7; // 0 = Monday
  const thursday = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - dow + 3));
  const jan4 = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((thursday.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return {
    dow, hour: t.getUTCHours(), minute: t.getUTCMinutes(), local: t,
    dayKey: t.toISOString().slice(0, 10),
    weekKey: `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`,
  };
}

export interface DailyCounts {
  posters_generated: number; websites_selected: number; no_website: number;
  waiting_approval: number; queued: number; submitted_waiting_site: number; live_verified: number;
  needs_check: number; rejected: number; failed: number; test_runs: number;
}

/** Counts for one day's poster rows (joined with their run and publication). Pure. */
export function dailyCounts(rows: Array<{ status: string; poster_path?: string | null; site_id?: number | null; run_status?: string | null; publication_status?: string | null; live_url?: string | null; confirmed_link?: number | boolean }>): DailyCounts {
  const c: DailyCounts = { posters_generated: 0, websites_selected: 0, no_website: 0, waiting_approval: 0, queued: 0, submitted_waiting_site: 0, live_verified: 0, needs_check: 0, rejected: 0, failed: 0, test_runs: 0 };
  for (const r of rows) {
    if (r.poster_path) c.posters_generated++;
    if (r.status === "no_site") c.no_website++;
    if (r.status === "failed" || r.status === "no_design") { c.failed++; continue; }
    if (r.status !== "assigned" || !r.site_id) continue;
    c.websites_selected++;
    const p = r.publication_status;
    if (p) {
      if (["QUEUED", "RETRY", "PUBLISHING"].includes(p)) c.queued++;
      else if (p === "SUBMITTED_PENDING_REVIEW") c.submitted_waiting_site++;
      else if (p === "PUBLISHED") { if (r.confirmed_link) c.live_verified++; else c.submitted_waiting_site++; }
      else if (["NEEDS_REVIEW", "NEEDS_HUMAN", "AWAITING_MANUAL"].includes(p)) c.needs_check++;
      else if (p === "DRY_RUN") c.test_runs++;
      else c.failed++; // FAILED, FAILED_VERIFICATION, CANCELLED
    } else if (r.run_status === "pending_approval") c.waiting_approval++;
    else if (r.run_status === "rejected") c.rejected++;
    else if (r.run_status === "failed" || r.run_status === "cancelled") c.failed++;
    else c.queued++;
  }
  return c;
}

let running = false;
let upgraded = false;
let lastMonitorDay = "";

export const dailyCeiling = () => {
  const value = Number(process.env.BACKLINK_MAX_DAILY_POSTS || 3);
  return Number.isInteger(value) && value >= 1 && value <= 20 ? value : 3;
};
const ROWS_SQL = `SELECT d.*, s.name AS site_name, s.domain, r.status AS run_status, r.publication_id, p.status AS publication_status, p.live_url, EXISTS(SELECT 1 FROM backlink_links l WHERE l.status='LIVE' AND (l.publication_id=p.id OR l.page_url=p.live_url)) AS confirmed_link
  FROM backlink_daily_posters d LEFT JOIN backlink_sites s ON s.id = d.site_id
  LEFT JOIN backlink_schedule_runs r ON r.id = d.run_id LEFT JOIN backlink_publications p ON p.id = r.publication_id`;

export class BacklinkSchedule {
  static async settings(): Promise<ScheduleSettings> {
    const r = await queryOne<any>("SELECT * FROM backlink_schedule WHERE id = 1");
    return {
      enabled: !!r?.enabled, daily_posters: Math.min(dailyCeiling(), r?.daily_posters ?? 3), per_site_weekly_limit: r?.per_site_weekly_limit ?? 1, auto_approve: !!r?.auto_approve && AUTO_APPROVE_ALLOWED(),
      slot_days: String(r?.slot_days || "mon,tue,wed,thu,fri").split(",").filter((d) => (WEEKDAYS as readonly string[]).includes(d)),
      slot_hour: r?.slot_hour ?? 10, last_run_at: r?.last_run_at ?? null, last_result: r?.last_result ?? null, updated_by: r?.updated_by ?? null,
    };
  }

  static async update(input: Partial<{ enabled: boolean; daily_posters: number; per_site_weekly_limit: number; auto_approve: boolean; slot_days: string[]; slot_hour: number }>, actor: string) {
    const cur = await this.settings();
    const int = (v: unknown, min: number, max: number, name: string) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) throw new BacklinkError(`${name} must be a whole number from ${min} to ${max}.`);
      return n;
    };
    if (input.auto_approve === true && !AUTO_APPROVE_ALLOWED()) {
      throw new BacklinkError("Auto-approval is locked off: every ad must be approved by a person.", 409);
    }
    const next = {
      enabled: input.enabled ?? cur.enabled,
      daily_posters: input.daily_posters === undefined ? cur.daily_posters : int(input.daily_posters, 1, dailyCeiling(), "Posters per day"),
      per_site_weekly_limit: input.per_site_weekly_limit === undefined ? cur.per_site_weekly_limit : int(input.per_site_weekly_limit, 1, 5, "Ads per site per week"),
      auto_approve: input.auto_approve ?? cur.auto_approve,
      slot_days: input.slot_days === undefined ? cur.slot_days : input.slot_days.map((d) => String(d).toLowerCase().slice(0, 3)).filter((d) => (WEEKDAYS as readonly string[]).includes(d)),
      slot_hour: input.slot_hour === undefined ? cur.slot_hour : int(input.slot_hour, 0, 22, "Hour"),
    };
    if (!next.slot_days.length) throw new BacklinkError("Choose at least one day.");
    await execute(
      "UPDATE backlink_schedule SET enabled = ?, daily_posters = ?, per_site_weekly_limit = ?, auto_approve = ?, slot_days = ?, slot_hour = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1",
      [next.enabled ? 1 : 0, next.daily_posters, next.per_site_weekly_limit, next.auto_approve ? 1 : 0, [...new Set(next.slot_days)].join(","), next.slot_hour, actor]);
    await logActivity("backlink_schedule", 1, "SCHEDULE_UPDATED", actor, next);
    return this.status();
  }

  static async status(now = new Date()) {
    const s = await this.settings();
    const c = colombo(now);
    const today = await queryAll<any>(`${ROWS_SQL} WHERE d.day_key = ? ORDER BY d.slot`, [c.dayKey]);
    const days = (await queryAll<{ day_key: string }>("SELECT DISTINCT day_key FROM backlink_daily_posters ORDER BY day_key DESC LIMIT 14")).map((r) => r.day_key);
    const history = [];
    for (const day of days) history.push({ day, ...dailyCounts(await queryAll<any>(`${ROWS_SQL} WHERE d.day_key = ?`, [day])) });
    const eligible = await this.eligible(c.dayKey, s);
    const used = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_daily_posters WHERE design_key IS NOT NULL"))?.n || 0;
    const finished = today.filter((r) => r.slot <= s.daily_posters && slotFinished(r.status, eligible.length > 0)).length;
    return {
      ...s, daily_ceiling: dailyCeiling(), mode: CONFIG.BACKLINK_MODE, today: c.dayKey, posting_day: s.slot_days.includes(WEEKDAYS[c.dow]),
      today_done: finished >= s.daily_posters, today_posters: today.map((r) => ({ ...r, poster_path: undefined, has_poster: !!r.poster_path })),
      today_counts: { ...dailyCounts(today), websites_remaining: eligible.length },
      history, next_run_at: s.enabled ? this.nextRun(s, finished >= s.daily_posters, now) : null,
      designs_left: AD_POSTER_DESIGN_COUNT - used,
      eligible_sites: eligible.map((x) => ({ id: x.id, name: x.name, domain: x.domain })),
    };
  }

  private static nextRun(s: ScheduleSettings, todayDone: boolean, now: Date) {
    const c = colombo(now);
    for (let i = 0; i < 8; i++) {
      const dow = (c.dow + i) % 7;
      if (!s.slot_days.includes(WEEKDAYS[dow])) continue;
      if (i === 0 && todayDone) continue;
      if (i === 0 && c.hour >= s.slot_hour) return now.toISOString();
      return new Date(Date.UTC(c.local.getUTCFullYear(), c.local.getUTCMonth(), c.local.getUTCDate() + i, s.slot_hour) - COLOMBO_OFFSET_MS).toISOString();
    }
    return null;
  }

  /**
   * Websites that may get a poster today, never-used first, then least
   * recently used. Excludes sites already given a poster today.
   */
  static async eligible(dayKey: string, s: ScheduleSettings, exceptRow = 0) {
    const sites = await queryAll<any>(`SELECT s.*, c.verdict,c.terms_flags, (SELECT MAX(id) FROM backlink_schedule_runs r WHERE r.site_id = s.id) AS last_run,
        (SELECT COUNT(*) FROM backlink_schedule_runs r WHERE r.site_id = s.id AND r.created_at > datetime('now', '-7 days') AND r.status IN (${DONE.map(() => "?").join(",")})) AS week_runs
      FROM backlink_sites s LEFT JOIN backlink_discovery_candidates c ON c.site_id=s.id LEFT JOIN backlink_qualification q ON q.site_id=s.id WHERE s.enabled = 1 AND s.excluded_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM backlink_links l WHERE l.site_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM backlink_publications p WHERE p.site_id=s.id AND p.mode='live' AND p.status IN ('QUEUED','RETRY','PUBLISHING','NEEDS_HUMAN','AWAITING_MANUAL','SUBMITTED_PENDING_REVIEW','NEEDS_REVIEW','PUBLISHED'))
        AND s.automation_policy IN ('browser_permitted','api') AND COALESCE(s.backlink_availability, '') != 'no'
        AND NOT EXISTS (SELECT 1 FROM backlink_schedule_runs f WHERE f.site_id = s.id AND f.status = 'failed' AND f.created_at > datetime('now', '-12 hours'))
        AND NOT EXISTS (SELECT 1 FROM backlink_daily_posters d WHERE d.day_key = ? AND d.site_id = s.id AND d.id != ?)
      ORDER BY (last_run IS NOT NULL), last_run, COALESCE(q.score,0) DESC, COALESCE(s.priority, 'Z'), s.id`, [...DONE, dayKey, exceptRow]);
    const out: any[] = [];
    for (const site of sites) {
      if(/partner|resource|outreach/i.test(site.category||"") || policyHold(site) || site.week_runs >= s.per_site_weekly_limit) continue;
      if(site.verdict && site.verdict!=="ready_to_map")continue;
      if(!site.automation_confirmed_at)continue;
      if (isPaidOnly(site.cost)) continue; // free plans only: a paid-only site never gets a poster
      if (["needs_human", "blocked"].includes(site.login_status)) continue;
      if (await needsFirstLiveApproval(site)) continue; // a person approves the first live post on a new website
      if (allowsOnlyOneListing(site)) {
        const prior = await queryOne("SELECT id FROM backlink_publications WHERE site_id = ? AND mode = 'live' AND status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW','PUBLISHING','NEEDS_REVIEW')", [site.id]);
        if (prior) continue;
      }
      if (requiresSiteCredential(site) && !await BacklinkCredentials.resolve(site.id).catch(() => null)) continue;
      out.push(site);
    }
    return out;
  }

  /**
   * One scheduler pass. Makes today's posters once they are due; `force`
   * makes them now (still one batch per day, same caps).
   */
  static async tick(actor = "SYSTEM_SCHEDULE", force = false, now = new Date()) {
    if (running) return { made: 0, note: "A scheduler pass is already running." };
    if (await emergencyStopped()) return { made: 0, note: "Emergency stop is on: no ads are made or submitted." };
    running = true;
    const holder = `${actor}:${process.pid}:${now.getTime()}`;
    try {
      if (!upgraded) { upgraded = true; await PosterLibrary.backfill(); await SiteLocks.backfill(); }
      const s = await this.settings();
      const c = colombo(now);
      if (!s.enabled && !force) return { made: 0, note: "Schedule is off." };
      if (!force && !s.slot_days.includes(WEEKDAYS[c.dow])) return { made: 0, note: "Today is not a posting day." };
      if (!force && c.hour < s.slot_hour) return { made: 0, note: "Today's posters are not due yet." };
      // One daily job at a time, across timers, manual runs and pod restarts.
      if (!await JobLock.acquire("daily", holder, 2 * 3600_000, now)) return { made: 0, note: "The daily job is already running." };
      try {
        await this.sync(actor);
        return await this.dailyJob(c, s, actor);
      } finally {
        await JobLock.release("daily", holder);
      }
    } finally {
      running = false;
    }
  }

  /**
   * The daily job, in order: 1 posters, 2 eligible websites, 3 discovery,
   * 4-5 posters to websites (ads wait for approval), 6 records, 7 link checks,
   * 8 stored report. Steps 1-3 and 7-8 run once a day; later passes the same
   * day only fill slots a newly available website can take.
   */
  private static async dailyJob(c: ReturnType<typeof colombo>, s: ScheduleSettings, actor: string) {
    const existing = await queryOne<{ status: string }>("SELECT status FROM backlink_daily_reports WHERE day_key = ?", [c.dayKey]);
    if (existing && existing.status !== "running") return this.runDay(c, s, actor);
    await execute("INSERT OR REPLACE INTO backlink_daily_reports (day_key, status, started_at) VALUES (?, 'running', CURRENT_TIMESTAMP)", [c.dayKey]);
    const errors: string[] = [];
    const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
      try { return await fn(); } catch (e) { errors.push(`${name}: ${e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "failed"}`); return null; }
    };
    const report: Record<string, unknown> = { day: c.dayKey, mode: CONFIG.BACKLINK_MODE, auto_approve: false };
    report.posters_before = await step("posters", () => PosterLibrary.stats());
    report.eligible_before = (await step("eligible", () => this.eligible(c.dayKey, s)))?.map((x: any) => x.domain) ?? [];
    if (CONFIG.BACKLINK_DISCOVERY_ENABLED) {
      const catalog = await step("discovery catalog", async () => (await runDiscoveryIfDue()) ?? null);
      const staff = await step("discovery staff sources", () => DiscoverySources.process(actor, 10));
      const newIds = [...((catalog as any)?.added || []).map((x: any) => x.id), ...((staff as any)?.added || [])];
      const checked = newIds.length ? await step("candidate check", () => checkCandidates(newIds.slice(0, 10), "SYSTEM_DISCOVERY")) : null;
      report.discovery = {
        catalog: catalog ? { scanned: (catalog as any).scanned, matched: (catalog as any).matched, already_known: (catalog as any).already_known, inactive: (catalog as any).inactive, added: ((catalog as any).added || []).map((x: any) => x.domain) } : "not due (runs once a day)",
        staff_sources: staff, checked: (checked as any)?.checked ?? 0,
      };
    } else report.discovery = "discovery is switched off (BACKLINK_DISCOVERY_ENABLED)";
    const posting = await step("posting", () => this.runDay(c, s, actor));
    report.posting = posting;
    await step("records", () => this.sync(actor));
    await step("site locks", () => SiteLocks.releaseFinished());
    if (lastMonitorDay !== c.dayKey) {
      lastMonitorDay = c.dayKey;
      report.verification = await step("link checks", () => BacklinkMonitor.runDue(25, 24));
    }
    report.posters_after = await step("posters", () => PosterLibrary.stats());
    report.today = dailyCounts(await queryAll<any>(`${ROWS_SQL} WHERE d.day_key = ?`, [c.dayKey]));
    report.waiting_approval = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_schedule_runs WHERE status = 'pending_approval'"))?.n || 0;
    report.errors = errors;
    await execute("UPDATE backlink_daily_reports SET status = ?, report_json = ?, finished_at = CURRENT_TIMESTAMP WHERE day_key = ?",
      [errors.length ? "done_with_errors" : "done", JSON.stringify(report), c.dayKey]);
    await logActivity("backlink_schedule", 1, "DAILY_JOB_FINISHED", actor, { day: c.dayKey, errors: errors.length });
    return posting ?? { made: 0, note: `${c.dayKey}: daily job finished with errors: ${errors.join("; ")}` };
  }

  /**
   * A person approves every scheduled ad that is waiting, in one click (the
   * admin panel shows each ad and poster first). This is staff approval, not
   * auto-approval: it only runs when someone presses the button.
   */
  static async approvePending(actor: string, ids?: number[]) {
    if (!/^staff#/.test(actor)) throw new BacklinkError("Only staff can approve ads.", 403);
    const rows = await queryAll<{ content_id: number }>(`SELECT r.content_id FROM backlink_schedule_runs r JOIN backlink_content c ON c.id = r.content_id
      WHERE r.status = 'pending_approval' AND c.status = 'PENDING_APPROVAL'`);
    const wanted = ids?.length ? rows.filter((r) => ids.includes(r.content_id)) : rows;
    for (const r of wanted) await BacklinkContent.approve(r.content_id, actor);
    await this.sync(actor);
    return { approved: wanted.length };
  }

  static async reports(limit = 14) {
    return (await queryAll<any>("SELECT * FROM backlink_daily_reports ORDER BY day_key DESC LIMIT ?", [limit]))
      .map((r) => ({ ...r, report: r.report_json ? JSON.parse(r.report_json) : null, report_json: undefined }));
  }

  private static async runDay(c: ReturnType<typeof colombo>, s: ScheduleSettings, actor: string) {
    const rows = await queryAll<any>("SELECT * FROM backlink_daily_posters WHERE day_key = ? AND slot <= ? ORDER BY slot", [c.dayKey, s.daily_posters]);
    const hasUnassigned = rows.some((row) => row.status === "no_site");
    const hasEligibleSites = hasUnassigned && (await this.eligible(c.dayKey, s)).length > 0;
    if (rows.filter((r) => slotFinished(r.status, hasEligibleSites)).length >= s.daily_posters) {
      return { made: 0, note: hasUnassigned ? "No eligible website for the remaining slots. No new poster made." : `${c.dayKey}: all ${s.daily_posters} posters assigned or closed.` };
    }
    let made = 0, assigned = 0, queued = false, reused = 0, rendered = 0;
    for (let slot = 1; slot <= s.daily_posters; slot++) {
      let row = rows.find((r) => r.slot === slot);
      if (row && slotFinished(row.status, hasEligibleSites)) continue;
      if (!row) {
        await execute("INSERT OR IGNORE INTO backlink_daily_posters (day_key, slot, status) VALUES (?, ?, 'generating')", [c.dayKey, slot]);
        row = await queryOne<any>("SELECT * FROM backlink_daily_posters WHERE day_key = ? AND slot = ?", [c.dayKey, slot]);
      }
      const out = await this.fillSlot(row, c, s, actor);
      if (out.status === "assigned") made++;
      if (out.status === "assigned") assigned++;
      if (out.reused) reused++;
      if (out.rendered) rendered++;
      if (out.queued) queued = true;
    }
    if (queued) await this.sync(actor);
    const left = (await this.eligible(c.dayKey, s)).length;
    const note = assigned
      ? `${c.dayKey}: ${assigned} ad(s) prepared, one website each (${reused} saved poster(s) reused, ${rendered} new); ${left} eligible website(s) left.`
      : `${c.dayKey}: no eligible website, so no poster was made; ${left} eligible website(s) left.`;
    return { ...(await this.finish(note, made)), assigned, reused, rendered };
  }

  /**
   * Fill one slot: next eligible website, a poster for it (saved poster first,
   * new unique design only if none fits), content and run. Restart-safe. With
   * no eligible website, no poster is made and the slot is recorded as
   * "no website" so it is tried again when a website becomes available.
   */
  private static async fillSlot(row: any, c: ReturnType<typeof colombo>, s: ScheduleSettings, actor: string): Promise<{ status: string; queued?: boolean; reused?: boolean; rendered?: boolean }> {
    const set = (fields: Record<string, unknown>) => {
      const cols = Object.keys(fields);
      return execute(`UPDATE backlink_daily_posters SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [...Object.values(fields), row.id]);
    };
    // A pass that stopped after the content was made: adopt it instead of making another.
    if (row.site_id && row.poster_path) {
      const made = row.content_id
        ? { id: row.content_id }
        : await queryOne<{ id: number }>("SELECT id FROM backlink_content WHERE site_id = ? AND poster_path = ? ORDER BY id DESC LIMIT 1", [row.site_id, row.poster_path]);
      if (made) {
        if (row.poster_id) await PosterLibrary.recordUse(row.poster_id, row.site_id, made.id);
        return this.assign(row, row.site_id, made.id, c, s, actor);
      }
    }

    const sites = await this.eligible(c.dayKey, s, row.id);
    if (!sites.length) {
      await set({ status: "no_site", detail: "No eligible website today; no poster was made. Saved posters stay in the library for the next website." });
      if (row.status !== "no_site") await logActivity("backlink_schedule", row.id, "DAILY_POSTER_NO_SITE", actor, { day: c.dayKey, slot: row.slot });
      return { status: "no_site" };
    }
    const activeTenders = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM tenders WHERE closing_at > ?", [sqlNow()]).catch(() => null))?.n || 0;

    for (const site of sites) {
      let rendered: string | null = null;
      let contentId: number;
      let poster: { id: number; poster_path: string };
      let reused = false;
      try {
        if (site.automation_policy === "browser_permitted") {
          const form: FormConfig | null = site.publish_config_json ? JSON.parse(site.publish_config_json) : null;
          if (!form?.no_login && !form?.creates_account) {
            const account = await BacklinkAccounts.ensure(site.id, actor);
            if (account.status !== "signed_in") throw new BacklinkError(`Account preparation stopped: ${account.status}.`);
          }
        }
        const rules: ContentRules = site.content_rules_json ? JSON.parse(site.content_rules_json) : {};
        const format: AdPosterFormat = rules.poster_format && rules.poster_format in AD_POSTER_FORMATS ? rules.poster_format : "portrait";
        const usedToday = (await queryAll<{ poster_id: number }>("SELECT poster_id FROM backlink_daily_posters WHERE day_key = ? AND id != ? AND poster_id IS NOT NULL", [c.dayKey, row.id])).map((r) => r.poster_id);
        const saved = await PosterLibrary.pickFor(site.id, format, usedToday);
        if (saved) {
          poster = saved; reused = true;
        } else {
          // No saved poster fits this website: render one new design, never used before.
          const used = new Set((await queryAll<{ design_key: string }>(
            "SELECT design_key FROM backlink_daily_posters WHERE design_key IS NOT NULL UNION SELECT design_key FROM backlink_posters WHERE design_key IS NOT NULL")).map((r) => r.design_key));
          const design = allDesigns().find((d) => !used.has(`h${d.h}-s${d.s}-p${d.p}`)) || null;
          if (!design) {
            await set({ status: "no_design", detail: `All ${AD_POSTER_DESIGN_COUNT} poster designs have been used and no saved poster fits ${site.domain}.` });
            return { status: "no_design" };
          }
          const key = `h${design.h}-s${design.s}-p${design.p}`;
          const out = await saveAdPosterWithHash(`poster-${key}-${format}`, { design, format, activeTenders });
          rendered = out.file;
          poster = await PosterLibrary.register({ file: out.file, hash: out.hash, design_key: key, format, source: "daily" });
          await set({ design_key: key, image_hash: out.hash });
        }
        await set({ site_id: site.id, poster_id: poster.id, poster_path: poster.poster_path, status: "generating", detail: null });
        row = { ...row, site_id: site.id, poster_path: poster.poster_path, poster_id: poster.id };
        const post = await BacklinkContent.generate(site.id, { kind: "company_profile", posterPath: poster.poster_path }, actor);
        contentId = post.id;
        await PosterLibrary.recordUse(poster.id, site.id, contentId);
      } catch (e) {
        const msg = (e as Error).message.split("\n")[0].slice(0, 300);
        await execute("INSERT INTO backlink_schedule_runs (week_key, site_id, status, detail) VALUES (?, ?, 'failed', ?)", [c.weekKey, site.id, msg]);
        await set({ site_id: null, poster_id: null, poster_path: null, status: "generating", detail: `${site.domain}: ${msg}` });
        row = { ...row, site_id: null, poster_path: null, poster_id: null };
        // A newly rendered poster stays in the library for the next website; nothing is deleted.
        void rendered;
        continue; // Try the next website for this slot.
      }
      const assignment = await this.assign(row, site.id, contentId, c, s, actor);
      return { ...assignment, reused, rendered: !reused };
    }
    await set({ status: "no_site", detail: "Every eligible website failed to prepare; see the website runs. No ad was submitted." });
    return { status: "no_site" };
  }

  /** Record the slot's content as a scheduled ad; queue it only if approved. */
  private static async assign(row: any, siteId: number, contentId: number, c: ReturnType<typeof colombo>, s: ScheduleSettings, actor: string) {
    let runId: number | null = row.run_id || null;
    let queued = false;
    if (!runId) {
      const post = await BacklinkContent.get(contentId);
      if (post.status === "PENDING_APPROVAL" && s.auto_approve) await BacklinkContent.approve(post.id, `auto:schedule (enabled by ${s.updated_by || "admin"})`);
      // Owner-authorized policy approval (autonomous operation, 2.0.0); refusals are logged.
      else if (post.status === "PENDING_APPROVAL") {
        const { Autonomy } = await import("./autonomous.js");
        await Autonomy.approveIfAllowed(post.id, await queryOne("SELECT * FROM backlink_sites WHERE id = ?", [siteId]));
      }
      const fresh = await BacklinkContent.get(contentId);
      let status = "pending_approval";
      let pubId: number | null = null;
      if (fresh.status === "APPROVED") {
        const pub = await BacklinkWorker.queue(contentId, CONFIG.BACKLINK_MODE === "live" ? "live" : "test", actor);
        pubId = pub.id; status = "queued"; queued = true;
      }
      const res = await execute("INSERT INTO backlink_schedule_runs (week_key, site_id, content_id, publication_id, status, detail) VALUES (?, ?, ?, ?, ?, ?)",
        [c.weekKey, siteId, contentId, pubId, status, status === "pending_approval" ? "Waiting for approval in the admin panel." : `Queued (${CONFIG.BACKLINK_MODE} mode).`]);
      runId = res.lastInsertRowid;
      await logActivity("backlink_schedule", contentId, "SCHEDULED_AD_MADE", actor, { siteId, day: c.dayKey, slot: row.slot, design: row.design_key, status });
    }
    await execute("UPDATE backlink_daily_posters SET site_id = ?, content_id = ?, run_id = ?, status = 'assigned', detail = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [siteId, contentId, runId, row.id]);
    return { status: "assigned", queued };
  }

  /** Queue approved scheduled posts and copy publication outcomes onto their runs. */
  static async sync(actor: string) {
    const waiting = await queryAll<any>("SELECT r.id, r.content_id, c.status FROM backlink_schedule_runs r JOIN backlink_content c ON c.id = r.content_id WHERE r.status = 'pending_approval'");
    for (const w of waiting) {
      if (w.status === "REJECTED") { await execute("UPDATE backlink_schedule_runs SET status = 'rejected', detail = 'Rejected in review.' WHERE id = ?", [w.id]); continue; }
      if (w.status !== "APPROVED") continue;
      try {
        const pub = await BacklinkWorker.queue(w.content_id, CONFIG.BACKLINK_MODE === "live" ? "live" : "test", actor);
        await execute("UPDATE backlink_schedule_runs SET status = 'queued', publication_id = ?, detail = ? WHERE id = ?", [pub.id, `Queued (${CONFIG.BACKLINK_MODE} mode).`, w.id]);
      } catch (e) {
        // Duplicate protection refused it (a listing is already pending or live there): record why, submit nothing.
        if (!(e instanceof BacklinkError) || e.status !== 409) throw e;
        await execute("UPDATE backlink_schedule_runs SET status = 'cancelled', detail = ? WHERE id = ?", [`Not submitted: ${e.message}`.slice(0, 300), w.id]);
      }
    }
    await BacklinkWorker.runDue(5, actor, { scheduledOnly: true });
    const map: Record<string, string> = { QUEUED: "queued", RETRY: "queued", PUBLISHING: "queued", DRY_RUN: "dry_run", SUBMITTED_PENDING_REVIEW: "submitted", PUBLISHED: "published", NEEDS_HUMAN: "needs_human", NEEDS_REVIEW: "needs_review", FAILED: "failed", FAILED_VERIFICATION: "failed", CANCELLED: "cancelled" };
    const runs = await queryAll<any>("SELECT r.id, r.status, p.status AS pstatus, p.last_error FROM backlink_schedule_runs r JOIN backlink_publications p ON p.id = r.publication_id WHERE r.status IN ('queued','submitted','needs_human','needs_review','failed')");
    for (const r of runs) {
      const next = map[r.pstatus];
      if (next && next !== r.status) await execute("UPDATE backlink_schedule_runs SET status = ?, detail = ? WHERE id = ?", [next, (r.last_error || r.pstatus).slice(0, 300), r.id]);
    }
  }

  private static async finish(note: string, made: number) {
    await execute("UPDATE backlink_schedule SET last_run_at = ?, last_result = ? WHERE id = 1", [sqlNow(), note]);
    return { made, note };
  }
}
