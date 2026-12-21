import { brandActive, brandFor, brandGone, DEFAULT_BRAND, isBrandTarget } from "./brands.js";
import { ensureBrands } from "./brand-store.js";
import { policyHold } from "./qualification.js";
import { permitted } from "./public-web.js";
import { isPaidOnly } from "./common.js";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { CONFIG } from "../../config/env.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkCredentials } from "./credentials.js";
import { BacklinkContent, ContentRules } from "./content.js";
import { BacklinkNetwork } from "./network.js";
import { BacklinkBrowser } from "./browser.js";
import { BacklinkMonitor } from "./monitor.js";
import { publisherFor, PublishError, allowsOnlyOneListing, requiresSiteCredential } from "./publishers.js";
import { BacklinkError, fromSql, logActivity, redact, sqlNow, sqlTime } from "./common.js";
import { FIRST_LIVE_CHECK, needsFirstLiveApproval } from "./first-approval.js";
import { SiteLocks } from "./locks.js";
import { PosterLibrary } from "./posters.js";
import { emergencyStopped } from "./autonomy-stop.js";

/** Reserve capacity durably before outbound live work. Tests and verification never consume quota. */
export async function reserveSend(day:string,siteId:number,id:number,limit:number){
  const res=await execute(`INSERT OR IGNORE INTO backlink_send_budget(day,site_id,publication_id)
    SELECT ?,?,? WHERE (SELECT COUNT(*) FROM backlink_send_budget WHERE day=?)<?`,[day,siteId,id,day,limit]);
  if(res.changes)return true;
  return !!await queryOne("SELECT 1 FROM backlink_send_budget WHERE day=? AND site_id=? AND publication_id=?",[day,siteId,id]);
}

const MAX_ATTEMPTS = 3;
const STALE_CLAIM_MS = 15 * 60_000;
const BACKOFF_MS = [5 * 60_000, 30 * 60_000, 2 * 3_600_000];

export interface CheckResult { name: string; ok: boolean; detail: string }

/**
 * Final verification immediately before publishing. Any failed check stops
 * the publication and the reason is stored.
 */
