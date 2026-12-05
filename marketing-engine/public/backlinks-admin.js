"use strict";
// TenderHub Backlinks admin panel. Talks only to this engine's /api/v1/backlinks
// API with the engine key held in sessionStorage. Every value from the server
// is rendered as text (never as HTML). Passwords are sent once and cleared.
(() => {
  const API = "/api/v1/backlinks";
  const $ = (s) => document.querySelector(s);
  const KEY = "tenderhub-backlinks-key";
  let sites = [];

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

  function lock(message) {
    sessionStorage.removeItem(KEY);
    $("#app").hidden = true; $("#lock").hidden = true; $("#unlock").hidden = false; $("#status").replaceChildren();
    $("#unlock-error").textContent = message || "";
  }

  async function loadStatus() {
    const s = await api("GET", "/summary");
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
    $("#activity").replaceChildren(...rows.map((a) => el("li", {}, el("span", { class: "when" }, when(a.created_at)), el("strong", {}, a.action), ` ${a.entity_type} #${a.entity_id} · ${a.actor}`)));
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
    const rows = await api("GET", "/content");
    $("#posts").replaceChildren(...rows.slice(0, 60).map((c) => {
      const act = (label, method, path, body) => (e) => run(`${c.domain}: ${label}`, () => api(method, path, body), e.target).then(refresh);
      const viewPoster = (e) => run(`${c.domain}: poster`, async () => {
        show($("#poster-img"), await image(`/content/${c.id}/poster`));
        $("#poster-img").scrollIntoView({ block: "center" });
        return "shown in the Ad poster card";
      }, e.target);
      const desc = c.description.length > 220 ? `${c.description.slice(0, 220)}…` : c.description;
      return el("tr", {},
        el("td", {}, c.site_name, el("span", { class: "sub" }, c.domain)),
        el("td", {}, el("strong", {}, c.title), el("span", { class: "desc" }, desc), el("span", { class: "sub" }, `Link: ${c.target_url} · anchor “${c.anchor_text}”`)),
        el("td", {}, pill(c.status)),
        el("td", {}, el("div", { class: "actions" },
          c.poster_path ? el("button", { class: "small ghost", onclick: viewPoster }, "Poster") : null,
          c.status === "PENDING_APPROVAL" ? el("button", { class: "small ghost", onclick: act("approve", "POST", `/content/${c.id}/approve`) }, "Approve") : null,
          c.status === "APPROVED" ? el("button", { class: "small ghost", onclick: act("queue test run", "POST", `/content/${c.id}/publish`, { mode: "test" }) }, "Queue test run") : null)));
    }));
  }
  // ---- daily posters ----
  async function loadSchedule() {
    const s = await api("GET", "/schedule");
    const f = $("#schedule-form");
    f.enabled.checked = s.enabled; f.auto_approve.checked = s.auto_approve;
    f.daily_posters.value = s.daily_posters; f.per_site_weekly_limit.value = s.per_site_weekly_limit; f.slot_hour.value = s.slot_hour;
    for (const box of f.querySelectorAll("input[name=day]")) box.checked = s.slot_days.includes(box.value);
    const t = s.today_counts;
    $("#schedule-state").textContent = `${s.enabled ? "On" : "Off"} · ${s.mode} mode · today ${s.today}${s.posting_day ? "" : " (not a posting day)"}: ${t.posters_generated} poster(s), ${t.websites_selected} website(s)`
      + ` · ${t.websites_remaining} eligible website(s) left · next ${s.next_run_at ? when(s.next_run_at) : "—"} · ${s.designs_left} unused designs${s.last_result ? ` · last: ${s.last_result}` : ""}`;
    $("#schedule-runs").replaceChildren(...(s.today_posters.length ? s.today_posters.map((r) => el("tr", {},
      el("td", {}, "Poster " + r.slot, el("span", { class: "sub" }, r.design_key || "")), el("td", {}, r.site_name || "—"),
      el("td", {}, pill(r.publication_status || r.run_status || r.status)), el("td", {}, el("span", { class: "sub" }, r.detail || r.live_url || ""))))
      : [el("tr", {}, el("td", { colspan: "4", class: "muted" }, "No posters today yet."))]));
    $("#schedule-days").replaceChildren(...(s.history.length ? s.history.map((d) => el("tr", {}, el("td", {}, d.day),
      ...[d.posters_generated, d.websites_selected, d.waiting_approval, d.submitted_waiting_site, d.live_verified, d.needs_check, d.failed + d.rejected, d.no_website].map((n) => el("td", {}, String(n)))))
      : [el("tr", {}, el("td", { colspan: "9", class: "muted" }, "No daily posters yet."))]));
  }
  $("#schedule-form").addEventListener("submit", (e) => {
    e.preventDefault(); const f = e.target;
    const body = { enabled: f.enabled.checked, auto_approve: f.auto_approve.checked, daily_posters: Number(f.daily_posters.value), per_site_weekly_limit: Number(f.per_site_weekly_limit.value),
      slot_hour: Number(f.slot_hour.value), slot_days: [...f.querySelectorAll("input[name=day]:checked")].map((b) => b.value) };
    run("Save schedule", () => api("PUT", "/schedule", body), f.querySelector("button[type=submit]")).then(refresh);
  });
  $("#schedule-run").addEventListener("click", (e) => run("Make today's posters now", async () => (await api("POST", "/schedule/run")).note, e.target).then(refresh));

  // ---- published posters ----
  const safeUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
  async function loadPublished() {
    const rows = (await api("GET", "/publications")).slice(0, 80);
    $("#published").replaceChildren(...(rows.length ? rows.map((p) => {
      const live = p.live_url && safeUrl(p.live_url);
      const viewPoster = (e) => run(`${p.domain}: poster`, async () => { show($("#poster-img"), await image(`/content/${p.content_id}/poster`)); $("#poster-img").scrollIntoView({ block: "center" }); return "shown in the Ad poster card"; }, e.target);
      const record = (e) => { const u = window.prompt(`Live listing URL on ${p.domain}`); if (!u) return; run(`${p.domain}: record live URL`, () => api("POST", `/publications/${p.id}/manual-url`, { live_url: u.trim() }), e.target).then(refresh); };
      return el("tr", {},
        el("td", {}, p.site_name, el("span", { class: "sub" }, `${p.mode} · #${p.id} · ${when(p.updated_at || p.created_at)}`)),
        el("td", {}, pill(p.status), p.last_error ? el("span", { class: "sub" }, p.last_error.slice(0, 120)) : null),
        el("td", {}, live ? el("a", { href: live, target: "_blank", rel: "noopener noreferrer" }, live) : el("span", { class: "muted" }, "—")),
        el("td", {}, el("div", { class: "actions" },
          el("button", { class: "small ghost", onclick: viewPoster }, "Poster"),
          ["SUBMITTED_PENDING_REVIEW", "AWAITING_MANUAL", "NEEDS_REVIEW"].includes(p.status) ? el("button", { class: "small ghost", onclick: record }, "Record live URL") : null)));
    }) : [el("tr", {}, el("td", { colspan: "4", class: "muted" }, "Nothing published yet."))]));
  }

  async function refresh() {
    try { await Promise.all([loadStatus(), loadMailboxes(), loadSites(), loadActivity(), loadPosts(), loadSchedule(), loadPublished()]); }
    catch (e) { if (e.message !== "Forbidden") result("Refresh", e.message, true); }
  }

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
    sessionStorage.setItem(KEY, $("#key").value.trim()); $("#key").value = "";
    try { await api("GET", "/summary"); $("#unlock").hidden = true; $("#app").hidden = false; $("#lock").hidden = false; $("#unlock-error").textContent = ""; refresh(); }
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
  $("#refresh").addEventListener("click", refresh);
  $("#import-additional").addEventListener("click", (event) => {
    run("Import researched websites", async () => {
      const result = await api("POST", "/sites/import-additional");
      return `${result.created} added, ${result.skipped.length} skipped.`;
    }, event.currentTarget).then(refresh);
  });

  if (sessionStorage.getItem(KEY)) { $("#unlock").hidden = true; $("#app").hidden = false; $("#lock").hidden = false; refresh(); }
})();
