import { BacklinkBulk } from "../services/backlinks/bulk.js";
import { ChromiumVerification } from "../services/backlinks/chromium-verification.js";
import { approveFirstLive, checkSavedSession, forgetSession, humanOverview, refreshHumanStatuses, setBlocked, setHumanStep, testFill } from "../services/backlinks/human-loop.js";
import { reviewWorkflow } from "../services/backlinks/workflow-learning.js";
import { PublicationIdentification } from "../services/backlinks/identification.js";
import type { Request, Response } from "express";
import { BacklinkError } from "../services/backlinks/common.js";
import { BacklinkRegistry, publicSite } from "../services/backlinks/registry.js";
import { BacklinkCredentials } from "../services/backlinks/credentials.js";
import { BacklinkNetwork } from "../services/backlinks/network.js";
import { BacklinkProbe } from "../services/backlinks/probe.js";
import { BacklinkBrowser } from "../services/backlinks/browser.js";
import { BacklinkContent } from "../services/backlinks/content.js";
import { BacklinkWorker, finalVerification } from "../services/backlinks/worker.js";
import { BacklinkMonitor } from "../services/backlinks/monitor.js";
import { BacklinkAccounts, BacklinkRegistration } from "../services/backlinks/register.js";
import { BacklinkMailbox, maskLink } from "../services/backlinks/mailbox.js";
import { renderAdPoster, AD_POSTER_FORMATS, type AdPosterFormat } from "../services/backlinks/ad-poster.js";
import { CONFIG } from "../config/env.js";
import fs from "fs";
import path from "path";
import { BacklinkSchedule } from "../services/backlinks/schedule.js";
import { checkCandidates, discoverFreeSites, discoveryStatus } from "../services/backlinks/discovery.js";
import { publishedRows, publishedXlsx, liveLinkRows, posterAdRows, campaignXlsx } from "../services/backlinks/export.js";
import { Autonomy } from "../services/backlinks/autonomous.js";
import { connectorReveal, connectorStatus } from "../services/backlinks/connector.js";
import { inspectForm, readSitePage } from "../services/backlinks/form-inspect.js";
import { growthReport } from "../services/backlinks/growth.js";
import { queryOne, queryAll } from "../db/database.js";
import { backlinkActivity, backlinkSummary, siteVerifications } from "../services/backlinks/summary.js";
import { backlinkOverview } from "../services/backlinks/overview.js";
import { PosterLibrary } from "../services/backlinks/posters.js";
import { DiscoverySources } from "../services/backlinks/sources.js";
import { mentionReport } from "../services/backlinks/brand-mentions.js";
import { AiVisibility } from "../services/backlinks/ai-visibility.js";
import { BrandListings } from "../services/backlinks/brand-listings.js";
import { answerReadiness } from "../services/backlinks/content.js";

const who = (req: Request) => `staff#${String(req.header("x-marketing-actor") || "unknown").replace(/[^0-9a-zA-Z_@.-]/g, "").slice(0, 60)}`;
const id = (req: Request, name = "id") => {
  const v = Number(req.params[name]);
  if (!Number.isSafeInteger(v) || v < 1) throw new BacklinkError("Invalid ID.");
  return v;
};
const run = async (res: Response, task: () => Promise<unknown>) => {
  try {
    res.json({ success: true, data: await task() });
  } catch (error) {
    if (error instanceof BacklinkError) return res.status(error.status).json({ success: false, error: error.message });
    // Never echo unexpected error text: it could contain request details.
    console.error("[Backlinks] Request failed:", error instanceof Error ? error.message.split("\n")[0] : error);
    res.status(500).json({ success: false, error: "Backlink request failed." });
  }
};

/** Switching autonomy on, its settings and resuming after a stop are the owner's: never the Claude connector or the engine itself. */
const ownerOnly = (req: Request) => {
  const actor = who(req);
  // No name, or an assistant / connector / engine name, is never the owner.
  if (actor === "staff#" || actor === "staff#unknown" || /mcp|claude|codex|gpt|gemini|copilot|assistant|agent|\bbot\b|connector|autonomy|policy|system|engine|script/i.test(actor)) {
    throw new BacklinkError("Only the owner can change autonomous operation, in the admin panel.", 403);
  }
  return actor;
};

