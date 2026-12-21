'use strict';
(() => {
  let targets = [], run = null, active = false, busy = false, statusKnown = false, timer, key = '', visible = 25;
  let selectedGroup = 'all';
  const blockedStatuses = ['blocked', 'removed', 'needs_person', 'needs_setup', 'failed', 'needs_review'];
  const runLabels = { all: 'All websites', ...resultLabels, other: 'Other stages' };
  const error = text => { $('run-error').textContent = text; $('run-error').hidden = !text; };
  const eligible = () => $('run-action').value === 'publish' ? targets.filter(s => s.status === 'ready') : targets;
  function updateControls() {
    const publish = $('run-action').value === 'publish', count = eligible().length;
    $('run-consent-row').hidden = !publish;
    $('run-consent').required = publish;
    $('run-start').disabled = busy || active || !statusKnown || !state.key || !count;
    $('run-start').textContent = busy ? 'Starting…' : active ? 'Automation is running' : 'Run automation';
    $('run-action').disabled = busy || active; $('run-limit').disabled = busy || active;
    $('run-targets').textContent = publish
      ? `${count} websites ready for submission. Sites awaiting review, needing setup or blocked by security checks are excluded. Approval below applies to this run.`
      : `${count} websites available for checks. Checks do not create or submit posts. Already-live sites are excluded by the engine.`;
  }
  async function loadTargets() {
    const data = await api('/bulk/targets');
    if (!data || !Array.isArray(data.sites)) throw new Error('Run controls are not available on this engine.');
    targets = data.sites; updateControls();
    document.dispatchEvent(new CustomEvent('dashboard-run-targets', { detail: targets }));
  }
  function resultGroup(item) {
    if (item.link_status === 'LIVE' && safeUrl(item.live_url) !== '#') return 'verified';
    if (submittedStatuses.includes(item.publication_status)) return 'pending';
    if (blockedStatuses.includes(item.status)) return 'blocked';
    return 'other';
  }
  function steps(item, checkOnly) {
    const stopped = blockedStatuses.includes(item.status);
    const accepted = submittedStatuses.includes(item.publication_status);
    const checked = !['pending', 'checking'].includes(item.status);
    const entries = [['Queued', true, false], ['Site check', checked, item.status === 'checking']];
    if (!checkOnly) entries.push(['Content ready', Boolean(item.content_id), item.status === 'preparing'], ['Submitted', accepted, ['publishing', 'retry_wait'].includes(item.status)], ['Live verified', resultGroup(item) === 'verified', accepted && resultGroup(item) !== 'verified']);
    const list = el('ol', 'run-steps');
    for (const [label, done, current] of entries) list.append(el('li', done ? 'done' : current && !stopped ? 'current' : '', `${done ? '✓ ' : ''}${label}`));
    if (stopped) list.append(el('li', 'stopped', item.status.replaceAll('_', ' ')));
    return list;
  }
  function renderRun(data) {
    const wasActive = active;
    if (run?.id !== data.run?.id) { selectedGroup = 'all'; visible = 25; }
    active = Boolean(data.active); run = data.run;
    $('run-state').textContent = active ? 'RUNNING' : run ? run.status.replaceAll('_', ' ').toUpperCase() : 'READY';
    $('run-state').className = 'badge ' + (active ? 'blue' : run?.status?.includes('block') || run?.status?.includes('fail') ? 'warn' : 'good');
    updateControls(); $('run-progress').hidden = !run;
    if (!run) return;
    const c = data.counts || {}, total = Number(c.total) || 0, processed = Math.min(Number(c.processed) || 0, total), checkOnly = run.action === 'check_only';
    const items = Array.isArray(data.items) ? data.items : [];
    const verified = items.filter(item => resultGroup(item) === 'verified');
    // A completed worker pass is not a completed publication. Only verified
    // public listing URLs count toward 100% publication completion.
    const percent = total ? Math.min(100, Math.floor(verified.length / total * 100)) : 0;
    const problems = ['blocked', 'removed', 'needs_person', 'needs_setup', 'failed', 'needs_review'].reduce((n, k) => n + (Number(c[k]) || 0), 0);
    $('run-title').textContent = `Run #${run.id} · ${checkOnly ? 'Website checks' : 'Content & submission'} · ${active ? 'In progress' : run.status.replaceAll('_', ' ')}`;
    $('run-percent').textContent = checkOnly ? `${processed} / ${total} checked · no posts submitted` : `${percent}% live · ${verified.length} / ${total} public URLs verified`;
    $('run-bar').hidden = checkOnly;
    $('run-bar').value = percent;
    $('run-detail').textContent = checkOnly
      ? `${c.checked || 0} checks finished · ${c.promotable || 0} ready to submit · ${problems} need attention. This run does not submit posts.`
      : `${processed} / ${total} processed · ${c.new_submissions || 0} new submissions · ${c.awaiting_review ?? c.submitted ?? 0} awaiting website review · ${verified.length} public URLs verified · ${problems} need attention. ${percent === 100 ? 'Every selected post has a verified public URL below.' : '100% requires a verified published URL for every selected website.'}`;
    $('run-counts').replaceChildren();
    const stats = [['Selected websites', total], ['Processed', processed], ['Still processing', Math.max(0, total - processed)], ['Ready to submit', c.promotable || 0], ['New submissions', c.new_submissions || 0], ['Awaiting review', c.awaiting_review ?? c.submitted ?? 0], ['Public URLs verified', verified.length], ['Need attention', problems]];
    for (const [label, value] of stats) { const box = el('div'); box.append(el('span', 'muted', label), el('strong', '', value)); $('run-counts').append(box); }
    renderRunItems(items, checkOnly);
    if (wasActive && !active) void loadTargets().catch(e => error(e.message));
  }
  function renderRunItems(items, checkOnly) {
    const groups = { all: items, verified: [], pending: [], blocked: [], other: [] };
    for (const item of items) groups[resultGroup(item)].push(item);
    const selection = groups[selectedGroup];
    $('run-item-count').textContent = ` · ${selection.length} of ${items.length} websites`;
    $('run-result-filters').replaceChildren();
    for (const [group, rows] of Object.entries(groups)) {
      const filter = el('button', `run-filter ${group}`, `${runLabels[group]} (${rows.length})`);
      filter.type = 'button';
      filter.setAttribute('aria-pressed', String(group === selectedGroup));
      filter.onclick = () => {
        selectedGroup = group;
        visible = 25;
        renderRunItems(items, checkOnly);
        $('run-result-filters').children[Object.keys(groups).indexOf(group)].focus();
      };
      $('run-result-filters').append(filter);
    }
    $('run-items').replaceChildren();
    if (!selection.length) $('run-items').append(el('p', 'run-empty muted', 'No websites in this group for this run.'));
    for (const item of selection.slice(0, visible)) {
      const row = el('article', 'run-item'), identity = el('div');
      const group = resultGroup(item);
      identity.append(el('strong', '', item.site_name || item.domain), el('p', 'small muted', item.domain));
      if (group !== 'other') identity.append(el('span', `badge ${group === 'verified' ? 'good' : group === 'pending' ? 'warn' : 'bad'}`, resultLabels[group]));
      const detail = el('div'); detail.append(steps(item, checkOnly), el('p', 'small muted', item.reason || 'Waiting for the engine.'));
      if (item.publication_status) detail.append(el('span', 'badge', item.publication_status.replaceAll('_', ' ')));
      if (item.live_url && safeUrl(item.live_url) !== '#') {
        const result = el('div', 'run-url');
        result.append(el('strong', 'small', group === 'verified' ? 'Verified published URL' : 'Reported URL · awaiting verification'), link(item.live_url, item.live_url));
        detail.append(result);
      } else if (!checkOnly) detail.append(el('p', 'small amber', 'Published URL not confirmed yet.'));
      row.append(identity, detail); $('run-items').append(row);
    }
    if (selection.length > visible) $('run-items').append(button(`Show more websites (${selection.length - visible} remaining)`, () => { visible += 50; renderRunItems(items, checkOnly); }));
  }
  async function refresh() {
    clearTimeout(timer);
    if (!state.key) return;
    try {
      const data = await api('/bulk/status');
      if (!data || !Array.isArray(data.items)) throw new Error('Run controls are not available on this engine.');
      statusKnown = true;
      renderRun(data); error('');
    } catch (e) { statusKnown = false; error(e.message); updateControls(); }
    timer = setTimeout(() => { if (document.hidden) timer = setTimeout(refresh, 10000); else void refresh(); }, active ? 3000 : 15000);
  }
  $('run-form').onsubmit = async event => {
    event.preventDefault(); if (busy || active) return;
    busy = true; error(''); updateControls();
    try {
      // Re-read eligibility immediately before starting. The server rechecks
      // permissions, approvals and duplicates before each real submission.
      await loadTargets();
      const limit = Number($('run-limit').value);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Choose between 1 and 500 websites.');
      const action = $('run-action').value;
      if (action === 'publish' && !$('run-consent').checked) throw new Error('Approve generated content and submission for this run.');
      const siteIds = eligible().slice(0, limit).map(s => s.site_id);
      if (!siteIds.length) throw new Error('No eligible websites. Complete the website setup first.');
      const started = await api('/bulk/start', 'POST', { count: siteIds.length, site_ids: siteIds, action, approve_content: action === 'publish' });
      if (!started?.run?.id) throw new Error('The engine did not return a run ID. Refresh progress before starting again.');
      visible = 25; await refresh();
    } catch (e) { await refresh(); error(e.message); }
    finally { busy = false; updateControls(); }
  };
  $('run-action').onchange = () => { $('run-consent').checked = false; updateControls(); };
  $('run-refresh').onclick = async () => { try { await loadTargets(); await refresh(); } catch (e) { error(e.message); } };
  document.addEventListener('dashboard-loaded', () => {
    if (!state.key || key === state.key) return;
    key = state.key;
    void Promise.all([loadTargets(), refresh()]).catch(e => error(e.message));
  });
})();
