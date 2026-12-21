// 2.2.0: brand mention tracker, answer-ready ad text and the AI visibility
// tracker. The AI engines are a local stand-in server: no real provider is
// called and no real key is used.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { brandSignals, anchorType, countBrand } = await import("../dist/services/backlinks/brand-mentions.js");
const { analyseAnswer, citationDomain } = await import("../dist/services/backlinks/ai-visibility.js");
const { answerReadiness } = await import("../dist/services/backlinks/content.js");

const SEAL = "s".repeat(40);

function runAsync(script, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tenderhub-insights-"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", `
      const assert=require('node:assert/strict');
      const {CONFIG}=require('./dist/config/env.js');
      CONFIG.DB_PATH=${JSON.stringify(path.join(dir, "engine.db"))};
      CONFIG.BACKLINK_CREDENTIAL_KEY=${JSON.stringify(SEAL)};
      CONFIG.POSTERS_DIR=${JSON.stringify(path.join(dir, "posters"))};
      const db=require('./dist/db/database.js');
      const reg=require('./dist/services/backlinks/registry.js');
      const cred=require('./dist/services/backlinks/credentials.js');
      const monitor=require('./dist/services/backlinks/monitor.js');
      const content=require('./dist/services/backlinks/content.js');
      const mentions=require('./dist/services/backlinks/brand-mentions.js');
      const ai=require('./dist/services/backlinks/ai-visibility.js');
      (async()=>{${script}})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e.message);process.exit(1)});
    `], { cwd: process.cwd(), env: { ...process.env, ...env } });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => { fs.rmSync(dir, { recursive: true, force: true }); resolve({ status, stderr }); });
  });
}

test("brand signals: name count, link text kind and business details are read from the visible text", () => {
  const page = "TenderHub.lk – Sri Lanka tenders. Call TenderHub on +94 77 712 0156 or visit 12 Galle Road, Colombo 03.";
  const s = brandSignals(page, "TenderHub.lk", true, { phone: "0777120156", address: "12 Galle Road", city: "Colombo" });
  assert.equal(s.mentions, 2); assert.equal(s.anchor_type, "brand"); assert.equal(s.branded_anchor, true);
  assert.deepEqual(s.nap, { name: true, phone: true, address: true, city: true, level: "full" });
  assert.match(s.context, /TenderHub/);
  const partial = brandSignals("TenderHub tender alerts in Kandy. Phone 011 2 345 678.", "click here", true, { phone: "0777120156", city: "Colombo" });
  assert.equal(partial.anchor_type, "generic"); assert.equal(partial.nap.phone, false); assert.equal(partial.nap.level, "name_only");
  const none = brandSignals("A page about tender hub services and thetenderhubs.", null, false, {});
  assert.equal(none.mentions, 0); assert.equal(none.name_variant, true); assert.equal(none.nap.level, "none"); assert.equal(none.nap.phone, null);
  assert.equal(countBrand("ටෙන්ඩර්හබ් සහ டெண்டர்ஹப் and TENDERHUB . LK"), 3);
  assert.equal(anchorType("https://www.tenderhub.lk/tenders", true), "url");
  assert.equal(anchorType("Sri Lanka tenders", true), "keyword");
  assert.equal(anchorType("Visit website ↗", true), "generic");
  assert.equal(anchorType("TenderHub.lk", true), "brand");
  assert.equal(anchorType("", true), "image");
  assert.equal(anchorType("TenderHub", false), "none");
});

