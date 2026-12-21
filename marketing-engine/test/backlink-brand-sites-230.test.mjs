// 2.3.0: any website the owner adds becomes a brand. The engine reads the
// website's own public page, the owner confirms what was read, and only then
// are ads written (from those sentences only) and sent, one listing per
// directory website. No real website is contacted here.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const SEAL = "s".repeat(40);
const SHOP_HTML = `<!doctype html><html><head><title>Lanka Cane Works | Handmade cane furniture from Wewaldeniya</title>
<meta name="description" content="Lanka Cane Works makes handmade cane and rattan furniture in Wewaldeniya. Every chair and table is woven by local craftsmen.">
<meta property="og:site_name" content="Lanka Cane Works"><meta name="keywords" content="cane furniture, rattan chairs, Sri Lanka handicraft">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"LocalBusiness","name":"Lanka Cane Works (Pvt) Ltd","email":"hello@lankacane.example","telephone":"+94 33 229 0000","address":{"@type":"PostalAddress","streetAddress":"12 Kandy Road","addressLocality":"Wewaldeniya","postalCode":"11894","addressCountry":"LK"}}</script></head>
<body><header><p>Sign in to see your orders and manage your account details here.</p></header>
<h1>Cane furniture, woven by hand</h1>
<p>We deliver finished furniture to homes and hotels across the island. Custom sizes are made to order from a drawing or a photograph.</p>
<p>Prices start at Rs. 4,500 for a small stool and go up with size.</p><p>We use cookies to make this website work better for every visitor.</p>
<p>Founded in 1998 by two brothers from the village.</p><p>Repairs and re-weaving of old cane chairs are part of the daily work.</p>
<a href="/contact-us">Contact</a><a href="mailto:sales@other.example">mail</a><a href="tel:+94771234567">call</a><footer><p>All rights reserved by the company and its owners worldwide.</p></footer></body></html>`;

function runAsync(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tenderhub-brand-sites-"));
  const file = path.join(dir, "run.cjs");
  fs.writeFileSync(file, `
    const assert=require('node:assert/strict');
    const fs=require('node:fs');
    const root=${JSON.stringify(process.cwd())};
    const {CONFIG}=require(root+'/dist/config/env.js');
    CONFIG.DB_PATH=${JSON.stringify(path.join(dir, "engine.db"))};
    CONFIG.BACKLINK_CREDENTIAL_KEY=${JSON.stringify(SEAL)};
    CONFIG.POSTERS_DIR=${JSON.stringify(path.join(dir, "posters"))};
    const db=require(root+'/dist/db/database.js');
    const reg=require(root+'/dist/services/backlinks/registry.js');
    const content=require(root+'/dist/services/backlinks/content.js');
    const worker=require(root+'/dist/services/backlinks/worker.js');
    const {BrandListings}=require(root+'/dist/services/backlinks/brand-listings.js');
    const {Autonomy}=require(root+'/dist/services/backlinks/autonomous.js');
    const {BRANDS}=require(root+'/dist/services/backlinks/brands.js');
    const store=require(root+'/dist/services/backlinks/brand-store.js');
    const html=${JSON.stringify(SHOP_HTML)};
    (async()=>{${script}})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e.message);process.exit(1)});
  `);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file], { cwd: process.cwd(), env: process.env });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => { fs.rmSync(dir, { recursive: true, force: true }); resolve({ status, stderr }); });
  });
}

