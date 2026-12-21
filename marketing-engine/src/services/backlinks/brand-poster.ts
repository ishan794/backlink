import fs from "fs";
import path from "path";
import sharp from "sharp";
import { CONFIG } from "../../config/env.js";
import { AD_POSTER_FORMATS, type AdPosterFormat, fit, font, textPath, width, wrap } from "./ad-poster.js";
import type { Brand } from "./brands.js";

/**
 * Ad poster for a website the owner added (2.3.0). Everything on it comes from
 * the confirmed details of that website: its name, its own headline, one of
 * its own sentences and its address. Text only: no logo or photo is taken from
 * the website.
 */
const PALETTES = [
  { a: "#16335C", b: "#11284A", c: "#0B1B33", band: "#081426", glow: "#7FB2FF", soft: "#C9DCF7" },
  { a: "#3B2A5E", b: "#2F214C", c: "#201636", band: "#170F28", glow: "#B79CFF", soft: "#DDD2F6" },
  { a: "#0F4A45", b: "#0B3B38", c: "#082C2A", band: "#061F1E", glow: "#6FD6D0", soft: "#BDE8E5" },
  { a: "#5A2A2A", b: "#482121", c: "#331717", band: "#261010", glow: "#FFA38F", soft: "#F6D5CD" },
  { a: "#2B3A4A", b: "#222F3C", c: "#18212B", band: "#111820", glow: "#9FC3E0", soft: "#D3E1EC" },
] as const;

export interface BrandPosterInput { variant?: number; format?: AdPosterFormat }

export async function renderBrandPoster(brand: Brand, input: BrandPosterInput = {}): Promise<Buffer> {
  const format: AdPosterFormat = input.format && input.format in AD_POSTER_FORMATS ? input.format : "portrait";
  const { w: W, h: H } = AD_POSTER_FORMATS[format];
  const n = Math.abs(Math.trunc(input.variant || 0));
  const seed = [...brand.key].reduce((s, ch) => s + ch.charCodeAt(0), 0);
  const C = PALETTES[seed % PALETTES.length];
  const lines = brand.facts?.sentences || [];
  const headline = (brand.facts?.tagline || brand.name).replace(/[.\s]+$/, "");
  const sub = lines.length ? lines[n % lines.length] : "";
  const domain = brand.hosts[0];
  const bold = font(800), semi = font(600), reg = font(400);
  const wide = format === "landscape", sq = format === "square";
  const k = wide ? 0.62 : 1;
  const M = wide ? 56 : 72, band = wide ? 64 : 120, textMax = W - 2 * M;
  const svg: string[] = [];

  const nameS = Math.round(54 * k);
  let y = (wide ? 40 : 64) + nameS;
  svg.push(textPath(bold, brand.name, M, y, nameS, "#fff", -0.5));
  y += Math.round((wide ? 34 : 70) * (sq ? 0.8 : 1));
  svg.push(`<rect x="${M}" y="${y}" width="${Math.round(96 * k)}" height="${Math.max(3, Math.round(6 * k))}" rx="3" fill="${C.glow}"/>`);

  const head = fit(bold, [headline], Math.round((sq ? 76 : 88) * k), Math.round(44 * k), textMax, 4);
  y += Math.round(head.size * 1.45);
  for (const line of head.lines) { svg.push(textPath(bold, line, M, y, head.size, "#fff")); y += Math.round(head.size * 1.12); }

  if (sub) {
    const subS = Math.round((sq ? 30 : 34) * k);
    y += Math.round(subS * 0.4);
    for (const line of wrap(reg, sub, subS, wide ? textMax * 0.82 : textMax).slice(0, wide ? 2 : 5)) { svg.push(textPath(reg, line, M, y, subS, C.soft)); y += Math.round(subS * 1.42); }
  }

  const cta = "Visit website", ctaS = Math.round(34 * k);
  const ctaW = width(semi, cta, ctaS) + 88 * k, ctaH = Math.round(96 * k);
  const ctaY = y + Math.round((wide ? 22 : 48) * (sq ? 0.7 : 1));
  if (ctaY + ctaH < H - band - 16) {
    svg.push(`<rect x="${M}" y="${ctaY}" width="${ctaW}" height="${ctaH}" rx="${ctaH / 2}" fill="#fff"/>`);
    svg.push(textPath(semi, cta, M + 44 * k, ctaY + ctaH / 2 + ctaS * 0.36, ctaS, C.b));
  }

  const fy = H - band, siteS = Math.round(40 * k), noteS = Math.round(25 * k);
  const note = [brand.profile.city, brand.profile.country].filter(Boolean).join(", ");
  svg.push(`<rect x="0" y="${fy}" width="${W}" height="${band}" fill="${C.band}"/>`);
  svg.push(textPath(bold, domain, M, fy + band / 2 + siteS * 0.36, siteS, "#fff"));
  if (note && width(reg, note, noteS) < W - 2 * M - width(bold, domain, siteS) - 40) svg.push(textPath(reg, note, W - M - width(reg, note, noteS), fy + band / 2 + noteS * 0.36, noteS, C.soft));

  const base = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.a}"/><stop offset=".6" stop-color="${C.b}"/><stop offset="1" stop-color="${C.c}"/></linearGradient>
      <radialGradient id="glow"><stop offset="0" stop-color="${C.glow}" stop-opacity=".3"/><stop offset=".7" stop-color="${C.glow}" stop-opacity=".08"/><stop offset="1" stop-color="${C.glow}" stop-opacity="0"/></radialGradient>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <circle cx="${W * 0.92}" cy="${H * 0.12}" r="${W * 0.42}" fill="url(#glow)"/>
    <circle cx="${W * 0.92}" cy="${H * 0.12}" r="${W * 0.27}" fill="none" stroke="#fff" stroke-opacity=".1" stroke-width="2"/>
  </svg>`;
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${svg.join("")}</svg>`;
  return sharp(Buffer.from(base)).composite([{ input: Buffer.from(overlay), top: 0, left: 0 }]).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}

export async function saveBrandPoster(brand: Brand, siteId: number, input: BrandPosterInput = {}): Promise<string> {
  fs.mkdirSync(CONFIG.POSTERS_DIR, { recursive: true });
  const file = path.join(CONFIG.POSTERS_DIR, `${brand.key}-ad-${siteId}-${Date.now()}.jpg`);
  fs.writeFileSync(file, await renderBrandPoster(brand, input));
  return file;
}
