"use strict";
// Brands page (2.3.0) of the advanced dashboard: WorkSuite and any website the
// owner adds, running the same process beside TenderHub. Same rules as the main script:
// this engine's API only, the key from this browser tab, every server value
// rendered as text.
(() => {
  const API = "/api/v1/backlinks";
  const KEY = "tenderhub-backlinks-key";
  const $ = (id) => document.getElementById(id);
  if (!$("brands-root")) return;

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
  const empty = (cols, text) => el("tr", {}, el("td", { class: "muted", colspan: cols }, text));
  const pill = (text, tone = "") => el("span", { class: `pill ${tone}` }, text);
  const when = (v) => { if (!v) return "—"; const d = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(v) ? v : v.replace(" ", "T") + "Z"); return isNaN(d) ? "—" : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }); };
  const safeUrl = (v) => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
  const link = (url, text) => { const href = safeUrl(url); return href ? el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text || href) : document.createTextNode(text || "—"); };
  const stat = (label, value, cap) => el("div", { class: "stat" }, el("div", { class: "stat-label" }, label), el("div", { class: "stat-num" }, value), el("div", { class: "stat-cap" }, cap || ""));
  const table = (heads, rows, cols) => el("div", { class: "table-wrap" }, el("table", { class: "compact" }, el("thead", {}, el("tr", {}, heads.map((h) => el("th", {}, h)))), el("tbody", {}, rows.length ? rows : empty(cols || heads.length, "Nothing yet."))));

  async function api(method, path, body) {
    const res = await fetch(API + path, {
      method, cache: "no-store",
      headers: { "x-marketing-key": sessionStorage.getItem(KEY) || "", "x-marketing-actor": "admin-panel", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) throw new Error(json.error || `HTTP ${res.status}`);
    return json.data;
  }
  const say = (text) => { $("brands-message").textContent = text || ""; };

  const STATE = { ready: ["Ready", "ok"], listed: ["Listing sent", "ok"], waiting: ["Waiting", "warn"], not_relevant: ["Not relevant", ""] };
  const PUB = { PUBLISHED: ["Published", "ok"], SUBMITTED_PENDING_REVIEW: ["Sent, site reviewing", "ok"], DRY_RUN: ["Test fill done", ""], QUEUED: ["Queued", ""], RETRY: ["Will retry", "warn"], NEEDS_HUMAN: ["Needs a person", "warn"], NEEDS_REVIEW: ["Check the site", "warn"], FAILED: ["Failed", "bad"], FAILED_VERIFICATION: ["Stopped by a check", "bad"], CANCELLED: ["Cancelled", ""] };

  function brandCard(b, mode) {
    const s = b.settings, t = b.totals;
    const enabled = el("input", { type: "checkbox", id: `brand-on-${b.key}` }); enabled.checked = s.enabled;
    const limit = el("select", { id: `brand-limit-${b.key}`, "aria-label": "Listings per day" }, [1, 2, 3].map((n) => { const o = el("option", { value: n }, `${n} a day`); if (n === s.daily_limit) o.selected = true; return o; }));
    const email = el("input", { type: "email", id: `brand-email-${b.key}`, placeholder: `Leave empty to use ${b.profile.email || "the public address"}`, value: s.contact_email || "", autocomplete: "off" });
    const save = el("button", { type: "button", class: "primary", onclick: async () => {
      save.disabled = true;
      try { await api("PUT", `/brands/${b.key}/settings`, { enabled: enabled.checked, daily_limit: Number(limit.value), contact_email: email.value.trim() }); say(`${b.name}: saved.`); await load(); }
      catch (e) { say(`Not saved: ${e.message}`); }
      finally { save.disabled = false; }
    } }, "Save");

    const sites = b.sites.map((r) => {
      const [label, tone] = STATE[r.state] || [r.state, ""];
      const act = r.state === "ready" ? el("button", { type: "button", class: "small", onclick: async (ev) => {
        ev.target.disabled = true; say(`Test fill on ${r.domain}: working…`);
        try { const out = await api("POST", `/brands/${b.key}/sites/${r.site_id}/preview`); say(`${r.domain}: ${out.publication ? (PUB[out.publication.status] || [out.publication.status])[0] : "post prepared"}. ${out.publication && out.publication.last_error ? out.publication.last_error : out.note}`); await load(); }
        catch (e) { say(`${r.domain}: ${e.message}`); ev.target.disabled = false; }
      } }, "Test fill") : "";
      return el("tr", {}, el("td", {}, el("strong", {}, r.name || r.domain), el("br"), link(`https://${r.domain}`, r.domain)), el("td", {}, pill(label, tone)), el("td", {}, r.reason || "—"), el("td", { class: "nowrap" }, act));
    });
    const posts = b.posts.map((p) => {
      const [label, tone] = PUB[p.publication_status] || [p.publication_status ? p.publication_status : p.status === "PENDING_APPROVAL" ? "Waiting for approval" : "Prepared", ""];
      const text = el("details", {}, el("summary", {}, p.title), el("p", { class: "answer-text" }, p.description), el("p", { class: "muted" }, `Link text: ${p.anchor_text} · Link: ${p.target_url}`));
      return el("tr", {}, el("td", {}, p.domain), el("td", {}, text), el("td", {}, pill(label + (p.publication_mode === "test" ? " (test)" : ""), tone), p.publication_note ? el("div", { class: "muted" }, p.publication_note) : ""), el("td", {}, p.live_url ? link(p.live_url, "Open listing") : "—"), el("td", { class: "nowrap" }, when(p.created_at)));
    });
    const links = b.links.map((l) => el("tr", {}, el("td", {}, l.domain), el("td", {}, link(l.page_url, "Open listing")), el("td", {}, pill(l.status === "LIVE" ? `Live · ${l.classification || "link"}` : l.status, l.status === "LIVE" ? "ok" : "")), el("td", { class: "nowrap" }, when(l.last_checked_at))));
    const details = Object.entries({ Company: b.profile.legal_name, Phone: b.profile.phone, Mobile: b.profile.mobile, Email: (b.settings && b.settings.contact_email) || b.profile.email, Address: b.profile.address, District: b.profile.district, Website: b.home }).filter((x) => x[1]);

    return el("div", { class: "brand-block" },
      el("h2", { class: "brand-title" }, b.name, " ", el("span", { class: "muted" }, b.home.replace(/^https?:\/\//, ""))),
      el("div", { class: "stats" },
        stat("Publishing", s.enabled ? "On" : "Off", mode === "live" ? `${b.sent_today} of ${s.daily_limit} sent today` : "Engine is in test mode: nothing is submitted"),
        stat("Websites ready", `${t.ready}`, `${t.waiting} waiting · ${t.not_relevant} not relevant`),
        stat("Listings sent", `${t.listed}`, "one listing per website"),
        stat("Live links found", `${t.live_links} of ${b.target_live_links}`, `Goal: the same as TenderHub (${b.target_live_links} live) · ${t.links} pages tracked`)),
      el("div", { class: "grid2" },
        el("section", { class: "card" }, el("h2", {}, `${b.name}: publishing`),
          el("p", { class: "muted" }, "When on, each cycle sends this brand's ad to the next ready website, after TenderHub's own work. It uses its own daily allowance, never TenderHub's."),
          el("div", { class: "stack-form" },
            el("label", { class: "inline-check" }, enabled, ` Publish ${b.name} listings automatically`),
            el("label", {}, "Most listings in a day", limit),
            el("label", {}, "Contact email on forms", email),
            save)),
        el("section", { class: "card" }, el("h2", {}, "Details shown on listings"),
          el("p", { class: "muted" }, `Public details printed on ${b.home.replace(/^https?:\/\//, "")}. Nothing else is entered.`),
          table(["Detail", "Value"], details.filter(([, v]) => v).map(([k, v]) => el("tr", {}, el("td", {}, k), el("td", {}, v)))))),
      el("section", { class: "card" }, el("h2", {}, "Websites"), el("p", { class: "muted" }, "Only websites where the engine's automation is already set up. \"Waiting\" says what is missing."),
        table(["Website", "State", "Why", ""], sites)),
      el("section", { class: "card" }, el("h2", {}, "Posts"), table(["Website", "Post", "Result", "Listing", "Made"], posts)),
      el("section", { class: "card" }, el("h2", {}, "Listing pages and links"), table(["Website", "Page", "Link", "Last checked"], links)),
      b.custom ? el("details", { class: "card" }, el("summary", {}, "Edit the details read from the website"), detailsForm(b)) : "");
  }

  // A website the owner added: what the engine read from it, for the owner to correct and confirm.
  function detailsForm(b) {
    const d = b.details || { name: b.name, tagline: "", sentences: [], profile: {}, source: {} };
    const field = (label, id, value, attrs = {}) => { const i = el("input", { type: "text", id: `${id}-${b.key}`, value: value || "", autocomplete: "off", ...attrs }); return [el("label", {}, label, i), i]; };
    const [nameL, name] = field("Name", "bd-name", d.name, { maxlength: 60 });
    const [tagL, tag] = field("Headline (shown on the poster)", "bd-tag", d.tagline, { maxlength: 100 });
    const [mailL, mail] = field("Email", "bd-mail", d.profile.email, { type: "email" });
    const [phoneL, phone] = field("Phone", "bd-phone", d.profile.phone);
    const [adrL, adr] = field("Address", "bd-adr", d.profile.address);
    const [cityL, city] = field("City", "bd-city", d.profile.city);
    const lines = el("textarea", { id: `bd-lines-${b.key}`, rows: 8 }); lines.value = (d.sentences || []).join("\n");
    const send = async (confirm, ev) => {
      ev.target.disabled = true; say(`${b.name}: saving…`);
      try {
        await api("PUT", `/brands/${b.key}`, { name: name.value, tagline: tag.value, sentences: lines.value.split(/\n+/).map((x) => x.trim()).filter(Boolean), profile: { email: mail.value, phone: phone.value, address: adr.value, city: city.value }, ...(confirm ? { confirm: true } : {}) });
        say(confirm ? `${name.value}: details confirmed. Ads can now be prepared.` : `${name.value}: saved.`); await load();
      } catch (e) { say(`${b.name}: ${e.message}`); ev.target.disabled = false; }
    };
    const stop = el("button", { type: "button", class: "small", onclick: async (ev) => {
      if (ev.target.dataset.sure !== "1") { ev.target.dataset.sure = "1"; ev.target.textContent = "Press again to stop using this website"; return; }
      try { await api("POST", `/brands/${b.key}/archive`); say(`${b.name}: no longer used. Its posts and history are kept.`); await load(); } catch (e) { say(`${b.name}: ${e.message}`); }
    } }, "Stop using this website");
    return el("div", { class: "stack-form wide" },
      el("p", { class: "muted" }, `Read from ${(d.source.pages || [b.home]).join(" and ")}${d.source.read_at ? " on " + when(d.source.read_at) : ""}. Ads are written only from the sentences below, so check every line and remove anything that is not true today.`),
      nameL, tagL, el("label", {}, "Sentences about the business (one per line, at least 3)", lines), mailL, phoneL, adrL, cityL,
      el("div", { class: "row-actions" },
        el("button", { type: "button", class: "small", onclick: (ev) => send(false, ev) }, "Save"),
        b.status === "draft" ? el("button", { type: "button", class: "primary", onclick: (ev) => send(true, ev) }, "Confirm details") : "", stop));
  }
  function draftCard(b) {
    return el("div", { class: "brand-block" },
      el("h2", { class: "brand-title" }, b.name, " ", el("span", { class: "muted" }, b.home.replace(/^https?:\/\//, "")), " ", pill("Waiting for your confirmation", "warn")),
      el("section", { class: "card" }, el("h2", {}, "Details read from the website"), detailsForm(b)));
  }
  function addCard(d) {
    const url = el("input", { type: "url", id: "brand-add-url", placeholder: "https://example.lk", autocomplete: "off" });
    const go = el("button", { type: "button", class: "small", id: "brand-add-go", onclick: async () => {
      if (!url.value.trim()) { say("Enter the website address first."); return; }
      go.disabled = true; say(`Reading ${url.value.trim()}…`);
      try { const b = await api("POST", "/brands", { url: url.value.trim() }); say(`${b.name}: read ${b.sentences.length} sentences from ${b.host}. Check the details below and confirm them.`); await load(); }
      catch (e) { say(`Could not add the website: ${e.message}`); go.disabled = false; }
    } }, "Read website");
    return el("div", { class: "brand-block" }, el("section", { class: "card" }, el("h2", {}, "Add another website"),
      el("p", { class: "muted" }, `Give the address of a website you own. The engine reads its public pages (name, description, contact details), you check and confirm them, and it then runs the same process as for TenderHub (${d.tenderhub_live_links} live links today): ads written from the website's own words, one listing per directory website, links checked every day. No accounts are created.`),
      el("div", { class: "stack-form" }, el("label", {}, "Website address", url), go)));
  }

  let loading = false;
  async function load() {
    if (loading) return; loading = true;
    try {
      const d = await api("GET", "/brands");
      $("brands-root").replaceChildren(...d.brands.map((b) => (b.status === "draft" ? draftCard(b) : brandCard(b, d.mode))), addCard(d));
      $("brands-note").textContent = d.note;
    } catch (e) { say(`Could not load: ${e.message}`); }
    finally { loading = false; }
  }
  const show = () => { if (!$("app").hidden && location.hash.replace("#", "") === "brands" && sessionStorage.getItem(KEY)) load(); };
  $("brands-refresh").addEventListener("click", () => { say(""); load(); });
  window.addEventListener("hashchange", show);
  new MutationObserver(show).observe($("app"), { attributes: true, attributeFilter: ["hidden"] });
  show();
})();