export class BacklinksController {
  // 2.2.0 brand mentions and AI visibility. Keys, spending settings and the schedule are the owner's.
  static mentions(_req: Request, res: Response) { return run(res, () => mentionReport()); }
  static aiVisibility(req: Request, res: Response) { return run(res, () => AiVisibility.dashboard(Number(req.query.run) || undefined)); }
  static aiSettings(req: Request, res: Response) { return run(res, () => AiVisibility.updateSettings(req.body || {}, ownerOnly(req))); }
  static aiEngine(req: Request, res: Response) { return run(res, () => AiVisibility.setEngine(String(req.params.engine), req.body || {}, ownerOnly(req))); }
  static aiEngineTest(req: Request, res: Response) { return run(res, () => AiVisibility.testEngine(String(req.params.engine), ownerOnly(req))); }
  static aiPromptAdd(req: Request, res: Response) { return run(res, () => AiVisibility.addPrompt(req.body || {}, who(req))); }
  static aiPromptSet(req: Request, res: Response) { return run(res, () => AiVisibility.setPrompt(id(req), req.body || {}, who(req))); }
  static aiRun(req: Request, res: Response) { return run(res, () => AiVisibility.runNow(ownerOnly(req))); }
  static aiAnswer(req: Request, res: Response) { return run(res, () => AiVisibility.answer(id(req))); }
  // 2.3.0 second brand beside TenderHub. Switching a brand on or off is the owner's.
  static brands(_req: Request, res: Response) { return run(res, () => BrandListings.dashboard()); }
  static brandSettings(req: Request, res: Response) { return run(res, () => BrandListings.updateSettings(String(req.params.brand), req.body || {}, ownerOnly(req))); }
  static brandMapping(req: Request, res: Response) { return run(res, () => BrandListings.setMapping(String(req.params.brand), id(req), req.body?.config === undefined ? undefined : req.body.config, who(req))); }
  static brandAdd(req: Request, res: Response) { return run(res, async () => (await import("../services/backlinks/brand-store.js")).BrandStore.add(req.body?.url, ownerOnly(req))); }
  static brandUpdate(req: Request, res: Response) { return run(res, async () => (await import("../services/backlinks/brand-store.js")).BrandStore.update(String(req.params.brand), req.body || {}, ownerOnly(req))); }
  static brandArchive(req: Request, res: Response) { return run(res, async () => (await import("../services/backlinks/brand-store.js")).BrandStore.archive(String(req.params.brand), ownerOnly(req))); }
  static brandPreview(req: Request, res: Response) { return run(res, () => BrandListings.preview(String(req.params.brand), id(req), who(req))); }
  static growth(req:Request,res:Response){return run(res,()=>growthReport(Number(req.query.offset),Number(req.query.limit)));}
  static history(req:Request,res:Response){return run(res,async()=>queryAll("SELECT * FROM backlink_check_history WHERE link_id=? ORDER BY id DESC LIMIT 50 OFFSET ?",[id(req),Math.max(0,Math.floor(Number(req.query.offset))||0)]));}
  static autonomy(_req: Request, res: Response) { return run(res, () => Autonomy.dashboard()); }
  static autonomyAuthorize(req: Request, res: Response) { return run(res, () => Autonomy.authorize(String(req.body?.confirm || ""), ownerOnly(req))); }
  static autonomyDisable(req: Request, res: Response) { return run(res, () => Autonomy.disable(who(req))); }
  static autonomySettings(req: Request, res: Response) { return run(res, () => Autonomy.updateSettings(req.body || {}, ownerOnly(req))); }
  static autonomyStop(req: Request, res: Response) { return run(res, () => Autonomy.stop(String(req.body?.reason || ""), who(req))); }
  static autonomyResume(req: Request, res: Response) { return run(res, () => Autonomy.resume(ownerOnly(req))); }
  static autonomyRun(req: Request, res: Response) { return run(res, () => Autonomy.cycle(who(req), true)); }
  static autonomyReview(req: Request, res: Response) { return run(res, () => Autonomy.review(Array.isArray(req.body?.site_ids) ? req.body.site_ids.map(Number) : undefined)); }
  static autonomyConfigure(req: Request, res: Response) { return run(res, () => Autonomy.configure(id(req), who(req))); }
  static backups(_req: Request, res: Response) { return run(res, () => Autonomy.backups()); }
  static backupNow(_req: Request, res: Response) { return run(res, () => Autonomy.backupNow("manual")); }
  static excludeSite(req: Request, res: Response) {
    return run(res, async () => {
      const reason = String(req.body?.reason || "").trim();
      if (reason.length < 3) throw new BacklinkError("Give the reason for excluding the website.");
      await BacklinkRegistry.exclude(id(req), reason, who(req));
      return publicSite(await BacklinkRegistry.get(id(req)));
    });
  }
  static reactivateSite(req: Request, res: Response) { return run(res, async () => publicSite(await BacklinkRegistry.reactivate(id(req), who(req)))); }
  static sheetPosterAds(_req: Request, res: Response) { return run(res, () => posterAdRows()); }
  static sheetLiveLinks(_req: Request, res: Response) { return run(res, () => liveLinkRows()); }
  static async sheetExport(req: Request, res: Response) {
    try {
      if (req.params.list !== "live-links" && req.params.list !== "poster-ads") {
        res.status(404).json({ success: false, error: "Unknown list. Use poster-ads or live-links." });
        return;
      }
      const list = req.params.list;
      const { file } = await campaignXlsx(list);
      res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("content-disposition", `attachment; filename="tenderhub-${list}-${new Date().toISOString().slice(0, 10)}.xlsx"`);
      res.setHeader("cache-control", "no-store");
      res.end(file);
    } catch {
      res.status(500).json({ success: false, error: "Export could not be made." });
    }
  }
  static bulkStart(req: Request,res: Response){return run(res,()=>BacklinkBulk.start(Number(req.body?.count ?? 54),req.body?.approve_content===true,who(req),Array.isArray(req.body?.site_ids)?req.body.site_ids.map(Number):undefined,req.body?.action==='check_only'));}
  static bulkStatus(_req: Request,res: Response){return run(res,()=>BacklinkBulk.status());}
  static bulkTargets(_req: Request,res: Response){return run(res,()=>BacklinkBulk.targets());}
  static bulkPromote(req: Request,res: Response){return run(res,()=>BacklinkBulk.promote(id(req),who(req),req.body?.approve_content===true));}
  static chromiumCheck(req: Request, res: Response) { return run(res, () => ChromiumVerification.check(id(req),who(req))); }
  static chromiumOpen(req: Request, res: Response) { return run(res, () => ChromiumVerification.open(id(req),who(req))); }
  static chromiumStatus(req: Request, res: Response) { return run(res, () => ChromiumVerification.status(String(req.params.sessionId))); }
  static chromiumInput(req: Request, res: Response) { return run(res, () => ChromiumVerification.input(String(req.params.sessionId),req.body || {})); }
  static chromiumComplete(req: Request, res: Response) { return run(res, () => ChromiumVerification.complete(String(req.params.sessionId),who(req))); }
  static chromiumClose(req: Request, res: Response) { return run(res, () => ChromiumVerification.close(String(req.params.sessionId))); }

