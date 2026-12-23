// 도면전개 학습 사례. 실제 SQLite와 실제 Worker 경로를 쓴다. 지어낸 자료만 쓴다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0015-device-key.sql', import.meta.url), 'utf8'));
for (const name of ['0004-concurrent-sessions', '0013-session-heartbeat', '0005-admin-second-factor', '0006-assistant-log', '0007-machine-copy-approval', '0008-sketch-reads', '0009-sketch-queue', '0014-section-queue', '0010-repair-requests', '0011-unfold-cases'])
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
  return {id:created.body.id,call:(path,extra={},admin=false)=>request(path,{...who,...extra},'POST',admin)};
}
const sample=(id,outcome='corrected')=>({id,time:'2026-12-07T10:00:00+09:00',appVersion:'1.0.346',outcome,changes:['thickness','input:F2'],error:null,
  engine:{DrawingKind:1,Thickness:'2',Source:[{$curve:'line',Start:{X:0,Y:0},End:{X:100,Y:0}}]},final:{DrawingKind:1,Thickness:'1.6',Source:[]}});

const owner=await pc('사장님'), shop=await pc('가 업체');
await owner.call('admin/sketch/operator',{},true);

await test('any activated PC sends a case without consent; sending the same case twice keeps one', async()=>{
  const first=await shop.call('unfold/case',{case:sample('a1')});
  assert.equal(first.status,200, JSON.stringify(first.body));
  const again=await shop.call('unfold/case',{case:sample('a1')});
  assert.equal(again.status,200); assert.equal(again.body.duplicate,true);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM unfold_cases').get().n),1);
  const row=db.prepare('SELECT outcome, changes, app_version FROM unfold_cases').get();
  assert.equal(row.outcome,'corrected'); assert.deepEqual(JSON.parse(row.changes),['thickness','input:F2']); assert.equal(row.app_version,'1.0.346');
});
await test('cases need an activation and a known shape', async()=>{
  assert.equal((await request('unfold/case',{activationToken:'x',deviceId:'y',case:sample('b1')})).status,403);
  assert.equal((await shop.call('unfold/case',{case:null})).status,400);
  assert.equal((await shop.call('unfold/case',{case:{...sample('b2'),outcome:'guess'}})).status,400);
  assert.equal((await shop.call('unfold/case',{case:{...sample('b3'),engine:null}})).status,400);
  assert.equal((await shop.call('unfold/case',{case:{...sample('b4'),changes:[1]}})).status,400);
});
await test('a case that is too large is refused with 413 (the PC then drops it)', async()=>{
  const big=sample('c1'); big.engine.Source=Array(30000).fill({$curve:'line',Start:{X:123.456,Y:789.012},End:{X:345.678,Y:901.234}});
  assert.equal((await shop.call('unfold/case',{case:big})).status,413);
});
await test('only the owner PC collects; collecting clears the heavy part and keeps a summary row', async()=>{
  await shop.call('unfold/case',{case:sample('d1','failed')});
  assert.equal((await shop.call('unfold/collect')).status,403);
  assert.equal((await shop.call('unfold/collected',{ids:['x']})).status,403);
  const collected=await owner.call('unfold/collect');
  assert.equal(collected.status,200, JSON.stringify(collected.body));
  assert.equal(collected.body.cases.length,2);
  const item=collected.body.cases[0];
  assert.equal(item.customer,'가 업체'); assert.equal(item.deviceLabel,'LASER-PC'); assert.match(item.id,/^[0-9a-f]{64}$/);
  assert.equal(item.case.engine.Source[0].$curve,'line');
  const done=await owner.call('unfold/collected',{ids:collected.body.cases.map(c=>c.id)});
  assert.equal(done.body.updated,2);
  assert.equal((await owner.call('unfold/collect')).body.cases.length,0);
  const rows=db.prepare('SELECT case_json, bytes, collected_at FROM unfold_cases').all();
  assert.ok(rows.every(r=>r.case_json==='' && r.bytes>0 && r.collected_at));
});
await test('a PC is limited per day', async()=>{
  db.prepare('DELETE FROM unfold_cases').run();
  const at=new Date().toISOString(), activation=db.prepare("SELECT a.id, a.license_id FROM activations a JOIN licenses l ON l.id=a.license_id WHERE l.customer_name='가 업체'").get();
  const insert=db.prepare("INSERT INTO unfold_cases (id, license_id, activation_id, outcome, changes, case_json, bytes, received_at) VALUES (?, ?, ?, 'corrected', '[]', '', 0, ?)");
  for (let i=0;i<300;i++) insert.run('limit'+i, activation.license_id, activation.id, at);
  const refused=await shop.call('unfold/case',{case:sample('e1')});
  assert.equal(refused.status,429);
});
await test('when uncollected cases fill the space, new cases wait on the PC (429)', async()=>{
  db.prepare('DELETE FROM unfold_cases').run();
  const activation=db.prepare("SELECT a.id, a.license_id FROM activations a JOIN licenses l ON l.id=a.license_id WHERE l.customer_name='사장님'").get();
  db.prepare("INSERT INTO unfold_cases (id, license_id, activation_id, outcome, changes, case_json, bytes, received_at) VALUES ('full', ?, ?, 'corrected', '[]', 'x', 150000000, ?)")
    .run(activation.license_id, activation.id, new Date().toISOString());
  assert.equal((await shop.call('unfold/case',{case:sample('f1')})).status,429);
  db.prepare("UPDATE unfold_cases SET collected_at = ? WHERE id='full'").run(new Date().toISOString());
  assert.equal((await shop.call('unfold/case',{case:sample('f1')})).status,200);
});
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1); }
console.log('all passed');
