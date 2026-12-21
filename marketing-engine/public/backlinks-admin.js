'use strict';
const $ = id => document.getElementById(id);
const state = { key: sessionStorage.getItem('backlink-api-key') || sessionStorage.getItem('tenderhub-backlinks-key') || '', sites: [], pubs: [], content: [], filter: 'all', edit: null, loading: false, remoteVerification: false, sessions: new Map() };
const safeUrl = value => { try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? u.href : '#'; } catch { return '#'; } };
const resultLabels = {
  verified: 'Published with verified links',
  pending: 'Submitted · verification pending',
  blocked: 'Blocked',
};
const submittedStatuses = ['PUBLISHED', 'SUBMITTED_PENDING_REVIEW'];
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
function message(text, error = false) { $('message').textContent = text; $('message').className = error ? 'error' : ''; $('message').hidden = false; }
const KEY_HELP = 'That key contains spaces or symbols an engine key cannot have. Copy the key again and paste only the key.';
const validKey = key => /^[\x21-\x7e]+$/.test(key);
async function api(path, method = 'GET', body) {
  // A key is plain letters, digits and symbols. Anything else was picked up while copying.
  if (!validKey(state.key)) { $('connect').hidden = false; throw new Error(KEY_HELP); }
  const response = await fetch('/api/v1/backlinks' + path, { method, cache: 'no-store', headers: { 'x-marketing-key': state.key, 'x-marketing-actor': 'admin-panel', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.success === false) {
    if (response.status === 403 && state.key === '@browser-session') { $('connect').hidden = true; throw new Error('Browser connection expired. Open your connected dashboard link again.'); }
    if (response.status === 403) $('connect').hidden = false;
    throw new Error(json.error || `Request failed (${response.status}).`);
  }
  return json.data;
}
const visitUrl = site => safeUrl(site.login_config?.url || site.login_url || site.register_config?.url || site.registration_url || site.url);
function siteStatus(site) {
  const problem = attention(site);
  if (problem) return { title: problem.title, detail: problem.detail, tone: 'warn', task: 'verification' };
  if (!site.enabled) return { title: 'Paused', detail: 'This website is disabled.', tone: '', task: null };
  if (site.automation_policy === 'manual') return { title: 'Automation not enabled', detail: 'Choose a publishing method in Settings.', tone: '', task: 'setup' };
  if (!site.has_credential) return { title: 'Account needed', detail: 'Add the website login or API token in Settings.', tone: 'warn', task: 'setup' };
  if (site.automation_policy === 'browser_permitted' && (!site.publish_config?.url || !site.publish_config?.fields || !site.publish_config?.submit_selector)) return { title: 'Publishing setup needed', detail: 'Add the publishing page and form fields in Settings.', tone: 'warn', task: 'setup' };
  if (['failed', 'error'].includes(site.login_status)) return { title: 'Sign-in failed', detail: site.last_error || 'Check the login details in Settings.', tone: 'bad', task: 'setup' };
  if (site.login_status === 'success') return { title: 'Signed in', detail: 'Session saved for automation.', tone: 'good', task: null };
  if (site.automation_policy === 'api') return { title: 'API configured', detail: 'The worker checks the token before publishing.', tone: 'blue', task: null };
  return { title: 'Waiting for automation', detail: 'The scheduler will check this website on its next eligible pass.', tone: '', task: null };
}
function focusCheck(site) {
  const card = document.getElementById(`check-${site.id}`);
  if (card) { card.scrollIntoView({ behavior: 'smooth', block: 'center' }); card.focus({ preventScroll: true }); }
}
function attention(site) {
  const c = site.challenge_status || '';
  const pub = state.pubs.find(p => p.site_id === site.id && ['NEEDS_HUMAN', 'NEEDS_REVIEW'].includes(p.status));
  if (pub?.status === 'NEEDS_REVIEW') return { title: 'Check previous submission', detail: pub.last_error || 'Check whether this was already published before submitting again.', type: 'review' };
  if (site.login_status === 'success' && c === 'none' && !pub && site.account_status !== 'pending_verification') return null;
  if (/captcha|turnstile/.test(c)) return { title: 'CAPTCHA verification', detail: 'Complete the security check in the verification browser, then sign in.', type: 'captcha' };
  if (c === 'two_factor' || /\botp\b|two.factor|one.time|verification code/i.test(site.last_error || '')) return { title: 'OTP / two-step verification', detail: 'Enter the code from your email, phone or authenticator in the website.', type: 'otp' };
  if (c === 'email_verification' || site.account_status === 'pending_verification') return { title: 'Verify your email', detail: 'Open the email confirmation link in the verification browser, then sign in.', type: 'email' };
  if (/cloudflare|access_denied/.test(c) || site.login_status === 'blocked') return { title: 'Website security check', detail: 'Open the website and complete its security check.', type: 'security' };
  if (['needs_human', 'reauth_required'].includes(site.login_status) || pub) return { title: 'Sign-in needs attention', detail: site.last_error || pub?.last_error || 'Sign in again to resume automation.', type: 'login' };
  return null;
}
function button(label, action, cls = 'quiet') { const b = el('button', cls, label); b.type = 'button'; b.onclick = async () => { b.disabled = true; try { await action(); } catch (e) { message(e.message, true); } finally { b.disabled = false; } }; return b; }
function link(label, url) { const a = el('a', 'button-link', label); a.href = safeUrl(url); a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
function verificationButton(site) {
  const session = state.sessions.get(site.id);
  const waiting = session && ['opening', 'waiting'].includes(session.state);
  const b = button(waiting ? 'Verification window open' : 'Open verification window ↗', async () => {
    if (state.remoteVerification) {
      sessionStorage.setItem('tenderhub-backlinks-key', state.key);
      window.location.assign('/backlinks-admin-advanced.html#verify=' + site.id);
      return;
    }
    message('Opening the website in the browser on the engine computer…');
    const result = await api(`/sites/${site.id}/human-session`, 'POST', { timeout_minutes: 15 });
    state.sessions.set(site.id, result); message(result.note); await load();
  }, 'primary');
  b.disabled = Boolean(waiting); return b;
}
async function automationStatus() {
  // This engine reports automation through its posting schedule.
  const schedule = await api('/schedule');
  state.remoteVerification = true;
  return { enabled: schedule.enabled, running: false, interval_seconds: 600, schedule };
}
function render() {
  const needs = state.sites.filter(s => attention(s));
  const setup = state.sites.filter(s => siteStatus(s).task === 'setup');
  const signedIn = state.sites.filter(s => siteStatus(s).title === 'Signed in');
  $('checks-count').textContent = needs.length;
  $('filter-all-count').textContent = state.sites.length;
  $('filter-attention-count').textContent = needs.length;
  $('filter-setup-count').textContent = setup.length;
  $('filter-ready-count').textContent = signedIn.length;
  $('next-action').hidden = false;
  const nextButton = $('next-button');
  if (needs.length) {
    $('next-title').textContent = `${needs.length} website${needs.length === 1 ? '' : 's'} need${needs.length === 1 ? 's' : ''} your attention`;
    $('next-detail').textContent = 'Start with the first check below. Other eligible websites can keep running.';
    nextButton.textContent = 'Review first check ↓'; nextButton.onclick = () => focusCheck(needs[0]);
  } else if (setup.length) {
    $('next-title').textContent = `Finish setup for ${setup.length} website${setup.length === 1 ? '' : 's'}`;
    $('next-detail').textContent = `${setup[0].name}: ${siteStatus(setup[0]).detail}`;
    nextButton.textContent = 'Complete setup'; nextButton.onclick = () => openSetup(setup[0]);
  } else if (!state.sites.length) {
    $('next-title').textContent = 'Add your first website';
    $('next-detail').textContent = 'Add a website and its account details, or import your opportunity CSV.';
    nextButton.textContent = '+ Add website'; nextButton.onclick = () => openSetup();
  } else {
    const pending = state.content.filter(c => c.status === 'PENDING_APPROVAL').length;
    $('next-title').textContent = pending ? `${pending} content item${pending === 1 ? '' : 's'} waiting for approval` : 'No verification checks waiting';
    $('next-detail').textContent = pending ? 'Review the content before it can enter the publishing queue.' : 'See the automation status above for scheduled work.';
    nextButton.textContent = pending ? 'Review content ↓' : 'View websites ↓';
    nextButton.onclick = () => { const target = pending ? document.querySelector('.history') : document.querySelector('.websites'); if (pending) target.open = true; target.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  }
  $('attention-count').textContent = needs.length;
  $('attention-section').hidden = !needs.length;
  $('attention-cards').replaceChildren();
  for (const site of needs) {
    const problem = attention(site); const card = el('article', 'attention-card');
    card.id = `check-${site.id}`; card.tabIndex = -1;
    const identity = el('div', 'check-identity');
    identity.append(el('span', 'badge warn', problem.title.toUpperCase()), el('h3', '', site.name), el('p', 'small muted', site.domain));
    const instruction = el('div', 'check-instruction'); instruction.append(el('p', 'small', problem.detail));
    const session = state.sessions.get(site.id); if (session) instruction.append(el('p', 'small muted', session.detail));
    const actions = el('div', 'actions');
    if (problem.type !== 'review') actions.append(verificationButton(site));
    actions.append(link('Visit page ↗', visitUrl(site))); card.append(identity, instruction, actions); $('attention-cards').append(card);
  }
  const search = $('search').value.toLowerCase();
  const shown = state.sites.filter(s => (!search || `${s.name} ${s.domain}`.toLowerCase().includes(search)) && (state.filter === 'all' || state.filter === 'attention' && attention(s) || state.filter === 'setup' && siteStatus(s).task === 'setup' || state.filter === 'ready' && siteStatus(s).title === 'Signed in'));
  $('site-caption').textContent = `Showing ${shown.length} of ${state.sites.length} websites · Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  $('site-list').replaceChildren(); $('empty').hidden = Boolean(shown.length);
  $('empty').textContent = state.sites.length ? 'No websites match this filter.' : 'Add a website or import your CSV to get started.';
  for (const site of shown) {
    const row = el('article', 'site-row'); const name = el('div'); name.append(el('span', 'site-name', site.name)); const domain = el('a', 'site-domain', site.domain + ' ↗'); domain.href = visitUrl(site); domain.target = '_blank'; domain.rel = 'noopener noreferrer'; name.append(domain);
    const status = el('div', 'site-state'); const problem = attention(site); const current = siteStatus(site);
    status.append(el('span', 'badge ' + current.tone, current.title), el('p', 'muted', current.detail));
    const actions = el('div', 'actions');
    if (problem) actions.append(button('Review check ↑', () => focusCheck(site), 'review-button'));
    else if (current.task === 'setup') actions.append(button('Complete setup', () => openSetup(site), 'setup-button'));
    else actions.append(link('Visit page ↗', visitUrl(site)));
    actions.append(button('Settings', () => openSetup(site)));
    row.append(name, status, actions); $('site-list').append(row);
  }
  $('history-count').textContent = ` · ${state.content.length} content items, ${state.pubs.length} publications`;
  $('content-list').replaceChildren();
  for (const content of state.content.filter(c => c.status === 'PENDING_APPROVAL')) {
    const row = el('div', 'history-row'); const text = el('div'); text.append(el('strong', '', `${content.site_name} · Awaiting approval`), el('p', 'muted', content.description));
    row.append(text, button('Approve', async () => { await api(`/content/${content.id}/approve`, 'POST', {}); message('Content approved. The scheduler will queue it on the next eligible site pass.'); await load(); })); $('content-list').append(row);
  }
  $('publication-list').replaceChildren();
  for (const pub of state.pubs.slice(0, 30)) {
    const row = el('div', 'history-row'); const text = el('div'); text.append(el('strong', '', `${pub.site_name} · ${pub.content_title}`), el('p', 'muted', pub.last_error || pub.mode + ' mode'));
    row.append(text, el('span', 'badge ' + (pub.status === 'PUBLISHED' ? 'good' : /HUMAN|REVIEW|FAILED/.test(pub.status) ? 'warn' : ''), pub.status.replaceAll('_', ' ')));
    if (pub.live_url) row.append(link('View listing ↗', pub.live_url)); $('publication-list').append(row);
  }
}
async function load() {
  if (!state.key || state.loading) return; state.loading = true;
  try {
    const [summary, sites, automation, pubs, content] = await Promise.all([api('/summary'), api('/sites'), automationStatus(), api('/publications'), api('/content')]);
    state.sites = sites; state.pubs = pubs; state.content = content;
    $('connect').hidden = true; $('total').textContent = summary.sites.total; $('published').textContent = summary.publications.published; $('live').textContent = summary.links.live;
    $('mode').textContent = summary.mode === 'live' ? 'Live mode' : 'TEST · No submissions'; $('mode').className = 'badge ' + (summary.mode === 'live' ? 'good' : 'blue');
    $('scheduler').textContent = !automation.enabled ? 'Automation paused' : automation.running ? 'Automation is working' : 'Automation is on';
    $('scheduler-dot').className = 'dot' + (automation.enabled ? ' on' : '');
    $('scheduler-detail').textContent = automation.enabled ? `Checks every ${automation.interval_seconds} seconds · Site setup retries every 30 minutes · Link checks daily` : 'Scheduled work is disabled in the engine configuration.';
    if (automation.schedule) {
      $('scheduler').textContent = automation.enabled ? 'Posting schedule is on' : 'Posting schedule is paused';
      $('scheduler-detail').textContent = automation.enabled ? `Daily target: ${automation.schedule.daily_posters} posts · Next run: ${automation.schedule.next_run_at ? new Date(automation.schedule.next_run_at).toLocaleString() : 'See schedule in advanced dashboard'}` : 'The existing posting schedule is paused. Manage it in the advanced dashboard.';
      document.querySelector('.browser-help p').textContent = 'On this VPS, Open verification window opens the existing interactive verification browser in the advanced dashboard. Complete the check there and save the session. Visit page opens a normal tab on your Windows computer.';
    }
    if(state.growthStatus){
      $('scheduler').textContent=state.growthStatus.title;
      $('scheduler-detail').textContent=state.growthStatus.detail;
      $('scheduler-dot').className=state.growthStatus.dot;
    }
    const sessionIds = new Set([...state.sessions.keys(), ...state.sites.filter(s => attention(s)).slice(0, 20).map(s => s.id)]);
    await Promise.all((state.remoteVerification ? [] : [...sessionIds]).map(async id => {
      try { const previous = state.sessions.get(id); const current = await api(`/sites/${id}/human-session`); if (current.state !== 'idle') state.sessions.set(id, current); if (previous?.state !== current.state && ['complete', 'closed', 'error'].includes(current.state)) message(current.detail, current.state === 'error'); } catch { /* next refresh retries */ }
    }));
    render();
    document.dispatchEvent(new Event('dashboard-loaded'));
  } catch (error) { message(error.message, true); }
  finally { state.loading = false; }
}
function openSetup(site = null) {
  state.edit = site; const f = $('setup-form'); f.reset(); $('setup-error').textContent = ''; $('setup-title').textContent = site ? site.name + ' · Settings' : 'Add website';
  for (const name of ['name', 'url', 'login_url', 'registration_url']) f.elements[name].value = site?.[name] || '';
  f.elements.policy.value = site?.automation_policy || 'manual'; f.elements.publisher.value = (site?.publishing_capability || '').replace('api:', '') || 'devto';
  f.elements.auto_approve.checked = site ? !site.requires_approval : false; f.elements.auto_register.checked = Boolean(site?.auto_register); f.elements.terms.checked = Boolean(site?.automation_confirmed_by); f.elements.use_shared.checked = Boolean(site?.uses_shared_identity);
  for (const field of ['login_config', 'publish_config', 'register_config']) f.elements[field].value = site?.[field] ? JSON.stringify(site[field], null, 2) : '';
  $('setup').showModal();
}
$('setup-form').onsubmit = async event => {
  event.preventDefault(); const f = event.currentTarget; const b = $('save-site'); b.disabled = true; $('setup-error').textContent = '';
  try {
    const value = name => f.elements[name].value.trim(); const checked = name => f.elements[name].checked;
    const json = name => { const text = value(name); if (!text) return null; try { const parsed = JSON.parse(text); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(); return parsed; } catch { throw new Error(`${name.replaceAll('_', ' ')} must be a JSON object.`); } };
    if ((value('policy') !== 'manual' || checked('auto_register')) && !checked('terms')) throw new Error('Confirm the website permits the selected automation.');
    const extra = json('extra');
    const body = { name: value('name'), url: value('url'), login_url: value('login_url'), registration_url: value('registration_url'), requires_approval: !checked('auto_approve'), login_config: json('login_config'), publish_config: json('publish_config'), register_config: json('register_config') };
    const site = state.edit ? await api(`/sites/${state.edit.id}`, 'PUT', body) : await api('/sites', 'POST', body);
    // Keep the created ID if a later setup step fails, so Save never creates duplicates.
    state.edit = site;
    if (checked('use_shared')) await api(`/sites/${site.id}/credential`, 'PUT', { use_shared: true });
    else if (value('username') || value('password') || value('api_token')) await api(`/sites/${site.id}/credential`, 'PUT', { secret: { username: value('username'), password: value('password') || undefined, api_token: value('api_token') || undefined, ...(extra ? { extra } : {}) } });
    await api(`/sites/${site.id}/automation`, 'PUT', { policy: value('policy'), publisher: value('publisher'), terms_confirmed: checked('terms') });
    await api(`/sites/${site.id}/auto-register`, 'PUT', { enabled: checked('auto_register'), terms_confirmed: checked('terms') });
    f.elements.password.value = ''; f.elements.api_token.value = ''; $('setup').close(); message('Website saved. Automation will pick it up on its next eligible pass.'); await load();
  } catch (error) { $('setup-error').textContent = error.message; }
  finally { b.disabled = false; }
};
$('connection-button').onclick = () => { if (state.key === '@browser-session') { message('This browser is connected. The engine key stays on the server.'); return; } $('connect').hidden = !$('connect').hidden; if (!$('connect').hidden) $('api-key').focus(); };
$('connect').onsubmit = async event => {
  event.preventDefault(); const typed = $('api-key').value.trim();
  if (!validKey(typed)) { message(typed ? KEY_HELP : 'Enter the engine key.', true); $('api-key').focus(); return; }
  state.key = typed; sessionStorage.setItem('backlink-api-key', state.key); sessionStorage.setItem('tenderhub-backlinks-key', state.key); $('api-key').value = ''; await load();
};
$('add-site').onclick = () => openSetup(); $('refresh').onclick = () => load(); $('search').oninput = render;
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => $(b.dataset.close).close());
document.querySelectorAll('[data-filter]').forEach(b => b.onclick = () => { state.filter = b.dataset.filter; document.querySelectorAll('[data-filter]').forEach(n => { n.classList.toggle('selected', n === b); n.setAttribute('aria-pressed', String(n === b)); }); render(); });
$('csv').onchange = async event => { const file = event.target.files[0]; if (!file) return; try { const r = await api('/sites/import', 'POST', { csv: await file.text() }); message(`Imported ${r.created} new websites, updated ${r.updated}.`); await load(); } catch (e) { message(e.message, true); } finally { event.target.value = ''; } };
async function restoreBrowserConnection() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const token = fragment.get('connect');
  if (token) history.replaceState(null, '', location.pathname + location.search);
  try {
    const response = await fetch('/api/v1/backlinks/session', {
      method: token ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin',
      ...(token ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) } : {})
    });
    const json = await response.json();
    if (response.ok && json.data?.authenticated) {
      state.key = '@browser-session';
      sessionStorage.setItem('tenderhub-backlinks-key', state.key);
      $('connection-button').textContent = 'Connected';
      await load(); return;
    }
    if (json.data?.browser_session || token) {
      if (state.key && state.key !== '@browser-session') { await load(); return; }
      state.key = '';
      $('connect').hidden = true;
      $('mode').textContent = 'Browser not connected';
      message(token ? json.error || 'The connection link could not be used.' : 'Open your connected dashboard link once to authorize this browser. Your engine API key is not needed.', Boolean(token));
      return;
    }
  } catch { /* Engines without browser sessions retain manual connection. */ }
  if (state.key && state.key !== '@browser-session') await load(); else $('connect').hidden = false;
}
void restoreBrowserConnection();
setInterval(() => { if (!$('setup').open) void load(); }, 10000);
