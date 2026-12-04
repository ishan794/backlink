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
import { backlinkActivity, backlinkSummary, siteVerifications } from "../services/backlinks/summary.js";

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

export class BacklinksController {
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
  static setMailbox(req: Request, res: Response) { return run(res, () => BacklinkMailbox.set(req.body || {}, who(req))); }
  static testMailbox(req: Request, res: Response) { return run(res, () => BacklinkMailbox.test(String(req.body?.email || ""), who(req))); }
  static removeMailbox(req: Request, res: Response) { return run(res, async () => { await BacklinkMailbox.remove(String(req.body?.email || ""), who(req)); return { removed: true }; }); }
  static findVerificationEmail(req: Request, res: Response) {
    return run(res, async () => {
      const siteId = id(req);
      const f = await BacklinkMailbox.findVerification(siteId, await BacklinkMailbox.registeredSince(siteId));
      return f.found ? { found: true, subject: f.subject, from: f.from, received: f.received, folder: f.folder, link: maskLink(f.url) } : f;
    });
  }
  static completeEmailVerification(req: Request, res: Response) { return run(res, () => BacklinkMailbox.completeVerification(id(req), who(req))); }
  static checkSession(req: Request, res: Response) { return run(res, () => BacklinkBrowser.checkSession(id(req))); }
  static humanSession(req: Request, res: Response) {
    // Starts a visible window on the engine host and returns immediately.
    return run(res, async () => {
      const siteId = id(req);
      await BacklinkRegistry.get(siteId);
      void BacklinkBrowser.openForHuman(siteId, who(req), Number(req.body?.timeout_minutes) || 10)
        .catch((e) => console.error("[Backlinks] Human session failed:", (e as Error).message.split("\n")[0]));
      return { started: true, note: "A browser window opened on the engine host. Complete any check and sign in; the session is saved automatically." };
    });
  }

  // Content
  static rankedTenders(req: Request, res: Response) { return run(res, () => BacklinkContent.rankedTenders(Number(req.query.limit) || 10)); }
  static content(req: Request, res: Response) { return run(res, () => BacklinkContent.list({ siteId: Number(req.query.site_id) || undefined, status: typeof req.query.status === "string" ? req.query.status : undefined })); }
  static generate(req: Request, res: Response) {
    const b = req.body || {};
    return run(res, () => BacklinkContent.generate(id(req), { kind: b.kind, tenderId: Number(b.tender_id) || undefined, withPoster: b.with_poster !== false }, who(req)));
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
