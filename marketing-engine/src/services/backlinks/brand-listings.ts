import { CONFIG } from "../../config/env.js";
import { execute, queryAll, queryOne } from "../../db/database.js";
import { BacklinkError, isPaidOnly, logActivity } from "./common.js";
import { Brand, BrandKey, BRANDS, brandFor, brandMapping, brandRelevant, DEFAULT_BRAND, extraBrands, isBrandKey, listedBrands } from "./brands.js";
import { BrandStore, ensureBrands } from "./brand-store.js";
import type { SiteSecret } from "./credentials.js";

/**
 * A second brand on the websites where the engine's automation already works
 * (2.3.0). The TenderHub workflow is not touched: this runs after it in the
 * same cycle, with its own on/off switch, its own daily allowance and one
 * listing per website. It never signs up, never opens a website the TenderHub
 * automation has not already been set up for, and never submits twice.
 */
export interface BrandSettings { brand: BrandKey; enabled: boolean; daily_limit: number; contact_email: string | null; updated_by?: string | null; updated_at?: string | null }
const LIVE_STATES = "'PUBLISHED','SUBMITTED_PENDING_REVIEW','PUBLISHING','NEEDS_REVIEW','QUEUED','RETRY','NEEDS_HUMAN','AWAITING_MANUAL'";
const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,180}\.[a-z]{2,}$/i;

function requireBrand(key: unknown): Brand {
  if (!isBrandKey(key) || key === DEFAULT_BRAND || BRANDS[key].status === "archived") throw new BacklinkError("Unknown brand.", 404);
  return BRANDS[key];
}

export class BrandListings {
  static async settings(key: BrandKey): Promise<BrandSettings> {
    await ensureBrands();
    await execute("INSERT OR IGNORE INTO backlink_brand_settings (brand) VALUES (?)", [key]);
    const r = await queryOne<any>("SELECT * FROM backlink_brand_settings WHERE brand = ?", [key]);
    return { brand: key, enabled: !!r?.enabled, daily_limit: Math.min(3, Math.max(1, Number(r?.daily_limit) || 1)), contact_email: r?.contact_email || null, updated_by: r?.updated_by, updated_at: r?.updated_at };
  }

  static async updateSettings(key: unknown, input: any, actor: string) {
    await ensureBrands();
    const brand = requireBrand(key);
    const cur = await this.settings(brand.key);
    const next = { ...cur };
    if (input?.enabled !== undefined) { if (typeof input.enabled !== "boolean") throw new BacklinkError("enabled must be true or false."); next.enabled = input.enabled; }
    if (next.enabled && brand.custom && brand.status !== "active") throw new BacklinkError("Confirm the details read from the website first.", 409);
    if (input?.daily_limit !== undefined) {
      const n = Number(input.daily_limit);
      if (!Number.isInteger(n) || n < 1 || n > 3) throw new BacklinkError("Listings per day must be 1, 2 or 3.");
      next.daily_limit = n;
    }
    if (input?.contact_email !== undefined) {
      const v = String(input.contact_email || "").trim();
      if (v && !EMAIL.test(v)) throw new BacklinkError("Contact email is not a valid address.");
      next.contact_email = v || null;
    }
    await execute("UPDATE backlink_brand_settings SET enabled = ?, daily_limit = ?, contact_email = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE brand = ?",
      [next.enabled ? 1 : 0, next.daily_limit, next.contact_email, actor, brand.key]);
    await logActivity("backlink_brand", brand.key, "BRAND_SETTINGS_UPDATED", actor, { enabled: next.enabled, daily_limit: next.daily_limit, contact_email_set: !!next.contact_email });
    return this.settings(brand.key);
  }

