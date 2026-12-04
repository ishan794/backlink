import path from "path";
import fs from "fs";
import { CONFIG } from "../../config/env.js";
import { execute, queryAll, queryOne } from "../../db/database.js";
import { enforceTenderHubBranding } from "../marketing-brand.js";
import { ensureCurrentPoster } from "../poster-template-upgrade.js";
import { QueueService } from "../queue-service.js";
import { TenderAdapter } from "../tender-adapter.js";
import { isPlatform, platformLabel, PLATFORMS, SocialAccounts, type Platform } from "./accounts.js";
import { FacebookApi } from "./facebook-api.js";
import { InstagramApi } from "./instagram-api.js";
import { PlatformError } from "./platform-error.js";
import { TikTokApi } from "./tiktok-api.js";

/**
 * Per-tender, per-platform social automation.
 *
 * Daily discovery schedules today's promotable tenders on Facebook/Instagram;
 * administrators can also choose Publish Now or a schedule. Each (tender, platform) row in
 * social_post_targets is independent. The worker (runDue) is driven by the
 * host cron through social-runner.js every minute, so schedules run without
 * any browser open; Publish Now also wakes it immediately.
 *
 * Every status shown in the console is written here from a real outcome: a
 * platform id/URL on success, the platform's own error message on failure.
 */

export type TargetStatus = "disabled" | "skipped" | "pending" | "approved" | "scheduled" | "publishing" | "published" | "failed" | "cancelled";

export const TABS: Record<string, TargetStatus[]> = {
  pending: ["pending"],
  approved: ["approved", "publishing"],
  scheduled: ["scheduled"],
  published: ["published"],
  failed: ["failed"],
  skipped: ["skipped", "cancelled", "disabled"],
};

/** States a post can no longer be changed from. */
const LOCKED: TargetStatus[] = ["publishing", "published"];
export const MAX_ATTEMPTS = 3;
const STALE_CLAIM_MS = 10 * 60 * 1000;
const TIKTOK_CONFIRM_MS = 2 * 60 * 60 * 1000;
const MAX_SCHEDULE_DAYS = 60;
const DAILY_DISTRIBUTION_MS = 24 * 60 * 60 * 1000;
export const DAILY_SOCIAL_INTERVAL_MS = 20 * 60 * 1000;
/** Bursts of Instagram publishes are what trigger Meta's 2207051 activity restriction. */
const MAX_INSTAGRAM_CLAIMS_PER_PASS = 1;

const COLOMBO_OFFSET_MS = 5.5 * 3600 * 1000;
export const colomboDay = (date = new Date()) => new Date(date.getTime() + COLOMBO_OFFSET_MS).toISOString().slice(0, 10);
export const colomboDayEnd = (date = new Date()) => new Date(`${colomboDay(date)}T00:00:00+05:30`).getTime() + DAILY_DISTRIBUTION_MS;

/** Schedule the first poster now, then one new poster every 20 minutes. */
export function dailyDistributionSlots(count: number, start = new Date()): Date[] {
  if (!Number.isInteger(count) || count < 1) return [];
  return Array.from({ length: count }, (_, index) => new Date(start.getTime() + index * DAILY_SOCIAL_INTERVAL_MS));
}

export class AutomationError extends Error {
  constructor(message: string, public readonly status = 422) { super(message); }
}

/** SQLite-comparable UTC timestamp. */
export const sqlTime = (date = new Date()) => date.toISOString().slice(0, 19).replace("T", " ");
const fromSql = (value: string | null | undefined) => (value ? Date.parse(value.includes("T") ? value : value.replace(" ", "T") + "Z") : NaN);

/** Strict ISO-8601 with an explicit offset. Relative or zone-less strings are refused. */
export function parseScheduleTime(input: unknown): Date {
  if (typeof input !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(input)) {
    throw new AutomationError("scheduled_at must be an ISO-8601 date-time with a time zone offset, e.g. 2026-10-06T18:00:00+05:30.");
  }
  const when = new Date(input);
  if (Number.isNaN(when.getTime())) throw new AutomationError("scheduled_at is not a valid date-time.");
  if (when.getTime() <= Date.now() + 30 * 1000) throw new AutomationError("Scheduled time must be in the future. Use Publish Now to post immediately.");
  if (when.getTime() > Date.now() + MAX_SCHEDULE_DAYS * 86400 * 1000) throw new AutomationError(`Scheduled time must be within ${MAX_SCHEDULE_DAYS} days.`);
  return when;
}

/**
 * The exact text each platform receives. Used by the worker AND the console
 * preview, so what an administrator previews is what gets posted.
 */
export function platformText(branded: { headline?: string | null; caption?: string | null; hashtags?: string | null }) {
  const message = `${branded.caption ?? ""}\n\n${branded.hashtags ?? ""}`.trim();
  return {
    facebook: { text: message },
    instagram: { text: message.slice(0, 2200) },
    tiktok: { title: String(branded.headline || "TenderHub.lk tender notice").slice(0, 90), text: message.slice(0, 4000) },
  };
}

const actorName = (actor: string) => `staff#${String(actor || "unknown").replace(/[^0-9a-zA-Z_-]/g, "").slice(0, 40)}`;

async function audit(targetId: number | string, action: string, actor: string, payload: unknown): Promise<void> {
  await execute("INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
    ["social_target", String(targetId), action, actor, JSON.stringify(payload)]);
}

interface PlatformChoice { enabled: boolean; mode: "now" | "schedule" | "hold"; at: Date | null }

export interface WorkerReport {
  startedAt: string;
  finishedAt?: string;
  claimed: number;
  published: number;
  failed: number;
  retrying: number;
  awaitingConfirmation: number;
  results: Array<{ targetId: number; platform: string; outcome: string; detail?: string }>;
}

export class SocialAutomation {
  private static chain: Promise<unknown> = Promise.resolve();

  private static planning: Promise<unknown> = Promise.resolve();

  private static dailyRun: Promise<any> | null = null;

  // Retain the old API route without carrying today's notices into tomorrow.
  static async bulkScheduleFacebookAtSix(sourceIds: string[], date: string, actor: string) {
    return this.bulkEnableFacebook(sourceIds, date, actor);
  }

  static async bulkEnablePlatform(platform: Platform, sourceIds: string[], date: string, actor: string) {
    const result = await this.bulkEnableAll([platform], sourceIds, date, actor);
    return result.platforms[platform];
  }

  static async bulkEnableFacebook(sourceIds: string[], date: string, actor: string) {
    return this.bulkEnablePlatform("facebook", sourceIds, date, actor);
  }

  static async bulkEnableInstagram(sourceIds: string[], date: string, actor: string) {
    return this.bulkEnablePlatform("instagram", sourceIds, date, actor);
  }

  static bulkEnableAll(platforms: Platform[], sourceIds: string[], date: string, actor: string, automatic = false) {
    const run = this.planning.then(() => this.planDay(platforms, sourceIds, date, actor, automatic));
    this.planning = run.catch(() => undefined);
    return run;
  }

