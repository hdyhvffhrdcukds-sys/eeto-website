// 그린 도면 사진 읽기. 실제 SQLite와 실제 Worker 경로를 쓰고, AI는 가짜로 바꿔 끼운다(사용료·인터넷 없음). 지어낸 자료만 쓴다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';
import { INSTRUCTIONS } from './src/sketch-prompt.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0015-device-key.sql', import.meta.url), 'utf8'));
for (const name of ['0004-concurrent-sessions', '0013-session-heartbeat', '0005-admin-second-factor', '0006-assistant-log', '0007-machine-copy-approval', '0008-sketch-reads', '0009-sketch-queue', '0014-section-queue'])
  db.exec(readFileSync(new URL(`./migrations/${name}.sql`, import.meta.url), 'utf8'));
db.exec('ALTER TABLE licenses ADD COLUMN key_value TEXT; CREATE TABLE admin_credentials(id INTEGER PRIMARY KEY, key_hash TEXT, bootstrap_hash TEXT)');
const env = { ADMIN_API_KEY:'isolated-test-only', ANTHROPIC_API_KEY:'test-ai-key', SKETCH_DAILY_LIMIT:'2', DB:{
  async batch(statements) { for (const statement of statements) await statement.run(); },
  prepare(sql) { return { async first() { return db.prepare(sql).get() ?? null; }, async all() { return {results:db.prepare(sql).all()}; }, bind(...args) { return {
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return {results:db.prepare(sql).all(...args)}; },
    async run() { return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}; }
  }; } }; }
}};
const realFetch = globalThis.fetch;
let sent = [];
let reply = () => new Response(JSON.stringify({ model:'claude-opus-5-5', stop_reason:'end_turn', usage:{input_tokens:1200,output_tokens:300},
  content:[{type:'text',text:JSON.stringify({parts:[{name:'10t-200x100',thickness:10,quantity:4,material:null,outline:[{x:0,y:0,bulge:0},{x:200,y:0,bulge:0},{x:200,y:100,bulge:0},{x:0,y:100,bulge:0}],holes:[],inner_contours:[],uncertain:[],photo_box:null,shape_box:null}],notes:[]})}] }), {status:200});
globalThis.fetch = async (url, init) => { sent.push({url:String(url), init}); return reply(); };
async function request(path, body, method='POST', admin=true) {
  const response = await worker.fetch(new Request('https://example.test/v1/'+path, {
    method, headers:{'content-type':'application/json',...(admin?{'x-admin-key':env.ADMIN_API_KEY}:{})},
    ...(method==='GET'?{}:{body:JSON.stringify(body)})
  }), env);
  return {status:response.status,body:await response.json()};
}
const failures=[];
async function test(name, action) { try { await action(); console.log('PASS '+name); } catch(e) { failures.push(name); console.error('FAIL '+name+': '+e.message); } }
async function customer(name, deviceId='pc') {
  const created=await request('admin/licenses',{customerName:name,maxDevices:1});
  const activated=await request('activate',{licenseKey:created.body.licenseKey,deviceId,sessionId:created.body.id+deviceId,protocolVersion:2});
  assert.equal(activated.status,200);
  return {id:created.body.id,read:(image='/9j/AAAA',device=deviceId)=>request('sketch/read',{activationToken:activated.body.activationToken,deviceId:device,image},'POST',false)};
}

