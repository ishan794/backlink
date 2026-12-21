import { execute, queryAll, queryOne } from "../../db/database.js";
import { assertPublicSiteUrl, BacklinkError, logActivity } from "./common.js";
import { Brand, BRANDS, isBuiltInBrand, mentionFor, registerBrand, unregisterBrand } from "./brands.js";

/**
 * Websites the owner adds in the admin (2.3.0): give a web address, the engine
 * reads that website's own public pages (name, description, contact details)
 * and keeps it as a draft. Nothing is published for it until the owner has
 * looked at what was read, corrected it where needed and confirmed it. Its ads
 * are then written only from those confirmed sentences.
 */
export interface SiteReading {
  name: string; tagline: string; sentences: string[]; keywords: string[];
  profile: Record<string, string>; pages: string[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", copy: "©" };
const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : " "; }
  return ENTITIES[e.toLowerCase()] ?? m;
});
const text = (html: string) => decode(html.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const meta = (html: string, key: string) => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    if (!new RegExp(`(?:name|property)\\s*=\\s*["']${key}["']`, "i").test(tag)) continue;
    const m = tag.match(/content\s*=\s*"([^"]*)"/i) || tag.match(/content\s*=\s*'([^']*)'/i);
    if (m && m[1].trim()) return decode(m[1]).replace(/\s+/g, " ").trim();
  }
  return "";
};

