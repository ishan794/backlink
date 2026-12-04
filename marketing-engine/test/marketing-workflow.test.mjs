import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function isolated(script) {
  const result = spawnSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict'), fs=require('fs'), os=require('os'), path=require('path');
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'tenderhub-marketing-test-'));
    const {CONFIG}=require('./dist/config/env.js'); CONFIG.DB_PATH=path.join(temp,'test.db');CONFIG.POSTERS_DIR=path.join(temp,'posters');CONFIG.RAW_IMAGES_DIR=path.join(temp,'raw'); CONFIG.AI_PROVIDER='fallback';
    const {execute,queryOne,queryAll}=require('./dist/db/database.js');
    const {TenderAdapter}=require('./dist/services/tender-adapter.js');
    const {QueueService}=require('./dist/services/queue-service.js');
    const {MarketingAutomation}=require('./dist/services/marketing-automation.js');
    const {PostsController}=require('./dist/controllers/posts-controller.js');
    const {StatsController}=require('./dist/controllers/stats-controller.js');
    const response=()=>({code:200,status(n){this.code=n;return this},json(body){this.body=body;return this}});
    (async()=>{${script}})().then(()=>{fs.rmSync(temp,{recursive:true,force:true});process.exit(0)}).catch(e=>{console.error(e);fs.rmSync(temp,{recursive:true,force:true});process.exit(1)});
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('sync explicitly requests live newest tenders and preserves authentic image URLs', () => isolated(`
  const axios=require('axios');
  axios.get=async(url, options)=>{
    assert.deepEqual(options.params,{limit:1000,page:1,kind:'tender',status:'live',sort:'newest'});
    return {data:{data:[{id:123,title:'Test notice',reference:'Test reference',slug:'test-notice',closing_at:'2099-01-01 00:00:00',notice_image_url:'/api/files/notice-image/123',has_notice_image:true}]}};
  };
  const sync=await TenderAdapter.syncFromTenderHub(20);
  assert.deepEqual(sync,{fetched:1,imported:1});
  const tender=await queryOne('SELECT * FROM tenders');
  assert.equal(tender.raw_image_url,CONFIG.TENDERHUB_BASE_URL+'/api/files/notice-image/123');
  assert.equal(tender.title,'Test notice');
`));

test('sync follows every API page and fails honestly on an unavailable later page', () => isolated(`
  const axios=require('axios'); let requests=[];
  axios.get=async(url,options)=>{
    requests.push(options.params.page);
    return {data:{data:[{id:options.params.page,title:'Real-format fixture',slug:'fixture-'+options.params.page,closing_at:'2099-01-01 00:00:00'}],meta:{pages:2}}};
  };
  assert.deepEqual(await TenderAdapter.syncFromTenderHub(20),{fetched:2,imported:2});
  assert.deepEqual(requests,[1,2]);
  axios.get=async(url,options)=>{if(options.params.page===2)throw new Error('upstream unavailable');return {data:{data:[],meta:{pages:2}}};};
  await assert.rejects(TenderAdapter.syncFromTenderHub(20),/upstream unavailable/);
`));

test('background jobs expose progress and real failures, exclude expired notices and preserve existing drafts', () => isolated(`
  const sharp=require('sharp');const original=path.join(temp,'notice.png');
  await sharp({create:{width:400,height:800,channels:3,background:'#ffffff'}}).png().toFile(original);
  await execute("INSERT INTO tenders (id,source_id,reference,slug,title,tender_url,closing_at,local_image_path) VALUES (1,'1','R1','one','Real test title','https://tenderhub.lk/tenders/one','2099-01-01 00:00:00',?)",[original]);
  await execute("INSERT INTO tenders (id,source_id,reference,slug,title,tender_url,closing_at) VALUES (2,'2','R2','two','Missing image test','https://tenderhub.lk/tenders/two','2099-01-01 00:00:00'),(3,'3','R3','expired','Expired test','https://tenderhub.lk/tenders/expired','2020-01-01 00:00:00')");
  const initial=await MarketingAutomation.start('generate',10);
  assert.equal(initial.running,true);
  await assert.rejects(MarketingAutomation.start('generate',10),/already running/);
  let job;for(let i=0;i<100;i++){job=await MarketingAutomation.status();if(!job.running)break;await new Promise(r=>setTimeout(r,20));}
  assert.equal(job.running,false);assert.equal(job.phase,'completed');assert.equal(job.total,1);assert.equal(job.generated,1);assert.equal(job.skippedNoImage,1);assert.equal(job.failures.length,0);
  assert.equal((await queryOne('SELECT count(*) AS total FROM marketing_posts')).total,1);
  const version=await queryOne('SELECT * FROM post_versions');assert.equal(version.template_id,require('./dist/services/poster-compositor.js').POSTER_TEMPLATE_ID);
  await execute('UPDATE post_versions SET caption=? WHERE id=?',['Administrator edited caption',version.id]);
  await QueueService.createDraftForTender(1);
  assert.equal((await queryOne('SELECT count(*) AS total FROM post_versions')).total,1);
  assert.equal((await queryOne('SELECT caption FROM post_versions')).caption,'Administrator edited caption');
  await assert.rejects(QueueService.createDraftForTender(3),/expired/);
  const saved=await queryOne("SELECT value FROM settings WHERE key='automation_job'");assert.equal(JSON.parse(saved.value).generated,1);
`));

