import { execute, queryAll, queryOne } from '../../db/database.js';
import { CONFIG } from '../../config/env.js';
import { BacklinkRegistry } from './registry.js';
import { BacklinkContent } from './content.js';
import { BacklinkWorker } from './worker.js';
import { checkCandidates } from './discovery.js';
import { BacklinkError, logActivity, redact } from './common.js';
import { emergencyStopped } from './autonomy-stop.js';

const ACTIVE=['pending','checking','preparing','publishing','retry_wait'];
const EXISTING=['PUBLISHED','SUBMITTED_PENDING_REVIEW','NEEDS_REVIEW','NEEDS_HUMAN','QUEUED','RETRY','PUBLISHING'];
/** One-off campaigns, independent of the daily poster schedule. */
export class BacklinkBulk {
  private static initialized: Promise<void> | undefined;
  private static running=false;
  private static creating=false;
  private static promoting=false;
  static async initialize() {
    this.initialized ??= (async()=>{
      await execute(`CREATE TABLE IF NOT EXISTS backlink_bulk_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL DEFAULT 'queued', actor TEXT NOT NULL,
        target_ids_json TEXT NOT NULL, requested_count INTEGER NOT NULL, approve_content INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, finished_at DATETIME)`);
      await execute(`CREATE TABLE IF NOT EXISTS backlink_bulk_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL REFERENCES backlink_bulk_runs(id),
        site_id INTEGER NOT NULL, site_name TEXT, domain TEXT, status TEXT NOT NULL DEFAULT 'pending', reason TEXT,
        content_id INTEGER, publication_id INTEGER, created_publication INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(run_id,site_id))`);
    })();return this.initialized;
  }
  static async start(count:number, approve:boolean, actor:string, selectedIds?:number[], checkOnly=false) {
    await this.initialize();
    if(CONFIG.BACKLINK_MODE!=='live' && !checkOnly)throw new BacklinkError('Live mode is required for a bulk submission run.',409);
    if(!approve && !checkOnly)throw new BacklinkError('This live batch requires approval to create and submit the generated TenderHub posts.');
    if(!Number.isInteger(count)||count<1||count>500)throw new BacklinkError('Choose between 1 and 500 websites.');
    if(this.creating)throw new BacklinkError('A bulk run is being created.',409);
    this.creating=true;
    try {
      const existing=await queryOne<any>("SELECT id FROM backlink_bulk_runs WHERE status IN ('queued','running') ORDER BY id DESC LIMIT 1");
      if(existing)return this.status(existing.id);
      const selected=selectedIds ? [...new Set(selectedIds)] : null;
      if(selected && (!selected.length || selected.length>500 || selected.some(id=>!Number.isSafeInteger(id)||id<1)))throw new BacklinkError('Choose 1 to 500 valid websites.');
      const available=await this.targets();
      const byId=new Map(available.sites.map(s=>[s.site_id,s]));
      if(selected && selected.some(id=>!byId.has(id)))throw new BacklinkError('Every selected website must exist and have no verified live link. Refresh the unpublished list.');
      if(approve){
        const ineligible=selected?.filter(id=>byId.get(id)?.status!=='ready')||[];
        if(ineligible.length)throw new BacklinkError(`${ineligible.length} selected website(s) are not ready to submit. Select Ready to submit sites; blocked sites require a fresh review.`,409);
      }
      const ids=selected || available.sites.filter(s=>!approve||s.status==='ready').slice(0,count).map(s=>s.site_id);
      if(!ids.length)throw new BacklinkError(approve?'No websites are ready for a new live submission. Review and configure a permitted site first.':'No unpublished websites are available.',409);
      const run=await execute('INSERT INTO backlink_bulk_runs (actor,target_ids_json,requested_count,approve_content) VALUES (?,?,?,?)',[actor,JSON.stringify(ids),selected?.length||count,checkOnly?0:1]);
      await this.ensureItems(run.lastInsertRowid,ids);
      await logActivity('backlink_bulk',run.lastInsertRowid,'BULK_RUN_REQUESTED',actor,{requested:selected?.length||count,targets:ids.length,mode:checkOnly?'check_only':'live',content_approval:!checkOnly});
      void this.tick().catch(()=>undefined);
      return this.status(run.lastInsertRowid);
    } finally {this.creating=false;}
  }
  /** Every site without a currently verified live TenderHub link, including older sites and submissions under review. */
  static async targets() {
    const rows=await queryAll<any>(`SELECT s.id AS site_id,s.name,s.domain,s.url,s.enabled,s.automation_policy,s.automation_confirmed_by,s.publishing_capability,
      s.publish_config_json IS NOT NULL AND s.publish_config_json != '' AS has_form_mapping,s.last_error,s.notes,
      c.verdict,c.verdict_reason,c.stage AS candidate_stage,
      (SELECT p.id FROM backlink_publications p WHERE p.site_id=s.id AND p.mode='live' ORDER BY p.id DESC LIMIT 1) AS publication_id,
      (SELECT p.status FROM backlink_publications p WHERE p.site_id=s.id AND p.mode='live' ORDER BY p.id DESC LIMIT 1) AS publication_status,
      (SELECT l.status FROM backlink_links l WHERE l.site_id=s.id ORDER BY l.id DESC LIMIT 1) AS link_status
      FROM backlink_sites s LEFT JOIN backlink_discovery_candidates c ON c.site_id=s.id
      WHERE NOT EXISTS (SELECT 1 FROM backlink_links live WHERE live.site_id=s.id AND live.status='LIVE') ORDER BY s.id`);
    const sites=rows.map(r=>{
      const configured=!!r.enabled && !!r.automation_confirmed_by && (r.automation_policy==='api'||r.automation_policy==='browser_permitted'&&!!r.has_form_mapping) && (r.verdict==null||r.verdict==='ready_to_map');
      const status=r.link_status && ['LOST','UNVERIFIABLE','NOT_FOUND'].includes(r.link_status)?'link_recheck'
        :r.publication_status==='SUBMITTED_PENDING_REVIEW'?'awaiting_review'
        :r.publication_status==='PUBLISHED'?'verify_listing'
        :['NEEDS_REVIEW','NEEDS_HUMAN'].includes(r.publication_status)?'needs_person'
        :['QUEUED','RETRY','PUBLISHING'].includes(r.publication_status)?'in_queue'
        :!r.enabled||r.verdict==='blocked'?'blocked'
        :r.verdict==='needs_review'?'needs_setup'
        :configured?'ready':'needs_setup';
      const reason=status==='awaiting_review'?'Submitted; waiting for the site to approve the listing and provide its public URL.'
        :status==='link_recheck'?`Tracked listing is ${r.link_status}; recheck the link before creating another submission.`
        :status==='verify_listing'?'Submission recorded; verify the public TenderHub link.'
        :status==='needs_person'?'Existing attempt needs a person before another submission.'
        :status==='in_queue'?'An existing live publication is queued or being processed.'
        :status==='ready'?'Publisher configured; no live submission or verified link is recorded.'
        :r.verdict_reason||r.last_error||(!r.enabled?'Website is disabled.':'Review the free plan, site rules and publisher mapping.');
      const note=String(r.notes||"").replace(/s+/g," ").trim().slice(0,220)||null;
      return {site_id:r.site_id,name:r.name,domain:r.domain,url:r.url,status,reason,note,publication_id:r.publication_id,publication_status:r.publication_status,link_status:r.link_status,configured,has_form_mapping:!!r.has_form_mapping};
    });
    const counts:Record<string,number>={total:sites.length};for(const s of sites)counts[s.status]=(counts[s.status]||0)+1;
    // Websites with a verified live TenderHub link (the result the user cares about).
    const live=await queryAll<any>(`SELECT s.id AS site_id,s.name,s.domain,(SELECT l.page_url FROM backlink_links l WHERE l.site_id=s.id AND l.status='LIVE' ORDER BY l.id DESC LIMIT 1) AS live_url
      FROM backlink_sites s WHERE EXISTS (SELECT 1 FROM backlink_links l WHERE l.site_id=s.id AND l.status='LIVE') ORDER BY s.name`);
    counts.live=live.length;
    return {sites,counts,live};
  }
  /** Turn a selected read-only run into a live run after explicit content approval. */
  static async promote(runId:number, actor:string, approve:boolean) {
    await this.initialize();
    if(CONFIG.BACKLINK_MODE!=='live')throw new BacklinkError('Live mode is required.',409);
    if(!approve)throw new BacklinkError('Approve generated TenderHub content for this live run first.');
    if(!Number.isSafeInteger(runId)||runId<1)throw new BacklinkError('Invalid run ID.');
    if(this.promoting)throw new BacklinkError('A run is already being updated.',409);
    this.promoting=true;
    try {
      while(this.running)await new Promise(resolve=>setTimeout(resolve,100));
      const run=await queryOne<any>('SELECT * FROM backlink_bulk_runs WHERE id=?',[runId]);
      if(!run)throw new BacklinkError(`Run #${runId} not found.`,404);
      if(run.approve_content)throw new BacklinkError('This run already includes live publishing.',409);
      const other=await queryOne<any>("SELECT id FROM backlink_bulk_runs WHERE id!=? AND status IN ('queued','running') LIMIT 1",[runId]);
      if(other)throw new BacklinkError(`Run #${other.id} is active. Wait for it to finish.`,409);
      const available=await this.targets();
      const ready=new Set(available.sites.filter(s=>s.status==='ready').map(s=>s.site_id));
      const items=await queryAll<{site_id:number;status:string;publication_id:number|null}>('SELECT site_id,status,publication_id FROM backlink_bulk_items WHERE run_id=?',[runId]);
      const ids=items.filter(i=>i.status==='checked'&&!i.publication_id&&ready.has(i.site_id)).map(i=>i.site_id);
      if(!ids.length)throw new BacklinkError('No checked websites are ready for live publishing. Blocked sites require a fresh review.',409);
      await execute("UPDATE backlink_bulk_runs SET approve_content=1,status='running',finished_at=NULL WHERE id=?",[runId]);
      await execute(`UPDATE backlink_bulk_items SET status='pending',reason='Live publishing requested after site check.',updated_at=CURRENT_TIMESTAMP
        WHERE run_id=? AND site_id IN (${ids.map(()=>'?').join(',')})`,[runId,...ids]);
      await logActivity('backlink_bulk',runId,'BULK_RUN_PROMOTED',actor,{mode:'live',content_approval:true});
    }finally{this.promoting=false;}
    void this.tick().catch(()=>undefined);
    return this.status(runId);
  }
  private static async ensureItems(runId:number,ids:number[]) {
    for(const id of ids)await execute(`INSERT OR IGNORE INTO backlink_bulk_items (run_id,site_id,site_name,domain)
      SELECT ?,id,name,domain FROM backlink_sites WHERE id=?`,[runId,id]);
  }
  static async status(runId?:number) {
    await this.initialize();
    const run=runId?await queryOne<any>('SELECT * FROM backlink_bulk_runs WHERE id=?',[runId]):await queryOne<any>('SELECT * FROM backlink_bulk_runs ORDER BY id DESC LIMIT 1');
    if(!run)return {run:null,items:[],counts:{},active:false};
    const rows=await queryAll<any>(`SELECT i.*,p.status AS publication_status,p.live_url,c.poster_path,
      (SELECT status FROM backlink_links WHERE publication_id=i.publication_id ORDER BY id DESC LIMIT 1) AS link_status FROM backlink_bulk_items i
      LEFT JOIN backlink_publications p ON p.id=i.publication_id LEFT JOIN backlink_content c ON c.id=i.content_id WHERE i.run_id=? ORDER BY i.id`,[run.id]);
    const items=rows.map(r=>({...r,status:r.publication_status==='PUBLISHED'?'published':r.publication_status==='SUBMITTED_PENDING_REVIEW'?(r.created_publication?'submitted':'already_submitted'):r.status}));
    const counts:Record<string,number>={total:items.length,processed:items.filter(i=>!ACTIVE.includes(i.status)).length,new_submissions:items.filter(i=>i.created_publication&&['PUBLISHED','SUBMITTED_PENDING_REVIEW'].includes(i.publication_status)).length,submitted:items.filter(i=>['submitted','already_submitted','published'].includes(i.status)).length,published:items.filter(i=>i.status==='published').length,awaiting_review:items.filter(i=>['submitted','already_submitted'].includes(i.status)).length,live_verified:items.filter(i=>i.link_status==='LIVE').length};
    for(const item of items)counts[item.status]=(counts[item.status]||0)+1;
    if(!run.approve_content){
      const ready=new Set((await this.targets()).sites.filter(s=>s.status==='ready').map(s=>s.site_id));
      counts.promotable=items.filter(i=>i.status==='checked'&&!i.publication_id&&ready.has(i.site_id)).length;
    }
    return {run:{id:run.id,status:run.status,action:run.approve_content?'publish':'check_only',requested_count:run.requested_count,created_at:run.created_at,finished_at:run.finished_at},items,counts,active:['queued','running'].includes(run.status)};
  }
  private static async update(id:number,status:string,reason:string,fields:Record<string,unknown>={}) {
    const keys=Object.keys(fields);
    await execute(`UPDATE backlink_bulk_items SET status=?,reason=?,updated_at=CURRENT_TIMESTAMP${keys.map(k=>', '+k+'=?').join('')} WHERE id=?`,[status,reason.slice(0,700),...Object.values(fields),id]);
  }
  static async tick() {
    if(this.running||this.promoting)return;
    if(await emergencyStopped())return; // emergency stop: bulk runs pause and resume later
    this.running=true;
    try {
      await this.initialize();
      const run=await queryOne<any>("SELECT * FROM backlink_bulk_runs WHERE status IN ('queued','running') ORDER BY id LIMIT 1");
      if(!run)return;
      if(CONFIG.BACKLINK_MODE!=='live' && run.approve_content)return;
      await this.ensureItems(run.id,JSON.parse(run.target_ids_json));
      await execute("UPDATE backlink_bulk_runs SET status='running' WHERE id=?",[run.id]);
      const items=await queryAll<any>(`SELECT * FROM backlink_bulk_items WHERE run_id=? AND status IN ('pending','checking','preparing','publishing','retry_wait') ORDER BY CASE WHEN status='retry_wait' THEN 1 ELSE 0 END,id LIMIT 5`,[run.id]);
      for(const item of items){
        try{await this.process(item,run.actor,!!run.approve_content);}catch(error){await this.update(item.id,'failed',redact(error instanceof Error?error.message:'Bulk step failed.'));}
      }
      const pending=await queryOne<any>(`SELECT COUNT(*) AS n FROM backlink_bulk_items WHERE run_id=? AND status IN ('pending','checking','preparing','publishing','retry_wait')`,[run.id]);
      if(!pending?.n){
        const blocked=await queryOne<any>("SELECT COUNT(*) AS n FROM backlink_bulk_items WHERE run_id=? AND status IN ('blocked','needs_person','needs_setup','failed','needs_review')",[run.id]);
        const status=blocked?.n?'completed_with_blockers':'completed';
        await execute('UPDATE backlink_bulk_runs SET status=?,finished_at=CURRENT_TIMESTAMP WHERE id=?',[status,run.id]);
        await logActivity('backlink_bulk',run.id,'BULK_RUN_FINISHED',run.actor,{status});
      }
    }finally{this.running=false;}
  }
  private static async process(item:any,actor:string,publish:boolean) {
    const excluded=await queryOne<{reason:string}>("SELECT reason FROM backlink_excluded_domains WHERE domain=?",[item.domain]);
    if(excluded){await this.update(item.id,'removed',`Removed: ${excluded.reason}`);return;}
    const site=await BacklinkRegistry.get(item.site_id);
    if(!publish){
      let review=await queryOne<any>('SELECT * FROM backlink_discovery_candidates WHERE site_id=?',[site.id]);
      if(review?.stage!=='checked'){
        await this.update(item.id,'checking','Reading the form and site rules.');await checkCandidates([site.id],actor);
        review=await queryOne<any>('SELECT * FROM backlink_discovery_candidates WHERE site_id=?',[site.id]);
        const removed=await queryOne<any>("SELECT reason FROM backlink_excluded_domains WHERE domain=?",[site.domain]);
        if(removed){await this.update(item.id,'removed',`Removed: ${removed.reason}`);return;}
        if(review?.stage!=='checked'){await this.update(item.id,'pending','Waiting for the candidate checker.');return;}
      }
      await this.update(item.id,review?.verdict==='blocked'?'blocked':'checked',review?.verdict_reason||'Read-only site check complete.');return;
    }
    let pub=item.publication_id?await queryOne<any>('SELECT * FROM backlink_publications WHERE id=?',[item.publication_id]):null;
    if(!pub){
      pub=await queryOne<any>(`SELECT * FROM backlink_publications WHERE site_id=? AND mode='live' AND status IN (${EXISTING.map(()=>'?').join(',')}) ORDER BY id DESC LIMIT 1`,[site.id,...EXISTING]);
      if(pub){
        const fields={publication_id:pub.id,content_id:pub.content_id};
        if(['PUBLISHED','SUBMITTED_PENDING_REVIEW'].includes(pub.status)){await this.update(item.id,'already_submitted','Existing submission tracked.',fields);return;}
        if(['NEEDS_REVIEW','NEEDS_HUMAN'].includes(pub.status)){await this.update(item.id,pub.status==='NEEDS_HUMAN'?'needs_person':'needs_review',pub.last_error||'Existing submission needs a person before another attempt.',fields);return;}
        await this.update(item.id,'publishing','Resuming the existing live publication.',fields);
      }
    }
    if(!pub){
      if(!site.enabled){await this.update(item.id,'blocked','This website is disabled.');return;}
      const review=await queryOne<{verdict:string|null;verdict_reason:string|null}>('SELECT verdict,verdict_reason FROM backlink_discovery_candidates WHERE site_id=?',[site.id]);
      if(review && review.verdict!=='ready_to_map'){
        await this.update(item.id,review.verdict==='blocked'?'blocked':'needs_setup',review.verdict_reason||'The finder has not cleared this site for automated publishing.');return;
      }
      if(site.automation_policy==='manual'){
        let manualReview=await queryOne<any>('SELECT * FROM backlink_discovery_candidates WHERE site_id=?',[site.id]);
        if(manualReview?.stage!=='checked'){
          await this.update(item.id,'checking','Reading the form and site rules.');
          await checkCandidates([site.id],actor);
          manualReview=await queryOne<any>('SELECT * FROM backlink_discovery_candidates WHERE site_id=?',[site.id]);
          if(manualReview?.stage!=='checked'){await this.update(item.id,'pending','Waiting for the candidate checker.');return;}
        }
        const blocked=manualReview?.verdict==='blocked';
        await this.update(item.id,blocked?'blocked':'needs_setup',manualReview?.verdict_reason||'Site rules, free submission and a permitted publisher mapping must be confirmed.');return;
      }
      if(!site.automation_confirmed_by){await this.update(item.id,'needs_setup','Publishing permission has not been recorded for this site.');return;}
      await this.update(item.id,'preparing','Creating the site-specific post and TenderHub poster.');
      let post=item.content_id?await BacklinkContent.get(item.content_id):await BacklinkContent.generate(site.id,{kind:'company_profile',withPoster:true},actor);
      await this.update(item.id,'preparing','Checking and approving content for this requested live batch.',{content_id:post.id});
      if(post.status==='PENDING_APPROVAL')post=await BacklinkContent.approve(post.id,actor);
      if(post.status!=='APPROVED')throw new BacklinkError('The generated content is not approved for publication.');
      pub=await BacklinkWorker.queue(post.id,'live',actor);
      await this.update(item.id,'publishing','Live publication queued.',{publication_id:pub.id,content_id:post.id,created_publication:1});
    }
    if(['QUEUED','RETRY','PUBLISHING'].includes(pub.status))await BacklinkWorker.runDue(1,actor,{publicationIds:[pub.id]});
    pub=await queryOne<any>('SELECT * FROM backlink_publications WHERE id=?',[pub.id]);
    const states:Record<string,string>={PUBLISHED:'published',SUBMITTED_PENDING_REVIEW:'submitted',NEEDS_REVIEW:'needs_review',NEEDS_HUMAN:'needs_person',FAILED_VERIFICATION:'blocked',FAILED:'failed',CANCELLED:'failed',AWAITING_MANUAL:'needs_setup',QUEUED:'publishing',RETRY:'retry_wait',PUBLISHING:'retry_wait'};
    await this.update(item.id,states[pub.status]||'failed',pub.last_error|| (pub.status==='SUBMITTED_PENDING_REVIEW'?'Submitted successfully; awaiting the site review.':pub.status==='PUBLISHED'?'Public listing recorded.':'Publication status: '+pub.status));
  }
}