  private static async planDay(platforms: Platform[], sourceIds: string[], date: string, actor: string, automatic: boolean) {
    if (date !== colomboDay()) throw new AutomationError("Bulk automation is available for today's TenderHub posts only.");
    const list = [...new Set(platforms)];
    if (!list.length || list.some(p => !isPlatform(p))) throw new AutomationError("Select valid social platforms.");
    const ids = [...new Set(sourceIds.map(String))];
    if (ids.some(id => !/^\d{1,12}$/.test(id)) || (!automatic && (ids.length === 0 || ids.length > 500))) {
      throw new AutomationError("source_ids must contain 1 to 500 TenderHub notice ids.");
    }
    // Preflight both connections before changing either platform's schedule.
    for (const platform of list) await this.requireConnected(platform);
    const who = automatic ? "SYSTEM_DAILY_SOCIAL" : actorName(actor);
    if (automatic) await this.reconcileTwentyMinuteCadence(date, list, who);
    const results: Record<string, any[]> = Object.fromEntries(list.map(p => [p, []]));
    const candidates: Array<{ sourceId: string; targets: any[]; prepared: { tenderId: number; postId: number; deadline: number }; fixed?: number }> = [];
    for (const sourceId of ids) {
      const targets: any[] = [];
      for (const platform of list) {
        const existing = await queryOne<any>("SELECT * FROM social_post_targets WHERE source_id = ? AND platform = ?", [sourceId, platform]);
        const reconnectRetry = existing?.status === 'failed' && existing.retry_after_reconnect === 1 && existing.collection_day === date;
        const unattempted = existing?.attempt_count === 0 && (['scheduled', 'approved'].includes(existing.status) ||
          (existing.status === 'disabled' && existing.updated_by === who));
        // Operator decisions and ambiguous failures are preserved. Only a confirmed
        // auth rejection can be retried automatically after both accounts reconnect.
        if (existing && (LOCKED.includes(existing.status) || (automatic && !reconnectRetry && !unattempted))) {
          results[platform].push({ source_id: sourceId, status: existing.status });
          continue;
        }
        targets.push(existing || await this.ensureTarget(sourceId, platform, who, null, null));
      }
      if (!targets.length) continue;
      try {
        // On repeated discovery preserve established slots; new counterparts inherit
        // their sibling's slot. New tenders use the fixed 20-minute cadence.
        const existingTimes = targets.filter(t => t.scheduled_at).map(t => fromSql(t.scheduled_at));
        const fixed = automatic && existingTimes.length ? Math.min(...existingTimes) : undefined;
        if (automatic && fixed !== undefined && fixed < colomboDayEnd() &&
          targets.every(t => ['scheduled', 'approved'].includes(t.status) && t.attempt_count === 0 && t.collection_day === date && t.scheduled_at && fromSql(t.scheduled_at) === fixed)) {
          for (const t of targets) results[t.platform].push({ source_id: sourceId, status: t.status, scheduled_at: t.scheduled_at });
          continue;
        }
        const prepared = await this.prepare(sourceId);
        candidates.push({ sourceId, targets, prepared, fixed: fixed !== undefined && fixed < colomboDayEnd() ? fixed : undefined });
      } catch (error) {
        for (const t of targets) {
          // Preparation publishes nothing: keep a durable error and allow discovery
          // to try preparation again when the image/service is available.
          await execute("UPDATE social_post_targets SET last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [(error as Error).message, t.id]);
          results[t.platform].push({ source_id: sourceId, status: "failed", detail: (error as Error).message });
        }
      }
    }
    candidates.sort((a, b) => a.prepared.deadline - b.prepared.deadline || Number(a.sourceId) - Number(b.sourceId));
    const start = new Date();
    if (colomboDay(start) !== date) throw new AutomationError("The collection day ended during preparation. Run today's discovery again.");
    // Discovery runs every minute. Continue after the latest slot already
    // assigned today so late arrivals cannot collide with an earlier poster.
    const platformMarks = list.map(() => "?").join(",");
    const latest = await queryOne<{ scheduled_at: string | null }>(
      `SELECT MAX(scheduled_at) AS scheduled_at FROM social_post_targets
       WHERE collection_day = ? AND platform IN (${platformMarks})
         AND scheduled_at IS NOT NULL`,
      [date, ...list]);
    const latestMs = fromSql(latest?.scheduled_at);
    const cadenceStart = new Date(Number.isFinite(latestMs)
      ? Math.max(start.getTime(), latestMs + DAILY_SOCIAL_INTERVAL_MS)
      : start.getTime());
    const slots = dailyDistributionSlots(candidates.length, cadenceStart);
    for (let index = 0; index < candidates.length; index++) {
      const c = candidates[index];
      const at = new Date(Math.max(start.getTime(), c.fixed ?? slots[index].getTime()));
      for (const t of c.targets) {
        try {
          if (at.getTime() >= colomboDayEnd(start)) throw new AutomationError("No 20-minute publishing slot remains in today's Colombo calendar day.");
          if (at.getTime() >= c.prepared.deadline) throw new AutomationError("Tender closed during preparation.");
          await this.transition(t, "scheduled", who, { at, mode: "schedule", tenderId: c.prepared.tenderId, postId: c.prepared.postId, resetAttempts: true, collectionDay: date });
          results[t.platform].push({ source_id: c.sourceId, status: "scheduled", scheduled_at: at.toISOString() });
        } catch (error) {
          results[t.platform].push({ source_id: c.sourceId, status: "failed", detail: (error as Error).message });
        }
      }
    }
    const byPlatform = Object.fromEntries(list.map(platform => {
      const actualSlots = [...new Set(results[platform]
        .filter(r => r.status === "scheduled" && r.scheduled_at)
        .map(r => fromSql(r.scheduled_at)).filter(Number.isFinite))].sort((a, b) => a - b);
      const intervalSeconds = actualSlots.length > 1 ? Math.floor((actualSlots[1] - actualSlots[0]) / 1000) : 0;
      return [platform, {
        platform, date, timezone: "Asia/Colombo", poster_count: results[platform].filter(r => r.status === "scheduled").length,
        distribution_hours: Number(((actualSlots.length > 1 ? actualSlots.at(-1)! - actualSlots[0] : 0) / 3600000).toFixed(2)),
        interval_seconds: intervalSeconds, interval_minutes: Number((intervalSeconds / 60).toFixed(2)),
        starts_at: actualSlots.length ? new Date(actualSlots[0]).toISOString() : null,
        ends_at: actualSlots.length ? new Date(actualSlots.at(-1)!).toISOString() : null,
        processed: results[platform].length, scheduled: results[platform].filter(r => r.status === "scheduled").length,
        alreadyPublished: results[platform].filter(r => r.status === "published").length,
        failed: results[platform].filter(r => r.status === "failed").length, results: results[platform],
      }];
    }));
    return { date, platforms: byPlatform, scheduled: Object.values(byPlatform).reduce((n, p) => n + p.scheduled, 0),
      alreadyPublished: Object.values(byPlatform).reduce((n, p) => n + p.alreadyPublished, 0),
      failed: Object.values(byPlatform).reduce((n, p) => n + p.failed, 0) };
  }

  /**
   * Reflow only untouched system schedules created by the former variable
   * cadence. Published, attempted, failed, and staff-managed targets are never
   * changed. The date marker makes this a bounded production migration while
   * still allowing a fresh day's first discovery to create its normal slots.
   */
  private static async reconcileTwentyMinuteCadence(date: string, platforms: Platform[], who: string): Promise<void> {
    const markerKey = "social_20_minute_cadence_migrated_date";
    const marker = await queryOne<{ value: string }>("SELECT value FROM settings WHERE key = ?", [markerKey]);
    if (marker?.value === date) return;

    const marks = platforms.map(() => "?").join(",");
    const rows = await queryAll<any>(
      `SELECT spt.id, spt.source_id, spt.platform, spt.scheduled_at, t.closing_at
       FROM social_post_targets spt
       LEFT JOIN tenders t ON t.id = spt.tender_id
       WHERE spt.collection_day = ? AND spt.updated_by = ?
         AND spt.status = 'scheduled' AND spt.attempt_count = 0
         AND spt.platform IN (${marks})
       ORDER BY spt.scheduled_at, spt.source_id, spt.platform`,
      [date, who, ...platforms]);
    if (!rows.length) return;

    const groups = new Map<string, any[]>();
    for (const row of rows) groups.set(String(row.source_id), [...(groups.get(String(row.source_id)) || []), row]);
    const ordered = [...groups.values()].sort((a, b) => fromSql(a[0].scheduled_at) - fromSql(b[0].scheduled_at));
    const currentSlots = ordered.map(group => fromSql(group[0].scheduled_at));
    const alreadyExact = ordered.every((group, index) =>
      group.every(row => fromSql(row.scheduled_at) === currentSlots[index]) &&
      (index === 0 || currentSlots[index] - currentSlots[index - 1] === DAILY_SOCIAL_INTERVAL_MS));

    if (!alreadyExact) {
      const published = await queryOne<{ published_at: string | null }>(
        `SELECT MAX(published_at) AS published_at FROM social_post_targets
         WHERE collection_day = ? AND platform IN (${marks}) AND status = 'published'`,
        [date, ...platforms]);
      const lastPublished = fromSql(published?.published_at);
      const now = Date.now();
      const anchorMs = Math.ceil((Number.isFinite(lastPublished)
        ? Math.max(now, lastPublished + DAILY_SOCIAL_INTERVAL_MS)
        : now) / 1000) * 1000;
      const dayEnd = colomboDayEnd(new Date(anchorMs));

      const changes = ordered.map((group, index) => {
        const at = new Date(anchorMs + index * DAILY_SOCIAL_INTERVAL_MS);
        const deadline = Math.min(...group.map(row => fromSql(row.closing_at)).filter(Number.isFinite));
        if (at.getTime() >= dayEnd) throw new AutomationError("No 20-minute publishing slot remains in today's Colombo calendar day.");
        if (Number.isFinite(deadline) && at.getTime() >= deadline) throw new AutomationError(`Tender ${group[0].source_id} closes before its 20-minute publishing slot.`);
        return { group, at };
      });

      for (const { group, at } of changes) {
        for (const row of group) {
          await execute("UPDATE social_post_targets SET scheduled_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [sqlTime(at), row.id]);
          await audit(row.id, "DAILY_CADENCE_RESCHEDULED", who, {
            sourceId: row.source_id, platform: row.platform, previousScheduledAt: row.scheduled_at,
            scheduledAt: at.toISOString(), intervalMinutes: DAILY_SOCIAL_INTERVAL_MS / 60_000,
          });
        }
      }
    }

    await execute("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)", [markerKey, date]);
  }

  // ---------------------------------------------------------------- reads

  static async list(filter: { tab?: string; platform?: string; sourceIds?: string[]; limit?: number }) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.tab) {
      const statuses = TABS[filter.tab];
      if (!statuses) throw new AutomationError(`Unknown tab. Use one of: ${Object.keys(TABS).join(", ")}.`);
      where.push(`spt.status IN (${statuses.map(() => "?").join(",")})`);
      params.push(...statuses);
    }
    if (filter.platform) {
      if (!isPlatform(filter.platform)) throw new AutomationError("platform must be facebook, instagram or tiktok.");
      where.push("spt.platform = ?");
      params.push(filter.platform);
    }
    if (filter.sourceIds) {
      if (filter.sourceIds.length === 0) return [];
      if (filter.sourceIds.length > 500 || filter.sourceIds.some((id) => !/^\d{1,12}$/.test(id))) throw new AutomationError("source_ids must be up to 500 numeric notice ids.");
      where.push(`spt.source_id IN (${filter.sourceIds.map(() => "?").join(",")})`);
      params.push(...filter.sourceIds);
    }
    const order = filter.tab === "scheduled" ? "spt.scheduled_at ASC, spt.id ASC"
      : filter.tab === "published" ? "spt.published_at DESC, spt.id DESC" : "spt.updated_at DESC, spt.id DESC";
    const limit = Math.min(Math.max(Number(filter.limit) || 200, 1), 500);
    const rows = await queryAll<any>(
      `SELECT spt.*, t.title, t.reference, t.buyer, t.category, t.district, t.closing_at, t.tender_url,
              mp.status AS post_status, mp.active_version_id, pv.version_number, pv.headline, pv.caption, pv.hashtags, pv.call_to_action,
              gp.file_url AS poster_url
       FROM social_post_targets spt
       LEFT JOIN tenders t ON t.source_id = spt.source_id
       LEFT JOIN marketing_posts mp ON mp.id = spt.post_id
       LEFT JOIN post_versions pv ON pv.id = mp.active_version_id
       LEFT JOIN generated_posters gp ON gp.id = pv.generated_poster_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY ${order} LIMIT ?`,
      [...params, limit],
    );
    return rows.map((row) => (row.active_version_id ? { ...row, ...enforceTenderHubBranding(row, row.tender_url) } : row));
  }