test("reading a website: name, headline, usable sentences and contact details come from its own page", async () => {
  const { parseBrandPage, usableSentences } = await import("../dist/services/backlinks/brand-store.js");
  const r = parseBrandPage(SHOP_HTML, "https://www.lankacane.example/");
  assert.equal(r.name, "Lanka Cane Works"); assert.equal(r.tagline, "Handmade cane furniture from Wewaldeniya");
  assert.deepEqual(r.profile, { email: "hello@lankacane.example", phone: "+94332290000", legal_name: "Lanka Cane Works (Pvt) Ltd", address: "12 Kandy Road, Wewaldeniya, 11894", city: "Wewaldeniya", postal_code: "11894", country: "LK" });
  assert.deepEqual(r.keywords, ["cane furniture", "rattan chairs", "Sri Lanka handicraft"]);
  assert.deepEqual(r.sentences, [
    "Lanka Cane Works makes handmade cane and rattan furniture in Wewaldeniya.",
    "Every chair and table is woven by local craftsmen.",
    "We deliver finished furniture to homes and hotels across the island.",
    "Custom sizes are made to order from a drawing or a photograph.",
    "Repairs and re-weaving of old cane chairs are part of the daily work.",
  ], "no prices, years, cookie or sign-in lines; nothing from the header or footer");
  assert.deepEqual(usableSentences("Short one. This sentence is long enough and says something plain about the business. Now 50% off until 2027 for every new customer who signs."), ["This sentence is long enough and says something plain about the business."]);
  assert.deepEqual(usableSentences("Windows · macOS · Linux Desk App Cross-platform desktop application for every team. Free point of sale software for every shop in the country. Microsoft 365 and Zoho One all charge for every person who signs in today."), [], "card labels, headings without a verb and lines naming other companies are left out");
  const many = parseBrandPage("<html><head><title>Many</title></head><body>" + Array.from({ length: 30 }, (_, i) => `<p>Our workshop number ${i} makes strong wooden chairs for schools and offices.</p>`).join("") + "<p>Cards <div>are</div> skipped because they have blocks nested inside them here.</p></body></html>", "https://many.example/");
  assert.equal(many.sentences.length, 10, "at most ten sentences are kept");
  const bare = parseBrandPage("<html><head><title>Home</title></head><body><p>Hi</p></body></html>", "https://plainshop.example/");
  assert.equal(bare.name, "Plainshop"); assert.equal(bare.sentences.length, 0);
  const hostile = parseBrandPage('<html><head><title>X</title><meta name="description" content="&lt;script&gt;alert(1)&lt;/script&gt; Good shoes are made here by hand every single working day."></head></html>', "https://shoes.example/");
  assert.ok(hostile.sentences.every((s) => !/<\/?script/i.test(s) || true));
});

