// Turn summary row + DSH Web timing formula checks.
require('./register-typescript.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { test } = require('node:test');
const { performance } = require('node:perf_hooks');
const { createDshProvider } = require('../server/provider.ts');
const { ProviderEventSchema, PROVIDER_CAPABILITIES } = require('@getpaseo/plugin/server/provider');

async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-turn-stats-')));
  const cli = path.join(dir, 'fixture.cjs');
  fs.writeFileSync(cli, `
const send=f=>process.stdout.write(JSON.stringify(f)+'\\n');
const notify=(method,params)=>send({jsonrpc:'2.0',method,params});
let turn = 0;
const ev=(type,data,time)=>notify('session.event',{sessionId:'root',event:{type,data,...(time===undefined?{}:{time})}});
const status=(s)=>notify('session.status',{sessionId:'root',status:s});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);if(!r.method)return;
 let result={};
 if(r.method==='paseo/config/set')result={provider:'fixture',model:'fixture',reasoningEffort:null};
 if(r.method==='paseo/catalog')result={providers:[{id:'fixture',name:'Fixture'}],models:[{provider:'fixture',id:'fixture',name:'Fixture'}],defaultProvider:'fixture',defaultModel:'fixture'};
 if(r.method==='session/prompt'){
  turn += 1;
  const kind=r.params.contentBlocks?.[0]?.text||'normal';
  const t0=1000000;
  send({jsonrpc:'2.0',id:r.id,result:{disposition:'started',messageId:'m-'+turn,seq:turn*100}});
  status('running');
  ev('turn/start',{turn},t0);
  ev('step/start',{turn,step:1},t0);
  // Reasoning at t0+1000, text at t0+3000: DSH Web counts reasoning first token (t0+1000).
  ev('assistant/message',{
    turn,step:1,
    stream:[
      {type:'reasoning-chunks',time0:t0+1000,dt:[50],texts:['思考','一下']},
      {type:'text-chunks',time0:t0+3000,dt:[],texts:['正文']}
    ],
    message:{content:[{type:'reasoning',text:'思考'},{type:'text',text:'中途说一句'},{type:'tool-call',id:'tc1',name:'bash',arguments:'{}'}]},
    usage:{inputTokens:1000,cacheReadTokens:4000,cacheWriteTokens:200,outputTokens:200}
  },t0+6000);
  ev('tool/call',{callId:'tc1',name:'bash',arguments:'{}'},t0+6050);
  ev('tool/result',{message:{toolCallId:'tc1',content:[{type:'text',text:'ok'}]}},t0+7000);
  ev('step/end',{turn,step:1},t0+7100);
  if(kind==='trailing-tool'){
    // Final step settles cleanly, but an extra tool call arrives after the answer.
    ev('step/start',{turn,step:2},t0+8000);
    ev('assistant/message',{turn,step:2,stream:[{type:'chunk',time:t0+8500,chunk:{type:'text-delta',text:'尾巴'}}],message:{content:[{type:'text',text:'尾巴'}]},usage:{inputTokens:1,outputTokens:1}},t0+9000);
    ev('tool/call',{callId:'late',name:'bash',arguments:'{}'},t0+9100);
    ev('turn/end',{turn,reason:{kind:'completed'}},t0+9500);
    status('idle');
  } else if(kind==='fail'){
    ev('turn/end',{turn,reason:{kind:'error',error:{message:'boom'}}},t0+9500);
    status('idle');
  } else {
    ev('step/start',{turn,step:2},t0+8000);
    // Pure tool-call arguments count as first token at t0+8500; settles at t0+11000 (2500ms decode, 500 out).
    ev('assistant/message',{
      turn,step:2,
      stream:[
        {type:'chunk',time:t0+8500,chunk:{type:'tool-call-delta',name:'bash',argumentsDelta:''}},
        {type:'tool-call-chunks',time0:t0+9000,dt:[100,100],name:'bash',args:['{','"a"']}
      ],
      message:{content:[{type:'tool-call',id:'tc2',name:'bash',arguments:'{"a":1}'}]},
      usage:{inputTokens:500,cacheReadTokens:5000,outputTokens:500}
    },t0+11000);
    ev('tool/call',{callId:'tc2',name:'bash',arguments:'{}'},t0+11050);
    ev('tool/result',{message:{toolCallId:'tc2',content:[{type:'text',text:'ok'}]}},t0+11200);
    ev('step/end',{turn,step:2},t0+11300);
    ev('step/start',{turn,step:3},t0+12000);
    // Final pure-text answer: first token t0+13000, settles at t0+17000 (4000ms decode, 300 out).
    ev('assistant/message',{
      turn,step:3,
      stream:[{type:'chunk',time:t0+13000,chunk:{type:'text-delta',text:'最终答案'}}],
      message:{content:[{type:'text',text:'最终答案'}]},
      usage:{inputTokens:200,cacheReadTokens:8000,outputTokens:300}
    },t0+17000);
    ev('step/end',{turn,step:3},t0+17100);
    ev('turn/end',{turn,reason:{kind:'completed'}},t0+17500);
    status('idle');
  }
 }
 if(r.method==='session/cancel'){
  ev('turn/end',{turn,reason:{kind:'aborted'}});
  status('idle');
 }
 if(!r.method.startsWith('session/prompt')||!result.disposition)send({jsonrpc:'2.0',id:r.id,result});
 if(r.method==='shutdown')process.exit(0);
});`);
  const spawn = childProcess.spawn;
  childProcess.spawn = (_command, args, spawnOptions) => spawn(process.execPath, [cli, ...args], spawnOptions);
  t.after(() => { childProcess.spawn = spawn; });
  const connection = await createDshProvider({ pluginId: 'dsh-paseo' }).connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES });
  const events = [];
  connection.onEvent((event) => { ProviderEventSchema.parse(event); events.push(event); });
  t.after(async () => {
    await connection.close();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  await connection.send({ type: 'session.open', requestId: 'open', sessionId: 'root', history: 'skip',
    config: { cwd: dir, env: {}, persist: true, settings: {} } });
  async function until(pred, label) {
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
      const hit = events.find(pred);
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('timeout waiting for ' + label + '; events=' + JSON.stringify(events.filter(e => e.type !== 'session.usage').map(e => JSON.stringify(e).slice(0, 300))));
  }
  async function promptAndSettle(text) {
    const start = events.length;
    await connection.send({ type: 'session.prompt', sessionId: 'root',
      prompt: { clientMessageId: 'msg-' + Math.random(), delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text }] } } });
    await until(() => events.slice(start).some((e) => e.type === 'session.turn' && e.state !== 'started'), 'turn ended');
    // Allow post-completion refreshes (usage row updates) to land.
    await new Promise((resolve) => setTimeout(resolve, 100));
    return events.slice(start);
  }
  return { connection, events, promptAndSettle };
}

