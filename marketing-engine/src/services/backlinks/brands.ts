/**
 * Brands (2.3.0). TenderHub is the engine's first and default brand and its
 * whole workflow is unchanged: every row without a brand is TenderHub. A second
 * brand (WorkSuite) runs the same process beside it: its own ad text and poster,
 * its own link and name checks, one listing per website for each brand.
 *
 * Every WorkSuite statement below restates what worksuite.lk itself says on its
 * public pages (home, pricing, about; read 21 December 2026). Nothing is made up.
 */
export type BrandKey = string;
export const DEFAULT_BRAND: BrandKey = "tenderhub";

export interface Brand {
  key: BrandKey;
  name: string;
  home: string;
  /** Host names that count as the brand's own website. */
  hosts: string[];
  /** The brand name as written on pages. */
  mention: RegExp;
  anchors: string[];
  keywords: string[];
  /** Public business details shown on listings (profile.* form values). */
  profile: Record<string, string>;
  /** A website the owner added in the admin (read from its own public pages), not one built into the engine. */
  custom?: boolean;
  /** Custom websites only: "draft" until the owner confirms the details read from the site. */
  status?: "draft" | "active" | "archived";
  /** Custom websites only: the site's own words, used to write its ads. */
  facts?: BrandFacts;
}
export interface BrandFacts { tagline: string; sentences: string[] }

export const BRANDS: Record<string, Brand> = {
  tenderhub: {
    key: "tenderhub", name: "TenderHub.lk", home: "https://tenderhub.lk", hosts: ["tenderhub.lk"],
    mention: /\btenderhub(?:\s*\.\s*lk)?\b/i,
    anchors: ["TenderHub.lk", "TenderHub", "Sri Lanka tenders on TenderHub", "TenderHub tender alerts", "tenderhub.lk"],
    keywords: ["Sri Lanka tenders", "government tenders", "procurement", "tender alerts"],
    profile: {},
  },
  worksuite: {
    key: "worksuite", name: "WorkSuite", home: "https://worksuite.lk", hosts: ["worksuite.lk"],
    mention: /\bwork\s?suite(?:\s*\.\s*lk)?\b/i,
    anchors: ["WorkSuite", "WorkSuite.lk", "WorkSuite business software", "WorkSuite ERP, POS and CRM", "worksuite.lk"],
    keywords: ["business software Sri Lanka", "ERP", "POS", "CRM", "HRM", "business email", "cloud ERP Sri Lanka"],
    // The head office details printed on worksuite.lk (footer, About and Contact pages, read 21 Dec 2026).
    profile: {
      company: "WorkSuite", legal_name: "Livezen Technologies (Pvt) Ltd", phone: "+94114191929", mobile: "+94772424400",
      email: "support@worksuite.lk", hours: "Monday–Friday, 9:00–17:00 Sri Lanka time",
      linkedin: "https://www.linkedin.com/company/worksuitelk", facebook: "https://www.facebook.com/worksuite.lk",
      address: "4th Floor, 388/7/D New Kandy Road, Kaduwela 10640", city: "Kaduwela", district: "Colombo",
      province: "Western", postal_code: "10640", country: "Sri Lanka", website: "https://worksuite.lk",
    },
  },
};

