import fs from "fs";
import path from "path";
import opentype from "opentype.js";
import sharp from "sharp";

export const POSTER_TEMPLATE_ID = "tenderhub-category-colour-v4";
export const POSTER_SIZE = 1080;
export const POSTER_WHATSAPP = "+94 77 712 0156";
export const POSTER_WEBSITE = "tenderhub.lk";
export const DOCUMENT_FRAME = { left: 76, top: 227, width: 928, height: 691 };
export const POSTER_TEMPLATE_PATH = path.resolve(process.cwd(), "public/templates/tenderhub-coastal-v1.png");

export interface PosterPalette {
  id: string;
  bgStart: string;
  bgMid: string;
  bgEnd: string;
  facetDark: string;
  facetLight: string;
  cardStart: string;
  cardEnd: string;
  cardStroke: string;
}

const POSTER_PALETTES: Record<string, PosterPalette> = {
  technology: { id: "technology-blue", bgStart: "#071d3d", bgMid: "#0b2d59", bgEnd: "#06172f", facetDark: "#041126", facetLight: "#174578", cardStart: "#123d70", cardEnd: "#0b2b52", cardStroke: "#245b91" },
  medical: { id: "medical-teal", bgStart: "#062a2d", bgMid: "#0a4144", bgEnd: "#041f22", facetDark: "#031719", facetLight: "#176064", cardStart: "#105357", cardEnd: "#0a393c", cardStroke: "#247176" },
  construction: { id: "construction-slate", bgStart: "#202934", bgMid: "#344251", bgEnd: "#151c24", facetDark: "#111820", facetLight: "#4b5d70", cardStart: "#405164", cardEnd: "#293746", cardStroke: "#60758a" },
  agriculture: { id: "agriculture-green", bgStart: "#14280d", bgMid: "#294716", bgEnd: "#0d1d08", facetDark: "#091405", facetLight: "#416c24", cardStart: "#365b20", cardEnd: "#223d14", cardStroke: "#567d39" },
  transport: { id: "transport-indigo", bgStart: "#19183b", bgMid: "#2d2c62", bgEnd: "#111027", facetDark: "#0d0c20", facetLight: "#46458a", cardStart: "#3a3976", cardEnd: "#272653", cardStroke: "#5b5a9b" },
  finance: { id: "finance-plum", bgStart: "#30132e", bgMid: "#51204d", bgEnd: "#220c20", facetDark: "#170815", facetLight: "#71336d", cardStart: "#63285e", cardEnd: "#441b40", cardStroke: "#82457e" },
  goods: { id: "goods-rust", bgStart: "#372012", bgMid: "#5a351d", bgEnd: "#27160c", facetDark: "#1b0f08", facetLight: "#7a4b2b", cardStart: "#684027", cardEnd: "#472a19", cardStroke: "#8a5b39" },
  general: { id: "general-emerald", bgStart: "#0a2315", bgMid: "#0d2b1a", bgEnd: "#081e12", facetDark: "#061a0f", facetLight: "#143e26", cardStart: "#123823", cardEnd: "#0e2f1d", cardStroke: "#19482d" },
};

export function posterPaletteForCategory(category?: string | null): PosterPalette {
  const value = String(category || "").toLocaleLowerCase();
  if (/medical|health|hospital|pharma|laborator|surgical/.test(value)) return POSTER_PALETTES.medical;
  if (/\bict\b|information technology|software|computer|network|electronic|telecom|digital/.test(value)) return POSTER_PALETTES.technology;
  if (/construction|civil|building|road|bridge|water|drainage|engineering/.test(value)) return POSTER_PALETTES.construction;
  if (/agri|food|farm|fisher|livestock|plantation/.test(value)) return POSTER_PALETTES.agriculture;
  if (/transport|vehicle|logistic|courier|shipping|aviation/.test(value)) return POSTER_PALETTES.transport;
  if (/financ|bank|insurance|consult|professional service|audit/.test(value)) return POSTER_PALETTES.finance;
  if (/printing|stationery|furniture|fashion|textile|plastic|goods|suppl/.test(value)) return POSTER_PALETTES.goods;
  return POSTER_PALETTES.general;
}

// Cached typography fonts
let boldFont: opentype.Font | null = null;
let regFont: opentype.Font | null = null;
let fontsAttempted = false;