  static async summary() {
    const counts = await queryAll<{ status: TargetStatus; platform: Platform; total: number }>(
      "SELECT status, platform, COUNT(*) AS total FROM social_post_targets GROUP BY status, platform");
    const tabs: Record<string, number> = Object.fromEntries(Object.keys(TABS).map((tab) => [tab, 0]));
    const byPlatform: Record<string, Record<string, number>> = { facebook: {}, instagram: {}, tiktok: {} };
    for (const row of counts) {
      for (const [tab, statuses] of Object.entries(TABS)) if (statuses.includes(row.status)) tabs[tab] += row.total;
      byPlatform[row.platform][row.status] = row.total;
    }
    // Provider-paused Instagram posts are intentionally queued, not worker failures.
    const instagramPause = await SocialAccounts.providerPause("instagram");
    const overdue = (await queryOne<{ total: number }>(
      `SELECT COUNT(*) AS total FROM social_post_targets WHERE status IN ('approved','scheduled') AND COALESCE(next_attempt_at, scheduled_at) <= ? ${instagramPause ? "AND platform != 'instagram'" : ""}`,
      [sqlTime(new Date(Date.now() - 5 * 60 * 1000))]))?.total || 0;
    const lastRun = await queryOne<{ value: string }>("SELECT value FROM settings WHERE key = 'social_worker_last_run'");
    const dailyRun = await queryOne<{ value: string }>("SELECT value FROM settings WHERE key = 'social_daily_last_run'");
    return { tabs, byPlatform, overdue, lastWorkerRun: lastRun ? JSON.parse(lastRun.value) : null,
      lastDailyRun: dailyRun ? JSON.parse(dailyRun.value) : null };
  }

  // ------------------------------------------------------------- decisions

  /**
   * Admin decision for one of today's tenders: Skip, or Enable Automation with
   * an independent choice per platform (off / hold / publish now / schedule).
   */
  static async decide(sourceId: string, body: any, actor: string) {
    if (!/^\d{1,12}$/.test(sourceId)) throw new AutomationError("Invalid TenderHub notice id.", 400);
    const who = actorName(actor);

    if (body?.action === "skip") {
      // Skipping never needs the tender to be public; cache it when it is.
      const cached = await TenderAdapter.refreshFromTenderHub(sourceId).catch(() => null);
      for (const platform of PLATFORMS) {
        const target = await this.ensureTarget(sourceId, platform, who, cached?.id ?? null, null);
        if (LOCKED.includes(target.status)) continue;
        await execute(
          `UPDATE social_post_targets SET status = 'skipped', automation_enabled = 0, schedule_mode = NULL, scheduled_at = NULL,
             next_attempt_at = NULL, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?`,
          [who, target.id, target.status]);
        await audit(target.id, "SKIPPED", who, { sourceId, platform, previous: target.status });
      }
      return this.list({ sourceIds: [sourceId] });
    }

    if (body?.action !== "enable") throw new AutomationError("action must be enable or skip.");
    const choices = new Map<Platform, PlatformChoice>();
    for (const platform of PLATFORMS) {
      const input = body?.platforms?.[platform] ?? {};
      const enabled = input.enabled === true;
      const mode = enabled ? (input.mode ?? "hold") : "hold";
      if (!["now", "schedule", "hold"].includes(mode)) throw new AutomationError(`${platformLabel(platform)}: mode must be now, schedule or hold.`);
      choices.set(platform, { enabled, mode, at: enabled && mode === "schedule" ? parseScheduleTime(input.scheduled_at) : null });
    }
    if (![...choices.values()].some((choice) => choice.enabled)) throw new AutomationError("Enable at least one platform, or choose Skip.");
    for (const [platform, choice] of choices) {
      if (choice.enabled && choice.mode !== "hold") await this.requireConnected(platform, choice.mode === "now");
    }

    const prepared = await this.prepare(sourceId);
    for (const [platform, choice] of choices) {
      if (choice.at && choice.at.getTime() >= prepared.deadline) {
        throw new AutomationError(`${platformLabel(platform)}: the scheduled time is after the tender closes.`);
      }
    }

    let wake = false;
    for (const [platform, choice] of choices) {
      const target = await this.ensureTarget(sourceId, platform, who, prepared.tenderId, prepared.postId);
      if (LOCKED.includes(target.status)) continue;
      const next: TargetStatus = !choice.enabled ? "disabled" : choice.mode === "now" ? "approved" : choice.mode === "schedule" ? "scheduled" : "pending";
      await this.transition(target, next, who, {
        at: choice.mode === "now" ? new Date() : choice.at,
        mode: choice.enabled && choice.mode !== "hold" ? choice.mode : null,
        tenderId: prepared.tenderId,
        postId: prepared.postId,
      });
      wake ||= next === "approved";
    }
    if (wake) this.wake();
    return this.list({ sourceIds: [sourceId] });
  }

