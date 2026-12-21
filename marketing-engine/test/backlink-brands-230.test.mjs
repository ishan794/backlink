// 2.3.0: a second brand (WorkSuite) beside TenderHub. TenderHub rows and rules
// must stay exactly as they were; WorkSuite gets its own text, poster, form
// mapping, one-listing rule, daily allowance and link check.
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

const { BRANDS, brandFor, brandMapping, brandRelevant, isBrandTarget, isBrandUrl, worksuiteProfileVariants } = await import("../dist/services/backlinks/brands.js");
const { answerReadiness, similarity } = await import("../dist/services/backlinks/content.js");
const { renderWorksuitePoster } = await import("../dist/services/backlinks/worksuite-poster.js");
const { inspectHtml } = await import("../dist/services/backlinks/link-evidence.js");

const SEAL = "s".repeat(40);

function runAsync(script, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tenderhub-brands-"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", `
      const assert=require('node:assert/strict');
      const fs=require('node:fs');
      const {CONFIG}=require('./dist/config/env.js');
      CONFIG.DB_PATH=${JSON.stringify(path.join(dir, "engine.db"))};
      CONFIG.BACKLINK_CREDENTIAL_KEY=${JSON.stringify(SEAL)};
      CONFIG.POSTERS_DIR=${JSON.stringify(path.join(dir, "posters"))};
      const db=require('./dist/db/database.js');
      const reg=require('./dist/services/backlinks/registry.js');
      const cred=require('./dist/services/backlinks/credentials.js');
      const monitor=require('./dist/services/backlinks/monitor.js');
      const content=require('./dist/services/backlinks/content.js');
      const worker=require('./dist/services/backlinks/worker.js');
      const mentions=require('./dist/services/backlinks/brand-mentions.js');
      const {BrandListings}=require('./dist/services/backlinks/brand-listings.js');
      const {Autonomy}=require('./dist/services/backlinks/autonomous.js');
      const {BRANDS}=require('./dist/services/backlinks/brands.js');
      (async()=>{${script}})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e.message);process.exit(1)});
    `], { cwd: process.cwd(), env: { ...process.env, ...env } });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => { fs.rmSync(dir, { recursive: true, force: true }); resolve({ status, stderr }); });
  });
}

test("brands: TenderHub is the default and each brand only accepts its own website", () => {
  assert.equal(brandFor(undefined).key, "tenderhub"); assert.equal(brandFor("nope").key, "tenderhub"); assert.equal(brandFor("worksuite").name, "WorkSuite");
  const ws = BRANDS.worksuite;
  assert.equal(isBrandTarget(ws, "https://worksuite.lk/?utm_source=x"), true);
  assert.equal(isBrandTarget(ws, "https://www.worksuite.lk/pricing/"), true);
  assert.equal(isBrandTarget(ws, "http://worksuite.lk/"), false, "https only before publishing");
  assert.equal(isBrandUrl(ws, "http://worksuite.lk/"), true);
  for (const bad of ["https://worksuite.lk.evil.com/", "https://evilworksuite.lk/", "https://tenderhub.lk/", "https://user@worksuite.lk/", "https://worksuite.lk:8443/", "javascript:alert(1)", ""]) assert.equal(isBrandUrl(ws, bad), false, bad);
  assert.equal(isBrandUrl(BRANDS.tenderhub, "https://tenderhub.lk/tenders"), true);
  assert.equal(ws.profile.phone, "+94114191929"); assert.match(ws.profile.address, /Kaduwela/);
  assert.equal(ws.profile.email, "support@worksuite.lk"); assert.equal(ws.profile.mobile, "+94772424400");
});

