import { isIP } from "node:net";
import { safeGet } from "./public-web.js";
import { atomicBatch, execute, queryAll, queryOne } from "../../db/database.js";
import { BacklinkError, domainOf, logActivity, sqlTime } from "./common.js";
import { BacklinkRegistry } from "./registry.js";
import { siteIsActive } from "./discovery.js";

/**
 * Staff-managed discovery sources. Staff paste website URLs (for example
 * Sri Lankan ad and directory sites they found), or the URL of a list they may
 * use (one website per line, or a JSON array). The daily job checks each new
 * website the same way as catalog candidates: active, not already known, not
 * excluded; then the read-only form and terms check. Nothing is enabled or
 * submitted here.
 */
const LIST_REFRESH_MS = 20 * 3600_000;
const MAX_FROM_LIST = 500;

/** A public http(s) website URL, or null. Pure. */
export function cleanSourceUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const raw = value.trim();
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase();
    if (!/^https?:$/.test(url.protocol) || url.port || url.username || url.password || isIP(host)
      || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)
      || /\.(?:local|localhost|internal|invalid|example|test|onion|arpa)$/.test(host)
      || /(?:^|\.)tenderhub\.lk$/.test(host)) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/** Website URLs in a list body: JSON array (strings or {url}) or free text. Pure. */
export function urlsInList(body: string): string[] {
  let found: unknown[] = [];
  try {
    const data = JSON.parse(body);
    const rows = Array.isArray(data) ? data : Array.isArray(data?.sites) ? data.sites : Array.isArray(data?.directories) ? data.directories : [];
    found = rows.map((r: any) => (typeof r === "string" ? r : r?.url));
  } catch {
    found = body.match(/https?:\/\/[^\s"'<>)\]]+/gi) || [];
  }
  const out = new Map<string, string>();
  for (const v of found) {
    const url = cleanSourceUrl(v);
    if (url && !out.has(domainOf(url))) out.set(domainOf(url), url);
    if (out.size >= MAX_FROM_LIST) break;
  }
  return [...out.values()];
}

export class DiscoverySources {
  static async add(input: { urls: string[]; kind?: "site" | "list"; region?: string; label?: string }, actor: string) {
    const kind = input.kind === "list" ? "list" : "site";
    const region = input.region ? String(input.region).toUpperCase().slice(0, 8) : null;
    const added: string[] = [], skipped: { url: string; reason: string }[] = [];
    for (const raw of (input.urls || []).slice(0, 200)) {
      const url = cleanSourceUrl(raw);
      if (!url) { skipped.push({ url: String(raw).slice(0, 200), reason: "not a public http(s) website URL" }); continue; }
      const res = await execute("INSERT OR IGNORE INTO backlink_discovery_sources (kind, url, label, region, added_by) VALUES (?, ?, ?, ?, ?)",
        [kind, url, input.label ? String(input.label).slice(0, 160) : null, region, actor]);
      if (res.changes) added.push(url); else skipped.push({ url, reason: "already in the source list" });
    }
    if (!added.length && !skipped.length) throw new BacklinkError("Give at least one website URL.");
    await logActivity("backlink_discovery", 1, "DISCOVERY_SOURCES_ADDED", actor, { kind, added: added.length, skipped: skipped.length });
    return { added, skipped };
  }

  static async list(limit = 200) {
    return queryAll<any>(`SELECT d.*, s.name AS site_name, c.verdict FROM backlink_discovery_sources d
      LEFT JOIN backlink_sites s ON s.id = d.site_id LEFT JOIN backlink_discovery_candidates c ON c.site_id = d.site_id
      ORDER BY d.id DESC LIMIT ?`, [limit]);
  }

  /** Refresh due lists, then turn up to `limit` new website sources into checked candidates. */
  static async process(actor: string, limit = 10, now = new Date()) {
    const lists = await queryAll<any>("SELECT * FROM backlink_discovery_sources WHERE kind = 'list' AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at,id LIMIT 5",
      [sqlTime(new Date(now.getTime() - LIST_REFRESH_MS))]);
    for (const list of lists) {
      let result: string, status = "checked";
      try {
        const res = await safeGet(list.url);
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const urls = urlsInList(String(res.data || ""));
        const before=await queryOne("SELECT count(*) n FROM backlink_discovery_sources");
        await atomicBatch(urls.map(url=>["INSERT OR IGNORE INTO backlink_discovery_sources (kind,url,label,region,added_by) VALUES ('site',?,?,?,?)",
          [url,"from list #"+list.id,list.region,actor]]));
        const fresh=(await queryOne("SELECT count(*) n FROM backlink_discovery_sources")).n-before.n;
        result = `${urls.length} website(s) in the list, ${fresh} new.`;
      } catch (e) {
        status = "failed"; result = e instanceof Error ? e.message.slice(0, 200) : "list could not be read";
      }
      await execute("UPDATE backlink_discovery_sources SET status = ?, result = ?, checked_at = CURRENT_TIMESTAMP WHERE id = ?", [status, result, list.id]);
    }

    const pending = await queryAll<any>("SELECT * FROM backlink_discovery_sources WHERE kind = 'site' AND status = 'new' ORDER BY (region = 'LK') DESC, id LIMIT ?", [limit]);
    const addedSites: number[] = [];
    let known = 0, excluded = 0, inactive = 0;
    for (const src of pending) {
      const domain = domainOf(src.url);
      const done = (status: string, result: string, siteId: number | null = null) =>
        execute("UPDATE backlink_discovery_sources SET status = ?, result = ?, site_id = COALESCE(?, site_id), checked_at = CURRENT_TIMESTAMP WHERE id = ?", [status, result, siteId, src.id]);
      const ex = await queryOne<{ reason: string }>("SELECT reason FROM backlink_excluded_domains WHERE domain = ?", [domain]);
      if (ex) { excluded++; await done("excluded", `Excluded earlier: ${ex.reason}`); continue; }
      const site = await queryOne<{ id: number }>("SELECT id FROM backlink_sites WHERE domain = ?", [domain]);
      if (site) { known++; await done("known", "Already in the website list; not added again.", site.id); continue; }
      const alive = await siteIsActive(src.url);
      if (!alive.active) { inactive++; await done("inactive", `Website not active (${alive.reason}). Not added.`); continue; }
      try {
        const created = await BacklinkRegistry.create({
          name: domain, url: src.url, category: src.label?.startsWith("Search:") ? src.label.slice(7) : src.region === "LK" ? "Sri Lanka ad / directory site" : "Directory / listing site", priority: "C",
          cost: "Free option (verify)", requirements: "Verify current site rules and submission form.",
          notes: `Free-site candidate from a ${src.added_by==="SEARCH_API"?"search":"staff"} source (#${src.id}${src.label ? `, ${src.label}` : ""}). Staff review required before enabling publishing.`,
          requires_approval: true,
        }, actor);
        await execute("INSERT OR IGNORE INTO backlink_discovery_candidates (site_id, evidence, stage) VALUES (?, ?, 'added')", [created.id, `${src.added_by==="SEARCH_API"?"search":"staff"} source #${src.id}`]);
        addedSites.push(created.id);
        await done("added", "Added and queued for the automatic form and terms check.", created.id);
      } catch (e) {
        await done("failed", e instanceof Error ? e.message.slice(0, 200) : "could not be added");
      }
    }
    return { lists: lists.length, checked: pending.length, added: addedSites, known, excluded, inactive };
  }
}
