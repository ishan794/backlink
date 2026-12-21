import fs from "fs";
import { createHash } from "crypto";
import path from "path";
import opentype from "opentype.js";
import sharp from "sharp";
import { CONFIG } from "../../config/env.js";

/**
 * TenderHub ad poster for backlink listings, in the tenderhub.lk hero style:
 * blue 135° gradient (#0056D2 → #0045B8 → #003699), Plus Jakarta Sans 800,
 * "tender OPPORTUNITIES" tag, white pill call to action, white logo and the
 * site's hero person. Every line is a claim tenderhub.lk itself makes; the
 * only number shown is the live open-tender count from the database, and only
 * when it is known. Text is drawn as vector paths, so the result is identical
 * on Windows, Linux and in the container.
 */
export const AD_POSTER_TEMPLATE_ID = "tenderhub-hero-ad-v1";
export const AD_POSTER_FORMATS = { portrait: { w: 1080, h: 1350 }, square: { w: 1080, h: 1080 }, landscape: { w: 1200, h: 630 } } as const;
export type AdPosterFormat = keyof typeof AD_POSTER_FORMATS;

export const AD_POSTER_VARIANTS = [
  { headline: ["Find your next tender today.", "Grow your business tomorrow."], sub: "Discover public and private tenders across Sri Lanka. Find the right opportunities for your business, all in one place." },
  { headline: ["Public & private tenders", "across Sri Lanka."], sub: "Search government and private tenders by category, province and closing date on TenderHub." },
  { headline: ["Tender alerts,", "delivered to your inbox."], sub: "Find the right opportunities for your business and get new tenders sent straight to your inbox." },
] as const;

const BLUE = { a: "#0056D2", b: "#0045B8", c: "#003699", cta: "#0757D8", glow: "#8EC5FF", band: "#002B7F" };
const CTA_DEFAULT = "Sign up & get 60 days free";

/**
 * Design pool for the daily posters: headline × sub line × colour. Every line
 * restates something tenderhub.lk itself says (the same facts the listing text
 * uses); nothing new is claimed. The first three headlines and subs are the
 * original variants, so palette 0 with h = s = n draws the original poster n.
 */
export const AD_POSTER_HEADLINES = [
  { headline: ["Find your next tender today.", "Grow your business tomorrow."], extra: "Get tender alerts delivered to your inbox." },
  { headline: ["Public & private tenders", "across Sri Lanka."], extra: "Get tender alerts delivered to your inbox." },
  { headline: ["Tender alerts,", "delivered to your inbox."], extra: "Public and private tenders across Sri Lanka." },
  { headline: ["Every tender notice,", "in one place."], extra: "Public and private tenders across Sri Lanka." },
  { headline: ["Search tenders by", "category and province."], extra: "Get tender alerts delivered to your inbox." },
  { headline: ["Never miss a", "closing date again."], extra: "Get tender alerts delivered to your inbox." },
  { headline: ["Government & private", "tenders, one search."], extra: "Search by keyword, category and province." },
  { headline: ["Tenders from all nine", "provinces of Sri Lanka."], extra: "Get tender alerts delivered to your inbox." },
  { headline: ["Built for suppliers,", "contractors & consultants."], extra: "Public and private tenders across Sri Lanka." },
  { headline: ["Tenders in English,", "Sinhala and Tamil."], extra: "Public and private tenders across Sri Lanka." },
  { headline: ["Bid for public", "and private work."], extra: "Get tender alerts delivered to your inbox." },
  { headline: ["Your tender search", "starts here."], extra: "Public and private tenders across Sri Lanka." },
] as const;
export const AD_POSTER_SUBS = [
  AD_POSTER_VARIANTS[0].sub,
  AD_POSTER_VARIANTS[1].sub,
  AD_POSTER_VARIANTS[2].sub,
  "Tenders from ministries, local authorities, state enterprises and private buyers, all on TenderHub.",
  "Filter notices by keyword, category, province, value band and closing date.",
  "Registered users get tender alerts by email when new notices match their interests.",
  "Each listing shows the procuring entity, location and submission deadline, so you can plan your bid.",
  "Supplier registration notices from the official gazette are listed alongside regular tenders.",
] as const;
/** TenderHub blues only, so every poster stays on brand. Palette 0 is the site's own hero gradient. */
export const AD_POSTER_PALETTES = [
  BLUE,
  { a: "#0B3D91", b: "#082F73", c: "#05214F", cta: "#0B3D91", glow: "#7FB2FF", band: "#041A40" },
  { a: "#0069C2", b: "#0058A8", c: "#00457F", cta: "#0062B5", glow: "#9AD4FF", band: "#003566" },
  { a: "#2F4FD8", b: "#2540B5", c: "#1B308C", cta: "#2F4FD8", glow: "#A9B8FF", band: "#14246B" },
  { a: "#0077B6", b: "#00629A", c: "#004C78", cta: "#0070AB", glow: "#90E0EF", band: "#003B5E" },
  { a: "#1D4ED8", b: "#1E40AF", c: "#1E3A8A", cta: "#1D4ED8", glow: "#93C5FD", band: "#172554" },
] as const;
export interface AdPosterDesign { h: number; s: number; p: number }
export const AD_POSTER_DESIGN_COUNT = AD_POSTER_HEADLINES.length * AD_POSTER_SUBS.length * AD_POSTER_PALETTES.length;
export const designKey = (d: AdPosterDesign) => `h${d.h}-s${d.s}-p${d.p}`;
export function parseDesignKey(key: string): AdPosterDesign | null {
  const m = /^h(\d+)-s(\d+)-p(\d+)$/.exec(key);
  if (!m) return null;
  const d = { h: +m[1], s: +m[2], p: +m[3] };
  return d.h < AD_POSTER_HEADLINES.length && d.s < AD_POSTER_SUBS.length && d.p < AD_POSTER_PALETTES.length ? d : null;
}
/** Every design, in a fixed spread-out order (headline, sub and colour all change from one to the next). */
export function allDesigns(): AdPosterDesign[] {
  const out: AdPosterDesign[] = [];
  const H = AD_POSTER_HEADLINES.length, S = AD_POSTER_SUBS.length, P = AD_POSTER_PALETTES.length;
  for (let round = 0; round < S * P; round++) {
    for (let h = 0; h < H; h++) out.push({ h, s: (round + h) % S, p: (Math.floor(round / S) + h) % P });
  }
  return out;
}

