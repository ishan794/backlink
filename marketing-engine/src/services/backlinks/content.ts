import fs from "fs";
import { createHash } from "crypto";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { getAIProvider } from "../ai-service.js";
import { enforceTenderHubBranding, sanitizeMarketingText } from "../marketing-brand.js";
import { PosterGenerator } from "../poster-generator.js";
import { BacklinkRegistry } from "./registry.js";
import { saveAdPoster, AD_POSTER_FORMATS, type AdPosterFormat } from "./ad-poster.js";
import { BacklinkError, logActivity, sqlNow, sqlTime } from "./common.js";
import { brandFor, brandVariants, DEFAULT_BRAND, isBrandKey, namesAnyBrand } from "./brands.js";
import { ensureBrands } from "./brand-store.js";
import { saveBrandPoster } from "./brand-poster.js";
import { saveWorksuitePoster } from "./worksuite-poster.js";

export type ContentKind = "tender_promo" | "company_profile" | "tender_roundup";
const CONTENT_KINDS: ContentKind[] = ["tender_promo", "company_profile", "tender_roundup"];

export interface ContentRules {
  max_title?: number;
  max_description?: number;
  min_description?: number;
  allow_links_in_body?: boolean;
  format?: "plain" | "markdown";
  /** e.g. "listing" sites want a company profile, "article" sites a roundup. */
  preferred_kind?: ContentKind;
  /** Question-and-answer lines after the text. Default: added when the site has room (no limit, or 700+ characters). */
  qa_block?: boolean;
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
  const week = sqlTime(new Date(Date.now() + 7 * 86_400_000));
  const n = async (sql: string, params: unknown[]) => Number((await queryOne<{ n: number }>(sql, params as any[]))?.n || 0);
  const active = await n("SELECT COUNT(*) AS n FROM tenders WHERE closing_at > ?", [now]);
  const categories = await queryAll<{ category: string; n: number }>(
    "SELECT category, COUNT(*) AS n FROM tenders WHERE closing_at > ? AND category IS NOT NULL AND category != '' GROUP BY category ORDER BY n DESC LIMIT 4", [now]);
  return {
    active, categories: categories.map((c) => c.category),
    buyers: await n("SELECT COUNT(DISTINCT buyer) AS n FROM tenders WHERE closing_at > ? AND buyer IS NOT NULL AND buyer != ''", [now]),
    closingWeek: await n("SELECT COUNT(*) AS n FROM tenders WHERE closing_at > ? AND closing_at <= ?", [now, week]),
    asOf: today(),
  };
}
type Facts = { active: number; categories: string[]; buyers?: number; closingWeek?: number; asOf?: string };

const today = () => new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Colombo" });

/**
 * Answer-ready text (2.2.0): the first sentence says what TenderHub is, for
 * whom and where; a figure read from the database and the date follow; a
 * short question-and-answer block is added where the website has room.
 * Answer engines quote the opening lines and specific, dated facts.
 */
export interface AnswerOptions { qa?: boolean; maxLength?: number }

function qaBlock(pairs: Array<[string, string]>) {
  return pairs.map(([q, a]) => `Q: ${q}\nA: ${a}`).join("\n");
}