function loadFonts(): { bold: opentype.Font | null; reg: opentype.Font | null } {
  if (fontsAttempted) return { bold: boldFont, reg: regFont };
  fontsAttempted = true;

  const boldCandidates = [
    path.resolve(process.cwd(), "public/fonts/roboto-bold.woff"),
    path.resolve(__dirname, "../../public/fonts/roboto-bold.woff"),
    path.resolve(__dirname, "../public/fonts/roboto-bold.woff"),
  ];
  try {
    boldCandidates.push(require.resolve("@fontsource/roboto/files/roboto-latin-700-normal.woff"));
  } catch {}

  for (const p of boldCandidates) {
    if (fs.existsSync(p)) {
      try {
        const buf = fs.readFileSync(p);
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        boldFont = opentype.parse(ab);
        if (boldFont) break;
      } catch (err: any) {
        console.warn("[PosterCompositor] Error loading bold font from", p, err.message);
      }
    }
  }

  const regCandidates = [
    path.resolve(process.cwd(), "public/fonts/roboto-regular.woff"),
    path.resolve(__dirname, "../../public/fonts/roboto-regular.woff"),
    path.resolve(__dirname, "../public/fonts/roboto-regular.woff"),
  ];
  try {
    regCandidates.push(require.resolve("@fontsource/roboto/files/roboto-latin-400-normal.woff"));
  } catch {}

  for (const p of regCandidates) {
    if (fs.existsSync(p)) {
      try {
        const buf = fs.readFileSync(p);
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        regFont = opentype.parse(ab);
        if (regFont) break;
      } catch (err: any) {
        console.warn("[PosterCompositor] Error loading regular font from", p, err.message);
      }
    }
  }

  return { bold: boldFont, reg: regFont };
}

/** Vector path text generator: guarantees zero tofu/boxes across Linux, Windows, CI and Docker */
function renderSvgText(
  font: opentype.Font | null,
  text: string,
  x: number,
  y: number,
  fontSize: number,
  color: string,
  align: "left" | "center" | "right" = "left",
  letterSpacing = 0,
): string {
  if (!text) return "";
  const safeText = text.trim();
  if (!safeText) return "";

  if (font) {
    let totalWidth = 0;
    for (let i = 0; i < safeText.length; i++) {
      const glyph = font.charToGlyph(safeText[i]);
      totalWidth += ((glyph.advanceWidth || font.unitsPerEm) * (fontSize / font.unitsPerEm)) + letterSpacing;
    }

    let startX = x;
    if (align === "center") {
      startX = x - (totalWidth / 2);
    } else if (align === "right") {
      startX = x - totalWidth;
    }

    let curX = startX;
    const p = new opentype.Path();
    for (let i = 0; i < safeText.length; i++) {
      const glyph = font.charToGlyph(safeText[i]);
      const glyphPath = glyph.getPath(curX, y, fontSize);
      p.extend(glyphPath);
      curX += ((glyph.advanceWidth || font.unitsPerEm) * (fontSize / font.unitsPerEm)) + letterSpacing;
    }

    const pathData = p.toPathData(2);
    if (pathData) {
      return `<path d="${pathData}" fill="${color}"/>`;
    }
  }

  // Fallback to standard SVG text without single quotes (Pango/librsvg clean)
  const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
  return `<text x="${x}" y="${y}" fill="${color}" font-size="${fontSize}" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" text-anchor="${anchor}">${escapeXml(safeText)}</text>`;
}

/** Legacy header crop kept for unit testing and backwards compatibility */
export async function renderDocumentHeader(source: string | Buffer): Promise<Buffer> {
  const oriented = await sharp(source).rotate().png().toBuffer({ resolveWithObject: true });
  const header = await sharp(oriented.data)
    .extract({ left: 0, top: 0, width: oriented.info.width, height: Math.max(1, Math.floor(oriented.info.height * 0.25)) })
    .resize(DOCUMENT_FRAME.width, DOCUMENT_FRAME.height, { fit: "inside" })
    .png().toBuffer({ resolveWithObject: true });
  const template = await sharp(POSTER_TEMPLATE_PATH).resize(POSTER_SIZE, POSTER_SIZE, { fit: "fill" }).png().toBuffer();
  return sharp(template).composite([{
    input: header.data,
    left: DOCUMENT_FRAME.left + Math.floor((DOCUMENT_FRAME.width - header.info.width) / 2),
    top: DOCUMENT_FRAME.top + Math.floor((DOCUMENT_FRAME.height - header.info.height) / 2),
  }]).png().toBuffer();
}

export function formatOrdinalDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "See Notice Details";
  const d = new Date(dateStr.replace(" ", "T") + (dateStr.includes("T") ? "" : "Z"));
  if (isNaN(d.getTime())) return dateStr;
  const day = d.getUTCDate();
  const months = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  const month = months[d.getUTCMonth()];
  const year = d.getUTCFullYear();
  const ordinal = (n: number) => {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  };
  return `${ordinal(day)} ${month} ${year}`;
}

