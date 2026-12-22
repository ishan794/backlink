#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs, parseEnv } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { MonitorClient, root, server } from './monitor-client.mjs';
import { available, claude, repairable, runAgent } from './monitor-agent.mjs';

export function decide(status, state) {
  if (status.stopped) return {level:'stopped'};
  if (!status.active) return {level:status.scheduled?'schedule_only':'inactive'};
  if (status.egress === false) return {level:'network_review'};
  const stage = status.engine==='scheduler' && (status.repeated ?? status.failedSteps).find(repairable);
  const level = status.failures || status.failedSteps.length || status.alerts.includes('scheduler') ? 'degraded' :
    status.alerts.length || status.todayFailed || status.waitingApproval || status.review || status.human ? 'review' : 'healthy';
  if (!status.active || !stage || status.failures < 2 || status.running) return {level};
  const incident = status.engine + '-' + stage;
  if (state[incident] && Date.now()-state[incident] < 3600000) return {level};
  return {level,stage,incident};
}

function logger(dir) {
  mkdirSync(dir,{recursive:true});
  return (event,fields={})=>{
    const row = JSON.stringify({timestamp:new Date().toISOString(),event,...fields});
    const log = join(dir,'events.jsonl');
    if (existsSync(log) && statSync(log).size>2_000_000) renameSync(log,log+'.previous');
    appendFileSync(log,row+'\n',{mode:0o600});
    if (event === 'status' || event === 'disconnected') {
      const tmp=join(dir,'latest-'+process.pid+'.tmp');
      writeFileSync(tmp,row+'\n',{mode:0o600});
      renameSync(tmp,join(dir,'latest.json'));
    }
    console.log(row);
  };
}

async function main(args) {
  const {values:o}=parseArgs({args,options:{
    once:{type:'boolean'}, local:{type:'boolean'}, 'start-local':{type:'boolean'},
    agent:{type:'string',default:'claude'}, interval:{type:'string',default:'60'},
    'print-config':{type:'boolean'}, login:{type:'boolean'}, help:{type:'boolean'},
  }});
  if (o.help) return console.log('node scripts/watch-backlinks.mjs [--local | --start-local] [--agent claude|codex|custom|none] [--once] [--interval 60] [--print-config] [--login]');
  const local=o.local || o['start-local'] || process.env.BACKLINK_MONITOR_LOCAL==='1' || !process.env.BACKLINK_ENGINE_URL;
  if (local) {
    process.env.BACKLINK_MONITOR_LOCAL='1';
    server.args.push('--monitor-local');
  }
  if (o['print-config']) return console.log(JSON.stringify({mcpServers:{backlink_monitor:server}},null,2));
  if (o.login) {
    const auth = spawn(claude,['auth','login'],{stdio:'inherit',cwd:root});
    const [code]=await once(auth,'exit');
    process.exitCode=code??1; return;
  }
  const interval=Number(o.interval)*1000;
  if (!['claude','codex','custom','none'].includes(o.agent) || !Number.isInteger(interval) ||
      interval<10000 || interval>3600000 || (o.once && o['start-local'])) throw Error('invalid_options');
  const target=local?'local':'direct';
  const dir=join(root,'marketing-engine/storage/agent-watch',target);
  const notify=logger(dir);
  const controller=new AbortController();
  const {signal}=controller;
  const client=new MonitorClient();
  const lock=createServer(socket=>socket.destroy());
  let engine, task, signedIn=false, nextAgentCheck=0, failures=0, nudge;
  const stop=()=>{controller.abort();nudge?.();client.close();};
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
  try {
    if (!o.once) {
      // The OS releases this loopback lock even after a power loss or a crash.
      lock.listen(local?14973:14972,'127.0.0.1');
      await once(lock,'listening');
    }
    if (o['start-local']) {
      const conf=parseEnv(readFileSync(join(root,'marketing-engine/.env'),'utf8'));
      const port=Number(process.env.PORT || conf.PORT || 4000);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid_port');
      const probe=createServer();
      probe.listen(port,'127.0.0.1');
      await once(probe,'listening');
      await new Promise(resolve=>probe.close(resolve));
      engine=spawn(process.execPath,['dist/index.js'],{cwd:join(root,'marketing-engine'),stdio:'inherit',windowsHide:true});
      engine.on('error',stop).on('exit',code=>{
        if (!signal.aborted) {notify('engine_exit',{code});process.exitCode=1;stop();}
      });
      await wait(2500,undefined,{signal}).catch(()=>{});
    }
    const ledger=join(dir,'incidents.json');
    const state=existsSync(ledger)?JSON.parse(readFileSync(ledger,'utf8')):{};
    const agent=o.once?'none':o.agent;
    notify('started',{target,agent,seconds:interval/1000});
    let first=true;
    while (!signal.aborted) {
      let delay=interval;
      let status;
      try { status=await client.status(); }
      catch (e) {
        client.close();
        if (signal.aborted) break;
        const reason=['access','invalid_response'].includes(e.message)?e.message:'offline';
        failures++;
        delay=Math.min(300000,5000*2**Math.min(failures-1,6));
        const blocked=reason==='access';
        notify('disconnected',{reason,failures,retrySeconds:o.once||blocked?null:delay/1000});
        if (blocked || o.once) {process.exitCode=2;break;}
      }
      if (status) {
        if (failures) notify('reconnected',{failures});
        failures=0;
        const d=decide(status,state);
        notify('status',{level:d.level,status});
        if (o.once) return;
        if (agent!=='none' && !signedIn && Date.now()>=nextAgentCheck) {
          signedIn=await available(agent,signal);
          nextAgentCheck=Date.now()+300000;
          if (!signedIn) notify('agent_unavailable',{agent,monitoring:true,recheckSeconds:300,
            action:agent==='claude'?'Open Sign-In-Claude.cmd once':'Check the selected agent login or executable'});
        }
        if (signedIn && !task && (first || d.stage) && !signal.aborted) {
          if (d.stage) {
            state[d.incident]=Date.now();
            writeFileSync(ledger,JSON.stringify(state));
          }
          first=false;
          notify('agent_started',{agent,stage:d.stage||'initial_review'});
          task=runAgent(agent,join(dir,'sessions'),status,d.stage,signal,notify)
            .catch(()=>notify('agent_failed',{agent}))
            .finally(()=>{task=undefined;nudge?.();});
        }
      }
      await new Promise(resolve=>{
        const finish=()=>{clearTimeout(timer);nudge=undefined;resolve();};
        const timer=setTimeout(finish,delay);
        nudge=finish;
        if (signal.aborted) finish();
      });
    }
  } finally {
    stop();
    if (engine && engine.exitCode===null) engine.kill();
    if (lock.listening) lock.close();
    await task;
    process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
  }
}

export function launch(args) {
  return main(args).catch(e=>{
    console.error(e.code==='EADDRINUSE'?'Engine or watcher port in use. Use --local to monitor an existing local engine.':
      e.code==='ENOENT'?'Missing executable or configuration. See docs/agent-monitor.md.':
      'Watcher failed. Check --help, local setup and write access to storage.');
    process.exitCode=1;
  });
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  await launch(process.argv.slice(2));
}
