import { queryAll, queryOne, execute } from "../../db/database.js";
import { BacklinkError, domainOf, logActivity, normalizeUrl, sqlNow } from "./common.js";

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
    if (!input.name || !input.url) throw new BacklinkError("Website name and URL are required.");
    const url = normalizeUrl(input.url);
    const domain = domainOf(url);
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
    const sets: string[] = [];
    const params: unknown[] = [];
    const put = (col: string, val: unknown) => { sets.push(`${col} = ?`); params.push(val); };

    for (const f of TEXT_FIELDS) {
      if (typeof input[f] === "string") put(f, (input[f] as string).trim().slice(0, 2000));
    }
    if (input.account_status !== undefined && !ACCOUNT_STATUSES.includes(input.account_status)) {
      throw new BacklinkError(`account_status must be one of ${ACCOUNT_STATUSES.join(", ")}.`);
    }
    if (input.link_rel !== undefined) {
      if (!LINK_RELS.includes(input.link_rel)) throw new BacklinkError(`link_rel must be one of ${LINK_RELS.join(", ")}.`);
      put("link_rel", input.link_rel);
    }
    if (typeof input.link_rel_verified === "boolean") put("link_rel_verified", input.link_rel_verified ? 1 : 0);
    if (typeof input.url === "string") put("url", normalizeUrl(input.url));
    if (typeof input.login_url === "string") put("login_url", input.login_url ? normalizeUrl(input.login_url) : null);
    if (typeof input.dashboard_url === "string") {
      const site = await this.get(id);
      const value = input.dashboard_url ? normalizeUrl(input.dashboard_url) : null;
      const host = value ? new URL(value).hostname.replace(/^www./, "") : "";
      if (value && host !== site.domain && !host.endsWith(`.${site.domain}`)) throw new BacklinkError(`The dashboard URL must be on ${site.domain}.`);
      put("dashboard_url", value);
    }
    if (typeof input.registration_url === "string") put("registration_url", input.registration_url ? normalizeUrl(input.registration_url) : null);
    if (typeof input.account_email === "string") put("account_email", input.account_email.trim().slice(0, 255) || null);
    if (typeof input.requires_approval === "boolean") put("requires_approval", input.requires_approval ? 1 : 0);
    if (typeof input.enabled === "boolean") put("enabled", input.enabled ? 1 : 0);
    if (input.login_config !== undefined) put("login_config_json", input.login_config ? JSON.stringify(input.login_config) : null);
    if (input.publish_config !== undefined) put("publish_config_json", input.publish_config ? JSON.stringify(input.publish_config) : null);
    if (input.content_rules !== undefined) put("content_rules_json", input.content_rules ? JSON.stringify(input.content_rules) : null);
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
