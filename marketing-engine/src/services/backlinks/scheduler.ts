import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../../config/env.js";
import { execute, getDb, queryAll, queryOne } from "../../db/database.js";
import { enabled, exclusion, schedulerActor as actor, stopped } from "./approval-engine.js";
import { logActivity } from "./common.js";
import { BacklinkContent } from "./content.js";
import { discover } from "./discovery.js";
import { BacklinkMonitor } from "./monitor.js";
import { BacklinkWorker } from "./worker.js";

const minute = 60000, day = 1440 * minute;
const audit = (job: string, action: string, data = {}) =>
  logActivity("backlink_schedule", job, action, actor, data);

export async function generateDaily() {
  const limit = Number(process.env.BACKLINK_DAILY_LIMIT ?? 5);
  if (!Number.isInteger(limit) || limit < 0 || limit > 50) throw new Error("Invalid daily limit");
  const used = await queryOne("SELECT COUNT(*) n FROM backlink_content WHERE created_at >= date('now')");
  let remaining = limit - used.n;
  const sites = await queryAll(`SELECT * FROM backlink_sites s WHERE enabled=1
    AND NOT EXISTS (SELECT 1 FROM backlink_publications p WHERE p.site_id=s.id
      AND p.mode=? AND p.status NOT IN ('CANCELLED','DRY_RUN'))
    AND NOT EXISTS (SELECT 1 FROM backlink_content c WHERE c.site_id=s.id AND c.created_at >= date('now'))
    ORDER BY automation_policy='api' DESC, priority, id`, [CONFIG.BACKLINK_MODE]);
  let queued = 0;
  for (const site of sites) {
    if (remaining <= 0 || stopped()) break;
    const reason = exclusion(site);
    if (reason) { await audit(String(site.id), "SITE_SKIPPED", { reason }); continue; }
    try {
      remaining--;
      const item = await BacklinkContent.generate(site.id, { withPoster: true }, actor);
      if (stopped() || item.status !== "APPROVED") continue;
      await BacklinkWorker.queue(item.id, CONFIG.BACKLINK_MODE, actor);
      queued++;
    } catch (error) {
      await audit(String(site.id), "GENERATION_SKIPPED", { error: (error as Error).name });
    }
  }
  return { queued, limit };
}

export async function backup() {
  const dir = CONFIG.DB_PATH + ".backups";
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, new Date().toISOString().slice(0, 10) + ".db");
  const db = await getDb();
  if (db.exec("PRAGMA quick_check")[0].values[0][0] !== "ok") throw new Error("Database check failed");
  fs.writeFileSync(file + ".tmp", db.export(), { mode: 0o600, flush: true });
  fs.renameSync(file + ".tmp", file);
  for (const old of fs.readdirSync(dir).filter(f => /^\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -7))
    fs.unlinkSync(path.join(dir, old));
  return { bytes: fs.statSync(file).size };
}

type Job = [string, number, () => Promise<unknown>];
const jobs: Job[] = [
  ["health", 5 * minute, async () => queryOne("SELECT COUNT(*) sites FROM backlink_sites")],
  ["backup", day, backup],
  ["discover", day, () => discover(process.env.BACKLINK_FEED || "data/backlink-opportunities.csv", actor)],
  ["quality", 7 * day, async () => {
    const sites = await queryAll("SELECT * FROM backlink_sites WHERE enabled=1");
    return sites.map(s => ({ id: s.id, excluded: exclusion(s) }));
  }],
  ["generate", day, generateDaily],
  ["publish-api", 15 * minute, () => BacklinkWorker.runDue(10, actor, "api")],
  ["publish-browser", 15 * minute, () => BacklinkWorker.runDue(5, actor, "browser")],
  ["verify", 180 * minute, async () => ({ checked: (await BacklinkMonitor.runDue(200, 3)).checked })],
  ["report", day, async () => ({
    publications: await queryAll("SELECT status, count(*) n FROM backlink_publications GROUP BY status"),
    links: await queryAll("SELECT status, count(*) n FROM backlink_links GROUP BY status")
  })]
];

const running = new Set<string>();
let heartbeat = 0;
export async function status() {
  return { enabled: enabled(), stopped: stopped(), running: running.size > 0, active: [...running], heartbeat,
    jobs: await queryOne("SELECT name FROM sqlite_master WHERE name='backlink_schedule'")
      ? await queryAll("SELECT * FROM backlink_schedule") : [] };
}

export async function tick(tasks = jobs, now = Date.now()) {
  heartbeat = now;
  if (!enabled() || stopped()) return;
  if (!await queryOne("SELECT name FROM sqlite_master WHERE name='backlink_schedule'")) {
    await execute(`CREATE TABLE IF NOT EXISTS backlink_schedule (
      name TEXT PRIMARY KEY, due INTEGER, failures INTEGER, outcome TEXT, last_run INTEGER)`);
  }
  await Promise.all(tasks.map(async ([name, interval, run]) => {
    if (stopped() || running.has(name)) return;
    running.add(name);
    try {
      const row = await queryOne("SELECT * FROM backlink_schedule WHERE name=?", [name]);
      if (stopped() || (row && row.due > now)) return;
      let failures = 0, outcome = "ok", delay = interval;
      try {
        const result = await run();
        await audit(name, "JOB_COMPLETED", { result });
      } catch (error) {
        failures = (row?.failures || 0) + 1;
        delay = Math.min(interval, minute * 2 ** Math.min(failures - 1, 8));
        outcome = "failed";
        await audit(name, "JOB_FAILED", { error: (error as Error).name, failures, delay });
      }
      await execute("INSERT OR REPLACE INTO backlink_schedule VALUES (?,?,?,?,?)",
        [name, now + delay, failures, outcome, now]);
    } finally { running.delete(name); }
  }));
}

export function startScheduler() {
  if (!enabled()) return;
  const run = () => void tick().catch(() => console.error("Backlink scheduler failed; check database storage"));
  run();
  setInterval(run, minute).unref();
}
