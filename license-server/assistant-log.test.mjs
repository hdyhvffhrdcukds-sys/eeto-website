// 조수 기록 받기·보기. 실제 SQLite와 실제 Worker 경로를 쓰고, 지어낸 자료만 쓴다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0015-device-key.sql', import.meta.url), 'utf8'));
for (const name of ['0004-concurrent-sessions', '0013-session-heartbeat', '0005-admin-second-factor', '0006-assistant-log', '0007-machine-copy-approval'])
  db.exec(readFileSync(new URL(`./migrations/${name}.sql`, import.meta.url), 'utf8'));
db.exec('ALTER TABLE licenses ADD COLUMN key_value TEXT; CREATE TABLE admin_credentials(id INTEGER PRIMARY KEY, key_hash TEXT, bootstrap_hash TEXT)');
const env = { ADMIN_API_KEY:'isolated-test-only', DB:{
  async batch(statements) { for (const statement of statements) await statement.run(); },
  prepare(sql) { return { async first() { return db.prepare(sql).get() ?? null; }, async all() { return {results:db.prepare(sql).all()}; }, bind(...args) { return {
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return {results:db.prepare(sql).all(...args)}; },
    async run() { return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}; }
  }; } }; }
}};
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
  return {id:created.body.id,deviceId,token:activated.body.activationToken,
    send:(entries,device=deviceId)=>request('assistant/log',{activationToken:activated.body.activationToken,deviceId:device,entries},'POST',false)};
}
const line=(id,sentence='제품끼리 5미리 띄워서 깔아줘',extra={})=>({id,sentence,result:'제품 간격 5 mm 적용 → 자동배열 실행',understood:true,executed:true,time:'2026-12-02 10:00:00',request:{gap:5,action:'auto_nest'},...extra});
const rows=()=>Number(db.prepare('SELECT COUNT(*) AS n FROM assistant_log').get().n);

await test('an activated PC stores its lines; the same line is stored once',async()=>{
  const a=await customer('가 업체');
  const first=await a.send([line('1'),line('2','판에 꽉 채워서 깔아줘',{understood:false,executed:false,result:'값이 없어 읽지 못했습니다.'})]);
  assert.deepEqual([first.status,first.body.accepted],[200,2]);
  const again=await a.send([line('1'),line('3')]);
  assert.deepEqual([again.status,again.body.accepted],[200,1]);
  assert.equal(rows(),3);
  const saved=db.prepare("SELECT * FROM assistant_log WHERE sentence LIKE '판에%'").get();
  assert.deepEqual([saved.understood,saved.executed,saved.license_id],[0,0,a.id]);
});
await test('the same line id from another customer is a different line',async()=>{
  const before=rows();const b=await customer('나 업체');
  assert.equal((await b.send([line('1')])).body.accepted,1);
  assert.equal(rows(),before+1);
});
await test('unknown token, wrong PC, stopped or revoked licenses cannot send',async()=>{
  const c=await customer('다 업체');const before=rows();
  assert.equal((await request('assistant/log',{activationToken:'nope',deviceId:'pc',entries:[line('1')]},'POST',false)).status,403);
  assert.equal((await c.send([line('1')],'other-pc')).status,403);
  await request(`admin/licenses/${c.id}/status`,{enabled:false});
  assert.equal((await c.send([line('1')])).status,403);
  await request(`admin/licenses/${c.id}/status`,{enabled:true});
  assert.equal((await c.send([line('1')])).status,200);
  assert.equal(rows(),before+1);
});
await test('malformed lines are skipped, bad batches are refused',async()=>{
  const d=await customer('라 업체');
  const mixed=await d.send([null,{id:'1'},{id:'2',sentence:'가'.repeat(201)},{sentence:'id 없음'},line('ok',' 앞뒤 공백 '),line('x'.repeat(129))]);
  assert.deepEqual([mixed.status,mixed.body.accepted],[200,1]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assistant_log WHERE sentence='앞뒤 공백'").get().n,1);
  assert.equal((await d.send([])).status,400);
  assert.equal((await d.send(Array.from({length:21},(_,i)=>line('m'+i)))).status,400);
  assert.equal((await request('assistant/log',{activationToken:d.token,deviceId:d.deviceId},'POST',false)).status,400);
  const huge=await d.send([line('big','큰 설정값',{request:{note:'x'.repeat(700)}})]);
  assert.equal(huge.body.accepted,1);
  assert.equal(db.prepare("SELECT request_json FROM assistant_log WHERE sentence='큰 설정값'").get().request_json,'{}');
});
await test('one PC cannot store more than the daily limit, and is told so without an error',async()=>{
  const e=await customer('마 업체');
  const activation=db.prepare('SELECT id FROM activations WHERE license_id=?').get(e.id).id;
  const insert=db.prepare("INSERT INTO assistant_log(id,license_id,activation_id,sentence,result,understood,executed,said_at,received_at) VALUES (?,?,?,'가','나',1,1,'',?)");
  for(let i=0;i<995;i++) insert.run('fill'+i,e.id,activation,new Date().toISOString());
  const partial=await e.send(Array.from({length:10},(_,i)=>line('p'+i)));
  assert.deepEqual([partial.status,partial.body.accepted],[200,5]);
  const full=await e.send([line('over')]);
  assert.deepEqual([full.status,full.body.accepted,full.body.limited],[200,0,true]);
  // 하루가 지난 줄은 한도에 세지 않는다.
  db.prepare('UPDATE assistant_log SET received_at=? WHERE activation_id=?').run('2020-01-01T00:00:00.000Z',activation);
  assert.equal((await e.send([line('next-day')])).body.accepted,1);
});
await test('sending lines neither takes nor needs a usage slot',async()=>{
  const f=await customer('바 업체');
  await request('release',{activationToken:f.token,deviceId:f.deviceId,sessionId:f.id+f.deviceId,protocolVersion:2},'POST',false);
  const sessions=()=>Number(db.prepare('SELECT COUNT(*) AS n FROM license_sessions s JOIN activations a ON a.id=s.activation_id WHERE a.license_id=? AND s.released_at IS NULL').get(f.id).n);
  assert.equal(sessions(),0);
  assert.equal((await f.send([line('1')])).status,200);
  assert.equal(sessions(),0);
});
await test('the admin list groups the same sentence and needs the admin key',async()=>{
  assert.equal((await request('admin/assistant',null,'GET',false)).status,401);
  const list=await request('admin/assistant',null,'GET');
  assert.equal(list.status,200);
  assert.equal(list.body.total,rows());
  const top=list.body.phrases.find(x=>x.sentence==='제품끼리 5미리 띄워서 깔아줘');
  assert.ok(top.count>=4&&top.customers>=3&&top.customer_names.includes('가 업체')&&top.customer_names.includes('나 업체'));
  assert.equal(JSON.parse(top.request_json).gap,5);
  for(let i=1;i<list.body.phrases.length;i++) assert.ok(list.body.phrases[i-1].count>=list.body.phrases[i].count);
});
await test('a deleted license keeps its lines for the phrase list',async()=>{
  const g=await customer('사 업체');await g.send([line('1','지워질 업체의 말')]);
  assert.equal((await request(`admin/licenses/${g.id}`,null,'DELETE')).status,200);
  const list=await request('admin/assistant',null,'GET');
  assert.equal(list.body.phrases.find(x=>x.sentence==='지워질 업체의 말').customer_names,'삭제된 라이선스');
});
if(failures.length){console.error(`${failures.length} failed`);process.exit(1)}
console.log('assistant log tests passed');
