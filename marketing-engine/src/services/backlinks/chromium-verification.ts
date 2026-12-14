import { identifyVerification } from "./verification-identification.js";
import { observeStep, saveWorkflow, type WorkflowStep } from "./workflow-learning.js";
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { randomUUID } from 'crypto';
import { BacklinkBrowser, launchBrowser, newSiteContext, pageChallenge, storeState } from './browser.js';
import { BacklinkRegistry } from './registry.js';
import { BacklinkNetwork } from './network.js';
import { classifyResponse } from './probe.js';
import { BacklinkError, logActivity, sqlNow } from './common.js';
import { execute, queryAll, queryOne } from '../../db/database.js';

type Session = { id: string; siteId: number; browser: Browser; context: BrowserContext; page: Page; expires: number; http: number; busy: boolean; timer: NodeJS.Timeout;
  actor: string; steps: WorkflowStep[]; dirty: boolean; persisted: boolean };
/** Authenticated human verification console on the same VPS/IP as publishing. */
export class ChromiumVerification {
  private static sessions = new Map<string, Session>();
  private static starting = false;
  private static queueRunning = false;
  /** Sites waiting for a free browser slot (Human steps → queue). */
  private static humanQueue: number[] = [];
  private static humanQueueActor = "staff#unknown";
  private static filling = false;
  private static lastQueueError: string | null = null;

