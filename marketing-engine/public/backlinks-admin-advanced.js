"use strict";
// TenderHub Backlinks admin panel. Talks only to this engine's /api/v1/backlinks
// API with the engine key held in sessionStorage. Every value from the server
// is rendered as text (never as HTML). Passwords are sent once and cleared.
(() => {
  const API = "/api/v1/backlinks";
  const $ = (s) => document.querySelector(s);
  const KEY = "tenderhub-backlinks-key";
  let sites = [];
  // Last loaded data, used for the overview stat cards.
  let summaryData = null, scheduleData = null, publications = null;

  function el(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return n;
  }
  const when = (v) => { if (!v) return "—"; const d = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(v) ? v : v.replace(" ", "T") + "Z"); return isNaN(d) ? "—" : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }); };
  const tone = (v) => /^(ok|success|active|registered|connected|signed_in|verified|LIVE)$/.test(v) ? "ok" : /^(failed|error|blocked|LOST)$/.test(v) ? "bad" : /needs_human|reauth|pending|unclear|protected|waiting|untested/.test(v || "") ? "warn" : "";
  const pill = (text, t = tone(text)) => el("span", { class: `pill ${t}` }, text || "—");

  async function api(method, path, body) {
    const res = await fetch(API + path, {
      method, cache: "no-store",
      headers: { "x-marketing-key": sessionStorage.getItem(KEY) || "", "x-marketing-actor": "admin-panel", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 403) { lock("The engine key was not accepted."); throw new Error("Forbidden"); }
    if (!res.ok || json.success === false) throw new Error(json.error || `HTTP ${res.status}`);
    return json.data;
  }

  function result(label, data, bad = false) {
    const text = typeof data === "string" ? data : summarise(data);
    $("#results").prepend(el("li", {}, el("span", { class: "when" }, new Date().toLocaleTimeString()), el("strong", { class: bad ? "error" : "" }, label), " — ", text));
    toast(label, text, bad);
  }
  let toastTimer = null;
  function toast(label, text, bad) {
    const t = $("#toast");
    t.className = `toast${bad ? " bad" : ""}`;
    t.replaceChildren(el("strong", { class: bad ? "error" : "" }, label), " — ", String(text).slice(0, 300));
    t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 9000 : 5000);
  }
  function summarise(d) {
    if (!d || typeof d !== "object") return String(d);
    if (d.status && d.next) return `${d.status}: ${d.next}${d.steps?.length ? ` (${d.steps.map((s) => `${s.step}:${s.outcome}`).join(" → ")})` : ""}`;
    if (d.outcome) return `${d.outcome}${d.challenge && d.challenge !== "none" ? ` / ${d.challenge}` : ""}${d.detail || d.reason ? ` — ${d.detail || d.reason}` : ""}`;
    if ("found" in d) return d.found ? `found “${d.subject}” from ${d.from} → ${d.link}` : d.reason;
    if (d.status) return `${d.status}${d.detail ? ` — ${d.detail}` : ""}`;
    if ("ok" in d) return d.ok ? `connected (${d.messages ?? "?"} messages)` : d.error;
    return JSON.stringify(d).slice(0, 300);
  }
  async function run(label, fn, button) {
    if (button) button.disabled = true;
    try { const d = await fn(); result(label, d); return d; }
    catch (e) { if (e.message !== "Forbidden") result(label, e.message, true); }
    finally { if (button) button.disabled = false; }
  }

  function setLocked(locked) {
    if (locked) document.querySelector("#verification-dialog")?.close();
    document.body.classList.toggle("locked", locked);
    $("#app").hidden = locked; $("#lock").hidden = locked; $("#unlock").hidden = !locked;
    if (locked) $("#mode-ind").hidden = true;
  }
  function lock(message) {
    sessionStorage.removeItem(KEY);
    setLocked(true); $("#status").replaceChildren();
    summaryData = scheduleData = publications = null; sites = [];
    $("#unlock-error").textContent = message || "";
  }

  async function loadStatus() {
    const s = await api("GET", "/summary");
    summaryData = s;
    const mode = $("#mode-ind");
    mode.textContent = s.mode === "live" ? "● Live" : "● Test";
    mode.className = `mode-ind${s.mode === "live" ? " live" : ""}`;
    mode.title = s.mode === "live" ? "LIVE publishing: approved ads are really submitted" : "Test mode: forms are filled, nothing is submitted";
    mode.hidden = false;
    $("#status").replaceChildren(
      pill(s.mode === "live" ? "LIVE publishing" : "TEST mode — nothing submitted", s.mode === "live" ? "bad" : "warn"),
      pill(s.credential_key_configured ? "vault ready" : "vault key missing", s.credential_key_configured ? "ok" : "bad"),
      pill(`egress ${s.network.last_check?.observed_ip || "unchecked"}${s.network.expected_ip ? ` / ${s.network.expected_ip}` : ""}`, s.network.last_check?.ok ? "ok" : "warn"),
      pill(`identity ${s.shared_identity.configured ? s.shared_identity.username : "not set"}`, s.shared_identity.configured ? "ok" : "warn"),
      pill(`gmail ${s.mailboxes?.connected ? "connected" : "not connected"}`, s.mailboxes?.connected ? "ok" : "warn"),
      pill(`${s.sites.total} sites · ${s.logins.success} signed in · ${s.logins.needs_human} need a person`, ""),
    );
    $("#identity-state").textContent = s.shared_identity.configured ? `Saved: ${s.shared_identity.username} (updated ${when(s.shared_identity.updated_at)}). Saving again replaces it.` : "Not set yet.";
  }

  async function loadMailboxes() {
    const rows = await api("GET", "/mailboxes");
    $("#mailboxes").replaceChildren(...(rows.length ? rows.map((m) => el("tr", {},
      el("td", {}, m.email),
      el("td", {}, pill(m.status), m.last_error ? el("span", { class: "err" }, m.last_error) : null),
      el("td", {}, when(m.last_checked_at)),
      el("td", { class: "actions" },
        el("button", { class: "small ghost", onclick: (e) => run(`Test ${m.email_hint}`, () => api("POST", "/mailboxes/test", { email: m.email }), e.target).then(refresh) }, "Test"),
        el("button", { class: "small danger", onclick: (e) => { if (confirm(`Disconnect ${m.email}?`)) run(`Remove ${m.email_hint}`, () => api("POST", "/mailboxes/remove", { email: m.email }), e.target).then(refresh); } }, "Remove")),
    )) : [el("tr", {}, el("td", { colspan: 4, class: "muted" }, "No mailbox connected."))]));
  }

  // Claude connector card (Accounts). The full URL is a secret: it is fetched only on
  // a button press, never put in the Results log or a toast, and hidden again on refresh.
  async function loadConnector() {
    const c = await api("GET", "/connector").catch((e) => { if (e.message === "Forbidden") throw e; return { configured: false }; });
    $("#connector-state").replaceChildren(
      pill(c.configured ? (c.running ? "ready" : "not running") : "not set up", c.configured && c.running ? "ok" : "warn"),
      c.host ? ` ${c.transport} · ${c.host}` : " Ask an operator to deploy the connector.");
    $("#connector-url").textContent = c.url_masked || "—";
    $("#connector-copy").disabled = $("#connector-show").disabled = !c.configured;
  }
  async function revealConnector(button) {
    button.disabled = true;
    try { const c = await api("POST", "/connector/reveal", {}); if (!c.url) throw new Error("The connector is not set up."); return c.url; }
    catch (e) { if (e.message !== "Forbidden") toast("Claude connector", e.message, true); return null; }
    finally { button.disabled = false; }
  }
  $("#connector-copy").addEventListener("click", async (e) => {
    const url = await revealConnector(e.currentTarget);
    if (!url) return;
    try { await navigator.clipboard.writeText(url); toast("Claude connector", "URL copied. Paste it as the Server URL in Claude's Add custom connector."); }
    catch { $("#connector-url").textContent = url; toast("Claude connector", "Copy was blocked by the browser; the URL is shown instead."); }
  });
  $("#connector-show").addEventListener("click", async (e) => {
    const url = await revealConnector(e.currentTarget);
    if (url) $("#connector-url").textContent = url;
  });

  function siteRow(s) {
    const hasCred = s.has_credential;
    const verifying = ["pending_verification", "registration_unclear"].includes(s.account_status);
    const act = (label, method, path, body) => (e) => run(`${s.domain}: ${label}`, () => api(method, path, body), e.target).then(refresh);
    return el("tr", {},
      el("td", {}, el("strong", {}, s.priority ? `[${s.priority}] ` : "", s.name), el("span", { class: "sub" }, s.domain, s.category ? ` · ${s.category}` : ""),
        s.last_error ? el("span", { class: "err", title: s.last_error }, s.last_error.slice(0, 140)) : null),
      el("td", {}, pill(s.cloudflare_status), el("span", { class: "sub" }, `publishing: ${s.automation_policy === "browser_permitted" ? "allowed" : s.automation_policy || "manual"}${s.publish_config ? " · form mapped" : ""}`), s.challenge_status && !["none", "unknown"].includes(s.challenge_status) ? el("span", { class: "sub" }, s.challenge_status) : null),
      el("td", {}, pill(s.login_status), el("span", { class: "sub" }, `session: ${s.session_status || "none"}`)),
      el("td", {}, pill(s.account_status), el("span", { class: "sub" }, s.auto_register ? "auto-register on" : "auto-register off")),
      el("td", {}, hasCred ? (s.uses_shared_identity ? "account identity" : (s.account_email || "own")) : el("span", { class: "muted" }, "none")),
      el("td", { class: "actions" },
        el("button", { class: "small ghost", onclick: () => openCred(s) }, "Credential"),
        el("button", { class: "small ghost", onclick: () => openReg(s) }, "Registration"),
        el("button", { class: "small ghost", onclick: act("Chromium check", "POST", `/sites/${s.id}/verification/check`) }, "Chromium check"),
        el("button", { class: "small", onclick: e => openVerification(s,e.target) }, "Verify in browser"),
        el("button", { class: "small ghost", onclick: act("probe", "POST", `/sites/${s.id}/probe`) }, "Probe"),
        el("button", { class: "small ghost", onclick: act("make post", "POST", `/sites/${s.id}/generate`, { kind: "company_profile" }) }, "Make post"),
        s.automation_policy === "browser_permitted" || s.automation_policy === "api"
          ? el("button", { class: "small danger", onclick: act("stop publishing", "PUT", `/sites/${s.id}/automation`, { policy: "manual" }) }, "Stop publishing")
          : el("button", { class: "small ghost", disabled: !s.publish_config, title: s.publish_config ? "" : "Map the form first (Claude: backlinks_set_form_mapping)",
              onclick: (e) => { if (window.confirm(`Allow the engine to publish on ${s.domain}?\n\nI checked this site's terms: they allow us to post our business listing / ads this way. This is recorded with my name.`)) act("allow publishing", "PUT", `/sites/${s.id}/automation`, { policy: "browser_permitted", terms_confirmed: true })(e); } }, "Allow publishing"),
        el("button", { class: "small", disabled: !hasCred, title: hasCred ? "" : "Set a credential first", onclick: act("auto sign-in", "POST", `/sites/${s.id}/ensure-account`) }, "Auto sign-in"),
        el("button", { class: "small ghost", disabled: !hasCred, onclick: act("find verification email", "POST", `/sites/${s.id}/verification-email`) }, "Check email"),
        verifying ? el("button", { class: "small", onclick: act("verify email", "POST", `/sites/${s.id}/verify-email`) }, "Verify email") : null,
      ));
  }

  function renderSites() {
    const q = $("#filter").value.trim().toLowerCase();
    const needs = $("#needs-person").checked; const withCred = $("#with-cred").checked;
    const shown = sites.filter((s) => (!q || `${s.name} ${s.domain} ${s.category || ""}`.toLowerCase().includes(q))
      && (!needs || ["needs_human", "reauth_required"].includes(s.login_status) || !["none", "unknown"].includes(s.challenge_status))
      && (!withCred || s.has_credential));
    $("#count").textContent = `${shown.length} of ${sites.length}`;
    $("#sites").replaceChildren(...shown.slice(0, 300).map(siteRow));
  }

  async function loadSites() { sites = await api("GET", "/sites"); renderSites(); }
  async function loadActivity() {
    const rows = await api("GET", "/activity?limit=40");
    const item = (a) => el("li", {}, el("span", { class: "when" }, when(a.created_at)), el("strong", {}, a.action), ` ${a.entity_type} #${a.entity_id} · ${a.actor}`);
    $("#activity").replaceChildren(...rows.map(item));
    $("#ov-activity").replaceChildren(...rows.slice(0, 8).map(item));
  }
  // Images need the key header, so they are fetched and shown as blob URLs.
  async function image(path) {
    const res = await fetch(API + path, { cache: "no-store", headers: { "x-marketing-key": sessionStorage.getItem(KEY) || "" } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    return URL.createObjectURL(await res.blob());
  }
  function show(img, url) { if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src); img.src = url; img.hidden = false; }
  $("#poster-preview").addEventListener("click", (e) => run("Poster preview", async () => {
    show($("#poster-img"), await image(`/poster/preview?format=${$("#poster-format").value}&variant=${$("#poster-variant").value}`));
    return "rendered";
  }, e.target));
  async function loadPosts() {
    const [rows, submitted] = await Promise.all([api("GET", "/content"), api("GET", "/publications")]);
    if (!rows.length) { $("#posts").replaceChildren(el("tr", {}, el("td", { colspan: "4", class: "muted" }, "No posts yet."))); return; }
    $("#posts").replaceChildren(...rows.slice(0, 60).map((c) => {
      const act = (label, method, path, body) => (e) => run(`${c.domain}: ${label}`, () => api(method, path, body), e.target).then(refresh);
      const viewPoster = (e) => run(`${c.domain}: poster`, async () => {
        show($("#poster-img"), await image(`/content/${c.id}/poster`));
        $("#poster-img").scrollIntoView({ block: "center" });
        return "shown in the Ad poster card";
      }, e.target);
      const sent = submitted.find(p => p.site_id === c.site_id && p.mode === "live" && ["PUBLISHED", "SUBMITTED_PENDING_REVIEW", "NEEDS_REVIEW", "PUBLISHING", "QUEUED", "RETRY"].includes(p.status));
      const publishLive = e => run(c.domain + ": publish live", async () => {
        const queued = await api("POST", "/content/" + c.id + "/publish", { mode: "live" });
        if (queued.status === "QUEUED") await api("POST", "/worker/run", { limit: 5 });
        return "Live publication requested. See the submission status below.";
      }, e.target).then(refresh);
      const desc = c.description.length > 220 ? `${c.description.slice(0, 220)}…` : c.description;
      return el("tr", {},
        el("td", {}, c.site_name, el("span", { class: "sub" }, c.domain)),
        el("td", {}, el("strong", {}, c.title), el("span", { class: "desc" }, desc), el("span", { class: "sub" }, `Link: ${c.target_url} · anchor “${c.anchor_text}”`)),
        el("td", {}, pill(c.status)),
        el("td", {}, el("div", { class: "actions" },
          c.poster_path ? el("button", { class: "small ghost", onclick: viewPoster }, "Poster") : null,
          c.status === "PENDING_APPROVAL" ? el("button", { class: "small ghost", onclick: act("approve", "POST", `/content/${c.id}/approve`) }, "Approve") : null,
          c.status === "APPROVED" ? sent ? pill(sent.status) : el("button", { class: "small ghost", onclick: publishLive }, "Publish live") : null)));
    }));
  }
  // ---- daily posters ----
  async function loadSchedule() {
    const s = await api("GET", "/schedule");
    scheduleData = s;
    const f = $("#schedule-form");
    f.enabled.checked = s.enabled;
    f.daily_posters.max = s.daily_ceiling; f.daily_posters.value = s.daily_posters; f.per_site_weekly_limit.value = s.per_site_weekly_limit; f.slot_hour.value = s.slot_hour;
    for (const box of f.querySelectorAll("input[name=day]")) box.checked = s.slot_days.includes(box.value);
    const t = s.today_counts;
    $("#schedule-state").textContent = `${s.enabled ? "On" : "Off"} · ${s.mode} mode · today ${s.today}${s.posting_day ? "" : " (not a posting day)"}: ${t.posters_generated} poster(s), ${t.websites_selected} website(s)`
      + ` · ${t.websites_remaining} eligible website(s) left · next ${s.next_run_at ? when(s.next_run_at) : "—"} · ${s.designs_left} unused designs${s.last_result ? ` · last: ${s.last_result}` : ""}`;
    const todayRows = () => (s.today_posters.length ? s.today_posters.map((r) => el("tr", {},
      el("td", {}, "Poster " + r.slot, el("span", { class: "sub" }, r.design_key || "")), el("td", {}, r.site_name || "—"),
      el("td", {}, pill(r.publication_status || r.run_status || r.status)), el("td", {}, el("span", { class: "sub" }, r.detail || r.live_url || ""))))
      : [el("tr", {}, el("td", { colspan: "4", class: "muted" }, "No posters today yet."))]);
    $("#schedule-runs").replaceChildren(...todayRows());
    $("#ov-today").replaceChildren(...todayRows());
    $("#schedule-days").replaceChildren(...(s.history.length ? s.history.map((d) => el("tr", {}, el("td", {}, d.day),
      ...[d.posters_generated, d.websites_selected, d.waiting_approval, d.submitted_waiting_site, d.live_verified, d.needs_check, d.failed + d.rejected, d.no_website].map((n) => el("td", {}, String(n)))))
      : [el("tr", {}, el("td", { colspan: "9", class: "muted" }, "No daily posters yet."))]));
  }
  $("#schedule-form").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    const body = { enabled: f.enabled.checked, daily_posters: Number(f.daily_posters.value), per_site_weekly_limit: Number(f.per_site_weekly_limit.value),
      slot_hour: Number(f.slot_hour.value), slot_days: [...f.querySelectorAll("input[name=day]:checked")].map((b) => b.value) };
    run("Save schedule", () => api("PUT", "/schedule", body), f.querySelector("button[type=submit]")).then(refresh);
  });
  $("#schedule-run").addEventListener("click", (e) => run("Make today's posters now", async () => (await api("POST", "/schedule/run")).note, e.target).then(refresh));

  // ---- published posters ----
  const safeUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
  async function loadPublished() {
    const [pubs, identification] = await Promise.all([api("GET", "/publications"), api("GET", "/identification")]);
    publications = pubs;
    const states = new Map(identification.publications.map(p => [p.id, p]));
    const newest = identification.notifications[0];
    if (newest && newest.id > Number(localStorage.getItem("backlink-notification-seen") || 0)) {
      toast(newest.action === "LINK_ACTIVE" ? "Listing is active" : "Listing link lost", newest.site_name || "Check the publication below", newest.action === "LINK_LOST");
      localStorage.setItem("backlink-notification-seen", String(newest.id));
    }
    $("#listing-notifications").replaceChildren(...identification.notifications.slice(0, 8).map(n => el("p", {}, pill(n.action === "LINK_ACTIVE" ? "ACTIVE" : "LOST", n.action === "LINK_ACTIVE" ? "ok" : "bad"), " ", n.site_name || "Listing", " · ", when(n.created_at))));
    const rows = publications.filter(p => p.mode === "live");
    $("#publication-counts").textContent = rows.length + " real publication records | " + rows.filter(p => states.get(p.id)?.link_status === "LIVE").length + " verified active | " + rows.filter(p => p.status === "SUBMITTED_PENDING_REVIEW").length + " awaiting site review";
    $("#published").replaceChildren(...(rows.length ? rows.map((p) => {
      const tracking = states.get(p.id);
      let scan = {}; try { scan = JSON.parse(tracking?.identification_json || "{}"); } catch {}
      const verification = tracking?.link_status || scan.state || "NOT CHECKED";
      const live = p.live_url && safeUrl(p.live_url);
      const verified = verification === "LIVE";
      const failed = ["FAILED", "FAILED_VERIFICATION", "CANCELLED"].includes(p.status);
      const notSubmitted = ["QUEUED", "RETRY", "PUBLISHING", "AWAITING_MANUAL", "NEEDS_HUMAN"].includes(p.status) || failed;
      const dash = safeUrl(p.dashboard_url) || safeUrl(p.login_url) || safeUrl(p.site_url) || "https://" + p.domain;
      const dashLabel = p.dashboard_url ? "Site dashboard" : p.login_url ? "Site account (login)" : "Website home";
      const track = el("ol", { class: "track" },
        el("li", { class: "done" }, "Poster & post"),
        el("li", { class: failed ? "bad" : notSubmitted ? "active" : "done" }, failed ? "Not accepted" : notSubmitted ? (p.status === "AWAITING_MANUAL" ? "Not submitted" : "Queued") : "Submitted"),
        el("li", { class: notSubmitted ? "" : verified || (p.status === "PUBLISHED" && live) ? "done" : "active" }, "Site reviewing"),
        el("li", { class: verified ? "done" : p.status === "PUBLISHED" && live ? "active" : "" }, verified ? "Live · verified" : p.status === "PUBLISHED" && live ? "Live · not verified" : "Live"));
      const viewPoster = (e) => run(`${p.domain}: poster`, async () => { show($("#poster-img"), await image(`/content/${p.content_id}/poster`)); $("#poster-img").scrollIntoView({ block: "center" }); return "shown in the Ad poster card"; }, e.target);
      const record = (e) => { const u = window.prompt(`Live listing URL on ${p.domain}`); if (!u) return; run(`${p.domain}: record live URL`, () => api("POST", `/publications/${p.id}/manual-url`, { live_url: u.trim() }), e.target).then(refresh); };
      const setDash = (e) => { const u = window.prompt(`Page on ${p.domain} where TenderHub's listing can be seen (account / "My listings" page)`, p.dashboard_url || ""); if (u === null) return; run(`${p.domain}: dashboard URL`, () => api("PUT", `/sites/${p.site_id}`, { dashboard_url: u.trim() }), e.target).then(refresh); };
      const proof = (e) => run(`${p.domain}: proof`, async () => {
        $("#proof-title").textContent = `${p.site_name} — publication #${p.id}`;
        $("#proof-text").textContent = `Status ${p.status}. Listing check: ${verification}${scan.reason ? " — " + scan.reason : ""}. ${verified ? "The public listing was fetched and its TenderHub link verified." : "Not verified as public yet: the screenshot shows only what the site answered when the form was sent."}`;
        const shot = await image(`/publications/${p.id}/artifact`).catch(() => null);
        $("#proof-shot").hidden = !shot; $("#proof-shot-none").hidden = !!shot; if (shot) show($("#proof-shot"), shot);
        const poster = p.poster_path ? await image(`/content/${p.content_id}/poster`).catch(() => null) : null;
        $("#proof-poster").hidden = !poster; $("#proof-poster-none").hidden = !!poster; if (poster) show($("#proof-poster"), poster);
        $("#proof-live").hidden = !live; if (live) $("#proof-live").href = live;
        $("#proof-dash").href = dash; $("#proof-dash").textContent = "Open " + dashLabel.toLowerCase();
        $("#proof-dialog").showModal();
        return "opened";
      }, e.target);
      return el("tr", {},
        el("td", {}, el("strong", {}, p.site_name), el("span", { class: "sub" }, `#${p.id} · ${when(p.updated_at || p.created_at)}`)),
        el("td", {}, track, el("span", { class: "sub" }, pill(p.status), " Listing check: ", verification, " · ", when(tracking?.last_checked_at || scan.checked_at)),
          p.review_note ? el("span", { class: "sub" }, p.review_note) : null, scan.reason ? el("span", { class: "sub" }, "Public URL check: " + scan.reason) : null, p.last_error ? el("span", { class: "err" }, p.last_error.slice(0, 160)) : null),
        el("td", {}, live ? el("a", { href: live, target: "_blank", rel: "noopener noreferrer" }, verified ? "Live listing ↗" : "Listing URL ↗") : el("span", { class: "muted" }, "No public listing URL yet"),
          el("span", { class: "sub" }, el("a", { href: dash, target: "_blank", rel: "noopener noreferrer" }, dashLabel + " ↗")),
          el("span", { class: "sub" }, !p.poster_path ? "No poster attached" : p.poster_upload_configured ? "Poster upload configured; public display not verified" : "Poster made; image upload not configured")),
        el("td", {}, el("div", { class: "actions" },
          el("button", { class: "small", onclick: proof }, "Proof"),
          el("button", { class: "small ghost", onclick: viewPoster }, "Poster"),
          el("button", { class: "small ghost", onclick: setDash }, p.dashboard_url ? "Change dashboard URL" : "Set dashboard URL"),
          ["SUBMITTED_PENDING_REVIEW", "AWAITING_MANUAL", "NEEDS_REVIEW"].includes(p.status) ? el("button", { class: "small ghost", onclick: record }, "Record live URL") : null)));
    }) : [el("tr", {}, el("td", { colspan: "4", class: "muted" }, "Nothing published yet."))]));
  }

  // ---- free-site finder ----
  let finderTimer = null;
  const VERDICT = { ready_to_map: ["Ready to map", "ok"], needs_review: ["Needs review", "warn"], blocked: ["Blocked", "bad"] };
  function step(n, title, value, caption, state) {
    return el("li", { class: `step ${state}` }, el("span", { class: "step-n" }, state === "done" ? "✓" : String(n)),
      el("div", {}, el("strong", {}, title), el("span", { class: "step-v" }, value), el("span", { class: "step-c" }, caption)));
  }
  async function loadFinder() {
    const d = await api("GET", "/discovery");
    const run = d.runs[0]; const sm = d.summary;
    const checked = sm.candidates - sm.waiting_check;
    $("#finder-steps").replaceChildren(
      step(1, "Read catalog", run ? fmt(run.scanned) + " directories" : "—", "Public free-directory catalog (submitmystartup.com)", d.finding ? "active" : run ? "done" : ""),
      step(2, "Apply rules", run ? fmt(run.matched) + " matched" : "—", "Free, no CAPTCHA or badge, global or Sri Lanka", d.finding ? "active" : run ? "done" : ""),
      step(3, "Add new sites", run ? fmt(run.added) + " added" : "—", run ? fmt(run.already_known) + " already known · max 5 a run" : "New domains only, max 5 a run", d.finding ? "" : run ? "done" : ""),
      step(4, "Auto-check", fmt(checked) + " / " + fmt(sm.candidates), d.checking ? "Checking " + (d.candidates.find((c) => c.site_id === d.checking_site_id)?.name || "…") : "Form + terms read by the VPS browser", d.checking ? "active" : sm.candidates && !sm.waiting_check ? "done" : ""),
      step(5, "Verdict", fmt(sm.ready_to_map) + " ready", fmt(sm.needs_review) + " need review · " + fmt(sm.blocked) + " blocked", checked ? "done" : ""),
      step(6, "Staff enables", fmt(sm.automated) + " automated", "Map form → test fill → staff switches on", sm.automated ? "done" : ""));
    $("#finder-state").textContent = d.finding ? "Reading the catalog…" : d.checking ? "Checking sites…" : sm.candidates ? `${sm.candidates} candidates` : "";
    $("#nav-count-finder").textContent = sm.ready_to_map ? String(sm.ready_to_map) : "";
    $("#finder-source").textContent = "Source: " + d.source;
    $("#finder-rules").replaceChildren(...d.rules.map((r) => el("li", {}, r)));
    $("#finder-runs").replaceChildren(...(d.runs.length ? d.runs.map((r) => el("tr", {},
      el("td", {}, "#" + r.id, el("span", { class: "sub" }, r.actor === "SYSTEM_DISCOVERY" ? "daily automatic" : "on request")),
      el("td", {}, when(r.started_at)), el("td", {}, fmt(r.scanned)), el("td", {}, fmt(r.matched)), el("td", {}, fmt(r.already_known)), el("td", {}, fmt(r.added)),
      el("td", {}, pill(r.status, r.status === "done" ? "ok" : r.status === "failed" ? "bad" : "warn"), r.error ? el("span", { class: "err" }, r.error) : null)))
      : [el("tr", {}, el("td", { colspan: "7", class: "muted" }, "No finder runs recorded yet. Press “Find free sites”."))]));
    $("#finder-candidates").replaceChildren(...(d.candidates.length ? d.candidates.map((c) => {
      const v = VERDICT[c.verdict];
      const next = c.automation_suspended ? "Automation paused: review this finding" : c.automated ? "Automated posting on" : c.verdict === "ready_to_map" ? (c.has_form_mapping ? "Mapped: test fill, then staff enables" : "Map the form (Claude: map-site-form)")
        : c.verdict === "needs_review" ? "A person reviews the site" : c.verdict === "blocked" ? "Stays manual (not automated)" : "Waiting for the check";
      const recheck = (e) => run(`Check ${c.domain}`, async () => { await api("POST", "/discovery/check", { site_ids: [c.site_id] }); pollFinder(); return "check started"; }, e.target);
      return el("tr", {},
        el("td", {}, el("strong", {}, c.name), el("span", { class: "sub" }, el("a", { href: safeUrl(c.url) || "#", target: "_blank", rel: "noopener noreferrer" }, c.domain)),
          el("span", { class: "sub" }, (c.run_id ? "Run #" + c.run_id : "Earlier run") + " · " + when(c.created_at))),
        el("td", {}, pill(c.stage, c.stage === "checked" ? "ok" : "warn")),
        el("td", {}, c.stage !== "checked" ? el("span", { class: "muted" }, "—") : c.page_challenge && c.page_challenge !== "none" ? pill(c.page_challenge, "bad")
          : el("span", {}, `${fmt(c.form_count)} form(s) · ${fmt(c.field_count)} visible fields`)),
        el("td", {}, c.stage !== "checked" ? el("span", { class: "muted" }, "—") : c.terms_flags.length ? el("div", { class: "status" }, ...c.terms_flags.map((x) => pill(x.replace(/_/g, " "), x === "forbids_automation" ? "bad" : "warn"))) : el("span", {}, "No flags"),
          c.terms_url && safeUrl(c.terms_url) ? el("span", { class: "sub" }, el("a", { href: safeUrl(c.terms_url), target: "_blank", rel: "noopener noreferrer" }, "Terms page")) : c.stage === "checked" ? el("span", { class: "sub" }, "No terms page found") : null),
        el("td", {}, v ? pill(v[0], v[1]) : el("span", { class: "muted" }, "—"), c.verdict_reason ? el("span", { class: "sub" }, c.verdict_reason) : null),
        el("td", {}, el("span", {}, next), el("div", { class: "actions" }, el("button", { class: "small ghost", onclick: recheck, disabled: d.checking }, "Check again"))));
    }) : [el("tr", {}, el("td", { colspan: "6", class: "muted" }, "No candidates yet."))]));
    clearTimeout(finderTimer);
    if (d.finding || d.checking) finderTimer = setTimeout(() => void loadFinder().catch(() => {}), 4000);
    return d;
  }
  const pollFinder = () => { clearTimeout(finderTimer); finderTimer = setTimeout(() => void loadFinder().catch(() => {}), 800); };

  // ---- published poster links + Excel export ----
  async function loadPublishedLinks() {
    const [live, all] = await Promise.all([api("GET", "/published-links"), api("GET", "/published-links?scope=all")]);
    $("#links-note").textContent = `${live.length} published link(s) from ${all.length} real submission(s). ${all.length - live.length} still under the site's review (no public link yet). Only links the engine found or a person recorded are listed.`;
    $("#published-links").replaceChildren(...(live.length ? live.map((r) => {
      const u = safeUrl(r.listing_url);
      return el("tr", {}, el("td", {}, el("strong", {}, r.site_name), el("span", { class: "sub" }, r.domain)),
        el("td", {}, u ? el("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, u) : r.listing_url),
        el("td", {}, pill(r.verified.startsWith("Yes") ? "verified" : r.verified, r.verified.startsWith("Yes") ? "ok" : "warn")),
        el("td", {}, when(r.last_checked)));
    }) : [el("tr", {}, el("td", { colspan: "4", class: "muted" }, "No published link yet."))]));
  }
  async function download(scope, button) {
    return run(scope === "all" ? "Export all submissions" : "Export published links", async () => {
      const res = await fetch(API + "/published-links/export.xlsx" + (scope === "all" ? "?scope=all" : ""), { cache: "no-store", headers: { "x-marketing-key": sessionStorage.getItem(KEY) || "" } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      const name = (res.headers.get("content-disposition") || "").match(/filename="([^"]+)"/)?.[1] || "tenderhub-published-links.xlsx";
      const url = URL.createObjectURL(await res.blob());
      const a = el("a", { href: url, download: name }); document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return `downloaded ${name}`;
    }, button);
  }

  // ---- automation control (1.0.64) ----
  const STATE_LABEL = { available: "Available", awaiting_staff: "Waiting for staff", pending: "Pending", live: "Live", failed: "Failed", manual_action: "Needs a person", needs_review: "Needs review", not_automated: "Not automated", disabled: "Off", excluded: "Excluded" };
  async function loadControl() {
    const [o, sources, lib] = await Promise.all([api("GET", "/overview"), api("GET", "/discovery/sources"), api("GET", "/posters")]);
    const t = o.totals;
    const card = (label, value, cap, href) => el("a", { class: "stat", href: href || "#control" }, el("div", { class: "stat-label" }, label), el("div", { class: "stat-num" }, fmt(value)), el("div", { class: "stat-cap" }, cap || ""));
    $("#ctl-stats").replaceChildren(
      card("Discovered websites", t.discovered_websites, `${fmt(t.excluded)} excluded (kept as history)`, "#websites"),
      card("Available today", t.available, "Eligible for the next daily ad"),
      card("Used", t.used, "Live or pending listing"),
      card("Pending submissions", t.pending_submissions, "Submitted or queued, site reviewing", "#posts"),
      card("Live backlinks", t.live_backlinks, `${fmt(t.tracked_listings)} tracked · ${fmt(t.direct_backlinks)} direct · ${fmt(t.redirect_backlinks)} redirects · ${fmt(t.live_nofollow)} nofollow · ${fmt(t.text_mentions)} text-only · ${fmt(t.lost_links)} lost · ${fmt(t.expired_listings)} expired`, "#posts"),
      card("Failed submissions", t.failed_submissions, "Last attempt failed", "#posts"),
      card("Needs a person", t.manual_attention, `Sign-in, CAPTCHA, Cloudflare, terms · ${fmt(t.needs_review)} more need review`),
      card("New sites for staff", t.awaiting_staff, "Checked clean, waiting to be enabled"));
    $("#ctl-approve-count").textContent = `${fmt(t.waiting_approval)} waiting · auto-approval ${o.auto_approve ? "ON (operator unlock)" : "locked off"}`;
    $("#ctl-approve").disabled = !t.waiting_approval;
    $("#nav-count-approve").textContent = t.waiting_approval ? String(t.waiting_approval) : "";
    const d = o.duplicate_prevention;
    $("#ctl-dupes").replaceChildren(
      el("li", {}, `${fmt(d.one_listing_locks)} website(s) hold their one listing (database lock: a second listing cannot be recorded)`),
      el("li", {}, `${fmt(d.duplicates_refused)} duplicate submission(s) refused`),
      el("li", {}, `${fmt(d.unique_posters)} unique posters (one image and one design per format, never generated twice)`),
      el("li", {}, "A listing URL can be recorded only once; a pending submission is never sent again"));
    $("#ctl-reports").replaceChildren(...(o.reports.length ? o.reports.map((r) => {
      const x = r.report || {}; const disc = x.discovery || {}; const post = x.posting || {};
      const added = typeof disc === "object" ? [...(Array.isArray(disc.catalog?.added) ? disc.catalog.added : []), ...(disc.staff_sources?.added || [])].length : 0;
      return el("tr", {}, el("td", {}, r.day_key), el("td", {}, pill(r.status)), el("td", {}, String((x.eligible_before || []).length)),
        el("td", {}, typeof disc === "string" ? disc : `${added} new site(s), ${disc.checked || 0} checked`),
        el("td", {}, String(post.assigned ?? 0)), el("td", {}, `${post.reused ?? 0} / ${post.rendered ?? 0}`), el("td", {}, String(x.waiting_approval ?? "—")),
        el("td", {}, el("span", { class: "sub" }, (x.errors || []).join("; ") || "—")));
    }) : [el("tr", {}, el("td", { colspan: "8", class: "muted" }, "No daily report yet. The first one is written by the next daily run."))]));
    const siteRows = (rows, empty) => rows.length ? rows.slice(0, 60).map((r) => el("tr", {}, el("td", {}, r.name, el("span", { class: "sub" }, r.domain)), el("td", {}, pill(STATE_LABEL[r.state] || r.state), el("span", { class: "sub" }, r.reason || r.last_status || ""))))
      : [el("tr", {}, el("td", { colspan: "2", class: "muted" }, empty))];
    $("#ctl-staff").replaceChildren(...siteRows(o.queues.staff_review, "No new website waiting for staff."));
    $("#ctl-manual").replaceChildren(...siteRows(o.queues.manual_action, "Nothing needs a person."));
    $("#ctl-verify").replaceChildren(...(o.queues.verification_review.length ? o.queues.verification_review.map((l) => { const u = safeUrl(l.page_url); return el("tr", {},
      el("td", {}, u ? el("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, l.domain) : l.domain), el("td", {}, el("span", { class: "sub" }, l.last_error || "")), el("td", {}, when(l.last_checked_at))); })
      : [el("tr", {}, el("td", { colspan: "3", class: "muted" }, "No blocked link checks."))]));
    $("#ctl-sources").replaceChildren(...(sources.length ? sources.slice(0, 40).map((x) => el("tr", {}, el("td", {}, x.url, el("span", { class: "sub" }, [x.kind, x.region, x.label].filter(Boolean).join(" · "))),
      el("td", {}, pill(x.status)), el("td", {}, el("span", { class: "sub" }, x.result || (x.verdict ? `check: ${x.verdict}` : "Waiting for the daily job")))))
      : [el("tr", {}, el("td", { colspan: "3", class: "muted" }, "No staff sources yet."))]));
    const ps = lib.stats;
    $("#ctl-poster-stats").textContent = `${fmt(ps.total)} saved · ${fmt(ps.unused)} never used · ${fmt(ps.used)} used · ${fmt(ps.submissions_with_poster)} submissions`;
    $("#ctl-posters").replaceChildren(...(lib.posters.length ? lib.posters.slice(0, 40).map((p) => {
      const img = el("img", { alt: p.title || "Poster", hidden: true, class: "poster-thumb" });
      const btn = el("button", { type: "button", class: "ghost", onclick: (e) => run(`Poster #${p.id}`, async () => { show(img, await image(`/posters/${p.id}/image`)); e.target.hidden = true; return "shown"; }, e.target) }, "View");
      return el("tr", {}, el("td", {}, String(p.id)), el("td", {}, btn, img), el("td", {}, p.title || "—", el("span", { class: "sub" }, p.description || "")), el("td", {}, p.format),
        el("td", {}, `${p.use_count}×`), el("td", {}, el("span", { class: "sub" }, p.used_on || "not used yet")));
    }) : [el("tr", {}, el("td", { colspan: "6", class: "muted" }, "The library fills on the next daily run."))]));
  }
  $("#ctl-refresh").addEventListener("click", (e) => run("Refresh", async () => { await loadControl(); return "updated"; }, e.target));
  $("#ctl-approve").addEventListener("click", (e) => {
    const n = ($("#ctl-approve-count").textContent.match(/^\d+/) || ["0"])[0];
    if (!confirm(`Approve all ${n} waiting ad(s)? Each one will then be submitted to its website. This is recorded with your name.`)) return;
    run("Approve waiting ads", async () => `${(await api("POST", "/schedule/approve-pending", {})).approved} approved`, e.target).then(refresh);
  });
  $("#ctl-sources-form").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    const body = { urls: f.urls.value, kind: f.kind.value, region: f.region.value || undefined, label: f.label.value || undefined };
    run("Add to discovery", async () => { const r = await api("POST", "/discovery/sources", body); return `${r.added.length} added, ${r.skipped.length} skipped`; }, f.querySelector("button[type=submit]"))
      .then(() => { f.urls.value = ""; return loadControl(); });
  });

  // ---- autonomous operation (2.0.0) ----
  const linkCell = (u) => u ? el("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, u.replace(/^https?:\/\//, "").slice(0, 60)) : "—";
  const emptyRow = (n, text) => [el("tr", {}, el("td", { colspan: String(n), class: "muted" }, text))];
  async function loadAutonomy() {
    const [d, ads, links] = await Promise.all([api("GET", "/autonomy"), api("GET", "/sheets/poster-ads"), api("GET", "/sheets/live-links")]);
    const s = d.state;
    const card = (label, value, cap) => el("div", { class: "stat" }, el("div", { class: "stat-label" }, label), el("div", { class: "stat-num" }, value), el("div", { class: "stat-cap" }, cap || ""));
    const state = s.emergency_stop ? "STOPPED" : s.active ? "ON" : s.env_disabled ? "OFF (operator)" : s.authorized && !s.enabled ? "OFF" : s.authorized ? "OFF" : "Not authorized";
    $("#au-stats").replaceChildren(
      card("Autonomous operation", state, s.emergency_stop ? `Stopped by ${s.stopped_by || "—"}: ${s.stop_reason || ""}` : `${s.mode} mode · policy ${s.policy_version}`),
      card("Last cycle", s.last_cycle_status || "—", s.last_cycle_at ? `${when(s.last_cycle_at)} · next ${when(s.next_cycle_at)}` : "No cycle yet"),
      card("Success rate (30 days)", d.success.success_rate == null ? "—" : `${d.success.success_rate}%`, `${fmt(d.success.last_30_days?.published)} live · ${fmt(d.success.last_30_days?.pending)} pending · ${fmt(d.success.last_30_days?.failed)} failed`),
      card("Eligible websites", fmt(d.eligible_sites.length), "Can take the next ad"),
      card("Sites set up by policy", fmt(d.decisions.configured || 0), `${fmt(d.decisions.skipped || 0)} skipped · ${fmt(d.decisions.error || 0)} errors`),
      card("Failures in a row", fmt(s.consecutive_failures), s.consecutive_failures ? "Waiting longer between cycles (backoff)" : "Healthy"));
    $("#nav-count-auto").textContent = s.emergency_stop ? "STOP" : s.active ? "ON" : "";
    $("#au-stop-state").textContent = s.emergency_stop ? `on since ${when(s.stopped_at)}` : "off";
    $("#au-stop").hidden = !!s.emergency_stop; $("#au-resume").hidden = !s.emergency_stop;
    $("#au-auth-state").textContent = s.authorized ? `authorized by ${s.authorized_by} · ${when(s.authorized_at)}` : "not authorized";
    $("#au-auth-form").confirm.placeholder = d.confirm_phrase;
    $("#au-disable").hidden = !s.enabled;
    $("#au-auth-text").textContent = s.active ? "Autonomous publishing is ON under the policy below. Switch it off here, or use the emergency stop to halt submissions at once." : "Autonomous publishing is off until the owner authorizes it. Type the phrase exactly; your authorization, the time and the policy version are recorded.";
    const f = $("#au-settings");
    for (const k of ["cycle_minutes", "configure_per_cycle", "check_per_cycle", "review_retry_days"]) if (document.activeElement !== f[k]) f[k].value = s.settings[k];
    f.accept_terms_checkbox.checked = !!s.settings.accept_terms_checkbox; f.try_submit_pages.checked = !!s.settings.try_submit_pages;
    $("#au-eligible-count").textContent = `${d.eligible_sites.length} now`;
    $("#au-eligible").replaceChildren(...(d.eligible_sites.length ? d.eligible_sites.map((x) => el("tr", {}, el("td", {}, x.name, el("span", { class: "sub" }, x.domain)))) : emptyRow(1, "No website can take an ad right now. The engine keeps looking; zero submissions is fine.")));
    $("#au-failures").replaceChildren(...(d.failures.length ? d.failures.map((x) => el("tr", {}, el("td", {}, x.domain), el("td", {}, pill(x.status)), el("td", {}, el("span", { class: "sub" }, (x.last_error || "").slice(0, 200))))) : emptyRow(3, "No failures.")));
    $("#au-decisions").textContent = Object.entries(d.decisions).map(([k, v]) => `${v} ${k}`).join(" · ");
    $("#au-reviews").replaceChildren(...(d.reviews.length ? d.reviews.map((x) => el("tr", {}, el("td", {}, x.domain), el("td", {}, pill(x.decision, x.decision === "configured" ? "ok" : x.decision === "error" ? "bad" : "warn")), el("td", {}, el("span", { class: "sub" }, x.reason || "")), el("td", {}, when(x.reviewed_at)))) : emptyRow(4, "No website has been reviewed by the policy yet.")));
    $("#au-runs").replaceChildren(...(d.runs.length ? d.runs.map((r) => el("tr", {}, el("td", {}, String(r.id)), el("td", {}, when(r.started_at)), el("td", {}, pill(r.status, r.status === "ok" ? "ok" : r.status === "failed" ? "bad" : "warn")),
      el("td", {}, el("span", { class: "sub" }, Object.keys(r.steps || {}).join(", "))), el("td", {}, el("span", { class: "sub" }, (r.errors || []).join("; ") || "—")))) : emptyRow(5, "No cycle yet.")));
    $("#au-ads").replaceChildren(...(ads.length ? ads.map((x) => el("tr", {}, el("td", {}, x.site_name, el("span", { class: "sub" }, x.domain)), el("td", {}, pill(x.state, x.state === "Live" ? "ok" : /Pending/.test(x.state) ? "warn" : /Failed|Rejected|lost|Expired/.test(x.state) ? "bad" : "")), el("td", {}, linkCell(x.listing_url)))) : emptyRow(3, "No ads yet.")));
    $("#au-links").replaceChildren(...(links.length ? links.map((x) => el("tr", {}, el("td", {}, x.site_name, el("span", { class: "sub" }, x.domain)), el("td", {}, x.link_type), el("td", {}, linkCell(x.listing_url)))) : emptyRow(3, "No live links yet.")));
    $("#au-backups").replaceChildren(...(d.backups.length ? d.backups.map((b) => el("tr", {}, el("td", {}, b.file), el("td", {}, b.kind), el("td", {}, `${Math.round((b.bytes || 0) / 1024)} KB`), el("td", {}, when(b.created_at)))) : emptyRow(4, "The first daily copy is made shortly after start.")));
    $("#au-activity").replaceChildren(...(d.activity.length ? d.activity.map((a) => el("tr", {}, el("td", {}, when(a.created_at)), el("td", {}, a.action, el("span", { class: "sub" }, `${a.entity} ${a.entity_id}`)), el("td", {}, el("span", { class: "sub" }, a.actor)))) : emptyRow(3, "No activity yet.")));
  }
  async function downloadList(list, button) {
    return run(`Download ${list}`, async () => {
      const res = await fetch(`${API}/sheets/${list}/export.xlsx`, { cache: "no-store", headers: { "x-marketing-key": sessionStorage.getItem(KEY) || "" } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      const name = (res.headers.get("content-disposition") || "").match(/filename="([^"]+)"/)?.[1] || `tenderhub-${list}.xlsx`;
      const url = URL.createObjectURL(await res.blob());
      const a = el("a", { href: url, download: name }); document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return `downloaded ${name}`;
    }, button);
  }
  $("#au-refresh").addEventListener("click", (e) => run("Refresh", async () => { await loadAutonomy(); return "updated"; }, e.target));
  $("#au-run").addEventListener("click", (e) => run("Autonomous cycle", async () => { const r = await api("POST", "/autonomy/run", {}); await loadAutonomy(); return r.skipped || `cycle #${r.run}: ${(r.errors || []).length} problem(s)`; }, e.target));
  $("#au-stop").addEventListener("click", (e) => {
    const reason = prompt("Emergency stop: every automated submission stops now. Reason (recorded):", "Emergency stop");
    if (reason === null) return;
    run("Emergency stop", async () => { await api("POST", "/autonomy/stop", { reason }); await loadAutonomy(); return "stopped"; }, e.target);
  });
  $("#au-resume").addEventListener("click", (e) => { if (confirm("Resume automated submissions?")) run("Resume", async () => { await api("POST", "/autonomy/resume", {}); await loadAutonomy(); return "resumed"; }, e.target); });
  $("#au-auth-form").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    if (!confirm("Authorize autonomous publishing? The engine will then approve and submit ads that pass the policy without asking. You can switch it off or use the emergency stop at any time.")) return;
    run("Authorize", async () => { await api("POST", "/autonomy/authorize", { confirm: f.confirm.value }); f.confirm.value = ""; await loadAutonomy(); return "autonomous publishing authorized"; }, f.querySelector("button[type=submit]"));
  });
  $("#au-disable").addEventListener("click", (e) => { if (confirm("Switch autonomous publishing off? Ads will wait for staff approval again.")) run("Switch off", async () => { await api("POST", "/autonomy/disable", {}); await loadAutonomy(); return "switched off"; }, e.target); });
  $("#au-settings").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    const body = { cycle_minutes: Number(f.cycle_minutes.value), configure_per_cycle: Number(f.configure_per_cycle.value), check_per_cycle: Number(f.check_per_cycle.value), review_retry_days: Number(f.review_retry_days.value), accept_terms_checkbox: f.accept_terms_checkbox.checked, try_submit_pages: f.try_submit_pages.checked };
    run("Save settings", async () => { await api("PUT", "/autonomy/settings", body); await loadAutonomy(); return "saved"; }, f.querySelector("button[type=submit]"));
  });
  $("#au-backup").addEventListener("click", (e) => run("Back up", async () => { const b = await api("POST", "/backups", {}); await loadAutonomy(); return `${b.file} (${Math.round(b.bytes / 1024)} KB)`; }, e.target));
  $("#au-dl-ads").addEventListener("click", (e) => downloadList("poster-ads", e.target));
  $("#au-dl-links").addEventListener("click", (e) => downloadList("live-links", e.target));

  async function refresh() {
    try { await Promise.all([loadAutonomy(), loadStatus(), loadMailboxes(), loadConnector(), loadSites(), loadActivity(), loadPosts(), loadSchedule(), loadPublished(), loadFinder(), loadPublishedLinks(), loadBulkTargets(), loadBulk(), loadHuman(), loadControl()]); }
    catch (e) { if (e.message !== "Forbidden") result("Refresh", e.message, true); }
    finally { renderStats(); }
  }

  // ---- overview stat cards (computed from the data loaded above) ----
  const needsPerson = (s) => ["needs_human", "reauth_required", "blocked"].includes(s.login_status) || !["none", "unknown", null, undefined, ""].includes(s.challenge_status);
  const fmt = (n) => (n == null || Number.isNaN(Number(n)) ? "—" : Number(n).toLocaleString("en-GB"));
  function stat(id, value, caption) {
    $(`#${id}`).textContent = fmt(value);
    const cap = $(`#${id}-cap`);
    if (caption !== undefined && cap) cap.textContent = caption;
  }
  function renderStats() {
    if (document.body.classList.contains("locked")) return;
    const sum = summaryData, sch = scheduleData;
    const auto = sites.filter((s) => s.automation_policy === "browser_permitted" || s.automation_policy === "api").length;
    const needs = sites.filter(needsPerson).length;
    const free = sites.filter((s) => String(s.notes || "").includes("Where to Submit Your Startup") && (s.automation_policy || "manual") === "manual").length;
    stat("st-sites", sites.length, sum ? `${fmt(sum.sites.verified)} reachable · ${fmt(sum.logins.success)} signed in` : "");
    stat("st-auto", auto);
    stat("st-needs", needs);
    stat("st-free", free);
    if (sch) {
      const eligible = sch.eligible_sites || [];
      stat("st-eligible", eligible.length, eligible.length ? eligible.slice(0, 3).map((x) => x.name).join(", ") : "No website eligible right now");
      stat("st-posters", sch.today_counts.posters_generated, `${fmt(sch.today_counts.websites_selected)} given to a website`);
    }
    if (publications) {
      const waiting = publications.filter((p) => p.status === "SUBMITTED_PENDING_REVIEW").length;
      stat("st-submitted", waiting, sch ? `${fmt(sch.today_counts.submitted_waiting_site)} from today's posters` : "All publications");
    }
    if (sum) stat("st-live", sum.links.live, `${fmt(sum.links.dofollow)} dofollow · ${fmt(sum.links.lost)} lost`);
    $("#nav-count-sites").textContent = sites.length ? String(sites.length) : "";
    $("#nav-count-needs").textContent = needs ? String(needs) : "";
  }

  // ---- sections (hash based) ----
  const SECTIONS = {
    overview: ["Overview", "Backlink engine health, today's posters and recent activity."],
    autonomy: ["Autonomous operation", "24/7 policy-based operation: authorization, emergency stop, settings, decisions, cycles, lists and backups."],
    control: ["Automation control", "Daily job reports, approvals, poster library, discovery sources and work queues."],
    websites: ["Websites", "Every backlink website: security, sign-in, credentials and publishing permission."],
    automation: ["Today's automation", "Select websites and follow the queued process step by step."],
    human: ["Human steps", "Sign-ins and checks a person completes in the VPS browser; saved sessions, learned steps and first-post approvals."],
    finder: ["Free-site finder", "How new free websites are collected, checked and handed to staff."],
    daily: ["Daily posters", "The 24/7 schedule: up to 3 ads a day, one website each."],
    posts: ["Posts & published", "Prepared posts, posters and live listing URLs."],
    mentions: ["Brand mentions", "The name TenderHub, the link text and the business details on every listing page."],
    aivis: ["AI visibility", "How often AI answer engines name TenderHub and cite tenderhub.lk."],
    brands: ["Brands", "A second brand (WorkSuite) running the same process beside TenderHub."],
    accounts: ["Accounts", "Shared sign-in identity and the Gmail inbox for verification emails."],
    activity: ["Activity", "Results of your actions and the engine's activity log."],
  };
  function showSection() {
    const hash = location.hash.slice(1);
    const name = Object.prototype.hasOwnProperty.call(SECTIONS, hash) ? hash : "overview";
    for (const p of document.querySelectorAll("#app [data-section]")) p.hidden = p.dataset.section !== name;
    for (const a of document.querySelectorAll("[data-nav]")) { if (a.dataset.nav === name) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
    $("#subnav-title").textContent = SECTIONS[name][0]; $("#subnav-desc").textContent = SECTIONS[name][1];
    document.title = `${SECTIONS[name][0]} — TenderHub Backlinks`;
  }
  window.addEventListener("hashchange", () => { showSection(); window.scrollTo(0, 0); });
  showSection();
  // The top search box drives the Websites filter (#filter) and vice versa.
  const topSearch = $("#top-search");
  topSearch.addEventListener("input", () => { $("#filter").value = topSearch.value; renderSites(); if (topSearch.value && location.hash !== "#websites") location.hash = "websites"; });
  topSearch.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); location.hash = "websites"; } });
  $("#filter").addEventListener("input", () => { topSearch.value = $("#filter").value; });
  document.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); topSearch.focus(); topSearch.select(); } });
  // Shortcuts to the "Needs a person" filter.
  const showNeedsPerson = () => { $("#needs-person").checked = true; renderSites(); };
  $("#nav-needs-person").addEventListener("click", showNeedsPerson);
  $("#st-needs-link").addEventListener("click", showNeedsPerson);
  // Overview header buttons trigger the existing handlers.
  $("#ov-run").addEventListener("click", () => $("#schedule-run").click());
  $("#proof-close").addEventListener("click", () => $("#proof-dialog").close());
  $("#export-live").addEventListener("click", (e) => download("live", e.target));
  $("#export-all").addEventListener("click", (e) => download("all", e.target));
  $("#ov-discover").addEventListener("click", () => $("#discover-sites").click());
  $("#finder-run").addEventListener("click", () => $("#discover-sites").click());
  $("#finder-check").addEventListener("click", (e) => run("Check unchecked sites", async () => { const r = await api("POST", "/discovery/check", {}); pollFinder(); return r.status.summary.waiting_check ? `checking ${r.status.summary.waiting_check} site(s)` : "all candidates are checked"; }, e.target));

  // ---- dialogs ----
  let current = null;
  function openCred(s) {
    current = s; const f = $("#cred-form"); f.reset();
    $("#cred-title").textContent = `Credential — ${s.name}`;
    f.use_shared.checked = s.uses_shared_identity; $("#own-cred").hidden = s.uses_shared_identity;
    $("#cred-clear").hidden = !s.has_credential;
    $("#cred-dialog").showModal();
  }
  $("#cred-form").use_shared.addEventListener("change", (e) => { $("#own-cred").hidden = e.target.checked; });
  $("#cred-clear").addEventListener("click", () => { const s = current; $("#cred-dialog").close(); run(`${s.domain}: remove credential`, () => api("DELETE", `/sites/${s.id}/credential`)).then(refresh); });
  $("#cred-dialog").addEventListener("close", () => {
    const f = $("#cred-form"); const s = current;
    if ($("#cred-dialog").returnValue !== "save" || !s) { f.reset(); return; }
    const body = f.use_shared.checked ? { use_shared: true } : { secret: { username: f.username.value.trim(), password: f.password.value } };
    f.reset(); // clear the password from the form at once
    if (body.secret && (!body.secret.username || !body.secret.password)) { result(`${s.domain}: save credential`, "Enter both the email/username and the password.", true); return; }
    run(`${s.domain}: save credential`, () => api("PUT", `/sites/${s.id}/credential`, body)).then(refresh);
  });

  function openReg(s) {
    current = s; const f = $("#reg-form"); f.reset();
    $("#reg-title").textContent = `Registration — ${s.name}`;
    f.login_url.value = s.login_url || ""; f.registration_url.value = s.registration_url || ""; f.enabled.checked = s.auto_register;
    $("#reg-dialog").showModal();
  }
  $("#reg-dialog").addEventListener("close", async () => {
    const f = $("#reg-form"); const s = current;
    if ($("#reg-dialog").returnValue !== "save" || !s) return;
    await run(`${s.domain}: save URLs`, () => api("PUT", `/sites/${s.id}`, { login_url: f.login_url.value.trim(), registration_url: f.registration_url.value.trim() }));
    if (f.enabled.checked !== s.auto_register || f.enabled.checked) {
      await run(`${s.domain}: automatic registration`, () => api("PUT", `/sites/${s.id}/auto-register`, { enabled: f.enabled.checked, terms_confirmed: f.terms.checked }));
    }
    refresh();
  });

  // ---- forms ----
  $("#unlock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const typed = $("#key").value.trim();
    // A key is plain letters, digits and symbols. Anything else was picked up while copying.
    if (!/^[\x21-\x7e]+$/.test(typed)) { $("#unlock-error").textContent = typed ? "That key contains spaces or symbols an engine key cannot have. Copy the key again and paste only the key." : "Enter the engine key."; return; }
    sessionStorage.setItem(KEY, typed); $("#key").value = "";
    try { await api("GET", "/summary"); setLocked(false); $("#unlock-error").textContent = ""; refresh(); }
    catch (err) { if (err.message !== "Forbidden") lock(err.message); }
  });
  $("#lock").addEventListener("click", () => lock());
  $("#identity-form").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    const extra = Object.fromEntries(["full_name", "phone", "company", "address", "city"].map((k) => [k, f[k].value.trim()]).filter(([, v]) => v));
    const body = { username: f.username.value.trim(), password: f.password.value, ...(Object.keys(extra).length ? { extra } : {}) };
    f.password.value = "";
    run("Save account identity", () => api("PUT", "/identity", body), f.querySelector("button")).then(refresh);
  });
  $("#mailbox-form").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    const body = { email: f.email.value.trim(), app_password: f.app_password.value };
    f.app_password.value = "";
    run("Connect Gmail", () => api("PUT", "/mailboxes", body), f.querySelector("button")).then(refresh);
  });
  $("#add-site-btn").addEventListener("click", () => { $("#add-site-form").hidden = !$("#add-site-form").hidden; });
  $("#add-site-form").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    const body = Object.fromEntries([...new FormData(f)].map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v));
    run(`Add ${body.url}`, () => api("POST", "/sites", body), f.querySelector("button")).then((d) => { if (d) f.reset(); refresh(); });
  });
  ["#filter", "#needs-person", "#with-cred"].forEach((s) => $(s).addEventListener("input", renderSites));
  $("#identify-now").addEventListener("click", e => run("Check listing activation", () => api("POST", "/identification/run"), e.target).then(refresh));
  setInterval(() => { if (sessionStorage.getItem(KEY) && !document.hidden) void loadPublished().then(renderStats).catch(() => {}); }, 60000);

  let verificationId = null, verificationTimer = null, verificationBusy = false;
  const verificationDialog = $("#verification-dialog");
  function verificationStatus(session) {
    const v=session.identification;
    const label=v && v.kind !== "none" ? "Step: " + v.kind + " | Method: " + v.method + " | Channel: " + v.channel + " | Confidence: " + v.confidence : "No active code or email confirmation step detected";
    $("#verification-state").textContent=session.url+" | "+label+" | Expires: "+when(session.expires_at);
  }
  async function verificationFrame() {
    if (!verificationId || verificationBusy) return;
    verificationBusy = true;
    try {
      const [frame,session]=await Promise.all([image("/verification/sessions/" + verificationId + "/frame"),api("GET","/verification/sessions/"+verificationId)]);
      show($("#verification-frame"), frame); verificationStatus(session);
    }
    finally { verificationBusy = false; }
  }
  async function openVerification(site, button) {
    await run(site.domain + ": open verification browser", async () => {
      const session = await api("POST", "/sites/" + site.id + "/verification/open", {});
      verificationId = session.session_id;
      $("#verification-title").textContent = "Chromium verification - " + site.domain;
      verificationStatus(session);
      $("#verification-frame").hidden = true;
      verificationDialog.showModal();
      await verificationFrame();
      clearInterval(verificationTimer);
      verificationTimer = setInterval(() => { if (!document.hidden) void verificationFrame().catch(() => {}); }, 2500);
      return session.note;
    }, button);
  }
  async function verificationInput(body) {
    if (!verificationId || verificationBusy) return;
    verificationBusy = true;
    try { await api("POST", "/verification/sessions/" + verificationId + "/input", body); }
    catch(error) { toast("Browser action",error.message,true); }
    finally { verificationBusy = false; }
    await verificationFrame();
  }
  $("#verification-frame").addEventListener("click", e => {
    if (!e.isTrusted) return;
    const bounds = e.currentTarget.getBoundingClientRect();
    void verificationInput({type:"click",x:(e.clientX-bounds.left)*1366/bounds.width,y:(e.clientY-bounds.top)*900/bounds.height});
  });
  $("#verification-refresh").addEventListener("click", () => void verificationFrame().catch(e => toast("Browser",e.message,true)));
  for (const [name,key] of [["tab","Tab"],["enter","Enter"],["clear","Control+A"],["backspace","Backspace"]]) $("#verification-"+name).addEventListener("click", () => void verificationInput({type:"key",key}));
  $("#verification-up").addEventListener("click", () => void verificationInput({type:"scroll",delta:-650}));
  $("#verification-down").addEventListener("click", () => void verificationInput({type:"scroll",delta:650}));
  $("#verification-send").addEventListener("click", () => { const field=$("#verification-text");const text=field.value;field.value="";void verificationInput({type:"text",text}); });
  $("#verification-complete").addEventListener("click", e => run("Save verified session", async () => {
    if (!verificationId || verificationBusy) throw new Error("Wait for the browser to finish updating.");
    verificationBusy=true;
    try { const saved=await api("POST", "/verification/sessions/"+verificationId+"/complete",{});verificationId=null;verificationDialog.close();await refresh();return saved.detail; }
    finally { verificationBusy=false; }
  },e.target));
  $("#verification-close").addEventListener("click", () => verificationDialog.close());
  verificationDialog.addEventListener("close", () => {
    clearInterval(verificationTimer);const id=verificationId;verificationId=null;$("#verification-text").value="";
    if(id)void api("DELETE","/verification/sessions/"+id).catch(()=>{});
    setTimeout(()=>void loadHuman().catch(()=>{}),1500);
  });

  // ---- Human steps (human-in-the-loop onboarding) ----
  let humanData = null, humanPicked = new Set();
  const cell = (...k) => el("td", {}, ...k);
  const btn = (label, fn, cls = "ghost") => { const b = el("button", { type: "button", class: cls }, label); b.addEventListener("click", (e) => fn(e.target)); return b; };
  const ROLE = { login: "sign-in", register: "sign-up", code_entry: "code", email_confirmation: "email link", security_check: "security check", third_party_sign_in: "Google/other sign-in", listing_form: "listing form", signed_in: "signed in", page: "page" };
  async function attachVerification(sessionId, domain) {
    verificationId = sessionId;
    $("#verification-title").textContent = "Chromium verification - " + domain;
    $("#verification-frame").hidden = true;
    if (!verificationDialog.open) verificationDialog.showModal();
    await verificationFrame();
    clearInterval(verificationTimer);
    verificationTimer = setInterval(() => { if (!document.hidden) void verificationFrame().catch(() => {}); }, 2500);
  }
  async function showTestShot(t, button) {
    await run(`${t.domain}: test-fill screenshot`, async () => {
      $("#proof-title").textContent = `${t.name} — test fill #${t.id}`;
      $("#proof-text").textContent = `Status ${t.status}. ${t.last_error || ""} Nothing was submitted.`;
      const shot = t.has_screenshot ? await image(`/publications/${t.id}/artifact`).catch(() => null) : null;
      $("#proof-shot").hidden = !shot; $("#proof-shot-none").hidden = !!shot; if (shot) show($("#proof-shot"), shot);
      $("#proof-poster").hidden = true; $("#proof-poster-none").hidden = true; $("#proof-live").hidden = true; $("#proof-dash").hidden = true;
      $("#proof-dialog").showModal();
      return "opened";
    }, button);
  }
  $("#proof-dialog").addEventListener("close", () => { $("#proof-dash").hidden = false; });
  const STATUS_TONE = { NEEDS_HUMAN: "warn", BROWSER_OPEN: "warn", HUMAN_VERIFIED: "warn", SESSION_SAVED: "ok", TEST_FILLED: "ok", AWAITING_APPROVAL: "warn", PUBLISHED: "ok", BLOCKED: "bad", FAILED: "bad" };
  function statusPill(s, note) { const p = pill(s || "—", STATUS_TONE[s] || ""); if (note) p.title = note; return p; }
  function renderHumanStatuses(d) {
    const rows = (d.statuses && d.statuses.sites) || [];
    const counts = {}; rows.forEach(r => { counts[r.status] = (counts[r.status] || 0) + 1; });
    $("#human-status-counts").textContent = rows.length ? Object.entries(counts).map(([k, v]) => k + " " + v).join(" · ") : "";
    $("#human-statuses").replaceChildren(...(rows.length ? rows.map(r => el("tr", {}, cell(el("strong", {}, r.name), el("div", { class: "muted" }, r.domain)), cell(statusPill(r.status)),
      cell(el("span", { class: "muted" }, r.note || "—")), cell(when(r.since)),
      cell(r.status === "BLOCKED" ? btn("Unblock", (t) => run(r.domain + ": unblock", () => api("PUT", "/sites/" + r.site_id + "/human-status", { status: null }), t).then(loadHuman), "")
        : btn("Mark blocked", (t) => { const why = prompt("Why is " + r.domain + " blocked?"); if (why) run(r.domain + ": mark blocked", () => api("PUT", "/sites/" + r.site_id + "/human-status", { status: "BLOCKED", note: why }), t).then(loadHuman); }, "danger"))))
      : [el("tr", {}, el("td", { colspan: 5, class: "muted" }, "No website is in the human workflow."))]));
  }
  function renderHuman() {
    const d = humanData; if (!d) return;
    const b = d.browser;
    $("#human-browser-state").textContent = `Browsers open: ${b.open.length} of ${b.max_sessions}` + (b.queue.length ? ` · waiting in queue: ${b.queue.map(q => q.name).join(", ")}` : " · queue empty") + (b.last_queue_error ? ` · last queue problem: ${b.last_queue_error}` : "");
    renderHumanStatuses(d);
    $("#human-need-count").textContent = `${d.needs_person.length} website(s)`;
    $("#nav-count-human").textContent = d.needs_person.length ? String(d.needs_person.length) : "";
    $("#human-needs").replaceChildren(...d.needs_person.map(n => {
      const box = el("input", { type: "checkbox", "aria-label": "Queue " + n.domain }); box.checked = humanPicked.has(n.site_id);
      box.addEventListener("change", () => { if (box.checked) humanPicked.add(n.site_id); else humanPicked.delete(n.site_id); });
      const action = n.open_session_id ? btn("View browser", () => attachVerification(n.open_session_id, n.domain), "")
        : btn("Open browser", (t) => openVerification({ id: n.site_id, domain: n.domain }, t).then(loadHuman), "");
      return el("tr", {}, cell(box), cell(el("strong", {}, n.name), el("div", { class: "muted" }, n.domain)),
        cell(pill(n.label, n.posting_may_still_block ? "bad" : "warn")), cell(statusPill(n.status, n.status_note)), cell(el("span", { class: "muted" }, n.why || "—")),
        cell(n.session ? pill(n.session.status) : "none"), cell(n.workflow ? pill(n.workflow.status) : "—"), cell(action));
    }));
    $("#human-open").replaceChildren(...(b.open.length ? b.open.map(o => {
      const site = d.needs_person.find(n => n.site_id === o.site_id) || d.sessions.find(s => s.site_id === o.site_id);
      const domain = site?.domain || ("site " + o.site_id);
      return el("tr", {}, cell(domain), cell(el("span", { class: "muted" }, o.url)), cell(String(o.workflow_steps)), cell(when(o.expires_at)),
        cell(btn("View", () => attachVerification(o.session_id, domain), ""), btn("Close", (t) => run(domain + ": close browser", () => api("DELETE", "/verification/sessions/" + o.session_id), t).then(loadHuman))));
    }) : [el("tr", {}, el("td", { colspan: 5, class: "muted" }, "No browser open."))]));
    $("#human-sessions").replaceChildren(...(d.sessions.length ? d.sessions.map(s => el("tr", {}, cell(s.name), cell(pill(s.status)), cell(s.established_by), cell(when(s.expires_at)),
      cell(btn("Check", (t) => run(s.domain + ": check session", async () => { const r = await api("POST", `/sites/${s.site_id}/session/check`); return r.reason; }, t).then(loadHuman)),
        btn("Forget", (t) => { if (confirm(`Forget the saved sign-in for ${s.domain}? The account on the site stays.`)) run(s.domain + ": forget session", () => api("DELETE", `/sites/${s.site_id}/session`), t).then(loadHuman); }, "danger"))))
      : [el("tr", {}, el("td", { colspan: 5, class: "muted" }, "No saved sessions."))]));
    $("#human-workflows").replaceChildren(...(d.workflows.length ? d.workflows.map(w => el("tr", {},
      cell(w.name), cell(pill(w.status === "reviewed" ? "verified" : w.session_saved ? "observed" : "incomplete", w.status === "reviewed" ? "ok" : w.session_saved ? "warn" : "bad")),
      cell(w.roles.map(r => ROLE[r] || r).join(" → ")), cell(String(w.uncertain_count)), cell(when(w.observed_at)),
      cell(btn("Steps", () => { const p = $("#human-workflow-detail"); p.hidden = false; p.textContent = `${w.domain}\n` + w.steps.map((s, i) => `${i + 1}. ${ROLE[s.role] || s.role}${s.uncertain ? " (uncertain)" : ""}  ${s.url}\n` + s.fields.map(f => `     field ${f.selector}  [${f.type}] ${f.label}${f.human_only ? "  (person only)" : ""}${f.uncertain ? "  ?" : ""}`).join("\n") + (s.buttons.length ? "\n     buttons: " + s.buttons.map(x => x.text || x.selector).join(" | ") : "")).join("\n"); p.scrollIntoView({ block: "nearest" }); }),
        w.session_saved && w.status !== "reviewed" ? btn("Mark reviewed", (t) => run(w.domain + ": review workflow", () => api("POST", `/sites/${w.site_id}/workflow/review`), t).then(loadHuman), "") : "")))
      : [el("tr", {}, el("td", { colspan: 6, class: "muted" }, "Nothing observed yet. Open a browser for a website and complete its sign-in."))]));
    $("#human-tests").replaceChildren(...(d.tests.length ? d.tests.map(t => el("tr", {}, cell(t.name), cell(pill(t.status, t.status === "DRY_RUN" ? "ok" : "bad")), cell(when(t.updated_at)),
      cell(btn("Screenshot", (x) => showTestShot(t, x)), btn("Test again", (x) => run(t.domain + ": test fill", async () => { const r = await api("POST", `/sites/${t.site_id}/test-fill`); return `#${r.publication.id} ${r.publication.status}`; }, x).then(loadHuman)))))
      : [el("tr", {}, el("td", { colspan: 4, class: "muted" }, "No test fills yet."))]));
    $("#human-approvals").replaceChildren(...(d.approvals.length ? d.approvals.map(a => el("tr", {}, cell(a.name), cell(a.test ? pill(a.test.status, a.test.status === "DRY_RUN" ? "ok" : "bad") : "not tested"),
      cell(a.held_publication_id ? "#" + a.held_publication_id : "—"),
      cell(a.test && a.test.status === "DRY_RUN" && a.test.has_screenshot ? btn("Approve first post", (t) => { if (confirm(`Approve the first live post on ${a.domain}? Check its test-fill screenshot first.`)) run(a.domain + ": approve first post", async () => { const r = await api("POST", `/sites/${a.site_id}/first-live/approve`); return r.requeued ? `approved; ${r.requeued} held post queued` : "approved"; }, t).then(loadHuman); }, "") : el("span", { class: "muted" }, "test fill first"))))
      : [el("tr", {}, el("td", { colspan: 4, class: "muted" }, "Nothing waiting."))]));
    const failed = [...d.failed.sessions.map(s => ({ name: s.name, what: "session " + s.status, detail: "Saved sign-in no longer valid.", at: s.last_checked_at })),
      ...d.failed.publications.map(p => ({ name: p.name, what: `${p.mode} #${p.id} ${p.status}`, detail: p.last_error, at: p.updated_at }))];
    $("#human-failed").replaceChildren(...(failed.length ? failed.map(f => el("tr", {}, cell(f.name), cell(pill(f.what, "bad")), cell(el("span", { class: "muted" }, f.detail || "—")), cell(when(f.at))))
      : [el("tr", {}, el("td", { colspan: 4, class: "muted" }, "Nothing failed in the last 14 days."))]));
  }
  async function loadHuman() { humanData = await api("GET", "/human/overview"); renderHuman(); }
  $("#human-refresh").addEventListener("click", (e) => run("Human steps", async () => { await loadHuman(); return "updated"; }, e.target));
  $("#human-queue-start").addEventListener("click", (e) => run("Open in turn", async () => {
    if (!humanPicked.size) throw new Error("Tick the websites to open first.");
    const r = await api("POST", "/human/queue", { site_ids: [...humanPicked] }); humanPicked.clear(); await loadHuman();
    return `${r.open.length} open, ${r.queue.length} waiting`;
  }, e.target));
  $("#human-queue-stop").addEventListener("click", (e) => run("Stop queue", async () => { await api("DELETE", "/human/queue"); await loadHuman(); return "queue cleared; open browsers stay open"; }, e.target));
  setInterval(() => { if (sessionStorage.getItem(KEY) && !document.hidden && location.hash === "#human") void loadHuman().catch(() => {}); }, 10000);


  let bulkTimer=null, bulkSelected=null, bulkCandidates=[], bulkChoosing=false, bulkActive=false;
  const BULK_ORDER={ready:0,in_queue:1,awaiting_review:2,verify_listing:3,link_recheck:4,needs_person:5,needs_setup:6,blocked:7};
  // The six groups staff see: one plain question per group ("what happens next?").
  const BULK_GROUPS=[
    {key:"live",tone:"ok",label:"Published",desc:"Live TenderHub link verified. Done."},
    {key:"review",tone:"warn",label:"Waiting for the site",desc:"Submitted. The site's moderators must approve it.",statuses:["awaiting_review","verify_listing"]},
    {key:"ready",tone:"accent",label:"Ready to submit",desc:"Set up and allowed. The daily schedule submits these.",statuses:["ready","in_queue"]},
    {key:"person",tone:"warn",label:"Needs a person",desc:"A previous attempt stopped and needs a look.",statuses:["needs_person","link_recheck"]},
    {key:"setup",tone:"",label:"Needs setup",desc:"No self-serve form mapped yet (news, social, government and other sites).",statuses:["needs_setup"]},
    {key:"blocked",tone:"bad",label:"Blocked",desc:"CAPTCHA, Cloudflare, paid only or terms forbid bots. Never bypassed.",statuses:["blocked"]}];
  let bulkLive=[];
  const groupOf=c=>BULK_GROUPS.find(g=>g.statuses?.includes(c.status))?.key||"setup";
  function bulkReady(c){return c.status==="ready";}
  function visibleBulkCandidates(){const q=$("#bulk-filter").value.trim().toLowerCase(),group=$("#bulk-state-filter").value;return bulkCandidates.filter(c=>(group==="all"||groupOf(c)===group)&&(!q||`${c.name} ${c.domain}`.toLowerCase().includes(q)));}
  function renderBulkCats(){
    const n=k=>k==="live"?bulkLive.length:bulkCandidates.filter(c=>groupOf(c)===k).length,current=$("#bulk-state-filter").value;
    $("#bulk-cats").replaceChildren(...BULK_GROUPS.map(g=>el("button",{type:"button",class:"cat "+g.tone+(current===g.key?" on":""),onclick:()=>{
      if(g.key==="live"){$("#bulk-live").hidden=!$("#bulk-live").hidden;return;}
      $("#bulk-state-filter").value=current===g.key?"all":g.key;bulkChoosing=true;$("#bulk-select").hidden=false;$("#bulk-progress").hidden=true;renderBulkPicker();$("#bulk-sites").scrollIntoView({behavior:"smooth",block:"start"});}},
      el("span",{class:"cat-n"},String(n(g.key))),el("strong",{},g.label),el("span",{class:"cat-d"},g.desc))));
    $("#bulk-live").replaceChildren(el("h3",{},"Published websites"),el("ul",{class:"live-list"},...bulkLive.map(s=>el("li",{},el("strong",{},s.name)," ",s.live_url&&safeUrl(s.live_url)?el("a",{href:safeUrl(s.live_url),target:"_blank",rel:"noopener noreferrer"},s.live_url):s.domain))));
  }
  function selectBulkDefault(){bulkSelected=new Set(($("#bulk-task").value==="publish"?bulkCandidates.filter(bulkReady):bulkCandidates).map(c=>c.site_id));renderBulkPicker();}
  function selectedBulkCount(){const n=bulkSelected?.size||0;$("#bulk-selected-count").textContent=n+" websites selected";$("#bulk-start").disabled=!n||n>500||bulkActive;}
  function renderBulkPicker(){
    const shown=visibleBulkCandidates();
    const ready=bulkCandidates.filter(bulkReady).length,review=bulkCandidates.filter(c=>c.status==="awaiting_review").length;
    $("#bulk-guidance").textContent=$("#bulk-task").value==="publish"
      ?`${bulkCandidates.length} sites have no verified live link: ${ready} can start a new live submission, ${review} are already submitted and await site review. Others need setup, verification or a person.`
      :`Checking selected sites reads site rules and forms. It does not create another submission.`;
    $("#bulk-list-count").textContent=`Showing ${shown.length} of ${bulkCandidates.length} unpublished websites. ${bulkSelected.size} selected across all filters.`;
    const choice=c=>el("label",{class:"bulk-choice"},
      el("input",{type:"checkbox",value:c.site_id,checked:bulkSelected.has(c.site_id),disabled:$("#bulk-task").value==="publish"&&!bulkReady(c),onchange:e=>{if(e.target.checked)bulkSelected.add(c.site_id);else bulkSelected.delete(c.site_id);renderBulkPicker();}}),
      el("span",{},c.name,el("span",{class:"sub"},c.domain+" | "+c.status.replaceAll("_"," ")),el("span",{class:"sub"},c.note?"Note: "+c.note:c.reason),c.publication_id?el("a",{href:"#posts"},"View submission #"+c.publication_id):null));
    const open=$("#bulk-state-filter").value!=="all"||$("#bulk-filter").value.trim();
    $("#bulk-sites").replaceChildren(...BULK_GROUPS.filter(g=>g.statuses).map(g=>{const items=shown.filter(c=>groupOf(c)===g.key);if(!items.length)return null;
      const d=el("details",{class:"bulk-group "+g.tone},el("summary",{},el("strong",{},g.label+" ("+items.length+")"),el("span",{class:"cat-d"}," "+g.desc)),el("div",{class:"bulk-picker"},...items.map(choice)));
      if(open||g.key==="ready"||g.key==="review")d.open=true;return d;}).filter(Boolean));
    renderBulkCats();selectedBulkCount();
  }
  async function loadBulkTargets(){const d=await api("GET","/bulk/targets");bulkLive=d.live||[];bulkCandidates=d.sites.sort((a,b)=>(BULK_ORDER[a.status]??9)-(BULK_ORDER[b.status]??9)||a.name.localeCompare(b.name));if(bulkSelected===null)bulkSelected=new Set(bulkCandidates.filter(bulkReady).map(c=>c.site_id));else{const allowed=new Set(bulkCandidates.filter(c=>$("#bulk-task").value!=="publish"||bulkReady(c)).map(c=>c.site_id));bulkSelected=new Set([...bulkSelected].filter(id=>allowed.has(id)));}renderBulkPicker();}
  function bulkSteps(item,checkOnly){
    const stopped=["blocked","removed","needs_person","needs_setup","failed","needs_review"].includes(item.status);
    const checkComplete=!['pending','checking'].includes(item.status);
    const accepted=["PUBLISHED","SUBMITTED_PENDING_REVIEW"].includes(item.publication_status);
    const steps=el("ol",{class:"track"},el("li",{class:"done"},"Queued"),el("li",{class:checkComplete?"done":item.status==="checking"?"active":""},"Site check"));
    if(checkOnly){
      if(item.status==="blocked"||item.status==="removed")steps.append(el("li",{class:"bad"},item.status==="removed"?"Removed":"Blocked"));
      else if(item.status==="needs_setup"||item.status==="needs_person"||item.status==="needs_review")steps.append(el("li",{class:"active"},"Staff setup"));
      else if(item.status==="checked")steps.append(el("li",{},"Check complete"));
      return steps;
    }
    steps.append(el("li",{class:item.poster_path?"done":item.status==="preparing"?"active":""},item.poster_path?"Poster ready":item.content_id?"Post ready":stopped?"No poster":"Poster"),
      el("li",{class:accepted?"done":["publishing","retry_wait"].includes(item.status)?"active":""},accepted?"Submitted":stopped?"Not submitted":"Submit"),
      el("li",{class:item.publication_status==="PUBLISHED"?"done":accepted?"active":""},"Site review"),
      el("li",{class:item.link_status==="LIVE"?"done":""},"Live verified"));return steps;
  }
  async function loadBulk(){
    if(!sessionStorage.getItem(KEY))return;
    const d=await api("GET","/bulk/status");clearTimeout(bulkTimer);bulkActive=d.active;selectedBulkCount();
    const show=!!d.run&&!bulkChoosing;$("#bulk-select").hidden=show;$("#bulk-progress").hidden=!show;$("#bulk-new").disabled=d.active;
    const c=d.counts||{};
    const checkOnly=d.run?.action==="check_only";
    const total=c.total||0,processed=Math.min(c.processed||0,total);
    const submitted=c.submitted||0,published=c.published||0,verified=c.live_verified||0;
    const percent=total?Math.round(processed/total*100):0;
    $("#workflow-run-progress").hidden=!d.run;
    if(d.run){
      const phase=checkOnly?"Site checks":c.active?"Processing sites":verified===total&&total?"Live and verified":published?"Published; verifying links":submitted?"Submitted; awaiting site review":(c.new_submissions||0)?"Submissions sent; awaiting site review":"Processing sites";
      $("#workflow-run-label").textContent="Run #"+d.run.id+" · "+phase;
      const workflowPercent=checkOnly?percent:total?Math.min(99,Math.round((processed+submitted+verified)/total*100)):0;
      $("#workflow-run-percent").textContent=workflowPercent+"%";
      $("#workflow-run-bar").value=workflowPercent;
      $("#workflow-run-bar").textContent=workflowPercent+"%";
      $("#workflow-run-detail").textContent=checkOnly
        ?processed+" of "+total+" sites checked · "+(c.promotable||0)+" ready to submit. This run does not submit posts."
        :processed+" of "+total+" sites processed · "+(c.new_submissions||0)+" new submissions · "+submitted+" awaiting review · "+verified+" links verified. Progress reaches 100% when all sites are verified live.";
    }
    $("#bulk-promote").hidden=!checkOnly||!(c.promotable>0)||d.active;
    $("#nav-count-bulk").textContent=d.active?String((c.total||0)-(c.processed||0)):"";
    $("#bulk-status").textContent=!d.run?"":checkOnly
      ?"Run #"+d.run.id+" | read-only check "+(d.active?"running":"complete")+" | "+(c.processed||0)+"/"+(c.total||0)+" checked | "+(c.promotable||0)+" ready to submit"+(!d.active&&!(c.promotable>0)?". Configure an eligible site in Websites or Finder before starting a live run.":"")
      :"Run #"+d.run.id+" | "+d.run.status+" | "+(c.processed||0)+"/"+(c.total||0)+" processed | "+(c.new_submissions||0)+" new submissions | "+((c.blocked||0)+(c.needs_person||0)+(c.needs_setup||0)+(c.failed||0)+(c.needs_review||0))+" need attention";
    $("#bulk-items").replaceChildren(...d.items.map(item=>el("tr",{},
      el("td",{},item.site_name||item.domain,el("span",{class:"sub"},item.domain)),
      el("td",{},bulkSteps(item,d.run.action==="check_only")),
      el("td",{},pill(checkOnly && item.status==="checked" ? (bulkCandidates.some(site=>site.site_id===item.site_id && bulkReady(site)) ? "ready" : "needs_setup") : item.status),el("span",{class:"sub"},item.reason||"Waiting for the engine"),item.publication_status?el("span",{class:"sub"},item.publication_status):null,item.content_id?el("a",{href:"#posts"},"View post #"+item.content_id):null),
      el("td",{},checkOnly?"Read-only check":item.live_url&&safeUrl(item.live_url)?el("a",{href:safeUrl(item.live_url),target:"_blank",rel:"noopener noreferrer"},item.live_url):item.publication_id?"Not public yet":"No submission"))));
    if(d.active||d.items.some(i=>i.publication_status==="SUBMITTED_PENDING_REVIEW"))bulkTimer=setTimeout(()=>void loadBulk().catch(()=>{}),d.active?4000:30000);
  }
  $("#bulk-task").addEventListener("change",selectBulkDefault);
  $("#bulk-filter").addEventListener("input",renderBulkPicker);
  $("#bulk-state-filter").addEventListener("change",renderBulkPicker);
  $("#bulk-select-ready").addEventListener("click",()=>{bulkSelected=new Set(bulkCandidates.filter(bulkReady).map(c=>c.site_id));renderBulkPicker();});
  $("#bulk-select-all").addEventListener("click",()=>{$("#bulk-task").value="check_only";bulkSelected=new Set(visibleBulkCandidates().map(c=>c.site_id));renderBulkPicker();});
  $("#bulk-select-none").addEventListener("click",()=>{bulkSelected.clear();renderBulkPicker();});
  $("#bulk-new").addEventListener("click",()=>{bulkChoosing=true;$("#bulk-select").hidden=false;$("#bulk-progress").hidden=true;selectedBulkCount();});
  $("#bulk-promote").addEventListener("click",e=>run("Continue selected sites with live publishing",async()=>{const current=await api("GET","/bulk/status");if(!current.run||current.run.action!=="check_only")throw new Error("This run is already in live mode.");const result=await api("POST","/bulk/"+current.run.id+"/promote",{approve_content:true});await loadBulk();return "Run #"+result.run.id+" will submit only on configured, permitted sites. Existing submissions are not duplicated.";},e.target));
  $("#bulk-start").addEventListener("click",e=>run("Start selected automation",async()=>{
    const action=$("#bulk-task").value;
    const d=await api("POST","/bulk/start",{count:bulkSelected.size,site_ids:[...bulkSelected],action,approve_content:action==="publish"});
    bulkChoosing=false;await loadBulk();return "Run #"+d.run.id+" queued. The VPS processes each site automatically.";
  },e.target));
  $("#refresh").addEventListener("click", refresh);
  $("#import-additional").addEventListener("click", (event) => {
    run("Import researched websites", async () => {
      const result = await api("POST", "/sites/import-additional");
      return `${result.created} added, ${result.skipped.length} skipped.`;
    }, event.currentTarget).then(refresh);
  });
  $("#discover-sites").addEventListener("click", (event) => {
    location.hash = "finder";
    pollFinder();
    run("Find free sites", async () => {
      const result = await api("POST", "/sites/discover");
      const names = result.added.map((site) => site.name);
      return names.length ? `Added ${names.length} for review: ${names.join(", ")}. Checking each one now.` : `No new matching sites (${result.matched} matched, all already known).`;
    }, event.currentTarget).then(refresh);
  });

  if (sessionStorage.getItem(KEY)) { setLocked(false); refresh(); }
  const requestedVerification = Number(new URLSearchParams(location.hash.slice(1)).get("verify"));
  if (requestedVerification > 0) {
    const openRequested = setInterval(() => {
      const site = sites.find(s => s.id === requestedVerification);
      if (site) {
        clearInterval(openRequested);
        history.replaceState(null, "", location.pathname);
        void openVerification(site, document.createElement("button"));
      }
    }, 500);
    setTimeout(() => clearInterval(openRequested), 30000);
  }

})();