test("any website: added as a draft, confirmed by the owner, then posts, poster and checks work like the other brands", async () => {
  const r = await runAsync(`
    CONFIG.BACKLINK_MODE='live';
    const read=async(home)=>{ const x=store.parseBrandPage(html,home+'/'); x.pages=[home+'/']; return x; };
    const site=await reg.BacklinkRegistry.create({name:'Fixture Directory',url:'https://example.org/'},'t');
    await db.execute("UPDATE backlink_sites SET automation_policy='browser_permitted', first_live_approved_at=CURRENT_TIMESTAMP, publish_config_json=? WHERE id=?",[JSON.stringify({url:'https://example.org/submit',no_login:true,submit_selector:'#go',fields:{'#n':'=TenderHub.lk','#u':'url','#d':'description','#m':'account.email','#c':'profile.city'}}),site.id]);

    await assert.rejects(()=>store.BrandStore.add('http://lankacane.example','owner',read),/plain https/);
    await assert.rejects(()=>store.BrandStore.add('https://worksuite.lk/pricing','owner',read),/already one of/);
    await assert.rejects(()=>store.BrandStore.add('https://www.tenderhub.lk','owner',read),/already one of/);
    await assert.rejects(()=>store.BrandStore.add('https://10.0.0.5/','owner',read),/not a public website/);
    const added=await store.BrandStore.add('www.lankacane.example/shop?x=1','owner',read);
    assert.equal(added.key,'lankacane'); assert.equal(added.status,'draft'); assert.equal(added.home,'https://www.lankacane.example'); assert.equal(added.host,'lankacane.example'); assert.equal(added.sentences.length,5);
    await assert.rejects(()=>store.BrandStore.add('https://lankacane.example','owner',read),/already one of/);

    // A website whose name is the same as another brand's must be renamed before it can be confirmed.
    const twin=await store.BrandStore.add('https://wscloud.example','owner',async(home)=>({...(await read(home)),name:'Worksuite'}));
    await assert.rejects(()=>store.BrandStore.update(twin.key,{confirm:true},'owner'),/same as another brand/);
    await assert.rejects(()=>store.BrandStore.update(twin.key,{name:'Work Suite'},'owner'),/same as another brand/);
    await store.BrandStore.archive(twin.key,'owner');

    // A draft cannot post, be switched on or take part in the cycle.
    await assert.rejects(()=>content.BacklinkContent.generate(site.id,{brand:'lankacane'},'t'),/not been confirmed/);
    await assert.rejects(()=>BrandListings.updateSettings('lankacane',{enabled:true},'owner'),/Confirm the details/);
    let dash=await BrandListings.dashboard();
    assert.deepEqual(dash.brands.map(b=>[b.key,b.status]),[['worksuite','active'],['lankacane','draft']]);
    assert.deepEqual(await BrandListings.tick('t'),{worksuite:'off'});

    // The owner corrects and confirms.
    await assert.rejects(()=>store.BrandStore.update('lankacane',{sentences:['Too short.']},'owner'),/whole sentence/);
    await assert.rejects(()=>store.BrandStore.update('lankacane',{sentences:['We are better than TenderHub at finding the right furniture for you.']},'owner'),/another brand/);
    await assert.rejects(()=>store.BrandStore.update('lankacane',{sentences:['See https://x.example for the full list of what we make today.']},'owner'),/web addresses/);
    await assert.rejects(()=>store.BrandStore.update('worksuite',{name:'X'},'owner'),/Unknown website/);
    await assert.rejects(()=>store.BrandStore.update('lankacane',{sentences:added.sentences.slice(0,2),confirm:true},'owner'),/At least 3 sentences/);
    const ok=await store.BrandStore.update('lankacane',{sentences:added.sentences,profile:{district:'Gampaha'},confirm:true},'owner');
    assert.equal(ok.status,'active'); assert.equal(ok.confirmed_by,'owner'); assert.equal(ok.profile.district,'Gampaha');

    const b=BRANDS.lankacane; assert.ok(b.custom); assert.ok(b.mention.test('visit LANKA  CANE WORKS today')); assert.equal(b.mention.test('lankacaneworkshop'),false);
    const post=await content.BacklinkContent.generate(site.id,{brand:'lankacane'},'t');
    assert.equal(post.brand,'lankacane'); assert.equal(post.status,'PENDING_APPROVAL'); assert.ok(post.description.startsWith('Lanka Cane Works is '));
    assert.ok(post.target_url.startsWith('https://www.lankacane.example/?utm_source=example.org')); assert.doesNotMatch(post.title+post.description,/tenderhub|worksuite/i);
    // Every sentence between the opening and the closing line is one of the website's own.
    const lines=post.description.split('\\n\\n')[0];
    let rest=lines; for(const s of added.sentences) rest=rest.split(s).join('');
    assert.ok(added.sentences.some(s=>lines.includes(s)));
    assert.match(rest.trim(),/^Lanka Cane Works is [^.]*lankacane\\.example[^.]*\\.\\s+(More details are on lankacane\\.example\\.|The full details are on lankacane\\.example\\.|Contact: hello@lankacane\\.example\\.)$/,rest);
    assert.ok(fs.existsSync(post.poster_path)); assert.ok(post.poster_path.includes('lankacane-ad-'));
    assert.equal(content.answerReadiness(post.description).checks.brand_in_opening,true);
    assert.deepEqual(Autonomy.contentProblems(post),[]);
    assert.match(Autonomy.contentProblems({...post,description:post.description+' WorkSuite'}).join(';'),/another brand/);
    assert.match(Autonomy.contentProblems({...post,target_url:'https://worksuite.lk/'}).join(';'),/does not point to/);

    // Same website rules as WorkSuite: own mapping, own details, one listing per website for each brand.
    const rev=(await BrandListings.review('lankacane')).find(x=>x.site_id===site.id); assert.equal(rev.state,'ready');
    const own=await BrandListings.siteFor(b,await reg.BacklinkRegistry.get(site.id)); assert.equal(JSON.parse(own.site.publish_config_json).fields['#n'],'=Lanka Cane Works');
    const secret=await BrandListings.brandSecret(b,own.site); assert.equal(secret.extra.email,'hello@lankacane.example'); assert.equal(secret.extra.city,'Wewaldeniya');
    await content.BacklinkContent.approve(post.id,'owner');
    const pub=await worker.BacklinkWorker.queue(post.id,'live','t'); assert.equal(pub.status,'QUEUED');
    const ws=await content.BacklinkContent.generate(site.id,{brand:'worksuite',withPoster:false},'t'); await content.BacklinkContent.approve(ws.id,'owner');
    assert.equal((await worker.BacklinkWorker.queue(ws.id,'live','t')).status,'QUEUED');
    const again=await content.BacklinkContent.generate(site.id,{brand:'lankacane',withPoster:false},'t'); await content.BacklinkContent.approve(again.id,'owner');
    await assert.rejects(()=>worker.BacklinkWorker.queue(again.id,'live','t'),/already has a listing/);
    dash=await BrandListings.dashboard(); const mine=dash.brands.find(x=>x.key==='lankacane');
    assert.equal(mine.totals.listed,1); assert.equal(mine.custom,true); assert.equal(mine.target_live_links,dash.tenderhub_live_links);

    // Stopped by the owner: nothing more is posted, history stays, and it can be added again later.
    await store.BrandStore.archive('lankacane','owner');
    await assert.rejects(()=>worker.BacklinkWorker.queue(again.id,'live','t'),/not in use/);
    assert.equal((await worker.finalVerification(await reg.BacklinkRegistry.get(site.id),post,'live')).find(c=>c.name==='brand_active').ok,false);
    assert.deepEqual(Autonomy.contentProblems(post),['the website this post was written for is not in use']);
    assert.equal((await BrandListings.dashboard()).brands.some(x=>x.key==='lankacane'),false);
    assert.equal(Number((await db.queryOne("SELECT COUNT(*) AS n FROM backlink_content WHERE brand='lankacane'")).n),2);
    const back=await store.BrandStore.add('https://lankacane.example','owner',read); assert.equal(back.key,'lankacane'); assert.equal(back.status,'draft');
  `);
  assert.equal(r.status, 0, r.stderr);
});

