import { queryAll, queryOne, execute } from "../db/database.js";
import { PosterGenerator } from "./poster-generator.js";
import { POSTER_TEMPLATE_ID } from "./poster-compositor.js";

const inFlight = new Map<number, Promise<void>>();

/** Upgrade unpublished drafts only. Captions, approvals and publication history stay intact. */
export async function ensureCurrentPoster(postId: number, force = false): Promise<void> {
  const pending = inFlight.get(postId);
  if (pending) return pending;
  const task = (async () => {
    const post = await queryOne<any>(
      `SELECT mp.*, gp.template_id AS poster_template FROM marketing_posts mp
       JOIN post_versions pv ON pv.id = mp.active_version_id
       LEFT JOIN generated_posters gp ON gp.id = pv.generated_poster_id WHERE mp.id = ?`, [postId]);
    if (!post || ["PUBLISHED", "PUBLISHING", "DELETED"].includes(post.status) || (!force && post.poster_template === POSTER_TEMPLATE_ID)) return;
    const poster = await PosterGenerator.generatePoster({ tenderId: post.tender_id });
    // Do not overwrite a version changed or published while its image was being decoded.
    const current = await queryOne<any>("SELECT active_version_id, status FROM marketing_posts WHERE id = ?", [postId]);
    if (!current || current.active_version_id !== post.active_version_id || ["PUBLISHED", "PUBLISHING", "DELETED"].includes(current.status)) return;
    await execute("UPDATE post_versions SET generated_poster_id = ?, template_id = ? WHERE id = ?",
      [poster.posterId, POSTER_TEMPLATE_ID, post.active_version_id]);
    await execute("INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
      ["marketing_post", String(postId), "POSTER_TEMPLATE_UPGRADED", "SYSTEM", JSON.stringify({ posterId: poster.posterId, templateId: POSTER_TEMPLATE_ID })]);
  })();
  inFlight.set(postId, task);
  try { await task; } finally { inFlight.delete(postId); }
}

export async function upgradeDraftPosters(): Promise<void> {
  const posts = await queryAll<{ id: number }>("SELECT id FROM marketing_posts WHERE status NOT IN ('PUBLISHED', 'PUBLISHING', 'DELETED') AND active_version_id IS NOT NULL");
  for (const post of posts) {
    try { await ensureCurrentPoster(post.id); }
    catch (error) { console.warn(`[PosterTemplate] Post #${post.id} not upgraded: ${(error as Error).message}`); }
  }
}
