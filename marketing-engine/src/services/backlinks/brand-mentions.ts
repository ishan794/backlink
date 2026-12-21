import { queryAll, queryOne } from "../../db/database.js";
import { openSecret } from "./common.js";

/**
 * Brand mention tracker (2.2.0). Every time a listing page is read for its
 * link, the same visible text is checked for the brand name, the kind of
 * anchor text, and whether the saved business details (name, phone, address,
 * city) are shown. Only yes / no results are stored, never the details.
 */
export interface BrandProfile { phone?: string; address?: string; city?: string }
export type AnchorType = "brand" | "url" | "keyword" | "generic" | "image" | "none";
export type NapValue = boolean | null;
export interface BrandSignals {
  mentions: number;
  name_variant: boolean;
  anchor_type: AnchorType;
  branded_anchor: boolean;
  context: string | null;
  nap: { name: boolean; phone: NapValue; address: NapValue; city: NapValue; level: "full" | "partial" | "name_only" | "none" };
}

// One word, with or without ".lk"; Sinhala and Tamil spellings count too.
const BRAND = /(?<![\p{L}\p{N}])tenderhub(?:\s*\.\s*lk)?(?![\p{L}\p{N}])|ටෙන්ඩර්\s?හබ්|டெண்டர்\s?ஹப்/giu;
const SPACED = /(?<![\p{L}\p{N}])tender\s+hub(?![\p{L}\p{N}])/iu;
const GENERIC = /^(?:click here|here|visit(?: (?:site|website|us|now))?|website|web ?site|link|more|read more|learn more|more details?|details|view|view (?:site|website)|official (?:site|website)|go to (?:site|website)|open|homepage)$/i;

export function countBrand(text: string) {
  return Math.min(99, (String(text || "").match(BRAND) || []).length);
}

export function anchorType(anchor: string | null | undefined, hasLink: boolean): AnchorType {
  if (!hasLink) return "none";
  const a = String(anchor || "").replace(/\s+/g, " ").trim();
  if (!a) return "image";
  // "TenderHub.lk" is the brand name; a full address (https://…, www.…, or with a path) is a web address.
  if (/^(?:https?:\/\/|www\.)\S+$/i.test(a) || /^[a-z0-9.-]+\.[a-z]{2,}\/\S*$/i.test(a)) return "url";
  if (/tender\s?hub/i.test(a)) return "brand";
  // Arrows and other symbols around the words are ignored ("Visit website ↗").
  return GENERIC.test(a.replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim()) ? "generic" : "keyword";
}

const digits = (v: string) => v.replace(/\D/g, "");
const fold = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function showsPhone(text: string, phone?: string): NapValue {
  const want = digits(phone || "").replace(/^(94|0)/, "");
  if (want.length < 7) return null;
  const tail = want.slice(-9);
  return (text.match(/\+?\d[\d\s().-]{6,}\d/g) || []).some((m) => digits(m).endsWith(tail) || digits(m).includes(tail));
}

function showsWords(text: string, value?: string, share = 0.7): NapValue {
  const words = fold(value || "").split(" ").filter((w) => w.length >= 3 || /^\d+$/.test(w));
  if (!words.length) return null;
  const page = " " + fold(text) + " ";
  return words.filter((w) => page.includes(" " + w + " ")).length / words.length >= share;
}

export function brandSignals(text: string, anchor: string | null | undefined, hasLink: boolean, profile: BrandProfile = {}): BrandSignals {
  const page = String(text || "").replace(/\s+/g, " ").slice(0, 400_000);
  const mentions = countBrand(page);
  const first = mentions ? page.search(BRAND) : -1;
  BRAND.lastIndex = 0;
  const type = anchorType(anchor, hasLink);
  const name = mentions > 0;
  const phone = showsPhone(page, profile.phone), address = showsWords(page, profile.address), city = showsWords(page, profile.city, 1);
  const checked = [phone, address, city].filter((v) => v !== null);
  const shown = checked.filter(Boolean).length;
  const level = !name ? "none" : !shown ? "name_only" : shown === checked.length ? "full" : "partial";
  return {
    mentions,
    name_variant: !name && SPACED.test(page),
    anchor_type: type,
    branded_anchor: type === "brand" || type === "url",
    context: first < 0 ? null : page.slice(Math.max(0, first - 90), first + 130).trim().slice(0, 220),
    nap: { name, phone, address, city, level },
  };
}