  /** Open sessions and the waiting queue, without page content. */
  static list() {
    const open = [...this.sessions.values()].filter(s => s.expires > Date.now()).map(s => {
      let where = ""; try { const u = new URL(s.page.url()); where = u.origin + u.pathname; } catch { /* blank page */ }
      return { session_id: s.id, site_id: s.siteId, url: where, expires_at: new Date(s.expires).toISOString(), workflow_steps: s.steps.length, opened_by: s.actor };
    });
    return { open, max_sessions: 2, queue: [...this.humanQueue], last_queue_error: this.lastQueueError };
  }
  /** Queue sites; a browser opens for the next one whenever a slot is free. */
  static async startQueue(siteIds: number[], actor: string) {
    const ids = [...new Set(siteIds.filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
    if (!ids.length) throw new BacklinkError('Choose at least one website.');
    for (const siteId of ids) await BacklinkRegistry.get(siteId); // 404 for unknown sites
    this.humanQueue = ids.filter(id => ![...this.sessions.values()].some(s => s.siteId === id));
    this.humanQueueActor = actor; this.lastQueueError = null;
    await this.fillSlots();
    return this.list();
  }
  static stopQueue() { this.humanQueue = []; return this.list(); }
  private static async fillSlots() {
    if (this.filling) return;
    this.filling = true;
    try {
      while (this.humanQueue.length && this.sessions.size < 2) {
        const siteId = this.humanQueue.shift()!;
        try { await this.open(siteId, this.humanQueueActor); }
        catch (e) { this.lastQueueError = `Site ${siteId}: ${(e as Error).message}`; }
      }
    } finally { this.filling = false; }
  }

  private static async retryLogin(siteId: number, actor: string) {
    const site = await BacklinkRegistry.get(siteId);
    if (!site.login_url || !await queryOne('SELECT id FROM backlink_credentials WHERE site_id=?',[siteId])) return {attempted:false,reason:'Add this site account credential and login URL to enable sign-in. Access verification alone is not an account login.'};
    try { return {attempted:true,...await BacklinkBrowser.testLogin(siteId,actor)}; }
    catch { return {attempted:true,outcome:'needs_review',reason:'Sign-in could not finish. Check the site credential and login configuration.'}; }
  }
  static async runDue() {
    if (this.queueRunning) return {skipped:true};
    this.queueRunning=true;
    try {
      const due=await queryAll<{id:number}>(`SELECT id FROM backlink_sites WHERE enabled=1
        AND challenge_status IN ('cloudflare_challenge','recaptcha','hcaptcha','turnstile','human_pending')
        AND (last_verified_at IS NULL OR last_verified_at < datetime('now','-24 hours')) ORDER BY last_verified_at LIMIT 3`);
      const results=[];
      for(const site of due) {
        try { results.push(await this.check(site.id,'VERIFICATION_ENGINE')); }
        catch { results.push({site_id:site.id,outcome:'needs_review',detail:'Browser check could not finish. Use Verify in browser.'}); }
      }
      return {checked:results.length,results};
    } finally { this.queueRunning=false; }
  }

  private static get(id: string) {
    const s = this.sessions.get(id);
    if (!s || s.expires < Date.now()) throw new BacklinkError('Verification session expired. Open a new browser session.', 410);
    return s;
  }
  private static async locked<T>(id: string, action: (s: Session) => Promise<T>) {
    const s = this.get(id);
    if (s.busy) throw new BacklinkError('Browser is busy. Try again shortly.', 409);
    s.busy = true;
    try { return await action(s); } finally { s.busy = false; }
  }
  static async close(id: string) {
    const s = this.sessions.get(id);
    if (!s) return { closed: true };
    this.sessions.delete(id); clearTimeout(s.timer);
    if (!s.persisted) await saveWorkflow(s.siteId, s.steps, false, s.actor).catch(() => undefined);
    s.persisted = true;
    await s.browser.close().catch(() => undefined);
    // A slot is free: open the next queued website.
    setTimeout(() => void this.fillSlots(), 250).unref();
    return { closed: true };
  }
  /** Record the page structure after a person's action (never field values). */
  private static async observe(s: Session) {
    try {
      await s.page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => undefined);
      const site = await BacklinkRegistry.get(s.siteId);
      const step = await observeStep(s.page, site.domain);
      if (!step) return;
      const last = s.steps[s.steps.length - 1];
      if (last && last.signature === step.signature) return;
      if (s.steps.length < 25) s.steps.push(step);
    } catch { /* a navigating page gives no reliable structure */ }
    finally { s.dirty = false; }
  }
  static async open(siteId: number, actor: string) {
    for (const s of this.sessions.values()) if (s.siteId === siteId && s.expires > Date.now()) return this.status(s.id);
    if (this.starting || this.sessions.size >= 2) throw new BacklinkError('Two verification browsers may run at once. Close an existing session first.', 409);
    this.starting = true;
    let browser: Browser | undefined;
    try {
      const site = await BacklinkRegistry.get(siteId);
      await BacklinkNetwork.assertHealthy();
      browser = await launchBrowser(true);
      const context = await newSiteContext(browser, siteId);
      const page = await context.newPage();
      const config = JSON.parse(site.login_config_json || '{}');
      const target = config.url || site.login_url || site.registration_url || site.url;
      const host = new URL(target).hostname.replace(/^www\./, '');
      if (host !== site.domain && !host.endsWith('.' + site.domain)) throw new BacklinkError('Verification must start on the registered website.');
      let http = 0;
      page.on('response', response => { if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) http = response.status(); });
      const response = await page.goto(target, {waitUntil:'domcontentloaded', timeout:30000});
      await page.waitForLoadState('networkidle', {timeout:5000}).catch(() => undefined);
      http = response?.status() || http;
      const id = randomUUID(), expires = Date.now() + 10 * 60000;
      const timer = setTimeout(() => void this.close(id), 10 * 60000); timer.unref();
      const session: Session = { id, siteId, browser, context, page, expires, http, busy:false, timer, actor, steps:[], dirty:true, persisted:false };
      page.on('response', response => { if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) session.http = response.status(); });
      page.on('framenavigated', frame => { if (frame === page.mainFrame()) session.dirty = true; });
      this.sessions.set(id, session);
      await this.observe(session);
      await logActivity('backlink_site', siteId, 'VERIFICATION_BROWSER_OPENED', actor, { expires_at:new Date(expires).toISOString() });
      return this.status(id);
    } catch(error) { await browser?.close().catch(() => undefined); throw error; }
    finally { this.starting = false; }
  }
  static async status(id: string) {
    const s = this.get(id);
    const last = s.steps[s.steps.length - 1];
    return { session_id:id, site_id:s.siteId, url:s.page.url(), expires_at:new Date(s.expires).toISOString(), viewport:{width:1366,height:900}, identification:await identifyVerification(s.page),
      workflow:{ steps:s.steps.length, current_role:last?.role || null, roles:s.steps.map(x => x.role) },
      note:'Complete the security check yourself in this browser. This does not publish a listing.' };
  }
  static async frame(id: string) {
    return this.locked(id, async s => { if (s.dirty) await this.observe(s); return s.page.screenshot({type:'jpeg',quality:75}); });
  }
  static async input(id: string, input: any) {
    return this.locked(id, async s => {
      if (input.type === 'click') {
        if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0 || input.x > 1366 || input.y > 900) throw new BacklinkError('Invalid click coordinates.');
        await s.page.mouse.click(input.x,input.y);
      } else if (input.type === 'text') {
        if (typeof input.text !== 'string' || input.text.length > 2000) throw new BacklinkError('Text must be at most 2000 characters.');
        await s.page.keyboard.insertText(input.text);
      } else if (input.type === 'key') {
        if (!['Tab','Enter','Backspace','Delete','Escape','ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Control+A'].includes(input.key)) throw new BacklinkError('Unsupported key.');
        await s.page.keyboard.press(input.key);
      } else if (input.type === 'scroll') {
        if (!Number.isFinite(input.delta) || Math.abs(input.delta) > 900) throw new BacklinkError('Invalid scroll distance.');
        await s.page.mouse.wheel(0,input.delta);
      } else throw new BacklinkError('Unsupported browser action.');
      // Typed text is never recorded; only the resulting page structure is.
      if (input.type !== 'text') { await s.page.waitForTimeout(400); await this.observe(s); }
      return this.status(id);
    });
  }
  private static async inspect(s: Session) {
    const check = await pageChallenge(s.page);
    const response = classifyResponse({status:s.http || 200,headers:{},body:await s.page.content()});
    // Only a human-solved widget in this session can provide this token.
    const solved = await s.page.locator('[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]').evaluateAll(elements => elements.some(e => (e as HTMLInputElement).value?.length > 10)).catch(() => false);
    if (solved && ['recaptcha','hcaptcha','turnstile'].includes(check.challenge) && s.http < 400) return {...check,challenge:'none',outcome:'ok',reason:'Human completed the verification widget.'};
    return s.http >= 400 ? response : check;
  }
  private static async persist(s: Session, actor: string, signedIn: boolean, save: boolean) {
    const check = await this.inspect(s);
    const site = await BacklinkRegistry.get(s.siteId);
    const current = new URL(s.page.url());
    const host = current.hostname.replace(/^www\./,'');
    const sameSite = /^https?:$/.test(current.protocol) && (host === site.domain || host.endsWith('.'+site.domain));
    if (check.outcome === 'ok' && (!sameSite || s.http < 200)) { check.outcome='error'; check.reason='Verification did not finish on an accessible page of this website.'; }
    const ok = check.outcome === 'ok' && check.challenge === 'none' && sameSite && s.http >= 200 && s.http < 400;
    const identification = await identifyVerification(s.page);
    if (save && identification.kind !== 'none') throw new BacklinkError('Verification is incomplete: ' + identification.kind + ' (' + identification.method + '). Finish this step before saving.',409);
    if (save && !ok) throw new BacklinkError('The site still requires verification or refuses access. Complete the check first.', 409);
    if (save) await storeState(s.siteId,s.context,'human');
    const detail = save ? (signedIn ? 'Human verification completed and sign-in confirmed.' : 'Human verification completed; browser cookies saved. Account sign-in is not yet confirmed.') : check.reason;
    await execute(`INSERT INTO backlink_verifications (site_id,kind,outcome,http_status,cloudflare,challenge,login_form,detail) VALUES (?,'browser_probe',?,?,?,?,?,?)`,[s.siteId,check.outcome,s.http || null,check.cloudflare ? 1:0,check.challenge,check.loginForm?1:0,detail]);
    await execute(`UPDATE backlink_sites SET challenge_status=?,cloudflare_status=?,last_verified_at=?,last_error=?,login_status=CASE WHEN ? THEN 'success' WHEN ? AND login_status IN ('needs_human','blocked') THEN 'untested' ELSE login_status END,account_status=CASE WHEN ? THEN 'active' ELSE account_status END,updated_at=CURRENT_TIMESTAMP WHERE id=?`,[check.challenge,check.cloudflare?'protected':'not_detected',sqlNow(),ok?null:detail,signedIn?1:0,ok?1:0,signedIn?1:0,s.siteId]);
    await logActivity('backlink_site',s.siteId,save?'HUMAN_VERIFICATION_SAVED':'CHROMIUM_VERIFICATION_CHECKED',actor,{outcome:check.outcome,challenge:check.challenge,signed_in:signedIn});
    return { site_id:s.siteId,outcome:check.outcome,challenge:check.challenge,http_status:s.http,signed_in:signedIn,session_saved:save,detail,identification };
  }
  static async complete(id: string, actor: string) {
    const result = await this.locked(id, async s => {
      const site=await BacklinkRegistry.get(s.siteId), cfg=JSON.parse(site.login_config_json||'{}');
      const signedIn = !!(cfg.success_selector && await s.page.locator(cfg.success_selector).first().isVisible().catch(()=>false)) || !!(cfg.success_url_pattern && new RegExp(cfg.success_url_pattern,'i').test(s.page.url())) || await s.page.locator('a:has-text("Sign out"), button:has-text("Sign out"), a:has-text("Log out"), button:has-text("Log out")').first().isVisible().catch(()=>false);
      const saved = await this.persist(s,actor,signedIn,true);
      // Only a session that really saved marks the workflow as complete.
      await this.observe(s);
      await saveWorkflow(s.siteId, s.steps, true, actor).catch(() => undefined);
      s.persisted = true;
      return saved;
    });
    await this.close(id);
    return {...result,login_retry:result.signed_in ? null : await this.retryLogin(result.site_id,actor)};
  }
  static async check(siteId: number, actor: string) {
    // Do not disturb an interactive browser already being used by a person.
    for(const s of this.sessions.values()) if(s.siteId===siteId) throw new BacklinkError('An interactive verification is already open. Finish or close it first.',409);
    const opened=await this.open(siteId,actor);
    // An automatic check is not a person's workflow: never record it.
    const auto=this.sessions.get(opened.session_id); if(auto) auto.persisted=true;
    let result;
    try { result=await this.locked(opened.session_id,s=>this.persist(s,actor,false,false)); }
    finally { await this.close(opened.session_id); }
    return {...result,login_retry:result.outcome==='ok' ? await this.retryLogin(siteId,actor) : null};
  }
}