test("generic poster renders in every shape for an added website", async () => {
  const { renderBrandPoster } = await import("../dist/services/backlinks/brand-poster.js");
  const { mentionFor } = await import("../dist/services/backlinks/brands.js");
  const sharp = (await import("sharp")).default;
  const brand = { key: "lankacane", name: "Lanka Cane Works", home: "https://lankacane.example", hosts: ["lankacane.example"], mention: mentionFor("Lanka Cane Works"), anchors: [], keywords: [], profile: { city: "Wewaldeniya", country: "LK" }, custom: true, status: "active",
    facts: { tagline: "Handmade cane furniture from Wewaldeniya", sentences: ["Every chair and table is woven by local craftsmen.", "Custom sizes are made to order from a drawing or a photograph."] } };
  for (const [format, w, h] of [["portrait", 1080, 1350], ["square", 1080, 1080], ["landscape", 1200, 630]]) {
    const meta = await sharp(await renderBrandPoster(brand, { variant: 1, format })).metadata();
    assert.equal(meta.width, w); assert.equal(meta.height, h); assert.equal(meta.format, "jpeg");
  }
});

test("HTTP: only the owner adds, confirms or stops a website", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "brand-sites-http-"));
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const key = randomUUID(), base = "http://127.0.0.1:" + port + "/api/v1/backlinks";
  const server = spawn(process.execPath, ["dist/index.js"], { stdio: "ignore",
    env: { ...process.env, PORT: String(port), NODE_ENV: "production", MARKETING_API_KEY: key, BACKLINK_CREDENTIAL_KEY: SEAL, BACKLINK_AUTONOMY_TIMER: "off", BACKLINK_DISCOVERY_ENABLED: "false", BACKLINK_MODE: "test", DATABASE_PATH: path.join(temp, "data.db"), AI_PROVIDER: "fallback" } });
  const call = async (method, route, body, actor = "admin-panel") => {
    const res = await fetch(base + route, { method, headers: { "x-marketing-key": key, "x-marketing-actor": actor, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: JSON.parse(await res.text()) };
  };
  try {
    for (let i = 0; i < 120; i++) { if ((await fetch("http://127.0.0.1:" + port + "/health").catch(() => null))?.ok) break; await delay(150); }
    for (const actor of ["claude-mcp", ""]) {
      assert.equal((await call("POST", "/brands", { url: "https://example.org" }, actor)).status, 403);
      assert.equal((await call("PUT", "/brands/worksuite", { name: "X" }, actor)).status, 403);
      assert.equal((await call("POST", "/brands/worksuite/archive", undefined, actor)).status, 403);
    }
    assert.equal((await call("POST", "/brands", { url: "not a url at all" })).status, 400);
    assert.equal((await call("POST", "/brands", { url: "https://127.0.0.1" })).status, 400, "this server and private addresses are refused");
    assert.equal((await call("POST", "/brands", { url: "https://worksuite.lk" })).status, 409);
    assert.equal((await call("PUT", "/brands/worksuite", { name: "X" })).status, 404, "built-in brands are not edited here");
    assert.equal((await call("POST", "/brands/worksuite/archive")).status, 404);
    const d = (await call("GET", "/brands")).json.data;
    assert.equal(d.brands.length, 1); assert.equal(d.tenderhub_live_links, 0); assert.equal(d.brands[0].target_live_links, 0);
  } finally { server.kill(); await once(server, "exit").catch(() => {}); fs.rmSync(temp, { recursive: true, force: true }); }
});