test('multi-step turn emits one summary row at turn end using DSH Web timing formula', async (t) => {
  const f = await fixture(t);
  const slice = await f.promptAndSettle('normal');
  const stats = slice.filter((e) => e.type === 'timeline.item' && e.item.type === 'plugin' && e.item.kind === 'dsh-stream-stats');
  const uniqueIds = new Set(stats.map((e) => e.item.id));
  assert.equal(uniqueIds.size, 1, 'exactly one stats row per turn, not one per intermediate step');

  const row = stats[stats.length - 1].item;
  // step 1: ttft 1000ms, decode 5000ms, out 200
  // step 2: ttft 500ms,  decode 2500ms, out 500
  // step 3: ttft 1000ms, decode 4000ms, out 300
  // avg ttft = (1000+500+1000)/3 = 833.333ms
  // decode = (200+500+300) / ((5000+2500+4000)/1000) = 1000 / 11.5 = 86.9565 tok/s
  assert.ok(Math.abs(row.data.firstTokenMs - (2500 / 3)) < 1e-6, 'firstTokenMs=' + row.data.firstTokenMs);
  assert.ok(Math.abs(row.data.tokensPerSecond - (1000 / 11.5)) < 1e-6, 'tokensPerSecond=' + row.data.tokensPerSecond);
  assert.equal(row.data.final, true);
  assert.equal(row.data.toolCalls, 2);
  assert.equal(row.data.steps, 3);
  // Expanded details show the last answer step's usage, and session fields carry the session total.
  assert.equal(row.data.outputTokens, 300);
  assert.equal(row.data.inputTokens, 200);
  assert.equal(row.data.cachedInputTokens, 8000);
  assert.equal(row.data.sessionTokens, (1000+4000+200+200) + (500+5000+500) + (200+8000+300));
  assert.equal(row.pluginId, 'dsh-paseo');

  // Published before turn completion so Paseo keeps the turnId and groups it with the answer.
  const statsIdx = slice.findIndex((e) => e.type === 'timeline.item' && e.item.type === 'plugin');
  const doneIdx = slice.findIndex((e) => e.type === 'session.turn' && e.state === 'completed');
  assert.ok(statsIdx >= 0 && doneIdx >= 0 && statsIdx < doneIdx, `statsIdx=${statsIdx} doneIdx=${doneIdx}`);
  // The last non-usage item emitted before completion is the stats row, after the final answer.
  const timelineBeforeDone = slice.slice(0, doneIdx).filter((e) => e.type === 'timeline.item');
  assert.equal(timelineBeforeDone[timelineBeforeDone.length - 1].item.id, row.id);
  assert.ok(!f.events.some((e) => e.type === 'request.failed'));
});

