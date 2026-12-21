import { brandActive, brandFor, brandGone, DEFAULT_BRAND, isBrandTarget, namesOtherBrand } from "./brands.js";
import { ensureBrands } from "./brand-store.js";
import fs from "fs";
import initSqlJs from "sql.js";
import { policyHold } from "./qualification.js";
import { discoverSearch,dailyAdvice } from "./intelligence.js";
import { recordDay,watchdog } from "./growth.js";
import { atomicBatch } from "../../db/database.js";
import path from "path";
import { queryAll, queryOne, execute, saveDatabase } from "../../db/database.js";
import { CONFIG } from "../../config/env.js";
import { BacklinkError, isPaidOnly, logActivity, sqlNow, sqlTime } from "./common.js";
import { BacklinkRegistry } from "./registry.js";
import { inspectForm, readSitePage } from "./form-inspect.js";
import { checkCandidates, discoveryBusy, runDiscoveryIfDue } from "./discovery.js";
import { DiscoverySources } from "./sources.js";
import { BacklinkContent } from "./content.js";
import { BacklinkWorker } from "./worker.js";
import { BacklinkMonitor } from "./monitor.js";
import { BacklinkCredentials } from "./credentials.js";
import { JobLock } from "./locks.js";
import { PosterLibrary } from "./posters.js";
import { ChromiumVerification } from "./chromium-verification.js";
import { requiresSiteCredential, type FormConfig } from "./publishers.js";
import { setStopCache } from "./autonomy-stop.js";

/**
 * Autonomous operation (2.0.0). Off until the owner authorizes it in the admin
 * panel with a typed confirmation; the authorization (who, when, policy
 * version) is stored and shown. While it is on, a 24/7 loop in the engine
 * discovers and checks free websites, configures supported public submission
 * forms, approves content that passes the written policy and lets the daily
 * schedule submit it. The emergency stop halts every automated submission at
 * once. Policy approval never bypasses a security check, never pays, never
 * makes a second listing and never invents business details: a site that
 * needs any of those is skipped with the reason recorded.
 */
export const POLICY_VERSION = "autonomy-policy-v1";
export const CONFIRM_PHRASE = "ENABLE AUTONOMOUS PUBLISHING";
export const AUTONOMY_ACTOR = "autonomy";
const TAGLINE = "Sri Lanka tender notices and tender alerts in one place";

export interface AutonomySettings {
  cycle_minutes: number;          // how often the loop runs
  configure_per_cycle: number;    // websites configured per cycle (each uses the browser)
  check_per_cycle: number;        // new candidates checked per cycle
  review_retry_days: number;      // a skipped website is looked at again after this many days
  accept_terms_checkbox: boolean; // tick the site's own terms checkbox (terms already read, automation allowed)
  try_submit_pages: boolean;      // look for the submit page on common paths when the home page has no form
}
export const DEFAULT_SETTINGS: AutonomySettings = { cycle_minutes: 15, configure_per_cycle: 2, check_per_cycle: 3, review_retry_days: 7, accept_terms_checkbox: true, try_submit_pages: true };
const LIMITS: Record<keyof AutonomySettings, [number, number] | null> = { cycle_minutes: [10, 180], configure_per_cycle: [0, 5], check_per_cycle: [0, 10], review_retry_days: [1, 60], accept_terms_checkbox: null, try_submit_pages: null };
const SUBMIT_PATHS = ["/submit", "/add-listing", "/submit-tool", "/post-ad", "/add", "/submit-website", "/add-your-business", "/list-your-business"];
const MAX_BACKOFF_MS = 4 * 3600_000;
const BACKUP_KEEP = 14;
// Relevance: only business directories, ad/classified sites, marketplaces and
// startup/SaaS directories. News, social, profiles, PR wires, content platforms
// and partner organisations are never posted to (that would be link spam).
const RELEVANT = /director|classified|marketplace|startup (?:directory|launch)|saas|software|b2b|promotion|listing|yellow ?pages|ads? site|free ads|exporter/i;
const NOT_RELEVANT = /news|pitch|social|profile|content platform|document|pr wire|partnership|ngo|think tank|open data|visibility|blog|no public link|mention only|tender \/ intl|outreach|contributor|ecosystem|travel|tour|hotel/i;
const BIG_PLATFORMS = /(^|\.)(gitlab\.com|github\.com|wikidata\.org|wikipedia\.org|reddit\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|linkedin\.com|pinterest\.com|medium\.com|tumblr\.com|dev\.to|ycombinator\.com|youtube\.com|google\.com|bing(places)?\.com|apple\.com|blogger\.com|spotify\.com)$/i;

/** Is this website a place where a TenderHub business listing belongs? */
export function relevance(site: { domain?: string; name?: string; category?: string | null }): { ok: boolean; reason: string } {
  const cat = String(site.category || "");
  if (BIG_PLATFORMS.test(String(site.domain || ""))) return { ok: false, reason: "Large platform, not a business directory; not posted to automatically." };
  if (NOT_RELEVANT.test(cat)) return { ok: false, reason: `Not a business directory or ad site (category: ${cat}); posting there would be spam.` };
  if (RELEVANT.test(cat) || /director|classified|\bads?\b|listing|pages|launch|tools|saas|startup|market/i.test(`${site.name || ""} ${site.domain || ""}`)) return { ok: true, reason: "Business directory or ad site." };
  return { ok: false, reason: `Relevance unclear (category: ${cat || "none"}); needs a person.` };
}

let tablesReady = false;
let cache: { at: number; stopped: boolean; active: boolean } = { at: 0, stopped: false, active: false };