  // Human-in-the-loop onboarding
  static humanOverview(_req: Request, res: Response) { return run(res, () => humanOverview()); }
  static humanQueueStart(req: Request, res: Response) { return run(res, () => ChromiumVerification.startQueue(Array.isArray(req.body?.site_ids) ? req.body.site_ids.map(Number) : [], who(req))); }
  static humanQueueStop(_req: Request, res: Response) { return run(res, async () => ChromiumVerification.stopQueue()); }
  static humanStep(req: Request, res: Response) { return run(res, () => setHumanStep(id(req), req.body?.kind ? String(req.body.kind) : null, String(req.body?.note || ""), who(req))); }
  static humanStatuses(_req: Request, res: Response) { return run(res, () => refreshHumanStatuses()); }
  static humanStatus(req: Request, res: Response) { return run(res, () => setBlocked(id(req), req.body?.status === "BLOCKED", String(req.body?.note || ""), who(req))); }
  static sessionCheck(req: Request, res: Response) { return run(res, () => checkSavedSession(id(req))); }
  static sessionForget(req: Request, res: Response) { return run(res, () => forgetSession(id(req), who(req))); }
  static workflowReview(req: Request, res: Response) { return run(res, () => reviewWorkflow(id(req), who(req))); }
  static approveFirstLive(req: Request, res: Response) { return run(res, () => approveFirstLive(id(req), who(req))); }
  static testFill(req: Request, res: Response) { return run(res, () => testFill(id(req), who(req))); }
  static async chromiumFrame(req: Request, res: Response) {
    try { const data=await ChromiumVerification.frame(String(req.params.sessionId)); res.setHeader('Cache-Control','no-store');res.type('image/jpeg').send(data); }
    catch(error) { res.status(error instanceof BacklinkError ? error.status : 500).json({success:false,error:error instanceof BacklinkError ? error.message : 'Browser frame unavailable.'}); }
  }
  static identification(_req: Request, res: Response) { return run(res, () => PublicationIdentification.status()); }
  static identify(_req: Request, res: Response) { return run(res, () => PublicationIdentification.runDue()); }
  static summary(_req: Request, res: Response) { return run(res, backlinkSummary); }
  static activity(req: Request, res: Response) { return run(res, () => backlinkActivity(Number(req.query.limit) || 100)); }

