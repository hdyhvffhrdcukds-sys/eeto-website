// AI 수리요청. 실제 SQLite와 실제 Worker 경로를 쓰고, 텔레그램·AI는 가짜로 바꿔 끼운다. 지어낸 자료만 쓴다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';
import { safeFileName } from './src/repair.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0015-device-key.sql', import.meta.url), 'utf8'));
for (const name of ['0004-concurrent-sessions', '0013-session-heartbeat', '0005-admin-second-factor', '0006-assistant-log', '0007-machine-copy-approval', '0008-sketch-reads', '0009-sketch-queue', '0014-section-queue', '0010-repair-requests'])
  db.exec(readFileSync(new URL(`./migrations/${name}.sql`, import.meta.url), 'utf8'));
db.exec('ALTER TABLE licenses ADD COLUMN key_value TEXT; CREATE TABLE admin_credentials(id INTEGER PRIMARY KEY, key_hash TEXT, bootstrap_hash TEXT)');
const env = { ADMIN_API_KEY:'isolated-test-only', REPAIR_DAILY_LIMIT:'3', DB:{
  async batch(statements) { for (const statement of statements) await statement.run(); },
  prepare(sql) { return { async first() { return db.prepare(sql).get() ?? null; }, async all() { return {results:db.prepare(sql).all()}; }, async run() { return {meta:{changes:Number(db.prepare(sql).run().changes)}}; }, bind(...args) { return {
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return {results:db.prepare(sql).all(...args)}; },
    async run() { return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}; }
  }; } }; }
}};
const realFetch = globalThis.fetch;
let sent = [];
globalThis.fetch = async (url, init) => { sent.push({url:String(url), init}); return new Response(JSON.stringify({ok:true}), {status:200}); };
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
  return {id:created.body.id,call:(path,extra={},admin=false)=>request(path,{...who,...extra},'POST',admin)};
}
const b64 = s => Buffer.from(s).toString('base64');

const owner=await pc('사장님'), shop=await pc('가 업체'), other=await pc('나 업체');
await owner.call('admin/sketch/operator',{},true);
let requestId;
// 관리자 준비가 끝난 뒤에 텔레그램 비밀값을 넣는다(넣으면 관리자 요청에 텔레그램 번호가 필요해진다).
env.TELEGRAM_BOT_TOKEN='t'; env.TELEGRAM_CHAT_ID='c';

