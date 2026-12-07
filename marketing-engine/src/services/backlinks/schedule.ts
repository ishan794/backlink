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

/**
 * Daily poster batch. On each posting day (Sri Lanka time, from slot_hour) the
 * engine makes `daily_posters` (default 3) TenderHub posters and gives each one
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
 * Every ad waits for approval unless an admin switched auto-approve on. Rows
 * are keyed by (day, slot), so restarts and redeploys never make a fourth
 * poster or post twice.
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
export function dailyCounts(rows: Array<{ status: string; poster_path?: string | null; site_id?: number | null; run_status?: string | null; publication_status?: string | null; live_url?: string | null }>): DailyCounts {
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
      else if (p === "PUBLISHED") { if (r.live_url) c.live_verified++; else c.submitted_waiting_site++; }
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
let lastMonitorDay = "";

const ROWS_SQL = `SELECT d.*, s.name AS site_name, s.domain, r.status AS run_status, r.publication_id, p.status AS publication_status, p.live_url
  FROM backlink_daily_posters d LEFT JOIN backlink_sites s ON s.id = d.site_id
  LEFT JOIN backlink_schedule_runs r ON r.id = d.run_id LEFT JOIN backlink_publications p ON p.id = r.publication_id`;

export class BacklinkSchedule {
  static async settings(): Promise<ScheduleSettings> {
    const r = await queryOne<any>("SELECT * FROM backlink_schedule WHERE id = 1");
    return {
      enabled: !!r?.enabled, daily_posters: r?.daily_posters ?? 3, per_site_weekly_limit: r?.per_site_weekly_limit ?? 1, auto_approve: !!r?.auto_approve,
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
    const next = {
      enabled: input.enabled ?? cur.enabled,
      daily_posters: input.daily_posters === undefined ? cur.daily_posters : int(input.daily_posters, 1, 3, "Posters per day"),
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
      ...s, mode: CONFIG.BACKLINK_MODE, today: c.dayKey, posting_day: s.slot_days.includes(WEEKDAYS[c.dow]),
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
    const sites = await queryAll<any>(`SELECT s.*, (SELECT MAX(id) FROM backlink_schedule_runs r WHERE r.site_id = s.id) AS last_run,
        (SELECT COUNT(*) FROM backlink_schedule_runs r WHERE r.site_id = s.id AND r.created_at > datetime('now', '-7 days') AND r.status IN (${DONE.map(() => "?").join(",")})) AS week_runs
      FROM backlink_sites s WHERE s.enabled = 1
        AND s.automation_policy IN ('browser_permitted','api') AND COALESCE(s.backlink_availability, '') != 'no'
        AND NOT EXISTS (SELECT 1 FROM backlink_schedule_runs f WHERE f.site_id = s.id AND f.status = 'failed' AND f.created_at > datetime('now', '-12 hours'))
        AND NOT EXISTS (SELECT 1 FROM backlink_daily_posters d WHERE d.day_key = ? AND d.site_id = s.id AND d.id != ?)
      ORDER BY (last_run IS NOT NULL), last_run, COALESCE(s.priority, 'Z'), s.id`, [...DONE, dayKey, exceptRow]);
    const out: any[] = [];
    for (const site of sites) {
      if (site.week_runs >= s.per_site_weekly_limit) continue;
      if (isPaidOnly(site.cost)) continue; // free plans only: a paid-only site never gets a poster
      if (["needs_human", "blocked"].includes(site.login_status)) continue;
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
    running = true;
    try {
      await this.sync(actor);
      const s = await this.settings();
      const c = colombo(now);
      // Daily backlink monitor (checks published links are still live).
      if (s.enabled && lastMonitorDay !== c.dayKey && c.hour >= 3) { lastMonitorDay = c.dayKey; await BacklinkMonitor.runDue(25, 24).catch(() => undefined); }
      if (!s.enabled && !force) return { made: 0, note: "Schedule is off." };
      if (!force && !s.slot_days.includes(WEEKDAYS[c.dow])) return { made: 0, note: "Today is not a posting day." };
      if (!force && c.hour < s.slot_hour) return { made: 0, note: "Today's posters are not due yet." };
      return await this.runDay(c, s, actor);
    } finally {
      running = false;
    }
  }

  private static async runDay(c: ReturnType<typeof colombo>, s: ScheduleSettings, actor: string) {
    const rows = await queryAll<any>("SELECT * FROM backlink_daily_posters WHERE day_key = ? AND slot <= ? ORDER BY slot", [c.dayKey, s.daily_posters]);
    const hasUnassigned = rows.some((row) => row.status === "no_site");
    const hasEligibleSites = hasUnassigned && (await this.eligible(c.dayKey, s)).length > 0;
    if (rows.filter((r) => slotFinished(r.status, hasEligibleSites)).length >= s.daily_posters) {
      return { made: 0, note: `${c.dayKey}: all ${s.daily_posters} posters are made.` };
    }
    let made = 0, assigned = 0, queued = false;
    for (let slot = 1; slot <= s.daily_posters; slot++) {
      let row = rows.find((r) => r.slot === slot);
      if (row && slotFinished(row.status, hasEligibleSites)) continue;
      if (!row) {
        await execute("INSERT OR IGNORE INTO backlink_daily_posters (day_key, slot, status) VALUES (?, ?, 'generating')", [c.dayKey, slot]);
        row = await queryOne<any>("SELECT * FROM backlink_daily_posters WHERE day_key = ? AND slot = ?", [c.dayKey, slot]);
      }
      const out = await this.fillSlot(row, c, s, actor);
      if ((out.status === "assigned" || out.status === "no_site") && row.status !== "no_site") made++;
      if (out.status === "assigned") assigned++;
      if (out.queued) queued = true;
    }
    if (queued) await this.sync(actor);
    const left = (await this.eligible(c.dayKey, s)).length;
    return this.finish(`${c.dayKey}: ${made} poster(s) made, ${assigned} given to a website (one each); ${left} eligible website(s) left.`, made);
  }

  /** Fill one slot: unique design, next eligible website, poster, content, run. Restart-safe. */
  private static async fillSlot(row: any, c: ReturnType<typeof colombo>, s: ScheduleSettings, actor: string): Promise<{ status: string; queued?: boolean }> {
    const set = (fields: Record<string, unknown>) => {
      const cols = Object.keys(fields);
      return execute(`UPDATE backlink_daily_posters SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [...Object.values(fields), row.id]);
    };
    // A pass that stopped after the content was made: adopt it instead of making another.
    if (row.site_id && row.poster_path) {
      const made = row.content_id
        ? { id: row.content_id }
        : await queryOne<{ id: number }>("SELECT id FROM backlink_content WHERE site_id = ? AND poster_path = ? ORDER BY id DESC LIMIT 1", [row.site_id, row.poster_path]);
      if (made) return this.assign(row, row.site_id, made.id, c, s, actor);
    }

    // A design never used before (this row may already hold one from an interrupted pass).
    let design = row.design_key ? parseDesignKey(row.design_key) : null;
    if (!design) {
      const used = new Set((await queryAll<{ design_key: string }>("SELECT design_key FROM backlink_daily_posters WHERE design_key IS NOT NULL")).map((r) => r.design_key));
      design = allDesigns().find((d) => !used.has(`h${d.h}-s${d.s}-p${d.p}`)) || null;
      if (!design) {
        await set({ status: "no_design", detail: `All ${AD_POSTER_DESIGN_COUNT} poster designs have been used; add designs to make more unique posters.` });
        return { status: "no_design" };
      }
      await set({ design_key: `h${design.h}-s${design.s}-p${design.p}` });
    }
    const activeTenders = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM tenders WHERE closing_at > ?", [sqlNow()]).catch(() => null))?.n || 0;
    const unassigned = row.status === "no_site" && row.poster_path && row.image_hash && fs.existsSync(row.poster_path)
      ? { file: row.poster_path as string, hash: row.image_hash as string }
      : null;

    for (const site of await this.eligible(c.dayKey, s, row.id)) {
      let file: string | null = null;
      let contentId: number;
      try {
        if (site.automation_policy === "browser_permitted") {
          const form: FormConfig | null = site.publish_config_json ? JSON.parse(site.publish_config_json) : null;
          if (!form?.no_login && !form?.creates_account) {
            const account = await BacklinkAccounts.ensure(site.id, actor);
            if (account.status !== "signed_in") {
              throw new BacklinkError(`Account preparation stopped: ${account.status}.`);
            }
          }
        }
        const rules: ContentRules = site.content_rules_json ? JSON.parse(site.content_rules_json) : {};
        const format: AdPosterFormat = rules.poster_format && rules.poster_format in AD_POSTER_FORMATS ? rules.poster_format : "portrait";
        const poster = unassigned && format === "portrait"
          ? unassigned
          : await saveAdPosterWithHash(`daily-${c.dayKey}-${row.slot}-site-${site.id}`, { design, format, activeTenders });
        file = poster.file;
        await set({ site_id: site.id, poster_path: poster.file, image_hash: poster.hash, status: "generating", detail: null });
        row = { ...row, site_id: site.id, poster_path: poster.file };
        const post = await BacklinkContent.generate(site.id, { kind: "company_profile", posterPath: poster.file }, actor);
        contentId = post.id;
      } catch (e) {
        const msg = (e as Error).message.split("\n")[0].slice(0, 300);
        await execute("INSERT INTO backlink_schedule_runs (week_key, site_id, status, detail) VALUES (?, ?, 'failed', ?)", [c.weekKey, site.id, msg]);
        await set({ site_id: null, poster_path: unassigned?.file ?? null, image_hash: unassigned?.hash ?? null, status: unassigned ? "no_site" : "generating", detail: `${site.domain}: ${msg}` });
        row = { ...row, site_id: null, poster_path: null };
        if (file && file !== unassigned?.file) fs.rm(file, { force: true }, () => undefined);
        // Try the next website for this poster.
        continue;
      }
      const assignment = await this.assign(row, site.id, contentId, c, s, actor);
      if (unassigned && file !== unassigned.file) fs.rm(unassigned.file, { force: true }, () => undefined);
      return assignment;
    }

    // No website left: the poster is still made (and counted), nothing is submitted.
    if (unassigned) return { status: "no_site" };
    try {
      const poster = await saveAdPosterWithHash(`daily-${c.dayKey}-${row.slot}-unassigned`, { design, format: "portrait", activeTenders });
      await set({ site_id: null, poster_path: poster.file, image_hash: poster.hash, status: "no_site", detail: "No eligible website was left for this poster; nothing was submitted." });
      await logActivity("backlink_schedule", row.id, "DAILY_POSTER_NO_SITE", actor, { day: c.dayKey, slot: row.slot, design: row.design_key });
      return { status: "no_site" };
    } catch (e) {
      await set({ status: "failed", detail: (e as Error).message.split("\n")[0].slice(0, 300) });
      return { status: "failed" };
    }
  }

  /** Record the slot's content as a scheduled ad; queue it only if approved. */
  private static async assign(row: any, siteId: number, contentId: number, c: ReturnType<typeof colombo>, s: ScheduleSettings, actor: string) {
    let runId: number | null = row.run_id || null;
    let queued = false;
    if (!runId) {
      const post = await BacklinkContent.get(contentId);
      if (post.status === "PENDING_APPROVAL" && s.auto_approve) await BacklinkContent.approve(post.id, `auto:schedule (enabled by ${s.updated_by || "admin"})`);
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
      const pub = await BacklinkWorker.queue(w.content_id, CONFIG.BACKLINK_MODE === "live" ? "live" : "test", actor);
      await execute("UPDATE backlink_schedule_runs SET status = 'queued', publication_id = ?, detail = ? WHERE id = ?", [pub.id, `Queued (${CONFIG.BACKLINK_MODE} mode).`, w.id]);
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
