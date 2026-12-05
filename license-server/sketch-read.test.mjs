// 그린 도면 사진 읽기. 실제 SQLite와 실제 Worker 경로를 쓰고, AI는 가짜로 바꿔 끼운다(사용료·인터넷 없음). 지어낸 자료만 쓴다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';
import { INSTRUCTIONS } from './src/sketch-prompt.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
for (const name of ['0004-concurrent-sessions', '0005-admin-second-factor', '0006-assistant-log', '0007-machine-copy-approval', '0008-sketch-reads'])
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
globalThis.fetch = realFetch;
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1); }