  /** Per-post actions from the management tabs. */
  static async act(targetId: number, action: string, body: any, actor: string) {
    const who = actorName(actor);
    const target = await this.target(targetId);
    if (!target) throw new AutomationError("Post not found.", 404);
    if (LOCKED.includes(target.status)) {
      throw new AutomationError(target.status === "published"
        ? "This post is already published. It cannot be changed or published again from here."
        : "This post is being published right now. Wait for the result.", 409);
    }

    switch (action) {
      case "enable": {
        if (!["disabled", "skipped", "cancelled"].includes(target.status)) throw new AutomationError("Automation is already enabled for this post.", 409);
        const prepared = await this.prepare(target.source_id);
        await this.transition(target, "pending", who, { at: null, mode: null, tenderId: prepared.tenderId, postId: prepared.postId });
        break;
      }
      case "disable":
        await this.transition(target, "disabled", who, { at: null, mode: null });
        break;
      case "publish-now": {
        await this.requireConnected(target.platform, true);
        const prepared = await this.prepare(target.source_id);
        await this.transition(target, "approved", who, { at: new Date(), mode: "now", tenderId: prepared.tenderId, postId: prepared.postId, resetAttempts: true });
        this.wake();
        break;
      }
      case "schedule": {
        await this.requireConnected(target.platform);
        const at = parseScheduleTime(body?.scheduled_at);
        const prepared = await this.prepare(target.source_id);
        if (at.getTime() >= prepared.deadline) throw new AutomationError("The scheduled time is after the tender closes.");
        await this.transition(target, "scheduled", who, { at, mode: "schedule", tenderId: prepared.tenderId, postId: prepared.postId, resetAttempts: true });
        break;
      }
      case "cancel":
        if (!["pending", "approved", "scheduled"].includes(target.status)) throw new AutomationError("Only pending, approved or scheduled posts can be cancelled.", 409);
        await this.transition(target, "cancelled", who, { at: null, mode: null });
        break;
      case "retry": {
        if (target.status !== "failed") throw new AutomationError("Only failed posts can be retried.", 409);
        await this.requireConnected(target.platform, true);
        const prepared = await this.prepare(target.source_id);
        await this.transition(target, "approved", who, { at: new Date(), mode: "now", tenderId: prepared.tenderId, postId: prepared.postId, resetAttempts: true });
        this.wake();
        break;
      }
      default:
        throw new AutomationError("Unknown action.", 404);
    }
    return this.list({ sourceIds: [target.source_id] }).then((rows) => rows.find((row) => row.id === targetId));
  }

  /** Reconcile both platforms with today's authoritative collection, including late arrivals. */
  static dailyAutoPublishFacebook(actor = "SYSTEM_DAILY_SOCIAL") {
    // An HTTP timeout only stops the cron client waiting. Share the in-flight
    // discovery so later ticks cannot accumulate duplicate planning work.
    if (this.dailyRun) return this.dailyRun;
    this.dailyRun = this.discoverDay(actor).finally(() => { this.dailyRun = null; });
    return this.dailyRun;
  }

  private static async discoverDay(actor: string) {
    const today = colomboDay();
    try {
      const rows = await TenderAdapter.fetchCollectedTenders(today);
      const sourceIds = rows.filter(row => row.promotable).map(row => String(row.id));
      // Account authorization is required only when there is real work. A day
      // with no collected/promotable tenders is a successful empty run and must
      // not open a new automation incident every minute.
      const available: Platform[] = [];
      const platformErrors: Partial<Record<Platform, string>> = {};
      if (sourceIds.length) {
        for (const platform of ["facebook", "instagram"] as Platform[]) {
          try { await this.requireConnected(platform); available.push(platform); }
          catch (error) { platformErrors[platform] = (error as Error).message; }
        }
      }
      const result = available.length
        ? await this.bulkEnableAll(available, sourceIds, today, actor, true)
        : { date: today, platforms: {}, scheduled: 0, alreadyPublished: 0, failed: 0 };
      const report = { ...result, discovered: rows.length, platformErrors,
        blocked: rows.filter(row => !row.promotable).map(row => ({ source_id: row.id, reason: row.blocker })), checked_at: new Date().toISOString() };
      await execute("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('social_daily_last_run', ?, CURRENT_TIMESTAMP)", [JSON.stringify(report)]);
      return report;
    } catch (error) {
      await execute("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('social_daily_last_run', ?, CURRENT_TIMESTAMP)", [JSON.stringify({ date: today, checked_at: new Date().toISOString(), error: (error as Error).message })]);
      throw error;
    }
  }

  /**
   * The legacy "Approve & Publish" button: publishes through this same queue
   * (Facebook target, Publish Now) and waits for the worker's real result.
   */
  static async publishPostNow(postId: number, actor: string) {
    const post = await queryOne<any>(
      "SELECT mp.id, t.source_id FROM marketing_posts mp JOIN tenders t ON t.id = mp.tender_id WHERE mp.id = ? AND mp.status != 'DELETED'", [postId]);
    if (!post) throw new AutomationError("Post not found", 404);
    await this.requireConnected("facebook");
    const who = actorName(actor);
    const prepared = await this.prepare(post.source_id);
    const target = await this.ensureTarget(post.source_id, "facebook", who, prepared.tenderId, prepared.postId);
    if (target.status === "published") return { success: true, publishedUrl: target.post_url, fbPostId: target.external_post_id };
    if (LOCKED.includes(target.status)) throw new AutomationError("This post is being published right now.", 409);
    await this.transition(target, "approved", who, { at: new Date(), mode: "now", tenderId: prepared.tenderId, postId: prepared.postId, resetAttempts: true });
    await this.runDue({ targetId: target.id });
    const result = (await this.target(target.id))!;
    return result.status === "published"
      ? { success: true, publishedUrl: result.post_url, fbPostId: result.external_post_id }
      : { success: false, error: result.last_error || `Not published (status: ${result.status}).` };
  }

  // --------------------------------------------------------------- preview