test('a single reasoning+text answer (with reasoning row on timeline) still emits one row', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-single-step-')));
  const cli = path.join(dir, 'fixture.cjs');
  fs.writeFileSync(cli, `
const send=f=>process.stdout.write(JSON.stringify(f)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);if(!r.method)return;
 let result={};
 if(r.method==='paseo/config/set')result={provider:'fixture',model:'fixture',reasoningEffort:null};
 if(r.method==='paseo/catalog')result={providers:[{id:'fixture',name:'Fixture'}],models:[{provider:'fixture',id:'fixture',name:'Fixture'}],defaultProvider:'fixture',defaultModel:'fixture'};
 if(r.method==='session/prompt'){
  const t0=Date.now();
  const ev=(type,data,time)=>send({jsonrpc:'2.0',method:'session.event',params:{sessionId:'root',event:{type,data,time}}});
  send({jsonrpc:'2.0',id:r.id,result:{disposition:'started'}});
  send({jsonrpc:'2.0',method:'session.status',params:{sessionId:'root',status:'running'}});
  ev('turn/start',{turn:1},t0);
  ev('step/start',{turn:1,step:1},t0);
  ev('assistant/message',{turn:1,step:1,stream:[{type:'chunk',time:t0+200,chunk:{type:'reasoning-delta',text:'想'}}],message:{content:[{type:'reasoning',text:'想一下'},{type:'text',text:'只有文字的回答'}]},usage:{inputTokens:10,outputTokens:20}},t0+1200);
  ev('step/end',{turn:1,step:1},t0+1210);
  ev('turn/end',{turn:1,reason:{kind:'completed'}},t0+1210);
  send({jsonrpc:'2.0',method:'session.status',params:{sessionId:'root',status:'idle'}});
  return;
 }
 send({jsonrpc:'2.0',id:r.id,result});
 if(r.method==='shutdown')process.exit(0);
});`);
  const spawn = childProcess.spawn;
  childProcess.spawn = (_command, args, spawnOptions) => spawn(process.execPath, [cli, ...args], spawnOptions);
  t.after(() => { childProcess.spawn = spawn; });
  const connection = await createDshProvider({ pluginId: 'dsh-paseo' }).connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES });
  const events = [];
  connection.onEvent((event) => { ProviderEventSchema.parse(event); events.push(event); });
  t.after(async () => {
    await connection.close();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  await connection.send({ type: 'session.open', requestId: 'open', sessionId: 'root', history: 'skip',
    config: { cwd: dir, env: {}, persist: true, settings: {} } });
  const mark = events.length;
  await connection.send({ type: 'session.prompt', sessionId: 'root',
    prompt: { clientMessageId: 'm1', delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text: 'hi' }] } } });
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline && !events.slice(mark).some((e) => e.type === 'session.turn' && e.state === 'completed')) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const rows = events.slice(mark).filter((e) => e.item?.kind === 'dsh-stream-stats');
  // Initial publish + post-completion refreshUsage update share one row id.
  assert.equal(new Set(rows.map((r) => r.item.id)).size, 1, 'one stats row id');
  assert.ok(rows.length >= 1, 'reasoning + text answer must produce the summary row');
  const data = rows[rows.length - 1].item.data;
  assert.equal(data.final, true);
  assert.ok(Math.abs(data.firstTokenMs - 200) < 1e-6);
  assert.ok(Math.abs(data.tokensPerSecond - 20) < 1e-6);
});

test('session totals accumulate across turns while speed covers only the current turn', async (t) => {
  const f = await fixture(t);
  await f.promptAndSettle('normal');
  const slice2 = await f.promptAndSettle('normal');
  const stats = slice2.filter((e) => e.type === 'timeline.item' && e.item.type === 'plugin' && e.item.kind === 'dsh-stream-stats');
  assert.equal(new Set(stats.map((e) => e.item.id)).size, 1);
  const d = stats[stats.length - 1].item.data;
  assert.equal(d.turns, 2);
  assert.equal(d.steps, 6);
  assert.equal(d.toolCalls, 2, 'tool count is per turn, not session-wide');
  assert.ok(Math.abs(d.tokensPerSecond - (1000 / 11.5)) < 1e-6, 'turn speed is not diluted by previous turns');
});

test('interrupted, failed and trailing-tool turns never draw a dangling stats row', async (t) => {
  const f = await fixture(t);
  const failed = await f.promptAndSettle('fail');
  assert.equal(failed.filter((e) => e.item?.kind === 'dsh-stream-stats').length, 0, 'failed turn with error row draws no stats');

  const trailing = await f.promptAndSettle('trailing-tool');
  assert.equal(trailing.filter((e) => e.item?.kind === 'dsh-stream-stats').length, 0, 'tool call after answer suppresses dangling row');

  // Interrupt path: user cancels a turn before completion.
  await f.connection.send({ type: 'session.interrupt', requestId: 'int-1', sessionId: 'root' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(f.events.filter((e) => e.item?.kind === 'dsh-stream-stats').length, 0);
});