/** Sentences a business would put in an ad: whole, of ordinary length, no prices, dates, cookie or sign-in text. */
const UNUSABLE = /[·|•→›»]|\b(?:microsoft|google|odoo|zoho|salesforce|oracle|facebook|shopify|quickbooks|xero|hubspot)\b|cookie|privacy|terms of|all rights reserved|©|sign in|log ?in|subscribe|newsletter|javascript|browser|click here|read more|learn more|\b(?:19|20)\d\d\b|(?:rs\.?|lkr|usd|eur|gbp|aed|[$€£₹])\s?\d|\d\s?(?:lkr|usd|%)|https?:\/\/|@/i;
/** A plain statement has a verb; a card label or a heading run together from several page elements usually has none. */
const VERB = /\b(?:is|are|was|were|has|have|can|will|does|do|make|makes|made|offer|offers|provide|provides|help|helps|run|runs|work|works|come|comes|give|gives|let|lets|bring|brings|build|builds|built|deliver|delivers|connect|connects|include|includes|support|supports|serve|serves|sell|sells|create|creates|keep|keeps|use|uses|need|needs|get|gets|find|finds|store|stores|stored|decide|decides|reserve|reserves|manage|manages|cover|covers|list|lists|track|tracks|send|sends|show|shows|share|shares|handle|handles|design|designs|designed|install|installs|repair|repairs|woven|ship|ships)\b/i;
export function usableSentences(source: string): string[] {
  const out: string[] = [];
  // An abbreviation's full stop (Rs. 4,500, Pvt. Ltd.) does not end a sentence.
  const kept = source.replace(/\b(Rs|No|Mr|Mrs|Ms|Dr|Pvt|Ltd|Co|Inc|St|vs|etc|approx)\.(?=\s)/gi, "$1\u0001");
  for (const raw of kept.split(/(?<=[.!?])\s+(?=[A-Z0-9“"'])/)) {
    const s = raw.replace(/\u0001/g, ".").replace(/\s+/g, " ").trim();
    if (s.length < 40 || s.length > 240 || s.split(" ").length < 6) continue;
    if (!/[.!]$/.test(s) || !/^[A-Z0-9“"']/.test(s) || UNUSABLE.test(s) || !VERB.test(s)) continue;
    out.push(s.replace(/!$/, "."));
  }
  return out;
}

function jsonLd(html: string): any[] {
  const out: any[] = [];
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (v: any) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { out.push(v); if (v["@graph"]) walk(v["@graph"]); } };
      walk(JSON.parse(m[1]));
    } catch { /* not valid JSON: ignored */ }
  }
  return out;
}
const str = (v: unknown, max = 200) => (typeof v === "string" ? decode(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
const hostOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^www\./, "");

/** Read one page of a website. Pure: no network. */
export function parseBrandPage(html: string, pageUrl: string): SiteReading {
  const host = hostOf(pageUrl);
  const ld = jsonLd(html);
  const types = (o: any) => ([] as string[]).concat(o?.["@type"] || []).join(" ");
  const org = ld.find((o) => /Organization|LocalBusiness|Corporation|Store/i.test(types(o)));
  const site = ld.find((o) => /WebSite/i.test(types(o)));
  const product = ld.find((o) => /SoftwareApplication|Product|Service/i.test(types(o)));
  const title = text((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  const parts = title.split(/\s+[|–—\-:·•]\s+/).map((p) => p.trim()).filter(Boolean);
  const label = host.split(".")[0];
  const looksLikeName = (p: string) => p.length <= 40 && p.toLowerCase().replace(/[^a-z0-9]/g, "").includes(label.replace(/[^a-z0-9]/g, "").slice(0, 5));
  const name = str(meta(html, "og:site_name"), 60) || str(site?.name, 60) || str(product?.name, 60) || parts.find(looksLikeName) || str(org?.name, 60)
    || label.charAt(0).toUpperCase() + label.slice(1);
  const withoutName = (t: string) => t.split(/\s+[|–—\-:·•]\s+/).map((p) => p.trim()).filter((p) => p && p.toLowerCase() !== name.toLowerCase()).sort((a, b) => b.length - a.length)[0] || "";
  const tagline = (withoutName(meta(html, "og:title")) || withoutName(title) || text((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || "")).replace(/[.\s]+$/, "").slice(0, 100);

  const body = html.replace(/<(header|nav|footer|form|aside)\b[\s\S]*?<\/\1>/gi, " ");
  const blocks = [meta(html, "description"), meta(html, "og:description"), str(org?.description, 600), str(product?.description, 600), str(site?.description, 600),
    // Paragraphs only, and only those that are plain running text (no cards or lists nested inside).
    ...[...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].slice(0, 400).filter((m) => !/<(?:div|ul|ol|li|table|h[1-6]|section|article|br)\b/i.test(m[1])).map((m) => text(m[1]))];
  const seen = new Set<string>();
  const sentences: string[] = [];
  collect: for (const block of blocks) for (const s of usableSentences(block.endsWith(".") || block.length < 40 ? block : block + ".")) {
    const k = s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(k) || [...seen].some((o) => o.startsWith(k.slice(0, 50)))) continue;
    seen.add(k); sentences.push(s);
    if (sentences.length >= 10) break collect;
  }

  const mails = [...new Set([str(org?.email, 120).replace(/^mailto:/i, ""), ...[...html.matchAll(/href\s*=\s*["']mailto:([^"'?]+)/gi)].map((m) => decode(m[1]).trim())].filter((m) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(m)))];
  const phones = [...new Set([str(org?.telephone, 40), ...[...html.matchAll(/href\s*=\s*["']tel:([^"']+)/gi)].map((m) => decode(m[1]).trim())].map((p) => p.replace(/[^\d+]/g, "")).filter((p) => /^\+?\d{7,15}$/.test(p)))];
  const adr = org?.address && typeof org.address === "object" ? (Array.isArray(org.address) ? org.address[0] : org.address) : null;
  const profile: Record<string, string> = {};
  const put = (k: string, v: string) => { if (v) profile[k] = v; };
  put("email", mails.find((m) => m.toLowerCase().endsWith("@" + host)) || mails[0] || "");
  put("phone", phones[0] || "");
  put("legal_name", str(org?.legalName, 120) || (str(org?.name, 120) !== name ? str(org?.name, 120) : ""));
  if (adr) {
    put("address", [str(adr.streetAddress), str(adr.addressLocality), str(adr.postalCode)].filter(Boolean).join(", "));
    put("city", str(adr.addressLocality, 80)); put("postal_code", str(adr.postalCode, 20));
    put("country", typeof adr.addressCountry === "string" ? str(adr.addressCountry, 60) : str(adr.addressCountry?.name, 60));
  }
  const keywords = meta(html, "keywords").split(",").map((k) => k.trim()).filter((k) => k.length > 2 && k.length < 40).slice(0, 8);
  return { name, tagline, sentences, keywords, profile, pages: [pageUrl] };
}

/** Read a website's home page, and its contact page for the contact details, through the engine's public-page reader (robots rules respected). */
export async function readBrandSite(home: string): Promise<SiteReading> {
  const { listingPage } = await import("./public-web.js");
  const get = async (url: string) => {
    const page = await listingPage(url);
    const html = typeof page.res.data === "string" ? page.res.data : String(page.res.data || "");
    if (page.res.status !== 200 || !/<html|<head|<body/i.test(html)) throw new Error(`the page answered ${page.res.status}`);
    return { html, url: page.url };
  };
  let first;
  try { first = await get(home); }
  catch (e) { throw new BacklinkError(`The website could not be read (${(e as Error).message}). Nothing was added.`, 422); }
  const reading = parseBrandPage(first.html, first.url);
  const host = hostOf(first.url);
  const link = [...first.html.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)].map((m) => { try { return new URL(decode(m[1]), first.url); } catch { return null; } })
    .find((u) => u && hostOf(u.href) === host && /\/contact/i.test(u.pathname));
  if (link) {
    try {
      const more = parseBrandPage((await get(link.href)).html, link.href);
      for (const [k, v] of Object.entries(more.profile)) if (!reading.profile[k]) reading.profile[k] = v;
      reading.pages.push(link.href);
    } catch { /* the contact page is optional */ }
  }
  return reading;
}

const PROFILE_KEYS = ["email", "phone", "mobile", "address", "city", "district", "province", "postal_code", "country", "legal_name"];
const slug = (host: string) => host.replace(/\.(?:com|net|org|co)?\.?[a-z]{2,}$/i, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 20) || "site";

function toBrand(row: any): Brand {
  const profile = JSON.parse(row.profile_json || "{}");
  const facts = JSON.parse(row.facts_json || "{}");
  const keywords: string[] = JSON.parse(row.keywords_json || "[]");
  return {
    key: row.brand, name: row.name, home: row.home, hosts: [row.host], mention: mentionFor(row.name),
    anchors: [...new Set([row.name, row.host, `${row.name} website`, `${row.name} – ${row.host}`])],
    keywords: keywords.length ? keywords : [row.name],
    profile: { company: row.name, website: row.home, ...profile },
    custom: true, status: row.status, facts: { tagline: facts.tagline || "", sentences: Array.isArray(facts.sentences) ? facts.sentences : [] },
  };
}

let loadedAt = 0;
/** Keep the engine's list of brands in step with the saved websites. Cheap; safe to call often. */
export async function ensureBrands(force = false) {
  if (!force && Date.now() - loadedAt < 30_000) return;
  const rows = await queryAll<any>("SELECT * FROM backlink_brands");
  const keep = new Set<string>();
  // Websites no longer in use stay known, so their old listings keep being checked against the right website.
  for (const row of rows) { if (isBuiltInBrand(row.brand)) continue; registerBrand(toBrand(row)); keep.add(row.brand); }
  for (const b of Object.values(BRANDS)) if (b.custom && !keep.has(b.key)) unregisterBrand(b.key);
  loadedAt = Date.now();
}

export class BrandStore {
  /** Add a website by its address: read it and keep it as a draft for the owner to confirm. */
  static async add(input: unknown, actor: string, read: (home: string) => Promise<SiteReading> = readBrandSite) {
    let url: URL;
    try { url = new URL(/^https?:\/\//i.test(String(input || "").trim()) ? String(input).trim() : `https://${String(input || "").trim()}`); }
    catch { throw new BacklinkError("Enter the website address, for example https://example.lk."); }
    if (url.protocol !== "https:" || url.username || url.password || url.port) throw new BacklinkError("The address must be a plain https website address.");
    const home = `https://${url.hostname.toLowerCase()}`;
    assertPublicSiteUrl(home);
    const host = hostOf(home);
    await ensureBrands(true);
    if (Object.values(BRANDS).some((b) => b.status !== "archived" && b.hosts.some((h) => h === host || host.endsWith(`.${h}`) || h.endsWith(`.${host}`)))) throw new BacklinkError(`${host} is already one of the engine's brands.`, 409);
    const reading = await read(home);
    const old = await queryOne<any>("SELECT brand FROM backlink_brands WHERE host = ?", [host]);
    let key = old?.brand || slug(host);
    if (!old) for (let n = 2; isBuiltInBrand(key) || await queryOne("SELECT 1 FROM backlink_brands WHERE brand = ?", [key]); n++) key = `${slug(host).slice(0, 20)}-${n}`;
    const args = [reading.name, home, host, JSON.stringify(reading.profile), JSON.stringify({ tagline: reading.tagline, sentences: reading.sentences }), JSON.stringify(reading.keywords), JSON.stringify({ pages: reading.pages, read_at: new Date().toISOString() }), actor];
    if (old) await execute("UPDATE backlink_brands SET name = ?, home = ?, host = ?, profile_json = ?, facts_json = ?, keywords_json = ?, source_json = ?, status = 'draft', updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE brand = ?", [...args, key]);
    else await execute("INSERT INTO backlink_brands (name, home, host, profile_json, facts_json, keywords_json, source_json, updated_by, brand, status, created_by) VALUES (?,?,?,?,?,?,?,?,?,'draft',?)", [...args, key, actor]);
    await logActivity("backlink_brand", key, "BRAND_WEBSITE_READ", actor, { host, pages: reading.pages.length, sentences: reading.sentences.length });
    await ensureBrands(true);
    return this.view(key);
  }

  /** The owner corrects what was read and, with confirm, switches the website's ads on for preparation. */
  static async update(key: unknown, input: any, actor: string) {
    const row = await this.row(key);
    const profile = JSON.parse(row.profile_json || "{}");
    const facts = JSON.parse(row.facts_json || "{}");
    let name = row.name;
    if (input?.name !== undefined) { name = String(input.name || "").replace(/\s+/g, " ").trim(); if (name.length < 2 || name.length > 60) throw new BacklinkError("The name must be 2 to 60 characters."); }
    if (input?.tagline !== undefined) facts.tagline = String(input.tagline || "").replace(/\s+/g, " ").trim().slice(0, 100);
    if (input?.sentences !== undefined) {
      const list = (Array.isArray(input.sentences) ? input.sentences : String(input.sentences || "").split(/\n+/)).map((s: unknown) => String(s || "").replace(/\s+/g, " ").trim()).filter(Boolean);
      if (list.length > 12) throw new BacklinkError("At most 12 sentences.");
      for (const s of list) {
        if (s.length < 30 || s.length > 260 || !/[.!?]$/.test(s)) throw new BacklinkError(`Each line must be one whole sentence of 30 to 260 characters ending with a full stop: “${s.slice(0, 50)}”.`);
        if (/https?:\/\//i.test(s)) throw new BacklinkError("Sentences must not contain web addresses; the link is added by the engine.");
        if (Object.values(BRANDS).some((b) => b.key !== row.brand && b.mention.test(s))) throw new BacklinkError(`A sentence names another brand: “${s.slice(0, 50)}”.`);
      }
      facts.sentences = [...new Set(list)];
    }
    if (input?.profile && typeof input.profile === "object") for (const k of PROFILE_KEYS) {
      if (input.profile[k] === undefined) continue;
      const v = String(input.profile[k] || "").replace(/\s+/g, " ").trim().slice(0, 200);
      if (k === "email" && v && !/^[^@\s]{1,64}@[^@\s]{1,180}\.[a-z]{2,}$/i.test(v)) throw new BacklinkError("The email is not a valid address.");
      if (v) profile[k] = v; else delete profile[k];
    }
    // Two brands must not share a name: a page naming one would count for the other.
    const clash = Object.values(BRANDS).find((b) => b.key !== row.brand && b.status !== "archived" && (b.mention.test(name) || mentionFor(name).test(b.name)));
    if (clash && (input?.name !== undefined || input?.confirm === true)) throw new BacklinkError(`The name “${name}” is the same as another brand of this engine (${clash.name}, ${clash.hosts[0]}). Give this website a different name.`, 409);
    let status = row.status;
    if (input?.confirm === true) {
      if ((facts.sentences || []).length < 3) throw new BacklinkError("At least 3 sentences about the business are needed before its ads can be written.");
      status = "active";
    }
    await execute("UPDATE backlink_brands SET name = ?, profile_json = ?, facts_json = ?, status = ?, confirmed_by = CASE WHEN ? = 'active' AND status != 'active' THEN ? ELSE confirmed_by END, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE brand = ?",
      [name, JSON.stringify(profile), JSON.stringify(facts), status, status, actor, actor, row.brand]);
    await logActivity("backlink_brand", row.brand, input?.confirm === true ? "BRAND_DETAILS_CONFIRMED" : "BRAND_DETAILS_UPDATED", actor, { sentences: (facts.sentences || []).length });
    await ensureBrands(true);
    return this.view(row.brand);
  }

  /** Stop using a website. Its posts, listings and history stay; nothing is deleted. */
  static async archive(key: unknown, actor: string) {
    const row = await this.row(key);
    await execute("UPDATE backlink_brands SET status = 'archived', updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE brand = ?", [actor, row.brand]);
    await execute("UPDATE backlink_brand_settings SET enabled = 0, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE brand = ?", [actor, row.brand]);
    await logActivity("backlink_brand", row.brand, "BRAND_ARCHIVED", actor, {});
    await ensureBrands(true);
    return { brand: row.brand, status: "archived" };
  }

  static async view(key: string) {
    const row = await queryOne<any>("SELECT * FROM backlink_brands WHERE brand = ?", [key]);
    if (!row) return null;
    const facts = JSON.parse(row.facts_json || "{}");
    return { key: row.brand, name: row.name, home: row.home, host: row.host, status: row.status, tagline: facts.tagline || "", sentences: facts.sentences || [],
      profile: JSON.parse(row.profile_json || "{}"), source: JSON.parse(row.source_json || "{}"), confirmed_by: row.confirmed_by || null, updated_at: row.updated_at };
  }

  private static async row(key: unknown) {
    const row = typeof key === "string" ? await queryOne<any>("SELECT * FROM backlink_brands WHERE brand = ? AND status != 'archived'", [key]) : null;
    if (!row) throw new BacklinkError("Unknown website. Built-in brands are not edited here.", 404);
    return row;
  }
}