  /**
   * What each platform would receive for this tender: the real artwork and the
   * branded text, formatted exactly as the worker sends it. With `generate`,
   * a missing draft is created from the live tender (artwork + caption only;
   * nothing is published and no automation is enabled).
   */
  static async preview(sourceId: string, generate: boolean) {
    if (!/^\d{1,12}$/.test(sourceId)) throw new AutomationError("Invalid TenderHub notice id.", 400);
    const load = () => queryOne<any>(
      `SELECT mp.id AS post_id, mp.status AS post_status, pv.version_number, pv.headline, pv.caption, pv.hashtags, pv.call_to_action,
              gp.file_url AS poster_url, t.title, t.tender_url
       FROM tenders t
       JOIN marketing_posts mp ON mp.tender_id = t.id AND mp.status != 'DELETED'
       JOIN post_versions pv ON pv.id = mp.active_version_id
       LEFT JOIN generated_posters gp ON gp.id = pv.generated_poster_id
       WHERE t.source_id = ? ORDER BY mp.id DESC LIMIT 1`, [sourceId]);
    let draft = await load();
    if (generate) {
      if (draft) {
        if (["PUBLISHED", "PUBLISHING"].includes(draft.post_status)) {
          throw new AutomationError("Published or publishing poster history cannot be replaced.", 409);
        }
        const live = await TenderAdapter.refreshFromTenderHub(sourceId);
        if (!live) throw new AutomationError("This tender is not publicly published on TenderHub, so it cannot be promoted.", 409);
        const deadline = fromSql(live.notice.closing_at);
        if (!Number.isFinite(deadline) || deadline <= Date.now()) {
          throw new AutomationError("This tender has closed or has no confirmed closing date. It cannot be promoted.", 409);
        }
        await ensureCurrentPoster(draft.post_id, true);
      } else {
        await this.prepare(sourceId);
      }
      draft = await load();
    }
    if (!draft) {
      return { available: false, reason: "No post has been prepared for this tender yet. Generate the preview to create its artwork and caption from the tender." };
    }
    const branded = enforceTenderHubBranding(draft, draft.tender_url);
    const accounts = await SocialAccounts.status() as Record<string, { connected: boolean; account_name: string | null; username: string | null }>;
    return {
      available: true,
      post_id: draft.post_id,
      post_status: draft.post_status,
      version_number: draft.version_number,
      poster_url: draft.poster_url,
      tender_url: draft.tender_url,
      headline: branded.headline,
      platforms: platformText(branded),
      accounts: Object.fromEntries(PLATFORMS.map((p) => [p, {
        connected: accounts[p]?.connected ?? false, name: accounts[p]?.account_name ?? null, username: accounts[p]?.username ?? null,
      }])),
    };
  }

  // ---------------------------------------------------------------- worker

  /** Start a worker pass in the background (Publish Now / Retry). */
  static wake(): void {
    void this.runDue().catch((error) => console.error("[SocialAutomation] Worker pass failed:", (error as Error).message));
  }