let preparing:Promise<void>|undefined;
export async function ensureAutonomyTables(){
  if(tablesReady)return;
  preparing ??= prepareTables().finally(()=>{preparing=undefined;});
  await preparing;
}
async function prepareTables() {
  await execute(`CREATE TABLE IF NOT EXISTS backlink_autonomy (
    id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 0, authorized_by TEXT, authorized_at DATETIME, policy_version TEXT,
    emergency_stop INTEGER NOT NULL DEFAULT 0, stop_reason TEXT, stopped_by TEXT, stopped_at DATETIME, settings_json TEXT,
    last_cycle_at DATETIME, last_cycle_status TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, next_cycle_at DATETIME, last_backup_day TEXT,
    updated_by TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await execute("INSERT OR IGNORE INTO backlink_autonomy (id, enabled, settings_json) VALUES (1, 0, ?)", [JSON.stringify(DEFAULT_SETTINGS)]);
  await execute(`CREATE TABLE IF NOT EXISTS backlink_autonomy_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, started_at DATETIME DEFAULT CURRENT_TIMESTAMP, finished_at DATETIME, status TEXT NOT NULL DEFAULT 'running',
    steps_json TEXT, errors_json TEXT)`);
  await execute(`CREATE TABLE IF NOT EXISTS backlink_autonomy_reviews (
    site_id INTEGER PRIMARY KEY, decision TEXT NOT NULL, reason TEXT, policy_version TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    reviewed_at DATETIME DEFAULT CURRENT_TIMESTAMP, next_review_at DATETIME)`);
  await execute(`CREATE TABLE IF NOT EXISTS backlink_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT, file TEXT NOT NULL UNIQUE, bytes INTEGER, kind TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  // Crash recovery: one engine process owns the database, so a cycle still
  // marked running at start-up was cut off by a restart.
  await execute("UPDATE backlink_autonomy_runs SET status = 'interrupted', finished_at = CURRENT_TIMESTAMP, errors_json = '[\"Interrupted by an engine restart; the next cycle continues.\"]' WHERE status = 'running'");
  // ...and its lease belonged to the old process: free it instead of waiting 45 minutes.
  // This store is single-writer. Container PIDs may be reused after a restart.
  await atomicBatch([
    ["DELETE FROM backlink_job_locks WHERE name='autonomy'"],
    ["UPDATE backlink_source_runs SET status='interrupted',finished_at=CURRENT_TIMESTAMP WHERE status='running'"],
    ["UPDATE backlink_discovery_runs SET status='failed',error='Interrupted before completion',finished_at=CURRENT_TIMESTAMP WHERE status='running' AND started_at<datetime('now','-1 hour')"],
    ["UPDATE backlink_publications SET status='NEEDS_REVIEW',last_error='Stale publication claim. Verify before retry.',updated_at=CURRENT_TIMESTAMP WHERE status='PUBLISHING' AND (claimed_at IS NULL OR claimed_at<datetime('now','-15 minutes'))"]
  ]);
  tablesReady = true;
}

function parseSettings(json: string | null): AutonomySettings {
  let raw: any = {};
  try { raw = JSON.parse(json || "{}") || {}; } catch { /* defaults */ }
  return { ...DEFAULT_SETTINGS, ...cleanSettings(raw) };
}

export function cleanSettings(input: any): Partial<AutonomySettings> {
  const out: any = {};
  for (const [k, lim] of Object.entries(LIMITS) as Array<[keyof AutonomySettings, [number, number] | null]>) {
    if (input?.[k] === undefined) continue;
    if (lim) {
      const n = Number(input[k]);
      if (!Number.isFinite(n)) throw new BacklinkError(`${k} must be a number.`);
      out[k] = Math.min(lim[1], Math.max(lim[0], Math.round(n)));
    } else out[k] = input[k] === true;
  }
  return out;
}

async function row() {
  await ensureAutonomyTables();
  return (await queryOne<any>("SELECT * FROM backlink_autonomy WHERE id = 1"))!;
}

/** The operator-level kill switch in the deployment always wins. */
const envDisabled = () => process.env.BACKLINK_AUTONOMY_DISABLED === "true";

export class Autonomy {
  static async state() {
    const r = await row();
    const settings = parseSettings(r.settings_json);
    const authorized = !!r.authorized_at && r.policy_version === POLICY_VERSION;
    const active = !!r.enabled && authorized && !r.emergency_stop && !envDisabled();
    cache = { at: Date.now(), stopped: !!r.emergency_stop, active };
    setStopCache(!!r.emergency_stop);
    return {
      enabled: !!r.enabled, authorized, authorized_by: r.authorized_by, authorized_at: r.authorized_at, policy_version: POLICY_VERSION,
      emergency_stop: !!r.emergency_stop, stop_reason: r.stop_reason, stopped_by: r.stopped_by, stopped_at: r.stopped_at,
      env_disabled: envDisabled(), active, mode: CONFIG.BACKLINK_MODE, settings,
      last_cycle_at: r.last_cycle_at, last_cycle_status: r.last_cycle_status, consecutive_failures: r.consecutive_failures, next_cycle_at: r.next_cycle_at,
      last_backup_day: r.last_backup_day,
    };
  }

  /** Cached for hot paths (worker, schedule); refreshed at most every 15 s. */
  static async stopped() {
    if (Date.now() - cache.at > 15_000) try { await this.state(); } catch { return true; }
    return cache.stopped;
  }
  static async active() {
    if (Date.now() - cache.at > 15_000) try { await this.state(); } catch { return false; }
    return cache.active;
  }

  /** The owner switches autonomous publishing on, once, with the typed phrase. */
  static async authorize(confirm: string, actor: string) {
    if (String(confirm || "").trim() !== CONFIRM_PHRASE) throw new BacklinkError(`Type exactly "${CONFIRM_PHRASE}" to authorize autonomous publishing.`);
    await row();
    await execute("UPDATE backlink_autonomy SET enabled = 1, authorized_by = ?, authorized_at = ?, policy_version = ?, consecutive_failures = 0, next_cycle_at = NULL, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1",
      [actor, sqlNow(), POLICY_VERSION, actor]);
    await logActivity("backlink_autonomy", 1, "AUTONOMY_AUTHORIZED", actor, { policy: POLICY_VERSION });
    return this.state();
  }

  static async disable(actor: string) {
    await row();
    await execute("UPDATE backlink_autonomy SET enabled = 0, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1", [actor]);
    await logActivity("backlink_autonomy", 1, "AUTONOMY_DISABLED", actor);
    return this.state();
  }

  /** Emergency stop: no automated submission, scheduled ad or bulk step runs until someone resumes. */
  static async stop(reason: string, actor: string) {
    await row();
    const why = String(reason || "Emergency stop").trim().slice(0, 300) || "Emergency stop";
    await execute("UPDATE backlink_autonomy SET emergency_stop = 1, stop_reason = ?, stopped_by = ?, stopped_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1", [why, actor, sqlNow()]);
    cache = { at: Date.now(), stopped: true, active: false };
    setStopCache(true);
    await logActivity("backlink_autonomy", 1, "EMERGENCY_STOP", actor, { reason: why });
    return this.state();
  }

  static async resume(actor: string) {
    await row();
    await execute("UPDATE backlink_autonomy SET emergency_stop = 0, stop_reason = NULL, consecutive_failures = 0, next_cycle_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = 1");
    setStopCache(false);
    await logActivity("backlink_autonomy", 1, "EMERGENCY_STOP_CLEARED", actor);
    return this.state();
  }

