import { queryAll, queryOne, execute } from "../../db/database.js";
import { assertPublicSiteUrl, BacklinkError, domainOf, isPaidOnly, logActivity, normalizeUrl, sqlNow } from "./common.js";

/** A web address the engine may later open: valid http(s) and a public host. */
const siteUrl = (value: string) => assertPublicSiteUrl(normalizeUrl(value));
/** Login / publish / register settings may name a page to open: the same rule applies. */
const checkConfigUrl = (config: unknown) => {
  const url = (config as any)?.url;
  if (typeof url === "string" && url.trim()) siteUrl(url);
};

/** Check an inline_code block; returns the problem or null. */
export function inlineCodeProblem(v: any): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) return "inline_code must be an object.";
  for (const k of Object.keys(v)) if (!["code_selector", "submit_selector", "success_selector"].includes(k)) return `inline_code: unknown key ${k}.`;
  if (typeof v.code_selector !== "string" || !v.code_selector.trim()) return "inline_code.code_selector is required.";
  if (typeof v.submit_selector !== "string" || !v.submit_selector.trim()) return "inline_code.submit_selector is required.";
  if (v.success_selector !== undefined && (typeof v.success_selector !== "string" || !v.success_selector.trim())) return "inline_code.success_selector must be a selector.";
  return null;
}


export type AutomationPolicy = "manual" | "api" | "browser_permitted";
export const AUTOMATION_POLICIES: AutomationPolicy[] = ["manual", "api", "browser_permitted"];
export const API_PUBLISHERS = ["devto", "hashnode", "curlship"] as const;

export interface SiteInput {
  name?: string;
  url?: string;
  login_url?: string;
  /** The site's own account / "My listings" page, opened from the dashboard to see a listing. */
  dashboard_url?: string;
  registration_url?: string;
  category?: string;
  priority?: string;
  relevance?: string;
  cost?: string;
  requirements?: string;
  notes?: string;
  accepts_lk?: string;
  account_email?: string;
  account_status?: string;
  backlink_availability?: string;
  link_rel?: string;
  link_rel_verified?: boolean;
  link_rel_evidence?: string;
  requires_approval?: boolean;
  enabled?: boolean;
  login_config?: Record<string, unknown> | null;
  publish_config?: Record<string, unknown> | null;
  content_rules?: Record<string, unknown> | null;
  register_config?: Record<string, unknown> | null;
}

const TEXT_FIELDS = ["name", "category", "priority", "relevance", "cost", "requirements", "notes", "accepts_lk", "account_status", "backlink_availability", "link_rel_evidence"] as const;
const ACCOUNT_STATUSES = ["none", "registered", "pending_verification", "registration_unclear", "active", "suspended", "closed"];
/** Tables holding rows for one site, children before parents. */
export const SITE_TABLES = ["backlink_discovery_candidates", "backlink_links", "backlink_publications", "backlink_content", "backlink_verifications", "backlink_sessions", "backlink_credentials", "backlink_schedule_runs"] as const;
const LINK_RELS = ["unknown", "dofollow", "nofollow", "none"];