  /** One worker pass. Passes are serialised: a post is never claimed twice. */
  static runDue(options: { limit?: number; targetId?: number; platform?: "facebook" | "instagram" } = {}): Promise<WorkerReport> {
    const run = this.chain.then(() => this.pass(options));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * platform splits the pass for the separate automation containers:
   * "instagram" publishes Instagram only; "facebook" publishes every other
   * network (Facebook, and TikTok when connected). Without it, every platform
   * is published as before. Passes stay serialised inside this one engine.
   */
  private static async pass({ limit = 10, targetId, platform }: { limit?: number; targetId?: number; platform?: "facebook" | "instagram" }): Promise<WorkerReport> {
    const report: WorkerReport = { startedAt: new Date().toISOString(), claimed: 0, published: 0, failed: 0, retrying: 0, awaitingConfirmation: 0, results: [] };
    await this.reconcileTikTok(report);
    await this.closeInterrupted(report);

    const now = sqlTime();
    const instagramPause = await SocialAccounts.providerPause("instagram");
    if (instagramPause) await this.expirePausedInstagram("SYSTEM_WORKER");
    type DueRow = { id: number; source_id: string; platform: Platform; status: TargetStatus };
    const dueQuery = (platformFilter: string, max: number) => queryAll<DueRow>(
      `SELECT id, source_id, platform, status FROM social_post_targets
       WHERE status IN ('approved','scheduled') AND COALESCE(next_attempt_at, scheduled_at) <= ? ${targetId ? "AND id = ?" : ""} ${platformFilter}
       ORDER BY COALESCE(next_attempt_at, scheduled_at), source_id, id LIMIT ?`,
      targetId ? [now, targetId, max] : [now, max]);
    // Instagram is selected separately (at most one per pass) so an overdue
    // Instagram backlog can neither burst into Meta nor starve Facebook.
    const others = platform === "instagram" ? [] : await dueQuery("AND platform != 'instagram'", limit);
    const instagram = instagramPause || platform === "facebook" ? [] : await dueQuery("AND platform = 'instagram'", targetId ? limit : 1);
    const due = [...others, ...instagram];
    let instagramClaims = 0;
    // Include a due sibling even when the batch boundary falls between the pair.
    if (!targetId && due.length) {
      const siblings = await queryAll<{ id: number; source_id: string; platform: Platform; status: TargetStatus }>(
        `SELECT id, source_id, platform, status FROM social_post_targets WHERE source_id IN (${due.map(() => '?').join(',')})
         AND status IN ('approved','scheduled') AND COALESCE(next_attempt_at, scheduled_at) <= ? ${instagramPause ? "AND platform != 'instagram'" : ""}
         ${platform === "instagram" ? "AND platform = 'instagram'" : platform === "facebook" ? "AND platform != 'instagram'" : ""}`, [...due.map(r => r.source_id), now]);
      for (const sibling of siblings) if (!due.some(r => r.id === sibling.id)) due.push(sibling);
    }
    for (const sourceId of new Set(due.map(row => row.source_id))) {
      const claimed: typeof due = [];
      for (const row of due.filter(row => row.source_id === sourceId)) {
        // Another target in this batch may have just tripped Meta's account-level breaker.
        if (row.platform === "instagram" && await SocialAccounts.providerPause("instagram")) continue;
        if (row.platform === "instagram" && !targetId && instagramClaims >= MAX_INSTAGRAM_CLAIMS_PER_PASS) continue;
        const claim = await execute(
        `UPDATE social_post_targets SET status = 'publishing', claimed_at = ?, attempt_count = attempt_count + 1, remote_publish_id = NULL,
           updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?`, [now, row.id, row.status]);
        if (!claim.changes) continue;
        report.claimed++;
        if (row.platform === "instagram") instagramClaims++;
        claimed.push(row);
      }
      // One platform's network/processing time must not postpone the other.
      const outcomes = await Promise.allSettled(claimed.map(row => this.publishOne(row.id, row.status, report)));
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    }

    report.finishedAt = new Date().toISOString();
    const { results, ...stored } = report;
    await execute("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('social_worker_last_run', ?, CURRENT_TIMESTAMP)",
      [JSON.stringify({ ...stored, results: results.slice(0, 20) })]);
    return report;
  }

  private static async publishOne(targetId: number, previous: TargetStatus, report: WorkerReport): Promise<void> {
    const target = (await this.target(targetId))!;
    try {
      if (target.collection_day && target.collection_day !== colomboDay()) {
        throw new PlatformError("The collection day's publishing window ended. This tender was not reposted on a later day.");
      }
      if (!(await SocialAccounts.publishingEnabled(target.platform))) throw new PlatformError(`${platformLabel(target.platform)} publishing is disabled.`, false);
      const content = await this.content(target);
      if (target.collection_day && target.collection_day !== colomboDay()) throw new PlatformError("The collection day's publishing window ended during preparation.");
      if (target.platform === "facebook") {
        let creds = await SocialAccounts.facebookCredentials();
        let result: Awaited<ReturnType<typeof FacebookApi.publishPhoto>>;
        try {
          result = await FacebookApi.publishPhoto(creds.pageId, creds.pageToken, content.texts.facebook.text, content.filePath);
        } catch (error) {
          // Meta rejected the request before creating a post, so one retry with
          // a freshly derived Page token is safe and cannot duplicate content.
          if (error instanceof PlatformError && error.authInvalid && creds.source === "oauth") {
            try {
              creds = await SocialAccounts.recoverFacebookCredentials(creds.pageId);
              result = await FacebookApi.publishPhoto(creds.pageId, creds.pageToken, content.texts.facebook.text, content.filePath);
            } catch (recoveryError) {
              const finalError = recoveryError instanceof PlatformError ? recoveryError : error;
              (finalError as PlatformError & { credentialSource?: string }).credentialSource = "oauth";
              throw finalError;
            }
          } else {
            if (error instanceof PlatformError) (error as PlatformError & { credentialSource?: string }).credentialSource = creds.source;
            throw error;
          }
        }
        await this.markPublished(target, content.versionId, result.postId, result.permalink || `https://www.facebook.com/${result.postId}`,
          { pageId: creds.pageId, photoId: result.photoId, source: creds.source });
        report.published++;
        report.results.push({ targetId, platform: "facebook", outcome: "published", detail: result.postId });
      } else if (target.platform === "instagram") {
        let creds = await SocialAccounts.instagramCredentials();
        let result: Awaited<ReturnType<typeof InstagramApi.publishPhoto>>;
        try {
          result = await InstagramApi.publishPhoto(creds.userId, creds.token,
            `${CONFIG.SOCIAL_MEDIA_PUBLIC_BASE}/${path.basename(content.filePath)}`, content.texts.instagram.text, 2000, creds.authMode);
        } catch (error) {
          if (error instanceof PlatformError && error.authInvalid && creds.source === "oauth" && creds.authMode === "facebook_login") {
            try {
              creds = await SocialAccounts.recoverInstagramCredentials();
              result = await InstagramApi.publishPhoto(creds.userId, creds.token,
                `${CONFIG.SOCIAL_MEDIA_PUBLIC_BASE}/${path.basename(content.filePath)}`, content.texts.instagram.text, 2000, creds.authMode);
            } catch (recoveryError) {
              const finalError = recoveryError instanceof PlatformError ? recoveryError : error;
              (finalError as PlatformError & { credentialSource?: string }).credentialSource = "oauth";
              throw finalError;
            }
          } else {
            if (error instanceof PlatformError) (error as PlatformError & { credentialSource?: string }).credentialSource = creds.source;
            throw error;
          }
        }
        await this.markPublished(target, content.versionId, result.mediaId, result.permalink, { igUserId: creds.userId, username: creds.username });
        report.published++;
        report.results.push({ targetId, platform: "instagram", outcome: "published", detail: result.mediaId });
      } else {
        const creds = await SocialAccounts.tiktokToken();
        if (!creds.privacyLevel) throw new PlatformError("Choose a TikTok privacy level in Connections before posting.");
        const options = (await TikTokApi.creatorInfo(creds.accessToken)).privacy_level_options || [];
        if (!options.includes(creds.privacyLevel)) {
          throw new PlatformError(`TikTok no longer offers privacy level ${creds.privacyLevel} for this account (offered: ${options.join(", ") || "none"}).`);
        }
        const publishId = await TikTokApi.initPhotoPost(creds.accessToken, {
          title: content.texts.tiktok.title,
          description: content.texts.tiktok.text,
          privacyLevel: creds.privacyLevel,
          imageUrls: [`${CONFIG.SOCIAL_MEDIA_PUBLIC_BASE}/${path.basename(content.filePath)}`],
        });
        await execute("UPDATE social_post_targets SET remote_publish_id = ?, published_version_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          [publishId, content.versionId, targetId]);
        await audit(targetId, "TIKTOK_SUBMITTED", "SYSTEM_WORKER", { publishId });
        // TikTok processes asynchronously; check once now, later passes confirm.
        // From here on the post exists on TikTok's side: never resubmit it.
        const submitted = (await this.target(targetId))!;
        try {
          await this.confirmTikTok(submitted, creds.accessToken, creds.username, report);
        } catch (error) {
          if (error instanceof PlatformError && error.retryable) report.awaitingConfirmation++;
          else await this.fail(submitted, (error as Error).message, report);
        }
      }
    } catch (error) {
      await this.markFailure(target, previous, error, report);
    }
  }

  /** The real content to post, re-validated against TenderHub at publish time. */
  private static async content(target: any) {
    if (!target.post_id) throw new PlatformError("No post content exists for this tender. Enable automation again to generate it.");
    const live = await TenderAdapter.refreshFromTenderHub(target.source_id).catch((error) => {
      throw new PlatformError((error as Error).message, true);
    });
    if (!live) throw new PlatformError("This tender is no longer publicly published on TenderHub. Nothing was posted.");
    const deadline = fromSql(live.notice.closing_at);
    if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new PlatformError("The tender has closed. Expired tenders are never promoted.");

    await ensureCurrentPoster(target.post_id);
    const post = await queryOne<any>(
      `SELECT mp.status, mp.active_version_id, pv.headline, pv.caption, pv.hashtags, pv.call_to_action, gp.file_path, t.tender_url
       FROM marketing_posts mp
       JOIN post_versions pv ON pv.id = mp.active_version_id
       LEFT JOIN generated_posters gp ON gp.id = pv.generated_poster_id
       JOIN tenders t ON t.id = mp.tender_id
       WHERE mp.id = ? AND mp.status != 'DELETED'`, [target.post_id]);
    if (!post) throw new PlatformError("The post draft was deleted. Nothing was posted.");
    if (!post.file_path || !fs.existsSync(post.file_path)) throw new PlatformError("The post artwork is missing. Regenerate the poster, then retry.");

    // Permanent TenderHub-only branding gate, applied immediately before posting.
    const branded = enforceTenderHubBranding(post, post.tender_url);
    await execute("UPDATE post_versions SET headline = ?, caption = ?, hashtags = ?, call_to_action = ? WHERE id = ?",
      [branded.headline, branded.caption, branded.hashtags, branded.call_to_action, post.active_version_id]);
    return {
      versionId: Number(post.active_version_id),
      texts: platformText(branded),
      filePath: String(post.file_path),
    };
  }

  private static async confirmTikTok(target: any, accessToken: string, username: string | null, report: WorkerReport): Promise<void> {
    const status = await TikTokApi.fetchStatus(accessToken, target.remote_publish_id);
    if (status.status === "PUBLISH_COMPLETE") {
      const postId = status.publicaly_available_post_id?.[0];
      const url = postId && username ? `https://www.tiktok.com/@${username}/photo/${postId}` : null;
      await this.markPublished(target, target.published_version_id, postId ? String(postId) : target.remote_publish_id, url,
        { publishId: target.remote_publish_id, publicPostId: postId ?? null });
      report.published++;
      report.results.push({ targetId: target.id, platform: "tiktok", outcome: "published", detail: String(postId ?? target.remote_publish_id) });
    } else if (status.status === "FAILED") {
      throw new PlatformError(`TikTok rejected the post: ${status.fail_reason || "no reason given"}.`);
    } else if (Date.now() - fromSql(target.claimed_at) > TIKTOK_CONFIRM_MS) {
      throw new PlatformError(`TikTok did not confirm the post within 2 hours (last status ${status.status}). Check the TikTok account before retrying.`);
    } else {
      report.awaitingConfirmation++;
      report.results.push({ targetId: target.id, platform: "tiktok", outcome: "awaiting_confirmation", detail: status.status });
    }
  }

  /** TikTok posts submitted in an earlier pass: ask TikTok for the outcome. */
  private static async reconcileTikTok(report: WorkerReport): Promise<void> {
    const pending = await queryAll<any>("SELECT * FROM social_post_targets WHERE status = 'publishing' AND platform = 'tiktok' AND remote_publish_id IS NOT NULL");
    if (pending.length === 0) return;
    let creds: Awaited<ReturnType<typeof SocialAccounts.tiktokToken>> | null = null;
    try { creds = await SocialAccounts.tiktokToken(); } catch { /* handled per row below */ }
    for (const target of pending) {
      try {
        if (!creds) throw new PlatformError("TikTok connection unavailable while confirming the post.", true);
        await this.confirmTikTok(target, creds.accessToken, creds.username, report);
      } catch (error) {
        const transient = error instanceof PlatformError && error.retryable;
        if (transient && Date.now() - fromSql(target.claimed_at) <= TIKTOK_CONFIRM_MS) {
          report.awaitingConfirmation++;
          continue;
        }
        // Never resubmit: the post may already exist on TikTok.
        await this.fail(target, (error as Error).message, report);
      }
    }
  }

  /** A claim older than any request timeout means the process stopped mid-publish. */
  private static async closeInterrupted(report: WorkerReport): Promise<void> {
    const stale = await queryAll<any>(
      "SELECT * FROM social_post_targets WHERE status = 'publishing' AND remote_publish_id IS NULL AND claimed_at <= ?",
      [sqlTime(new Date(Date.now() - STALE_CLAIM_MS))]);
    for (const target of stale) {
      await this.fail(target, `Publishing was interrupted before ${platformLabel(target.platform)} confirmed the result. `
        + `The post may or may not exist — check the ${platformLabel(target.platform)} account before retrying.`, report);
    }
  }

  /**
   * Daily posts are never reposted on a later day. While Meta's restriction
   * holds the Instagram queue, a past day's queued post can no longer publish:
   * close it honestly instead of leaving it in Scheduled indefinitely.
   */
  private static async expirePausedInstagram(who: string): Promise<number> {
    const stale = await queryAll<{ id: number; source_id: string; status: TargetStatus; collection_day: string }>(
      `SELECT id, source_id, status, collection_day FROM social_post_targets
       WHERE platform = 'instagram' AND status IN ('approved','scheduled') AND collection_day IS NOT NULL AND collection_day < ?`,
      [colomboDay()]);
    for (const row of stale) {
      const result = await execute(
        `UPDATE social_post_targets SET status = 'cancelled', automation_enabled = 0, next_attempt_at = NULL, last_error = ?,
           updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?`,
        [`The ${row.collection_day} publishing day ended while Instagram publishing was paused by Meta. This tender was not reposted on a later day.`,
          row.id, row.status]);
      if (result.changes) await audit(row.id, "INSTAGRAM_PAUSED_DAY_EXPIRED", who, { sourceId: row.source_id, collectionDay: row.collection_day, previous: row.status });
    }
    return stale.length;
  }

  /**
   * Staff resume after Meta lifts a restriction. Runs inside the worker chain so
   * no pass can claim the queue mid-change: past days are closed, then the
   * remaining queue is spread on the 20-minute cadence starting now instead of
   * releasing every overdue post at once (which re-triggers the restriction).
   */
  static resumeInstagram(actor: string) {
    const run = this.chain.then(async () => {
      const who = actorName(actor);
      // Validates the connection first; nothing in the queue changes if it throws.
      await SocialAccounts.resumeInstagramPublishing(who);
      const expired = await this.expirePausedInstagram(who);
      const queue = await queryAll<any>(
        `SELECT spt.id, spt.source_id, spt.status, spt.scheduled_at, spt.next_attempt_at, spt.collection_day, t.closing_at
         FROM social_post_targets spt LEFT JOIN tenders t ON t.id = spt.tender_id
         WHERE spt.platform = 'instagram' AND spt.status IN ('approved','scheduled')
         ORDER BY COALESCE(spt.next_attempt_at, spt.scheduled_at), spt.source_id, spt.id`);
      const now = Math.floor(Date.now() / 1000) * 1000;
      let cursor = now;
      let rescheduled = 0;
      let dropped = 0;
      for (const row of queue) {
        const due = fromSql(row.next_attempt_at || row.scheduled_at);
        const at = Math.max(Number.isFinite(due) ? due : now, cursor);
        const closing = fromSql(row.closing_at);
        const reason = row.collection_day && at >= colomboDayEnd()
          ? "No 20-minute Instagram slot remained in today's Colombo calendar day after publishing resumed."
          : Number.isFinite(closing) && at >= closing ? "The tender closes before its paced Instagram slot after publishing resumed." : null;
        if (reason) {
          const result = await execute(
            `UPDATE social_post_targets SET status = 'cancelled', automation_enabled = 0, next_attempt_at = NULL, last_error = ?,
               updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?`, [reason, row.id, row.status]);
          if (result.changes) { dropped++; await audit(row.id, "INSTAGRAM_RESUME_SLOT_UNAVAILABLE", who, { sourceId: row.source_id, reason }); }
          continue;
        }
        if (at !== due || row.next_attempt_at) {
          const result = await execute(
            `UPDATE social_post_targets SET scheduled_at = ?, next_attempt_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?`,
            [sqlTime(new Date(at)), row.id, row.status]);
          if (result.changes) {
            rescheduled++;
            await audit(row.id, "INSTAGRAM_RESUME_PACED", who, { sourceId: row.source_id, previousScheduledAt: row.scheduled_at, scheduledAt: new Date(at).toISOString() });
          }
        }
        cursor = at + DAILY_SOCIAL_INTERVAL_MS;
      }
      return { expired, rescheduled, dropped, queued: queue.length - dropped };
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private static async markPublished(target: any, versionId: number | null, externalId: string, url: string | null, detail: Record<string, unknown>) {
    const now = sqlTime();
    await execute(
      `UPDATE social_post_targets SET status = 'published', published_at = ?, external_post_id = ?, post_url = ?, published_version_id = ?,
         next_attempt_at = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [now, externalId, url, versionId, target.id]);
    await execute("UPDATE social_accounts SET last_publish_at = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE platform = ?", [now, target.platform]);
    if (target.platform !== "instagram") await SocialAccounts.clearProviderPause(target.platform);
    await this.record(target, versionId, "SUCCESS", { externalId, url, error: null });
    if (target.post_id) {
      await execute("UPDATE marketing_posts SET status = 'PUBLISHED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'PUBLISHED'", [target.post_id]);
    }
    await audit(target.id, `${target.platform.toUpperCase()}_PUBLISHED`, "SYSTEM_WORKER", { externalId, url, ...detail });
  }

  private static async markFailure(target: any, previous: TargetStatus, error: unknown, report: WorkerReport) {
    const pe = error instanceof PlatformError ? error : new PlatformError((error as Error)?.message || String(error));
    const metaError = pe.diagnostic?.meta_error as Record<string, unknown> | undefined;
    const instagramActivityRestricted = target.platform === "instagram"
      && ((Number(metaError?.code) === 4 && Number(metaError?.error_subcode) === 2207051)
        || /(?:code\s*4\s*\/\s*2207051|activity restriction|restrict certain activity)/i.test(pe.message));

    // Meta's activity restriction is account-level and does not mean the OAuth
    // token is broken. Keep the connection and queued work intact until staff resume.
    if (instagramActivityRestricted) {
      const pause = await SocialAccounts.pauseInstagramActivity(pe.message);
      await execute(
        `UPDATE social_post_targets SET status = ?, next_attempt_at = ?, attempt_count = MAX(attempt_count - 1, 0),
          last_error = ?, last_error_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [previous, null, pause.reason.slice(0, 2000), sqlTime(), target.id],
      );
      await audit(target.id, "INSTAGRAM_PUBLISHING_PAUSED", "SYSTEM_WORKER", { reason: pause.reason });
      report.results.push({ targetId: target.id, platform: target.platform, outcome: "provider_paused", detail: pause.reason });
      return;
    }
    if (pe.authInvalid) {
      await SocialAccounts.recordError(target.platform, pe.message, true);
      const credentialSource = (pe as PlatformError & { credentialSource?: string }).credentialSource;
      const canFailOver = credentialSource === "oauth" && SocialAccounts.hasEnvironmentFallback(target.platform);
      await execute("UPDATE social_post_targets SET retry_after_reconnect = ? WHERE id = ?", [canFailOver ? 0 : 1, target.id]);
      // The failed request used the OAuth credential. Once the row is marked
      // error, the next attempt resolves the CI-managed continuity credential.
      if (canFailOver && Number(target.attempt_count || 1) < MAX_ATTEMPTS) {
        const next = new Date(Date.now() + 60_000);
        await execute(
          `UPDATE social_post_targets SET status = ?, next_attempt_at = ?, last_error = ?, last_error_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [previous, sqlTime(next), `${pe.message} — secure server credential failover at ${next.toISOString()}`, sqlTime(), target.id]);
        await audit(target.id, "SOCIAL_CREDENTIAL_FAILOVER_SCHEDULED", "SYSTEM_WORKER", { platform: target.platform, next: next.toISOString() });
        report.retrying++;
        report.results.push({ targetId: target.id, platform: target.platform, outcome: "credential_failover_scheduled", detail: pe.message });
        return;
      }
    }
    const attempts = Number(target.attempt_count || 1);
    if (pe.retryable && attempts < MAX_ATTEMPTS) {
      if (target.collection_day && target.collection_day !== colomboDay()) {
        await this.fail(target, `${pe.message} The collection day's retry window ended.`, report);
        return;
      }
      const next = new Date(target.collection_day
        ? Math.min(Date.now() + 2 ** attempts * 60 * 1000, Math.max(Date.now(), colomboDayEnd() - 60_000))
        : Date.now() + 2 ** attempts * 60 * 1000);
      await execute(
        `UPDATE social_post_targets SET status = ?, next_attempt_at = ?, last_error = ?, last_error_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [previous, sqlTime(next), `${pe.message} — automatic retry ${attempts}/${MAX_ATTEMPTS - 1} at ${next.toISOString()}`, sqlTime(), target.id]);
      await audit(target.id, "PUBLISH_RETRY_SCHEDULED", "SYSTEM_WORKER", { error: pe.message, attempts, next: next.toISOString() });
      report.retrying++;
      report.results.push({ targetId: target.id, platform: target.platform, outcome: "retry_scheduled", detail: pe.message });
      return;
    }
    await this.fail(target, pe.message, report);
  }

  private static async fail(target: any, message: string, report: WorkerReport) {
    await execute(
      `UPDATE social_post_targets SET status = 'failed', next_attempt_at = NULL, last_error = ?, last_error_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [message.slice(0, 2000), sqlTime(), target.id]);
    await this.record(target, target.published_version_id ?? null, "FAILED", { externalId: null, url: null, error: message });
    await audit(target.id, "PUBLISH_FAILED", "SYSTEM_WORKER", { error: message });
    report.failed++;
    report.results.push({ targetId: target.id, platform: target.platform, outcome: "failed", detail: message });
  }

  /** One row per attempt in the publication history. */
  private static async record(target: any, versionId: number | null, status: string, outcome: { externalId: string | null; url: string | null; error: string | null }) {
    if (!target.post_id) return;
    const version = versionId ?? (await queryOne<any>("SELECT active_version_id FROM marketing_posts WHERE id = ?", [target.post_id]))?.active_version_id;
    if (!version) return;
    const account = target.platform === "facebook"
      ? await SocialAccounts.facebookCredentials().then((c) => c.pageId).catch(() => "unconnected")
      : (await SocialAccounts.row(target.platform))?.account_id || "unconnected";
    await execute(
      `INSERT INTO social_publications (post_id, version_id, approved_by, approved_at, channel, target_page_id, status, idempotency_key,
         fb_post_id, published_url, published_at, error_message, retry_count, target_id)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [target.post_id, version, target.updated_by || "SYSTEM_WORKER", ({ facebook: "facebook_page", instagram: "instagram_account", tiktok: "tiktok_account" } as Record<string, string>)[target.platform] ?? target.platform, account, status,
        `${target.platform}_t${target.id}_a${target.attempt_count}_${Date.now()}`, outcome.externalId, outcome.url,
        status === "SUCCESS" ? sqlTime() : null, outcome.error, Math.max(Number(target.attempt_count || 1) - 1, 0), target.id]);
  }

  // --------------------------------------------------------------- helpers

  private static target(id: number) {
    return queryOne<any>("SELECT * FROM social_post_targets WHERE id = ?", [id]);
  }

  private static async ensureTarget(sourceId: string, platform: Platform, who: string, tenderId: number | null, postId: number | null) {
    await execute(
      `INSERT OR IGNORE INTO social_post_targets (source_id, platform, tender_id, post_id, status, created_by, updated_by)
       VALUES (?, ?, ?, ?, 'disabled', ?, ?)`, [sourceId, platform, tenderId, postId, who, who]);
    if (tenderId || postId) {
      await execute(
        "UPDATE social_post_targets SET tender_id = COALESCE(?, tender_id), post_id = COALESCE(?, post_id) WHERE source_id = ? AND platform = ?",
        [tenderId, postId, sourceId, platform]);
    }
    return (await queryOne<any>("SELECT * FROM social_post_targets WHERE source_id = ? AND platform = ?", [sourceId, platform]))!;
  }

  /** Conditional on the status read, so a concurrent worker claim is never overwritten. */
  private static async transition(target: any, next: TargetStatus, who: string,
    opts: { at: Date | null; mode: string | null; tenderId?: number; postId?: number; resetAttempts?: boolean; collectionDay?: string }) {
    const enabled = ["pending", "approved", "scheduled"].includes(next) ? 1 : 0;
    const result = await execute(
      `UPDATE social_post_targets SET status = ?, automation_enabled = ?, schedule_mode = ?, scheduled_at = ?, next_attempt_at = NULL,
         tender_id = COALESCE(?, tender_id), post_id = COALESCE(?, post_id),
         attempt_count = CASE WHEN ? = 1 THEN 0 ELSE attempt_count END,
         last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END,
         retry_after_reconnect = 0, collection_day = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = ?`,
      [next, enabled, opts.mode, opts.at ? sqlTime(opts.at) : null, opts.tenderId ?? null, opts.postId ?? null,
        opts.resetAttempts ? 1 : 0, opts.resetAttempts ? 1 : 0, opts.collectionDay ?? null, who, target.id, target.status]);
    if (!result.changes) throw new AutomationError("This post changed while you were editing it. Reload and try again.", 409);
    await audit(target.id, `STATUS_${next.toUpperCase()}`, who, {
      platform: target.platform, sourceId: target.source_id, previous: target.status, scheduledAt: opts.at?.toISOString() ?? null,
    });
  }

  private static async requireConnected(platform: Platform, immediate = false): Promise<void> {
    // The worker never claims Instagram while Meta's restriction is active, so an
    // immediate post would sit in "Approved · publishing now" without publishing.
    if (immediate && platform === "instagram" && await SocialAccounts.providerPause("instagram")) {
      throw new AutomationError("Instagram publishing is paused because Meta restricted this account's activity (code 4/2207051). "
        + "Check Account Status in the Instagram app, then use Resume Instagram publishing in Connections. Nothing was queued.", 409);
    }
    try {
      if (!(await SocialAccounts.publishingEnabled(platform))) throw new AutomationError(`${platformLabel(platform)} publishing is disabled in Connections.`, 409);
      if (platform === "facebook") await SocialAccounts.facebookCredentials();
      else if (platform === "instagram") await SocialAccounts.instagramCredentials();
      else await SocialAccounts.tiktokToken();
    } catch (error) {
      throw new AutomationError((error as Error).message, 409);
    }
  }

  /** Cache the live public tender and make sure its post draft (artwork + caption) exists. */
  private static async prepare(sourceId: string): Promise<{ tenderId: number; postId: number; deadline: number }> {
    let live;
    try {
      live = await TenderAdapter.refreshFromTenderHub(sourceId);
    } catch (error) {
      throw new AutomationError((error as Error).message, 503);
    }
    if (!live) throw new AutomationError("This tender is not publicly published on TenderHub, so it cannot be promoted.", 409);
    const deadline = fromSql(live.notice.closing_at);
    if (!Number.isFinite(deadline) || deadline <= Date.now()) {
      throw new AutomationError("This tender has closed or has no confirmed closing date. It cannot be promoted.", 409);
    }
    let draft;
    try {
      draft = await QueueService.createDraftForTender(live.id);
    } catch (error) {
      throw new AutomationError(`The post could not be prepared: ${(error as Error).message}`, 422);
    }
    return { tenderId: live.id, postId: draft.postId, deadline };
  }
}
