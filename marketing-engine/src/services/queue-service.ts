import { queryOne, queryAll, execute } from "../db/database.js";
import { PosterGenerator } from "./poster-generator.js";
import { POSTER_TEMPLATE_ID } from "./poster-compositor.js";
import { getAIProvider } from "./ai-service.js";
import { enforceTenderHubBranding } from "./marketing-brand.js";

export class QueueService {
  private static inFlight = new Map<number, Promise<{ postId: number; versionId: number; status: string }>>();
  static isGenerating(tenderId: number): boolean { return this.inFlight.has(tenderId); }

  static async createDraftForTender(tenderId: number, templateId: "tenderhub-main" | "tenderhub-default" | "tenderhub-portrait" | "tenderhub-minimal" = "tenderhub-main") {
    const pending = this.inFlight.get(tenderId);
    if (pending) return pending;
    const task = this.createDraft(tenderId, templateId);
    this.inFlight.set(tenderId, task);
    try { return await task; } finally { this.inFlight.delete(tenderId); }
  }
  /**
   * Complete draft creation pipeline for a tender:
   * 1. Check existing post to avoid accidental duplicates.
   * 2. Fit the authentic document's top 25% into the approved coastal template.
   * 3. Generate AI Facebook Marketing Caption.
   * 4. Save Version 1 and set Status = PENDING_APPROVAL.
   */
  private static async createDraft(
    tenderId: number,
    templateId: "tenderhub-main" | "tenderhub-default" | "tenderhub-portrait" | "tenderhub-minimal" = "tenderhub-main"
  ): Promise<{ postId: number; versionId: number; status: string }> {
    const tender = await queryOne<any>("SELECT * FROM tenders WHERE id = ?", [tenderId]);
    if (!tender) {
      throw new Error(`Tender #${tenderId} not found.`);
    }
    const deadline = tender.closing_at ? Date.parse(tender.closing_at.replace(' ', 'T') + (tender.closing_at.includes('T') ? '' : 'Z')) : NaN;
    if (!Number.isFinite(deadline) || deadline <= Date.now()) {
      throw new Error(`Tender #${tenderId} is expired or has no confirmed future deadline. A promotional draft cannot be generated.`);
    }
    const existing = await queryOne<any>("SELECT * FROM marketing_posts WHERE tender_id = ?", [tenderId]);
    if (existing && ["PUBLISHED", "PUBLISHING"].includes(existing.status)) {
      return { postId: existing.id, versionId: existing.active_version_id, status: existing.status };
    }
    if (existing && ['PENDING_APPROVAL', 'EDITED', 'APPROVED'].includes(existing.status)) {
      const poster = await queryOne<any>(`SELECT gp.template_id FROM post_versions pv JOIN generated_posters gp ON gp.id = pv.generated_poster_id WHERE pv.id = ?`, [existing.active_version_id]);
      if (poster?.template_id === POSTER_TEMPLATE_ID) {
        return { postId: existing.id, versionId: existing.active_version_id, status: existing.status };
      }
    }

    console.log(`[QueueService] Starting automated draft generation for tender #${tenderId} (${tender.reference})...`);

    // 1. Generate Smart Poster
    let posterResult;
    try {
      posterResult = await PosterGenerator.generatePoster({
        tenderId,
        templateId,
      });
    } catch (err: any) {
      console.error(`[QueueService] Poster generation failed for tender #${tenderId}:`, err.message);
      throw new Error(`Poster generation failed: ${err.message}`);
    }

    // 2. Generate AI Caption
    const aiProvider = getAIProvider();
    let aiContent;
    try {
      aiContent = enforceTenderHubBranding(
        await aiProvider.generateMarketingPost(tender),
        tender.tender_url,
      );
    } catch (err: any) {
      console.error(`[QueueService] AI content generation failed for tender #${tenderId}:`, err.message);
      throw new Error(`AI generation failed: ${err.message}`);
    }

    // 3. Find or Create marketing_post
    let post = await queryOne<any>("SELECT * FROM marketing_posts WHERE tender_id = ?", [tenderId]);
    let postId: number;

    if (!post) {
      const postInsert = await execute(
        "INSERT INTO marketing_posts (tender_id, status) VALUES (?, 'PENDING_APPROVAL')",
        [tenderId]
      );
      postId = postInsert.lastInsertRowid;
    } else {
      postId = post.id;
      await execute(
        "UPDATE marketing_posts SET status = 'PENDING_APPROVAL', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [postId]
      );
    }

    // 4. Calculate next version number
    const maxVer = await queryOne<any>(
      "SELECT MAX(version_number) as max_v FROM post_versions WHERE post_id = ?",
      [postId]
    );
    const nextVersionNumber = (maxVer?.max_v || 0) + 1;

    // 5. Insert Post Version
    const versionInsert = await execute(
      `INSERT INTO post_versions (
        post_id, version_number, headline, caption, hashtags, call_to_action,
        template_id, generated_poster_id, created_by_type, change_summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'AI', 'Initial AI & poster generation')`,
      [
        postId,
        nextVersionNumber,
        aiContent.headline,
        aiContent.caption,
        aiContent.hashtags,
        aiContent.call_to_action,
        POSTER_TEMPLATE_ID,
        posterResult.posterId,
      ]
    );

    const versionId = versionInsert.lastInsertRowid;

    // 6. Set active version
    await execute(
      "UPDATE marketing_posts SET active_version_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [versionId, postId]
    );

    // 7. Audit Log
    await execute(
      "INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
      [
        "marketing_post",
        String(postId),
        "DRAFT_GENERATED",
        "SYSTEM_AI",
        JSON.stringify({ tenderId, versionId, templateId }),
      ]
    );

    console.log(`[QueueService] Marketing draft created successfully: Post #${postId}, Version #${versionId} (PENDING_APPROVAL)`);
    return { postId, versionId, status: "PENDING_APPROVAL" };
  }
}
