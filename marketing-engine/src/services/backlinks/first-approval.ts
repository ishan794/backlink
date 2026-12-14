import { queryOne } from "../../db/database.js";

export const FIRST_LIVE_CHECK = "first_live_approval";

/**
 * The first live post on a website needs a person's approval. A site that
 * already has an accepted live submission (published or waiting for the
 * site's own review) has passed that point; so has a site staff approved.
 */
export async function needsFirstLiveApproval(site: { id: number; first_live_approved_at?: string | null }) {
  if (site.first_live_approved_at) return false;
  const prior = await queryOne<{ id: number }>(
    "SELECT id FROM backlink_publications WHERE site_id = ? AND mode = 'live' AND status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW') LIMIT 1",
    [site.id]);
  return !prior;
}