  static async updateSettings(input: any, actor: string) {
    const r = await row();
    const next = { ...parseSettings(r.settings_json), ...cleanSettings(input) };
    await execute("UPDATE backlink_autonomy SET settings_json = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1", [JSON.stringify(next), actor]);
    await logActivity("backlink_autonomy", 1, "AUTONOMY_SETTINGS", actor, next as any);
    return this.state();
  }

  // ---- policy approval -------------------------------------------------

  /** Content checks the policy runs before it approves an ad (accurate TenderHub details only). */
  static contentProblems(content: any): string[] {
    const p: string[] = [];
    const brand = brandFor(content?.brand);
    if (brandGone(content?.brand) || !brandActive(brand)) return ["the website this post was written for is not in use"];
    if (brand.key !== DEFAULT_BRAND) {
      // The same checks for a second brand: its own website and its own name.
      if (!isBrandTarget(brand, content?.target_url)) p.push(`link does not point to ${brand.home}`);
      if (String(content?.title || "").trim().length < 10) p.push("title is too short");
      if (String(content?.description || "").trim().length < 40) p.push("description is too short");
      if (!brand.mention.test(`${content?.title} ${content?.description}`)) p.push(`text does not name ${brand.name}`);
      if (/tenderhub/i.test(`${content?.title} ${content?.description}`) || namesOtherBrand(brand, `${content?.title} ${content?.description}`)) p.push("text names another brand");
      if (/\{\{|\}\}|lorem ipsum|\bTODO\b|\[(?:name|company|phone)\]/i.test(`${content?.title} ${content?.description}`)) p.push("text has a placeholder");
      return p;
    }
    if (!/^https:\/\/(www\.)?tenderhub\.lk(\/|$)/.test(String(content?.target_url || ""))) p.push("link does not point to https://tenderhub.lk");
    if (String(content?.title || "").trim().length < 10) p.push("title is too short");
    if (String(content?.description || "").trim().length < 40) p.push("description is too short");
    if (!/tenderhub/i.test(`${content?.title} ${content?.description}`)) p.push("text does not name TenderHub");
    if (/\{\{|\}\}|lorem ipsum|\bTODO\b|\[(?:name|company|phone)\]/i.test(`${content?.title} ${content?.description}`)) p.push("text has a placeholder");
    return p;
  }

  /**
   * Approve a pending ad on behalf of the owner when autonomous operation is
   * on and the ad passes the policy. Returns the reason when it is not approved.
   */
  static async approveIfAllowed(contentId: number, site: any): Promise<{ approved: boolean; reason: string }> {
    const s = await this.state();
    if (!s.active) return { approved: false, reason: "Autonomous operation is off." };
    await ensureBrands();
    const content = await BacklinkContent.get(contentId);
    if (content.status !== "PENDING_APPROVAL") return { approved: content.status === "APPROVED", reason: `Content is ${content.status}.` };
    if (site.excluded_at || !site.enabled) return { approved: false, reason: "Website is excluded or disabled." };
    if (isPaidOnly(site.cost)) return { approved: false, reason: "Paid-only website." };
    const problems = this.contentProblems(content);
    if (problems.length) {
      await logActivity("backlink_content", contentId, "POLICY_APPROVAL_REFUSED", AUTONOMY_ACTOR, { problems });
      return { approved: false, reason: `Policy refused: ${problems.join("; ")}.` };
    }
    await BacklinkContent.approve(contentId, `policy:${POLICY_VERSION} (authorized by ${s.authorized_by} at ${s.authorized_at})`);
    return { approved: true, reason: "Approved by policy." };
  }

  // ---- site review and configuration ------------------------------------

  /** Policy decision for one website, from recorded facts only (no browser). */
  static evaluate(site: any, cand: any, hasListing: boolean, settings: AutonomySettings = DEFAULT_SETTINGS): { action: "configure" | "find_form" | "check" | "skip" | "automated"; reason: string } {
    const notes = String(site.notes || "");
    if (site.excluded_at) return { action: "skip", reason: `Excluded: ${site.excluded_reason || "by staff"}.` };
    if (!site.enabled) return { action: "skip", reason: "Website is disabled." };
    if (isPaidOnly(site.cost)) return { action: "skip", reason: "Paid listing only (free plans only)." };
    if (["browser_permitted", "api"].includes(site.automation_policy)) return { action: "automated", reason: "Already automated." };
    if (hasListing) return { action: "skip", reason: "A listing already exists on this website (one listing per website)." };
    if (/DO NOT (?:POST|SUBMIT) AGAIN|\bEXCLUDED\b|posted by hand|\bLIVE\b.{0,40}https?:|SUBMITTED \d{4}-\d{2}-\d{2}/i.test(notes)) return { action: "skip", reason: "Posted by hand already (site notes): no second listing." };
    if (/\b(travel|tour|tours|hotel|hotels|holiday|villa|resort|booking)\b/i.test(`${site.name} ${site.category || ""}`)) return { action: "skip", reason: "Not relevant: travel website." };
    const rel = relevance(site);
    if (!rel.ok) return { action: "skip", reason: rel.reason };
    if (/partner|resource|outreach/i.test(site.category||"")) return {action:"skip",reason:"Editorial approval required. Review the outreach draft."};
    if (["needs_human", "blocked"].includes(site.login_status)) return { action: "skip", reason: "Sign-in needs a person (security check)." };
    if (site.challenge_status && !["none", "unknown", "clear", null].includes(site.challenge_status)) return { action: "skip", reason: `Security check on the website (${site.challenge_status}); never bypassed.` };
    const hold=policyHold({...site,terms_flags:cand?.terms_flags});
    if(hold)return {action:"skip",reason:hold};
    if (!cand?.verdict) return { action: "check", reason: "Not checked yet." };
    const why = String(cand.verdict_reason || "");
    if (cand.verdict === "blocked") return { action: "skip", reason: why || "Automatic check blocked it." };
    if (cand.verdict === "ready_to_map") return { action: "configure", reason: why || "Public submission form found." };
    if (/captcha|security check|anti-spam/i.test(why)) return { action: "skip", reason: "CAPTCHA or anti-spam check: needs a person, never bypassed." };
    if (/account is needed|sign-up|sign up/i.test(why)) return { action: "skip", reason: "Needs an account; accounts are not created automatically." };
    if (/badge|link back/i.test(why)) return { action: "skip", reason: "Asks for a badge or link back; not done automatically." };
    if (/payment|paid/i.test(why)) return { action: "skip", reason: "Payment mentioned and no clear free listing; free plans only." };
    if (/no (?:usable )?(?:website )?submi(?:t|ssion) form|submit page must be found|check failed/i.test(why)) return settings.try_submit_pages ? { action: "find_form", reason: "Look for the submit page." } : { action: "skip", reason: why };
    return { action: "skip", reason: why || "Needs review." };
  }

