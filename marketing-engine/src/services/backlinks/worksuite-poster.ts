import fs from "fs";
import path from "path";
import sharp from "sharp";
import { CONFIG } from "../../config/env.js";
import { AD_POSTER_FORMATS, type AdPosterFormat, fit, font, textPath, width, wrap } from "./ad-poster.js";

/**
 * WorkSuite ad poster for backlink listings, in the look of the worksuite.lk
 * home page: deep green background, white type, white pill button. Every line
 * restates a claim worksuite.lk itself makes (home, pricing and about pages).
 * The logo is the one in the worksuite.lk page header (saved 21 Dec 2026 as
 * public/templates/worksuite-logo-dark.svg); the name is set as text only if
 * that file is missing. No photo is used.
 */
let logoCache: { viewBox: string; w: number; h: number; inner: string } | null | undefined;
/** The WorkSuite logo for dark backgrounds, as drawn in the worksuite.lk header. */
export function worksuiteLogo() {
  if (logoCache !== undefined) return logoCache;
  logoCache = null;
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), "public/templates", "worksuite-logo-dark.svg"), "utf8");
    const m = raw.match(/^<svg[^>]*viewBox="([\d. -]+)"[^>]*>([\s\S]*)<\/svg>\s*$/);
    const box = m ? m[1].trim().split(/\s+/).map(Number) : [];
    if (m && box.length === 4 && box[2] > 0 && box[3] > 0 && !/<script|\son\w+=|href=/i.test(m[2])) logoCache = { viewBox: m[1], w: box[2], h: box[3], inner: m[2] };
  } catch { /* file missing: the name is set as text */ }
  return logoCache;
}

export const WORKSUITE_POSTER_TEMPLATE_ID = "worksuite-cloud-ad-v1";

export const WORKSUITE_HEADLINES = [
  ["Your entire business.", "One connected cloud."],
  ["One system for", "the whole business."],
  ["Not a bundle of apps.", "One system."],
  ["ERP. POS. CRM.", "One connected cloud."],
  ["59 apps.", "One database."],
  ["Free POS software", "for every shop."],
] as const;
export const WORKSUITE_SUBS = [
  "From domains and business email to SMS, POS, ERP, HRM, CRM and CMS: all your business apps and services in one place.",
  "Professional edition free to start. Priced per server, not per user. Cloud or your own server.",
  "CRM, sales, finance, HR, documents, communication and hosting in one database, on your server or ours.",
  "A sales order reserves real stock, raises a real invoice and posts to the real ledger.",
] as const;
const PALETTES = [
  { a: "#12473C", b: "#0E3A32", c: "#0A2B26", band: "#071F1B", glow: "#5FD3B0", chip: "#BFE9DC", cta: "#0E3A32" },
  { a: "#0F4A45", b: "#0B3B38", c: "#082C2A", band: "#061F1E", glow: "#6FD6D0", chip: "#BDE8E5", cta: "#0B3B38" },
  { a: "#164A36", b: "#113B2B", c: "#0C2C20", band: "#082017", glow: "#7BD99A", chip: "#C6ECD2", cta: "#113B2B" },
  { a: "#113F4A", b: "#0D323B", c: "#09262D", band: "#061B20", glow: "#6CC7E0", chip: "#BFE3EE", cta: "#0D323B" },
] as const;
const APPS = ["ERP", "POS", "CRM", "HRM", "Mail", "SMS", "CMS", "Domains"];
export const WORKSUITE_DESIGN_COUNT = WORKSUITE_HEADLINES.length * WORKSUITE_SUBS.length * PALETTES.length;

export interface WorksuitePosterInput { variant?: number; format?: AdPosterFormat; cta?: string }

