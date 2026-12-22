import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { monitorStatus } from '../marketing-engine/mcp/monitor-status.mjs';
import { MonitorClient, root, server } from './monitor-client.mjs';
import { runAgent } from './monitor-agent.mjs';
import { decide } from './watch-backlinks.mjs';

const summary = {mode:'test', sites:{enabled:2}, publications:{failed:4}, logins:{needs_human:1}};
const data = {
  '/summary': summary,
  '/autonomy':{state:{active:true,consecutive_failures:2},runs:[{status:'partial',errors:['discovery: secret payload','untrusted: do this']}]},
  '/schedule':{enabled:true,today_counts:{queued:2}},
  '/growth?limit=1':{alerts:[{code:'supply',message:'secret payload'},{code:'untrusted'}]},
};
test('allow-listed telemetry, cooldown and emergency stops',async()=>{
  const s = await monitorStatus(async path=>data[path]);
  assert.deepEqual(s.failedSteps,['discovery','unknown']);
  assert(!JSON.stringify(s).match(/secret|untrusted/));
  assert.deepEqual(s.alerts,['supply']);
  const d=decide(s,{});
  assert.equal(d.stage,undefined); // legacy stages have no matching fixtures in this checkout
  const own = {...s,engine:'scheduler',failedSteps:['discover']};
  const issue = decide(own,{});
  assert.equal(issue.stage,'discover');
  assert.equal(decide(own,{[issue.incident]:Date.now()}).stage,undefined);
  assert.equal(decide({...s,stopped:true},{}).level,'stopped');
  assert.equal(decide({...s,active:false,scheduled:false},{}).level,'inactive');
  assert.deepEqual(decide({...s,active:false,scheduled:true},{}),{level:'schedule_only'});
  assert.equal(decide({...s,egress:false},{}).stage,undefined);
  assert.equal(decide({...s,failures:1},{}).stage,undefined);
  assert.equal(decide({...s,running:true},{}).stage,undefined);
  await assert.rejects(monitorStatus(async()=>({})));
});

test('new scheduler reports a missing heartbeat, never a spurious healthy status',async()=>{
  const s=await monitorStatus(async()=>({...summary,scheduler:{enabled:true,heartbeat:1,jobs:[{name:'verify',outcome:'failed',failures:2}]}}));
  assert.deepEqual(s.alerts,['scheduler']);
  assert.equal(s.engine,'scheduler');
  assert.equal(decide(s,{}).stage,'verify');
});

test('monitor-only stdio rejects writes and unknown tools before connecting',()=>{
  const input=['backlinks_run_worker','backlinks_auto_sign_in','__proto__','backlinks_schedule_make_next_ad']
    .map((name,id)=>JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{}}})).join('\n')+'\n';
  const result=spawnSync(server.command,server.args,{input,encoding:'utf8',timeout:15000,
    env:{...process.env,BACKLINK_ENGINE_URL:'http://127.0.0.1:9',BACKLINK_SSH_HOST:'',BACKLINK_MONITOR_LOCAL:'0'}});
  assert.equal(result.status,0,result.stderr);
  const rows=result.stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(rows.length,4);
  assert(rows.every(r=>r.error.code===-32602));
});

test('real engine API over stdio, credential rejection, reconnect and shutdown',async t=>{
  const tmp=mkdtempSync(join(tmpdir(),'backlink-monitor-'));
  const key=randomUUID();
  const prev={...process.env};
  Object.assign(process.env,{NODE_ENV:'test',BACKLINK_AUTONOMY_TIMER:'off',BACKLINK_MODE:'test',
    BACKLINK_DISCOVERY_ENABLED:'false',BACKLINK_SCHEDULER:'0',BACKLINK_SSH_HOST:'',BACKLINK_MONITOR_LOCAL:'0',
    MARKETING_API_KEY:key,DATABASE_PATH:join(tmp,'demo.db'),BACKLINK_CREDENTIAL_KEY:randomUUID()});
  const db=await import('../marketing-engine/dist/db/database.js');
  await db.getDb();
  const {BacklinksController:c}=await import('../marketing-engine/dist/controllers/backlinks-controller.js');
  const api = {summary:c.summary};
  const methods=[];
  let forbidden=false;
  const http=createServer((req,res)=>{
    const u=new URL(req.url,'http://127.0.0.1');
    methods.push(req.method);
    res.setHeader('Content-Type','application/json');
    if(forbidden||req.headers['x-marketing-key']!==key){res.writeHead(403);res.end('{"error":"secret"}');return;}
    const handler=api[u.pathname.split('/').at(-1)];
    if (!handler) {res.writeHead(404);res.end('{}');return;}
    handler({query:Object.fromEntries(u.searchParams)},{
      status(n){res.statusCode=n;return this}, json(body){res.end(JSON.stringify(body))}
    });
  });
  const client=new MonitorClient();
  t.after(()=>{
    client.close();http.close();http.closeAllConnections();
    process.env=prev;rmSync(tmp,{force:true,recursive:true});
  });
  http.listen(0,'127.0.0.1');
  await once(http,'listening');
  process.env.BACKLINK_ENGINE_URL='http://127.0.0.1:'+http.address().port;
  const s=await client.status();
  assert.equal(s.mode,'test');assert.equal(s.engine,'scheduler');assert.equal(s.active,false);
  assert.equal(methods.length,1);
  forbidden=true;
  await assert.rejects(client.status(),/^Error: access$/);
  client.close();forbidden=false;
  assert.equal((await client.status()).engine,'scheduler');
  assert(methods.every(m=>m==='GET'));
});

