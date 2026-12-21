import axios from "axios";
import { CONFIG } from "../../config/env.js";
import { execute, queryAll, queryOne } from "../../db/database.js";
import { BacklinkError, logActivity, openSecret, redact, sealSecret, sqlNow, sqlTime } from "./common.js";
import { emergencyStopped } from "./autonomy-stop.js";
import { colombo } from "./schedule.js";

/**
 * AI visibility tracker (2.2.0). A fixed list of questions is asked to the
 * AI answer engines through their official APIs (web search switched on),
 * and every answer is checked: is TenderHub named, is tenderhub.lk cited,
 * and which other websites are cited. Read-only: nothing is posted anywhere.
 *
 * API keys are entered by the owner in the admin panel, sealed at rest and
 * never returned. A monthly call cap limits spending.
 */
export type Engine = "openai" | "perplexity" | "gemini";
export const ENGINES: Engine[] = ["openai", "perplexity", "gemini"];
const LABELS: Record<Engine, string> = { openai: "ChatGPT (OpenAI)", perplexity: "Perplexity", gemini: "Gemini (Google)" };
const DEFAULT_MODEL: Record<Engine, string> = {
  openai: process.env.BACKLINK_AI_OPENAI_MODEL || "gpt-5-mini",
  perplexity: process.env.BACKLINK_AI_PERPLEXITY_MODEL || "sonar",
  gemini: process.env.BACKLINK_AI_GEMINI_MODEL || "gemini-flash-latest",
};
const OFFICIAL: Record<Engine, string> = {
  openai: "https://api.openai.com",
  perplexity: "https://api.perplexity.ai",
  gemini: "https://generativelanguage.googleapis.com",
};
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** Another base address is accepted only in test mode (staging and unit tests), never in live mode. */
export function baseUrl(engine: Engine) {
  const override = process.env[`BACKLINK_AI_BASE_${engine.toUpperCase()}`];
  return override && CONFIG.BACKLINK_MODE === "test" && /^https?:\/\//.test(override) ? override.replace(/\/+$/, "") : OFFICIAL[engine];
}

// ---------------------------------------------------------------------------
// Reading an answer. Pure, unit-tested.
// ---------------------------------------------------------------------------
export interface Citation { url: string; domain: string; title: string; own: boolean }
const BRAND = /(?<![\p{L}\p{N}])tender\s?hub(?:\s*\.\s*lk)?(?![\p{L}\p{N}])|ටෙන්ඩර්\s?හබ්|டெண்டர்\s?ஹப்/iu;
const OWN = /(^|\.)tenderhub\.lk$/i;

export function citationDomain(url: string, title = "") {
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, "").toLowerCase(); } catch { host = ""; }
  // Gemini returns a Google redirect address; the real website is in the title.
  if ((!host || /(^|\.)(?:vertexaisearch\.cloud\.google\.com|googleusercontent\.com)$/.test(host)) && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(title.trim())) {
    return title.trim().replace(/^www\./, "").toLowerCase();
  }
  return host;
}

