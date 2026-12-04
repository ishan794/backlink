export interface MarketingFields {
  headline?: string | null;
  summary?: string | null;
  caption?: string | null;
  hashtags?: string | null;
  call_to_action?: string | null;
}

const FORBIDDEN_BRAND = /(?:https?:\/\/)?(?:www\.)?(?:tenderlive(?:\.lk)?|tendernotices\.lk|promise\.lk|tenders\.lk|smarttenders(?:\.lk)?|etenders(?:\.lk)?)(?:\/[\w./?%&=+#~-]*)?/gi;
// Bare source names without a domain. Kept narrow so ordinary words survive:
// "tender notices" and lowercase "promise" are normal English; only the joined
// brand spelling, "Tender Live", and the PROMISE / e-GP system names match.
const FORBIDDEN_BRAND_NAME = /\btendernotices?\b|\btender[\s_-]+live\b/gi;
const UPSTREAM_SYSTEM = /\b(?:(?:PROMISE|Promise)\s+)?(?:[Nn]ational\s+)?[eE]-?GP\b(?:\s+(?:[Ss]ystem|[Pp]ortal|[Pp]latform|[Ww]ebsite))?|\bPROMISE\b(?:\s+(?:[Ss]ystem|[Pp]ortal|[Pp]latform|[Ww]ebsite))?|\bPromise\s+(?:[Ss]ystem|[Pp]ortal|[Pp]latform|[Ww]ebsite)\b/g;
const EXTERNAL_URL = /https?:\/\/(?!tenderhub\.lk(?:\/|\b)|www\.tenderhub\.lk(?:\/|\b))[^\s<>()]+/gi;
const LEGACY_FORBIDDEN_HASHTAG = /^#?(?:tenderlive|tenderlivelk|tenderslk|tendernoticeslk|promiselk|smarttenders|etenders)$/i;
const FORBIDDEN_HASHTAG = /^#?(?:tenderlive|tenderlivelk|tenderslk|tendernotices|tendernoticeslk|promise|promiselk|egp|egpsl|egpsrilanka|smarttenders|etenders)$/i;

export interface BrandingPolicy {
  /**
   * Also rewrite bare source names (TenderNotices, Tender Live, PROMISE, e-GP).
   * On by default for everything that is generated or sent. The startup pass
   * over stored post versions keeps the original rule set, so this change does
   * not rewrite existing records; outgoing text is filtered at publish time.
   */
  bareNames?: boolean;
}

function tenderHubUrl(candidate?: string | null): string {
  try {
    const parsed = new URL(candidate || "");
    if (parsed.hostname === "tenderhub.lk" || parsed.hostname === "www.tenderhub.lk") {
      parsed.protocol = "https:";
      parsed.hostname = "tenderhub.lk";
      return parsed.toString();
    }
  } catch {
    // Invalid and external URLs deliberately fall back to the official domain.
  }
  return "https://tenderhub.lk";
}

export function sanitizeMarketingText(value: string | null | undefined, canonicalUrl?: string | null, policy: BrandingPolicy = {}): string {
  const officialUrl = tenderHubUrl(canonicalUrl);
  const text = String(value || "")
    .replace(FORBIDDEN_BRAND, "TenderHub.lk")
    .replace(EXTERNAL_URL, officialUrl);
  if (policy.bareNames === false) return text.trim();
  return text
    .replace(UPSTREAM_SYSTEM, "TenderHub e-Procurement")
    .replace(FORBIDDEN_BRAND_NAME, "TenderHub.lk")
    .trim();
}

export function enforceTenderHubBranding<T extends MarketingFields>(content: T, canonicalUrl?: string | null, policy: BrandingPolicy = {}): T {
  const headline = sanitizeMarketingText(content.headline, canonicalUrl, policy);
  const summary = sanitizeMarketingText(content.summary, canonicalUrl, policy);
  let caption = sanitizeMarketingText(content.caption, canonicalUrl, policy);
  let callToAction = sanitizeMarketingText(content.call_to_action, canonicalUrl, policy);

  // Drop source hashtags before rewriting, so "#eGP" cannot become a
  // multi-word fragment; then rewrite whatever source names remain.
  const forbiddenTag = policy.bareNames === false ? LEGACY_FORBIDDEN_HASHTAG : FORBIDDEN_HASHTAG;
  const hashtags = String(content.hashtags || "")
    .split(/\s+/)
    .filter((tag) => tag && (policy.bareNames === false || !FORBIDDEN_HASHTAG.test(tag)))
    .map((tag) => sanitizeMarketingText(tag, canonicalUrl, policy).replace(/\s+/g, ""))
    .filter((tag) => tag && !forbiddenTag.test(tag));
  if (!hashtags.some((tag) => tag.toLowerCase() === "#tenderhub")) {
    hashtags.unshift("#TenderHub");
  }

  if (caption && !/tenderhub(?:\.lk)?/i.test(caption)) {
    caption += "\n\nFind verified tender details on TenderHub.lk.";
  }
  if (callToAction && !/tenderhub(?:\.lk)?/i.test(callToAction)) {
    callToAction = `View verified details on TenderHub.lk: ${tenderHubUrl(canonicalUrl)}`;
  }

  return {
    ...content,
    headline,
    summary,
    caption,
    hashtags: hashtags.join(" "),
    call_to_action: callToAction,
  };
}
