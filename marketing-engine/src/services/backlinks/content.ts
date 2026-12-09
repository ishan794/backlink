import fs from "fs";
import { createHash } from "crypto";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { getAIProvider } from "../ai-service.js";
import { enforceTenderHubBranding, sanitizeMarketingText } from "../marketing-brand.js";
import { PosterGenerator } from "../poster-generator.js";
import { BacklinkRegistry } from "./registry.js";
import { saveAdPoster, AD_POSTER_FORMATS, type AdPosterFormat } from "./ad-poster.js";
import { BacklinkError, logActivity, sqlNow } from "./common.js";

export type ContentKind = "tender_promo" | "company_profile" | "tender_roundup";

export interface ContentRules {
  max_title?: number;
  max_description?: number;
  min_description?: number;
  allow_links_in_body?: boolean;
  format?: "plain" | "markdown";
  /** e.g. "listing" sites want a company profile, "article" sites a roundup. */
  preferred_kind?: ContentKind;
  /** Ad poster shape for this site: portrait (default), square or landscape. */
  poster_format?: AdPosterFormat;
}

const SITE_ROOT = "https://tenderhub.lk";
const SIMILARITY_LIMIT = 0.55;

// ---------------------------------------------------------------------------
// Ranking: which active tenders are worth promoting. Pure, unit-tested.
// ---------------------------------------------------------------------------
export interface RankableTender {
  id: number; title: string; category?: string | null; sector?: string | null; district?: string | null;
  closing_at?: string | null; estimated_value?: number | null; has_image?: number | boolean | null; buyer?: string | null;
}

export function scoreTender(t: RankableTender, now = Date.now()): number {
  const closing = t.closing_at ? Date.parse(t.closing_at.replace(" ", "T") + (t.closing_at.includes("Z") ? "" : "Z")) : NaN;
  if (!Number.isFinite(closing) || closing <= now) return -1; // never promote expired or undated tenders
  const days = (closing - now) / 86_400_000;
  let score = 0;
  // Enough time for a reader to act, but still current.
  score += days < 3 ? 5 : days <= 21 ? 30 : days <= 45 ? 20 : 8;
  if (t.estimated_value && t.estimated_value > 0) score += Math.min(25, Math.log10(t.estimated_value) * 3);
  if (t.has_image) score += 10;
  if (t.buyer) score += 5;
  if (t.category && /construct|civil|it|computer|medical|electrical|vehicle|supply/i.test(t.category)) score += 10;
  if (t.title && t.title.length >= 20 && t.title.length <= 160) score += 5;
  return Math.round(score * 10) / 10;
}

export function rankTenders<T extends RankableTender>(tenders: T[], limit: number, now = Date.now()): Array<T & { score: number }> {
  return tenders
    .map((t) => ({ ...t, score: scoreTender(t, now) }))
    .filter((t) => t.score >= 0)
    .sort((a, b) => b.score - a.score || a.id - b.id)
    .slice(0, Math.max(1, Math.min(limit, 50)));
}

// ---------------------------------------------------------------------------
// Similarity: word 4-gram Jaccard. Keeps text across sites genuinely different.
// ---------------------------------------------------------------------------
function shingles(text: string): Set<string> {
  const words = text.toLowerCase().replace(/https?:\/\/\S+/g, " ").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + 4 <= words.length; i++) out.add(words.slice(i, i + 4).join(" "));
  if (!out.size && words.length) out.add(words.join(" "));
  return out;
}

export function similarity(a: string, b: string): number {
  const A = shingles(a), B = shingles(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const s of A) if (B.has(s)) inter++;
  return inter / (A.size + B.size - inter);
}

export const contentHash = (text: string) => createHash("sha256").update(text.replace(/\s+/g, " ").trim().toLowerCase()).digest("hex");

function trackedUrl(base: string, domain: string) {
  const url = new URL(base || SITE_ROOT);
  url.searchParams.set("utm_source", domain);
  url.searchParams.set("utm_medium", "referral");
  url.searchParams.set("utm_campaign", "backlinks");
  return url.toString();
}