export async function renderWorksuitePoster(input: WorksuitePosterInput = {}): Promise<Buffer> {
  const format: AdPosterFormat = input.format && input.format in AD_POSTER_FORMATS ? input.format : "portrait";
  const { w: W, h: H } = AD_POSTER_FORMATS[format];
  const n = Math.abs(Math.trunc(input.variant || 0));
  const headline = WORKSUITE_HEADLINES[n % WORKSUITE_HEADLINES.length];
  const subText = WORKSUITE_SUBS[(n + Math.floor(n / WORKSUITE_HEADLINES.length)) % WORKSUITE_SUBS.length];
  const C = PALETTES[Math.floor(n / 3) % PALETTES.length];
  const cta = (input.cta || "Get Started").slice(0, 40);
  const bold = font(800), semi = font(600), reg = font(400);
  const wide = format === "landscape", sq = format === "square";
  const k = wide ? 0.62 : 1;
  const M = wide ? 56 : 72;
  const band = wide ? 64 : 120;
  const textMax = W - 2 * M;
  const svg: string[] = [];

  // Logo.
  const markS = Math.round(58 * k);
  let y = (wide ? 40 : 64) + markS;
  const logo = worksuiteLogo();
  if (logo) {
    const h = Math.round(markS * 1.3), w = Math.round(h * logo.w / logo.h);
    svg.push(`<svg x="${M - Math.round(h * 0.09)}" y="${y - Math.round(h * 0.86)}" width="${w}" height="${h}" viewBox="${logo.viewBox}">${logo.inner}</svg>`);
  } else svg.push(textPath(bold, "worksuite", M, y, markS, "#fff", -0.5));

  // Tag line.
  const tagS = Math.round(24 * k);
  y += Math.round((wide ? 46 : 96) * (sq ? 0.8 : 1));
  svg.push(textPath(semi, "WORKSUITE CLOUD", M, y, tagS, C.chip, 3 * k));

  // Headline.
  const head = fit(bold, headline, Math.round((sq ? 78 : 92) * k), Math.round(46 * k), textMax, 4);
  y += Math.round(head.size * 1.3);
  for (const line of head.lines) { svg.push(textPath(bold, line, M, y, head.size, "#fff")); y += Math.round(head.size * 1.12); }

  // Sub line.
  const subS = Math.round((sq ? 30 : 34) * k);
  y += Math.round(subS * 0.4);
  for (const line of wrap(reg, subText, subS, wide ? textMax * 0.82 : textMax).slice(0, wide ? 2 : 4)) { svg.push(textPath(reg, line, M, y, subS, "#DDEFE9")); y += Math.round(subS * 1.42); }

  // App names as outlined chips.
  const chipS = Math.round(26 * k), chipH = Math.round(56 * k), gap = Math.round(14 * k);
  let cx = M, cy = y + Math.round(22 * k), rows = 1;
  for (const app of APPS) {
    const cw = width(semi, app, chipS) + 44 * k;
    if (cx + cw > W - M) { if (wide || rows >= 2) break; cx = M; cy += chipH + gap; rows++; }
    svg.push(`<rect x="${cx}" y="${cy}" width="${cw}" height="${chipH}" rx="${chipH / 2}" fill="#fff" fill-opacity=".06" stroke="${C.chip}" stroke-opacity=".55" stroke-width="${2 * k}"/>`);
    svg.push(textPath(semi, app, cx + 22 * k, cy + chipH / 2 + chipS * 0.36, chipS, "#fff"));
    cx += cw + gap;
  }
  y = cy + chipH;

  // White pill call to action.
  const ctaS = Math.round(34 * k);
  const ctaW = width(semi, cta, ctaS) + 88 * k, ctaH = Math.round(96 * k);
  const ctaY = y + Math.round((wide ? 26 : 48) * (sq ? 0.7 : 1));
  if (ctaY + ctaH < H - band - 16) {
    svg.push(`<rect x="${M}" y="${ctaY}" width="${ctaW}" height="${ctaH}" rx="${ctaH / 2}" fill="#fff"/>`);
    svg.push(textPath(semi, cta, M + 44 * k, ctaY + ctaH / 2 + ctaS * 0.36, ctaS, C.cta));
    y = ctaY + ctaH;
  }
  if (!wide && !sq) {
    const extra = "Professional edition free to start";
    svg.push(textPath(reg, extra, M, y + 64, 28, "#fff"));
  }

  // Footer band.
  const fy = H - band;
  const siteS = Math.round(40 * k), noteS = Math.round(25 * k);
  const note = "ERP · POS · CRM · HRM · Sri Lanka";
  svg.push(`<rect x="0" y="${fy}" width="${W}" height="${band}" fill="${C.band}"/>`);
  svg.push(textPath(bold, "worksuite.lk", M, fy + band / 2 + siteS * 0.36, siteS, "#fff"));
  svg.push(textPath(reg, note, W - M - width(reg, note, noteS), fy + band / 2 + noteS * 0.36, noteS, C.chip));

  const base = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.a}"/><stop offset=".6" stop-color="${C.b}"/><stop offset="1" stop-color="${C.c}"/></linearGradient>
      <radialGradient id="glow"><stop offset="0" stop-color="${C.glow}" stop-opacity=".34"/><stop offset=".7" stop-color="${C.glow}" stop-opacity=".1"/><stop offset="1" stop-color="${C.glow}" stop-opacity="0"/></radialGradient>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <circle cx="${W * 0.92}" cy="${H * 0.12}" r="${W * 0.42}" fill="url(#glow)"/>
    <circle cx="${W * 0.04}" cy="${H * 0.86}" r="${W * 0.3}" fill="#fff" opacity=".03"/>
    <circle cx="${W * 0.92}" cy="${H * 0.12}" r="${W * 0.27}" fill="none" stroke="#fff" stroke-opacity=".1" stroke-width="2"/>
  </svg>`;
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${svg.join("")}</svg>`;
  return sharp(Buffer.from(base)).composite([{ input: Buffer.from(overlay), left: 0, top: 0 }]).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}

/** Renders and stores a WorkSuite poster for one website's post. */
export async function saveWorksuitePoster(siteId: number, input: WorksuitePosterInput): Promise<string> {
  const buf = await renderWorksuitePoster(input);
  fs.mkdirSync(CONFIG.POSTERS_DIR, { recursive: true });
  const file = path.join(CONFIG.POSTERS_DIR, `worksuite-ad-${siteId}-${Date.now()}.jpg`);
  fs.writeFileSync(file, buf);
  return file;
}
