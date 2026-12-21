'use strict';
(() => {
  let view = 'overview', generation = 0;
  let latestTargets = null, tracking = null, trackingRequest, trackingError = '';
  const urls = new Set();
  const labels = { content: ['Posts & posters', 'All saved content, including approved and published items.'], submissions: ['Submissions', 'Every publication record returned by the engine, including test runs, failures and pending review.'], links: ['Backlinks', 'Tracked links and published listing URLs. Published listings and verified backlinks are different records.'], schedule: ['Daily schedule', 'Today’s posters, daily targets and previous posting days.'], discovery: ['Website discovery', 'Website candidates, checks and discovery history saved in the engine.'], automation: ['Automation & history', 'Actual autonomous operation status, reports, decisions, failures and activity.'], accounts: ['Accounts', 'Existing account and credential status. Passwords and tokens are never displayed.'] };
  const pretty = v => v == null || v === '' ? '—' : typeof v === 'boolean' ? v ? 'Yes' : 'No' : String(v).replaceAll('_', ' ');
  const section = (title, note) => { const box = el('section', 'data-section'); box.append(el('h2', '', title)); if (note) box.append(el('p', 'muted', note)); $('data-body').append(box); return box; };
  function table(box, rows, columns, empty = 'No records saved in this category yet.') {
    if (!Array.isArray(rows)) { box.append(el('p', 'error', 'This response did not contain a record list.')); return; }
    box.append(el('p', 'small muted', `${rows.length} records returned by the engine`));
    if (!rows.length) { box.append(el('p', 'muted', empty)); return; }
    const wrap = el('div', 'data-table-wrap'), t = el('table', 'data-table'), head = el('thead'), tr = el('tr');
    for (const [label] of columns) tr.append(el('th', '', label)); head.append(tr); t.append(head);
    const body = el('tbody');
    for (const row of rows) { const r = el('tr'); for (const [, field] of columns) { const td = el('td'); const value = typeof field === 'function' ? field(row) : row[field]; td.append(value instanceof Node ? value : document.createTextNode(pretty(value))); r.append(td); } body.append(r); }
    t.append(body); wrap.append(t); box.append(wrap);
  }
  const linked = value => value && safeUrl(value) !== '#' ? link(value, value) : el('span', 'muted', '—');
  function listingKey(value) {
    const url = safeUrl(value);
    return url === '#' ? null : url.split('#')[0];
  }
  function publicationGroups() {
    const byPublication = new Map();
    const byUrl = new Map();
    for (const record of tracking || []) {
      const key = listingKey(record.page_url);
      if (!key) continue;
      byUrl.set(key, record);
      if (record.publication_id != null && (record.status === 'LIVE' || !byPublication.has(record.publication_id))) {
        byPublication.set(record.publication_id, record);
      }
    }
    const groups = { verified: [], pending: [], blocked: [] };
    for (const publication of state.pubs) {
      if (publication.mode !== 'live' || !submittedStatuses.includes(publication.status)) continue;
      const key = listingKey(publication.live_url);
      const record = key ? byUrl.get(key) : byPublication.get(publication.id);
      const isVerified = record?.status === 'LIVE';
      groups[isVerified ? 'verified' : 'pending'].push({
        name: publication.site_name || publication.domain,
        url: isVerified ? record.page_url : publication.live_url,
        detail: isVerified ? '' : record?.last_error || (publication.status === 'SUBMITTED_PENDING_REVIEW' ? 'Waiting for the website to review this submission.' : 'The public backlink still needs to be confirmed.'),
      });
    }
    for (const site of latestTargets || []) {
      if (site.status === 'blocked') groups.blocked.push({ name: site.name || site.domain, detail: site.reason || site.note || 'Check this website’s status for details.' });
    }
    return groups;
  }
  function renderPublicationResults() {
    const groups = publicationGroups();
    const panels = $('publication-result-groups');
    const open = new Set([...panels.querySelectorAll('details[open]')].map(d => d.dataset.group));
    panels.replaceChildren();
    for (const [group, rows] of Object.entries(groups)) {
      const panel = el('article', `publication-result ${group}`);
      const countKnown = group === 'blocked' ? latestTargets !== null : tracking !== null;
      const header = el('div', 'publication-result-heading');
      header.append(el('h3', '', resultLabels[group]), el('span', 'publication-result-count', countKnown ? rows.length : '—'));
      panel.append(header);
      if (!countKnown) {
        panel.append(el('p', 'muted', group === 'blocked' ? 'Website block reasons appear when site checks are available.' : trackingError || 'Loading saved verification results…'));
      } else if (!rows.length) {
        panel.append(el('p', 'muted', 'No records in this group.'));
      } else {
        const renderRows = entries => {
          const list = el('ul', 'publication-result-list');
          for (const row of entries) {
            const item = el('li');
            item.append(el('strong', '', row.name));
            if (row.detail) item.append(el('p', 'muted', row.detail));
            if (safeUrl(row.url) !== '#') item.append(link(row.url, row.url));
            list.append(item);
          }
          return list;
        };
        panel.append(renderRows(rows.slice(0, 3)));
        if (rows.length > 3) {
          const more = el('details');
          more.dataset.group = group;
          more.open = open.has(group);
          more.append(el('summary', '', `Show ${rows.length - 3} more`), renderRows(rows.slice(3)));
          panel.append(more);
        }
      }
      panels.append(panel);
    }
    $('publication-results').hidden = false;
  }
  function facts(box, entries) { const grid = el('div', 'data-facts'); for (const [label, value] of entries) { const item = el('div'); item.append(el('span', 'muted', label), el('strong', '', pretty(value))); grid.append(item); } box.append(grid); }
  async function optional(path, title, draw, token) {
    try { const data = await api(path); if (token !== generation) return; if (data === undefined) throw new Error('This engine does not expose this data category.'); draw(data); }
    catch (error) { if (token === generation) section(title).append(el('p', 'error', error.message)); }
  }
  async function imageButton(path, title) {
    const container = el('div', 'poster-preview');
    const b = button('View poster', async () => {
      const response = await fetch('/api/v1/backlinks' + path, { headers: { 'x-marketing-key': state.key }, cache: 'no-store' });
      if (!response.ok || !(response.headers.get('content-type') || '').startsWith('image/')) throw new Error('No poster image is available for this item.');
      const url = URL.createObjectURL(await response.blob()); urls.add(url);
      const image = el('img'); image.alt = title; image.src = url; container.replaceChildren(image);
    }); container.append(b); return container;
  }
  async function show(selected) {
    view = selected; const token = ++generation;
    // Keep the open tab in the address so a refresh or a shared link returns to it.
    try { if (!/^#connect=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search + (view === 'overview' ? '' : '#' + view)); } catch { /* address stays as it is */ }
    for (const url of urls) URL.revokeObjectURL(url); urls.clear();
    document.querySelectorAll('[data-view]').forEach(b => { b.classList.toggle('selected', b.dataset.view === view); b.setAttribute('aria-pressed', String(b.dataset.view === view)); });
    $('overview-page').hidden = view !== 'overview'; $('data-page').hidden = view === 'overview';
    if (view === 'overview') return;
    $('data-title').textContent = labels[view][0]; $('data-description').textContent = labels[view][1]; $('data-body').replaceChildren();
    if (!state.key) { section('Connection required').append(button('Connect engine', () => { show('overview'); $('connect').hidden = false; $('api-key').focus(); })); return; }
    if (view === 'content') {
      const box = section('All saved content');
      for (const c of state.content) {
        const card = el('article', 'content-data-card'), actions = el('div', 'actions');
        card.append(el('span', 'badge', pretty(c.status)), el('h3', '', c.title), el('p', 'muted', `${c.site_name || c.domain} · ${pretty(c.kind)}`), el('p', 'content-description', c.description), linked(c.target_url));
        if (c.status === 'PENDING_APPROVAL') actions.append(button('Approve', async () => { await api(`/content/${c.id}/approve`, 'POST', {}); await load(); await show(view); }));
        if (c.poster_path && state.remoteVerification) actions.append(await imageButton(`/content/${c.id}/poster`, c.title));
        card.append(actions); box.append(card);
      }
      if (!state.content.length) box.append(el('p', 'muted', 'No content saved yet.'));
      if (state.remoteVerification) await optional('/posters', 'Poster library', d => { const b = section('Saved poster library'); facts(b, Object.entries(d.stats || {})); table(b, d.posters, [['Poster', 'title'], ['Format', 'format'], ['Used', 'use_count'], ['Websites', 'used_on']]); }, token);
    } else if (view === 'submissions') {
      table(section('All publication records'), state.pubs, [['Website', 'site_name'], ['Content', 'content_title'], ['Mode', 'mode'], ['Status', 'status'], ['Attempts', 'attempt_count'], ['Listing', r => linked(r.live_url)], ['Last result', 'last_error'], ['Updated', 'updated_at']]);
      if (state.remoteVerification) await optional('/sheets/poster-ads', 'Poster ad history', d => table(section('Poster ad history'), d, [['Website', 'site_name'], ['State', 'state'], ['Listing', r => linked(r.listing_url)]]), token);
    } else if (view === 'links') {
      await optional('/links', 'Tracked backlinks', d => table(section('Tracked backlinks'), d, [['Website', 'site_name'], ['Public page', r => linked(r.page_url)], ['Status', 'status'], ['Link type', 'classification'], ['Last checked', 'last_checked_at'], ['Detail', 'last_error']]), token);
      if (state.remoteVerification) await optional('/published-links', 'Published listings', d => table(section('Published listing URLs'), d, [['Website', 'site_name'], ['Listing', r => linked(r.listing_url)], ['Verification', 'verified'], ['Checked', 'last_checked']]), token);
    } else if (view === 'schedule') {
      await optional('/schedule', 'Daily schedule', d => {
        facts(section('Posting schedule'), [['Enabled', d.enabled], ['Daily target', d.daily_posters], ['Next run', d.next_run_at], ['Last result', d.last_result], ['Mode', d.mode]]);
        table(section('Today’s posters'), d.today_posters, [['Slot', 'slot'], ['Website', 'site_name'], ['State', r => r.publication_status || r.run_status || r.status], ['Detail', 'detail'], ['Listing', r => linked(r.live_url)]]);
        table(section('Previous posting days'), d.history, [['Day', 'day'], ['Posters', 'posters_generated'], ['Websites', 'websites_selected'], ['Waiting approval', 'waiting_approval'], ['Pending review', 'submitted_waiting_site'], ['Verified live', 'live_verified'], ['Failed', 'failed'], ['Test runs', 'test_runs']]);
      }, token);
    } else if (view === 'discovery') {
      await optional('/discovery', 'Discovery', d => { facts(section('Discovery totals'), Object.entries(d.summary || {})); table(section('Website candidates'), d.candidates, [['Website', 'name'], ['Domain', 'domain'], ['Stage', 'stage'], ['Verdict', 'verdict'], ['Reason', 'verdict_reason'], ['Checked', 'checked_at']]); table(section('Discovery runs'), d.runs, [['Started', 'started_at'], ['Status', 'status'], ['Scanned', 'scanned'], ['Matched', 'matched'], ['Added', 'added'], ['Error', 'error']]); }, token);
      await optional('/discovery/sources', 'Discovery sources', d => table(section('Saved discovery sources'), d, [['URL', r => linked(r.url)], ['Region', 'region'], ['Status', 'status'], ['Result', 'result']]), token);
    } else if (view === 'automation') {
      await optional('/autonomy', 'Autonomous operation', d => {
        const s = d.state || {};
        facts(section('Autonomous operation'), [['Active', s.active], ['Emergency stop', s.emergency_stop], ['Authorized', s.authorized], ['Last cycle', s.last_cycle_status], ['Last cycle time', s.last_cycle_at], ['Next cycle', s.next_cycle_at], ['Consecutive failures', s.consecutive_failures]]);
        facts(section('Website decisions'), Object.entries(d.decisions || {}));
        table(section('Currently eligible websites'), d.eligible_sites, [['Website', 'name'], ['Domain', 'domain']]);
        table(section('Cycle history'), d.runs, [['Cycle', 'id'], ['Started', 'started_at'], ['Status', 'status'], ['Steps', r => Object.keys(r.steps || {}).join(', ')], ['Problems', r => (r.errors || []).join('; ')]]);
        table(section('Website reviews'), d.reviews, [['Website', 'domain'], ['Decision', 'decision'], ['Reason', 'reason'], ['Reviewed', 'reviewed_at']]);
        table(section('Recent failures'), d.failures, [['Website', 'domain'], ['Status', 'status'], ['Reason', 'last_error']]);
        table(section('Database backups'), d.backups, [['File', 'file'], ['Kind', 'kind'], ['Bytes', 'bytes'], ['Made', 'created_at']]);
      }, token);
      await optional('/overview', 'Daily reports', d => {
        facts(section('System totals'), Object.entries(d.totals || {}));
        table(section('Daily job reports'), d.reports, [['Day', 'day_key'], ['Status', 'status'], ['Started', 'started_at'], ['Finished', 'finished_at'], ['Problems', r => (r.report?.errors || []).join('; ')]]);
      }, token);
      await optional('/bulk/targets', 'Website automation states', d => table(section('Website automation states'), d.sites, [['Website', 'name'], ['Domain', 'domain'], ['Status', 'status'], ['Reason', 'reason'], ['Latest publication', 'publication_status']]), token);
      await optional('/activity?limit=100', 'Activity', d => table(section('Recent activity'), d, [['When', 'created_at'], ['Action', 'action'], ['Entity', r => r.entity_type || r.entity], ['By', 'actor']]), token);
    } else if (view === 'accounts') {
      table(section('Website accounts'), state.sites, [['Website', 'name'], ['Account', 'account_status'], ['Login', 'login_status'], ['Credential saved', r => r.has_credential ? 'Yes' : 'No'], ['Shared identity', r => r.uses_shared_identity ? 'Yes' : 'No'], ['Session', 'session_status'], ['Last check', 'last_verified_at']]);
    }
  }
  document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => void show(b.dataset.view));
  let pendingView = labels[location.hash.slice(1)] ? location.hash.slice(1) : '';
  document.addEventListener('dashboard-loaded', () => { if (pendingView) { const wanted = pendingView; pendingView = ''; void show(wanted); } });
  window.addEventListener('hashchange', () => { const wanted = location.hash.slice(1) || 'overview'; if (wanted !== view && (wanted === 'overview' || labels[wanted])) void show(wanted); });
  $('data-refresh').onclick = async () => { await load(); await show(view); };
  document.addEventListener('dashboard-loaded', () => {
    $('tab-content-count').textContent = state.content.length;
    $('tab-submissions-count').textContent = state.pubs.length;
    if (trackingRequest) return;
    trackingRequest = api('/links').then(rows => {
      if (!Array.isArray(rows)) throw new Error('Saved verification results are unavailable.');
      tracking = rows;
      trackingError = '';
    }).catch(error => { trackingError = error.message; }).finally(() => {
      trackingRequest = null;
      renderPublicationResults();
    });
  });
  document.addEventListener('dashboard-run-targets', event => {
    latestTargets = event.detail;
    renderPublicationResults();
  });
})();

;(() => {
  let offset = 0, last = 0, busy = false;
  const text = (id,value) => { $(id).textContent = value; };
  const date = value => value ? new Date(value.replace(' ','T')+'Z').toLocaleString('en-GB',{ timeZone:'Asia/Colombo',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit' }) : '—';
  function grid(id,headers,rows){
    const wrap = el('div','growth-table'), table = el('table'), head = table.createTHead().insertRow(), body=table.createTBody();
    for(const h of headers)head.append(el('th','',h));
    for(const row of rows){
      const tr=body.insertRow();
      for(const item of row)tr.insertCell().append(item instanceof Node ? item : document.createTextNode(String(item ?? '—')));
    }
    wrap.append(table);
    $(id).replaceChildren(rows.length ? wrap : el('p','muted','No records yet.'));
  }
  async function historyFor(l){
    const rows=await api('/links/'+l.id+'/history');
    grid('growth-history',['Check time (Sri Lanka)',l.domain,'HTTP','Classification','Destination or reason'],rows.map(r=>{
      const e=JSON.parse(r.evidence_json||'{}');
      return [date(r.checked_at),e.legacy?'Previous monitor':r.status,r.http_status,r.classification,r.error||e.destination||'—'];
    }));
  }
  async function refresh(force=false){
    if(busy || !state.key || (!force && Date.now()-last<60000))return;
    busy=true;
    try{
      const [d,links]=await Promise.all([api('/growth?limit=20&offset='+offset),api('/links')]);
      const a=d.state, v=d.links;
      $('growth').hidden=false;
      const status=a.emergency_stop?'Emergency stop active':!a.active?'Autonomy off':!d.scheduled?'Posting schedule paused':'Autonomy on';
      text('growth-status',status+' · Last successful cycle '+date(d.last_success)+' · Next '+date(a.next_cycle_at)+' · Sri Lanka time. '+d.alerts.map(x=>x.message).join(' '));
      $('growth-stop').disabled=a.emergency_stop;
      $('growth-resume').hidden=!a.emergency_stop;
      text('scheduler',status);
      text('scheduler-detail',d.eligible+' eligible sites · Daily limit '+d.daily_limit+' · Check every '+a.settings.cycle_minutes+' minutes');
      $('scheduler-dot').className='dot'+(a.active&&d.scheduled?' on':'');
      state.growthStatus={title:status,detail:$('scheduler-detail').textContent,dot:$('scheduler-dot').className};
      const counts=[['Tracked listings',v.tracked],['Verified links',v.live],['Direct links',v.direct],['Redirects',v.redirect],['JavaScript',v.javascript],['Text mentions',v.mention],
        ['Dofollow',v.dofollow],['Nofollow',v.nofollow],['Sponsored',v.sponsored],['UGC',v.ugc],['Pending checks',v.pending],['Unverifiable',v.unverifiable],
        ['Lost',v.lost],['Expired',v.expired],['No link',v.not_found],['Pending submissions',d.pubs.pending],['Eligible sites',d.eligible],['Require review',d.qualification.manual??0]];
      $('growth-counts').replaceChildren(...counts.map(([label,value])=>{const n=el('div');n.append(el('span','muted',label),el('strong','',value));return n;}));
      const period=(k,m)=>[k,m.discovered,m.submitted,m.verified,m.lost,m.recovered,m.failed_checks];
      grid('growth-days',['Period','New sites','Submitted','First verified','Lost events','Recovered','Failed checks'],[period('Today',d.daily),period('Month to date',d.monthly),...d.history.filter(x=>x.day!==d.day).map(x=>period(x.day,JSON.parse(x.metrics_json).daily))]);
      $('growth-days').prepend(el('p','muted','Today: '+d.catalog_evaluated+' catalog domains screened, '+d.catalog_matched+' matched, '+d.sites_reviewed+' sites checked. All time: '+d.pubs.attempts+' worker attempts, '+d.pubs.published+' marked published. Historical event totals start when recording began.'));
      grid('growth-sites',['Domain','Screening score','Decision','Evidence','Reason'],d.opportunities.map(x=>[x.domain,x.score+'/100',x.decision,Object.entries(JSON.parse(x.signals_json)).map(([k,v])=>k+' '+v).join(', '),x.reason]));
      text('growth-page',d.opportunities.length?(offset+1)+'–'+(offset+d.opportunities.length):'No more sites');
      $('growth-prev').disabled=offset===0;$('growth-next').disabled=d.opportunities.length<20;
      grid('growth-links',['Listing','Status','Type','Destination','Indexing signals','Last verified','History'],links.map(l=>{
        const e=JSON.parse(l.evidence_json||'{}');
        return [link(l.domain,l.page_url),l.status,l.classification,e.destination?link('Destination',e.destination):'—',l.indexability,date(l.verified_at),button('Checks',()=>historyFor(l))];
      }));
      text('growth-sources','Search API '+(d.search_configured?'configured':'not configured')+' · Alert webhook '+(d.webhook_configured?'configured':'not configured')+'. Drafts are held for review. No outreach is sent automatically.');
      const advice=d.sources.find(x=>x.source==='advice' && x.status==='done');
      if(advice){
        const hints=JSON.parse(advice.result_json||'[]');
        $('growth-sources').append(el('p','muted','AI suggestions for review only · '+hints.map(x=>(x.id?'Site #'+x.id:'Daily report')+' '+x.hint.replaceAll('_',' ')).join(' · ')));
      }
      grid('growth-tasks',['Website','Task','Draft for review'],d.reviews.map(r=>[r.domain,r.kind,r.draft]));
      last=Date.now();
    }catch(e){$('growth').hidden=false;text('growth-status','Could not refresh monitoring. '+e.message);}
    finally{busy=false;}
  }
  $('growth-prev').onclick=()=>{offset=Math.max(0,offset-20);void refresh(true);};
  $('growth-next').onclick=()=>{offset+=20;void refresh(true);};
  $('growth-refresh').onclick=()=>refresh(true);
  $('growth-stop').onclick=async()=>{
    if(!confirm('Stop autonomous publishing, scheduled posts and bulk submissions?'))return;
    try{await api('/autonomy/stop','POST',{reason:'Emergency stop from the monitoring panel'});await refresh(true);}
    catch(e){message(e.message,true);}
  };
  document.addEventListener('dashboard-loaded',()=>void refresh());
  void refresh();
})();