  static async recordReview(siteId: number, decision: string, reason: string, retryDays: number) {
    await execute(`INSERT INTO backlink_autonomy_reviews (site_id, decision, reason, policy_version, attempts, reviewed_at, next_review_at) VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(site_id) DO UPDATE SET decision = excluded.decision, reason = excluded.reason, policy_version = excluded.policy_version,
      attempts = attempts + 1, reviewed_at = excluded.reviewed_at, next_review_at = excluded.next_review_at`,
    [siteId, decision, reason.slice(0, 500), POLICY_VERSION, sqlNow(), sqlTime(new Date(Date.now() + retryDays * 86_400_000))]);
  }

  /** Sites the loop should look at next: never reviewed or due again, Sri Lankan first. */
  static async reviewQueue(limit: number) {
    return queryAll<any>(`SELECT s.*, c.verdict, c.verdict_reason, c.terms_flags FROM backlink_sites s
      LEFT JOIN backlink_discovery_candidates c ON c.site_id = s.id
      LEFT JOIN backlink_autonomy_reviews r ON r.site_id = s.id
      LEFT JOIN backlink_qualification q ON q.site_id=s.id
      WHERE s.enabled = 1 AND s.excluded_at IS NULL AND COALESCE(s.automation_policy, 'manual') NOT IN ('browser_permitted','api')
        AND c.verdict IS NOT NULL AND (r.site_id IS NULL OR r.next_review_at <= ? OR r.policy_version != ?)
      ORDER BY (s.domain LIKE '%.lk') DESC, (c.verdict = 'ready_to_map') DESC, COALESCE(q.score,0) DESC, COALESCE(s.priority, 'Z'), s.id LIMIT ?`, [sqlNow(), POLICY_VERSION, limit]);
  }

  static async hasListing(siteId: number) {
    return !!await queryOne("SELECT id FROM backlink_publications WHERE site_id = ? AND mode = 'live' AND status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW','PUBLISHING','NEEDS_REVIEW','QUEUED','RETRY','NEEDS_HUMAN','AWAITING_MANUAL') LIMIT 1", [siteId])
      || !!await queryOne("SELECT id FROM backlink_links WHERE site_id = ? LIMIT 1", [siteId]);
  }

  /** Policy review of the given sites (or every reviewable one) without opening a browser. */
  static async review(siteIds?: number[]) {
    const s = await this.state();
    const where = siteIds?.length ? `s.id IN (${siteIds.filter(Number.isSafeInteger).join(",") || 0})` : "c.verdict IS NOT NULL";
    const rows = await queryAll<any>(`SELECT s.*, c.verdict, c.verdict_reason FROM backlink_sites s LEFT JOIN backlink_discovery_candidates c ON c.site_id = s.id WHERE ${where} ORDER BY s.id`);
    const out = [];
    for (const site of rows) {
      const d = this.evaluate(site, site, await this.hasListing(site.id), s.settings);
      out.push({ site_id: site.id, domain: site.domain, verdict: site.verdict, action: d.action, reason: d.reason });
    }
    const counts: Record<string, number> = {};
    for (const r of out) counts[r.action] = (counts[r.action] || 0) + 1;
    return { policy: POLICY_VERSION, counts, sites: out };
  }