export function formatLocation(district?: string | null, province?: string | null): string {
  if (district && province) {
    const provName = province.toLowerCase().includes("province") ? province : `${province} Province`;
    return `${provName}, ${district}`;
  }
  if (district) return `${district} District`;
  if (province) return province.toLowerCase().includes("province") ? province : `${province} Province`;
  return "Sri Lanka (Island-wide)";
}

function truncate(str: string, max: number): string {
  if (!str) return "";
  return str.length > max ? str.slice(0, max - 1) + "…" : str;
}

function escapeXml(unsafe: string): string {
  return (unsafe || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function detectBidType(title: string): string {
  const t = (title || "").toLowerCase();
  if (t.includes("expression of interest") || t.includes("eoi")) return "EXPRESSION OF INTEREST";
  if (t.includes("request for proposal") || t.includes("rfp")) return "REQUEST FOR PROPOSALS";
  if (t.includes("pre-qualification") || t.includes("prequalification")) return "PRE-QUALIFICATION NOTICE";
  return "INVITATION FOR BIDS";
}

export function generateEmeraldPosterSvg(data: {
  title: string;
  buyer?: string | null;
  reference?: string | null;
  category?: string | null;
  location?: string | null;
  published?: string | null;
  source?: string | null;
  deadline?: string | null;
  bidType?: string | null;
}): string {
  const { bold, reg } = loadFonts();
  // Do not save a background-only poster when a deployment is missing fonts.
  if (!bold || !reg) throw new Error("Poster typography is unavailable. Restore the bundled Roboto fonts and regenerate the artwork.");
  const width = POSTER_SIZE;
  const height = POSTER_SIZE;

  const rawTitle = (data.title || "TENDER NOTICE").toUpperCase();
  const bidType = (data.bidType || detectBidType(data.title)).toUpperCase();
  const buyer = (data.buyer || "Organisation not specified").toUpperCase();
  const refNo = (data.reference || "TENDERHUB").toUpperCase();
  const category = data.category || "General Procurement";
  const palette = posterPaletteForCategory(category);
  const location = data.location || "Location not specified";
  const published = data.published || "Recently Published";
  const source = data.source || "Official Gazette / National Press";
  const deadline = data.deadline || "See Notice Details";

  // Word wrap title to at most 3 lines (max 32 chars each)
  const words = rawTitle.split(/\s+/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length <= 32) {
      cur = (cur + " " + w).trim();
    } else {
      if (cur) lines.push(cur);
      cur = w;
      if (lines.length >= 3) break;
    }
  }
  if (cur && lines.length < 3) lines.push(cur);
  if (lines.length === 0) lines.push(rawTitle.slice(0, 32));

  const titleFontSize = lines.length > 2 ? 36 : lines.some(l => l.length > 24) ? 40 : 44;
  const titleLineHeight = titleFontSize * 1.25;
  const titleStartY = lines.length === 1 ? 195 : lines.length === 2 ? 175 : 160;

  // Title Vector Paths
  const titlePaths = lines.map((line, idx) => {
    const y = titleStartY + (idx * titleLineHeight);
    return renderSvgText(bold, line, 540, y, titleFontSize, "#ffffff", "center", 0.5);
  }).join("\n  ");

  const buyerY = titleStartY + (lines.length * titleLineHeight) + 36;
  const buyerPath = renderSvgText(bold, truncate(buyer, 52), 540, buyerY, 24, "#f5ba42", "center", 0.5);

  const refY = buyerY + 54;
  const refPath = renderSvgText(bold, `REF NO: ${truncate(refNo, 26)}`, 540, refY - 1, 18, "#f5ba42", "center", 0.6);

  // Top Badge Path
  const badgePath = renderSvgText(bold, bidType, 540, 73, 21, "#111827", "center", 1.0);

  // 4 Cards Text Paths:
  // Card 1: Category
  const catLabel = renderSvgText(bold, "CATEGORY", 165, 521, 14, "#88b097", "left", 1.0);
  let catValPaths = "";
  if (category.length <= 22) {
    catValPaths = renderSvgText(bold, category, 165, 557, 19, "#ffffff", "left");
  } else {
    const parts = category.split(/(?<=[,&])\s+|\s+/);
    let l1 = "", l2 = "";
    for (const pt of parts) {
      if ((l1 + " " + pt).trim().length <= 22 && !l2) l1 = (l1 + " " + pt).trim();
      else l2 = (l2 + " " + pt).trim();
    }
    catValPaths = `${renderSvgText(bold, l1, 165, 547, 17, "#ffffff", "left")}\n  ${renderSvgText(bold, truncate(l2, 22), 165, 571, 17, "#ffffff", "left")}`;
  }

  // Card 2: Location
  const locLabel = renderSvgText(bold, "LOCATION", 661, 521, 14, "#88b097", "left", 1.0);
  let locValPaths = "";
  if (location.length <= 22) {
    locValPaths = renderSvgText(bold, location, 661, 557, 19, "#ffffff", "left");
  } else {
    const parts = location.split(/(?<=[,&])\s+|\s+/);
    let l1 = "", l2 = "";
    for (const pt of parts) {
      if ((l1 + " " + pt).trim().length <= 22 && !l2) l1 = (l1 + " " + pt).trim();
      else l2 = (l2 + " " + pt).trim();
    }
    locValPaths = `${renderSvgText(bold, l1, 661, 547, 17, "#ffffff", "left")}\n  ${renderSvgText(bold, truncate(l2, 22), 661, 571, 17, "#ffffff", "left")}`;
  }

  // Card 3: Published
  const pubLabel = renderSvgText(bold, "PUBLISHED", 165, 671, 14, "#88b097", "left", 1.0);
  const pubVal = renderSvgText(bold, truncate(published, 26), 165, 707, 19, "#ffffff", "left");

  // Card 4: Source
  const srcLabel = renderSvgText(bold, "SOURCE", 661, 671, 14, "#88b097", "left", 1.0);
  const srcVal = source === "Official Gazette / National Press"
    ? renderSvgText(bold, "Official Gazette /", 661, 697, 19, "#ffffff") + renderSvgText(bold, "National Press", 661, 725, 19, "#ffffff")
    : renderSvgText(bold, source, 661, 707, 19, "#ffffff", "left");

  // Deadline Highlight Card
  const deadLabel = renderSvgText(bold, "SUBMISSION DEADLINE", 165, 823, 15, "#c62828", "left", 0.8);
  const deadVal = renderSvgText(bold, truncate(deadline, 28), 165, 863, 27, "#111827", "left");
  const deadMicro = renderSvgText(reg, "Contact issuing organization for full bid documents", 990, 845, 15, "#6b7280", "right");

  // Bottom contact details
  const whatsapp = renderSvgText(bold, `WHATSAPP: ${POSTER_WHATSAPP}`, 290, 974, 21, "#ffffff", "center", 0.25);
  const siteUrl = renderSvgText(bold, POSTER_WEBSITE, 790, 974, 25, "#ffffff", "center", 0.5);

  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.bgStart}"/>
      <stop offset="50%" stop-color="${palette.bgMid}"/>
      <stop offset="100%" stop-color="${palette.bgEnd}"/>
    </linearGradient>
    <linearGradient id="cardGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.cardStart}"/>
      <stop offset="100%" stop-color="${palette.cardEnd}"/>
    </linearGradient>
  </defs>

  <!-- 1. Background -->
  <rect width="${width}" height="${height}" fill="url(#bgGrad)"/>

  <!-- Polygonal Depth Facets -->
  <polygon points="1080,0 660,0 1080,420" fill="${palette.facetDark}" opacity="0.45"/>
  <polygon points="1080,0 840,0 1080,240" fill="${palette.facetLight}" opacity="0.35"/>
  <polygon points="0,0 340,0 0,340" fill="${palette.facetDark}" opacity="0.3"/>
  <polygon points="0,1080 320,1080 0,760" fill="${palette.facetDark}" opacity="0.4"/>
  <polygon points="1080,1080 680,1080 1080,680" fill="${palette.facetDark}" opacity="0.45"/>

  <!-- 2. Header Section: Accent Lines & Amber Pill -->
  <line x1="60" y1="65" x2="310" y2="65" stroke="#e5a93c" stroke-width="3" stroke-linecap="round"/>
  <line x1="770" y1="65" x2="1020" y2="65" stroke="#e5a93c" stroke-width="3" stroke-linecap="round"/>
  <rect x="330" y="36" width="420" height="58" rx="29" fill="#f2a93b"/>
  ${badgePath}

  <!-- 3. Title -->
  ${titlePaths}

  <!-- 4. Procuring Authority -->
  ${buyerPath}

  <!-- 5. Reference Number Pill -->
  <rect x="390" y="${refY - 30}" width="300" height="44" rx="12" fill="#0b2416" stroke="#f5ba42" stroke-width="2"/>
  ${refPath}

  <!-- 6. 2x2 Feature Cards Grid -->
  <!-- Card 1: CATEGORY -->
  <g transform="translate(60, 475)">
    <rect width="464" height="128" rx="16" fill="url(#cardGrad)" stroke="${palette.cardStroke}" stroke-width="1.5"/>
    <g transform="translate(24, 40) scale(1.8)" fill="#f2a93b">
      <path d="M20 8h-3V4H3c-1.1 0-2 .9-2 2v11h2c0 1.66 1.34 3 3 3s3-1.34 3-3h6c0 1.66 1.34 3 3 3s3-1.34 3-3h2v-5l-3-4zM6 18.5c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zm13.5-9l1.96 2.5H17V9.5h2.5zm-1.5 9c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5z"/>
    </g>
  </g>
  ${catLabel}
  ${catValPaths}

  <!-- Card 2: LOCATION -->
  <g transform="translate(556, 475)">
    <rect width="464" height="128" rx="16" fill="url(#cardGrad)" stroke="${palette.cardStroke}" stroke-width="1.5"/>
    <g transform="translate(26, 38) scale(1.9)" fill="#f2a93b">
      <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 0 1 0-5 2.5 2.5 0 0 1 0 5z"/>
    </g>
  </g>
  ${locLabel}
  ${locValPaths}

  <!-- Card 3: PUBLISHED -->
  <g transform="translate(60, 625)">
    <rect width="464" height="128" rx="16" fill="url(#cardGrad)" stroke="${palette.cardStroke}" stroke-width="1.5"/>
    <g transform="translate(26, 40) scale(1.9)" fill="#f2a93b">
      <path d="M19 4h-1V2h-2v2H8V2H6v2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 16H5V9h14v11zM7 11h2v2H7v-2zm4 0h2v2h-2v-2zm4 0h2v2h-2v-2zm-8 4h2v2H7v-2zm4 0h2v2h-2v-2zm4 0h2v2h-2v-2z"/>
    </g>
  </g>
  ${pubLabel}
  ${pubVal}

  <!-- Card 4: SOURCE -->
  <g transform="translate(556, 625)">
    <rect width="464" height="128" rx="16" fill="url(#cardGrad)" stroke="${palette.cardStroke}" stroke-width="1.5"/>
    <g transform="translate(26, 40) scale(1.9)" fill="#f2a93b">
      <path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V6h16v12zM6 8h4v2H6V8zm0 3h4v2H6v-2zm0 3h4v2H6v-2zm6-6h6v1.5h-6V8zm0 2.5h6V12h-6v-1.5zm0 2.5h6v1.5h-6V13zm0 2.5h6V17h-6v-1.5z"/>
    </g>
  </g>
  ${srcLabel}
  ${srcVal}

  <!-- 7. SUBMISSION DEADLINE Highlight Card -->
  <g transform="translate(60, 775)">
    <rect width="960" height="120" rx="16" fill="#ffffff" filter="drop-shadow(0px 8px 16px rgba(0,0,0,0.3))"/>
    <g transform="translate(30, 36) scale(2.1)" fill="#c62828">
      <path d="M19 4h-1V2h-2v2H8V2H6v2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 16H5V9h14v11zM7 11h2v2H7v-2zm4 0h2v2h-2v-2zm4 0h2v2h-2v-2zm-8 4h2v2H7v-2zm4 0h2v2h-2v-2zm4 0h2v2h-2v-2z"/>
    </g>
  </g>
  ${deadLabel}
  ${deadVal}
  ${deadMicro}

  <!-- 8. Bottom Branding Section -->
  <rect x="60" y="935" width="460" height="60" rx="30" fill="#e0732a"/>
  <rect x="560" y="935" width="460" height="60" rx="30" fill="#e0732a"/>
  ${whatsapp}
  ${siteUrl}

</svg>`;
}

export async function renderTenderEmeraldPoster(tender: any): Promise<Buffer> {
  const buyer = tender.buyer || tender.raw_organization || tender.authority_name || tender.org_name || "Organisation not specified";
  const ref = tender.reference || (tender.source_id ? `REF-${tender.source_id}` : `REF-${tender.id}`);
  const cat = tender.category || tender.raw_category || "General Procurement";
  const loc = formatLocation(tender.district || tender.raw_location, tender.province);
  const pub = formatOrdinalDate(tender.published_at || tender.ingested_at || tender.created_at);
  const src = tender.source_label === "TenderHub e-Procurement" ? "TenderHub e-Procurement" : "Official Gazette / National Press";
  const dead = formatOrdinalDate(tender.closing_at);

  const svg = generateEmeraldPosterSvg({
    title: tender.title || "TENDER NOTICE",
    buyer,
    reference: ref,
    category: cat,
    location: loc,
    published: pub,
    source: src,
    deadline: dead,
  });
  return sharp(Buffer.from(svg)).png().toBuffer();
}