  /** The website as the publisher must see it for this brand: same website, the brand's own form mapping. */
  static async siteFor(brand: Brand, site: any): Promise<{ site?: any; reason: string }> {
    if (site.excluded_at || !site.enabled) return { reason: "Website is excluded or disabled." };
    if (isPaidOnly(site.cost)) return { reason: "Paid listing only (free plans only)." };
    const rel = brandRelevant(brand, site);
    if (!rel.ok) return { reason: rel.reason };
    if (site.automation_policy !== "browser_permitted") return { reason: site.automation_policy === "api" ? "This website is posted through an API set up for TenderHub only." : "Automation is not set up on this website." };
    const row = await queryOne<any>("SELECT publish_config_json, custom_mapping FROM backlink_brand_sites WHERE brand = ? AND site_id = ?", [brand.key, site.id]);
    if (row?.custom_mapping && row.publish_config_json) return { site: { ...site, publish_config_json: row.publish_config_json }, reason: "" };
    let base: any = null;
    try { base = JSON.parse(site.publish_config_json || "null"); } catch { base = null; }
    const mapped = brandMapping(brand, base);
    if (!mapped.config) return { reason: mapped.reason || "No usable form mapping." };
    return { site: { ...site, publish_config_json: JSON.stringify(mapped.config) }, reason: "" };
  }

  /**
   * Form values for this brand: only its own public details. Nothing from TenderHub's saved identity is carried
   * over, so a WorkSuite form can never show a TenderHub (or test) name, phone or email. The contact email is the
   * one the owner saved for the brand, else the brand's public one.
   */
  static secretFor(brand: Brand, secret: SiteSecret | null, settings: BrandSettings | null): SiteSecret | null {
    if (!secret) return secret;
    const extra = { ...brand.profile } as Record<string, string>;
    if (settings?.contact_email) extra.email = settings.contact_email;
    return { ...secret, extra };
  }

  /** The values used on a website for this brand. A public form needs no account, so TenderHub's is not read at all. */
  static async brandSecret(brand: Brand, site: any, settings?: BrandSettings | null): Promise<SiteSecret> {
    const s = settings ?? await this.settings(brand.key);
    const cfg = site?.publish_config_json ? JSON.parse(site.publish_config_json) : {};
    if (cfg.no_login) return this.secretFor(brand, { username: s.contact_email || brand.profile.email || "", password: "" } as SiteSecret, s) as SiteSecret;
    const { BacklinkCredentials } = await import("./credentials.js");
    return this.secretFor(brand, await BacklinkCredentials.resolve(site.id), s) as SiteSecret;
  }

  /** Has this brand a listing on the website, sent or waiting? */
  static async hasListing(key: BrandKey, siteId: number) {
    return !!await queryOne(`SELECT p.id FROM backlink_publications p JOIN backlink_content c ON c.id = p.content_id
        WHERE p.site_id = ? AND p.mode = 'live' AND c.brand = ? AND p.status IN (${LIVE_STATES}) LIMIT 1`, [siteId, key])
      || !!await queryOne("SELECT id FROM backlink_links WHERE site_id = ? AND brand = ? LIMIT 1", [siteId, key]);
  }