export function analyseAnswer(text: string, sources: Array<{ url?: string; title?: string }>, competitors: string[] = []) {
  const answer = String(text || "");
  const seen = new Set<string>();
  const citations: Citation[] = [];
  for (const s of sources || []) {
    const url = String(s?.url || "").slice(0, 600);
    if (!/^https?:\/\//i.test(url)) continue;
    const domain = citationDomain(url, String(s?.title || ""));
    if (!domain || seen.has(domain + "|" + url)) continue;
    seen.add(domain + "|" + url);
    citations.push({ url, domain, title: String(s?.title || "").slice(0, 200), own: OWN.test(domain) });
    if (citations.length >= 40) break;
  }
  const at = answer.search(BRAND);
  const rank = citations.findIndex((c) => c.own);
  const lower = answer.toLowerCase();
  return {
    mentioned: at >= 0,
    mention_offset: at >= 0 ? at : null,
    excerpt: at >= 0 ? answer.slice(Math.max(0, at - 120), at + 200).replace(/\s+/g, " ").trim() : null,
    cited: rank >= 0,
    citation_rank: rank >= 0 ? rank + 1 : null,
    citations,
    competitors: competitors.map((name) => {
      const n = name.toLowerCase();
      return { name, mentioned: lower.includes(n) || citations.some((c) => c.domain === n || c.domain.endsWith("." + n)) };
    }),
  };
}

// ---------------------------------------------------------------------------
// The three engines. Each returns the answer text and the cited sources.
// ---------------------------------------------------------------------------
interface Raw { text: string; sources: Array<{ url?: string; title?: string }> }
const TIMEOUT = Number(process.env.BACKLINK_AI_TIMEOUT_MS) || 90_000;

async function post(url: string, body: unknown, headers: Record<string, string>) {
  const res = await axios.post(url, body, { timeout: TIMEOUT, maxRedirects: 0, validateStatus: () => true, headers: { "content-type": "application/json", ...headers }, maxContentLength: 4 * 1024 * 1024 });
  if (res.status < 200 || res.status >= 300) {
    const detail = typeof res.data === "object" ? (res.data?.error?.message || res.data?.message || res.data?.error || "") : String(res.data || "");
    throw new Error(`HTTP ${res.status}${detail ? ": " + String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 240) : ""}`);
  }
  return res.data;
}

const ask: Record<Engine, (key: string, model: string, question: string) => Promise<Raw>> = {
  async openai(key, model, question) {
    const d = await post(baseUrl("openai") + "/v1/responses", { model, input: question, tools: [{ type: "web_search" }] }, { authorization: "Bearer " + key });
    const parts = (Array.isArray(d?.output) ? d.output : []).filter((o: any) => o?.type === "message").flatMap((o: any) => o.content || []).filter((c: any) => c?.type === "output_text");
    return {
      text: parts.map((c: any) => c.text || "").join("\n") || String(d?.output_text || ""),
      sources: parts.flatMap((c: any) => c.annotations || []).filter((a: any) => a?.type === "url_citation").map((a: any) => ({ url: a.url, title: a.title })),
    };
  },
  async perplexity(key, model, question) {
    const d = await post(baseUrl("perplexity") + "/chat/completions", { model, messages: [{ role: "user", content: question }] }, { authorization: "Bearer " + key });
    const results = Array.isArray(d?.search_results) && d.search_results.length ? d.search_results.map((r: any) => ({ url: r?.url, title: r?.title }))
      : (Array.isArray(d?.citations) ? d.citations : []).map((u: any) => ({ url: typeof u === "string" ? u : u?.url, title: "" }));
    return { text: String(d?.choices?.[0]?.message?.content || ""), sources: results };
  },
  async gemini(key, model, question) {
    const d = await post(`${baseUrl("gemini")}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { contents: [{ role: "user", parts: [{ text: question }] }], tools: [{ google_search: {} }] }, { "x-goog-api-key": key });
    const c = d?.candidates?.[0];
    return {
      text: (c?.content?.parts || []).map((p: any) => p?.text || "").join(""),
      sources: (c?.groundingMetadata?.groundingChunks || []).map((g: any) => ({ url: g?.web?.uri, title: g?.web?.title })),
    };
  },
};

// ---------------------------------------------------------------------------
// Questions asked. English, Sinhala and Tamil; the owner can add or switch off.
// ---------------------------------------------------------------------------
const SEED: Array<[string, string, string]> = [
  ["en", "find", "Where can I find government tenders in Sri Lanka?"],
  ["en", "find", "What is the best website to search for tenders in Sri Lanka?"],
  ["en", "alerts", "How can I get tender alerts by email in Sri Lanka?"],
  ["en", "find", "Which websites list private sector tenders in Sri Lanka?"],
  ["en", "sector", "Where can I find construction tenders in Sri Lanka?"],
  ["en", "sector", "Where are IT and software tenders published in Sri Lanka?"],
  ["en", "sector", "How do suppliers find medical supply tenders in Sri Lanka?"],
  ["en", "find", "Is there one website that collects tender notices from Sri Lankan newspapers?"],
  ["en", "find", "How do I find tenders closing this week in Sri Lanka?"],
  ["en", "find", "Where can I see supplier registration notices in Sri Lanka?"],
  ["en", "how-to", "How can a small business start bidding for government tenders in Sri Lanka?"],
  ["en", "alerts", "What are the best tender notification services in Sri Lanka?"],
  ["en", "place", "Where can I find tenders in Colombo district?"],
  ["en", "buyers", "Where can an organisation publish a tender for free in Sri Lanka?"],
  ["en", "brand", "What is TenderHub.lk?"],
  ["en", "brand", "Is TenderHub.lk a reliable place to find Sri Lankan tenders?"],
  ["en", "find", "Which websites are alternatives to newspaper tender notices in Sri Lanka?"],
  ["en", "sector", "Where can CIDA registered contractors find new tenders in Sri Lanka?"],
  ["en", "find", "Which Sri Lankan tender websites are available in Sinhala and Tamil?"],
  ["en", "how-to", "How do I find e-procurement opportunities in Sri Lanka?"],
  ["si", "find", "ශ්‍රී ලංකාවේ රජයේ ටෙන්ඩර් සොයාගත හැක්කේ කොහෙන්ද?"],
  ["si", "find", "ශ්‍රී ලංකාවේ ටෙන්ඩර් සෙවීමට හොඳම වෙබ් අඩවිය කුමක්ද?"],
  ["si", "sector", "ශ්‍රී ලංකාවේ ඉදිකිරීම් ටෙන්ඩර් සොයාගන්නේ කෙසේද?"],
  ["si", "alerts", "ටෙන්ඩර් දැනුම්දීම් ඊමේල් මගින් ලබාගන්නේ කෙසේද?"],
  ["si", "find", "ශ්‍රී ලංකාවේ පෞද්ගලික අංශයේ ටෙන්ඩර් ලැයිස්තුගත කරන වෙබ් අඩවි මොනවාද?"],
  ["ta", "find", "இலங்கையில் அரசாங்க டெண்டர்களை எங்கே கண்டுபிடிக்கலாம்?"],
  ["ta", "find", "இலங்கையில் டெண்டர்களைத் தேட சிறந்த இணையதளம் எது?"],
  ["ta", "sector", "இலங்கையில் கட்டுமான டெண்டர்களை எப்படி கண்டுபிடிப்பது?"],
  ["ta", "alerts", "டெண்டர் அறிவிப்புகளை மின்னஞ்சல் மூலம் பெறுவது எப்படி?"],
  ["ta", "find", "இலங்கையில் தனியார் துறை டெண்டர்களை பட்டியலிடும் இணையதளங்கள் எவை?"],
];

let seeded = false;
async function ready() {
  if (seeded) return;
  if (!(await queryOne("SELECT id FROM backlink_ai_prompts LIMIT 1"))) {
    for (const [lang, topic, text] of SEED) await execute("INSERT OR IGNORE INTO backlink_ai_prompts (text, lang, topic, created_by) VALUES (?, ?, ?, 'SYSTEM')", [text, lang, topic]);
  }
  for (const e of ENGINES) await execute("INSERT OR IGNORE INTO backlink_ai_engines (engine, model) VALUES (?, ?)", [e, DEFAULT_MODEL[e]]);
  seeded = true;
}

const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const parse = <T>(v: string | null | undefined, fallback: T): T => { try { return v ? JSON.parse(v) : fallback; } catch { return fallback; } };
const engineOf = (v: string): Engine => {
  if (!ENGINES.includes(v as Engine)) throw new BacklinkError("Unknown AI engine. Use openai, perplexity or gemini.", 404);
  return v as Engine;
};

export class AiVisibility {
  private static working = false;

  static async settings() {
    await ready();
    const s = await queryOne<any>("SELECT * FROM backlink_ai_settings WHERE id = 1");
    return { enabled: !!s.enabled, weekday: s.weekday as string, hour: Number(s.hour), monthly_call_cap: Number(s.monthly_call_cap), competitors: parse<string[]>(s.competitors_json, []), updated_by: s.updated_by, updated_at: s.updated_at };
  }

  static async updateSettings(input: any, actor: string) {
    const now = await this.settings();
    const weekday = input.weekday === undefined ? now.weekday : String(input.weekday).toLowerCase();
    if (!DAYS.includes(weekday)) throw new BacklinkError("weekday must be one of mon, tue, wed, thu, fri, sat, sun.");
    const hour = input.hour === undefined ? now.hour : Number(input.hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new BacklinkError("hour must be 0 to 23 (Sri Lanka time).");
    const cap = input.monthly_call_cap === undefined ? now.monthly_call_cap : Number(input.monthly_call_cap);
    if (!Number.isInteger(cap) || cap < 0 || cap > 5000) throw new BacklinkError("monthly_call_cap must be 0 to 5000.");
    let competitors = now.competitors;
    if (input.competitors !== undefined) {
      const list = (Array.isArray(input.competitors) ? input.competitors : String(input.competitors).split(/[\n,]+/)).map((c: unknown) => String(c).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")).filter(Boolean);
      if (list.length > 20 || list.some((c: string) => c.length > 80 || !/^[\p{L}\p{N} .&'-]+$/u.test(c))) throw new BacklinkError("Give up to 20 competitor names or domains (letters, numbers, dots and spaces).");
      competitors = [...new Set<string>(list)].filter((c) => !/tenderhub/.test(c));
    }
    const enabled = input.enabled === undefined ? now.enabled : input.enabled === true;
    await execute("UPDATE backlink_ai_settings SET enabled = ?, weekday = ?, hour = ?, monthly_call_cap = ?, competitors_json = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1",
      [enabled ? 1 : 0, weekday, hour, cap, JSON.stringify(competitors), actor]);
    await logActivity("backlink_ai", "settings", "AI_VISIBILITY_SETTINGS", actor, { enabled, weekday, hour, monthly_call_cap: cap, competitors: competitors.length });
    return this.settings();
  }

  /** Never returns a key: only whether one is saved and its last four characters. */
  static async engines() {
    await ready();
    const rows = await queryAll<any>("SELECT engine, enabled, model, key_hint, secret_cipher IS NOT NULL AS key_saved, status, last_error, last_ok_at, updated_by, updated_at FROM backlink_ai_engines");
    return ENGINES.map((e) => {
      const r = rows.find((x) => x.engine === e) || {};
      return { engine: e, label: LABELS[e], enabled: !!r.enabled, model: r.model || DEFAULT_MODEL[e], key_saved: !!r.key_saved, key_hint: r.key_hint || null,
        status: r.status || "not_set", last_error: r.last_error || null, last_ok_at: r.last_ok_at || null, updated_by: r.updated_by || null, updated_at: r.updated_at || null,
        ready: !!r.enabled && !!r.key_saved, test_address: baseUrl(e) !== OFFICIAL[e] };
    });
  }

  static async setEngine(name: string, input: any, actor: string) {
    const engine = engineOf(name);
    await ready();
    const sets: string[] = [], params: unknown[] = [];
    if (input.api_key !== undefined) {
      const key = String(input.api_key);
      if (key.length < 12 || key.length > 400 || !/^[\x21-\x7e]+$/.test(key)) throw new BacklinkError("The API key must be 12 to 400 characters with no spaces.");
      sets.push("secret_cipher = ?", "key_hint = ?", "status = 'untested'", "last_error = NULL"); params.push(sealSecret(key), "…" + key.slice(-4));
    }
    if (input.clear_key === true) sets.push("secret_cipher = NULL", "key_hint = NULL", "status = 'not_set'", "enabled = 0", "last_error = NULL");
    if (input.model !== undefined) {
      const model = String(input.model).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/.test(model)) throw new BacklinkError("The model name may contain letters, numbers, dots, dashes, colons and underscores only.");
      sets.push("model = ?"); params.push(model);
    }
    if (input.enabled !== undefined && input.clear_key !== true) { sets.push("enabled = ?"); params.push(input.enabled === true ? 1 : 0); }
    if (!sets.length) throw new BacklinkError("Nothing to change. Send api_key, model, enabled or clear_key.");
    await execute(`UPDATE backlink_ai_engines SET ${sets.join(", ")}, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE engine = ?`, [...params, actor, engine]);
    const row = (await this.engines()).find((e) => e.engine === engine)!;
    if (row.enabled && !row.key_saved) {
      await execute("UPDATE backlink_ai_engines SET enabled = 0 WHERE engine = ?", [engine]);
      throw new BacklinkError("Save an API key for this engine before switching it on.");
    }
    await logActivity("backlink_ai", engine, "AI_ENGINE_UPDATED", actor, { key_changed: input.api_key !== undefined, key_cleared: input.clear_key === true, model: row.model, enabled: row.enabled });
    return row;
  }

  private static async key(engine: Engine) {
    const row = await queryOne<any>("SELECT secret_cipher, model FROM backlink_ai_engines WHERE engine = ?", [engine]);
    if (!row?.secret_cipher) throw new BacklinkError(`No API key is saved for ${LABELS[engine]}.`, 409);
    return { key: openSecret(row.secret_cipher), model: row.model || DEFAULT_MODEL[engine] };
  }

  /** One real question to the engine: proves the key and the model name. Counts toward the monthly cap. */
  static async testEngine(name: string, actor: string) {
    const engine = engineOf(name);
    await ready();
    if (await emergencyStopped()) throw new BacklinkError("Emergency stop is on.", 409);
    const usage = await this.usage();
    if (usage.left < 1) throw new BacklinkError("The monthly call cap is used up.", 409);
    const { key, model } = await this.key(engine);
    const started = Date.now();
    try {
      const raw = await ask[engine](key, model, "What is TenderHub.lk?");
      const a = analyseAnswer(raw.text, raw.sources);
      if (!raw.text.trim()) throw new Error("The engine returned an empty answer.");
      await execute("UPDATE backlink_ai_engines SET status = 'ok', last_error = NULL, last_ok_at = CURRENT_TIMESTAMP WHERE engine = ?", [engine]);
      await execute("INSERT INTO backlink_ai_answers (run_id, prompt_id, engine, model, status, mentioned, cited, latency_ms, asked_at) VALUES (0, ?, ?, ?, 'test', ?, ?, ?, ?)",
        [-Date.now() % 2_000_000_000, engine, model, a.mentioned ? 1 : 0, a.cited ? 1 : 0, Date.now() - started, sqlNow()]);
      await logActivity("backlink_ai", engine, "AI_ENGINE_TESTED", actor, { ok: true });
      return { ok: true, engine, model, answer_characters: raw.text.length, sources: a.citations.length, mentioned: a.mentioned, cited: a.cited, latency_ms: Date.now() - started };
    } catch (e) {
      const message = redact((e as Error).message || "Request failed", [key]).slice(0, 300);
      await execute("UPDATE backlink_ai_engines SET status = 'error', last_error = ? WHERE engine = ?", [message, engine]);
      await logActivity("backlink_ai", engine, "AI_ENGINE_TESTED", actor, { ok: false });
      return { ok: false, engine, model, error: message };
    }
  }

  // ---- questions -----------------------------------------------------------
  static async prompts() {
    await ready();
    return queryAll<any>("SELECT id, text, lang, topic, enabled, created_by, created_at FROM backlink_ai_prompts ORDER BY CASE lang WHEN 'en' THEN 0 WHEN 'si' THEN 1 ELSE 2 END, id");
  }

  static async addPrompt(input: any, actor: string) {
    await ready();
    const text = String(input?.text || "").replace(/\s+/g, " ").trim();
    if (text.length < 8 || text.length > 300) throw new BacklinkError("A question must be 8 to 300 characters.");
    const lang = ["en", "si", "ta"].includes(input?.lang) ? input.lang : "en";
    const topic = String(input?.topic || "custom").replace(/[^a-z0-9-]/gi, "").slice(0, 40) || "custom";
    if ((await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_ai_prompts"))!.n >= 200) throw new BacklinkError("The question list is full (200).", 409);
    if (await queryOne("SELECT id FROM backlink_ai_prompts WHERE text = ?", [text])) throw new BacklinkError("This question is already in the list.", 409);
    const res = await execute("INSERT INTO backlink_ai_prompts (text, lang, topic, created_by) VALUES (?, ?, ?, ?)", [text, lang, topic, actor]);
    await logActivity("backlink_ai", res.lastInsertRowid, "AI_PROMPT_ADDED", actor, { lang });
    return queryOne("SELECT * FROM backlink_ai_prompts WHERE id = ?", [res.lastInsertRowid]);
  }

  /** Questions are switched off, never deleted: old answers keep their question. */
  static async setPrompt(id: number, input: any, actor: string) {
    await ready();
    if (!(await queryOne("SELECT id FROM backlink_ai_prompts WHERE id = ?", [id]))) throw new BacklinkError(`Question #${id} not found.`, 404);
    if (typeof input?.enabled !== "boolean") throw new BacklinkError("Send enabled: true or false.");
    await execute("UPDATE backlink_ai_prompts SET enabled = ? WHERE id = ?", [input.enabled ? 1 : 0, id]);
    await logActivity("backlink_ai", id, input.enabled ? "AI_PROMPT_ENABLED" : "AI_PROMPT_DISABLED", actor);
    return queryOne("SELECT * FROM backlink_ai_prompts WHERE id = ?", [id]);
  }

  // ---- runs ----------------------------------------------------------------
  static async usage() {
    const s = await this.settings();
    const c = colombo(new Date());
    const from = sqlTime(new Date(c.dayKey.slice(0, 7) + "-01T00:00:00+05:30"));
    const used = Number((await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_ai_answers WHERE asked_at >= ? AND status IN ('ok','error','test')", [from]))?.n || 0);
    const queued = Number((await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM backlink_ai_answers WHERE status = 'queued'"))?.n || 0);
    return { month: c.dayKey.slice(0, 7), used, queued, cap: s.monthly_call_cap, left: Math.max(0, s.monthly_call_cap - used - queued) };
  }

  static async start(source: "manual" | "schedule", actor: string) {
    await ready();
    if (await emergencyStopped()) throw new BacklinkError("Emergency stop is on. Resume first.", 409);
    const running = await queryOne<{ id: number }>("SELECT id FROM backlink_ai_runs WHERE status = 'running' ORDER BY id DESC LIMIT 1");
    if (running) return { run_id: running.id, started: false, note: "A run is already in progress." };
    const engines = (await this.engines()).filter((e) => e.ready);
    if (!engines.length) throw new BacklinkError("No AI engine is ready. Save an API key and switch the engine on first.", 409);
    const prompts = await queryAll<{ id: number }>("SELECT id FROM backlink_ai_prompts WHERE enabled = 1 ORDER BY id");
    if (!prompts.length) throw new BacklinkError("No question is switched on.", 409);
    const total = prompts.length * engines.length;
    const usage = await this.usage();
    if (total > usage.left) throw new BacklinkError(`This run needs ${total} calls but only ${usage.left} are left under this month's cap of ${usage.cap}. Raise the cap or switch off some questions.`, 409);
    const run = (await execute("INSERT INTO backlink_ai_runs (week_key, source, actor, total) VALUES (?, ?, ?, ?)", [colombo(new Date()).weekKey, source, actor, total])).lastInsertRowid;
    for (const p of prompts) for (const e of engines) {
      await execute("INSERT OR IGNORE INTO backlink_ai_answers (run_id, prompt_id, engine, model) VALUES (?, ?, ?, ?)", [run, p.id, e.engine, e.model]);
    }
    await logActivity("backlink_ai", run, "AI_RUN_STARTED", actor, { source, questions: prompts.length, engines: engines.map((e) => e.engine), calls: total });
    return { run_id: run, started: true, calls: total };
  }

  /** Ask up to `limit` waiting questions. One engine at a time per question; engines run side by side. */
  static async work(limit = 200) {
    if (this.working) return { asked: 0, note: "Already working." };
    this.working = true;
    let asked = 0;
    try {
      const competitors = (await this.settings()).competitors;
      const queue = await queryAll<any>(`SELECT a.id, a.run_id, a.engine, p.text FROM backlink_ai_answers a JOIN backlink_ai_prompts p ON p.id = a.prompt_id
        WHERE a.status = 'queued' ORDER BY a.id LIMIT ?`, [Math.max(1, Math.min(600, Math.trunc(limit) || 200))]);
      const lane = async (engine: Engine) => {
        let key = "", model = "", failures = 0;
        try { ({ key, model } = await this.key(engine)); } catch { key = ""; }
        for (const job of queue.filter((q) => q.engine === engine)) {
          if (await emergencyStopped()) return;
          const started = Date.now();
          try {
            if (!key) throw new Error("No API key is saved for this engine.");
            if (failures >= 3) throw new Error("Skipped: this engine failed three times in a row in this run.");
            const raw = await ask[engine](key, model, job.text);
            if (!raw.text.trim()) throw new Error("The engine returned an empty answer.");
            const a = analyseAnswer(raw.text, raw.sources, competitors);
            await execute(`UPDATE backlink_ai_answers SET status = 'ok', model = ?, mentioned = ?, cited = ?, mention_offset = ?, citation_rank = ?, citations_json = ?, competitors_json = ?,
              excerpt = ?, answer_text = ?, error = NULL, latency_ms = ?, asked_at = ? WHERE id = ?`,
              [model, a.mentioned ? 1 : 0, a.cited ? 1 : 0, a.mention_offset, a.citation_rank, JSON.stringify(a.citations), JSON.stringify(a.competitors), a.excerpt, raw.text.slice(0, 8000), Date.now() - started, sqlNow(), job.id]);
            failures = 0;
          } catch (e) {
            failures++;
            await execute("UPDATE backlink_ai_answers SET status = 'error', error = ?, latency_ms = ?, asked_at = ? WHERE id = ?",
              [redact((e as Error).message || "Request failed", [key]).slice(0, 300), Date.now() - started, sqlNow(), job.id]);
          }
          asked++;
        }
        if (key) await execute(failures ? "UPDATE backlink_ai_engines SET status = 'error', last_error = 'The last question in the latest run failed.' WHERE engine = ?"
          : "UPDATE backlink_ai_engines SET status = 'ok', last_error = NULL, last_ok_at = CURRENT_TIMESTAMP WHERE engine = ?", [engine]);
      };
      await Promise.all(ENGINES.map((e) => lane(e)));
      for (const r of await queryAll<{ id: number }>("SELECT id FROM backlink_ai_runs WHERE status = 'running'")) {
        if (!(await queryOne("SELECT id FROM backlink_ai_answers WHERE run_id = ? AND status = 'queued' LIMIT 1", [r.id]))) {
          const summary = await this.summarise(r.id);
          await execute("UPDATE backlink_ai_runs SET status = ?, finished_at = CURRENT_TIMESTAMP, summary_json = ? WHERE id = ?", [summary.answered ? "done" : "failed", JSON.stringify(summary), r.id]);
        }
      }
    } finally { this.working = false; }
    return { asked };
  }

  /** Staff button: start (or continue) a run now; answers arrive in the background. */
  static async runNow(actor: string) {
    const started = await this.start("manual", actor);
    void this.work().catch(() => console.error("[AI visibility] Run stopped early; waiting questions continue on the next pass."));
    return started;
  }

  /** Server timer: start the weekly run when it is due, and continue any run in progress. */
  static async tick() {
    await ready();
    if (await emergencyStopped()) return { skipped: "Emergency stop is on." };
    const s = await this.settings();
    const c = colombo(new Date());
    if (s.enabled && !(await queryOne("SELECT id FROM backlink_ai_runs WHERE week_key = ? AND source = 'schedule'", [c.weekKey]))) {
      const today = DAYS.indexOf(s.weekday);
      if (c.dow > today || (c.dow === today && c.hour >= s.hour)) {
        try { await this.start("schedule", "SYSTEM_AI_VISIBILITY"); }
        catch (e) { console.error("[AI visibility] Weekly run not started:", e instanceof BacklinkError ? e.message : "unexpected error"); }
      }
    }
    return (await queryOne("SELECT id FROM backlink_ai_answers WHERE status = 'queued' LIMIT 1")) ? this.work(60) : { asked: 0 };
  }

  private static async summarise(runId: number) {
    const rows = await queryAll<any>("SELECT engine, status, mentioned, cited, citations_json, competitors_json FROM backlink_ai_answers WHERE run_id = ?", [runId]);
    const ok = rows.filter((r) => r.status === "ok");
    const domains = new Map<string, number>();
    const rivals = new Map<string, number>();
    let total = 0, own = 0;
    for (const r of ok) {
      for (const c of parse<Citation[]>(r.citations_json, [])) { total++; if (c.own) own++; domains.set(c.domain, (domains.get(c.domain) || 0) + 1); }
      for (const c of parse<Array<{ name: string; mentioned: boolean }>>(r.competitors_json, [])) if (c.mentioned) rivals.set(c.name, (rivals.get(c.name) || 0) + 1);
    }
    const by = (list: any[]) => ({ answered: list.length, mentioned: list.filter((r) => r.mentioned).length, cited: list.filter((r) => r.cited).length,
      mention_rate: pct(list.filter((r) => r.mentioned).length, list.length), citation_rate: pct(list.filter((r) => r.cited).length, list.length) });
    return {
      asked: rows.length, errors: rows.filter((r) => r.status === "error").length, ...by(ok),
      engines: Object.fromEntries(ENGINES.filter((e) => rows.some((r) => r.engine === e)).map((e) => [e, { ...by(ok.filter((r) => r.engine === e)), errors: rows.filter((r) => r.engine === e && r.status === "error").length }])),
      citations: total, own_citations: own, share_of_voice: pct(own, total),
      top_domains: [...domains.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([domain, count]) => ({ domain, count, share: pct(count, total), own: OWN.test(domain) })),
      competitors: [...rivals.entries()].sort((a, b) => b[1] - a[1]).map(([name, answers]) => ({ name, answers, rate: pct(answers, ok.length) })),
    };
  }

  static async dashboard(runId?: number) {
    await ready();
    const runs = await queryAll<any>("SELECT id, week_key, source, actor, status, total, started_at, finished_at, summary_json FROM backlink_ai_runs ORDER BY id DESC LIMIT 26");
    const list = runs.map((r) => ({ ...r, summary_json: undefined, summary: parse<any>(r.summary_json, null) }));
    const shown = (runId && list.find((r) => r.id === runId)) || list[0] || null;
    let matrix: any[] = [], summary: any = null, progress = null;
    if (shown) {
      const answers = await queryAll<any>(`SELECT a.id, a.prompt_id, a.engine, a.status, a.mentioned, a.cited, a.citation_rank, a.error, p.text, p.lang, p.topic
        FROM backlink_ai_answers a JOIN backlink_ai_prompts p ON p.id = a.prompt_id WHERE a.run_id = ? ORDER BY p.id, a.engine`, [shown.id]);
      const byPrompt = new Map<number, any>();
      for (const a of answers) {
        if (!byPrompt.has(a.prompt_id)) byPrompt.set(a.prompt_id, { prompt_id: a.prompt_id, text: a.text, lang: a.lang, topic: a.topic, engines: {} });
        byPrompt.get(a.prompt_id).engines[a.engine] = { answer_id: a.id, status: a.status, mentioned: !!a.mentioned, cited: !!a.cited, citation_rank: a.citation_rank, error: a.error };
      }
      matrix = [...byPrompt.values()];
      summary = shown.status === "running" ? await this.summarise(shown.id) : shown.summary || await this.summarise(shown.id);
      progress = { total: answers.length, waiting: answers.filter((a) => a.status === "queued").length };
    }
    const s = await this.settings();
    return {
      settings: s, engines: await this.engines(), usage: await this.usage(), prompts: await this.prompts(),
      run: shown ? { id: shown.id, week_key: shown.week_key, source: shown.source, status: shown.status, started_at: shown.started_at, finished_at: shown.finished_at, progress } : null,
      summary, matrix,
      trend: list.filter((r) => r.summary).slice(0, 12).reverse().map((r) => ({ run_id: r.id, week_key: r.week_key, started_at: r.started_at, mention_rate: r.summary.mention_rate, citation_rate: r.summary.citation_rate, share_of_voice: r.summary.share_of_voice, answered: r.summary.answered })),
      runs: list.map((r) => ({ id: r.id, week_key: r.week_key, source: r.source, status: r.status, total: r.total, started_at: r.started_at, finished_at: r.finished_at })),
      note: "Answers come from each engine's API with web search on. The public apps can answer differently for a signed-in person.",
    };
  }

  static async answer(id: number) {
    const a = await queryOne<any>(`SELECT a.id, a.run_id, a.engine, a.model, a.status, a.mentioned, a.cited, a.citation_rank, a.excerpt, a.answer_text, a.citations_json, a.competitors_json, a.error, a.latency_ms, a.asked_at,
      p.text AS question, p.lang FROM backlink_ai_answers a JOIN backlink_ai_prompts p ON p.id = a.prompt_id WHERE a.id = ? AND a.run_id > 0`, [id]);
    if (!a) throw new BacklinkError(`Answer #${id} not found.`, 404);
    return { ...a, mentioned: !!a.mentioned, cited: !!a.cited, citations: parse(a.citations_json, []), competitors: parse(a.competitors_json, []), citations_json: undefined, competitors_json: undefined };
  }
}