export async function finalVerification(site: any, content: any, mode: "test" | "live"): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const add = (name: string, ok: boolean, detail: string) => { checks.push({ name, ok, detail }); return ok; };
  // A second brand uses its own form mapping for this website and its own on/off switch; TenderHub is unchanged.
  await ensureBrands();
  const brand = brandFor(content.brand);
  const second = brand.key !== DEFAULT_BRAND;
  if (brandGone(content.brand) || !brandActive(brand)) { add("brand_active", false, "The website this post was written for is not in use (not confirmed, or stopped by the owner)."); return checks; }
  if (second) {
    const { BrandListings } = await import("./brand-listings.js");
    const own = await BrandListings.siteFor(brand, site);
    if (!add("brand_mapping", !!own.site, own.site ? `${brand.name} form mapping is ready for this website.` : own.reason)) return checks;
    site = own.site;
    if (mode === "live" && !add("brand_enabled", (await BrandListings.settings(brand.key)).enabled, `${brand.name} publishing is switched off.`)) return checks;
  }

  if (!add("site_enabled", Boolean(site.enabled), site.enabled ? "Site is enabled." : "Site is disabled.")) return checks;
  if (!add("content_approved", content.status === "APPROVED", content.status === "APPROVED" ? `Approved by ${content.approved_by}.` : `Content status is ${content.status}; approval required.`)) return checks;
  if (!add("mode", mode === "test" || CONFIG.BACKLINK_MODE === "live", mode === "test" ? "Test mode: nothing will be submitted." : CONFIG.BACKLINK_MODE === "live" ? "Live mode enabled." : "Engine is in test mode (BACKLINK_MODE=test); live publishing is disabled.")) return checks;

  if (mode === "live") {
    const hold=policyHold(site);
    if (!add("permission",!hold && !isPaidOnly(site.cost) && !(await emergencyStopped()),hold||"Review publishing authorization and emergency stop.")) return checks;
    if (site.automation_policy === "browser_permitted" && site.publish_config_json) {
      const cfg=JSON.parse(site.publish_config_json);
      if (cfg.auto_configured) {
        const policy=await queryOne("SELECT enabled,emergency_stop FROM backlink_autonomy WHERE id=1");
        if (!add("authorization",!!policy?.enabled && !policy.emergency_stop && process.env.BACKLINK_AUTONOMY_DISABLED!=="true", "Autonomous authorization required.")) return checks;
        if (!add("terms",!!cfg.auto_configured.terms_url && Date.parse(cfg.auto_configured.at)>Date.now()-7*86400000,"Terms verification missing or older than seven days.")) return checks;
        try { await permitted(cfg.url); } catch { add("robots",false,"Site policy cannot be verified. Human review required."); return checks; }
      }
    }
    if (!add("existing_listing",!await queryOne("SELECT id FROM backlink_links WHERE site_id=? AND COALESCE(brand,'tenderhub')=? LIMIT 1",[site.id,brand.key]),"A tracked listing prevents repeat submission.")) return checks;
  }
  const finder = await queryOne<{ verdict: string | null; verdict_reason: string | null }>("SELECT verdict, verdict_reason FROM backlink_discovery_candidates WHERE site_id = ?", [site.id]);
  if (finder && !add("finder_verdict", finder.verdict === "ready_to_map", finder.verdict === "ready_to_map" ? "Finder form and rules check is ready for staff review." : finder.verdict_reason || "Finder review is incomplete.")) return checks;

  const rules: ContentRules = site.content_rules_json ? JSON.parse(site.content_rules_json) : {};
  const lenOk = (!rules.max_title || content.title.length <= rules.max_title)
    && (!rules.max_description || content.description.length <= rules.max_description)
    && (!rules.min_description || content.description.length >= rules.min_description);
  add("content_rules", lenOk, lenOk ? "Title and description fit the site's limits." : "Title or description is outside the site's length limits.");
  add("links_permitted", site.backlink_availability !== "no", site.backlink_availability === "no" ? "This site does not accept external links." : `Backlinks: ${site.backlink_availability}.`);
  if (second) add("brand_link", isBrandTarget(brand, content.target_url), `Target: ${content.target_url}`);
  else add("tenderhub_link", /^https:\/\/(www\.)?tenderhub\.lk(\/|$)/.test(content.target_url), `Target: ${content.target_url}`);
  if (content.tender_id) {
    const t = await queryOne<any>("SELECT closing_at FROM tenders WHERE id = ?", [content.tender_id]);
    const open = t && fromSql(t.closing_at) > Date.now();
    add("tender_still_open", Boolean(open), open ? "Promoted tender is still open." : "Promoted tender has closed; content is out of date.");
  }

  try { const ip = await BacklinkNetwork.assertHealthy(); add("egress", true, `Static egress ${ip ?? "ok"}.`); }
  catch (e) { add("egress", false, (e as Error).message); }

  const publisher = publisherFor(site);
  if (!publisher) {
    add("publisher", true, "Manual site: a person submits and records the live URL.");
    return checks;
  }
  const secret = second
    ? await (await import("./brand-listings.js")).BrandListings.brandSecret(brand, site).catch((e) => { add("credentials", false, (e as Error).message); return null; })
    : requiresSiteCredential(site)
    ? await BacklinkCredentials.resolve(site.id).catch((e) => { add("credentials", false, (e as Error).message); return null; })
    : null;
  if (!secret && checks.some((c) => c.name === "credentials")) return checks;
  if (site.automation_policy === "browser_permitted") {
    const formCfg = site.publish_config_json ? JSON.parse(site.publish_config_json) : null;
    if (formCfg?.creates_account || formCfg?.no_login) {
      // The listing form signs the account up itself, or is a public form, so
      // no earlier session is expected.
      if (formCfg.creates_account && !add("account", !!secret?.password, secret?.password ? "The listing form creates the account with this site's credential." : "The site's credential has no password.")) return checks;
    } else {
      const session = await BacklinkBrowser.checkSession(site.id);
      if (!add("authenticated", session.valid, session.reason)) return checks;
    }
  }
  if (mode === "live" && await needsFirstLiveApproval(site)) {
    add(FIRST_LIVE_CHECK, false, "First live post on this website: a person approves it after checking the test-fill screenshot (Human steps → Pending approvals).");
    return checks;
  }
  // A directory that accepts one listing per business must not receive a
  // second submission, including when the first result is still under review.
  if (second || allowsOnlyOneListing(site)) {
    const prior = await queryOne<any>("SELECT p.id, p.status FROM backlink_publications p JOIN backlink_content c ON c.id = p.content_id WHERE p.site_id = ? AND p.content_id != ? AND p.mode = 'live' AND p.status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW','PUBLISHING','NEEDS_REVIEW') AND COALESCE(c.brand,'tenderhub') = ?", [site.id, content.id, brand.key]);
    if (!add("no_existing_listing", !prior, prior ? `A listing was already submitted here (publication #${prior.id}, ${prior.status}).` : "No earlier live listing on this site.")) return checks;
  }
  try {
    const notes = await publisher.preflight({ site, content, secret, mode });
    add("publish_page", true, notes.join(" "));
  } catch (e) {
    add("publish_page", false, (e as Error).message);
  }
  return checks;
}

