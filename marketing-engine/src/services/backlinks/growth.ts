import axios from "axios";
import { execute, queryAll, queryOne } from "../../db/database.js";
import { linkCounts } from "./monitor.js";
import { BacklinkSchedule, colombo } from "./schedule.js";
import { sqlTime } from "./common.js";
import { refreshQualifications } from "./qualification.js";

export async function metrics(now = new Date()) {
  const day = colombo(now).dayKey;
  const midnight = sqlTime(new Date(day + "T00:00:00+05:30"));
  const month = sqlTime(new Date(day.slice(0, 7) + "-01T00:00:00+05:30"));
  const n = async (sql: string, p: any[] = []) =>
    Number((await queryOne(sql, p))?.n || 0);
  const links = await linkCounts();
  const schedule = await BacklinkSchedule.status(now);
  const pubs = await queryOne(
    "SELECT COUNT(*) records,COALESCE(SUM(attempt_count),0) attempts,COALESCE(SUM(status='PUBLISHED'),0) published,COALESCE(SUM(status='SUBMITTED_PENDING_REVIEW'),0) pending,COALESCE(SUM(status IN ('NEEDS_HUMAN','NEEDS_REVIEW','AWAITING_MANUAL')),0) review FROM backlink_publications WHERE mode='live'",
  );
  const period = async (from: string) => ({
    discovered: await n(
      "SELECT count(*) n FROM backlink_sites WHERE created_at>=?",
      [from],
    ),
    verified: await n(
      "SELECT count(*) n FROM backlink_links WHERE first_verified_at>=?",
      [from],
    ),
    lost: await n(
      "SELECT count(*) n FROM backlink_check_history WHERE checked_at>=? AND status='LOST' AND json_extract(evidence_json,'$.previous_status')!='LOST'",
      [from],
    ),
    recovered: await n(
      "SELECT sum(recovered) n FROM backlink_check_history WHERE checked_at>=?",
      [from],
    ),
    failed_checks: await n(
      "SELECT count(*) n FROM backlink_check_history WHERE checked_at>=? AND status='UNVERIFIABLE'",
      [from],
    ),
    submitted: await n(
      "SELECT count(*) n FROM audit_logs a JOIN backlink_publications p ON p.id=CAST(a.entity_id AS INTEGER) WHERE a.entity_type='backlink_publication' AND a.action='PUBLICATION_SUBMITTED' AND p.mode='live' AND a.created_at>=?",
      [from],
    ),
  });
  return {
    day,
    links,
    pubs,
    daily: await period(midnight),
    monthly: await period(month),
    registered: await n("SELECT COUNT(*) n FROM backlink_sites"),
    catalog_evaluated: await n(
      "SELECT COUNT(*) n FROM backlink_catalog_reviews WHERE evaluated_at>=?",
      [midnight],
    ),
    catalog_matched: await n(
      "SELECT COUNT(*) n FROM backlink_catalog_reviews WHERE decision='verify' AND evaluated_at>=?",
      [midnight],
    ),
    sites_reviewed: await n(
      "SELECT COUNT(*) n FROM backlink_discovery_candidates WHERE checked_at>=?",
      [midnight],
    ),
    eligible: schedule.eligible_sites.length,
    daily_limit: schedule.daily_posters,
    ceiling: schedule.daily_ceiling,
    scheduled: schedule.enabled,
    next_post: schedule.next_run_at,
    qualified: await n(
      "SELECT COUNT(*) n FROM backlink_qualification WHERE decision='eligible'",
    ),
    qualification: Object.fromEntries(
      (
        await queryAll(
          "SELECT decision,count(*) n FROM backlink_qualification GROUP BY decision",
        )
      ).map((r) => [r.decision, r.n]),
    ),
    last_success:
      (
        await queryOne(
          "SELECT finished_at FROM backlink_autonomy_runs WHERE status='ok' ORDER BY id DESC LIMIT 1",
        )
      )?.finished_at || null,
  };
}

export async function recordDay() {
  const schedule = await BacklinkSchedule.status();
  const counts = await refreshQualifications(
    schedule.eligible_sites.map((x) => x.id),
  );
  const m = await metrics();
  await execute(
    "INSERT INTO backlink_daily_metrics(day,metrics_json,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(day) DO UPDATE SET metrics_json=excluded.metrics_json,updated_at=CURRENT_TIMESTAMP",
    [m.day, JSON.stringify(m)],
  );
  return {
    day: m.day,
    counts,
    verified: m.links.live,
    registered: m.registered,
  };
}