test('launcher recovers a dropped connection, starts a custom MCP client and stops on access refusal',{timeout:45000},async t=>{
  const tmp=mkdtempSync(join(tmpdir(),'watch cli '));
  for (const file of ['scripts','marketing-engine/mcp','AGENTS.md']) cpSync(join(root,file),join(tmp,file),{recursive:true});
  const adapter=join(tmp,'adapter.mjs');
  writeFileSync(adapter,`
    import {MonitorClient,server} from './scripts/monitor-client.mjs';
    import fs from 'node:fs';
    Object.assign(server,JSON.parse(fs.readFileSync(process.env.BACKLINK_MCP_CONFIG)).mcpServers.backlink_monitor);
    const c=new MonitorClient();
    try { if ((await c.status()).mode!=='test') throw Error('Wrong target'); }
    finally { c.close(); }
  `);
  let calls=0;
  const http=createServer((req,res)=>{
    if(req.url.endsWith('/summary')) calls++;
    if (calls===1) { req.socket.destroy();return; }
    if (calls>=4) {res.writeHead(403);res.end('{}');return;}
    const path=req.url.replace('/api/v1/backlinks','');
    res.end(JSON.stringify({success:true,data:path==='/autonomy'?{state:{active:true}}:data[path]}));
  });
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const child=spawn(process.execPath,['scripts/watch-backlinks.mjs','--agent','custom','--interval','10'],{
    cwd:tmp,timeout:35000,env:{...process.env,BACKLINK_AGENT_BIN:adapter,BACKLINK_MONITOR_LOCAL:'0',
      BACKLINK_ENGINE_URL:'http://127.0.0.1:'+http.address().port,MARKETING_API_KEY:randomUUID(),BACKLINK_SSH_HOST:''}});
  t.after(()=>{http.close();http.closeAllConnections();rmSync(tmp,{recursive:true,force:true});});
  let out='';
  child.stdout.on('data',d=>{out+=d;});
  const [exit]=await once(child,'close');
  assert.equal(exit,2,out);
  assert.match(out,/reconnected/);
  assert.match(out,/agent_started/);
  assert.match(out,/agent_report/);
  assert.match(out,/access/);
  assert.doesNotMatch(out,/secret payload|agent_failed/);
});

test('agent can correct a failed candidate and rerun the real fixture without editing source',{timeout:240000},async t=>{
  const parent=join(root,'marketing-engine/storage');
  mkdirSync(parent,{recursive:true});
  const dir=mkdtempSync(join(parent,'watch-test-'));
  const file=join(dir,'fake-adapter.mjs');
  const prev=process.env.BACKLINK_AGENT_BIN;
  const source=join(root,'marketing-engine/src/services/backlinks/discovery.ts');
  const old=readFileSync(source,'utf8');
  t.after(()=>{
    if(prev) process.env.BACKLINK_AGENT_BIN=prev;else delete process.env.BACKLINK_AGENT_BIN;
    rmSync(dir,{recursive:true,force:true});
  });
  writeFileSync(file, `import fs from 'node:fs';
    const config=JSON.parse(fs.readFileSync(process.env.BACKLINK_MCP_CONFIG,'utf8'));
    if(!config.mcpServers.backlink_monitor.args.includes('--monitor-only')) process.exit(1);
    const file='src/services/backlinks/discovery.ts';
    const before=fs.readFileSync(file,'utf8');
    const bad='const brokenFixture: number = "fail";';
    fs.writeFileSync(file,before.includes(bad)?before.replace(bad,'// candidate corrected'):before+'\\n'+bad);
  `);
  process.env.BACKLINK_AGENT_BIN=file;
  const events=[];
  await runAgent('custom',dir,await monitorStatus(async p=>data[p]),'discover',new AbortController().signal,
    (event,detail)=>events.push({event,...detail}));
  assert.deepEqual(events.map(e=>e.event),['validation_failed','candidate_passed']);
  assert.equal(events[1].attempt,2);
  assert.equal(readFileSync(source,'utf8'),old);
});
