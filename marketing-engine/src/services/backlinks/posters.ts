import fs from "fs";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { AD_POSTER_HEADLINES, AD_POSTER_SUBS, parseDesignKey } from "./ad-poster.js";
import { logActivity } from "./common.js";

/**
 * Poster library. Every poster the engine renders is saved here once, with its
 * design, image hash, title and description, and kept forever. The daily batch
 * reuses saved posters before it renders a new one, so a design is never
 * generated twice. A poster may go to several different websites, but never
 * twice to the same website (unique (poster_id, site_id) in backlink_poster_uses).
 */
export interface LibraryPoster {
  id: number; design_key: string | null; image_hash: string; poster_path: string; format: string;
  title: string | null; description: string | null; status: string; use_count: number; last_used_at: string | null; created_at: string;
}

/** Headline and sub line of a design, as plain text. Pure. */
export function designText(designKey: string | null | undefined): { title: string | null; description: string | null } {
  const d = designKey ? parseDesignKey(designKey) : null;
  if (!d) return { title: null, description: null };
  return { title: AD_POSTER_HEADLINES[d.h].headline.join(" "), description: AD_POSTER_SUBS[d.s] };
}

export class PosterLibrary {
  /** Save a rendered poster. Returns the existing row when the same image or design is already saved. */
  static async register(input: { file: string; hash: string; design_key?: string | null; format?: string; source?: string }) {
    const known = await queryOne<LibraryPoster>("SELECT * FROM backlink_posters WHERE image_hash = ? OR (design_key IS NOT NULL AND design_key = ? AND format = ?)",
      [input.hash, input.design_key ?? null, input.format || "portrait"]);
    if (known) return known;
    const text = designText(input.design_key);
    const res = await execute(
      "INSERT OR IGNORE INTO backlink_posters (design_key, image_hash, poster_path, format, title, description, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [input.design_key ?? null, input.hash, input.file, input.format || "portrait", text.title, text.description, input.source || "daily"]);
    const row = await queryOne<LibraryPoster>("SELECT * FROM backlink_posters WHERE image_hash = ?", [input.hash]);
    if (res.changes) await logActivity("backlink_poster", row!.id, "POSTER_SAVED", "SYSTEM_SCHEDULE", { design: input.design_key, format: input.format || "portrait" });
    return row!;
  }

  /**
   * A saved poster this website has never had, in the given format, and not
   * already used by another ad the same day (each day's ads look different):
   * never-used posters first, then the least used. The image file must exist.
   */
  static async pickFor(siteId: number, format: string, notIds: number[] = []): Promise<LibraryPoster | null> {
    const rows = (await queryAll<LibraryPoster>(`SELECT p.* FROM backlink_posters p
      WHERE p.status = 'available' AND p.format = ?
        AND NOT EXISTS (SELECT 1 FROM backlink_poster_uses u WHERE u.poster_id = p.id AND u.site_id = ?)
      ORDER BY p.use_count, p.id`, [format, siteId])).filter((r) => !notIds.includes(r.id));
    for (const row of rows) {
      if (fs.existsSync(row.poster_path)) return row;
      await execute("UPDATE backlink_posters SET status = 'missing_file' WHERE id = ?", [row.id]);
    }
    return null;
  }

  /** Record that a poster went to a website (idempotent: one row per poster and site). */
  static async recordUse(posterId: number, siteId: number, contentId: number | null) {
    const res = await execute("INSERT OR IGNORE INTO backlink_poster_uses (poster_id, site_id, content_id) VALUES (?, ?, ?)", [posterId, siteId, contentId]);
    if (res.changes) await execute("UPDATE backlink_posters SET use_count = use_count + 1, last_used_at = CURRENT_TIMESTAMP WHERE id = ?", [posterId]);
    return res.changes > 0;
  }

  /** Attach a publication to the use row once the ad is queued. */
  static async linkPublication(contentId: number, publicationId: number) {
    await execute("UPDATE backlink_poster_uses SET publication_id = ? WHERE content_id = ? AND publication_id IS NULL", [publicationId, contentId]);
  }

  static async list(limit = 200) {
    const posters = await queryAll<any>(`SELECT p.id, p.design_key, p.format, p.title, p.description, p.status, p.use_count, p.last_used_at, p.created_at, p.source,
        (SELECT GROUP_CONCAT(s.domain, ', ') FROM backlink_poster_uses u JOIN backlink_sites s ON s.id = u.site_id WHERE u.poster_id = p.id) AS used_on
      FROM backlink_posters p ORDER BY p.id DESC LIMIT ?`, [limit]);
    return posters;
  }

  static async stats() {
    const r = await queryOne<any>(`SELECT COUNT(*) AS total, SUM(status = 'available') AS available, SUM(use_count = 0 AND status = 'available') AS unused,
      SUM(use_count > 0) AS used, SUM(status = 'missing_file') AS missing FROM backlink_posters`);
    const uses = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_poster_uses"))?.n || 0;
    return { total: r?.total || 0, available: r?.available || 0, unused: r?.unused || 0, used: r?.used || 0, missing_file: r?.missing || 0, submissions_with_poster: uses };
  }

  /**
   * One-off import of posters made before the library existed: daily rows
   * (assigned and unused) and posters attached to content. Safe to rerun.
   */
  static async backfill() {
    const daily = await queryAll<any>("SELECT id, design_key, image_hash, poster_path, site_id, content_id, status FROM backlink_daily_posters WHERE poster_path IS NOT NULL AND image_hash IS NOT NULL ORDER BY id");
    for (const d of daily) {
      if (!fs.existsSync(d.poster_path)) continue;
      const p = await this.register({ file: d.poster_path, hash: d.image_hash, design_key: d.design_key, format: "portrait", source: "daily" });
      await execute("UPDATE backlink_daily_posters SET poster_id = ? WHERE id = ? AND poster_id IS NULL", [p.id, d.id]);
      if (d.status === "assigned" && d.site_id) await this.recordUse(p.id, d.site_id, d.content_id);
    }
  }
}