export class BacklinkRegistry {
  private static async ensureExclusions() {
    await execute(`CREATE TABLE IF NOT EXISTS backlink_excluded_domains (
      domain TEXT PRIMARY KEY, reason TEXT NOT NULL, excluded_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  }

  /** Exclude recorded paid sites (marked, not deleted) and remember their domains so imports cannot restore them. */
  static async purgePaidSites(actor: string) {
    await this.ensureExclusions();
    const sites = (await queryAll<{id:number;domain:string;cost:string|null}>(
      "SELECT id,domain,cost FROM backlink_sites WHERE excluded_at IS NULL" )).filter(site => isPaidOnly(site.cost));
    for (const site of sites) await this.exclude(site.id, "paid listing", actor);
    return { removed: sites.length, domains: sites.map(site => site.domain) };
  }

  /**
   * Take a website out of use for good. The site row, its content, publications
   * and links stay as history; it is disabled, marked excluded and its domain is
   * remembered so discovery and imports never add it again.
   */
  static async exclude(id: number, reason: string, actor: string) {
    const site = await this.get(id);
    await this.ensureExclusions();
    const why = String(reason || "excluded").slice(0, 300);
    await execute("INSERT OR REPLACE INTO backlink_excluded_domains (domain,reason) VALUES (?,?)", [site.domain, why]);
    await execute("UPDATE backlink_sites SET enabled = 0, excluded_at = COALESCE(excluded_at, CURRENT_TIMESTAMP), excluded_reason = ?, automation_policy = 'manual' WHERE id = ?", [why, id]);
    const hasBulk = await queryOne("SELECT name FROM sqlite_master WHERE type='table' AND name='backlink_bulk_items'");
    if (hasBulk) await execute("UPDATE backlink_bulk_items SET status='removed',reason=?,updated_at=CURRENT_TIMESTAMP WHERE site_id=?", [`Removed: ${why}`.slice(0, 700), id]);
    await logActivity("backlink_site", id, "SITE_EXCLUDED", actor, { domain: site.domain, reason: why });
  }

  /**
   * Bring an excluded website back: it is enabled again (automation stays
   * manual until it is configured), its domain is no longer blocked for
   * discovery and its policy review starts over. History is untouched.
   */
  static async reactivate(id: number, actor: string) {
    const site = await this.get(id);
    await this.ensureExclusions();
    await execute("DELETE FROM backlink_excluded_domains WHERE domain = ?", [site.domain]);
    await execute("UPDATE backlink_sites SET enabled = 1, excluded_at = NULL, excluded_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [id]);
    const reviews = await queryOne("SELECT name FROM sqlite_master WHERE type='table' AND name='backlink_autonomy_reviews'");
    if (reviews) await execute("DELETE FROM backlink_autonomy_reviews WHERE site_id = ?", [id]);
    await logActivity("backlink_site", id, "SITE_REACTIVATED", actor, { domain: site.domain, was: site.excluded_reason || null });
    return this.get(id);
  }

  static async purgeBlockedSites(actor: string) {
    const sites = await queryAll<{id:number;verdict_reason:string|null}>(`SELECT s.id,c.verdict_reason FROM backlink_sites s
      JOIN backlink_discovery_candidates c ON c.site_id=s.id WHERE c.verdict='blocked'`);
    for (const site of sites) await this.exclude(site.id, site.verdict_reason || 'Site check blocked automation', actor);
    return { removed: sites.length };
  }

  static async list() {
    return queryAll<any>(`
      SELECT s.*,
        (SELECT COUNT(*) FROM backlink_credentials c WHERE c.site_id = s.id) AS has_credential,
        (SELECT use_shared FROM backlink_credentials c WHERE c.site_id = s.id) AS uses_shared_identity,
        (SELECT status FROM backlink_sessions x WHERE x.site_id = s.id) AS session_status,
        (SELECT COUNT(*) FROM backlink_links l WHERE l.site_id = s.id AND l.status = 'LIVE') AS live_links
      FROM backlink_sites s ORDER BY s.priority, s.name`).then((rows) => rows.map(publicSite));
  }

  static async get(id: number) {
    const row = await queryOne<any>("SELECT * FROM backlink_sites WHERE id = ?", [id]);
    if (!row) throw new BacklinkError(`Site #${id} not found.`, 404);
    return row;
  }

  static async create(input: SiteInput, actor: string) {
    if (typeof input.name !== "string" || typeof input.url !== "string" || !input.name.trim() || !input.url.trim()) throw new BacklinkError("Website name and URL are required.");
    const url = siteUrl(input.url);
    const domain = domainOf(url);
    await this.ensureExclusions();
    const exclusion = await queryOne<{reason:string}>("SELECT reason FROM backlink_excluded_domains WHERE domain = ?", [domain]);
    if (exclusion) {
      throw new BacklinkError(`${domain} was excluded: ${exclusion.reason}.`, 409);
    }
    if (isPaidOnly(input.cost)) throw new BacklinkError(`${domain} requires payment and is excluded.`, 409);
    if (await queryOne("SELECT id FROM backlink_sites WHERE domain = ?", [domain])) {
      throw new BacklinkError(`${domain} is already registered.`, 409);
    }
    const res = await execute(
      `INSERT INTO backlink_sites (name, url, domain) VALUES (?, ?, ?)`,
      [input.name.trim().slice(0, 160), url, domain]);
    await this.update(res.lastInsertRowid, input, actor, false);
    await logActivity("backlink_site", res.lastInsertRowid, "SITE_CREATED", actor, { domain });
    return this.get(res.lastInsertRowid);
  }

  static async update(id: number, input: SiteInput, actor: string, log = true) {
    await this.get(id);
    if (isPaidOnly(input.cost)) throw new BacklinkError("Paid listings are excluded. Remove this website instead.", 409);
    const sets: string[] = [];
    const params: unknown[] = [];
    const put = (col: string, val: unknown) => { sets.push(`${col} = ?`); params.push(val); };

    if (typeof input.name === "string" && !input.name.trim()) throw new BacklinkError("The website name cannot be empty.");
    for (const f of TEXT_FIELDS) {
      // The name is a label (160 characters, as on create); other text fields hold notes.
      if (typeof input[f] === "string") put(f, (input[f] as string).trim().slice(0, f === "name" ? 160 : 2000));
    }
    if (input.account_status !== undefined && !ACCOUNT_STATUSES.includes(input.account_status)) {
      throw new BacklinkError(`account_status must be one of ${ACCOUNT_STATUSES.join(", ")}.`);
    }
    if (input.link_rel !== undefined) {
      if (!LINK_RELS.includes(input.link_rel)) throw new BacklinkError(`link_rel must be one of ${LINK_RELS.join(", ")}.`);
      put("link_rel", input.link_rel);
    }
    if (typeof input.link_rel_verified === "boolean") put("link_rel_verified", input.link_rel_verified ? 1 : 0);
    if (typeof input.url === "string") {
      if (!input.url.trim()) throw new BacklinkError("The website URL cannot be empty.");
      const url = siteUrl(input.url);
      const domain = domainOf(url);
      const current = await this.get(id);
      // The domain identifies the site (duplicates, exclusions, link checks): keep it in step with the URL.
      if (domain !== current.domain) {
        await this.ensureExclusions();
        const exclusion = await queryOne<{ reason: string }>("SELECT reason FROM backlink_excluded_domains WHERE domain = ?", [domain]);
        if (exclusion) throw new BacklinkError(`${domain} was excluded: ${exclusion.reason}.`, 409);
        if (await queryOne("SELECT id FROM backlink_sites WHERE domain = ? AND id <> ?", [domain, id])) throw new BacklinkError(`${domain} is already registered.`, 409);
        put("domain", domain);
      }
      put("url", url);
    }
    if (typeof input.login_url === "string") put("login_url", input.login_url ? siteUrl(input.login_url) : null);
    if (typeof input.dashboard_url === "string") {
      const site = await this.get(id);
      const value = input.dashboard_url ? siteUrl(input.dashboard_url) : null;
      const host = value ? new URL(value).hostname.replace(/^www./, "") : "";
      if (value && host !== site.domain && !host.endsWith(`.${site.domain}`)) throw new BacklinkError(`The dashboard URL must be on ${site.domain}.`);
      put("dashboard_url", value);
    }
    if (typeof input.registration_url === "string") put("registration_url", input.registration_url ? siteUrl(input.registration_url) : null);
    for (const config of [input.login_config, input.publish_config, input.register_config]) checkConfigUrl(config);
    if (typeof input.account_email === "string") put("account_email", input.account_email.trim().slice(0, 255) || null);
    if (typeof input.requires_approval === "boolean") put("requires_approval", input.requires_approval ? 1 : 0);
    if (typeof input.enabled === "boolean") put("enabled", input.enabled ? 1 : 0);
    if (input.login_config !== undefined) put("login_config_json", input.login_config ? JSON.stringify(input.login_config) : null);
    if (input.publish_config !== undefined) put("publish_config_json", input.publish_config ? JSON.stringify(input.publish_config) : null);
    if (input.content_rules !== undefined) put("content_rules_json", input.content_rules ? JSON.stringify(input.content_rules) : null);
    if (input.register_config) { const bad = inlineCodeProblem((input.register_config as any).inline_code); if (bad) throw new BacklinkError(bad); }
    if (input.register_config !== undefined) put("register_config_json", input.register_config ? JSON.stringify(input.register_config) : null);

    if (!sets.length) return this.get(id);
    sets.push("updated_at = CURRENT_TIMESTAMP");
    await execute(`UPDATE backlink_sites SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
    if (log) await logActivity("backlink_site", id, "SITE_UPDATED", actor, { fields: Object.keys(input) });
    return this.get(id);
  }

  /**
   * Automation is opt-in per site and must be confirmed by a named admin who
   * has checked the site's terms. "api" also needs a supported publisher.
   */
  static async setAutomationPolicy(id: number, policy: AutomationPolicy, publisher: string | undefined, termsConfirmed: boolean, actor: string) {
    if (!AUTOMATION_POLICIES.includes(policy)) throw new BacklinkError(`policy must be one of ${AUTOMATION_POLICIES.join(", ")}.`);
    const site = await this.get(id);
    if (policy !== "manual" && !termsConfirmed) {
      throw new BacklinkError("Confirm that this site's terms allow automated publishing before enabling automation.");
    }
    if (policy !== "manual") {
      const candidate = await queryOne<{ verdict: string | null }>("SELECT verdict FROM backlink_discovery_candidates WHERE site_id = ?", [id]);
      if (candidate && candidate.verdict !== "ready_to_map") {
        throw new BacklinkError("The free-site finder has not cleared this site for form mapping. Recheck and resolve its current finding before enabling automation.", 409);
      }
    }
    if (policy === "api" && !API_PUBLISHERS.includes(publisher as any)) {
      throw new BacklinkError(`API automation needs a supported publisher: ${API_PUBLISHERS.join(", ")}.`);
    }
    if (policy === "api" && publisher === "curlship" && site.domain !== "curlship.com") {
      throw new BacklinkError("The CurlShip publisher is only available for curlship.com.");
    }
    if (policy === "browser_permitted") {
      const cfg = site.publish_config_json ? JSON.parse(site.publish_config_json) : null;
      if (!cfg?.url || !cfg?.fields) throw new BacklinkError("Set a publish_config (url, fields, submit selector) before enabling browser automation.");
    }
    const capability = policy === "manual" ? "manual" : policy === "api" ? `api:${publisher}` : "browser";
    await execute(
      `UPDATE backlink_sites SET automation_policy = ?, publishing_capability = ?, automation_confirmed_by = ?, automation_confirmed_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [policy, capability, policy === "manual" ? null : actor, policy === "manual" ? null : sqlNow(), id]);
    await logActivity("backlink_site", id, "AUTOMATION_POLICY_SET", actor, { policy, publisher: publisher || null, termsConfirmed });
    return this.get(id);
  }

  /**
   * Automatic account creation is opt-in per site, like automated publishing:
   * a named admin confirms the site's terms allow it. Turning it off is free.
   */
  static async setAutoRegister(id: number, enabled: boolean, termsConfirmed: boolean, actor: string) {
    const site = await this.get(id);
    if (enabled && !termsConfirmed) throw new BacklinkError("Confirm that this site's terms allow creating the account automatically.");
    if (enabled && !site.registration_url) throw new BacklinkError("Set the site's registration URL first.");
    await execute("UPDATE backlink_sites SET auto_register_confirmed_by = ?, auto_register_confirmed_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [enabled ? actor : null, enabled ? sqlNow() : null, id]);
    await logActivity("backlink_site", id, enabled ? "AUTO_REGISTER_ENABLED" : "AUTO_REGISTER_DISABLED", actor, { termsConfirmed });
    return this.get(id);
  }

  static async remove(id: number, actor: string) {
    const site = await this.get(id);
    if (await queryOne("SELECT id FROM backlink_links WHERE site_id=? UNION ALL SELECT id FROM backlink_publications WHERE site_id=? AND mode='live' LIMIT 1",[id,id])) {
      await this.exclude(id,"Archived by staff. Listing history retained.",actor);
      return;
    }
    // SQLite foreign keys are not enforced here, so dependent rows are removed
    // explicitly (children first) instead of relying on ON DELETE CASCADE.
    for (const table of SITE_TABLES) await execute(`DELETE FROM ${table} WHERE site_id = ?`, [id]);
    await execute("DELETE FROM backlink_sites WHERE id = ?", [id]);
    await logActivity("backlink_site", id, "SITE_DELETED", actor, { domain: site.domain });
  }

  /**
   * Import the researched opportunity sheet. Existing domains are updated, not
   * duplicated. Rows without a usable URL are reported back, never invented.
   */
  static async importCsv(csv: string, actor: string, skipExisting = false) {
    const rows = parseCsv(csv);
    if (rows.length < 2) throw new BacklinkError("CSV has no data rows.");
    const header = rows[0].map((h) => h.trim().toLowerCase());
    const col = (name: RegExp) => header.findIndex((h) => name.test(h));
    const idx = {
      priority: col(/^priority/), group: col(/^group|^category/), name: col(/^website|^site$|^name/),
      url: col(/submission|^url$|registration/), cost: col(/free or paid|^free/), backlink: col(/backlink allowed|link allowed/),
      rel: col(/dofollow/), checked: col(/how checked|status \(checked/), lk: col(/accepts lk/), req: col(/requirement/),
      relevance: col(/relevance|value/), notes: col(/^notes/),
    };
    if (idx.name < 0 || idx.url < 0) throw new BacklinkError("CSV needs at least a website name column and a URL column.");

    const result = { created: 0, updated: 0, skipped: [] as Array<{ row: number; reason: string }> };
    for (let r = 1; r < rows.length; r++) {
      const cell = (i: number) => (i >= 0 ? String(rows[r][i] ?? "").trim() : "");
      const name = cell(idx.name);
      const rawUrl = (cell(idx.url).match(/https?:\/\/[^\s)]+/) || [])[0];
      if (!name || !rawUrl) { result.skipped.push({ row: r + 1, reason: "no website name or URL" }); continue; }
      if (/DEAD/i.test(cell(idx.checked))) { result.skipped.push({ row: r + 1, reason: "marked dead" }); continue; }
      const relText = cell(idx.rel).toLowerCase();
      const verified = /verified/i.test(cell(idx.checked)) || /verified/i.test(cell(idx.rel));
      const input: SiteInput = {
        name, url: rawUrl, registration_url: rawUrl,
        priority: cell(idx.priority), category: cell(idx.group), cost: cell(idx.cost), relevance: cell(idx.relevance),
        requirements: cell(idx.req), notes: [cell(idx.notes), cell(idx.backlink) && `Backlink: ${cell(idx.backlink)}`].filter(Boolean).join(" | "),
        accepts_lk: cell(idx.lk),
        link_rel: /dofollow/.test(relText) && !/likely/.test(relText) ? "dofollow" : /nofollow/.test(relText) ? "nofollow" : /no link|no outbound|n\/a/.test(relText) ? "none" : "unknown",
        link_rel_verified: verified && /(do|no)follow|no link/.test(relText),
        backlink_availability: /^no\b/i.test(cell(idx.backlink)) ? "no" : /^yes/i.test(cell(idx.backlink)) ? "yes" : "unknown",
      };
      if (isPaidOnly(input.cost)) { result.skipped.push({ row: r + 1, reason: "paid listing excluded" }); continue; }
      try {
        const domain = domainOf(rawUrl);
        const existing = await queryOne<{ id: number }>("SELECT id FROM backlink_sites WHERE domain = ?", [domain]);
        if (existing && skipExisting) {
          result.skipped.push({ row: r + 1, reason: "Domain already exists" });
        } else if (existing) { await this.update(existing.id, input, actor, false); result.updated++; }
        else { await this.create(input, actor); result.created++; }
      } catch (e) {
        result.skipped.push({ row: r + 1, reason: (e as Error).message });
      }
    }
    await logActivity("backlink_site", "import", "SITES_IMPORTED", actor, { created: result.created, updated: result.updated, skipped: result.skipped.length });
    return result;
  }
}

/** API view of a site: config JSON parsed, no secrets (none are stored here). */
export function publicSite(row: any) {
  const parse = (v: string | null) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  return {
    ...row,
    login_config: parse(row.login_config_json),
    publish_config: parse(row.publish_config_json),
    content_rules: parse(row.content_rules_json),
    register_config: parse(row.register_config_json),
    auto_register: Boolean(row.auto_register_confirmed_by),
    login_config_json: undefined, publish_config_json: undefined, content_rules_json: undefined, register_config_json: undefined,
    has_credential: Boolean(row.has_credential),
    uses_shared_identity: Boolean(row.uses_shared_identity),
    requires_approval: Boolean(row.requires_approval),
    enabled: Boolean(row.enabled),
    link_rel_verified: Boolean(row.link_rel_verified),
  };
}

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}