  /**
   * Configure one website: find its public form, build the field mapping from
   * the form's own labels, test-fill it (nothing is submitted) and switch
   * automation on only when every field was filled. Anything the policy does
   * not cover (password, CAPTCHA, unknown required field, missing details)
   * stops it with the reason recorded.
   */
  static async configure(siteId: number, actor = AUTONOMY_ACTOR): Promise<{ site_id: number; decision: string; reason: string }> {
    const s = await this.state();
    if(!s.active || s.emergency_stop)return {site_id:siteId,decision:"skipped",reason:"Autonomous authorization required."};
    const site = await BacklinkRegistry.get(siteId);
    const cand = await queryOne<any>("SELECT verdict, verdict_reason, terms_flags FROM backlink_discovery_candidates WHERE site_id = ?", [siteId]);
    const d = this.evaluate(site, cand, await this.hasListing(siteId), s.settings);
    const done = async (decision: string, reason: string) => {
      await this.recordReview(siteId, decision, reason, decision === "configured" ? 365 : s.settings.review_retry_days);
      await logActivity("backlink_site", siteId, "AUTONOMY_REVIEW", actor, { decision, reason: reason.slice(0, 200) });
      if (decision === "configured" || decision === "skipped") {
        const line = `Autonomy ${new Date().toISOString().slice(0, 10)}: ${decision}. ${reason}`.slice(0, 300);
        const fresh = await BacklinkRegistry.get(siteId);
        await BacklinkRegistry.update(siteId, { notes: `${line}\n${String(fresh.notes || "").replace(/^Autonomy \d{4}-\d{2}-\d{2}:[^\n]*\n?/, "")}`.slice(0, 2000) }, actor, false);
      }
      return { site_id: siteId, decision, reason };
    };
    if (d.action === "skip" || d.action === "automated" || d.action === "check") return done(d.action === "automated" ? "automated" : "skipped", d.reason);
    const flags: string[] = (() => { try { return JSON.parse(cand?.terms_flags || "[]"); } catch { return []; } })();
    for (const f of ["forbids_automation", "captcha", "badge_or_reciprocal", "account_required"]) {
      if (flags.includes(f)) return done("skipped", `Terms flag "${f}": not automated.`);
    }

    if(site.publish_config_json)return done("skipped","Existing mapping requires staff review. Preserved without changes.");
    const pages = [site.registration_url, site.url].filter(Boolean) as string[];
    if (d.action === "find_form") for (const p of SUBMIT_PATHS.slice(0, 4)) pages.push(new URL(p, site.url).toString());
    let mapping: { config?: FormConfig; error?: string } | null = null;
    let lastError = "No public submission form found.";
    const tried: string[] = [];
    for (const page of [...new Set(pages)]) {
      tried.push(page.replace(/^https?:\/\//, ""));
      const form: any = await inspectForm(siteId, page, actor,true).catch((e) => ({ error: (e as Error).message }));
      if(form.http_status && form.http_status!==200)return done("skipped","Submission page unavailable. Review access and rate limits.");
      if(form.error && /robots|rate limit|HTTP 429|ERR_FAILED|ERR_BLOCKED/i.test(form.error))return done("skipped","Public access unavailable. Check robots policy and submission rules.");
      if (form.error) { lastError = `Page could not be read: ${String(form.error).slice(0, 120)}`; continue; }
      if (form.challenge && form.challenge !== "none") return done("skipped", `Security check (${form.challenge}) on ${page}; never bypassed.`);
      if (/(?:quick|security|spam|human) (?:check|question)|what is \d+\s*[+×x*\-]\s*\d+/i.test(form.text || "")) return done("skipped", "Anti-spam question on the form; needs a person.");
      const picked = pickSubmissionForm(form.forms || []);
      if (!picked) { lastError = `No public submission form found (pages read: ${tried.join(", ")}; ${(form.forms || []).length} form(s) on the last one, none with website + name + description).`; continue; }
      mapping = buildFormMapping(picked, form.url || page, s.settings);
      if (mapping.config) break;
      lastError = mapping.error || lastError;
    }
    if (!mapping?.config) return done("skipped", lastError);
    // Positive evidence is required. Absence of a detected ban is not permission.
    const terms=await readSitePage(siteId,undefined,actor,true).catch(()=>null);
    if(!terms?.url || terms.http_status!==200 || terms.challenge!=="none" || !terms.text ||
       !/\b(?:terms (?:of|and)|acceptable use|submission (?:policy|guidelines)|user agreement)\b/i.test(terms.text))
      return done("skipped","No readable terms. Staff must confirm submission permission.");
    if(terms.flags.some(f=>["forbids_automation","captcha","paid","account_required","badge_or_reciprocal"].includes(f.flag)))
      return done("skipped","Terms or access restrictions require staff review.");
    if(!/\b(?:automated submissions?|automated listings?|automated posting) (?:are |is )?(?:allowed|permitted|welcome)\b/i.test(terms.text))
      return done("skipped","Terms do not explicitly permit automated submission. Staff approval required.");
    if(new URL(mapping.config.url).origin!==new URL(site.url).origin)
      return done("skipped","Form leaves the approved website.");
    Object.assign((mapping.config as any).auto_configured,{terms_url:terms.url});
    const cfg = mapping.config;
    // Contact fields come only from the owner's saved shared identity; nothing is made up.
    if (requiresSiteCredential({ automation_policy: "browser_permitted", publish_config_json: JSON.stringify(cfg) })) {
      if (!(await BacklinkCredentials.sharedStatus()).configured) return done("skipped", "The form asks for contact details and no shared identity is saved.");
      if (!await BacklinkCredentials.resolve(siteId).catch(() => null)) await BacklinkCredentials.setForSite(siteId, { useShared: true }, actor);
    }
    await BacklinkRegistry.update(siteId, { publish_config: cfg as any }, actor);
    // The browser publisher only runs for browser sites. Until the first live
    // post is approved below, the schedule cannot pick this site, so switching
    // it now only lets the test fill open the real form.
    if (cand?.verdict !== "ready_to_map") {
      await execute("UPDATE backlink_discovery_candidates SET verdict = 'ready_to_map', verdict_reason = ? WHERE site_id = ?", [`Autonomy found the public submission form at ${cfg.url}; terms read, no blocking flag.`, siteId]);
    }
    await execute("UPDATE backlink_sites SET first_live_approved_at=NULL,first_live_approved_by=NULL WHERE id=?",[siteId]);
    let testPub = 0;
    const undo = async (why: string) => {
      if (testPub) await execute("UPDATE backlink_publications SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('QUEUED','RETRY')", [testPub]);
      await BacklinkRegistry.setAutomationPolicy(siteId, "manual" as any, undefined, false, `policy:${POLICY_VERSION}`).catch(() => undefined);
      await BacklinkRegistry.update(siteId, { publish_config: null }, actor).catch(() => undefined);
      return done("skipped", why);
    };

    try {
    await BacklinkRegistry.setAutomationPolicy(siteId,"browser_permitted",undefined,true,`policy:${POLICY_VERSION}`);
    // Test fill: a policy-approved post, filled into the form, never submitted.
    const poster = await PosterLibrary.pickFor(siteId, "portrait").catch(() => null);
    const post = await BacklinkContent.generate(siteId, { kind: "company_profile", ...(poster ? { posterPath: poster.poster_path } : {}) }, actor);
    const problems = this.contentProblems(post);
    if (problems.length) return undo(`Generated post failed the policy: ${problems.join("; ")}.`);
    if (post.status === "PENDING_APPROVAL") await BacklinkContent.approve(post.id, `policy:${POLICY_VERSION} (test fill)`);
    if (poster) await PosterLibrary.recordUse(poster.id, siteId, post.id).catch(() => undefined);
    const pub: any = await BacklinkWorker.queue(post.id, "test", actor);
    testPub = pub.id;
    const ran: any = await BacklinkWorker.runDue(1, actor, { publicationIds: [pub.id] });
    if (ran?.skipped) { await undo("The worker was busy; tried again in a later cycle."); return { site_id: siteId, decision: "error", reason: "worker busy" }; }
    const after = await queryOne<any>("SELECT status, last_error, artifact_path FROM backlink_publications WHERE id = ?", [pub.id]);
    // A real fill leaves a screenshot; "manual site" or a missing field is a failure.
    if (after?.status !== "DRY_RUN" || !after?.artifact_path || /manual site|not found|missing|did not appear|refused/i.test(String(after?.last_error || ""))) {
      return undo(`Test fill did not complete: ${String(after?.last_error || after?.status || "no screenshot").slice(0, 200)}`);
    }
    if(!(await this.state()).active)return undo("Authorization changed during test fill.");
    await execute("UPDATE backlink_sites SET first_live_approved_by = ?, first_live_approved_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [`policy:${POLICY_VERSION} (authorized by ${s.authorized_by}; test fill #${pub.id})`, sqlNow(), siteId]);
    return done("configured", `Public form mapped (${Object.keys(cfg.fields).length} fields) and test-filled (#${pub.id}); automation on by policy.`);
    }catch{return undo("Setup failed. Automation reverted to manual. Verify mapping before retry.");}
  }

  // ---- the 24/7 loop ------------------------------------------------------

  private static running = false;

  /** Something else is using the engine browser (container fits one browser). */
  static async browserBusy() {
    if (discoveryBusy()) return "discovery check running";
    if (ChromiumVerification.list().open.length) return "a person's browser session is open";
    const bulk = await queryOne<any>("SELECT id FROM backlink_bulk_runs WHERE status IN ('queued','running') LIMIT 1").catch(() => null);
    if (bulk) return "a bulk run is active";
    return null;
  }

  static async cycle(actor = AUTONOMY_ACTOR, force = false) {
    if (this.running) return { skipped: "A cycle is already running." };
    const s = await this.state();
    if (!force && !s.active) return { skipped: s.emergency_stop ? "Emergency stop is on." : "Autonomous operation is off." };
    if (s.emergency_stop) return { skipped: "Emergency stop is on." };
    if (!force && s.next_cycle_at && new Date(s.next_cycle_at.replace(" ", "T") + "Z").getTime() > Date.now()) return { skipped: "Waiting (backoff or next cycle)." };
    const holder = `${actor}:${process.pid}:${Date.now()}`;
    if (!await JobLock.acquire("autonomy", holder, 45 * 60_000)) return { skipped: "Another cycle holds the lock." };
    this.running = true;
    try {
    const runId = (await execute("INSERT INTO backlink_autonomy_runs (status) VALUES ('running')")).lastInsertRowid;
    const steps: Record<string, unknown> = {};
    const errors: string[] = [];
    const step = async <T>(name: string, fn: () => Promise<T>) => {
      try { const v = await fn(); steps[name] = v ?? "ok"; return v; }
      catch (e) { errors.push(`${name}: ${e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "failed"}`); return null; }
    };
    try {
      await step("backup", () => this.dailyBackup());
      if (CONFIG.BACKLINK_DISCOVERY_ENABLED) {
        await step("search",()=>discoverSearch());
        await step("catalog",async()=>{const r=await runDiscoveryIfDue();return {added:r?.added.length||0,scanned:r?.scanned||0};});
        await step("discovery", async () => {

          const staff = await DiscoverySources.process(actor, 10);
          return { staff_added: (staff as any)?.added?.length ?? 0 };
        });
      }
      const busy = await step("browser_check",()=>this.browserBusy().then(v=>v||"")) ?? "browser state unavailable";
      if (busy) steps.browser = `skipped browser steps: ${busy}`;
      else {
        await step("check_candidates", async () => {
          if (!s.settings.check_per_cycle) return "off";
          const ids = (await queryAll<{ id: number }>(`SELECT s.id FROM backlink_sites s LEFT JOIN backlink_discovery_candidates c ON c.site_id = s.id
            WHERE s.enabled = 1 AND s.excluded_at IS NULL AND s.notes LIKE '%Free-site candidate%' AND (c.id IS NULL OR c.stage != 'checked')
            ORDER BY (s.domain LIKE '%.lk') DESC, s.id DESC LIMIT ?`, [s.settings.check_per_cycle])).map((r) => r.id);
          return ids.length ? checkCandidates(ids, "SYSTEM_DISCOVERY") : { checked: 0 };
        });
        await step("configure", async () => {
          // Policy skips are recorded without a browser; only sites the policy
          // would set up use one of this cycle's browser slots.
          const out = [];
          let skipped = 0, used = 0;
          for (const site of await this.reviewQueue(200)) {
            if (used >= s.settings.configure_per_cycle || await this.stopped()) break;
            const d = this.evaluate(site, site, await this.hasListing(site.id), s.settings);
            if (d.action !== "configure" && d.action !== "find_form") {
              await this.recordReview(site.id, d.action === "automated" ? "automated" : "skipped", d.reason, d.action === "automated" ? 365 : s.settings.review_retry_days);
              skipped++; continue;
            }
            used++;
            out.push(await this.configure(site.id, actor).catch(async (e) => {
              const reason = `Configuration error: ${(e as Error).message.split("\n")[0].slice(0, 160)}`;
              await this.recordReview(site.id, "error", reason, 1);
              return { site_id: site.id, decision: "error", reason };
            }));
          }
          return { configured_or_tried: out, skipped_by_policy: skipped };
        });
      }
      // The daily schedule fills open slots with newly eligible websites and
      // submits approved ads (policy approval happens when the ad is made).
      const { BacklinkSchedule } = await import("./schedule.js");
      await step("schedule", () => BacklinkSchedule.tick(actor));
      // Second brands: the same process on the websites where automation already works, one listing each.
      await step("brands", async () => { const { BrandListings } = await import("./brand-listings.js"); return BrandListings.tick(actor); });
      await step("link_checks", async () => { const r = await BacklinkMonitor.runDue(25, 24); if(r.errors)throw Error("One or more checks could not be recorded");return {checked:r.checked}; });
      const report=await step("report",()=>recordDay());
      if(report)await step("advice",()=>dailyAdvice(report.day));
    } catch {
      errors.push("Unexpected cycle interruption. Inspect the recorded steps.");
    } finally {
      const failed = errors.length > 0 && Object.keys(steps).filter((k) => k !== "browser").length === 0;
      const status = errors.length ? (failed ? "failed" : "partial") : "ok";
      const fails = errors.length ? (s.consecutive_failures || 0) + 1 : 0;
      const wait = backoffMs(fails, s.settings.cycle_minutes);
      await execute("UPDATE backlink_autonomy_runs SET status = ?, finished_at = CURRENT_TIMESTAMP, steps_json = ?, errors_json = ? WHERE id = ?", [status, JSON.stringify(steps).length>20000 ? JSON.stringify({summary:"Large result",completed:Object.keys(steps)}) : JSON.stringify(steps), JSON.stringify(errors), runId]);
      await execute("UPDATE backlink_autonomy SET last_cycle_at = ?, last_cycle_status = ?, consecutive_failures = ?, next_cycle_at = ? WHERE id = 1",
        [sqlNow(), status, fails, sqlTime(new Date(Date.now() + wait))]);
    }
    return { run: runId, steps, errors };
    } finally {
      try{await JobLock.release("autonomy",holder);} finally{this.running=false;}
    }
  }

  // ---- backups -------------------------------------------------------------

  static backupDir() { return path.join(path.dirname(CONFIG.DB_PATH), "backups"); }

  /** Copy of the database file; the newest BACKUP_KEEP daily copies are kept. */
  static async backupNow(kind: "daily" | "manual" | "pre-deploy" = "manual") {
    await ensureAutonomyTables();
    saveDatabase(true);
    const dir = this.backupDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    const file = path.join(dir, `marketing_engine-${kind}-${stamp}.db`);
    fs.copyFileSync(CONFIG.DB_PATH, file);
    fs.chmodSync(file, 0o600);
    const bytes = fs.statSync(file).size;
    const SQL=await initSqlJs();
    const copy=new SQL.Database(fs.readFileSync(file));
    try{
      if(copy.exec("PRAGMA integrity_check")[0]?.values[0]?.[0]!=="ok" || copy.exec("PRAGMA foreign_key_check").length || !copy.exec("SELECT COUNT(*) FROM backlink_links").length)
        throw Error("Backup integrity check failed");
    } finally {copy.close();}
    await execute("INSERT OR IGNORE INTO backlink_backups (file, bytes, kind) VALUES (?, ?, ?)", [path.basename(file), bytes, kind]);
    const old = await queryAll<{ id: number; file: string }>("SELECT id, file FROM backlink_backups WHERE kind = ? ORDER BY id DESC LIMIT -1 OFFSET ?", [kind, BACKUP_KEEP]);
    for (const o of old) {
      try { fs.unlinkSync(path.join(dir, o.file)); } catch { /* already gone */ }
      await execute("DELETE FROM backlink_backups WHERE id = ?", [o.id]);
    }
    await logActivity("backlink_backup", path.basename(file), "DATABASE_BACKUP", AUTONOMY_ACTOR, { kind, bytes });
    return { file: path.basename(file), bytes, kind };
  }

  /** One daily backup (Sri Lanka date), whether or not autonomous publishing is on. */
  static async dailyBackup() {
    const r = await row();
    const day = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    if (r.last_backup_day === day) return "already done today";
    const out = await this.backupNow("daily");
    await execute("UPDATE backlink_autonomy SET last_backup_day = ? WHERE id = 1", [day]);
    return out;
  }

  static async backups() {
    await ensureAutonomyTables();
    return queryAll("SELECT id, file, bytes, kind, created_at FROM backlink_backups ORDER BY id DESC LIMIT 60");
  }

  // ---- dashboard ---------------------------------------------------------

  static async dashboard() {
    const state = await this.state();
    const runs = (await queryAll<any>("SELECT * FROM backlink_autonomy_runs ORDER BY id DESC LIMIT 20"))
      .map((r) => ({ id: r.id, started_at: r.started_at, finished_at: r.finished_at, status: r.status, steps: safeJson(r.steps_json), errors: safeJson(r.errors_json) || [] }));
    const pubs = await queryOne<any>(`SELECT COUNT(*) AS total, SUM(status = 'PUBLISHED') AS published, SUM(status = 'SUBMITTED_PENDING_REVIEW') AS pending,
      SUM(status IN ('FAILED','FAILED_VERIFICATION','REJECTED')) AS failed, SUM(status IN ('NEEDS_HUMAN','NEEDS_REVIEW')) AS needs_attention
      FROM backlink_publications WHERE mode = 'live' AND created_at > datetime('now','-30 days')`);
    const accepted = (pubs?.published || 0) + (pubs?.pending || 0);
    const failures = await queryAll<any>(`SELECT p.id, s.domain, p.status, p.last_error, p.updated_at FROM backlink_publications p JOIN backlink_sites s ON s.id = p.site_id
      WHERE p.mode = 'live' AND p.status IN ('FAILED','FAILED_VERIFICATION','NEEDS_HUMAN','NEEDS_REVIEW') ORDER BY p.updated_at DESC LIMIT 20`);
    const reviews = await queryAll<any>(`SELECT r.site_id, s.domain, r.decision, r.reason, r.reviewed_at, r.next_review_at FROM backlink_autonomy_reviews r
      JOIN backlink_sites s ON s.id = r.site_id ORDER BY r.reviewed_at DESC LIMIT 60`);
    const decisions = Object.fromEntries((await queryAll<any>("SELECT decision, COUNT(*) AS n FROM backlink_autonomy_reviews GROUP BY decision")).map((r) => [r.decision, r.n]));
    const activity = await queryAll<any>(`SELECT action, entity_type AS entity, entity_id, actor, created_at FROM audit_logs
      WHERE actor LIKE 'autonomy%' OR actor LIKE 'policy:%' OR action LIKE 'AUTONOMY%' OR action LIKE 'EMERGENCY%' OR action IN ('DATABASE_BACKUP','POLICY_APPROVAL_REFUSED','SITE_EXCLUDED','SITE_REACTIVATED')
      ORDER BY id DESC LIMIT 50`).catch(() => []);
    const { BacklinkSchedule } = await import("./schedule.js");
    const sched = await BacklinkSchedule.status().catch(() => null);
    return {
      state, confirm_phrase: CONFIRM_PHRASE,
      success: { last_30_days: pubs, success_rate: pubs?.total ? Math.round((accepted / pubs.total) * 100) : null },
      eligible_sites: (sched as any)?.eligible_sites || [], decisions, reviews, runs, failures, activity, backups: await this.backups(),
    };
  }
}

/** Wait before the next cycle: the normal interval, doubled for each failed cycle in a row, at most 4 hours. */
export function backoffMs(failures: number, cycleMinutes: number) {
  const base = cycleMinutes * 60_000;
  return failures > 0 ? Math.min(MAX_BACKOFF_MS, base * 2 ** failures) : base;
}

function safeJson(v: string | null) { try { return v ? JSON.parse(v) : null; } catch { return null; } }

// ---- form mapping (pure, unit-tested) -----------------------------------

/** The form that looks like a website/business submission form (same rule as the finder). */
export function pickSubmissionForm(forms: any[]) {
  return forms.find((f) => {
    const fields = (f.fields || []).filter((x: any) => x.visible);
    const names = fields.map((x: any) => [x.name, x.label, x.placeholder].filter(Boolean).join(" ")).join(" ");
    const buttons = (f.submit || []).map((x: any) => x.text || "").join(" ");
    return fields.length >= 3 && !/^mailto:/i.test(String(f.action || ""))
      && /(?:url|website|site link|product link|web address|link)/i.test(names)
      && /(?:name|title)/i.test(names)
      && /(?:description|about|summary|tagline|details)/i.test(names)
      && !/(?:sign ?up|register|log ?in|contact|subscribe|search)/i.test(buttons);
  }) || null;
}

const SELECT_PREFS = [/business services?/i, /business/i, /services?/i, /directory/i, /information|news/i, /productivity/i, /\bb2b\b/i, /other|general|misc/i];

/**
 * Build the engine's form mapping from a form's own labels. Business details
 * are the real TenderHub name, link and generated ad text; contact fields use
 * the owner's saved identity (profile.* / account.*). A required field the
 * rules cannot fill, a password or a non-image upload stops it.
 */
export function buildFormMapping(form: any, pageUrl: string, settings: Pick<AutonomySettings, "accept_terms_checkbox"> = DEFAULT_SETTINGS): { config?: FormConfig; error?: string } {
  const fields: Record<string, string> = {};
  const check: string[] = [];
  const files: string[] = [];
  let logo: string | undefined, shots: string | undefined;
  for (const f of (form.fields || []) as any[]) {
    if (!f.visible || !f.selector) { if (f.required && f.type !== "hidden") return { error: `Required field "${f.label || f.name}" has no usable selector.` }; continue; }
    const text = `${f.name || ""} ${f.label || ""} ${f.placeholder || ""}`.toLowerCase().replace(/[_-]+/g, " ");
    const type = String(f.type || "").toLowerCase();
    const req = !!f.required;
    const miss = () => ({ error: `Required field "${(f.label || f.name || f.selector).slice(0, 60)}" cannot be filled automatically.` });
    if (type === "password") return { error: "The form asks for a password (account sign-up); accounts are not created automatically." };
    if (/captcha|recaptcha|hcaptcha|turnstile|verification code|otp\b/.test(text)) return { error: "The form has a CAPTCHA or code field; needs a person." };
    if (type === "file") {
      const image = /image/.test(String(f.accept || "")) || /image|logo|photo|picture|screenshot|banner|thumbnail|icon|poster|cover/.test(text) || !f.accept;
      if (!image) { if (req) return miss(); continue; }
      if (/logo|icon|avatar|favicon/.test(text) && !logo) logo = f.selector;
      else if (/screenshot/.test(text) && !shots) shots = f.selector;
      else files.push(f.selector);
      continue;
    }
    if (type === "checkbox") {
      if (/terms|privacy|agree|policy|conditions|rules|guidelines/.test(text)) { if (settings.accept_terms_checkbox) check.push(f.selector); else if (req) return miss(); }
      else if (req) return miss();
      continue;
    }
    if (type === "radio") { if (req) return miss(); continue; }
    if (f.tag === "select") {
      if (/country/.test(text)) { const o = (f.options || []).find((x: string) => /sri lanka/i.test(x)); if (o) fields[f.selector] = `=${o}`; else if (req) return miss(); continue; }
      if (!req) continue;
      const opts = (f.options || []).filter((x: string) => x && !/^(select|choose|pick|-+|please)/i.test(x.trim()));
      const choice = SELECT_PREFS.map((re) => opts.find((o: string) => re.test(o))).find(Boolean);
      if (!choice) return miss();
      fields[f.selector] = `=${choice}`;
      continue;
    }
    if (type === "email" || /e-?mail/.test(text)) { fields[f.selector] = "account.email"; continue; }
    if (type === "tel" || /phone|mobile|whatsapp|contact number|\btel\b/.test(text)) { fields[f.selector] = "profile.phone_local"; continue; }
    if (type === "url" || /\burl\b|website|web site|web address|homepage|home page|site link|product link|\blink\b|domain/.test(text)) { fields[f.selector] = "url"; continue; }
    if (/keyword|\btags?\b/.test(text)) { fields[f.selector] = "keywords"; continue; }
    if (/tagline|slogan|one ?liner|subtitle|short description|headline|pitch/.test(text)) { fields[f.selector] = `=${TAGLINE}`.slice(0, f.maxlength ? f.maxlength + 1 : 200); continue; }
    if (/description|about|details|summary|overview|message|\bbody\b|content|tell us/.test(text)) {
      fields[f.selector] = f.maxlength && f.maxlength < 160 ? `=${TAGLINE}`.slice(0, f.maxlength + 1) : "description"; continue;
    }
    if (/first name/.test(text)) { fields[f.selector] = "profile.first_name"; continue; }
    if (/last name|surname/.test(text)) { fields[f.selector] = "profile.last_name"; continue; }
    if (/your name|full name|contact name|contact person|author|owner|submitter/.test(text)) { fields[f.selector] = "account.name"; continue; }
    if (/company|business|brand|organi[sz]ation|product name|tool name|app name|startup|site name|website name|listing name|project name|name of/.test(text)) { fields[f.selector] = "=TenderHub.lk"; continue; }
    if (/title|heading|subject/.test(text)) { fields[f.selector] = "title"; continue; }
    if (/country/.test(text)) { fields[f.selector] = "=Sri Lanka"; continue; }
    if (/city|town|district/.test(text)) { fields[f.selector] = "profile.city"; continue; }
    if (/address|location/.test(text)) { if (req) fields[f.selector] = "profile.address"; continue; }
    if (/price|amount|budget|cost|salary/.test(text)) { if (req) return { error: "The form asks for a price; not filled automatically." }; continue; }
    if (/\bname\b/.test(text)) { fields[f.selector] = "=TenderHub.lk"; continue; }
    if (req) return miss();
  }
  const values = Object.values(fields);
  if (!values.includes("url")) return { error: "No website field found in the form." };
  if (!values.some((v) => v === "title" || v === "=TenderHub.lk")) return { error: "No name or title field found in the form." };
  if (!values.some((v) => v === "description" || v.startsWith(`=${TAGLINE.slice(0, 10)}`))) return { error: "No description field found in the form." };
  const submit = ((form.submit || []) as any[]).find((b) => b.selector && !/sign ?up|register|log ?in|subscribe|search/i.test(b.text || ""));
  if (!submit) return { error: "No submit button found in the form." };
  const config: FormConfig & { auto_configured?: unknown } = {
    url: pageUrl, fields, submit_selector: submit.selector, no_login: true, one_listing: true,
    ...(files[0] ? { file_selector: files[0] } : {}), ...(files.length > 1 ? { file_selectors: files.slice(1) } : {}),
    ...(logo ? { logo_selector: logo } : {}), ...(shots ? { screenshots_selector: shots, screenshots_min: 1, screenshots_max: 3 } : {}),
    ...(check.length ? { check } : {}),
    auto_configured: { policy: POLICY_VERSION, at: new Date().toISOString() },
  };
  return { config };
}

// The loop runs inside the engine, so it keeps going with the owner's PC off
// and Claude closed. It checks every minute whether a cycle is due.
const tick = () => void Autonomy.cycle().catch((e) => console.error("[Autonomy] Cycle failed:", e instanceof Error ? e.message.split("\n")[0] : e));
const backupTick = () => void Autonomy.dailyBackup().catch((e) => console.error("[Autonomy] Daily backup failed:", e instanceof Error ? e.message.split("\n")[0] : e));
if (process.env.NODE_ENV !== "test" && process.env.BACKLINK_AUTONOMY_TIMER !== "off") {
  const healthTick=()=>void ensureAutonomyTables().then(()=>watchdog()).catch(()=>console.error("[Autonomy] Watchdog failed"));
  setTimeout(()=>void ensureAutonomyTables().then(()=>recordDay()).catch(()=>console.error("[Autonomy] Initial report failed")),3000).unref();
  setTimeout(healthTick,120000).unref();
  setInterval(healthTick,5*60000).unref();
  setTimeout(() => { backupTick(); tick(); }, 90_000).unref();
  setInterval(tick, 60_000).unref();
  setInterval(backupTick, 3600_000).unref();
}