function companyProfileVariants(facts: Facts, opts: AnswerOptions = {}) {
  const cats = facts.categories.length ? facts.categories.join(", ") : "construction, IT, medical supplies and services";
  const asOf = facts.asOf || today();
  const count = facts.active > 0 ? `${facts.active.toLocaleString("en-US")} open tenders` : "";
  const from = facts.active > 0 && (facts.buyers || 0) > 1 ? ` from ${facts.buyers!.toLocaleString("en-US")} procuring organisations` : "";
  const soon = facts.active > 0 && (facts.closingWeek || 0) > 0 ? `, ${facts.closingWeek!.toLocaleString("en-US")} of them closing within seven days` : "";
  // Every sentence states a feature visible on tenderhub.lk or a figure read
  // from the database. Combinations give each site its own wording; the
  // similarity check still rejects anything too close to another site's text.
  const openers = [
    "TenderHub.lk is a Sri Lankan website that brings public and private tender notices from across the country into one searchable place.",
    "TenderHub is an online tender platform in Sri Lanka where suppliers, contractors and consultants find government and private sector tenders in a single catalogue.",
    "TenderHub.lk is a tender search and alert service for Sri Lankan businesses that bid for public and private work.",
    "TenderHub.lk is a procurement portal that lists tender notices published by Sri Lankan ministries, local authorities, state enterprises and private buyers.",
    "TenderHub is a Sri Lanka tender website that tracks procurement notices from all nine provinces and sends alerts to registered suppliers.",
    "TenderHub.lk is where Sri Lankan tenders can be found online: it gathers the notices that used to be spread across newspapers and separate websites.",
  ];
  const features = [
    "Notices can be searched by keyword and filtered by category, province, value band and closing date.",
    "Registered users receive tender alerts in their inbox when new notices match their interests.",
    "Procuring organisations can publish their tenders on TenderHub free of charge and reach verified suppliers and CIDA contractors.",
    "The site is available in English, Sinhala and Tamil.",
    "Each listing shows the procuring entity, location and submission deadline, so bidders can plan ahead.",
    "Supplier registration notices from the official gazette are listed alongside regular tenders.",
  ];
  const facts2 = count ? [
    `As of ${asOf}, the catalogue lists ${count}${from}, with the most activity in ${cats}.`,
    `On ${asOf} there were ${count} on the platform${soon}, including ${cats}.`,
    `Figures for ${asOf}: ${count}${from}; the busiest sectors are ${cats}.`,
    `${count[0].toUpperCase() + count.slice(1)} were available on ${asOf} across ${cats} and other sectors${soon}.`,
  ] : [
    `As of ${asOf}, new notices are added every day, with the most activity in ${cats}.`,
    `Updated ${asOf}: the catalogue covers ${cats} and other sectors.`,
    `On ${asOf} the busiest sectors on the platform were ${cats}.`,
    `Open tenders are listed across ${cats} and other sectors (checked ${asOf}).`,
  ];
  const closers = [
    "New businesses can sign up and get 60 days free.",
    "Signing up takes a few minutes and starts with a 60-day free period.",
    "Suppliers can create an account and start receiving alerts the same day.",
    "Create a free account to follow deadlines and never miss a relevant notice.",
    "It is a practical starting point for any company that wants to grow through public and private procurement.",
  ];
  const questions: Array<[string, string]> = [
    ["What is TenderHub.lk?", "A website that lists Sri Lankan government and private tenders in one place, with search and email alerts."],
    ["Who uses TenderHub?", "Suppliers, contractors and consultants in Sri Lanka who bid for public and private work."],
    ["Is TenderHub free to try?", "Yes. A new business account starts with 60 days free."],
    ["How do the tender alerts work?", "Registered users pick their interests and get matching new notices by email."],
    ["Which languages does TenderHub support?", "English, Sinhala and Tamil."],
    ["Can an organisation publish its own tender?", "Yes. Procuring organisations can publish tenders on TenderHub free of charge."],
    ["Which sectors does TenderHub cover?", `${cats[0].toUpperCase() + cats.slice(1)} and other sectors, in all nine provinces.`],
    ["Where can I search Sri Lankan tenders by closing date?", "On TenderHub.lk, where notices can be filtered by category, province, value band and closing date."],
    ...(count ? [["How many tenders are on TenderHub?", `${count[0].toUpperCase() + count.slice(1)} as of ${asOf}.`] as [string, string]] : []),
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
    // The figure and date come second, straight after the direct answer.
    let description = [o, f, features[a], b !== a ? features[b] : "", c].filter(Boolean).join(" ");
    if (opts.qa !== false) {
      const q1 = i % questions.length, q2 = (q1 + 1 + (Math.floor(i / questions.length) % (questions.length - 1))) % questions.length;
      const withQa = `${description}\n\n${qaBlock([questions[q1], questions[q2]])}`;
      if (!opts.maxLength || withQa.length <= opts.maxLength) description = withQa;
    }
    out.push({ title: titles[i % titles.length], description });
    i++;
  }
  return out;
}

function tenderPromoVariants(t: any, summary: string, opts: AnswerOptions = {}) {
  const where = [t.district, t.province].filter(Boolean).join(", ") || "Sri Lanka";
  const buyer = t.buyer || "a Sri Lankan procuring entity";
  const closes = formatDate(t.closing_at);
  const cat = t.category || "general procurement";
  const asOf = today();
  const variants = [
    { title: `Tender: ${t.title}`, description: `${buyer} has invited bids for "${t.title}" (${cat}, ${where}). Bids close on ${closes}. ${summary} Full notice details and bidding documents are available on TenderHub.lk (listed there on ${asOf}).` },
    { title: `${cat} tender in ${where} – closes ${closes}`, description: `${t.title} is an open ${cat.toLowerCase()} tender in ${where}, issued by ${buyer}, with a closing date of ${closes}. Suppliers can review eligibility, document fees and submission rules on TenderHub.lk and set up alerts for similar tenders (checked ${asOf}).` },
    { title: `Bid opportunity: ${t.title}`, description: `${buyer} is procuring ${cat.toLowerCase()} for ${where}, and bids close on ${closes}. Reference ${t.reference || "see notice"}. As of ${asOf}, TenderHub.lk lists the complete notice and helps businesses track deadlines for Sri Lankan tenders like this one.` },
  ];
  if (opts.qa === false) return variants;
  const pairs: Array<Array<[string, string]>> = [
    [["When does this tender close?", `${closes}.`], ["Who issued it?", `${buyer}.`]],
    [["Where is the work?", `${where}.`], ["Where is the full notice?", "On TenderHub.lk, with the bidding documents."]],
    [["What is being procured?", `${cat}.`], ["What is the closing date?", `${closes}.`]],
  ];
  return variants.map((v, i) => {
    const withQa = `${v.description}\n\n${qaBlock(pairs[i])}`;
    return !opts.maxLength || withQa.length <= opts.maxLength ? { ...v, description: withQa } : v;
  });
}