  // Sites
  static sites(_req: Request, res: Response) { return run(res, () => BacklinkRegistry.list()); }
  static createSite(req: Request, res: Response) { return run(res, async () => publicSite(await BacklinkRegistry.create(req.body || {}, who(req)))); }
  static updateSite(req: Request, res: Response) { return run(res, async () => publicSite(await BacklinkRegistry.update(id(req), req.body || {}, who(req)))); }
  static deleteSite(req: Request, res: Response) { return run(res, async () => { await BacklinkRegistry.remove(id(req), who(req)); return { deleted: true }; }); }
  static importSites(req: Request, res: Response) {
    return run(res, () => {
      if (typeof req.body?.csv !== "string" || req.body.csv.length > 2_000_000) throw new BacklinkError("Send the CSV text as { csv }.");
      return BacklinkRegistry.importCsv(req.body.csv, who(req));
    });
  }
  static importAdditionalSites(req: Request, res: Response) {
    return run(res, async () => {
      const csv = await fs.promises.readFile(path.resolve("data/backlink-additional.csv"), "utf8");
      return BacklinkRegistry.importCsv(csv, who(req), true);
    });
  }
  /** Finds new free sites, then checks each one in the background (read-only form + terms check). */
  static discoverSites(req: Request, res: Response) {
    return run(res, async () => {
      const result = await discoverFreeSites(who(req));
      if (result.added.length) void checkCandidates(result.added.map((s) => s.id), who(req)).catch(() => undefined);
      return { ...result, checking: result.added.length > 0 };
    });
  }
  static discovery(_req: Request, res: Response) { return run(res, () => discoveryStatus()); }
  /** Real published listing links (live mode). ?scope=all also lists submissions still under the site's review. */
  static publishedLinks(req: Request, res: Response) { return run(res, () => publishedRows(req.query.scope === "all" ? "all" : "live")); }
  static async publishedExport(req: Request, res: Response) {
    try {
      const scope = req.query.scope === "all" ? "all" : "live";
      const { file } = await publishedXlsx(scope);
      const name = `tenderhub-${scope === "all" ? "submissions" : "published-links"}-${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("content-disposition", `attachment; filename="${name}"`);
      res.setHeader("cache-control", "no-store");
      res.end(file);
    } catch {
      res.status(500).json({ success: false, error: "Export could not be made." });
    }
  }
  static checkFreeSites(req: Request, res: Response) {
    return run(res, async () => {
      const ids = Array.isArray(req.body?.site_ids) ? req.body.site_ids.map(Number) : undefined;
      void checkCandidates(ids, who(req)).catch(() => undefined);
      return { started: true, status: await discoveryStatus() };
    });
  }
  static automationPolicy(req: Request, res: Response) {
    const b = req.body || {};
    return run(res, async () => publicSite(await BacklinkRegistry.setAutomationPolicy(id(req), b.policy, b.publisher, b.terms_confirmed === true, who(req))));
  }
  static verifications(req: Request, res: Response) { return run(res, () => siteVerifications(id(req))); }

  // Credentials: write-only. Responses carry hints and status, never secrets.
  static sharedIdentity(_req: Request, res: Response) { return run(res, () => BacklinkCredentials.sharedStatus()); }
  static setSharedIdentity(req: Request, res: Response) { return run(res, () => BacklinkCredentials.setShared(req.body || {}, who(req))); }
  static setSiteCredential(req: Request, res: Response) {
    const b = req.body || {};
    return run(res, () => BacklinkCredentials.setForSite(id(req), { useShared: b.use_shared === true, secret: b.use_shared ? undefined : b.secret }, who(req)));
  }
  static clearSiteCredential(req: Request, res: Response) { return run(res, async () => { await BacklinkCredentials.clearForSite(id(req), who(req)); return { cleared: true }; }); }

  // Network + verification
  static network(_req: Request, res: Response) { return run(res, async () => ({ ...BacklinkNetwork.describe(), history: await BacklinkNetwork.history(20) })); }
  static networkCheck(_req: Request, res: Response) { return run(res, () => BacklinkNetwork.healthCheck()); }
  static probe(req: Request, res: Response) { return run(res, () => BacklinkProbe.probeSite(id(req), who(req))); }
  static probeAll(req: Request, res: Response) {
    return run(res, async () => {
      const sites = (await BacklinkRegistry.list()).filter((s: any) => s.enabled);
      const limit = Math.min(Number(req.body?.limit) || sites.length, 100);
      const results = [];
      for (const s of sites.slice(0, limit)) {
        try { results.push(await BacklinkProbe.probeSite(s.id, who(req))); }
        catch (e) { results.push({ site_id: s.id, outcome: "error", reason: (e as Error).message }); }
      }
      return { probed: results.length, results };
    });
  }
  static testLogin(req: Request, res: Response) { return run(res, () => BacklinkBrowser.testLogin(id(req), who(req))); }
  static autoRegister(req: Request, res: Response) {
    const b = req.body || {};
    return run(res, async () => publicSite(await BacklinkRegistry.setAutoRegister(id(req), b.enabled === true, b.terms_confirmed === true, who(req))));
  }
  static register(req: Request, res: Response) { return run(res, () => BacklinkRegistration.register(id(req), who(req))); }
  static ensureAccount(req: Request, res: Response) { return run(res, () => BacklinkAccounts.ensure(id(req), who(req))); }
  static runAccounts(req: Request, res: Response) { return run(res, () => BacklinkAccounts.runDue(Number(req.body?.limit) || 3, who(req))); }
  // Gmail mailbox for verification emails (app password is write-only)
  static mailboxes(_req: Request, res: Response) { return run(res, () => BacklinkMailbox.list()); }
  /** Claude custom connector: status and masked URL; the full URL only through connectorReveal (logged). */
  static connector(_req: Request, res: Response) { return run(res, () => connectorStatus()); }
  static connectorReveal(req: Request, res: Response) { return run(res, () => connectorReveal(who(req))); }
  static setMailbox(req: Request, res: Response) { return run(res, () => BacklinkMailbox.set(req.body || {}, who(req))); }
  static testMailbox(req: Request, res: Response) { return run(res, () => BacklinkMailbox.test(String(req.body?.email || ""), who(req))); }
  static removeMailbox(req: Request, res: Response) { return run(res, async () => { await BacklinkMailbox.remove(String(req.body?.email || ""), who(req)); return { removed: true }; }); }
  static findVerificationEmail(req: Request, res: Response) {
    return run(res, async () => {
      const siteId = id(req);
      const f = await BacklinkMailbox.findVerification(siteId, await BacklinkMailbox.registeredSince(siteId));
      // The code itself is never returned.
      return f.found ? { found: true, subject: f.subject, from: f.from, received: f.received, folder: f.folder, link: f.code ? "(emailed code)" : maskLink(f.url) } : f;
    });
  }
  static completeEmailVerification(req: Request, res: Response) { return run(res, () => BacklinkMailbox.completeVerification(id(req), who(req))); }
  static checkSession(req: Request, res: Response) { return run(res, () => BacklinkBrowser.checkSession(id(req))); }
  static humanSession(req: Request, res: Response) {
    return run(res, async () => ({started:true,...await ChromiumVerification.open(id(req),who(req)),note:'Use Verify in browser on this website row in the dashboard to complete the check and save the session.'}));
  }

  // Content
  static rankedTenders(req: Request, res: Response) { return run(res, () => BacklinkContent.rankedTenders(Number(req.query.limit) || 10)); }
  // Ad posters (images; only files inside the posters folder are ever served)
  static async posterPreview(req: Request, res: Response) {
    try {
      const format = String(req.query.format || "portrait") as AdPosterFormat;
      if (!(format in AD_POSTER_FORMATS)) return res.status(400).json({ success: false, error: "format must be portrait, square or landscape." });
      const img = await renderAdPoster({ format, variant: Number(req.query.variant) || 0 });
      res.setHeader("content-type", "image/jpeg"); res.setHeader("cache-control", "no-store"); res.end(img);
    } catch (e) {
      console.error("[Backlinks] Poster preview failed:", e instanceof Error ? e.message.split("\n")[0] : e);
      res.status(500).json({ success: false, error: "Poster could not be rendered." });
    }
  }
  static async contentPoster(req: Request, res: Response) {
    try {
      const row = await BacklinkContent.get(id(req));
      const file = row.poster_path ? path.resolve(row.poster_path) : "";
      const root = path.resolve(CONFIG.POSTERS_DIR) + path.sep;
      if (!file || !file.startsWith(root) || !fs.existsSync(file)) return res.status(404).json({ success: false, error: "This content has no poster." });
      res.setHeader("content-type", "image/jpeg"); res.setHeader("cache-control", "no-store"); fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (e instanceof BacklinkError) return res.status(e.status).json({ success: false, error: e.message });
      res.status(500).json({ success: false, error: "Poster could not be read." });
    }
  }
  static inspectForm(req: Request, res: Response) { return run(res, () => inspectForm(id(req), typeof req.body?.url === "string" ? req.body.url : undefined, who(req))); }
  static readPage(req: Request, res: Response) { return run(res, () => readSitePage(id(req), typeof req.body?.url === "string" ? req.body.url : undefined, who(req))); }
  /** Screenshot a test or live run took (only files inside the artifacts folder). */
  static async publicationArtifact(req: Request, res: Response) {
    try {
      const row = await queryOne<any>("SELECT artifact_path FROM backlink_publications WHERE id = ?", [id(req)]);
      const file = row?.artifact_path ? path.resolve(row.artifact_path) : "";
      const root = path.resolve(CONFIG.BACKLINK_ARTIFACTS_DIR) + path.sep;
      if (!file || !file.startsWith(root) || !fs.existsSync(file)) return res.status(404).json({ success: false, error: "No screenshot for this publication." });
      res.setHeader("content-type", "image/png"); res.setHeader("cache-control", "no-store"); fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (e instanceof BacklinkError) return res.status(e.status).json({ success: false, error: e.message });
      res.status(500).json({ success: false, error: "Screenshot could not be read." });
    }
  }
  // Weekly ad schedule
  static schedule(_req: Request, res: Response) { return run(res, () => BacklinkSchedule.status()); }
  static setSchedule(req: Request, res: Response) { return run(res, () => BacklinkSchedule.update(req.body || {}, who(req))); }
  static overview(_req: Request, res: Response) { return run(res, () => backlinkOverview()); }
  static reports(_req: Request, res: Response) { return run(res, () => BacklinkSchedule.reports(30)); }
  static posterLibrary(_req: Request, res: Response) { return run(res, async () => ({ stats: await PosterLibrary.stats(), posters: await PosterLibrary.list(300) })); }
  static async libraryPosterImage(req: Request, res: Response) {
    try {
      const row = await queryOne<{ poster_path: string }>("SELECT poster_path FROM backlink_posters WHERE id = ?", [id(req)]);
      const file = row?.poster_path ? path.resolve(row.poster_path) : "";
      const root = path.resolve(CONFIG.POSTERS_DIR) + path.sep;
      if (!file || !file.startsWith(root) || !fs.existsSync(file)) return res.status(404).json({ success: false, error: "Poster file not found." });
      res.setHeader("content-type", "image/jpeg"); res.setHeader("cache-control", "private, max-age=3600"); fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (e instanceof BacklinkError) return res.status(e.status).json({ success: false, error: e.message });
      res.status(500).json({ success: false, error: "Poster could not be read." });
    }
  }
  static discoverySources(_req: Request, res: Response) { return run(res, () => DiscoverySources.list(300)); }
  static addDiscoverySources(req: Request, res: Response) {
    return run(res, () => {
      const raw = req.body?.urls;
      const urls = Array.isArray(raw) ? raw.map(String) : String(raw || "").split(/[\s,]+/).filter(Boolean);
      return DiscoverySources.add({ urls, kind: req.body?.kind, region: req.body?.region, label: req.body?.label }, who(req));
    });
  }
  static approvePending(req: Request, res: Response) {
    return run(res, async () => {
      const ids = Array.isArray(req.body?.content_ids) ? req.body.content_ids.map(Number).filter((n: number) => Number.isSafeInteger(n) && n > 0) : undefined;
      return { ...(await BacklinkSchedule.approvePending(who(req), ids)), status: await BacklinkSchedule.status() };
    });
  }
  static runSchedule(req: Request, res: Response) { return run(res, async () => ({ ...(await BacklinkSchedule.tick(who(req), true)), status: await BacklinkSchedule.status() })); }
  static content(req: Request, res: Response) {
    return run(res, async () => (await BacklinkContent.list({ siteId: Number(req.query.site_id) || undefined, status: typeof req.query.status === "string" ? req.query.status : undefined }))
      .map((c: any) => ({ ...c, answer_ready: answerReadiness(c.description) })));
  }
  static generate(req: Request, res: Response) {
    const b = req.body || {};
    return run(res, () => BacklinkContent.generate(id(req), { kind: b.kind, tenderId: Number(b.tender_id) || undefined, withPoster: b.with_poster !== false, ...(b.brand !== undefined ? { brand: String(b.brand) } : {}) }, who(req)));
  }
  static editContent(req: Request, res: Response) { return run(res, () => BacklinkContent.edit(id(req), req.body || {}, who(req))); }
  static approveContent(req: Request, res: Response) { return run(res, () => BacklinkContent.approve(id(req), who(req))); }
  static rejectContent(req: Request, res: Response) { return run(res, () => BacklinkContent.reject(id(req), who(req))); }
  static verifyContent(req: Request, res: Response) {
    return run(res, async () => {
      const content = await BacklinkContent.get(id(req));
      const site = await BacklinkRegistry.get(content.site_id);
      const checks = await finalVerification(site, content, req.body?.mode === "live" ? "live" : "test");
      return { ok: checks.every((c) => c.ok), checks };
    });
  }

  // Publishing
  static publications(_req: Request, res: Response) { return run(res, () => BacklinkWorker.list()); }
  static queue(req: Request, res: Response) { return run(res, () => BacklinkWorker.queue(id(req), req.body?.mode === "live" ? "live" : "test", who(req))); }
  static runWorker(req: Request, res: Response) { return run(res, () => BacklinkWorker.runDue(Number(req.body?.limit) || 5, who(req))); }
  static recordManual(req: Request, res: Response) {
    return run(res, () => {
      if (typeof req.body?.live_url !== "string") throw new BacklinkError("live_url is required.");
      return BacklinkWorker.recordManual(id(req), req.body.live_url, who(req));
    });
  }
  static cancel(req: Request, res: Response) { return run(res, async () => { await BacklinkWorker.cancel(id(req), who(req)); return { cancelled: true }; }); }
  static retry(req: Request, res: Response) { return run(res, async () => { await BacklinkWorker.retry(id(req), who(req)); return { requeued: true }; }); }
  static notListed(req: Request, res: Response) { return run(res, async () => { await BacklinkWorker.markNotListed(id(req), String(req.body?.reason || ""), who(req)); return { not_listed: true }; }); }

  // Monitoring
  static links(_req: Request, res: Response) { return run(res, () => BacklinkMonitor.list()); }
  static trackLink(req: Request, res: Response) {
    return run(res, () => {
      if (typeof req.body?.page_url !== "string") throw new BacklinkError("page_url is required.");
      return BacklinkMonitor.track(id(req), req.body.page_url, null, who(req));
    });
  }
  static checkLink(req: Request, res: Response) { return run(res, () => BacklinkMonitor.check(id(req))); }
  static runMonitor(req: Request, res: Response) { return run(res, () => BacklinkMonitor.runDue(Number(req.body?.limit) || 25, Number(req.body?.older_than_hours ?? 24))); }
}
