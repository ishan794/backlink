import path from "path";
import { Request, Response } from "express";
import { CONFIG } from "../config/env.js";
import { queryOne } from "../db/database.js";
import { isPlatform, SocialAccounts, validRedirectUri, type Platform } from "../services/social/accounts.js";
import { AutomationError, SocialAutomation } from "../services/social/automation.js";
import { PlatformError } from "../services/social/platform-error.js";
import { SocialHealth } from "../services/social/health.js";
import { AutomationIntegrity } from "../services/automation-integrity.js";

const actor = (req: Request) => String(req.header("x-marketing-actor") || "unknown");
const param = (value: string | string[]) => (Array.isArray(value) ? value[0] : value);

function fail(res: Response, error: unknown) {
  if (error instanceof AutomationError) return res.status(error.status).json({ success: false, error: error.message });
  if (error instanceof PlatformError) return res.status(422).json({ success: false, error: error.message });
  console.error("[Social]", (error as Error).message);
  return res.status(500).json({ success: false, error: (error as Error).message });
}

function platformOf(req: Request, res: Response): Platform | null {
  const platform = param(req.params.platform);
  if (isPlatform(platform)) return platform;
  res.status(404).json({ success: false, error: "Unknown platform." });
  return null;
}

export class SocialController {
  static async integrity(req: Request, res: Response) {
    try { res.json({ success: true, data: AutomationIntegrity.status() }); } catch (e) { fail(res, e); }
  }

  // ----- connections