await test('an activated PC gets the reading; the server uses its own key, model and instructions', async()=>{
  const a=await customer('가 업체'); sent=[];
  const result=await a.read();
  assert.equal(result.status,200);
  assert.equal(result.body.reading.parts[0].name,'10t-200x100');
  assert.equal(result.body.remaining,1);
  assert.equal(sent.length,1);
  assert.equal(sent[0].url,'https://api.anthropic.com/v1/messages');
  assert.equal(sent[0].init.headers['x-api-key'],'test-ai-key');
  const body=JSON.parse(sent[0].init.body);
  assert.equal(body.model,'claude-opus-5-5');
  assert.equal(body.messages[0].content[0].source.data,'/9j/AAAA');
  assert.equal(body.messages[0].content[1].text,INSTRUCTIONS);
  const row=db.prepare('SELECT * FROM sketch_reads').get();
  assert.deepEqual([row.status,row.input_tokens,row.output_tokens,row.license_id],['ok',1200,300,a.id]);
});
await test('the photo is not stored on the server', async()=>{
  const columns=db.prepare('PRAGMA table_info(sketch_reads)').all().map(c=>c.name);
  assert.ok(!columns.some(c=>/image|photo/.test(c)));
});
await test('a PC can read only the daily limit', async()=>{
  const b=await customer('나 업체');
  assert.equal((await b.read()).status,200);
  assert.equal((await b.read()).status,200);
  const third=await b.read();
  assert.equal(third.status,429);
  assert.match(third.body.message,/2번/);
});
await test('unknown token, wrong PC, stopped license and non-JPEG are refused without calling AI', async()=>{
  const c=await customer('다 업체'); sent=[];
  assert.equal((await request('sketch/read',{activationToken:'nope',deviceId:'pc',image:'/9j/AAAA'},'POST',false)).status,403);
  assert.equal((await c.read('/9j/AAAA','other-pc')).status,403);
  assert.equal((await c.read('iVBORw0KGgo=')).status,400);
  await request(`admin/licenses/${c.id}/status`,{enabled:false});
  assert.equal((await c.read()).status,403);
  assert.equal(sent.length,0);
});
await test('without the server key the program is told it is not ready', async()=>{
  const d=await customer('라 업체'); const key=env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_API_KEY;
  try { const result=await d.read(); assert.equal(result.status,503); assert.equal(result.body.code,'sketch_not_ready'); }
  finally { env.ANTHROPIC_API_KEY=key; }
});
await test('AI refusal and errors are explained in Korean and counted', async()=>{
  const e=await customer('마 업체');
  reply=()=>new Response(JSON.stringify({stop_reason:'refusal',content:[]}),{status:200});
  assert.equal((await e.read()).body.code,'ai_refusal');
  reply=()=>new Response(JSON.stringify({type:'error',error:{message:'overloaded'}}),{status:529});
  const busy=await e.read();
  assert.deepEqual([busy.status,busy.body.code],[503,'ai_error']);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM sketch_reads WHERE status != 'ok'").get().n),2);
});
await test('the admin sees reads per customer', async()=>{
  const usage=await request('admin/sketch',null,'GET');
  assert.equal(usage.status,200);
  assert.ok(usage.body.customers.some(c=>c.customer==='가 업체'&&c.reads===1&&c.ok===1));
  assert.equal((await request('admin/sketch',null,'GET',false)).status,401);
});
// ── 사장님 PC 확인함 (2026-12-05) ──
async function pc(name, deviceId='pc') {
  const created=await request('admin/licenses',{customerName:name,maxDevices:1});
  const activated=await request('activate',{licenseKey:created.body.licenseKey,deviceId,sessionId:created.body.id+deviceId,protocolVersion:2});
  const who={activationToken:activated.body.activationToken,deviceId};
  return {id:created.body.id,who,call:(path,extra={},admin=false)=>request(path,{...who,...extra},'POST',admin)};
}
const sample={parts:[{name:'6t-100x50',thickness:6,quantity:2,material:null,outline:[{x:0,y:0,bulge:0},{x:100,y:0,bulge:0},{x:100,y:50,bulge:0},{x:0,y:50,bulge:0}],holes:[],inner_contours:[],uncertain:[],photo_box:null,shape_box:null}],notes:[]};
await test('once an owner PC is set, photos wait for it even with a server key; only it reads them and the customer gets the answer', async()=>{
  sent=[];
  {
    const owner=await pc('사장님'), shop=await pc('바 업체'), other=await pc('사 업체');
    assert.equal((await owner.call('sketch/queue')).status,403, 'not an operator yet');
    assert.equal((await owner.call('admin/sketch/operator')).status,401, 'registering needs the admin password');
    assert.equal((await owner.call('admin/sketch/operator',{},true)).status,200);
    const big='/9j/'+'A'.repeat(2_000_000);
    const queued=await shop.call('sketch/read',{image:big});
    assert.equal(queued.status,202); assert.equal(queued.body.queued,true);
    const jobId=queued.body.jobId;
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sketch_job_chunks WHERE job_id=?').get(jobId).n),3);
    assert.equal((await shop.call('sketch/result',{jobId})).body.status,'waiting');
    assert.equal((await other.call('sketch/result',{jobId})).status,404, 'another customer cannot see it');
    assert.equal((await shop.call('sketch/queue')).status,403, 'a customer cannot list the queue');
    assert.equal((await shop.call('sketch/job',{jobId})).status,403, 'a customer cannot take a photo');
    const list=await owner.call('sketch/queue');
    assert.deepEqual(list.body.jobs.map(j=>[j.id,j.customer]),[[jobId,'바 업체']]);
    const job=await owner.call('sketch/job',{jobId});
    assert.equal(job.status,200); assert.equal(job.body.image,big);
    assert.equal((await owner.call('sketch/job',{jobId})).status,409, 'not taken twice');
    assert.equal((await owner.call('sketch/queue')).body.jobs.length,0);
    assert.equal((await owner.call('sketch/answer',{jobId,reading:sample})).status,200);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sketch_job_chunks WHERE job_id=?').get(jobId).n),0, 'photo deleted after the answer');
    const done=await shop.call('sketch/result',{jobId});
    assert.deepEqual([done.body.status,done.body.reading.parts[0].name],['done','6t-100x50']);
    assert.equal(db.prepare('SELECT status FROM sketch_reads WHERE id=?').get(jobId).status,'ok');
    assert.equal((await owner.call('sketch/answer',{jobId,reading:sample})).status,409, 'answered once');
    const second=(await shop.call('sketch/read',{image:'/9j/BBBB'})).body.jobId;
    await owner.call('sketch/job',{jobId:second});
    await owner.call('sketch/answer',{jobId:second,message:'사진이 흐려 읽지 못했습니다.'});
    assert.deepEqual(Object.values((await shop.call('sketch/result',{jobId:second})).body).slice(1),['failed','사진이 흐려 읽지 못했습니다.']);
    assert.equal((await shop.call('sketch/read',{image:'/9j/CCCC'})).status,429, 'queued photos count toward the daily limit');
    assert.equal(sent.length,0, 'no AI key is used');
  }
});
globalThis.fetch = realFetch;
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1); }