  /** Live submissions this brand has used today (Sri Lanka day). */
  static async sentToday(key: BrandKey, exceptPublication = 0) {
    const { colombo } = await import("./schedule.js");
    const start = new Date(Date.parse(colombo(new Date()).dayKey + "T00:00:00+05:30")).toISOString().slice(0, 19).replace("T", " ");
    return Number((await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM backlink_publications p JOIN backlink_content c ON c.id = p.content_id
      WHERE c.brand = ? AND p.mode = 'live' AND p.id != ? AND p.claimed_at >= ? AND p.status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW','PUBLISHING','NEEDS_REVIEW')`, [key, exceptPublication, start]))?.n || 0);
  }

  /** Daily allowance check right before a live submission. */
  static async reserve(key: BrandKey, publicationId: number, limit: number) {
    return (await this.sentToday(key, publicationId)) < limit;
  }

  /** Where this brand stands on every website the automation is set up for. No browser is used. */
  static async review(key: unknown) {
    await ensureBrands();
    const brand = requireBrand(key);
    const sites = await queryAll<any>("SELECT * FROM backlink_sites WHERE automation_policy IN ('browser_permitted','api') ORDER BY (domain LIKE '%.lk') DESC, id");
    const rows = [];
    for (const site of sites) {
      let state = "ready", reason = "";
      if (await this.hasListing(brand.key, site.id)) { state = "listed"; reason = "A listing is already sent or live here (one per website)."; }
      else {
        const own = await this.siteFor(brand, site);
        if (!own.site) { state = /Not relevant/.test(own.reason) ? "not_relevant" : "waiting"; reason = own.reason; }
        else if (await queryOne("SELECT 1 FROM backlink_discovery_candidates WHERE site_id = ? AND COALESCE(verdict, '') != 'ready_to_map'", [site.id])) {
          // The engine's own form-and-rules check holds this website for every brand (CAPTCHA, no form found, terms).
          const c = await queryOne<any>("SELECT verdict_reason FROM backlink_discovery_candidates WHERE site_id = ?", [site.id]);
          state = "waiting"; reason = String(c?.verdict_reason || "The website check is not complete.");
        }
        else if (!site.first_live_approved_at && !await queryOne("SELECT id FROM backlink_publications WHERE site_id = ? AND mode = 'live' AND status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW') LIMIT 1", [site.id])) {
          state = "waiting"; reason = "The website has not had its first approved live post yet.";
        }
      }
      // Written only when something changed, so opening the page does not rewrite every row.
      const prev = await queryOne<any>("SELECT state, reason FROM backlink_brand_sites WHERE brand = ? AND site_id = ?", [brand.key, site.id]);
      if (!prev || prev.state !== state || String(prev.reason || "") !== reason.slice(0, 400)) await execute(`INSERT INTO backlink_brand_sites (brand, site_id, state, reason, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(brand, site_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, updated_at = CURRENT_TIMESTAMP`, [brand.key, site.id, state, reason.slice(0, 400)]);
      rows.push({ site_id: site.id, domain: site.domain, name: site.name, state, reason });
    }
    return rows;
  }

  /** A website's own form mapping for this brand, written by staff where the TenderHub one cannot be reused. */
  static async setMapping(key: unknown, siteId: number, config: any, actor: string) {
    await ensureBrands();
    const brand = requireBrand(key);
    const site = await queryOne<any>("SELECT id, url, automation_policy FROM backlink_sites WHERE id = ?", [siteId]);
    if (!site) throw new BacklinkError("Website not found.", 404);
    if (site.automation_policy !== "browser_permitted") throw new BacklinkError("Automation is not set up on this website.", 409);
    if (config === null) {
      await execute("UPDATE backlink_brand_sites SET publish_config_json = NULL, custom_mapping = 0, updated_at = CURRENT_TIMESTAMP WHERE brand = ? AND site_id = ?", [brand.key, siteId]);
    } else {
      if (!config || typeof config !== "object" || typeof config.url !== "string" || typeof config.submit_selector !== "string" || !config.fields || typeof config.fields !== "object" || !Object.keys(config.fields).length) {
        throw new BacklinkError("A mapping needs url, fields and submit_selector.");
      }
      if (new URL(config.url).origin !== new URL(site.url).origin) throw new BacklinkError("The form must be on the website itself.");
      if (config.creates_account) throw new BacklinkError("A mapping that signs up an account is not allowed for a second brand.");
      const text = JSON.stringify(config);
      if (text.length > 20_000) throw new BacklinkError("Mapping is too large.");
      if (/tenderhub/i.test(text)) throw new BacklinkError("The mapping still contains TenderHub values.");
      await execute(`INSERT INTO backlink_brand_sites (brand, site_id, state, publish_config_json, custom_mapping, updated_at) VALUES (?, ?, 'ready', ?, 1, CURRENT_TIMESTAMP)
        ON CONFLICT(brand, site_id) DO UPDATE SET publish_config_json = excluded.publish_config_json, custom_mapping = 1, updated_at = CURRENT_TIMESTAMP`,
      [brand.key, siteId, JSON.stringify({ ...config, brand: brand.key })]);
    }
    await logActivity("backlink_brand", brand.key, "BRAND_MAPPING_SET", actor, { siteId, cleared: config === null });
    return (await this.review(brand.key)).find((r) => r.site_id === siteId);
  }

  /** Prepare this brand's post for one website and fill the form without submitting (test mode). */
  static async preview(key: unknown, siteId: number, actor: string) {
    await ensureBrands();
    const brand = requireBrand(key);
    const { BacklinkRegistry } = await import("./registry.js");
    const site = await BacklinkRegistry.get(siteId);
    const own = await this.siteFor(brand, site);
    if (!own.site) throw new BacklinkError(own.reason, 409);
    const { BacklinkContent } = await import("./content.js");
    const { BacklinkWorker } = await import("./worker.js");
    let post = await queryOne<any>("SELECT * FROM backlink_content WHERE site_id = ? AND brand = ? AND status IN ('PENDING_APPROVAL','APPROVED') ORDER BY id DESC LIMIT 1", [siteId, brand.key]);
    if (!post) post = await BacklinkContent.generate(siteId, { brand: brand.key }, actor);
    if (post.status === "PENDING_APPROVAL") {
      const { Autonomy } = await import("./autonomous.js");
      await Autonomy.approveIfAllowed(post.id, site);
      post = await BacklinkContent.get(post.id);
    }
    if (post.status !== "APPROVED") return { content: post, publication: null, note: "Post prepared and waiting for approval; the test fill runs once it is approved." };
    const pub: any = await BacklinkWorker.queue(post.id, "test", actor);
    // A test fill can be run again (after a mapping change, or when an earlier one was stopped by a missing detail): nothing is ever submitted in test mode.
    if (["FAILED", "FAILED_VERIFICATION", "NEEDS_HUMAN", "DRY_RUN"].includes(pub.status)) {
      await execute("UPDATE backlink_publications SET status = 'QUEUED', last_error = NULL, next_attempt_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND mode = 'test'", [pub.id]);
      pub.status = "QUEUED";
    }
    if (pub.status === "QUEUED" || pub.status === "RETRY") await BacklinkWorker.runDue(1, actor, { publicationIds: [pub.id] });
    return { content: post, publication: await queryOne("SELECT id, status, mode, last_error, artifact_path IS NOT NULL AS has_screenshot FROM backlink_publications WHERE id = ?", [pub.id]), note: "Test fill: the form was filled and nothing was submitted." };
  }

  /** One pass, called from the autonomy cycle after the TenderHub schedule. */
  static async tick(actor: string) {
    await ensureBrands();
    const out: Record<string, unknown> = {};
    for (const brand of extraBrands()) {
      const s = await this.settings(brand.key);
      if (!s.enabled) { out[brand.key] = "off"; continue; }
      const { Autonomy } = await import("./autonomous.js");
      const state = await Autonomy.state();
      if (!state.active) { out[brand.key] = "waiting: autonomous operation is off"; continue; }
      const { BacklinkWorker } = await import("./worker.js");
      const { BacklinkContent } = await import("./content.js");
      const mode = CONFIG.BACKLINK_MODE === "live" ? "live" : "test";
      const result = { made: 0, submitted: 0, refused: [] as string[], note: "" };

      // Posts of this brand that are already queued (or due for a retry) go first.
      const due = (await queryAll<{ id: number }>(`SELECT p.id FROM backlink_publications p JOIN backlink_content c ON c.id = p.content_id
        WHERE c.brand = ? AND p.status IN ('QUEUED','RETRY') ORDER BY p.id LIMIT 3`, [brand.key])).map((r) => r.id);
      const room = async () => s.daily_limit - await this.sentToday(brand.key);
      if (due.length && await room() > 0 && !await Autonomy.browserBusy()) {
        const ran: any = await BacklinkWorker.runDue(1, actor, { publicationIds: due });
        result.submitted += Number(ran?.published || 0) + Number(ran?.needs_review || 0);
      }

      const waiting = Number((await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM backlink_publications p JOIN backlink_content c ON c.id = p.content_id
        WHERE c.brand = ? AND p.mode = 'live' AND p.status IN ('QUEUED','RETRY','PUBLISHING')`, [brand.key]))?.n || 0);
      let free = await room() - waiting;
      if (free <= 0) { result.note = "Today's allowance is used."; out[brand.key] = result; continue; }
      const ready = (await this.review(brand.key)).filter((r) => r.state === "ready");
      if (!ready.length) { result.note = "No website is ready for this brand."; out[brand.key] = result; continue; }
      for (const r of ready) {
        if (free <= 0 || await Autonomy.stopped()) break;
        if (await Autonomy.browserBusy()) { result.note = "Browser busy; continued in the next cycle."; break; }
        const site = await queryOne<any>("SELECT * FROM backlink_sites WHERE id = ?", [r.site_id]);
        try {
          let post = await queryOne<any>("SELECT * FROM backlink_content WHERE site_id = ? AND brand = ? AND status IN ('PENDING_APPROVAL','APPROVED') ORDER BY id DESC LIMIT 1", [r.site_id, brand.key]);
          if (!post) { post = await BacklinkContent.generate(r.site_id, { brand: brand.key }, actor); result.made++; }
          if (post.status === "PENDING_APPROVAL") {
            const ok = await Autonomy.approveIfAllowed(post.id, site);
            if (!ok.approved) { result.refused.push(`${r.domain}: ${ok.reason}`.slice(0, 160)); continue; }
          }
          const pub: any = await BacklinkWorker.queue(post.id, mode, actor);
          await execute("UPDATE backlink_brand_sites SET content_id = ?, publication_id = ?, updated_at = CURRENT_TIMESTAMP WHERE brand = ? AND site_id = ?", [post.id, pub.id, brand.key, r.site_id]);
          const ran: any = await BacklinkWorker.runDue(1, actor, { publicationIds: [pub.id] });
          if (ran?.skipped) { result.note = "Worker busy; continued in the next cycle."; break; }
          result.submitted += Number(ran?.published || 0) + Number(ran?.needs_review || 0);
          free--;
        } catch (e) {
          result.refused.push(`${r.domain}: ${(e as Error).message.split("\n")[0]}`.slice(0, 160));
        }
      }
      await this.review(brand.key);
      out[brand.key] = result;
    }
    return out;
  }

  /** Everything the Brands page shows. */
  static async dashboard() {
    await ensureBrands();
    // The number to match: TenderHub's listing pages where the link is live right now.
    const target = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM backlink_links WHERE COALESCE(brand, 'tenderhub') = 'tenderhub' AND status = 'LIVE'"))?.n || 0);
    const brands = [];
    for (const brand of listedBrands()) {
      const settings = await this.settings(brand.key);
      const sites = brand.custom && brand.status !== "active" ? [] : await this.review(brand.key);
      const posts = await queryAll<any>(`SELECT c.id, c.site_id, s.domain, c.title, c.description, c.status, c.anchor_text, c.target_url, c.created_at, (c.poster_path IS NOT NULL) AS has_poster,
          (SELECT p.status FROM backlink_publications p WHERE p.content_id = c.id ORDER BY p.id DESC LIMIT 1) AS publication_status,
          (SELECT p.mode FROM backlink_publications p WHERE p.content_id = c.id ORDER BY p.id DESC LIMIT 1) AS publication_mode,
          (SELECT p.last_error FROM backlink_publications p WHERE p.content_id = c.id ORDER BY p.id DESC LIMIT 1) AS publication_note,
          (SELECT p.live_url FROM backlink_publications p WHERE p.content_id = c.id ORDER BY p.id DESC LIMIT 1) AS live_url
        FROM backlink_content c JOIN backlink_sites s ON s.id = c.site_id WHERE c.brand = ? ORDER BY c.id DESC LIMIT 100`, [brand.key]);
      const links = await queryAll<any>(`SELECT l.id, l.site_id, s.domain, l.page_url, l.status, l.classification, l.last_checked_at FROM backlink_links l JOIN backlink_sites s ON s.id = l.site_id
        WHERE l.brand = ? ORDER BY l.id DESC LIMIT 100`, [brand.key]);
      const count = (st: string) => sites.filter((x) => x.state === st).length;
      brands.push({
        key: brand.key, name: brand.name, home: brand.home, profile: brand.profile, settings,
        custom: !!brand.custom, status: brand.custom ? brand.status : "active", details: brand.custom ? await BrandStore.view(brand.key) : null, target_live_links: target,
        sent_today: await this.sentToday(brand.key),
        totals: { websites: sites.length, ready: count("ready"), listed: count("listed"), waiting: count("waiting"), not_relevant: count("not_relevant"), posts: posts.length, links: links.length, live_links: links.filter((l) => l.status === "LIVE").length },
        sites, posts, links,
      });
    }
    return { mode: CONFIG.BACKLINK_MODE, tenderhub_live_links: target, brands, note: "TenderHub keeps its own schedule and limits. A second brand uses only websites where automation is already set up, one listing per website." };
  }
}
