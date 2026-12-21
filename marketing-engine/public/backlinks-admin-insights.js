"use strict";
// Brand mentions and AI visibility pages (2.2.0) of the advanced dashboard.
// Same rules as the main script: this engine's API only, the key from this
// browser tab, every server value rendered as text. An API key typed here is
// sent once and the field is cleared; it is never read back.
(() => {
  const API = "/api/v1/backlinks";
  const KEY = "tenderhub-backlinks-key";
  const $ = (id) => document.getElementById(id);
  if (!$("mentions-rows") || !$("ai-engines")) return;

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
  const fill = (node, kids) => { node.replaceChildren(...kids); return node; };
  const empty = (cols, text) => el("tr", {}, el("td", { class: "muted", colspan: cols }, text));
  const pill = (text, tone = "") => el("span", { class: `pill ${tone}` }, text);
  const num = (v) => Number(v || 0).toLocaleString("en-US");
  const when = (v) => { if (!v) return "—"; const d = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(v) ? v : v.replace(" ", "T") + "Z"); return isNaN(d) ? "—" : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }); };
  const safeUrl = (v) => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
  const link = (url, text) => { const href = safeUrl(url); return href ? el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text || href) : document.createTextNode(text || "—"); };
  const stat = (label, value, cap) => el("div", { class: "stat" }, el("div", { class: "stat-label" }, label), el("div", { class: "stat-num" }, value), el("div", { class: "stat-cap" }, cap || ""));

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

  // ---------------------------------------------------------------- mentions
  const ANCHOR = { brand: "Brand name (best)", url: "Web address", keyword: "Keyword text", generic: "Generic words (click here, website)", image: "Image or empty", none: "No link" };
  const NAP = { full: "Name and all saved details", partial: "Name and some details", name_only: "Name only", none: "Name not shown" };
  let mentions = null;

  function renderMentions() {
    const d = mentions; if (!d) return;
    const t = d.totals;
    fill($("mentions-stats"), [
      stat("Listings checked", num(t.checked), t.waiting ? `${num(t.waiting)} waiting for the next page check` : `of ${num(t.tracked)} tracked`),
      stat("Name TenderHub on page", num(t.brand_named), `${num(t.mention_only)} named without a link`),
      stat("Live link with brand link text", `${num(t.branded_anchor)} / ${num(t.live_links)}`, `${num(t.link_without_brand)} live links where the page does not show the name`),
      stat("Need a change", num(d.needs_action), "see the last column below"),
    ]);
    const anchors = Object.entries(d.anchors || {}).sort((a, b) => b[1] - a[1]);
    fill($("mentions-anchors"), anchors.length ? anchors.map(([k, n]) => el("tr", {}, el("td", {}, ANCHOR[k] || k), el("td", {}, num(n)))) : [empty(2, "No live link has been checked yet.")]);
    const saved = d.profile_saved || {};
    const have = ["phone", "address", "city"].filter((k) => saved[k]);
    $("mentions-profile").textContent = have.length
      ? `Compared with the saved shared identity: ${have.join(", ")}. Only yes or no is stored.`
      : "No phone, address or city is saved in the shared identity (Accounts), so only the name is checked.";
    fill($("mentions-nap"), Object.entries(d.nap_levels || {}).map(([k, n]) => el("tr", {}, el("td", {}, NAP[k] || k), el("td", {}, num(n)))));
    const only = $("mentions-only-action").checked;
    const rows = d.rows.filter((r) => !only || (r.action && r.brand_checked_at));
    fill($("mentions-rows"), rows.length ? rows.map((r) => {
      const nap = r.nap;
      const details = !r.brand_checked_at ? "—" : !nap ? "—" : NAP[nap.level] || nap.level;
      return el("tr", {},
        el("td", {}, el("strong", {}, r.site_name || r.domain), el("div", { class: "muted" }, link(r.page_url, r.domain))),
        el("td", {}, pill(r.status === "LIVE" ? `Live · ${r.classification || "link"}` : r.status === "MENTION" ? "Name only" : String(r.status || "").toLowerCase().replace(/_/g, " "), r.status === "LIVE" ? "ok" : r.status === "MENTION" ? "warn" : "")),
        el("td", {}, r.brand_checked_at ? (ANCHOR[r.anchor_type] || "—") : "—", r.anchor_text ? el("div", { class: "muted" }, `“${String(r.anchor_text).slice(0, 80)}”`) : null),
        el("td", {}, !r.brand_checked_at ? "—" : r.brand_mentions > 0 ? pill(`Yes · ${r.brand_mentions}×`, "ok") : pill(nap && nap.name_variant ? "Written as “Tender Hub”" : "No", "warn")),
        el("td", {}, details),
        el("td", {}, r.action || "—"),
        el("td", { class: "nowrap" }, when(r.brand_checked_at)));
    }) : [empty(7, only ? "No listing needs a change." : "No listing is tracked yet.")]);
  }
  async function loadMentions() {
    $("mentions-message").textContent = "";
    try { mentions = await api("GET", "/mentions"); renderMentions(); }
    catch (e) { $("mentions-message").textContent = `Could not load brand mentions: ${e.message}`; }
  }
  $("mentions-refresh").addEventListener("click", loadMentions);
  $("mentions-only-action").addEventListener("change", renderMentions);

  // ------------------------------------------------------------ AI visibility
  let ai = null, shownRun = 0, poll = null;
  const say = (text) => { $("ai-message").textContent = text || ""; };
  const rate = (v) => `${Number(v || 0).toFixed(1).replace(/\.0$/, "")}%`;

  function cell(c) {
    if (!c) return el("td", { class: "muted" }, "—");
    if (c.status === "queued") return el("td", {}, pill("waiting"));
    if (c.status === "error") return el("td", { title: c.error || "" }, pill("error", "bad"));
    const label = c.mentioned && c.cited ? "Named + cited" : c.mentioned ? "Named" : c.cited ? "Cited" : "Not named";
    return el("td", {}, el("button", { type: "button", class: `small ${c.mentioned || c.cited ? "" : "ghost"}`, onclick: () => openAnswer(c.answer_id) }, label));
  }

  async function openAnswer(id) {
    try {
      const a = await api("GET", `/ai-visibility/answers/${id}`);
      $("ai-answer-title").textContent = a.question;
      $("ai-answer-meta").textContent = `${a.engine} · ${a.model || ""} · asked ${when(a.asked_at)} · ${a.mentioned ? "names TenderHub" : "does not name TenderHub"} · ${a.cited ? `cites tenderhub.lk (source ${a.citation_rank})` : "does not cite tenderhub.lk"}`;
      $("ai-answer-text").textContent = a.answer_text || a.error || "";
      fill($("ai-answer-sources"), a.citations.length ? a.citations.map((c) => el("li", {}, c.own ? pill("tenderhub.lk", "ok") : null, " ", link(c.url, c.domain), c.title && c.title !== c.domain ? ` — ${c.title}` : "")) : [el("li", { class: "muted" }, "The engine gave no sources for this answer.")]);
      $("ai-answer-card").hidden = false;
      $("ai-answer-card").scrollIntoView({ block: "nearest" });
    } catch (e) { say(`Could not open the answer: ${e.message}`); }
  }
  $("ai-answer-close").addEventListener("click", () => { $("ai-answer-card").hidden = true; });

  function engineRow(e) {
    const model = el("input", { type: "text", value: e.model, maxlength: 80, "aria-label": `${e.label} model`, spellcheck: "false" });
    const key = el("input", { type: "password", autocomplete: "off", placeholder: e.key_saved ? `Saved (${e.key_hint || "…"}) — type to replace` : "Paste the API key", "aria-label": `${e.label} API key` });
    const act = async (label, fn) => { say(`${label}…`); try { const r = await fn(); await loadAi(); return r; } catch (err) { say(`${label} failed: ${err.message}`); return null; } };
    const save = el("button", { type: "button", class: "small", onclick: async () => {
      const body = { model: model.value.trim() };
      if (key.value) body.api_key = key.value;
      key.value = "";
      if (await act(`Saving ${e.label}`, () => api("PUT", `/ai-visibility/engines/${e.engine}`, body))) say(`${e.label} saved.`);
    } }, "Save");
    const test = el("button", { type: "button", class: "small ghost", disabled: !e.key_saved, onclick: async () => {
      const r = await act(`Testing ${e.label} (one question)`, () => api("POST", `/ai-visibility/engines/${e.engine}/test`));
      if (r) say(r.ok ? `${e.label} works: answer received with ${r.sources} sources.` : `${e.label} test failed: ${r.error}`);
    } }, "Test");
    const toggle = el("button", { type: "button", class: "small ghost", disabled: !e.key_saved, onclick: async () => {
      if (await act(e.enabled ? `Switching ${e.label} off` : `Switching ${e.label} on`, () => api("PUT", `/ai-visibility/engines/${e.engine}`, { enabled: !e.enabled }))) say(`${e.label} is ${e.enabled ? "off" : "on"}.`);
    } }, e.enabled ? "Switch off" : "Switch on");
    const remove = el("button", { type: "button", class: "small danger", disabled: !e.key_saved, onclick: async () => {
      if (!window.confirm(`Remove the saved ${e.label} API key? The engine is switched off.`)) return;
      if (await act(`Removing the ${e.label} key`, () => api("PUT", `/ai-visibility/engines/${e.engine}`, { clear_key: true }))) say(`${e.label} key removed.`);
    } }, "Remove key");
    const status = !e.key_saved ? pill("no key") : e.status === "ok" ? pill(e.enabled ? "on · working" : "off · working", e.enabled ? "ok" : "") : e.status === "error" ? pill("error", "bad") : pill(e.enabled ? "on · not tested" : "off · not tested", "warn");
    return el("tr", {},
      el("td", {}, el("strong", {}, e.label), e.test_address ? el("div", { class: "muted" }, "test address in use") : null),
      el("td", {}, status, e.last_error ? el("div", { class: "muted" }, e.last_error) : null),
      el("td", {}, model), el("td", {}, key),
      el("td", { class: "actions" }, save, test, toggle, remove));
  }

  function renderAi() {
    const d = ai; if (!d) return;
    const s = d.summary, run = d.run;
    fill($("ai-run-pick"), d.runs.length ? d.runs.map((r) => el("option", { value: r.id, selected: run && r.id === run.id }, `Run ${r.id} · ${when(r.started_at)} · ${r.status}`)) : [el("option", { value: "" }, "No run yet")]);
    const ready = d.engines.filter((e) => e.ready).length;
    const asked = d.prompts.filter((p) => p.enabled).length;
    $("ai-run-now").disabled = !ready || !asked || (run && run.status === "running");
    $("ai-run-now").textContent = run && run.status === "running" ? "Run in progress…" : `Ask all questions now (${asked * ready} calls)`;
    fill($("ai-stats"), s ? [
      stat("Answers that name TenderHub", rate(s.mention_rate), `${num(s.mentioned)} of ${num(s.answered)} answers`),
      stat("Answers that cite tenderhub.lk", rate(s.citation_rate), `${num(s.cited)} of ${num(s.answered)} answers`),
      stat("Share of all sources", rate(s.share_of_voice), `${num(s.own_citations)} of ${num(s.citations)} cited sources`),
      stat("Calls this month", `${num(d.usage.used)} / ${num(d.usage.cap)}`, run && run.progress && run.progress.waiting ? `${num(run.progress.waiting)} questions waiting` : `${num(s.errors)} errors in this run`),
    ] : [
      stat("Engines ready", `${ready} / ${d.engines.length}`, ready ? "Ready to ask" : "Save an API key below, test it and switch it on"),
      stat("Questions", num(asked), "switched on"),
      stat("Calls this month", `${num(d.usage.used)} / ${num(d.usage.cap)}`, ""),
      stat("Runs", "0", "No run yet"),
    ]);
    const names = Object.fromEntries(d.engines.map((e) => [e.engine, e.label]));
    const per = s ? Object.entries(s.engines || {}) : [];
    fill($("ai-by-engine"), per.length ? per.map(([k, v]) => el("tr", {}, el("td", {}, names[k] || k), el("td", {}, num(v.answered)), el("td", {}, `${num(v.mentioned)} (${rate(v.mention_rate)})`), el("td", {}, `${num(v.cited)} (${rate(v.citation_rate)})`), el("td", {}, num(v.errors)))) : [empty(5, "No run yet.")]);
    fill($("ai-trend"), d.trend.length ? d.trend.map((t) => el("tr", {}, el("td", {}, `${t.week_key || ""} · run ${t.run_id}`), el("td", {}, num(t.answered)), el("td", {}, rate(t.mention_rate)), el("td", {}, rate(t.citation_rate)), el("td", {}, rate(t.share_of_voice)))) : [empty(5, "The trend starts after the first finished run.")]);
    const cols = s ? Object.keys(s.engines || {}) : [];
    fill($("ai-matrix-head"), [el("tr", {}, el("th", {}, "Question"), ...cols.map((c) => el("th", {}, names[c] || c)))]);
    fill($("ai-matrix"), d.matrix.length ? d.matrix.map((m) => el("tr", {}, el("td", {}, m.text, " ", el("span", { class: "muted" }, `(${m.lang})`)), ...cols.map((c) => cell(m.engines[c])))) : [empty(1 + cols.length, "No run yet.")]);
    fill($("ai-domains"), s && s.top_domains.length ? s.top_domains.map((t) => el("tr", {}, el("td", {}, t.own ? pill(t.domain, "ok") : t.domain), el("td", {}, num(t.count)), el("td", {}, rate(t.share)))) : [empty(3, "No sources yet.")]);
    fill($("ai-competitors"), s && s.competitors.length ? s.competitors.map((c) => el("tr", {}, el("td", {}, c.name), el("td", {}, num(c.answers)), el("td", {}, rate(c.rate)))) : [empty(3, d.settings.competitors.length ? "None of the watched names appeared in this run." : "No name is watched yet.")]);
    if (document.activeElement !== $("ai-competitor-list")) $("ai-competitor-list").value = d.settings.competitors.join("\n");
    if (!$("ai-engines").contains(document.activeElement)) fill($("ai-engines"), d.engines.map(engineRow));
    if (!$("ai-settings").contains(document.activeElement)) {
      $("ai-enabled").checked = d.settings.enabled; $("ai-weekday").value = d.settings.weekday; $("ai-hour").value = d.settings.hour; $("ai-cap").value = d.settings.monthly_call_cap;
    }
    $("ai-usage").textContent = `${d.usage.month}: ${num(d.usage.used)} calls used, ${num(d.usage.queued)} waiting, ${num(d.usage.left)} left under the limit of ${num(d.usage.cap)}. One weekly run now needs ${num(asked * ready)} calls.`;
    fill($("ai-prompts"), d.prompts.map((p) => el("tr", {}, el("td", {}, p.text), el("td", {}, { en: "English", si: "Sinhala", ta: "Tamil" }[p.lang] || p.lang),
      el("td", {}, el("button", { type: "button", class: `small ${p.enabled ? "" : "ghost"}`, onclick: async () => { try { await api("PUT", `/ai-visibility/prompts/${p.id}`, { enabled: !p.enabled }); await loadAi(); } catch (e) { say(`Could not change the question: ${e.message}`); } } }, p.enabled ? "On" : "Off")))));
    $("ai-note").textContent = d.note || "";
    clearTimeout(poll);
    if (run && run.status === "running" && location.hash === "#aivis") poll = setTimeout(loadAi, 5000);
  }
  async function loadAi() {
    try { ai = await api("GET", `/ai-visibility${shownRun ? `?run=${shownRun}` : ""}`); renderAi(); }
    catch (e) { say(`Could not load AI visibility: ${e.message}`); }
  }
  $("ai-run-pick").addEventListener("change", () => { shownRun = Number($("ai-run-pick").value) || 0; $("ai-answer-card").hidden = true; loadAi(); });
  $("ai-run-now").addEventListener("click", async () => {
    if (!ai) return;
    const calls = ai.prompts.filter((p) => p.enabled).length * ai.engines.filter((e) => e.ready).length;
    if (!window.confirm(`Send ${calls} questions to the AI engines now? Each one is billed by its provider.`)) return;
    say("Starting the run…");
    try { const r = await api("POST", "/ai-visibility/run"); shownRun = 0; say(r.started ? `Run ${r.run_id} started: ${r.calls} questions. Results fill in below.` : r.note || "A run is already in progress."); await loadAi(); }
    catch (e) { say(`The run did not start: ${e.message}`); }
  });
  $("ai-settings").addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("PUT", "/ai-visibility/settings", { enabled: $("ai-enabled").checked, weekday: $("ai-weekday").value, hour: Number($("ai-hour").value), monthly_call_cap: Number($("ai-cap").value) }); document.activeElement.blur(); say("Schedule and limit saved."); await loadAi(); }
    catch (err) { say(`Not saved: ${err.message}`); }
  });
  $("ai-competitor-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("PUT", "/ai-visibility/settings", { competitors: $("ai-competitor-list").value.split(/\n+/).map((v) => v.trim()).filter(Boolean) }); document.activeElement.blur(); say("Competitor list saved. It is used from the next run."); await loadAi(); }
    catch (err) { say(`Not saved: ${err.message}`); }
  });
  $("ai-add-prompt").addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("POST", "/ai-visibility/prompts", { text: $("ai-new-prompt").value, lang: $("ai-new-lang").value }); $("ai-new-prompt").value = ""; say("Question added."); await loadAi(); }
    catch (err) { say(`Not added: ${err.message}`); }
  });

  // Load a page when it is opened and the dashboard is unlocked.
  function show() {
    if (!sessionStorage.getItem(KEY) || $("app").hidden) return;
    if (location.hash === "#mentions") loadMentions();
    if (location.hash === "#aivis") loadAi(); else clearTimeout(poll);
  }
  window.addEventListener("hashchange", show);
  new MutationObserver(show).observe($("app"), { attributes: true, attributeFilter: ["hidden"] });
  show();
})();