// The saved shared identity's profile details, read in-process only.
let cached: { at: number; value: BrandProfile } | null = null;
export async function brandProfile(): Promise<BrandProfile> {
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  let value: BrandProfile = {};
  try {
    const row = await queryOne<{ secret_cipher: string }>("SELECT secret_cipher FROM backlink_credentials WHERE site_id IS NULL AND label = 'shared'");
    const extra = row ? (JSON.parse(openSecret(row.secret_cipher))?.extra || {}) : {};
    value = { phone: extra.phone, address: extra.address, city: extra.city };
  } catch { /* no key or no identity: name-only checks */ }
  cached = { at: Date.now(), value };
  return value;
}

export async function mentionReport() {
  const profile = await brandProfile();
  const rows = await queryAll<any>(`SELECT l.id, l.site_id, s.name AS site_name, s.domain, l.page_url, l.status, l.classification, l.anchor_text,
      l.anchor_type, l.brand_mentions, l.nap_json, l.brand_context, l.brand_checked_at, l.last_checked_at
    FROM backlink_links l JOIN backlink_sites s ON s.id = l.site_id WHERE COALESCE(l.brand, 'tenderhub') = 'tenderhub' ORDER BY (l.status = 'LIVE') DESC, l.id DESC LIMIT 1000`);
  const out = rows.map((r) => {
    let nap: any = null;
    try { nap = r.nap_json ? JSON.parse(r.nap_json) : null; } catch { nap = null; }
    const live = r.status === "LIVE";
    const action = r.brand_checked_at == null ? "Waiting for the next page check"
      : live && !r.brand_mentions ? "Add the name TenderHub.lk to the listing text"
      : live && (r.anchor_type === "generic" || r.anchor_type === "image") ? "Use the brand name as the link text if the site allows"
      : r.status === "MENTION" ? "Brand is named but there is no link: ask the site for a link or keep as a mention"
      : nap && nap.level === "name_only" && (profile.phone || profile.address) ? "Add the phone or address to the listing if the site has those fields"
      : "";
    return { ...r, nap_json: undefined, nap, action };
  });
  const checked = out.filter((r) => r.brand_checked_at != null);
  const live = checked.filter((r) => r.status === "LIVE");
  const anchors: Record<string, number> = {};
  for (const r of live) anchors[r.anchor_type || "none"] = (anchors[r.anchor_type || "none"] || 0) + 1;
  const napLevels: Record<string, number> = { full: 0, partial: 0, name_only: 0, none: 0 };
  for (const r of checked) if (r.nap?.level) napLevels[r.nap.level] = (napLevels[r.nap.level] || 0) + 1;
  return {
    totals: {
      tracked: out.length,
      checked: checked.length,
      waiting: out.length - checked.length,
      brand_named: checked.filter((r) => r.brand_mentions > 0).length,
      link_and_brand: live.filter((r) => r.brand_mentions > 0).length,
      link_without_brand: live.filter((r) => !r.brand_mentions).length,
      mention_only: checked.filter((r) => r.status === "MENTION").length,
      branded_anchor: live.filter((r) => r.anchor_type === "brand" || r.anchor_type === "url").length,
      live_links: live.length,
    },
    anchors,
    nap_levels: napLevels,
    profile_saved: { phone: !!profile.phone, address: !!profile.address, city: !!profile.city },
    needs_action: out.filter((r) => r.action && r.brand_checked_at != null).length,
    rows: out,
  };
}