  static async accounts(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAccounts.status() }); } catch (e) { fail(res, e); }
  }

  static async facebookDiagnostic(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAccounts.facebookDiagnostic() }); } catch (e) { fail(res, e); }
  }

  static async instagramDiagnostic(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAccounts.instagramDiagnostic() }); } catch (e) { fail(res, e); }
  }

  /** The BFF asks for the platform's login URL; it owns the state nonce. */
  static async authorizeUrl(req: Request, res: Response) {
    const platform = platformOf(req, res);
    if (!platform) return;
    try {
      const redirectUri = validRedirectUri(platform, req.body?.redirect_uri);
      const state = String(req.body?.state || "");
      if (!redirectUri) return res.status(422).json({ success: false, error: "redirect_uri is not the TenderHub callback for this platform." });
      if (!/^[A-Za-z0-9_-]{16,200}$/.test(state)) return res.status(422).json({ success: false, error: "Invalid state." });
      res.json({ success: true, url: SocialAccounts.authorizeUrl(platform, redirectUri, state, req.body?.mode) });
    } catch (e) { fail(res, e); }
  }

  static async exchange(req: Request, res: Response) {
    const platform = platformOf(req, res);
    if (!platform) return;
    try {
      const redirectUri = validRedirectUri(platform, req.body?.redirect_uri);
      const code = String(req.body?.code || "");
      if (!redirectUri || !code || code.length > 2048) return res.status(422).json({ success: false, error: "Missing or invalid authorisation code." });
      res.json({ success: true, data: await SocialAccounts.connect(platform, code, redirectUri, actor(req), req.body?.mode) });
    } catch (e) { fail(res, e); }
  }

  static async selectPage(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAccounts.selectFacebookPage(req.body?.page_id, actor(req)) }); } catch (e) { fail(res, e); }
  }

  static async selectInstagramAccount(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAccounts.selectInstagramAccount(req.body?.account_id, actor(req)) }); } catch (e) { fail(res, e); }
  }

  static async tiktokSettings(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAccounts.setSettings("tiktok", req.body || {}, actor(req)) }); } catch (e) { fail(res, e); }
  }

  static async settings(req: Request, res: Response) {
    const platform = platformOf(req, res);
    if (!platform) return;
    try { res.json({ success: true, data: await SocialAccounts.setSettings(platform, req.body || {}, actor(req)) }); } catch (e) { fail(res, e); }
  }

  static async verify(req: Request, res: Response) {
    const platform = platformOf(req, res);
    if (!platform) return;
    try {
      const result = await SocialAccounts.verify(platform);
      res.status(result.ok ? 200 : 422).json({ success: result.ok, error: result.error, data: result.account });
    } catch (e) { fail(res, e); }
  }

  static async resumeInstagram(req: Request, res: Response) {
    try {
      const queue = await SocialAutomation.resumeInstagram(actor(req));
      res.json({ success: true, data: (await SocialAccounts.status()).instagram, queue });
    } catch (e) { fail(res, e); }
  }

  static async disconnect(req: Request, res: Response) {
    const platform = platformOf(req, res);
    if (!platform) return;
    try {
      await SocialAccounts.disconnect(platform, actor(req));
      res.json({ success: true, data: (await SocialAccounts.status())[platform] });
    } catch (e) { fail(res, e); }
  }

  // ----- posts

  static async summary(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAutomation.summary() }); } catch (e) { fail(res, e); }
  }

  static async targets(req: Request, res: Response) {
    try {
      const sourceIds = typeof req.query.source_ids === "string" ? req.query.source_ids.split(",").filter(Boolean) : undefined;
      res.json({
        success: true,
        data: await SocialAutomation.list({
          tab: typeof req.query.tab === "string" ? req.query.tab : undefined,
          platform: typeof req.query.platform === "string" ? req.query.platform : undefined,
          sourceIds,
          limit: Number(req.query.limit) || undefined,
        }),
      });
    } catch (e) { fail(res, e); }
  }

  static async decide(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAutomation.decide(param(req.params.sourceId), req.body, actor(req)) }); } catch (e) { fail(res, e); }
  }

  static async bulkEnableFacebook(req: Request, res: Response) {
    try {
      const sourceIds = Array.isArray(req.body?.source_ids) ? req.body.source_ids.map(String) : [];
      const date = String(req.body?.date || "");
      res.json({ success: true, data: await SocialAutomation.bulkEnableFacebook(sourceIds, date, actor(req)) });
    } catch (e) { fail(res, e); }
  }

  static async bulkEnableInstagram(req: Request, res: Response) {
    try {
      const sourceIds = Array.isArray(req.body?.source_ids) ? req.body.source_ids.map(String) : [];
      const date = String(req.body?.date || "");
      res.json({ success: true, data: await SocialAutomation.bulkEnableInstagram(sourceIds, date, actor(req)) });
    } catch (e) { fail(res, e); }
  }

  static async bulkEnablePlatform(req: Request, res: Response) {
    try {
      const sourceIds = Array.isArray(req.body?.source_ids) ? req.body.source_ids.map(String) : [];
      const date = String(req.body?.date || "");
      const platform = param(req.params.platform) as any;
      res.json({ success: true, data: await SocialAutomation.bulkEnablePlatform(platform, sourceIds, date, actor(req)) });
    } catch (e) { fail(res, e); }
  }

  static async bulkEnableAll(req: Request, res: Response) {
    try {
      const sourceIds = Array.isArray(req.body?.source_ids) ? req.body.source_ids.map(String) : [];
      const date = String(req.body?.date || "");
      const platforms = Array.isArray(req.body?.platforms) ? req.body.platforms : ["facebook", "instagram"];
      res.json({ success: true, data: await SocialAutomation.bulkEnableAll(platforms, sourceIds, date, actor(req)) });
    } catch (e) { fail(res, e); }
  }

  static async bulkScheduleFacebookAtSix(req: Request, res: Response) {
    try {
      const sourceIds = Array.isArray(req.body?.source_ids) ? req.body.source_ids.map(String) : [];
      const date = String(req.body?.date || "");
      res.json({ success: true, data: await SocialAutomation.bulkScheduleFacebookAtSix(sourceIds, date, actor(req)) });
    } catch (e) { fail(res, e); }
  }

  static async dailyAutoPublishFacebook(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAutomation.dailyAutoPublishFacebook() }); } catch (e) { fail(res, e); }
  }

  static async act(req: Request, res: Response) {
    try {
      const id = Number(param(req.params.id));
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, error: "Invalid post id." });
      res.json({ success: true, data: await SocialAutomation.act(id, param(req.params.action), req.body, actor(req)) });
    } catch (e) { fail(res, e); }
  }

  /** GET (read) / POST (generate if missing) the per-platform post preview. */
  static async preview(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialAutomation.preview(param(req.params.sourceId), req.method === "POST") }); } catch (e) { fail(res, e); }
  }

  /** Cron entry (social-runner.js): one worker pass, optionally for one platform (?platform=facebook|instagram). */
  static async runWorker(req: Request, res: Response) {
    const requested = typeof req.query.platform === "string" ? req.query.platform : "";
    if (requested && !["facebook", "instagram"].includes(requested)) {
      return res.status(422).json({ success: false, error: "platform must be facebook or instagram." });
    }
    const platform = (requested || undefined) as "facebook" | "instagram" | undefined;
    try { res.json({ success: true, data: await SocialAutomation.runDue({ limit: 10, platform }) }); } catch (e) { fail(res, e); }
  }

  /** Cron entry (social-health-runner.js): verify connections inside the single database writer. */
  static async health(req: Request, res: Response) {
    try { res.json({ success: true, data: await SocialHealth.check() }); } catch (e) { fail(res, e); }
  }

  /**
   * Artwork TikTok and Instagram pull by URL. Only the poster of a post on
   * those platforms that is being published (or was) is served; drafts are
   * never exposed.
   */
  static async media(req: Request, res: Response) {
    const file = param(req.params.file);
    if (/^benefit-\d+\.jpg$/.test(file)) {
      const campaignId = Number(file.match(/^benefit-(\d+)\.jpg$/)?.[1]);
      const allowed = await queryOne(
        `SELECT 1 AS ok FROM benefit_publications bp JOIN benefit_campaigns bc ON bc.id = bp.campaign_id
         WHERE bp.campaign_id = ? AND bp.platform = 'instagram' AND bp.status IN ('PUBLISHING', 'PUBLISHED')
         AND bc.status = 'APPROVED' AND bc.poster_url = ?`, [campaignId, `/storage/posters/${file}`]);
      if (!allowed) return res.status(404).end();
      return res.sendFile(path.join(CONFIG.POSTERS_DIR, file), { headers: { 'Cache-Control': 'public, max-age=3600' } }, err => {
        if (err && !res.headersSent) res.status(404).end();
      });
    }
    if (!/^poster_\d+_\d+\.jpg$/.test(file)) return res.status(404).end();
    const allowed = await queryOne(
      `SELECT 1 AS ok FROM social_post_targets spt
       JOIN marketing_posts mp ON mp.id = spt.post_id
       JOIN post_versions pv ON pv.id = COALESCE(spt.published_version_id, mp.active_version_id)
       JOIN generated_posters gp ON gp.id = pv.generated_poster_id
       WHERE spt.platform IN ('tiktok', 'instagram') AND spt.status IN ('publishing', 'published') AND gp.file_url = ?`,
      [`/storage/posters/${file}`]);
    if (!allowed) return res.status(404).end();
    res.sendFile(path.join(CONFIG.POSTERS_DIR, file), { headers: { "Cache-Control": "public, max-age=3600" } }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  }
}