await test('a customer sends a request with files; the owner is told by Telegram with the company name', async()=>{
  sent=[];
  const result=await shop.call('repair/request',{category:'도면 불러오기',message:'이 DWG를 열면 원이 빠집니다.',appVersion:'1.0.339',
    files:[{name:'C:\\고객\\부품.dwg',data:b64('DWG-BYTES')},{name:'작업.ws',data:b64('WS')}]});
  assert.equal(result.status,200, JSON.stringify(result.body));
  requestId=result.body.id;
  const telegram=sent.find(s=>s.url.includes('api.telegram.org'));
  assert.ok(telegram, 'the owner is notified');
  const text=JSON.parse(telegram.init.body).text;
  assert.match(text,/가 업체/); assert.match(text,/도면 불러오기/); assert.match(text,/부품\.dwg/);
  assert.match(text,/이 DWG를 열면 원이 빠집니다\./, 'the message itself is in the notification');
  assert.ok(!sent.some(s=>s.url.includes('anthropic')), 'no AI call without a server key');
});
await test('file names lose folders and unsafe characters', async()=>{
  assert.equal(safeFileName('C:\\a\\b<1>.dwg'),'b_1_.dwg');
  assert.equal(safeFileName('../../x.ws'),'x.ws');
  assert.equal(safeFileName(''),'file');
});
await test('requests need an activation, a category and a message, and are limited per day', async()=>{
  assert.equal((await request('repair/request',{category:'a',message:'b',activationToken:'x',deviceId:'y'})).status,403);
  assert.equal((await shop.call('repair/request',{category:'',message:'b'})).status,400);
  assert.equal((await shop.call('repair/request',{category:'a',message:'b',files:[{name:'x',data:'!!'}]})).status,400);
  assert.equal((await shop.call('repair/request',{category:'a',message:'b',files:Array(6).fill({name:'x',data:''})})).status,400);
  assert.equal((await shop.call('repair/request',{category:'기타',message:'둘째'})).status,200);
  assert.equal((await shop.call('repair/request',{category:'기타',message:'셋째'})).status,200);
  assert.equal((await shop.call('repair/request',{category:'기타',message:'넷째'})).status,429);
});
await test('only the owner PC lists requests and downloads files; customers cannot', async()=>{
  assert.equal((await shop.call('repair/queue')).status,403);
  assert.equal((await shop.call('repair/file',{id:requestId,index:0})).status,403);
  const queue=await owner.call('repair/queue');
  assert.equal(queue.status,200);
  const item=queue.body.requests.find(r=>r.id===requestId);
  assert.equal(item.customer,'가 업체'); assert.equal(item.deviceLabel,'LASER-PC'); assert.equal(item.appVersion,'1.0.339');
  assert.deepEqual(item.files.map(f=>f.name),['부품.dwg','작업.ws']); assert.equal(item.files[0].bytes,9);
  const file=await owner.call('repair/file',{id:requestId,index:0});
  assert.equal(Buffer.from(file.body.data,'base64').toString(),'DWG-BYTES');
  assert.equal(file.body.name,'부품.dwg');
});
await test('receiving deletes the files on the server; done needs a version; the company sees it and marks it seen', async()=>{
  assert.equal((await owner.call('repair/update',{id:requestId,status:'received'})).status,200);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM repair_request_chunks WHERE request_id=?').get(requestId).n),0);
  assert.equal((await owner.call('repair/file',{id:requestId,index:0})).status,410);
  assert.equal((await owner.call('repair/update',{id:requestId,status:'received'})).status,409, 'already received');
  assert.equal((await owner.call('repair/update',{id:requestId,status:'approved'})).status,200);
  assert.equal((await owner.call('repair/update',{id:requestId,status:'done'})).status,400, 'version required');
  assert.equal((await shop.call('repair/update',{id:requestId,status:'done',version:'1.0.340'})).status,403, 'a customer cannot close it');
  assert.equal((await owner.call('repair/update',{id:requestId,status:'done',version:'1.0.340',note:'원이 빠지지 않게 고쳤습니다.'})).status,200);
  const status=await shop.call('repair/status');
  const mine=status.body.requests.find(r=>r.id===requestId);
  assert.deepEqual([mine.status,mine.version,mine.note,mine.seen],['done','1.0.340','원이 빠지지 않게 고쳤습니다.',false]);
  assert.ok(!(await other.call('repair/status')).body.requests.some(r=>r.id===requestId), 'another company cannot see it');
  await other.call('repair/seen',{id:requestId});
  assert.equal((await shop.call('repair/status')).body.requests.find(r=>r.id===requestId).seen,false, 'another company cannot mark it');
  await shop.call('repair/seen',{id:requestId});
  assert.equal((await shop.call('repair/status')).body.requests.find(r=>r.id===requestId).seen,true);
  assert.ok(!(await owner.call('repair/queue')).body.requests.some(r=>r.id===requestId), 'finished requests leave the queue');
});
await test('with a server AI key, a long message gets a short summary; a failed AI call still sends the request', async()=>{
  env.ANTHROPIC_API_KEY='test-ai-key'; env.REPAIR_DAILY_LIMIT='10';
  globalThis.fetch = async (url, init) => { sent.push({url:String(url), init});
    return String(url).includes('anthropic') ? new Response(JSON.stringify({content:[{type:'text',text:'원 누락 정리'}]}),{status:200}) : new Response('{}',{status:200}); };
  const long='배열하고 NC를 출력하면 '.repeat(20);
  const result=await other.call('repair/request',{category:'NC 출력',message:long});
  assert.equal(result.status,200);
  assert.equal(db.prepare('SELECT summary FROM repair_requests WHERE id=?').get(result.body.id).summary,'원 누락 정리');
  globalThis.fetch = async (url) => { if (String(url).includes('anthropic')) throw new Error('down'); return new Response('{}',{status:200}); };
  const second=await other.call('repair/request',{category:'NC 출력',message:long});
  assert.equal(second.status,200);
  assert.equal(db.prepare('SELECT summary FROM repair_requests WHERE id=?').get(second.body.id).summary,null);
  delete env.ANTHROPIC_API_KEY;
});
globalThis.fetch = realFetch;
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1); }