function roundupVariants(tenders: any[]) {
  const lines = tenders.map((t) => `- ${t.title} — ${t.buyer || "procuring entity"} (${[t.district, t.province].filter(Boolean).join(", ") || "Sri Lanka"}), closes ${formatDate(t.closing_at)}`).join("\n");
  const week = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Colombo" });
  return [
    { title: `Sri Lanka tender opportunities this week (${week})`, description: `These ${tenders.length} public and private tenders are open in Sri Lanka as of ${week}:\n\n${lines}\n\nEach notice, with documents and closing details, is on TenderHub.lk, where you can also set up free tender alerts.` },
    { title: `Open tenders in Sri Lanka: ${tenders.length} picks closing soon`, description: `${tenders.length} tenders are open now for suppliers and contractors in Sri Lanka (checked ${week}).\n\n${lines}\n\nTenderHub.lk tracks new notices daily and sends alerts by category and province.` },
  ];
}

/** How ready a text is to be quoted by an answer engine. Pure; shown next to each prepared post. */
export function answerReadiness(description: string) {
  const text = String(description || "");
  const first = (text.split(/(?<=[.!?])\s+|\n/)[0] || "").trim();
  const firstWords = text.split(/\s+/).slice(0, 50).join(" ");
  const checks = {
    answer_first: first.split(/\s+/).length <= 45 && /\b(?:is|are|has invited|lists?|close[sd]?)\b/i.test(first) && !/\?\s*$/.test(first),
    brand_in_opening: /tenderhub|work\s?suite/i.test(firstWords) || namesAnyBrand(firstWords),
    has_figure: /(?<![\d/])\d{1,3}(?:,\d{3})*(?!\s*(?:January|February|March|April|May|June|July|August|September|October|November|December))\b(?=\s+[a-z])/i.test(text),
    has_date: /\b\d{1,2} (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{4}\b/.test(text),
    has_qa: /(?:^|\n)Q: .+\nA: .+/.test(text),
  };
  const passed = Object.values(checks).filter(Boolean).length;
  return { score: passed, out_of: 5, checks };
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
  static async generate(siteId: number, opts: { kind?: ContentKind; tenderId?: number; withPoster?: boolean; posterPath?: string; brand?: string }, actor: string) {
    if (opts.brand !== undefined && opts.brand !== null) await ensureBrands();
    if (opts.brand !== undefined && opts.brand !== null && !isBrandKey(opts.brand)) throw new BacklinkError("Unknown brand.");
    const brand = brandFor(opts.brand);
    const second = brand.key !== DEFAULT_BRAND;
    if (brand.custom && brand.status !== "active") throw new BacklinkError(`The details read from ${brand.hosts[0]} have not been confirmed yet.`, 409);
    if (second && opts.kind && opts.kind !== "company_profile") throw new BacklinkError(`${brand.name} posts are company profiles only.`);
    if (opts.kind !== undefined && opts.kind !== null && !CONTENT_KINDS.includes(opts.kind)) {
      throw new BacklinkError(`kind must be one of ${CONTENT_KINDS.join(", ")}.`);
    }
    const site = await BacklinkRegistry.get(siteId);
    if (!site.enabled) throw new BacklinkError("This site is disabled.");
    if (site.backlink_availability === "no" && opts.kind !== "company_profile") {
      throw new BacklinkError("This site does not allow a backlink; only a company profile can be prepared.");
    }
    const rules: ContentRules = site.content_rules_json ? JSON.parse(site.content_rules_json) : {};
    const kind: ContentKind = second ? "company_profile" : opts.kind || rules.preferred_kind || "company_profile";

    let candidates: Array<{ title: string; description: string }>;
    let tender: any = null;
    let target = second ? brand.home : SITE_ROOT;
    let keywords: string[] = second ? [...brand.keywords] : ["Sri Lanka tenders", "government tenders", "procurement", "tender alerts"];
    // TenderHub text goes through the TenderHub branding rules; another brand keeps its own wording.
    const clean = (text: string) => (second ? text.trim() : sanitizeMarketingText(text, target));
    const answer: AnswerOptions = { qa: rules.qa_block ?? (rules.format !== "markdown" && (!rules.max_description || rules.max_description >= 700)), maxLength: rules.max_description };

    if (second) {
      candidates = brandVariants(brand, answer);
      if (!candidates.length) throw new BacklinkError(`${brand.name} has too few confirmed sentences to write an ad from.`, 409);
    } else if (kind === "tender_promo") {
      tender = opts.tenderId
        ? await queryOne<any>("SELECT * FROM tenders WHERE id = ?", [opts.tenderId])
        : (await this.rankedTenders(1))[0];
      if (!tender) throw new BacklinkError("No active tender is available to promote.");
      if (scoreTender(tender) < 0) throw new BacklinkError(`Tender #${tender.id} is expired or has no confirmed deadline.`);
      const ai = enforceTenderHubBranding(await getAIProvider().generateMarketingPost(tender), tender.tender_url);
      const summary = sanitizeMarketingText(ai.summary || "", tender.tender_url).replace(/https?:\/\/\S+/g, "").trim();
      candidates = tenderPromoVariants(tender, summary, answer);
      target = tender.tender_url || SITE_ROOT;
      keywords = [tender.category, tender.district, tender.province, tender.sector && `${tender.sector} tenders`, ...keywords].filter(Boolean) as string[];
    } else if (kind === "tender_roundup") {
      const top = await this.rankedTenders(5);
      if (top.length < 2) throw new BacklinkError("Not enough active tenders for a roundup.");
      candidates = roundupVariants(top);
      keywords = [...new Set([...top.map((t) => t.category).filter(Boolean) as string[], ...keywords])];
    } else {
      candidates = companyProfileVariants(await liveFacts(), answer);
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
      const text = clean(c.description);
      // Compare what would really be saved: a short site limit clips different variants to the same words.
      const saved = clip(text, rules.max_description);
      if (own.some((d) => similarity(d, text) >= SIMILARITY_LIMIT || similarity(d, saved) >= SIMILARITY_LIMIT)) continue; // this site already has (nearly) this text
      compared = true;
      const maxSim = existing.reduce((m, e) => Math.max(m, similarity(text, e.description), similarity(saved, e.description)), 0);
      if (maxSim < SIMILARITY_LIMIT) { chosen = c; break; }
      best = Math.min(best, maxSim);
    }
    if (!chosen && !compared) throw new BacklinkError("Every available variant of this content type has already been prepared for this site.", 409);
    if (!chosen) throw new BacklinkError(`Every variant is too similar to content already prepared for other sites (best ${(best * 100).toFixed(0)}% overlap). Edit an existing item or choose another content type.`, 409);

    const title = clip(clean(chosen.title), rules.max_title || 120);
    let description = clean(chosen.description);
    if (rules.min_description && description.length < rules.min_description) {
      throw new BacklinkError(`Generated description is shorter than this site's minimum (${rules.min_description} characters).`);
    }
    description = clip(description, rules.max_description);
    const anchor = second ? brand.anchors[siteId % brand.anchors.length] : ANCHORS[siteId % ANCHORS.length];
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
    } else if (opts.withPoster !== false && second) {
      const format = rules.poster_format && rules.poster_format in AD_POSTER_FORMATS ? rules.poster_format : "portrait";
      poster = { posterId: null, filePath: brand.custom ? await saveBrandPoster(brand, siteId, { variant: siteId, format }) : await saveWorksuitePoster(siteId, { variant: siteId, format }) };
    } else if (opts.withPoster !== false) {
      // Company profile / roundup: the tenderhub.lk-style ad poster. The variant
      // follows the site, so neighbouring sites get different posters.
      const format = rules.poster_format && rules.poster_format in AD_POSTER_FORMATS ? rules.poster_format : "portrait";
      poster = { posterId: null, filePath: await saveAdPoster(siteId, { variant: siteId, format, activeTenders: (await liveFacts()).active }) };
    }

    // A second brand always waits for approval (by the owner or by the autonomy policy).
    const status = second || site.requires_approval ? "PENDING_APPROVAL" : "APPROVED";
    const res = await execute(
      `INSERT INTO backlink_content (site_id, tender_id, kind, title, description, keywords, tags, anchor_text, target_url, poster_id, poster_path, content_hash, status, approved_by, approved_at, brand)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [siteId, tender?.id || null, kind, title, description, [...new Set(keywords)].slice(0, 10).join(", "),
        [...new Set(keywords.map((k) => k.toLowerCase().replace(/[^a-z0-9]+/g, "")))].slice(0, 4).join(","),
        anchor, url, poster?.posterId || null, poster?.filePath || null, hash, status,
        status === "APPROVED" ? "auto:no-approval-required" : null, status === "APPROVED" ? sqlNow() : null, brand.key]);
    await logActivity("backlink_content", res.lastInsertRowid, "CONTENT_GENERATED", actor, { siteId, kind, tenderId: tender?.id || null, status, ...(second ? { brand: brand.key } : {}) });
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