function clip(text: string, max?: number) {
  if (!max || text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), max * 0.7)).trim() + "…";
}

function formatDate(value?: string | null) {
  if (!value) return "see the tender notice";
  const d = new Date(value.replace(" ", "T") + (value.includes("Z") ? "" : "Z"));
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Colombo" }) : "see the tender notice";
}

const ANCHORS = ["TenderHub.lk", "TenderHub", "Sri Lanka tenders on TenderHub", "TenderHub tender alerts", "tenderhub.lk"];

/** Facts only from the database; nothing invented. */
async function liveFacts() {
  const now = sqlNow();
  const active = (await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM tenders WHERE closing_at > ?", [now]))?.n || 0;
  const categories = await queryAll<{ category: string; n: number }>(
    "SELECT category, COUNT(*) AS n FROM tenders WHERE closing_at > ? AND category IS NOT NULL AND category != '' GROUP BY category ORDER BY n DESC LIMIT 4", [now]);
  return { active, categories: categories.map((c) => c.category) };
}

function companyProfileVariants(facts: { active: number; categories: string[] }) {
  const cats = facts.categories.length ? facts.categories.join(", ") : "construction, IT, medical supplies and services";
  const count = facts.active > 0 ? `${facts.active.toLocaleString("en-US")} open tenders` : "open tenders";
  // Every sentence states a feature visible on tenderhub.lk or a figure read
  // from the database. Combinations give each site its own wording; the
  // similarity check still rejects anything too close to another site's text.
  const openers = [
    "TenderHub.lk brings public and private tender notices from across Sri Lanka into one searchable place.",
    "Looking for procurement opportunities in Sri Lanka? TenderHub collects government and private sector tenders in a single catalogue.",
    "TenderHub is a Sri Lankan tender platform built for suppliers, contractors and consultants who bid for public and private work.",
    "Sri Lankan businesses use TenderHub.lk to discover tenders published by ministries, local authorities, state enterprises and private buyers.",
    "TenderHub.lk is an online procurement portal that tracks tender notices from all nine provinces of Sri Lanka.",
    "Finding the right tender in Sri Lanka no longer means reading every newspaper: TenderHub gathers the notices in one place.",
  ];
  const features = [
    "Notices can be searched by keyword and filtered by category, province, value band and closing date.",
    "Registered users receive tender alerts in their inbox when new notices match their interests.",
    "Procuring organisations can publish their tenders on TenderHub free of charge and reach verified suppliers and CIDA contractors.",
    "The site is available in English, Sinhala and Tamil.",
    "Each listing shows the procuring entity, location and submission deadline, so bidders can plan ahead.",
    "Supplier registration notices from the official gazette are listed alongside regular tenders.",
  ];
  const facts2 = [
    `The catalogue currently lists ${count}, with strong coverage of ${cats}.`,
    `Right now there are ${count} on the platform, including ${cats}.`,
    `Sectors with the most activity at the moment include ${cats}.`,
    `${count[0].toUpperCase() + count.slice(1)} are available today across ${cats} and other sectors.`,
  ];
  const closers = [
    "New businesses can sign up and get 60 days free.",
    "Signing up takes a few minutes and starts with a 60-day free period.",
    "Suppliers can create an account and start receiving alerts the same day.",
    "Create a free account to follow deadlines and never miss a relevant notice.",
    "It is a practical starting point for any company that wants to grow through public and private procurement.",
  ];
  const titles = [
    "TenderHub.lk – Sri Lanka Government & Private Tender Alerts",
    "TenderHub – Find and Track Tenders in Sri Lanka",
    "TenderHub.lk – Tender Search and Procurement Alerts for Sri Lankan Businesses",
    "TenderHub: Sri Lanka's Tender Search Platform",
    "Sri Lanka Tenders and Procurement Notices – TenderHub.lk",
    "TenderHub.lk – Government Tenders, Private RFPs and Supplier Registrations",
  ];
  const out: Array<{ title: string; description: string }> = [];
  let i = 0;
  for (const o of openers) for (let a = 0; a < features.length; a++) for (const f of facts2) for (const c of closers) {
    const b = (a + 1 + (i % (features.length - 1))) % features.length; // a second, different feature
    out.push({ title: titles[i % titles.length], description: [o, features[a], b !== a ? features[b] : "", f, c].filter(Boolean).join(" ") });
    i++;
  }
  return out;
}

function tenderPromoVariants(t: any, summary: string) {
  const where = [t.district, t.province].filter(Boolean).join(", ") || "Sri Lanka";
  const buyer = t.buyer || "a Sri Lankan procuring entity";
  const closes = formatDate(t.closing_at);
  const cat = t.category || "general procurement";
  return [
    { title: `Tender: ${t.title}`, description: `${buyer} has invited bids for "${t.title}" (${cat}, ${where}). Bids close on ${closes}. ${summary} Full notice details and bidding documents are available on TenderHub.lk.` },
    { title: `${cat} tender in ${where} – closes ${closes}`, description: `New procurement opportunity in ${where}: ${t.title}. Issued by ${buyer}; closing date ${closes}. Suppliers in ${cat.toLowerCase()} can review eligibility, document fees and submission rules on TenderHub.lk and set up alerts for similar tenders.` },
    { title: `Bid opportunity: ${t.title}`, description: `Closing ${closes} — ${buyer} is procuring ${cat.toLowerCase()} for ${where}. Reference ${t.reference || "see notice"}. TenderHub.lk lists the complete notice and helps businesses track deadlines for Sri Lankan tenders like this one.` },
  ];
}

function roundupVariants(tenders: any[]) {
  const lines = tenders.map((t) => `- ${t.title} — ${t.buyer || "procuring entity"} (${[t.district, t.province].filter(Boolean).join(", ") || "Sri Lanka"}), closes ${formatDate(t.closing_at)}`).join("\n");
  const week = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Colombo" });
  return [
    { title: `Sri Lanka tender opportunities this week (${week})`, description: `A short list of open public and private tenders in Sri Lanka worth a look this week:\n\n${lines}\n\nEach notice, with documents and closing details, is on TenderHub.lk, where you can also set up free tender alerts.` },
    { title: `Open tenders in Sri Lanka: ${tenders.length} picks closing soon`, description: `Suppliers and contractors in Sri Lanka: these tenders are open now.\n\n${lines}\n\nTenderHub.lk tracks new notices daily and sends alerts by category and province.` },
  ];
}

export class BacklinkContent {
  static async rankedTenders(limit = 10) {
    const rows = await queryAll<any>("SELECT id, source_id, reference, slug, title, buyer, category, sector, district, province, closing_at, estimated_value, has_image, tender_url FROM tenders WHERE closing_at > ?", [sqlNow()]);
    return rankTenders(rows, limit);
  }

  /**
   * Generate site-specific content. Text comes from the existing AI provider
   * and branding rules; the poster from the existing generator (official
   * template + logo). Near-duplicates of content already prepared for any
   * other site are rejected.
   */
  static async generate(siteId: number, opts: { kind?: ContentKind; tenderId?: number; withPoster?: boolean; posterPath?: string }, actor: string) {
    const site = await BacklinkRegistry.get(siteId);
    if (!site.enabled) throw new BacklinkError("This site is disabled.");
    if (site.backlink_availability === "no" && opts.kind !== "company_profile") {
      throw new BacklinkError("This site does not allow a backlink; only a company profile can be prepared.");
    }
    const rules: ContentRules = site.content_rules_json ? JSON.parse(site.content_rules_json) : {};
    const kind: ContentKind = opts.kind || rules.preferred_kind || "company_profile";

    let candidates: Array<{ title: string; description: string }>;
    let tender: any = null;
    let target = SITE_ROOT;
    let keywords: string[] = ["Sri Lanka tenders", "government tenders", "procurement", "tender alerts"];

    if (kind === "tender_promo") {
      tender = opts.tenderId
        ? await queryOne<any>("SELECT * FROM tenders WHERE id = ?", [opts.tenderId])
        : (await this.rankedTenders(1))[0];
      if (!tender) throw new BacklinkError("No active tender is available to promote.");
      if (scoreTender(tender) < 0) throw new BacklinkError(`Tender #${tender.id} is expired or has no confirmed deadline.`);
      const ai = enforceTenderHubBranding(await getAIProvider().generateMarketingPost(tender), tender.tender_url);
      const summary = sanitizeMarketingText(ai.summary || "", tender.tender_url).replace(/https?:\/\/\S+/g, "").trim();
      candidates = tenderPromoVariants(tender, summary);
      target = tender.tender_url || SITE_ROOT;
      keywords = [tender.category, tender.district, tender.province, tender.sector && `${tender.sector} tenders`, ...keywords].filter(Boolean) as string[];
    } else if (kind === "tender_roundup") {
      const top = await this.rankedTenders(5);
      if (top.length < 2) throw new BacklinkError("Not enough active tenders for a roundup.");
      candidates = roundupVariants(top);
      keywords = [...new Set([...top.map((t) => t.category).filter(Boolean) as string[], ...keywords])];
    } else {
      candidates = companyProfileVariants(await liveFacts());
      keywords = [...keywords, "tender search", "e-procurement Sri Lanka", "bidding opportunities"];
    }

    // Rotate the starting variant per site, then take the first one that is
    // not a near-duplicate of anything already prepared for another site.
    const existing = await queryAll<{ site_id: number; description: string }>("SELECT site_id, description FROM backlink_content WHERE site_id != ?", [siteId]);
    const own = (await queryAll<{ description: string }>("SELECT description FROM backlink_content WHERE site_id = ? AND status != 'REJECTED'", [siteId])).map((r) => r.description);
    // Spread sites across the variant space so neighbours start far apart.
    const start = (siteId * 137) % candidates.length;
    let chosen: { title: string; description: string } | null = null;
    let best = 1;
    let compared = false;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[(start + i) % candidates.length];
      const text = sanitizeMarketingText(c.description, target);
      // Compare what would really be saved: a short site limit clips different variants to the same words.
      const saved = clip(text, rules.max_description);
      if (own.some((d) => similarity(d, text) >= SIMILARITY_LIMIT || similarity(d, saved) >= SIMILARITY_LIMIT)) continue; // this site already has (nearly) this text
      compared = true;
      const maxSim = existing.reduce((m, e) => Math.max(m, similarity(text, e.description)), 0);
      if (maxSim < SIMILARITY_LIMIT) { chosen = c; break; }
      best = Math.min(best, maxSim);
    }
    if (!chosen && !compared) throw new BacklinkError("Every available variant of this content type has already been prepared for this site.", 409);
    if (!chosen) throw new BacklinkError(`Every variant is too similar to content already prepared for other sites (best ${(best * 100).toFixed(0)}% overlap). Edit an existing item or choose another content type.`, 409);

    const title = clip(sanitizeMarketingText(chosen.title, target), rules.max_title || 120);
    let description = sanitizeMarketingText(chosen.description, target);
    if (rules.min_description && description.length < rules.min_description) {
      throw new BacklinkError(`Generated description is shorter than this site's minimum (${rules.min_description} characters).`);
    }
    description = clip(description, rules.max_description);
    const anchor = ANCHORS[siteId % ANCHORS.length];
    const url = trackedUrl(target, site.domain);
    const hash = contentHash(`${site.id}|${title}|${description}`);
    if (await queryOne("SELECT id FROM backlink_content WHERE site_id = ? AND content_hash = ?", [siteId, hash])) {
      throw new BacklinkError("Identical content already exists for this site.", 409);
    }

    let poster: { posterId: number | null; filePath: string } | null = null;
    if (opts.withPoster !== false && tender) {
      poster = await PosterGenerator.generatePoster({ tenderId: tender.id });
    } else if (opts.withPoster !== false && opts.posterPath && fs.existsSync(opts.posterPath)) {
      // A poster already made for this site by the daily batch.
      poster = { posterId: null, filePath: opts.posterPath };
    } else if (opts.withPoster !== false) {
      // Company profile / roundup: the tenderhub.lk-style ad poster. The variant
      // follows the site, so neighbouring sites get different posters.
      const format = rules.poster_format && rules.poster_format in AD_POSTER_FORMATS ? rules.poster_format : "portrait";
      poster = { posterId: null, filePath: await saveAdPoster(siteId, { variant: siteId, format, activeTenders: (await liveFacts()).active }) };
    }

    const status = site.requires_approval ? "PENDING_APPROVAL" : "APPROVED";
    const res = await execute(
      `INSERT INTO backlink_content (site_id, tender_id, kind, title, description, keywords, tags, anchor_text, target_url, poster_id, poster_path, content_hash, status, approved_by, approved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [siteId, tender?.id || null, kind, title, description, [...new Set(keywords)].slice(0, 10).join(", "),
        [...new Set(keywords.map((k) => k.toLowerCase().replace(/[^a-z0-9]+/g, "")))].slice(0, 4).join(","),
        anchor, url, poster?.posterId || null, poster?.filePath || null, hash, status,
        status === "APPROVED" ? "auto:no-approval-required" : null, status === "APPROVED" ? sqlNow() : null]);
    await logActivity("backlink_content", res.lastInsertRowid, "CONTENT_GENERATED", actor, { siteId, kind, tenderId: tender?.id || null, status });
    return this.get(res.lastInsertRowid);
  }

  static async get(id: number) {
    const row = await queryOne<any>("SELECT * FROM backlink_content WHERE id = ?", [id]);
    if (!row) throw new BacklinkError(`Content #${id} not found.`, 404);
    return row;
  }

  static async list(filter: { siteId?: number; status?: string } = {}) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.siteId) { where.push("c.site_id = ?"); params.push(filter.siteId); }
    if (filter.status) { where.push("c.status = ?"); params.push(filter.status); }
    return queryAll(`SELECT c.*, s.name AS site_name, s.domain FROM backlink_content c JOIN backlink_sites s ON s.id = c.site_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY c.id DESC LIMIT 500`, params);
  }

  static async edit(id: number, input: { title?: string; description?: string; anchor_text?: string; keywords?: string }, actor: string) {
    const item = await this.get(id);
    if (!["PENDING_APPROVAL", "APPROVED", "REJECTED"].includes(item.status)) throw new BacklinkError(`Content in status ${item.status} cannot be edited.`, 409);
    const title = sanitizeMarketingText(input.title ?? item.title, item.target_url).slice(0, 255);
    const description = sanitizeMarketingText(input.description ?? item.description, item.target_url);
    if (!title || !description) throw new BacklinkError("Title and description are required.");
    const others = await queryAll<{ description: string }>("SELECT description FROM backlink_content WHERE site_id != ?", [item.site_id]);
    const overlap = others.reduce((m, o) => Math.max(m, similarity(description, o.description)), 0);
    if (overlap >= SIMILARITY_LIMIT) throw new BacklinkError(`Edited text overlaps ${(overlap * 100).toFixed(0)}% with content for another site. Rephrase it.`, 409);
    await execute(
      "UPDATE backlink_content SET title = ?, description = ?, anchor_text = ?, keywords = ?, content_hash = ?, status = 'PENDING_APPROVAL', approved_by = NULL, approved_at = NULL WHERE id = ?",
      [title, description, (input.anchor_text ?? item.anchor_text).slice(0, 160), input.keywords ?? item.keywords, contentHash(`${item.site_id}|${title}|${description}`), id]);
    await logActivity("backlink_content", id, "CONTENT_EDITED", actor);
    return this.get(id);
  }

  static async approve(id: number, actor: string) {
    const item = await this.get(id);
    if (item.status !== "PENDING_APPROVAL") throw new BacklinkError(`Only pending content can be approved (current: ${item.status}).`, 409);
    await execute("UPDATE backlink_content SET status = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?", [actor, sqlNow(), id]);
    await logActivity("backlink_content", id, "CONTENT_APPROVED", actor);
    return this.get(id);
  }

  static async reject(id: number, actor: string) {
    await this.get(id);
    await execute("UPDATE backlink_content SET status = 'REJECTED' WHERE id = ?", [id]);
    await logActivity("backlink_content", id, "CONTENT_REJECTED", actor);
    return this.get(id);
  }
}
