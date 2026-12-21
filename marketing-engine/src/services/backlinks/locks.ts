import { queryAll, queryOne, execute } from "../../db/database.js";
import { BacklinkError, sqlTime } from "./common.js";
import { allowsOnlyOneListing } from "./publishers.js";

/** Live publication states that still count as "a listing exists or is on its way". */
export const ACTIVE_LISTING = ["QUEUED", "RETRY", "PUBLISHING", "SUBMITTED_PENDING_REVIEW", "PUBLISHED", "NEEDS_REVIEW", "NEEDS_HUMAN", "AWAITING_MANUAL"];

/**
 * Database-backed duplicate protection for websites that accept one listing.
 * backlink_site_locks has site_id as its primary key, so a second live
 * publication for the same website cannot be recorded while the first one is
 * queued, pending, submitted or live. Failed and cancelled publications free
 * the lock so staff can retry after fixing the cause.
 */
export class SiteLocks {
  /** Drop locks whose publication ended without a listing (failed or cancelled) or no longer exists. */
  static async releaseFinished() {
    const res = await execute(`DELETE FROM backlink_site_locks WHERE publication_id NOT IN (
      SELECT id FROM backlink_publications WHERE status IN (${ACTIVE_LISTING.map(() => "?").join(",")}))`, ACTIVE_LISTING);
    return res.changes;
  }

  /** Take the website's lock for a new live publication, or refuse with the holder's id. */
  static async acquire(siteId: number, publicationId: number) {
    await this.releaseFinished();
    const res = await execute("INSERT OR IGNORE INTO backlink_site_locks (site_id, publication_id) VALUES (?, ?)", [siteId, publicationId]);
    if (res.changes) return true;
    const holder = await queryOne<{ publication_id: number }>("SELECT publication_id FROM backlink_site_locks WHERE site_id = ?", [siteId]);
    if (holder?.publication_id === publicationId) return true;
    throw new BacklinkError(`This website accepts one listing and publication #${holder?.publication_id} is already pending or live there.`, 409);
  }

  /** Whether a one-listing website already has an active or live listing. */
  static async held(siteId: number) {
    await this.releaseFinished();
    return !!(await queryOne("SELECT site_id FROM backlink_site_locks WHERE site_id = ?", [siteId]));
  }

  /** Create locks for listings made before locks existed. Safe to rerun. */
  static async backfill() {
    const pubs = await queryAll<any>(`SELECT p.id, p.site_id, s.automation_policy, s.publish_config_json, s.publishing_capability
      FROM backlink_publications p JOIN backlink_sites s ON s.id = p.site_id
      WHERE p.mode = 'live' AND p.status IN (${ACTIVE_LISTING.map(() => "?").join(",")}) ORDER BY p.id`, ACTIVE_LISTING);
    let added = 0;
    for (const p of pubs) {
      if (!allowsOnlyOneListing(p)) continue;
      added += (await execute("INSERT OR IGNORE INTO backlink_site_locks (site_id, publication_id) VALUES (?, ?)", [p.site_id, p.id])).changes;
    }
    return added;
  }

  static async count() {
    return (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_site_locks"))?.n || 0;
  }
}

/**
 * A lease in the database so only one daily job runs at a time, even if a
 * second timer, a manual "run now" or a restarted pod overlaps the first.
 */
export class JobLock {
  static async acquire(name: string, holder: string, ttlMs: number, now = new Date()) {
    const res=await execute(`INSERT INTO backlink_job_locks(name,holder,expires_at) VALUES(?,?,?)
      ON CONFLICT(name) DO UPDATE SET holder=excluded.holder, expires_at=excluded.expires_at
      WHERE backlink_job_locks.expires_at <= ?`,[name,holder,sqlTime(new Date(now.getTime()+ttlMs)),sqlTime(now)]);
    return res.changes > 0;
  }

  static async release(name: string, holder: string) {
    await execute("DELETE FROM backlink_job_locks WHERE name = ? AND holder = ?", [name, holder]);
  }
}