test('image-less tenders get text-only drafts only when the setting is on, and still await approval', () => isolated(`
  await execute("INSERT INTO tenders (id,source_id,reference,slug,title,buyer,tender_url,closing_at) VALUES (5,'5','R5','five','Supply of office furniture','Test Authority','https://tenderhub.lk/tenders/five','2099-01-01 00:00:00')");
  const run=async()=>{await MarketingAutomation.start('generate',10);let job;for(let i=0;i<200;i++){job=await MarketingAutomation.status();if(!job.running)break;await new Promise(r=>setTimeout(r,20));}return job;};
  let job=await run();
  assert.equal(job.total,0);assert.equal(job.skippedNoImage,1,'off by default');
  await execute("INSERT OR REPLACE INTO settings (key,value) VALUES ('marketing_text_only_posters','1')");
  job=await run();
  assert.equal(job.phase,'completed');assert.equal(job.total,1);assert.equal(job.generated,1);assert.equal(job.skippedNoImage,0);
  const post=await queryOne('SELECT status FROM marketing_posts WHERE tender_id=5');
  assert.equal(post.status,'PENDING_APPROVAL','a text-only draft is never auto-approved');
  const poster=await queryOne('SELECT gp.file_path, gp.template_id FROM generated_posters gp');
  assert.ok(fs.existsSync(poster.file_path));
  assert.equal(poster.template_id,require('./dist/services/poster-compositor.js').POSTER_TEMPLATE_ID);
`));

test('draft deletion is recoverable, audited and cannot delete published posts or tender records', () => isolated(`
  await execute("INSERT INTO tenders (id,source_id,reference,slug,title,tender_url) VALUES (1,'1','R1','one','Test notice','https://tenderhub.lk')");
  for(const [id,status] of [[1,'PENDING_APPROVAL'],[2,'PUBLISHED'],[3,'PUBLISHING']]) await execute('INSERT INTO marketing_posts (id,tender_id,status) VALUES (?,1,?)',[id,status]);
  const request=id=>({params:{id:String(id)},header:()=> 'Test administrator'});
  let res=response();await PostsController.deleteDraft(request(2),res);assert.equal(res.code,409);
  res=response();await PostsController.deleteDraft(request(3),res);assert.equal(res.code,409);
  res=response();await PostsController.deleteDraft(request(1),res);assert.equal(res.code,200);
  assert.equal((await queryOne('SELECT status FROM marketing_posts WHERE id=1')).status,'DELETED');
  assert.equal((await queryOne('SELECT count(*) AS total FROM tenders')).total,1);
  assert.equal((await queryOne("SELECT count(*) AS total FROM audit_logs WHERE action='DRAFT_DELETED'")).total,1);
  res=response();await PostsController.getPosts({query:{}},res);assert.equal(res.body.data.some(p=>p.id===1),false);
  res=response();await PostsController.deleteDraft(request(1),res);assert.equal(res.code,404);
  res=response();await StatsController.getStats({},res);assert.equal(res.body.data.totalPosts,2);assert.equal(res.body.data.pendingApproval,0);
`));

test('console edits persist as a new active version and record the real staff actor', () => isolated(`
  await execute("INSERT INTO tenders (id,source_id,reference,slug,title,tender_url) VALUES (1,'1','R1','one','Test notice','https://tenderhub.lk/tenders/one')");
  await execute("INSERT INTO marketing_posts (id,tender_id,status) VALUES (1,1,'PENDING_APPROVAL')");
  const v=await execute("INSERT INTO post_versions (post_id,version_number,headline,caption,hashtags,call_to_action,created_by_type) VALUES (1,1,'Old headline','Old caption','#old','Apply','AI')");
  await execute('UPDATE marketing_posts SET active_version_id=(SELECT MAX(id) FROM post_versions) WHERE id=1');
  const req={params:{id:'1'},body:{headline:'Edited headline',caption:'Edited caption for review',hashtags:'#TenderHub',change_summary:'Edited in console'},header:(h)=>h==='x-marketing-actor'?'42':undefined};
  const res=response();await PostsController.updatePost(req,res);
  assert.equal(res.code,200);assert.equal(res.body.success,true);
  const post=await queryOne('SELECT * FROM marketing_posts WHERE id=1');
  const active=await queryOne('SELECT * FROM post_versions WHERE id=?',[post.active_version_id]);
  assert.equal(active.version_number,2);assert.equal(active.headline,'Edited headline');assert.match(active.caption,/Edited caption for review/);
  assert.equal((await queryOne("SELECT actor FROM audit_logs WHERE action='ADMIN_EDITED'")).actor,'staff#42');
  // Reload (what the console does after saving) returns the edited version.
  const again=response();await PostsController.getPostById({params:{id:'1'}},again);
  assert.ok(JSON.stringify(again.body).includes('Edited headline'));
`));