test("WorkSuite ad text: answer first, names only WorkSuite, many different variants", () => {
  const all = worksuiteProfileVariants();
  assert.ok(all.length >= 400);
  assert.equal(new Set(all.map((v) => v.description)).size, all.length, "every variant is different");
  for (const v of all.slice(0, 200)) {
    assert.match(v.description, /^WorkSuite(?:\.lk)? is /);
    assert.doesNotMatch(v.title + v.description, /tenderhub|tender/i);
    assert.doesNotMatch(v.description, /https?:\/\//);
    assert.match(v.description, /\nQ: .+\nA: .+/);
  }
  const r = answerReadiness(all[7].description);
  assert.equal(r.checks.answer_first, true); assert.equal(r.checks.brand_in_opening, true); assert.equal(r.checks.has_qa, true); assert.equal(r.checks.has_figure, true);
  assert.ok(similarity(all[0].description, all[211].description) < 0.55);
  for (const max of [200, 274, 300, 500]) for (const v of worksuiteProfileVariants({ maxLength: max }).slice(0, 300)) {
    assert.ok(v.description.length <= max, "fits the website limit"); assert.match(v.description, /[.?]$/, "ends on a whole sentence");
  }
  const short = worksuiteProfileVariants({ maxLength: 420 });
  assert.ok(short.every((v) => !/\nQ: /.test(v.description) || v.description.length <= 420));
  assert.ok(worksuiteProfileVariants({ qa: false }).every((v) => !/\nQ: /.test(v.description)));
});

test("WorkSuite form mapping: only values that are true for WorkSuite are carried over", () => {
  const ws = BRANDS.worksuite;
  const publicForm = { url: "https://dir.example/submit", no_login: true, submit_selector: "#go", fields: { "#name": "=TenderHub.lk", "#url": "url", "#about": "description", "#mail": "account.email", "#cat": "=Business Solutions", "#city": "profile.city" } };
  const ok = brandMapping(ws, publicForm);
  assert.equal(ok.config.fields["#name"], "=WorkSuite"); assert.equal(ok.config.fields["#cat"], "=Business Solutions"); assert.equal(ok.config.fields["#city"], "profile.city");
  assert.equal(ok.config.brand, "worksuite"); assert.doesNotMatch(JSON.stringify(ok.config), /tenderhub/i);
  assert.equal(publicForm.fields["#name"], "=TenderHub.lk", "the TenderHub mapping itself is not changed");
  assert.equal(brandMapping(ws, { ...publicForm, fields: { "#n": "=TenderHub", "#m": "=tenderhub.lk@gmail.com", "#u": "url" } }).config.fields["#m"], "account.email");
  assert.match(brandMapping(ws, { ...publicForm, fields: { ...publicForm.fields, "#price": "=60-day free trial" } }).reason, /60-day free trial/);
  assert.match(brandMapping(ws, { ...publicForm, fields: { ...publicForm.fields, "#stack": "=Next.js, React" } }).reason, /WorkSuite choice/);
  assert.match(brandMapping(ws, { ...publicForm, no_login: false }).reason, /one business listing/);
  assert.ok(brandMapping(ws, { ...publicForm, no_login: false, one_listing: false }).config, "a site that allows several posts per account is fine");
  assert.match(brandMapping(ws, { ...publicForm, creates_account: true }).reason, /signs up/);
  assert.match(brandMapping(ws, { ...publicForm, inline_code: { code_selector: "#c", submit_selector: "#s" } }).reason, /emails a code/);
  assert.match(brandMapping(ws, { ...publicForm, logo_selector: "#logo" }).reason, /logo/);
  assert.match(brandMapping(ws, { ...publicForm, steps: [{ action: "type", selector: "#cat", value: "=Lead Generation Tools" }] }).reason, /Lead Generation/);
  const stepped = brandMapping(ws, { ...publicForm, steps: [{ action: "select", selector: "#kind", value: "SaaS" }, { action: "type", selector: "#t", value: "title" }, { action: "click", selector: "#next" }] });
  assert.deepEqual(stepped.config.steps.map((x) => x.value), ["=SaaS", "title", undefined], "bare fixed text in a step is really selected for the brand");
  assert.match(brandMapping(ws, { ...publicForm, steps: [{ action: "select", selector: "#kind", value: "Tender Portals" }] }).reason, /Tender Portals/);
  assert.match(brandMapping(ws, null).reason, /No form mapping/);
  assert.equal(brandRelevant(ws, { name: "Lanka Tours", domain: "tours.lk" }).ok, false);
  assert.equal(brandRelevant(ws, { name: "Civic Tech Field Guide", domain: "app.civictech.guide" }).ok, false);
  assert.equal(brandRelevant(ws, { name: "Dialus", domain: "dialus.lk", category: "Business directory" }).ok, true);
});

test("link check: a WorkSuite listing counts only a link to worksuite.lk, a TenderHub listing only tenderhub.lk", () => {
  const html = '<html><body><p>WorkSuite is business software. TenderHub lists tenders.</p><a href="https://worksuite.lk/?utm_source=x">WorkSuite</a><a href="https://tenderhub.lk/">TenderHub</a></body></html>';
  const asTenderHub = inspectHtml(html, "https://dir.example/p/1");
  assert.equal(asTenderHub.direct.length, 1); assert.match(asTenderHub.direct[0].href, /tenderhub\.lk/);
  const asWorkSuite = inspectHtml(html, "https://dir.example/p/1", BRANDS.worksuite);
  assert.equal(asWorkSuite.direct.length, 1); assert.match(asWorkSuite.direct[0].href, /worksuite\.lk/); assert.equal(asWorkSuite.mention, true);
  assert.equal(inspectHtml("<p>Only TenderHub here</p>", "https://dir.example/p/2", BRANDS.worksuite).mention, false);
});

test("WorkSuite poster: every shape renders as a JPEG of the right size", async () => {
  const sharp = (await import("sharp")).default;
  for (const [format, w, h] of [["portrait", 1080, 1350], ["square", 1080, 1080], ["landscape", 1200, 630]]) {
    for (const variant of [0, 5, 17]) {
      const buf = await renderWorksuitePoster({ variant, format });
      const meta = await sharp(buf).metadata();
      assert.equal(meta.format, "jpeg"); assert.equal(meta.width, w); assert.equal(meta.height, h); assert.ok(buf.length > 20_000);
    }
  }
  assert.notDeepEqual(await renderWorksuitePoster({ variant: 0 }), await renderWorksuitePoster({ variant: 1 }));
  const { worksuiteLogo } = await import("../dist/services/backlinks/worksuite-poster.js");
  const logo = worksuiteLogo();
  assert.ok(logo && logo.w === 258 && logo.h === 56 && logo.inner.includes("<path"), "the logo from the worksuite.lk header is used");
});

test("engine: WorkSuite posts, one listing per website for each brand, own allowance, TenderHub untouched", async () => {
  const pages = {
    "/ws": '<html><body><h1>WorkSuite</h1><p>Business software from Sri Lanka.</p><a href="https://worksuite.lk/">WorkSuite</a></body></html>',
    "/th-only": '<html><body><p>WorkSuite is named here.</p><a href="https://tenderhub.lk/">TenderHub.lk</a></body></html>',
  };
  const server = http.createServer((req, res) => { const body = pages[new URL(req.url, "http://x").pathname]; res.writeHead(body ? 200 : 404, { "content-type": "text/html" }); res.end(body || "<html></html>"); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const r = await runAsync(`
      CONFIG.BACKLINK_MODE='live';
      await cred.BacklinkCredentials.setShared({username:'team@tenderhub.lk',password:'x',extra:{email:'team@tenderhub.lk',full_name:'Test Person',phone:'0777120156',address:'12 Galle Road',city:'Colombo',company:'TenderHub.lk'}},'t');
      const mk=async(name,url,cfg,extra='')=>{const s=await reg.BacklinkRegistry.create({name,url},'t');
        await db.execute("UPDATE backlink_sites SET automation_policy='browser_permitted', publish_config_json=?, first_live_approved_at=CURRENT_TIMESTAMP"+extra+" WHERE id=?",[cfg?JSON.stringify(cfg):null,s.id]);return s;};
      const form={url:'${base}/submit',no_login:true,submit_selector:'#go',fields:{'#n':'=TenderHub.lk','#u':'url','#d':'description','#m':'account.email','#p':'profile.phone_intl','#c':'profile.city'}};
      const good=await mk('Fixture Directory','${base}/',form);
      const literal=await mk('Tool Vault','https://toolvault.example/',{...form,url:'https://toolvault.example/submit',fields:{...form.fields,'#cat':'=Lead Generation Tools'}});
      const login=await mk('Login Ads','https://loginads.example/',{...form,url:'https://loginads.example/post',no_login:false});
      const travel=await mk('Lanka Tours','https://lankatours.example/',{...form,url:'https://lankatours.example/add'});
      const manual=await reg.BacklinkRegistry.create({name:'Manual Site',url:'https://manual.example/'},'t');

      // Settings: off by default, validated, owner switch.
      let s=await BrandListings.settings('worksuite'); assert.deepEqual([s.enabled,s.daily_limit,s.contact_email],[false,1,null]);
      await assert.rejects(()=>BrandListings.updateSettings('tenderhub',{enabled:true},'t'),/Unknown brand/);
      await assert.rejects(()=>BrandListings.updateSettings('worksuite',{daily_limit:9},'t'),/1, 2 or 3/);
      await assert.rejects(()=>BrandListings.updateSettings('worksuite',{contact_email:'nope'},'t'),/valid address/);
      assert.deepEqual(await BrandListings.tick('t'),{worksuite:'off'});

      // Review: which websites are ready, and why the others wait.
      const rev=Object.fromEntries((await BrandListings.review('worksuite')).map(x=>[x.site_id,x]));
      assert.equal(rev[good.id].state,'ready'); assert.equal(rev[literal.id].state,'waiting'); assert.match(rev[literal.id].reason,/Lead Generation Tools/);
      assert.equal(rev[login.id].state,'waiting'); assert.match(rev[login.id].reason,/one business listing/);
      assert.equal(rev[travel.id].state,'not_relevant'); assert.equal(rev[manual.id],undefined);

      // The brand's own view of the website and its form values.
      const own=await BrandListings.siteFor(BRANDS.worksuite,await reg.BacklinkRegistry.get(good.id));
      const cfg=JSON.parse(own.site.publish_config_json); assert.equal(cfg.fields['#n'],'=WorkSuite');
      assert.equal(JSON.parse((await reg.BacklinkRegistry.get(good.id)).publish_config_json).fields['#n'],'=TenderHub.lk');
      // Form values: only WorkSuite's own public details, never TenderHub's saved identity, and no account is read for a public form.
      const plain=await BrandListings.brandSecret(BRANDS.worksuite,own.site);
      assert.equal(plain.extra.email,'support@worksuite.lk'); assert.equal(plain.username,'support@worksuite.lk'); assert.equal(plain.password,'');
      assert.equal(plain.extra.phone,'+94114191929'); assert.equal(plain.extra.city,'Kaduwela'); assert.equal(plain.extra.full_name,undefined);
      assert.doesNotMatch(JSON.stringify(plain),/tenderhub|Test Person|0777120156|Galle Road/i);
      const withMail=await BrandListings.brandSecret(BRANDS.worksuite,own.site,{contact_email:'hello@worksuite.example'});
      assert.equal(withMail.extra.email,'hello@worksuite.example');
      const viaAccount=BrandListings.secretFor(BRANDS.worksuite,{username:'team@tenderhub.lk',password:'x',extra:{email:'team@tenderhub.lk',full_name:'Test Person',phone:'0777120156'}},null);
      assert.equal(viaAccount.extra.email,'support@worksuite.lk'); assert.equal(viaAccount.extra.full_name,undefined); assert.equal(viaAccount.password,'x');

      // Posts: WorkSuite text and poster; a TenderHub post for the same website is made as before.
      const ws=await content.BacklinkContent.generate(good.id,{brand:'worksuite'},'t');
      assert.equal(ws.brand,'worksuite'); assert.equal(ws.kind,'company_profile'); assert.equal(ws.status,'PENDING_APPROVAL');
      assert.match(ws.description,/^WorkSuite/); assert.doesNotMatch(ws.title+ws.description,/tenderhub/i);
      assert.match(ws.target_url,/^https:\\/\\/worksuite\\.lk\\/\\?utm_source=/); assert.ok(BRANDS.worksuite.anchors.includes(ws.anchor_text));
      assert.ok(fs.existsSync(ws.poster_path)); assert.match(ws.poster_path,/worksuite-ad-/);
      const th=await content.BacklinkContent.generate(good.id,{kind:'company_profile',withPoster:false},'t');
      assert.equal(th.brand,'tenderhub'); assert.match(th.description,/^TenderHub/); assert.match(th.target_url,/^https:\\/\\/tenderhub\\.lk/);
      await assert.rejects(()=>content.BacklinkContent.generate(good.id,{brand:'worksuite',kind:'tender_promo'},'t'),/company profiles only/);
      await assert.rejects(()=>content.BacklinkContent.generate(good.id,{brand:'nope'},'t'),/Unknown brand/);

      // Policy checks per brand.
      assert.deepEqual(Autonomy.contentProblems(ws),[]); assert.deepEqual(Autonomy.contentProblems(th),[]);
      assert.match(Autonomy.contentProblems({...ws,target_url:'https://tenderhub.lk/'}).join(';'),/does not point to https:\\/\\/worksuite\\.lk/);
      assert.match(Autonomy.contentProblems({...ws,description:ws.description+' TenderHub'}).join(';'),/another brand/);
      assert.match(Autonomy.contentProblems({...th,target_url:'https://worksuite.lk/'}).join(';'),/does not point to https:\\/\\/tenderhub\\.lk/);

      // One listing per website for each brand; neither brand blocks the other.
      await content.BacklinkContent.approve(ws.id,'owner'); await content.BacklinkContent.approve(th.id,'owner');
      assert.equal(await BrandListings.hasListing('worksuite',good.id),false);
      const pw=await worker.BacklinkWorker.queue(ws.id,'live','t'); assert.equal(pw.status,'QUEUED');
      const pt=await worker.BacklinkWorker.queue(th.id,'live','t'); assert.equal(pt.status,'QUEUED');
      assert.equal(await BrandListings.hasListing('worksuite',good.id),true);
      assert.equal((await BrandListings.review('worksuite')).find(x=>x.site_id===good.id).state,'listed');
      const ws2=await content.BacklinkContent.generate(good.id,{brand:'worksuite',withPoster:false},'t'); await content.BacklinkContent.approve(ws2.id,'owner');
      await assert.rejects(()=>worker.BacklinkWorker.queue(ws2.id,'live','t'),/already has a listing/);
      const th2=await content.BacklinkContent.generate(good.id,{kind:'company_profile',withPoster:false},'t'); await content.BacklinkContent.approve(th2.id,'owner');
      await assert.rejects(()=>worker.BacklinkWorker.queue(th2.id,'live','t'),/accepts one listing/);

      // Daily allowance: WorkSuite counts only its own submissions.
      assert.equal(await BrandListings.sentToday('worksuite'),0); assert.equal(await BrandListings.reserve('worksuite',pw.id,1),true);
      await db.execute("UPDATE backlink_publications SET status='SUBMITTED_PENDING_REVIEW', claimed_at=CURRENT_TIMESTAMP WHERE id IN (?,?)",[pw.id,pt.id]);
      assert.equal(await BrandListings.sentToday('worksuite'),1); assert.equal(await BrandListings.reserve('worksuite',999,1),false); assert.equal(await BrandListings.reserve('worksuite',999,2),true);
      assert.equal(await BrandListings.reserve('worksuite',pw.id,1),true,'a retry of the same submission is not counted twice');

      // Link check per brand.
      const live=await monitor.BacklinkMonitor.track(good.id,'${base}/ws',pw.id,'t');
      const row=await db.queryOne("SELECT * FROM backlink_links WHERE id=?",[live.id]);
      assert.equal(row.brand,'worksuite'); assert.equal(row.status,'LIVE'); assert.equal(row.brand_checked_at,null);
      await db.execute("INSERT INTO backlink_links(site_id,page_url,brand) VALUES(?,?,'worksuite')",[good.id,'${base}/th-only']);
      const other=await db.queryOne("SELECT id FROM backlink_links WHERE page_url=?",['${base}/th-only']);
      const checked=await monitor.BacklinkMonitor.check(other.id);
      assert.equal((await db.queryOne("SELECT status FROM backlink_links WHERE id=?",[other.id])).status,'MENTION','a TenderHub link does not count for WorkSuite; the name does');
      assert.equal((await mentions.mentionReport()).totals.tracked,0,'the TenderHub mention report leaves WorkSuite listings out');

      // Cycle step: on, but autonomous operation is not authorized here, so nothing is sent.
      s=await BrandListings.updateSettings('worksuite',{enabled:true,daily_limit:2,contact_email:'hello@worksuite.example'},'owner');
      assert.deepEqual([s.enabled,s.daily_limit,s.contact_email],[true,2,'hello@worksuite.example']);
      assert.match((await BrandListings.tick('t')).worksuite,/autonomous operation is off/);

      // Staff mapping for a website whose TenderHub mapping cannot be reused.
      await assert.rejects(()=>BrandListings.setMapping('worksuite',literal.id,{url:'https://other.example/x',submit_selector:'#go',fields:{'#n':'=WorkSuite'}},'t'),/on the website itself/);
      await assert.rejects(()=>BrandListings.setMapping('worksuite',literal.id,{url:'https://toolvault.example/submit',submit_selector:'#go',fields:{'#n':'=TenderHub.lk'}},'t'),/TenderHub values/);
      await assert.rejects(()=>BrandListings.setMapping('worksuite',manual.id,{url:'https://manual.example/x',submit_selector:'#go',fields:{'#n':'=WorkSuite'}},'t'),/not set up/);
      const set=await BrandListings.setMapping('worksuite',literal.id,{url:'https://toolvault.example/submit',no_login:true,submit_selector:'#go',fields:{'#n':'=WorkSuite','#u':'url','#d':'description','#cat':'=ERP Software'}},'t');
      assert.equal(set.state,'ready');
      assert.equal((await BrandListings.setMapping('worksuite',literal.id,null,'t')).state,'waiting');

      const dash=await BrandListings.dashboard();
      assert.equal(dash.brands.length,1); const b=dash.brands[0];
      assert.equal(b.key,'worksuite'); assert.equal(b.totals.listed,1); assert.equal(b.totals.live_links,1); assert.equal(b.sent_today,1);
      assert.ok(b.posts.length>=2); assert.doesNotMatch(JSON.stringify(dash),/"password"|team@tenderhub\\.lk/);
    `);
    assert.equal(r.status, 0, r.stderr);
  } finally { server.close(); }
});

test("HTTP: the Brands page and API; only the owner switches a brand on", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "brands-http-"));
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const key = randomUUID(), root = "http://127.0.0.1:" + port, base = root + "/api/v1/backlinks";
  const server = spawn(process.execPath, ["dist/index.js"], {
    stdio: "ignore",
    env: { ...process.env, PORT: String(port), NODE_ENV: "production", MARKETING_API_KEY: key, BACKLINK_CREDENTIAL_KEY: SEAL, BACKLINK_AUTONOMY_TIMER: "off", BACKLINK_DISCOVERY_ENABLED: "false", BACKLINK_MODE: "test",
      DATABASE_PATH: path.join(temp, "data.db"), POSTERS_DIR: path.join(temp, "posters"), AI_PROVIDER: "fallback" },
  });
  const call = async (method, route, body, actor = "admin-panel") => {
    const res = await fetch(base + route, { method, headers: { "x-marketing-key": key, "x-marketing-actor": actor, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  };
  try {
    for (let i = 0; i < 120; i++) { if ((await fetch(root + "/health").catch(() => null))?.ok) break; await delay(150); }
    assert.equal((await fetch(base + "/brands")).status, 403);
    const first = await call("GET", "/brands");
    assert.equal(first.status, 200);
    const b = first.json.data.brands[0];
    assert.equal(b.key, "worksuite"); assert.equal(b.settings.enabled, false); assert.equal(b.settings.daily_limit, 1); assert.equal(b.home, "https://worksuite.lk");
    assert.equal(first.json.data.brands.some((x) => x.key === "tenderhub"), false);
    for (const actor of ["claude-mcp", "codex", ""]) assert.equal((await call("PUT", "/brands/worksuite/settings", { enabled: true }, actor)).status, 403, actor);
    assert.equal((await call("PUT", "/brands/tenderhub/settings", { enabled: true })).status, 404);
    assert.equal((await call("PUT", "/brands/worksuite/settings", { daily_limit: 0 })).status, 400);
    const on = await call("PUT", "/brands/worksuite/settings", { enabled: true, daily_limit: 2 });
    assert.equal(on.status, 200); assert.equal(on.json.data.enabled, true); assert.equal(on.json.data.daily_limit, 2);
    assert.equal((await call("POST", "/brands/worksuite/sites/999/preview")).status, 404);

    // A WorkSuite post through the ordinary generate route; the content list shows the brand.
    const site = await call("POST", "/sites", { name: "Brand Fixture", url: "https://example.com/" });
    assert.equal(site.status, 200, site.text);
    const made = await call("POST", `/sites/${site.json.data.id}/generate`, { brand: "worksuite" });
    assert.equal(made.status, 200, made.text); assert.equal(made.json.data.brand, "worksuite"); assert.match(made.json.data.description, /^WorkSuite/);
    assert.equal((await call("POST", `/sites/${site.json.data.id}/generate`, { brand: "other" })).status, 400);
    const plain = await call("POST", `/sites/${site.json.data.id}/generate`, { kind: "company_profile", with_poster: false });
    assert.equal(plain.json.data.brand, "tenderhub");
    const list = (await call("GET", "/content")).json.data;
    assert.deepEqual(list.map((c) => c.brand).sort(), ["tenderhub", "worksuite"]);
    assert.equal(list.find((c) => c.brand === "worksuite").answer_ready.checks.brand_in_opening, true);
    assert.equal((await call("POST", `/brands/worksuite/sites/${site.json.data.id}/preview`)).status, 409, "a manual website has no automation to reuse");

    const page = await (await fetch(root + "/backlinks-admin-advanced.html")).text();
    assert.match(page, /data-section="brands"/); assert.match(page, /backlinks-admin-brands\.js\?v=230/); assert.match(page, /data-nav="brands"/);
    const js = await fetch(root + "/backlinks-admin-brands.js");
    assert.equal(js.status, 200); assert.match(String(js.headers.get("content-security-policy")), /script-src 'self'/);
  } finally { server.kill(); await once(server, "exit").catch(() => {}); fs.rmSync(temp, { recursive: true, force: true }); }
});
