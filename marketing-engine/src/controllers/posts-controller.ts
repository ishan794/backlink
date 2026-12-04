import { Request, Response } from "express";
import { queryOne, queryAll, execute } from "../db/database.js";
import { PosterGenerator } from "../services/poster-generator.js";
import { POSTER_TEMPLATE_ID } from "../services/poster-compositor.js";
import { enforceTenderHubBranding } from "../services/marketing-brand.js";
import { MarketingAutomation } from "../services/marketing-automation.js";
import { QueueService } from "../services/queue-service.js";
import { AutomationError, SocialAutomation } from "../services/social/automation.js";

const parseId = (param: string | string[]): number => parseInt(Array.isArray(param) ? param[0] : param, 10);

export class PostsController {
  /** Recoverable removal: original documents, rendered files and history are retained. */
  static async deleteDraft(req: Request, res: Response) {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) return res.status(422).json({ success: false, error: 'Invalid post ID.' });
      if ((await MarketingAutomation.status())?.running) return res.status(409).json({ success: false, error: 'Wait for the running batch to finish before deleting drafts.' });
      const post = await queryOne<any>('SELECT * FROM marketing_posts WHERE id = ?', [id]);
      if (!post || post.status === 'DELETED') return res.status(404).json({ success: false, error: 'Draft not found.' });
      if (QueueService.isGenerating(post.tender_id)) return res.status(409).json({ success: false, error: 'Wait for this draft generation to finish before deleting it.' });
      if (['PUBLISHED', 'PUBLISHING'].includes(post.status)) return res.status(409).json({ success: false, error: 'Published or publishing Facebook posts cannot be deleted here.' });
      const publication = await queryOne("SELECT id FROM social_publications WHERE post_id = ? AND status IN ('SUCCESS', 'IN_PROGRESS')", [id]);
      if (publication) return res.status(409).json({ success: false, error: 'This post has a real or in-progress publication. Its history is protected.' });
      const active = await queryOne("SELECT platform, status FROM social_post_targets WHERE post_id = ? AND status IN ('approved', 'scheduled', 'publishing', 'published')", [id]);
      if (active) return res.status(409).json({ success: false, error: `This post has an active ${active.platform} automation (${active.status}). Cancel it in Social Marketing first.` });
      const deleted = await execute("UPDATE marketing_posts SET status = 'DELETED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status NOT IN ('PUBLISHED','PUBLISHING','DELETED')", [id]);
      if (!deleted.changes) return res.status(409).json({ success: false, error: 'Post status changed. Reload before deleting.' });
      await execute('INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)',
        ['marketing_post', String(id), 'DRAFT_DELETED', req.header('x-marketing-actor') || 'Admin', JSON.stringify({ previousStatus: post.status, versionId: post.active_version_id, recoverable: true })]);
      res.json({ success: true, message: 'Draft removed. Tender documents and publication history were preserved.' });
    } catch (error) { res.status(500).json({ success: false, error: (error as Error).message }); }
  }
  /** List marketing posts with optional status filter */
  static async getPosts(req: Request, res: Response) {
    try {
      const { status } = req.query;
      let sql = `
        SELECT 
          mp.id, mp.status, mp.active_version_id, mp.created_at, mp.updated_at,
          t.id as tender_id, t.source_id, t.reference, t.title, t.buyer, t.category, t.sector,
          t.district, t.closing_at, t.tender_url,
          pv.headline, pv.caption, pv.hashtags, pv.template_id, pv.version_number,
          gp.file_url as poster_url, gp.width as poster_width, gp.height as poster_height, gp.template_id as poster_template,
          sp.published_url, sp.published_at, sp.fb_post_id
        FROM marketing_posts mp
        JOIN tenders t ON mp.tender_id = t.id
        LEFT JOIN post_versions pv ON mp.active_version_id = pv.id
        LEFT JOIN generated_posters gp ON pv.generated_poster_id = gp.id
        LEFT JOIN social_publications sp ON mp.id = sp.post_id AND sp.status = 'SUCCESS'
      `;

      sql += " WHERE mp.status != 'DELETED'";
      const params: any[] = [];
      if (status && status !== "ALL") {
        sql += " AND mp.status = ?";
        params.push(status);
      }
      sql += " ORDER BY mp.updated_at DESC";

      const posts = await queryAll<any>(sql, params);
      res.json({
        success: true,
        data: posts.map((post) => ({
          ...post, ...enforceTenderHubBranding(post, post.tender_url),
          ...(!["PUBLISHED", "PUBLISHING"].includes(post.status) && post.poster_template !== POSTER_TEMPLATE_ID
            ? { poster_url: null, poster_error: "Approved template not generated yet. Re-render requires the authentic document image." } : {}),
        })),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Get full detail of single marketing post including versions and audit trail */
  static async getPostById(req: Request, res: Response) {
    try {
      const id = parseId(req.params.id);
      const post = await queryOne<any>(
        `SELECT mp.*, t.reference, t.title, t.buyer, t.category, t.sector, t.district,
                t.closing_at, t.estimated_value, t.tender_url, t.local_image_path, t.raw_image_url
         FROM marketing_posts mp
         JOIN tenders t ON mp.tender_id = t.id
         WHERE mp.id = ? AND mp.status != 'DELETED'`,
        [id]
      );

      if (!post) {
        return res.status(404).json({ success: false, error: "Post not found" });
      }

      // Fetch all versions
      const versions = await queryAll(
        `SELECT pv.*, gp.file_url as poster_url, gp.width, gp.height, gp.template_id as poster_template
         FROM post_versions pv
         LEFT JOIN generated_posters gp ON pv.generated_poster_id = gp.id
         WHERE pv.post_id = ?
         ORDER BY pv.version_number DESC`,
        [id]
      );

      // Fetch publication record if any
      const publications = await queryAll(
        "SELECT * FROM social_publications WHERE post_id = ? ORDER BY id DESC",
        [id]
      );

      // Fetch audit logs
      const auditLogs = await queryAll(
        "SELECT * FROM audit_logs WHERE entity_type = 'marketing_post' AND entity_id = ? ORDER BY created_at DESC",
        [String(id)]
      );

      res.json({
        success: true,
        data: {
          ...post,
          versions: versions.map((version: any) => ({
            ...enforceTenderHubBranding(version, post.tender_url),
            ...(!["PUBLISHED", "PUBLISHING"].includes(post.status) && version.id === post.active_version_id && version.poster_template !== POSTER_TEMPLATE_ID
              ? { poster_url: null, poster_error: "Approved template unavailable. Re-render requires the authentic document image." } : {}),
          })),
          publications,
          auditLogs,
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Admin manual edit: creates a new revision */
  static async updatePost(req: Request, res: Response) {
    try {
      const id = parseId(req.params.id);
      const { headline, caption, hashtags, call_to_action, change_summary = "Admin edit" } = req.body;

      const post = await queryOne<any>("SELECT * FROM marketing_posts WHERE id = ? AND status != 'DELETED'", [id]);
      if (!post) {
        return res.status(404).json({ success: false, error: "Post not found" });
      }
      if (await queryOne("SELECT id FROM social_post_targets WHERE post_id = ? AND status = 'publishing'", [id])) {
        return res.status(409).json({ success: false, error: "This post is being published right now. Edit it after the result is in." });
      }

      // Fetch active version to inherit poster and template
      const currentVer = await queryOne<any>("SELECT * FROM post_versions WHERE id = ?", [post.active_version_id]);
      const tender = await queryOne<any>(
        `SELECT t.tender_url FROM tenders t
         JOIN marketing_posts mp ON mp.tender_id = t.id
         WHERE mp.id = ?`,
        [id],
      );
      const branded = enforceTenderHubBranding({
        headline: headline || currentVer?.headline || "",
        caption: caption || currentVer?.caption || "",
        hashtags: hashtags || currentVer?.hashtags || "",
        call_to_action: call_to_action || currentVer?.call_to_action || "",
      }, tender?.tender_url);

      const maxVer = await queryOne<any>("SELECT MAX(version_number) as max_v FROM post_versions WHERE post_id = ?", [id]);
      const nextVersion = (maxVer?.max_v || 0) + 1;

      const newVerInsert = await execute(
        `INSERT INTO post_versions (
          post_id, version_number, headline, caption, hashtags, call_to_action,
          template_id, generated_poster_id, created_by_type, created_by_user, change_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ADMIN', 'Admin', ?)`,
        [
          id,
          nextVersion,
          branded.headline,
          branded.caption,
          branded.hashtags,
          branded.call_to_action,
          currentVer?.template_id || "tenderhub-default",
          currentVer?.generated_poster_id || null,
          change_summary,
        ]
      );

      const newVersionId = newVerInsert.lastInsertRowid;

      // Update post active version; a post already published on one platform
      // stays PUBLISHED (the edit applies to its not-yet-published platforms).
      await execute(
        "UPDATE marketing_posts SET active_version_id = ?, status = CASE WHEN status = 'PUBLISHED' THEN status ELSE 'EDITED' END, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [newVersionId, id]
      );

      // Audit log
      await execute(
        "INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
        ["marketing_post", String(id), "ADMIN_EDITED", `staff#${String(req.header('x-marketing-actor') || 'unknown').replace(/[^0-9a-zA-Z_-]/g, '').slice(0, 40)}`, JSON.stringify({ newVersionId, change_summary })]
      );

      res.json({ success: true, message: "Post updated successfully", versionId: newVersionId });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Re-render poster for an existing post */
  static async regeneratePoster(req: Request, res: Response) {
    try {
      const id = parseId(req.params.id);
      const { templateId = "tenderhub-default", blurLevel = 24, format = "square" } = req.body;

      const post = await queryOne<any>("SELECT * FROM marketing_posts WHERE id = ? AND status != 'DELETED'", [id]);
      if (!post) {
        return res.status(404).json({ success: false, error: "Post not found" });
      }
      if (["PUBLISHED", "PUBLISHING"].includes(post.status)) {
        return res.status(409).json({ success: false, error: "Published or publishing poster history cannot be replaced." });
      }

      const poster = await PosterGenerator.generatePoster({
        tenderId: post.tender_id,
        templateId,
        format,
        blurLevel,
      });

      // Update active version's poster
      await execute(
        "UPDATE post_versions SET generated_poster_id = ?, template_id = ? WHERE id = ?",
        [poster.posterId, POSTER_TEMPLATE_ID, post.active_version_id]
      );

      await execute("UPDATE marketing_posts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", [id]);

      res.json({ success: true, poster });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Approve & Publish action */
  static async approveAndPublish(req: Request, res: Response) {
    try {
      const id = parseId(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: "Invalid post ID" });
      }

      const post = await queryOne("SELECT id FROM marketing_posts WHERE id = ? AND status != 'DELETED'", [id]);
      if (!post) {
        return res.status(404).json({ success: false, error: "Post not found" });
      }

      // Same queue, worker and checks as the Social Marketing panel (Facebook, Publish Now).
      const result = await SocialAutomation.publishPostNow(id, req.header('x-marketing-actor') || 'unknown');
      res.json(result);
    } catch (err: any) {
      if (err instanceof AutomationError) return res.status(err.status).json({ success: false, error: err.message, notConfigured: err.status === 409 && /not connected/i.test(err.message) });
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Reject post */
  static async rejectPost(req: Request, res: Response) {
    try {
      const id = parseId(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: "Invalid post ID" });
      }

      const post = await queryOne("SELECT id FROM marketing_posts WHERE id = ? AND status != 'DELETED'", [id]);
      if (!post) {
        return res.status(404).json({ success: false, error: "Post not found" });
      }

      const { reason = "Rejected by admin" } = req.body;

      await execute(
        "UPDATE marketing_posts SET status = 'REJECTED', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [id]
      );

      await execute(
        "INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
        ["marketing_post", String(id), "REJECTED", "Admin", JSON.stringify({ reason })]
      );

      res.json({ success: true, message: "Post rejected" });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
}