export const isBrandKey = (v: unknown): v is BrandKey => typeof v === "string" && Object.prototype.hasOwnProperty.call(BRANDS, v);
export const brandFor = (key?: string | null): Brand => (isBrandKey(key) ? BRANDS[key] : BRANDS[DEFAULT_BRAND]);
/** Brands other than the default one. */
export const extraBrands = (): Brand[] => Object.values(BRANDS).filter((b) => b.key !== DEFAULT_BRAND && (!b.custom || b.status === "active"));
/** The same, plus websites still waiting for the owner to confirm their details. */
export const listedBrands = (): Brand[] => Object.values(BRANDS).filter((b) => b.key !== DEFAULT_BRAND && b.status !== "archived");
const BUILT_IN = new Set(["tenderhub", "worksuite"]);
export const isBuiltInBrand = (key: string) => BUILT_IN.has(key);
/** The name as it may be written on a page: case, spaces and dots between its words do not matter. */
export const mentionFor = (name: string) => new RegExp("(?<![\\p{L}\\p{N}])" + name.trim().split(/[\s.\-]+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\export const extraBrands = (): Brand[] => Object.values(BRANDS).filter((b) => b.key !== DEFAULT_BRAND);")).join("[\\s.\\-]*") + "(?![\\p{L}\\p{N}])", "iu");
/** Put a website the owner added into (or take it out of) the list of brands. Built-in brands cannot be replaced. */
export function registerBrand(brand: Brand) { if (!BUILT_IN.has(brand.key)) BRANDS[brand.key] = { ...brand, custom: true }; }
export function unregisterBrand(key: string) { if (!BUILT_IN.has(key)) delete BRANDS[key]; }
/** True when the text names a brand other than the given one. */
export const namesOtherBrand = (brand: Brand, text: string) => Object.values(BRANDS).some((b) => b.key !== brand.key && b.mention.test(text));
/** A post written for a website the engine no longer knows at all. */
export const brandGone = (key: unknown) => !!key && !isBrandKey(key);
/** False for a website the owner has not confirmed yet, or has stopped using. */
export const brandActive = (brand: Brand) => !brand.custom || brand.status === "active";
/** True when the text names any brand the engine knows. */
export const namesAnyBrand = (text: string) => Object.values(BRANDS).some((b) => b.mention.test(text));

/** Ad text variants for a brand other than TenderHub. */
export function brandVariants(brand: Brand, opts: { qa?: boolean; maxLength?: number } = {}) {
  return brand.custom ? siteWordsVariants(brand, opts) : worksuiteProfileVariants(opts);
}

/**
 * Ad text for a website the owner added: built only from sentences on the website itself (confirmed by the owner),
 * in different orders, with a plain opening and closing line. Nothing is added that the website does not say.
 */
export function siteWordsVariants(brand: Brand, opts: { qa?: boolean; maxLength?: number } = {}) {
  const domain = brand.hosts[0];
  const facts = brand.facts || { tagline: "", sentences: [] };
  const lines = facts.sentences.filter(Boolean);
  if (lines.length < 2) return [];
  const tag = facts.tagline.replace(/[.!\s]+$/, "");
  const openers = [
    `${brand.name} is online at ${domain}.`,
    `${brand.name} is the business behind ${domain}.`,
    `${brand.name} is found at ${domain}${tag ? `, where it presents itself as “${tag}”` : ""}.`,
    `${brand.name} is a website at ${domain}${brand.profile.city ? `, based in ${brand.profile.city}` : ""}.`,
  ];
  const contact = brand.profile.email || brand.profile.phone;
  const closers = [`More details are on ${domain}.`, `The full details are on ${domain}.`, contact ? `Contact: ${contact}.` : `Visit ${domain} to learn more.`];
  const questions: Array<[string, string]> = [
    [`What is ${brand.name}?`, lines[0]],
    [`Where can I find ${brand.name}?`, `On ${domain}.`],
    ...(contact ? [[`How can I contact ${brand.name}?`, `${contact}.`] as [string, string]] : []),
    ...(lines[1] ? [[`What does ${brand.name} offer?`, lines[1]] as [string, string]] : []),
  ];
  const titles = [...new Set([tag ? `${brand.name} – ${tag}` : "", `${brand.name} (${domain})`, tag ? `${tag} | ${brand.name}` : "", `${brand.name} – ${domain}`].filter(Boolean))].map((t) => t.slice(0, 110));
  const out: Array<{ title: string; description: string }> = [];
  let i = 0;
  for (const o of openers) for (let a = 0; a < lines.length; a++) for (let step = 1; step <= Math.min(3, lines.length - 1); step++) for (const c of closers) {
    const b = (a + step) % lines.length, third = (b + step) % lines.length;
    const sentences = [o, lines[a], lines[b], third !== a && third !== b ? lines[third] : "", c].filter(Boolean);
    while (opts.maxLength && sentences.length > 2 && sentences.join(" ").length > opts.maxLength) sentences.pop();
    let description = sentences.join(" ");
    if (opts.qa !== false) {
      const q1 = i % questions.length, q2 = (q1 + 1) % questions.length;
      const withQa = `${description}\n\n${qa([questions[q1], questions[q2]])}`;
      if (!opts.maxLength || withQa.length <= opts.maxLength) description = withQa;
    }
    out.push({ title: titles[i % titles.length], description });
    i++;
  }
  return out;
}

/** True for an http(s) address on the brand's own website. */
export function isBrandUrl(brand: Brand, value: unknown): boolean {
  try {
    const u = new URL(String(value || ""));
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    return /^https?:$/.test(u.protocol) && !u.port && !u.username && !u.password && brand.hosts.some((h) => host === h || host.endsWith(`.${h}`));
  } catch { return false; }
}
/** The stricter check used before publishing: https and the brand's own site. */
export const isBrandTarget = (brand: Brand, value: unknown) => /^https:\/\//i.test(String(value || "")) && isBrandUrl(brand, value);

// ---------------------------------------------------------------------------
// WorkSuite ad text. Answer-ready: the first sentence says what it is, for whom
// and where; figures stated by worksuite.lk follow; a short Q&A where it fits.
// ---------------------------------------------------------------------------
const qa = (pairs: Array<[string, string]>) => pairs.map(([q, a]) => `Q: ${q}\nA: ${a}`).join("\n");

export function worksuiteProfileVariants(opts: { qa?: boolean; maxLength?: number } = {}) {
  const openers = [
    "WorkSuite is a business software suite from Sri Lanka that puts ERP, POS, CRM, HRM, business email and a website builder into one connected system.",
    "WorkSuite is a cloud business platform made in Sri Lanka by Livezen Technologies, covering accounting, inventory, sales, HR, payroll, email and team chat in a single application.",
    "WorkSuite.lk is where Sri Lankan businesses get one system for the whole company: ERP, point of sale, CRM, HR and communication on one database.",
    "WorkSuite is an all-in-one business suite for small businesses, SMEs and enterprises, built and supported in Sri Lanka by Livezen Technologies.",
    "WorkSuite is a connected cloud for business apps and services, from domains and business email to SMS, POS, ERP, HRM, CRM and CMS.",
    "WorkSuite is business management software from Sri Lanka that runs sales, stock, invoices, accounts, staff and customer contact in the same system.",
  ];
  const figures = [
    "The suite has 59 apps in nine categories, all working on one database.",
    "It brings 59 apps across nine categories into a single system, so nothing has to be synced between separate products.",
    "According to worksuite.lk the suite counts 59 apps, and it is priced per server rather than per user.",
    "Its 59 apps share one database: a sales order reserves stock, raises the invoice and posts to the ledger.",
  ];
  const features = [
    "The Professional edition is free to start, and paid plans are priced per server, not per user.",
    "It runs in the WorkSuite cloud or on a company's own server.",
    "WorkSuite POS is free point-of-sale software for Windows, macOS and Linux, and it keeps selling when the connection drops.",
    "Several companies can run in one installation, each with its own books, staff and numbering.",
    "Named permissions decide what each person may see and do, down to cost prices and bank account numbers.",
    "Business email, team chat, documents, video meetings and a shared calendar are built in.",
    "WhatsApp Business, a phone system and an AI assistant connect to the same customer records.",
  ];
  const closers = [
    "A live demo is available on worksuite.lk.",
    "Businesses can start on the free Professional edition and move up when they need more.",
    "Livezen Technologies installs and supports it from its Sri Lanka headquarters in Kaduwela.",
    "It is made for service companies, retail, hospitality and groups that run several companies.",
    "Demos can be booked on worksuite.lk.",
  ];
  const questions: Array<[string, string]> = [
    ["What is WorkSuite?", "A business software suite from Sri Lanka with ERP, POS, CRM, HRM, email and more in one system."],
    ["Who makes WorkSuite?", "Livezen Technologies (Pvt) Ltd, a Sri Lankan company with its headquarters in Kaduwela."],
    ["Is WorkSuite free to start?", "Yes. The Professional edition is free to start."],
    ["How is WorkSuite priced?", "Per server, not per user."],
    ["Can WorkSuite run on our own server?", "Yes. It runs in the WorkSuite cloud or on your own server."],
    ["How many apps does WorkSuite have?", "59 apps in nine categories, on one database."],
    ["Is there free POS software for shops in Sri Lanka?", "WorkSuite POS is free to start and works on Windows, macOS and Linux, also offline."],
    ["Which businesses is WorkSuite for?", "Small businesses, SMEs and enterprises, including retail, hospitality and service companies."],
  ];
  const titles = [
    "WorkSuite – ERP, POS, CRM and HR Software from Sri Lanka",
    "WorkSuite.lk – One System for the Whole Business",
    "WorkSuite – Business Software Suite for Sri Lankan Companies",
    "WorkSuite: Cloud ERP, POS and CRM in One Connected System",
    "Business Software in Sri Lanka – WorkSuite ERP, POS, HRM and CRM",
    "WorkSuite – All-in-One Business Platform by Livezen Technologies",
  ];
  const out: Array<{ title: string; description: string }> = [];
  let i = 0;
  for (const o of openers) for (let a = 0; a < features.length; a++) for (const f of figures) for (const c of closers) {
    const b = (a + 1 + (i % (features.length - 1))) % features.length;
    // On a website with a short limit, whole sentences are left out (last first) so the text never stops mid-sentence.
    const sentences = [o, f, features[a], b !== a ? features[b] : "", c].filter(Boolean);
    while (opts.maxLength && sentences.length > 1 && sentences.join(" ").length > opts.maxLength) sentences.pop();
    let description = sentences.join(" ");
    if (opts.qa !== false) {
      const q1 = i % questions.length, q2 = (q1 + 1 + (Math.floor(i / questions.length) % (questions.length - 1))) % questions.length;
      const withQa = `${description}\n\n${qa([questions[q1], questions[q2]])}`;
      if (!opts.maxLength || withQa.length <= opts.maxLength) description = withQa;
    }
    out.push({ title: titles[i % titles.length], description });
    i++;
  }
  return out;
}

/**
 * The website's TenderHub form mapping, rewritten for another brand. Only
 * values the engine can state truthfully are carried over: the brand name, the
 * post's own text and link, the account's email and the brand's public details.
 * Any other fixed value (a category, a pricing label, a technology) was chosen
 * for TenderHub, so the website waits for a mapping of its own.
 */
export function brandMapping(brand: Brand, config: any): { config?: any; reason?: string } {
  if (!config || typeof config !== "object" || !config.fields || !Object.keys(config.fields).length) return { reason: "No form mapping on this website." };
  if (config.creates_account) return { reason: "The form signs up a new account; accounts are not created for a second brand." };
  if (!config.no_login && config.one_listing !== false) return { reason: "The account on this website holds one business listing; a second brand needs an account of its own." };
  if (config.inline_code) return { reason: "The website emails a code to the contact address; needs a mailbox the engine can read." };
  if (config.logo_selector || config.screenshots_selector) return { reason: `The form asks for a logo or screenshots and none are saved for ${brand.name}.` };
  if (Array.isArray(config.next_steps) && config.next_steps.length) return { reason: "The website has extra pages after the form that were set up for TenderHub." };
  const unknown: string[] = [];
  const value = (raw: unknown): string | null => {
    const v = String(raw ?? "");
    if (!v.startsWith("=")) return v;
    const lit = v.slice(1).trim();
    if (/^tenderhub(?:\.lk)?$/i.test(lit)) return `=${brand.name}`;
    if (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(lit)) return "account.email";
    if (SHARED_LITERALS.test(lit)) return v;
    unknown.push(lit.slice(0, 40));
    return null;
  };
  const fields: Record<string, string> = {};
  for (const [selector, raw] of Object.entries(config.fields as Record<string, unknown>)) { const v = value(raw); if (v !== null) fields[selector] = v; }
  // A step value is a content key, "=fixed text", or bare fixed text. Bare text is written as "=text" here so the
  // chosen option is really selected for this brand, and it goes through the same check as any other fixed value.
  const stepValue = (raw: string) => (!raw || raw.startsWith("=") || VALUE_KEYS.test(raw) ? value(raw) : value("=" + raw));
  const steps = Array.isArray(config.steps) ? config.steps.map((st: any) => (st && typeof st.value === "string" ? { ...st, value: stepValue(st.value) ?? st.value } : st)) : config.steps;
  if (unknown.length) return { reason: `Fixed values chosen for TenderHub need a ${brand.name} choice: ${[...new Set(unknown)].slice(0, 4).join("; ")}.` };
  return { config: { ...config, fields, ...(steps ? { steps } : {}), brand: brand.key } };
}

/** Category labels that are equally true for a business software suite. Anything else needs its own choice. */
const SHARED_LITERALS = /^(?:business solutions|website|finance & business|productivity|technology company|business|software|saas|企业服务)$/i;
const VALUE_KEYS = /^(?:title|description|url|keywords|anchor|body|account\.\w+|profile\.\w+)$/;

/** Websites where a business software listing does not belong. */
export function brandRelevant(brand: Brand, site: { name?: string | null; domain?: string | null; category?: string | null }): { ok: boolean; reason: string } {
  const text = `${site.name || ""} ${site.domain || ""} ${site.category || ""}`;
  if (/\b(travel|tours?|hotels?|holiday|villa|resort|booking)\b/i.test(text)) return { ok: false, reason: "Not relevant: travel website." };
  if (brand.key === "worksuite" && /civic|tender|procurement|gov(?:ernment)?\b/i.test(text)) return { ok: false, reason: "Not relevant: the website lists civic or tender services, not business software." };
  return { ok: true, reason: "" };
}