export class BacklinkWorker {
  /**
   * Queue one approved item. The idempotency key makes a repeat request (or a
   * restart mid-request) return the existing publication instead of a second
   * submission.
   */
  static async queue(contentId: number, mode: "test" | "live", actor: string) {
    const content = await BacklinkContent.get(contentId);
    const site = await BacklinkRegistry.get(content.site_id);
    if (content.status !== "APPROVED") throw new BacklinkError("Approve the content before publishing.", 409);
    if (mode === "live" && CONFIG.BACKLINK_MODE !== "live") throw new BacklinkError("Live publishing is disabled: the engine runs with BACKLINK_MODE=test.", 409);
    const key = `${site.id}:${content.content_hash}:${mode}`;
    const existing = await queryOne<any>("SELECT * FROM backlink_publications WHERE idempotency_key = ?", [key]);
    if (existing) return existing;
    if (mode === "live") {
      const live = await queryOne<any>("SELECT id FROM backlink_publications WHERE site_id = ? AND content_id = ? AND mode = 'live' AND status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW','PUBLISHING','NEEDS_REVIEW')", [site.id, contentId]);
      if (live) throw new BacklinkError("This content is already published or in progress on this site.", 409);
      // One listing per website (the default): refuse while another listing is pending or live there.
      await ensureBrands();
      if (brandGone(content.brand) || !brandActive(brandFor(content.brand))) throw new BacklinkError("The website this post was written for is not in use.", 409);
      const second = brandFor(content.brand).key !== DEFAULT_BRAND;
      if (!second && allowsOnlyOneListing(site) && await SiteLocks.held(site.id)) {
        throw new BacklinkError("This website accepts one listing and a listing is already pending or live there.", 409);
      }
      // One listing per website for each brand: the site lock above is TenderHub's, so a second brand checks its own posts.
      if (second && await queryOne("SELECT p.id FROM backlink_publications p JOIN backlink_content c ON c.id = p.content_id WHERE p.site_id = ? AND p.mode = 'live' AND p.status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW','PUBLISHING','NEEDS_REVIEW','QUEUED','RETRY','NEEDS_HUMAN') AND c.brand = ?", [site.id, content.brand])) {
        throw new BacklinkError("This brand already has a listing pending or live on this website.", 409);
      }
    }
    const manual = !publisherFor(site);
    const status = manual ? (mode === "test" ? "DRY_RUN" : "AWAITING_MANUAL") : "QUEUED";
    const res = await execute(
      `INSERT INTO backlink_publications (site_id, content_id, mode, status, idempotency_key, next_attempt_at, requested_by, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [site.id, contentId, mode, status, key, sqlNow(), actor, manual && mode === "test" ? "Manual site: test mode only confirms the content is ready." : null]);
    if (mode === "live" && brandFor(content.brand).key === DEFAULT_BRAND && allowsOnlyOneListing(site)) {
      try { await SiteLocks.acquire(site.id, res.lastInsertRowid); }
      catch (e) {
        // Another request took the lock between the check and the insert: keep the row as history, never submit it.
        await execute("UPDATE backlink_publications SET status = 'CANCELLED', last_error = ? WHERE id = ?", [(e as Error).message.slice(0, 300), res.lastInsertRowid]);
        throw e;
      }
    }
    if (mode === "live") await PosterLibrary.linkPublication(contentId, res.lastInsertRowid);
    await logActivity("backlink_publication", res.lastInsertRowid, "PUBLICATION_QUEUED", actor, { siteId: site.id, contentId, mode, status });
    return queryOne("SELECT * FROM backlink_publications WHERE id = ?", [res.lastInsertRowid]);
  }

  /** A person published on a manual site: record the live URL and start monitoring it. */
  static async recordManual(publicationId: number, liveUrl: string, actor: string) {
    const pub = await queryOne<any>("SELECT * FROM backlink_publications WHERE id = ?", [publicationId]);
    if (!pub) throw new BacklinkError(`Publication #${publicationId} not found.`, 404);
    if (!["AWAITING_MANUAL", "SUBMITTED_PENDING_REVIEW", "NEEDS_REVIEW"].includes(pub.status)) throw new BacklinkError(`Publication is ${pub.status}; a live URL cannot be recorded now.`, 409);
    await execute("UPDATE backlink_publications SET status = 'PUBLISHED', live_url = ?, published_at = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [liveUrl, sqlNow(), publicationId]);
    await execute("UPDATE backlink_content SET status = 'PUBLISHED' WHERE id = ?", [pub.content_id]);
    await logActivity("backlink_publication", publicationId, "PUBLISHED_MANUALLY", actor, { liveUrl });
    const link = await BacklinkMonitor.track(pub.site_id, liveUrl, publicationId, actor);
    return { publication: await queryOne("SELECT * FROM backlink_publications WHERE id = ?", [publicationId]), link };
  }

  static async cancel(publicationId: number, actor: string) {
    const res = await execute("UPDATE backlink_publications SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('QUEUED','RETRY','AWAITING_MANUAL','FAILED_VERIFICATION','NEEDS_HUMAN')", [publicationId]);
    if (!res.changes) {
      if (!(await queryOne("SELECT id FROM backlink_publications WHERE id = ?", [publicationId]))) throw new BacklinkError("Publication not found.", 404);
      throw new BacklinkError("Only queued, waiting or failed publications can be cancelled.", 409);
    }
    await logActivity("backlink_publication", publicationId, "PUBLICATION_CANCELLED", actor);
  }

  /** Re-queue after a human fixed the cause (re-login, edited content). Never for ambiguous submissions. */
  static async retry(publicationId: number, actor: string) {
    const pub = await queryOne<any>("SELECT p.id, p.mode, p.site_id FROM backlink_publications p WHERE p.id = ?", [publicationId]);
    if (!pub) throw new BacklinkError("Publication not found.", 404);
    if (pub.mode === "live") {
      const site = await BacklinkRegistry.get(pub.site_id);
      if (allowsOnlyOneListing(site)) await SiteLocks.acquire(site.id, publicationId);
    }
    const res = await execute(
      "UPDATE backlink_publications SET status = 'QUEUED', attempt_count = 0, next_attempt_at = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('FAILED','FAILED_VERIFICATION','NEEDS_HUMAN')",
      [sqlNow(), publicationId]);
    if (!res.changes) throw new BacklinkError("Only failed publications can be retried. Ambiguous submissions must be checked on the site and resolved by recording the URL.", 409);
    await logActivity("backlink_publication", publicationId, "PUBLICATION_REQUEUED", actor);
  }

  /**
   * Staff checked the site and the submission was not saved (e.g. the site's
   * error page): mark it failed so it can be fixed and retried. Never guesses.
   */
  static async markNotListed(publicationId: number, reason: string, actor: string) {
    const note = String(reason || "").trim().slice(0, 500);
    if (note.length < 5) throw new BacklinkError("Say what was checked on the site (reason).");
    const res = await execute(
      "UPDATE backlink_publications SET status = 'FAILED', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('SUBMITTED_PENDING_REVIEW','NEEDS_REVIEW') AND live_url IS NULL",
      [`Not listed (checked by ${actor}): ${note}`, publicationId]);
    if (!res.changes) throw new BacklinkError("Only submitted or needs-review publications without a live URL can be marked not listed.", 409);
    await logActivity("backlink_publication", publicationId, "PUBLICATION_NOT_LISTED", actor, { reason: note });
  }

  private static running = false;

  /** Process due publications. Safe to call repeatedly and after a restart. */
  static async runDue(limit = 5, actor = "SYSTEM_WORKER", { scheduledOnly = false, publicationIds = undefined as number[] | undefined } = {}) {
    if (this.running) return { skipped: "A backlink worker pass is already running." };
    // Emergency stop: live submissions wait; test fills (nothing submitted) still run.
    this.running = true;
    const stopped = await emergencyStopped().catch(()=>true);
    const summary = { processed: 0, published: 0, dry_run: 0, failed: 0, retry: 0, needs_human: 0, needs_review: 0, reclaimed: 0 };
    const scheduleScope = scheduledOnly
      ? " AND EXISTS (SELECT 1 FROM backlink_schedule_runs WHERE publication_id = backlink_publications.id)"
      : "";
    const ids = publicationIds?.filter(n=>Number.isSafeInteger(n)&&n>0);
    if(publicationIds && !ids?.length){this.running=false;return summary;}
    const publicationScope = ids ? " AND id IN (" + ids.join(",") + ")" : "";
    try {
      // A claim older than the lease means the process died mid-publish: the
      // site may or may not have the content, so a person must check it.
      const stale = await execute(
        `UPDATE backlink_publications SET status = 'NEEDS_REVIEW', last_error = 'Interrupted while publishing. Check the site, then record the URL or cancel.', updated_at = CURRENT_TIMESTAMP WHERE status = 'PUBLISHING' AND claimed_at < ?${scheduleScope}${publicationScope}`,
        [sqlTime(new Date(Date.now() - STALE_CLAIM_MS))]);
      summary.reclaimed = stale.changes;

      // A restart in test mode must not consume an approved live job.
      const modeScope = (scheduledOnly && CONFIG.BACKLINK_MODE !== "live") || stopped ? " AND mode = 'test'" : "";
      const due = await queryAll<any>(
        `SELECT id FROM backlink_publications WHERE status IN ('QUEUED','RETRY') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)${scheduleScope}${publicationScope}${modeScope} ORDER BY id LIMIT ?`,
        [sqlNow(), Math.min(limit, 20)]);
      for (const { id } of due) {
        const claim = await execute("UPDATE backlink_publications SET status = 'PUBLISHING', claimed_at = ?, attempt_count = attempt_count + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('QUEUED','RETRY')", [sqlNow(), id]);
        if (!claim.changes) continue; // another worker took it
        summary.processed++;
        let outcome: string;
        try { outcome = await this.processOne(id, actor); }
        catch {
          // Unknown outcomes must never be automatically resubmitted.
          await execute("UPDATE backlink_publications SET status='NEEDS_REVIEW',last_error='Worker interrupted. Check the existing submission before retrying.',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='PUBLISHING'",[id]);
          await logActivity("backlink_publication",id,"WORKER_INTERRUPTED",actor,{});
          outcome="needs_review";
        }
        (summary as any)[outcome] = ((summary as any)[outcome] || 0) + 1;
      }
    } finally {
      this.running = false;
    }
    return summary;
  }

  private static async processOne(id: number, actor: string): Promise<string> {
    const pub = await queryOne<any>("SELECT * FROM backlink_publications WHERE id = ?", [id]);
    let site = await BacklinkRegistry.get(pub.site_id);
    const content = await BacklinkContent.get(pub.content_id);
    await ensureBrands();
    const brand = brandFor(content.brand);
    const second = brand.key !== DEFAULT_BRAND;
    const finish = async (status: string, fields: Record<string, unknown>, action: string) => {
      const cols = Object.keys(fields);
      await execute(`UPDATE backlink_publications SET status = ?, ${cols.map((c) => `${c} = ?`).join(", ")}${cols.length ? "," : ""} updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [status, ...Object.values(fields), id]);
      await logActivity("backlink_publication", id, action, actor, { status, siteId: site.id, ...(fields.last_error ? { reason: fields.last_error } : {}) });
    };

    const checks = await finalVerification(site, content, pub.mode);
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) {
      const reason = failed.map((c) => `${c.name}: ${c.detail}`).join(" | ");
      const human = failed.some((c) => /security check|session|re-?authenticat|login|credential|api key|token/i.test(c.detail));
      await finish(human ? "NEEDS_HUMAN" : "FAILED_VERIFICATION", { last_error: redact(reason) }, "PUBLICATION_VERIFICATION_FAILED");
      return human ? "needs_human" : "failed";
    }

    let brandSettings: any = null;
    if (second) {
      // The checks above passed, so the brand's own mapping for this website exists.
      const { BrandListings } = await import("./brand-listings.js");
      const own = await BrandListings.siteFor(brand, site);
      if (!own.site) { await finish("FAILED_VERIFICATION", { last_error: own.reason }, "PUBLICATION_VERIFICATION_FAILED"); return "failed"; }
      site = own.site;
      brandSettings = await BrandListings.settings(brand.key);
    }
    const publisher = publisherFor(site);
    if (!publisher) {
      await finish("AWAITING_MANUAL", { last_error: "Automation is not enabled for this site; a person must publish and record the live URL." }, "PUBLICATION_AWAITING_MANUAL");
      return "needs_review";
    }
    const secret = second ? await (await import("./brand-listings.js")).BrandListings.brandSecret(brand, site, brandSettings)
      : requiresSiteCredential(site) ? await BacklinkCredentials.resolve(site.id) : null;
    try {
      if(pub.mode==="live" && await emergencyStopped()){
        await finish("NEEDS_HUMAN",{last_error:"Emergency stop before submission."},"PUBLICATION_HELD");
        return "needs_human";
      }
      if(pub.mode==="live" && /^policy:/i.test(content.approved_by||"")){
        const {Autonomy}=await import("./autonomous.js");
        if(!(await Autonomy.state()).active){
          await finish("NEEDS_HUMAN",{last_error:"Owner authorization is no longer active."},"PUBLICATION_HELD");
          return "needs_human";
        }
      }
      if(pub.mode==="live" && second){
        // A second brand has its own daily allowance and never uses TenderHub's.
        const {BrandListings}=await import("./brand-listings.js");
        if(!await BrandListings.reserve(brand.key,id,brandSettings.daily_limit)){
          const {colombo}=await import("./schedule.js");
          const day=colombo(new Date()).dayKey;
          await finish("RETRY",{last_error:"Daily limit for this brand reached. Deferred without submission.",next_attempt_at:sqlTime(new Date(Date.parse(day+"T00:00:00+05:30")+86400000)),attempt_count:Math.max(0,pub.attempt_count-1)},"PUBLICATION_LIMIT");
          return "retry";
        }
      } else if(pub.mode==="live"){
        const {BacklinkSchedule,colombo}=await import("./schedule.js");
        const limit=(await BacklinkSchedule.settings()).daily_posters;
        const day=colombo(new Date()).dayKey;
        if(!await reserveSend(day,site.id,id,limit)){
          await finish("RETRY",{last_error:"Daily limit reached. Deferred without submission.",next_attempt_at:sqlTime(new Date(Date.parse(day+"T00:00:00+05:30")+86400000)),attempt_count:Math.max(0,pub.attempt_count-1)},"PUBLICATION_LIMIT");
          return "retry";
        }
      }
      const result = await publisher.publish({ site, content, secret, mode: pub.mode });
      await finish(result.status, {
        live_url: result.liveUrl || null, external_id: result.externalId || null, artifact_path: result.artifactPath || null,
        last_error: result.status === "DRY_RUN" ? result.detail : null, published_at: result.status === "PUBLISHED" ? sqlNow() : null,
      }, result.status === "DRY_RUN" ? "PUBLICATION_DRY_RUN" : "PUBLICATION_SUBMITTED");
      if (result.status === "PUBLISHED") {
        await execute("UPDATE backlink_content SET status = 'PUBLISHED' WHERE id = ?", [content.id]);
        if (result.liveUrl) await BacklinkMonitor.track(site.id, result.liveUrl, id, actor).catch(() =>
          logActivity("backlink_publication",id,"LINK_CHECK_DEFERRED",actor,{siteId:site.id}));
        return "published";
      }
      return result.status === "DRY_RUN" ? "dry_run" : "needs_review";
    } catch (e) {
      const saved=await queryOne("SELECT status FROM backlink_publications WHERE id=?",[id]);
      if(saved?.status!=="PUBLISHING")throw e;
      const err = e instanceof PublishError ? e : new PublishError((e as Error).message, false, pub.mode==="live");
      const reason = redact(err.message, [secret?.password || "", secret?.api_token || ""]);
      if (err.ambiguous) { await finish("NEEDS_REVIEW", { last_error: reason }, "PUBLICATION_AMBIGUOUS"); return "needs_review"; }
      if (err.needsHuman) { await finish("NEEDS_HUMAN", { last_error: reason }, "PUBLICATION_NEEDS_HUMAN"); return "needs_human"; }
      if (err.retryable && pub.attempt_count < MAX_ATTEMPTS) {
        await finish("RETRY", { last_error: reason, next_attempt_at: sqlTime(new Date(Date.now() + Math.max(err.retryMs, BACKOFF_MS[Math.min(pub.attempt_count - 1, BACKOFF_MS.length - 1)] + Math.floor(Math.random()*15000)))) }, "PUBLICATION_RETRY_SCHEDULED");
        return "retry";
      }
      await finish("FAILED", { last_error: reason }, "PUBLICATION_FAILED");
      return "failed";
    }
  }

  static async list() {
    const rows = await queryAll<any>(`SELECT p.*, s.name AS site_name, s.domain, s.url AS site_url, s.login_url, s.dashboard_url, c.title AS content_title, c.poster_path, s.notes AS site_notes, s.publish_config_json FROM backlink_publications p
      JOIN backlink_sites s ON s.id = p.site_id JOIN backlink_content c ON c.id = p.content_id ORDER BY p.id DESC LIMIT 500`);
    return rows.map(({publish_config_json, site_notes, ...row}) => {
      let config: any = {}; try { config = JSON.parse(publish_config_json || "{}"); } catch {}
      return {...row, review_note: String(site_notes || "").split("\n").find(line => line.startsWith("Review check (")) || null, poster_upload_configured: Boolean(config.file_selector || config.file_selectors?.length)};
    });
  }
}