const fonts: Partial<Record<400 | 600 | 800, opentype.Font>> = {};
export function font(weight: 400 | 600 | 800): opentype.Font {
  if (!fonts[weight]) {
    const file = require.resolve(`@fontsource/plus-jakarta-sans/files/plus-jakarta-sans-latin-${weight}-normal.woff`);
    const buf = fs.readFileSync(file);
    fonts[weight] = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  }
  return fonts[weight]!;
}

// Glyph-by-glyph layout with pair kerning. (opentype.js's full shaper does not
// support every GSUB lookup in Plus Jakarta Sans; plain Latin needs none.)
function layout(f: opentype.Font, text: string, size: number, spacing: number, each?: (g: opentype.Glyph, x: number) => void) {
  const scale = size / f.unitsPerEm;
  let x = 0;
  let prev: opentype.Glyph | null = null;
  for (const ch of text) {
    const g = f.charToGlyph(ch);
    if (prev) x += f.getKerningValue(prev, g) * scale + spacing;
    each?.(g, x);
    x += (g.advanceWidth || f.unitsPerEm * 0.5) * scale;
    prev = g;
  }
  return x;
}
export const width = (f: opentype.Font, text: string, size: number, spacing = 0) => layout(f, text, size, spacing);

// Serialised by hand: opentype.js's toPathData() output for some glyphs of this
// font is dropped by librsvg (the rest of the path then disappears).
const n2 = (v: number) => v.toFixed(2);
function pathData(p: opentype.Path) {
  return p.commands.map((c: any) => {
    switch (c.type) {
      case "Z": return "Z";
      case "Q": return `Q${n2(c.x1)} ${n2(c.y1)} ${n2(c.x)} ${n2(c.y)}`;
      case "C": return `C${n2(c.x1)} ${n2(c.y1)} ${n2(c.x2)} ${n2(c.y2)} ${n2(c.x)} ${n2(c.y)}`;
      default: return `${c.type}${n2(c.x)} ${n2(c.y)}`;
    }
  }).join("");
}

export function textPath(f: opentype.Font, text: string, x: number, y: number, size: number, fill: string, spacing = 0) {
  const parts: string[] = [];
  layout(f, text, size, spacing, (g, gx) => parts.push(pathData(g.getPath(x + gx, y, size))));
  return `<path d="${parts.join("")}" fill="${fill}"/>`;
}