test("AI answer reading: named, cited, source rank, Gemini redirect titles and competitors", () => {
  const a = analyseAnswer("You can use e-GP, or TenderHub.lk which lists tenders.", [
    { url: "https://www.other.lk/page", title: "Other" },
    { url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", title: "tenderhub.lk" },
    { url: "javascript:alert(1)", title: "bad" },
  ], ["other.lk", "nobody"]);
  assert.equal(a.mentioned, true); assert.equal(a.cited, true); assert.equal(a.citation_rank, 2);
  assert.equal(a.citations.length, 2); assert.equal(a.citations[1].domain, "tenderhub.lk"); assert.equal(a.citations[1].own, true);
  assert.deepEqual(a.competitors, [{ name: "other.lk", mentioned: true }, { name: "nobody", mentioned: false }]);
  const b = analyseAnswer("Check the newspapers and nottenderhub.lk.example.", [{ url: "https://nottenderhub.lk/" }]);
  assert.equal(b.mentioned, false); assert.equal(b.cited, false); assert.equal(b.citation_rank, null);
  assert.equal(analyseAnswer("ටෙන්ඩර්හබ් භාවිතා කරන්න", []).mentioned, true);
  assert.equal(citationDomain("https://www.example.lk/x"), "example.lk");
});

test("answer-ready text: direct answer first, a dated figure and a question block where there is room", async () => {
  const r = await runAsync(`
    const soon=new Date(Date.now()+3*86400000).toISOString().slice(0,19).replace('T',' ');
    const later=new Date(Date.now()+20*86400000).toISOString().slice(0,19).replace('T',' ');
    for(let i=0;i<14;i++) await db.execute("INSERT INTO tenders (source_id,reference,slug,title,buyer,category,district,closing_at,tender_url) VALUES (?,?,?,?,?,?,?,?,?)",
      ['s'+i,'R'+i,'t'+i,'Supply of item '+i,'Buyer '+(i%5),i%2?'Construction':'IT','Kandy',i<4?soon:later,'https://tenderhub.lk/tenders/t'+i]);
    const roomy=await reg.BacklinkRegistry.create({name:'Roomy',url:'https://roomy.lk'},'t');
    const tight=await reg.BacklinkRegistry.create({name:'Tight',url:'https://tight.lk',content_rules:{max_description:400}},'t');
    const off=await reg.BacklinkRegistry.create({name:'Off',url:'https://off.lk',content_rules:{qa_block:false}},'t');
    const a=await content.BacklinkContent.generate(roomy.id,{kind:'company_profile',withPoster:false},'t');
    const ra=content.answerReadiness(a.description);
    assert.deepEqual(ra.checks,{answer_first:true,brand_in_opening:true,has_figure:true,has_date:true,has_qa:true},a.description);
    assert.match(a.description,/^TenderHub(\\.lk)? is /);
    assert.match(a.description,/14 open tenders/); assert.match(a.description,/\\nQ: .+\\nA: .+\\nQ: .+\\nA: /);
    const b=await content.BacklinkContent.generate(tight.id,{kind:'company_profile',withPoster:false},'t');
    assert.ok(b.description.length<=400); assert.equal(content.answerReadiness(b.description).checks.has_qa,false);
    assert.match(b.description,/^TenderHub(\\.lk)? is /);
    const c=await content.BacklinkContent.generate(off.id,{kind:'company_profile',withPoster:false},'t');
    assert.doesNotMatch(c.description,/\\nQ: /);
    assert.ok(content.similarity(a.description,c.description)<0.55);
    const p=await content.BacklinkContent.generate(roomy.id,{kind:'tender_promo',withPoster:false},'t');
    assert.match(p.description,/\\nQ: .+\\nA: /); assert.equal(content.answerReadiness(p.description).checks.has_date,true);
  `);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(answerReadiness("Looking for tenders? Try us.").score, 0);
});

test("monitor: each page check records the brand name, link text kind and details shown", async () => {
  const pages = {
    "/good": '<html><body><h1>TenderHub.lk</h1><p>TenderHub lists Sri Lanka tenders. Call 077 712 0156. 12 Galle Road, Colombo.</p><a href="https://tenderhub.lk/">TenderHub.lk</a></body></html>',
    "/generic": '<html><body><p>Tender alerts for suppliers.</p><a href="https://tenderhub.lk/?utm_source=x">Click here</a></body></html>',
    "/named": "<html><body><p>We recommend TenderHub for Sri Lankan tenders.</p></body></html>",
  };
  const server = http.createServer((req, res) => { const body = pages[new URL(req.url, "http://x").pathname]; res.writeHead(body ? 200 : 404, { "content-type": "text/html" }); res.end(body || "<html></html>"); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const r = await runAsync(`
      await cred.BacklinkCredentials.setShared({username:'team@tenderhub.lk',password:'x',extra:{phone:'0777120156',address:'12 Galle Road',city:'Colombo'}},'t');
      const site=await reg.BacklinkRegistry.create({name:'Fixture',url:'${base}/'},'t');
      const good=await monitor.BacklinkMonitor.track(site.id,'${base}/good',null,'t');
      assert.equal(good.status,'LIVE'); assert.equal(good.anchor_type,'brand'); assert.equal(good.brand_mentions,3); assert.ok(good.brand_checked_at);
      assert.equal(JSON.parse(good.nap_json).level,'full');
      assert.doesNotMatch(good.nap_json+good.evidence_json,/0777120156|Galle|Colombo/, 'the comparison result holds yes or no only, never the saved details');
      const generic=await monitor.BacklinkMonitor.track(site.id,'${base}/generic',null,'t');
      assert.equal(generic.status,'LIVE'); assert.equal(generic.anchor_type,'generic'); assert.equal(generic.brand_mentions,0);
      const named=await monitor.BacklinkMonitor.track(site.id,'${base}/named',null,'t');
      assert.equal(named.status,'MENTION'); assert.equal(named.anchor_type,'none'); assert.equal(named.brand_mentions,1);
      const rep=await mentions.mentionReport();
      assert.deepEqual(rep.totals,{tracked:3,checked:3,waiting:0,brand_named:2,link_and_brand:1,link_without_brand:1,mention_only:1,branded_anchor:1,live_links:2});
      assert.deepEqual(rep.anchors,{brand:1,generic:1}); assert.equal(rep.nap_levels.full,1); assert.equal(rep.needs_action,2);
      assert.deepEqual(rep.profile_saved,{phone:true,address:true,city:true});
      assert.match(rep.rows.find(x=>x.anchor_type==='generic').action,/Add the name/);
    `);
    assert.equal(r.status, 0, r.stderr);
  } finally { server.close(); }
});

test("AI engine addresses: another address is used in test mode only, never in live mode", async () => {
  const env = { BACKLINK_AI_BASE_OPENAI: "http://127.0.0.1:9/" };
  const testMode = await runAsync("CONFIG.BACKLINK_MODE='test'; assert.equal(ai.baseUrl('openai'),'http://127.0.0.1:9'); assert.equal(ai.baseUrl('gemini'),'https://generativelanguage.googleapis.com');", env);
  assert.equal(testMode.status, 0, testMode.stderr);
  const live = await runAsync("CONFIG.BACKLINK_MODE='live'; assert.equal(ai.baseUrl('openai'),'https://api.openai.com');", env);
  assert.equal(live.status, 0, live.stderr);
});

test("AI visibility over HTTP: owner-only keys, sealed storage, a run, results, errors and the monthly cap", { timeout: 120000 }, async () => {
  const KEYS = { openai: "sk-test-openai-000000001", perplexity: "pplx-test-0000000000002", gemini: "AIza-test-00000000000003" };
  const seen = [];
  const mock = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const json = (status, data) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      const data = JSON.parse(body || "{}");
      const url = new URL(req.url, "http://x").pathname;
      if (url === "/v1/responses") {
        if (req.headers.authorization !== "Bearer " + KEYS.openai) return json(401, { error: { message: "Incorrect API key provided: " + String(req.headers.authorization).slice(7) } });
        seen.push(["openai", data.input, data.tools?.[0]?.type]);
        const named = /best website|TenderHub/i.test(data.input);
        return json(200, { output: [{ type: "web_search_call" }, { type: "message", content: [{ type: "output_text", text: named ? "A good option is TenderHub.lk, which lists government and private tenders." : "Check the daily newspapers.",
          annotations: named ? [{ type: "url_citation", url: "https://www.dailynews.lk/tenders", title: "Daily News" }, { type: "url_citation", url: "https://tenderhub.lk/tenders", title: "TenderHub" }] : [{ type: "url_citation", url: "https://www.dailynews.lk/tenders", title: "Daily News" }] }] }] });
      }
      if (url === "/chat/completions") {
        if (req.headers.authorization !== "Bearer " + KEYS.perplexity) return json(401, { error: { message: "bad key" } });
        seen.push(["perplexity", data.messages?.[0]?.content, data.model]);
        return json(200, { choices: [{ message: { content: "Use rivaltenders.lk or the government portal." } }], citations: ["https://rivaltenders.lk/"], search_results: [{ url: "https://rivaltenders.lk/", title: "Rival" }, { url: "https://www.gov.lk/tenders", title: "Gov" }] });
      }
      if (/^\/v1beta\/models\/[^/]+:generateContent$/.test(decodeURIComponent(url))) {
        if (req.headers["x-goog-api-key"] !== KEYS.gemini) return json(403, { error: { message: "API key not valid" } });
        seen.push(["gemini", data.contents?.[0]?.parts?.[0]?.text, Object.keys(data.tools?.[0] || {})[0]]);
        return json(200, { candidates: [{ content: { parts: [{ text: "Tenders are listed on several sites." }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/zzz", title: "tenderhub.lk" } }] } }] });
      }
      json(404, { error: { message: "no such route" } });
    });
  }).listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockBase = "http://127.0.0.1:" + mock.address().port;

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-visibility-"));
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const key = randomUUID(), base = "http://127.0.0.1:" + port + "/api/v1/backlinks";
  const server = spawn(process.execPath, ["dist/index.js"], {
    stdio: "ignore",
    env: { ...process.env, PORT: String(port), NODE_ENV: "production", MARKETING_API_KEY: key, BACKLINK_CREDENTIAL_KEY: SEAL, BACKLINK_AUTONOMY_TIMER: "off", BACKLINK_DISCOVERY_ENABLED: "false", BACKLINK_MODE: "test",
      DATABASE_PATH: path.join(temp, "data.db"), AI_PROVIDER: "fallback", BACKLINK_AI_BASE_OPENAI: mockBase, BACKLINK_AI_BASE_PERPLEXITY: mockBase, BACKLINK_AI_BASE_GEMINI: mockBase },
  });
  const call = async (method, route, body, actor = "admin-panel") => {
    const res = await fetch(base + route, { method, headers: { "x-marketing-key": key, "x-marketing-actor": actor, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  };
  try {
    for (let i = 0; i < 120; i++) { if ((await fetch("http://127.0.0.1:" + port + "/health").catch(() => null))?.ok) break; await delay(150); }

    const first = await call("GET", "/ai-visibility");
    assert.equal(first.status, 200);
    assert.equal(first.json.data.prompts.length, 30); assert.equal(first.json.data.engines.length, 3);
    assert.deepEqual(first.json.data.prompts.reduce((m, p) => ({ ...m, [p.lang]: (m[p.lang] || 0) + 1 }), {}), { en: 20, si: 5, ta: 5 });
    assert.equal(first.json.data.run, null); assert.equal(first.json.data.settings.enabled, false);
    assert.equal((await call("POST", "/ai-visibility/run")).status, 409, "no engine is ready");
    assert.equal((await fetch(base + "/ai-visibility")).status, 403, "the engine key is still required");
    assert.equal((await call("GET", "/mentions")).json.data.totals.tracked, 0);

    // Keys, spending settings and runs are the owner's: not an assistant or connector name.
    for (const actor of ["claude-mcp", "codex", ""]) {
      assert.equal((await call("PUT", "/ai-visibility/engines/openai", { api_key: KEYS.openai }, actor)).status, 403);
      assert.equal((await call("PUT", "/ai-visibility/settings", { enabled: true }, actor)).status, 403);
      assert.equal((await call("POST", "/ai-visibility/run", undefined, actor)).status, 403);
    }
    assert.equal((await call("PUT", "/ai-visibility/engines/bing", { api_key: KEYS.openai })).status, 404);
    assert.equal((await call("PUT", "/ai-visibility/engines/openai", { api_key: "short" })).status, 400);
    assert.equal((await call("PUT", "/ai-visibility/engines/openai", { api_key: "has a space in the key" })).status, 400);
    assert.equal((await call("PUT", "/ai-visibility/engines/openai", { model: "bad model name!" })).status, 400);
    assert.equal((await call("PUT", "/ai-visibility/engines/openai", { enabled: true })).status, 400, "cannot switch on without a key");

    for (const [engine, value] of Object.entries(KEYS)) {
      const saved = await call("PUT", `/ai-visibility/engines/${engine}`, { api_key: engine === "perplexity" ? "pplx-wrong-key-000000000" : value, model: "model-" + engine });
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.json.data.key_saved, true); assert.equal(saved.json.data.model, "model-" + engine);
      assert.doesNotMatch(saved.text, /sk-test|pplx-(test|wrong)|AIza-test/, "a key is never returned");
    }
    // Sealed at rest: the database file does not contain a key.
    const dbFile = fs.readFileSync(path.join(temp, "data.db")).toString("latin1");
    for (const value of Object.values(KEYS)) assert.equal(dbFile.includes(value), false);

    const good = await call("POST", "/ai-visibility/engines/openai/test");
    assert.equal(good.json.data.ok, true, good.text); assert.equal(good.json.data.mentioned, true); assert.equal(good.json.data.cited, true);
    const bad = await call("POST", "/ai-visibility/engines/perplexity/test");
    assert.equal(bad.json.data.ok, false); assert.match(bad.json.data.error, /HTTP 401/);
    assert.equal((await call("PUT", "/ai-visibility/engines/perplexity", { api_key: KEYS.perplexity })).status, 200);
    for (const engine of Object.keys(KEYS)) assert.equal((await call("PUT", `/ai-visibility/engines/${engine}`, { enabled: true })).json.data.ready, true);

    // Questions: add one, reject a duplicate and a short one, switch most off.
    const added = await call("POST", "/ai-visibility/prompts", { text: "Which site is best for Sri Lanka tender alerts today?", lang: "en" });
    assert.equal(added.status, 200);
    assert.equal((await call("POST", "/ai-visibility/prompts", { text: "Which site is best for Sri Lanka tender alerts today?" })).status, 409);
    assert.equal((await call("POST", "/ai-visibility/prompts", { text: "short" })).status, 400);
    assert.equal((await call("PUT", "/ai-visibility/prompts/9999", { enabled: false })).status, 404);
    const prompts = (await call("GET", "/ai-visibility")).json.data.prompts;
    const keep = new Set([prompts.find((p) => /best website/.test(p.text)).id, prompts.find((p) => /construction tenders/.test(p.text)).id, prompts.find((p) => p.lang === "si").id]);
    for (const p of prompts) if (!keep.has(p.id)) assert.equal((await call("PUT", `/ai-visibility/prompts/${p.id}`, { enabled: false })).status, 200);

    // The monthly cap stops a run that would go over it.
    assert.equal((await call("PUT", "/ai-visibility/settings", { monthly_call_cap: 5 })).status, 200);
    const refused = await call("POST", "/ai-visibility/run");
    assert.equal(refused.status, 409); assert.match(refused.json.error, /needs 9 calls/);
    assert.equal((await call("PUT", "/ai-visibility/settings", { monthly_call_cap: 100, weekday: "wed", hour: 7, competitors: ["rivaltenders.lk", "https://www.Other-Site.lk/page", "TenderHub.lk"] })).status, 200);
    assert.equal((await call("PUT", "/ai-visibility/settings", { hour: 24 })).status, 400);
    assert.equal((await call("PUT", "/ai-visibility/settings", { weekday: "someday" })).status, 400);

    const before = seen.length;
    const started = await call("POST", "/ai-visibility/run");
    assert.equal(started.status, 200, started.text); assert.equal(started.json.data.started, true); assert.equal(started.json.data.calls, 9);
    let dash;
    for (let i = 0; i < 100; i++) { dash = (await call("GET", "/ai-visibility")).json.data; if (dash.run.status !== "running") break; await delay(150); }
    assert.equal(dash.run.status, "done");
    assert.equal(seen.length - before, 9);
    assert.deepEqual([...new Set(seen.map((s) => s[2]))].sort(), ["google_search", "model-perplexity", "web_search"]);
    const s = dash.summary;
    assert.equal(s.asked, 9); assert.equal(s.answered, 9); assert.equal(s.errors, 0);
    assert.equal(s.mentioned, 1, "only the OpenAI stand-in names TenderHub, for one question");
    assert.equal(s.cited, 4, "one OpenAI citation and three Gemini citations (redirect address, real site in the title)");
    assert.equal(s.engines.gemini.cited, 3); assert.equal(s.engines.perplexity.mentioned, 0); assert.equal(s.engines.openai.mention_rate, 33.3);
    assert.equal(s.citations, 13); assert.equal(s.own_citations, 4); assert.equal(s.share_of_voice, 30.8);
    assert.equal(s.top_domains.find((d) => d.domain === "rivaltenders.lk").count, 3);
    assert.deepEqual(s.competitors, [{ name: "rivaltenders.lk", answers: 3, rate: 33.3 }]);
    assert.deepEqual(dash.settings.competitors, ["rivaltenders.lk", "other-site.lk"]);
    assert.equal(dash.matrix.length, 3); assert.equal(dash.trend.length, 1); assert.equal(dash.usage.used, 10, "nine answers and one successful key test");
    const cell = dash.matrix.find((m) => /best website/.test(m.text)).engines.openai;
    assert.equal(cell.mentioned, true); assert.equal(cell.citation_rank, 2);
    const answer = (await call("GET", `/ai-visibility/answers/${cell.answer_id}`)).json.data;
    assert.match(answer.answer_text, /TenderHub\.lk/); assert.equal(answer.citations.length, 2); assert.equal(answer.citations[1].own, true);
    assert.equal((await call("GET", "/ai-visibility/answers/999999")).status, 404);
    assert.doesNotMatch(JSON.stringify(dash), /sk-test|pplx-test|AIza-test/);

    // A failing engine is recorded as errors with the key removed from the message; the others still answer.
    assert.equal((await call("PUT", "/ai-visibility/engines/openai", { api_key: "sk-test-wrong-0000000009" })).status, 200);
    assert.equal((await call("PUT", "/ai-visibility/engines/openai", { enabled: true })).status, 200);
    const again = await call("POST", "/ai-visibility/run");
    assert.equal(again.status, 200, again.text);
    for (let i = 0; i < 100; i++) { dash = (await call("GET", "/ai-visibility")).json.data; if (dash.run.status !== "running") break; await delay(150); }
    assert.equal(dash.run.status, "done"); assert.equal(dash.summary.errors, 3); assert.equal(dash.summary.answered, 6); assert.equal(dash.trend.length, 2);
    const failed = Object.values(dash.matrix[0].engines).find((c) => c.status === "error");
    assert.match(failed.error, /HTTP 401/); assert.doesNotMatch(failed.error, /sk-test-wrong-0000000009/);
    assert.equal(dash.engines.find((e) => e.engine === "openai").status, "error");
    // An older run can still be opened.
    assert.equal((await call("GET", `/ai-visibility?run=${started.json.data.run_id}`)).json.data.summary.errors, 0);

    // Removing a key switches the engine off.
    const cleared = await call("PUT", "/ai-visibility/engines/openai", { clear_key: true });
    assert.equal(cleared.json.data.key_saved, false); assert.equal(cleared.json.data.enabled, false);
    // The pages are served with the dashboard.
    const page = await (await fetch("http://127.0.0.1:" + port + "/backlinks-admin-advanced.html")).text();
    assert.match(page, /data-section="mentions"/); assert.match(page, /data-section="aivis"/); assert.match(page, /backlinks-admin-insights\.js\?v=220/);
    const script = await fetch("http://127.0.0.1:" + port + "/backlinks-admin-insights.js");
    assert.equal(script.status, 200); assert.match(script.headers.get("content-security-policy") || "", /script-src 'self'/);
  } finally {
    server.kill(); mock.close();
    await delay(200); fs.rmSync(temp, { recursive: true, force: true });
  }
});