export async function alert(code: string, message: string, active: boolean) {
  const row = await queryOne("SELECT * FROM backlink_alerts WHERE code=?", [
    code,
  ]);
  if (!active) {
    if (row && !row.resolved_at)
      await execute(
        "UPDATE backlink_alerts SET resolved_at=CURRENT_TIMESTAMP WHERE code=?",
        [code],
      );
    return;
  }
  if (!row || row.resolved_at) {
    await execute(
      "INSERT INTO backlink_alerts(code,message) VALUES(?,?) ON CONFLICT(code) DO UPDATE SET opened_at=CURRENT_TIMESTAMP,message=excluded.message,resolved_at=NULL,last_sent_at=NULL",
      [code, message],
    );
    console.error("[Backlinks alert]", code, message);
  }
  const hook = process.env.BACKLINK_ALERT_WEBHOOK;
  if (
    !hook ||
    !hook.startsWith("https://") ||
    (row?.last_sent_at &&
      !row.resolved_at &&
      row.last_sent_at > sqlTime(new Date(Date.now() - 6 * 3600000)))
  )
    return;
  // Reserve delivery before the request. Never log the URL, payload from the provider, or credentials.
  await execute(
    "UPDATE backlink_alerts SET last_sent_at=CURRENT_TIMESTAMP WHERE code=?",
    [code],
  );
  try {
    await axios.post(
      hook,
      { text: "TenderHub: " + message, code },
      { timeout: 6000, maxRedirects: 0 },
    );
  } catch {
    console.error("[Backlinks alert] Webhook delivery failed", code);
  }
}

export async function watchdog() {
  const state = await queryOne("SELECT * FROM backlink_autonomy WHERE id=1");
  if (!state) return;
  const stale = sqlTime(new Date(Date.now() - 45 * 60000));
  const stuck = await queryOne(
    "SELECT id FROM backlink_autonomy_runs WHERE status='running' AND started_at<? LIMIT 1",
    [stale],
  );
  const overdue =
    state.enabled &&
    !state.emergency_stop &&
    state.next_cycle_at &&
    state.next_cycle_at < sqlTime(new Date(Date.now() - 20 * 60000));
  await alert(
    "scheduler",
    "A cycle is stuck or overdue. Inspect the scheduler and worker lease.",
    !!(stuck || overdue),
  );
  await alert(
    "cycles",
    "Multiple consecutive cycles have errors.",
    state.consecutive_failures >= 2,
  );
  await alert(
    "backup",
    "No verified daily engine backup in the last 30 hours.",
    !(await queryOne(
      "SELECT id FROM backlink_backups WHERE kind='daily' AND created_at>datetime('now','-30 hours') LIMIT 1",
    )),
  );
  await alert(
    "monitor",
    "A listing failed verification three or more times. Review access and page status.",
    !!(await queryOne(
      "SELECT id FROM backlink_links WHERE failures>=3 LIMIT 1",
    )),
  );
  await alert(
    "supply",
    "No eligible sites for three consecutive reporting days.",
    (
      await queryOne(
        "SELECT count(*) n FROM backlink_daily_metrics WHERE day>=date('now','+330 minutes','-2 days') AND json_extract(metrics_json,'$.eligible')=0",
      )
    )?.n >= 3,
  );
}

export async function growthReport(offset = 0, limit = 25) {
  const take = Math.min(100, Math.max(1, Math.floor(limit) || 25)),
    skip = Math.max(0, Math.floor(offset) || 0);
  const { Autonomy } = await import("./autonomous.js");
  const state = await Autonomy.state();
  return {
    state,
    ...(await metrics()),
    offset: skip,
    limit: take,
    opportunities: await queryAll(
      "SELECT * FROM backlink_qualification ORDER BY CASE decision WHEN 'eligible' THEN 0 WHEN 'verify' THEN 1 WHEN 'manual' THEN 2 ELSE 3 END,score DESC,site_id LIMIT ? OFFSET ?",
      [take, skip],
    ),
    history: await queryAll(
      "SELECT * FROM backlink_daily_metrics ORDER BY day DESC LIMIT 31",
    ),
    alerts: await queryAll(
      "SELECT code,message,opened_at FROM backlink_alerts WHERE resolved_at IS NULL ORDER BY opened_at DESC",
    ),
    reviews: await queryAll(
      "SELECT o.*,s.domain FROM backlink_outreach o JOIN backlink_sites s ON s.id=o.site_id WHERE o.status='review' AND s.enabled=1 ORDER BY o.created_at DESC LIMIT 50",
    ),
    sources: await queryAll(
      "SELECT source,status,scanned,added,started_at,finished_at,error,result_json FROM backlink_source_runs ORDER BY id DESC LIMIT 12",
    ),
    search_configured: !!process.env.BRAVE_SEARCH_API_KEY,
    webhook_configured: !!process.env.BACKLINK_ALERT_WEBHOOK,
  };
}