/** Greedy word wrap by measured width. */
export function wrap(f: opentype.Font, text: string, size: number, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && width(f, next, size) > max) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/** Largest size (down to `min`) at which the text fits in `maxLines` lines. */
export function fit(f: opentype.Font, texts: readonly string[], size: number, min: number, max: number, maxLines: number) {
  for (let s = size; s >= min; s -= 2) {
    const lines = texts.flatMap((t) => wrap(f, t, s, max));
    if (lines.length <= maxLines && lines.every((l) => width(f, l, s) <= max)) return { size: s, lines };
  }
  return { size: min, lines: texts.flatMap((t) => wrap(f, t, min, max)).slice(0, maxLines) };
}

function asset(name: string) {
  const file = path.resolve(process.cwd(), "public/templates", name);
  if (!fs.existsSync(file)) throw new Error(`Poster asset missing: ${name}`);
  return file;
}

export interface AdPosterInput { variant?: number; design?: AdPosterDesign; format?: AdPosterFormat; activeTenders?: number; cta?: string }

export async function renderAdPoster(input: AdPosterInput = {}): Promise<Buffer> {
  const format: AdPosterFormat = input.format && input.format in AD_POSTER_FORMATS ? input.format : "portrait";
  const { w: W, h: H } = AD_POSTER_FORMATS[format];
  // A design picks headline, sub line and colours; the legacy variant maps to
  // the original three posters.
  const legacy = Math.abs(input.variant ?? 0) % AD_POSTER_VARIANTS.length;
  const d = input.design && parseDesignKey(designKey(input.design)) ? input.design : null;
  const v = d ? { headline: AD_POSTER_HEADLINES[d.h].headline, sub: AD_POSTER_SUBS[d.s] } : AD_POSTER_VARIANTS[legacy];
  const extraLine = d ? AD_POSTER_HEADLINES[d.h].extra : legacy === 2 ? "Public and private tenders across Sri Lanka." : "Get tender alerts delivered to your inbox.";
  const BLUE = d ? AD_POSTER_PALETTES[d.p] : AD_POSTER_PALETTES[0];
  const cta = (input.cta || process.env.BACKLINK_POSTER_CTA || CTA_DEFAULT).slice(0, 40);
  const bold = font(800), semi = font(600), reg = font(400);
  const wide = format === "landscape";
  const sq = format === "square";
  const k = wide ? 0.62 : 1; // type scale
  const M = wide ? 56 : 72;   // margin
  const band = wide ? 64 : 120;
  const textMax = wide ? W * 0.58 : sq ? W * 0.66 : W - 2 * M;

  // Hero person (bottom-right, standing on the footer band) and the glow behind it.
  const personH = Math.round(wide ? H - band - 40 : (format === "square" ? H * 0.5 : H * 0.5));
  const person = await sharp(asset("tenderhub-hero-person.png")).resize({ height: personH }).png().toBuffer();
  const personW = (await sharp(person).metadata()).width || 0;
  const px = W - personW - (wide ? 24 : 8), py = H - band - personH;
  const glowR = Math.round(personH * 0.58);

  const logoW = wide ? 220 : 300;
  const logo = await sharp(asset("tenderhub-logo-white.png")).resize({ width: logoW }).png().toBuffer();

  let y = (wide ? 40 : 56) + Math.round(logoW * 90 / 350) + (wide ? 44 : 84);
  const svg: string[] = [];
  // Tag: "tender" + outlined "OPPORTUNITIES" pill.
  const tagS = Math.round(46 * k), pillS = Math.round(21 * k);
  svg.push(textPath(bold, "tender", M, y, tagS, "#fff"));
  const tx = M + width(bold, "tender", tagS) + 18 * k;
  const pillW = width(semi, "OPPORTUNITIES", pillS, 2.4 * k) + 30 * k;
  svg.push(`<rect x="${tx}" y="${y - tagS * 0.68}" width="${pillW}" height="${tagS * 0.78}" rx="${6 * k}" fill="none" stroke="#fff" stroke-width="${2.5 * k}"/>`);
  svg.push(textPath(semi, "OPPORTUNITIES", tx + 15 * k, y - tagS * 0.13, pillS, "#fff", 2.4 * k));

  // Headline.
  const head = fit(bold, v.headline, Math.round((sq ? 66 : 80) * k), Math.round(44 * k), textMax, 4);
  y += Math.round(head.size * 1.45);
  for (const line of head.lines) { svg.push(textPath(bold, line, M, y, head.size, "#fff")); y += Math.round(head.size * 1.12); }

  // Sub line (kept clear of the person in portrait/square).
  const subMax = wide ? textMax : Math.min(textMax, px - M + 40);
  const subS = Math.round(32 * k);
  const sub = wrap(reg, v.sub, sq ? 28 : subS, subMax).slice(0, wide ? 2 : sq ? 3 : 4);
  y += Math.round(subS * 0.5);
  for (const line of sub) { svg.push(textPath(reg, line, M, y, sq ? 28 : subS, "#DCE8FF")); y += Math.round((sq ? 28 : subS) * 1.4); }

  // White pill call to action.
  const ctaS = Math.round(34 * k);
  const ctaW = width(semi, cta, ctaS) + 80 * k, ctaH = Math.round(96 * k);
  const ctaY = y + Math.round(26 * k);
  svg.push(`<rect x="${M}" y="${ctaY + 6 * k}" width="${ctaW}" height="${ctaH}" rx="${ctaH / 2}" fill="#001E5C" opacity=".25"/>`);
  svg.push(`<rect x="${M}" y="${ctaY}" width="${ctaW}" height="${ctaH}" rx="${ctaH / 2}" fill="#fff"/>`);
  svg.push(textPath(semi, cta, M + 40 * k, ctaY + ctaH / 2 + ctaS * 0.36, ctaS, BLUE.cta));
  y = ctaY + ctaH;
  if (!wide && !sq) {
    y += 56;
    svg.push(textPath(reg, extraLine, M, y, 28, "#fff"));
  }
  if (input.activeTenders && input.activeTenders > 0 && !wide && !sq) {
    y += 88;
    const n = input.activeTenders.toLocaleString("en-US");
    svg.push(textPath(bold, n, M, y, 58, "#fff"));
    svg.push(textPath(reg, "Active tenders", M, y + 40, 26, "#DCE8FF"));
  }

  // Footer band.
  const fy = H - band;
  const siteS = Math.round(40 * k), noteS = Math.round(25 * k);
  const note = "Public & private tenders · Sri Lanka";
  const footer = `<rect x="0" y="${fy}" width="${W}" height="${band}" fill="${BLUE.band}"/>
    ${textPath(bold, "tenderhub.lk", M, fy + band / 2 + siteS * 0.36, siteS, "#fff")}
    ${textPath(reg, note, W - M - width(reg, note, noteS), fy + band / 2 + noteS * 0.36, noteS, "#B9D3FF")}`;

  const base = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${BLUE.a}"/><stop offset=".6" stop-color="${BLUE.b}"/><stop offset="1" stop-color="${BLUE.c}"/></linearGradient>
      <radialGradient id="glow"><stop offset="0" stop-color="${BLUE.glow}" stop-opacity=".55"/><stop offset=".7" stop-color="${BLUE.glow}" stop-opacity=".18"/><stop offset="1" stop-color="${BLUE.glow}" stop-opacity="0"/></radialGradient>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <circle cx="${W * 0.08}" cy="${H * 0.04}" r="${W * 0.22}" fill="#fff" opacity=".04"/>
    <circle cx="${px + personW / 2}" cy="${py + personH * 0.55}" r="${glowR}" fill="url(#glow)"/>
    <circle cx="${px + personW / 2}" cy="${py + personH * 0.55}" r="${glowR * 0.74}" fill="none" stroke="#fff" stroke-opacity=".18" stroke-width="2"/>
  </svg>`;
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${svg.join("")}${footer}</svg>`;

  return sharp(Buffer.from(base))
    .composite([
      { input: person, left: Math.round(px), top: Math.round(py) },
      { input: Buffer.from(overlay), left: 0, top: 0 },
      { input: logo, left: M, top: wide ? 40 : 56 },
    ])
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer();
}

/** Renders and stores a poster for one piece of backlink content. */
export async function saveAdPoster(siteId: number, input: AdPosterInput): Promise<string> {
  return (await saveAdPosterWithHash(`backlink-ad-${siteId}`, input)).file;
}

/** Renders and stores a poster; returns the file and the SHA-256 of its bytes. */
export async function saveAdPosterWithHash(prefix: string, input: AdPosterInput): Promise<{ file: string; hash: string }> {
  const buf = await renderAdPoster(input);
  fs.mkdirSync(CONFIG.POSTERS_DIR, { recursive: true });
  const file = path.join(CONFIG.POSTERS_DIR, `${prefix.replace(/[^a-z0-9-]/gi, "-")}-${Date.now()}.jpg`);
  fs.writeFileSync(file, buf);
  return { file, hash: createHash("sha256").update(buf).digest("hex") };
}
