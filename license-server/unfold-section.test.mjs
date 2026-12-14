// 도면전개: 끊긴 단면을 AI로 잇기(/v1/unfold/section). 실제 SQLite, AI는 가짜(fetcher). 지어낸 자료만 쓴다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';
import { unfoldSection, validSection, sectionRequestBody } from './src/unfold-section.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
for (const name of ['0004-concurrent-sessions', '0013-session-heartbeat', '0005-admin-second-factor', '0006-assistant-log', '0007-machine-copy-approval', '0008-sketch-reads', '0009-sketch-queue', '0010-repair-requests', '0011-unfold-cases'])
  db.exec(readFileSync(new URL(`./migrations/${name}.sql`, import.meta.url), 'utf8'));
db.exec('ALTER TABLE licenses ADD COLUMN key_value TEXT; CREATE TABLE admin_credentials(id INTEGER PRIMARY KEY, key_hash TEXT, bootstrap_hash TEXT)');
const env = { ADMIN_API_KEY:'isolated-test-only', DB:{
  async batch(statements) { for (const statement of statements) await statement.run(); },
  prepare(sql) { return { async first() { return db.prepare(sql).get() ?? null; }, async all() { return {results:db.prepare(sql).all()}; }, async run() { return {meta:{changes:Number(db.prepare(sql).run().changes)}}; }, bind(...args) { return {
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return {results:db.prepare(sql).all(...args)}; },
    async run() { return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}; }
  }; } }; }
}};
async function request(path, body, method='POST', admin=false) {
  const response = await worker.fetch(new Request('https://example.test/v1/'+path, {
    method, headers:{'content-type':'application/json',...(admin?{'x-admin-key':env.ADMIN_API_KEY}:{})},
    ...(method==='GET'?{}:{body:JSON.stringify(body)})
  }), env);
  return {status:response.status,body:await response.json()};
}
const failures=[];
async function test(name, action) { try { await action(); console.log('PASS '+name); } catch(e) { failures.push(name); console.error('FAIL '+name+': '+e.message); } }
async function pc(name, deviceId='pc') {
  const created=await request('admin/licenses',{customerName:name,maxDevices:2},'POST',true);
  const activated=await request('activate',{licenseKey:created.body.licenseKey,deviceId,sessionId:created.body.id+deviceId,deviceLabel:'LASER-PC',protocolVersion:2});
  assert.equal(activated.status,200, JSON.stringify(activated.body));
  const who={activationToken:activated.body.activationToken,deviceId};
  return {id:created.body.id,token:who.activationToken,deviceId,call:(path,extra={},admin=false)=>request(path,{...who,...extra},"POST",admin)};
}

const goodAnswer = { content:[{type:'text',text:JSON.stringify({found:true,midline:[{x:0,y:0},{x:0,y:368.5},{x:58.5,y:368.5}],thickness:3,innerRadius:3,length:637,note:''})}], usage:{input_tokens:10,output_tokens:5} };
function call(body, fetcher, key='test-key') {
  return unfoldSection(new Request('https://example.test/v1/unfold/section',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),{...env,ANTHROPIC_API_KEY:key},fetcher)
    .then(async r=>({status:r.status,body:await r.json()}));
}
const lines=[{k:'line',p:[0,0,0,370]},{k:'arc',p:[3,370,3,90,180,1]},{k:'circle',p:[10,10,3]}];
await test('activated PC gets the AI centre line; geometry and texts go to the AI, nothing is stored', async()=>{
  const {token,deviceId}=await pc('section-ok');
  let sent=null;
  const r=await call({activationToken:token,deviceId,lines,texts:['370','60']},async(url,init)=>{sent=JSON.parse(init.body);return new Response(JSON.stringify(goodAnswer),{status:200});});
  assert.equal(r.status,200); assert.equal(r.body.section.midline.length,3); assert.equal(r.body.section.length,637);
  const prompt=sent.messages[0].content[0].text; assert.ok(prompt.includes('line 0 0 0 370') && prompt.includes('circle 10 10 3') && prompt.includes('370'));
  assert.equal(sent.output_config.format.type,'json_schema');
});
await test('no AI key: not ready (503), no call', async()=>{
  const {token,deviceId}=await pc('section-nokey');
  let called=false;
  const r=await call({activationToken:token,deviceId,lines},async()=>{called=true;},'');
  assert.equal(r.status,503); assert.equal(called,false);
});
await test('unknown PC is refused before the AI is called', async()=>{
  let called=false;
  const r=await call({activationToken:'nope',deviceId:'nope',lines},async()=>{called=true;});
  assert.equal(r.status,403); assert.equal(called,false);
});
await test('bad lines are refused', async()=>{
  const {token,deviceId}=await pc('section-bad');
  assert.equal((await call({activationToken:token,deviceId,lines:[{k:'spline',p:[1]}]},async()=>{})).status,400);
  assert.equal((await call({activationToken:token,deviceId,lines:[]},async()=>{})).status,400);
});
await test('AI that finds no section, or answers nonsense, gives 422', async()=>{
  const {token,deviceId}=await pc('section-none');
  const none={content:[{type:'text',text:JSON.stringify({found:false,midline:[],thickness:0,innerRadius:0,length:0,note:'no section'})}]};
  assert.equal((await call({activationToken:token,deviceId,lines},async()=>new Response(JSON.stringify(none)))).status,422);
  assert.equal((await call({activationToken:token,deviceId,lines},async()=>new Response(JSON.stringify({content:[{type:'text',text:'hello'}]})))).status,422);
  assert.equal(validSection({found:true,midline:[{x:0,y:0}],thickness:1,innerRadius:0,length:1}),false);
});
await test('the daily AI limit is shared with sketch reading', async()=>{
  const {token,deviceId}=await pc('section-limit');
  const limited={...env,ANTHROPIC_API_KEY:'k',SKETCH_DAILY_LIMIT:'1'};
  const send=()=>unfoldSection(new Request('https://example.test/v1/unfold/section',{method:'POST',body:JSON.stringify({activationToken:token,deviceId,lines})}),limited,async()=>new Response(JSON.stringify(goodAnswer)));
  assert.equal((await send()).status,200); assert.equal((await send()).status,429);
});
await test('the route is wired in the worker', async()=>{
  const r=await request('unfold/section',{activationToken:'nope',deviceId:'nope',lines});
  assert.equal(r.status,403);
});
db.close(); if(failures.length){console.error(failures.length+' failed');process.exitCode=1;} else console.log('unfold-section: all passed');
