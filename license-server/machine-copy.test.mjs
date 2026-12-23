// 기계 복사 승인 (2026-12-04 사장님 지시): 관리자가 승인하면 1시간 동안 그 업체의 PC는 비밀번호 없이 기계 설정을 받는다.
// 메모리 SQLite와 실제 Worker 경로를 쓰고, 지어낸 자료만 쓴다.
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
  const created=await request('admin/licenses',{customerName:name,maxDevices:2});
  const activated=await request('activate',{licenseKey:created.body.licenseKey,deviceId,sessionId:created.body.id+deviceId,protocolVersion:2});
  assert.equal(activated.status,200);
  return {id:created.body.id, licenseKey:created.body.licenseKey, deviceId, token:activated.body.activationToken,
    ask:(token=activated.body.activationToken, device=deviceId)=>request('machine-copy',{activationToken:token,deviceId:device},'POST',false)};
}
const audits=(id,action)=>Number(db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE license_id=? AND action=?').get(id,action).n);

await test('without approval the PC must still enter the password',async()=>{
  const c=await customer('미승인');
  const r=await c.ask(); assert.equal(r.status,200); assert.equal(r.body.approved,false);
  assert.equal(audits(c.id,'machine_copy_used'),0);
});
await test('approval lets every PC of that customer copy for one hour and is logged',async()=>{
  const c=await customer('승인');
  const before=Date.now();
  const a=await request(`admin/licenses/${c.id}/machine-copy`,{approve:true});
  assert.equal(a.status,200);
  const until=new Date(a.body.approvedUntil).getTime();
  assert.ok(until-before>=3_600_000-5_000 && until-before<=3_600_000+5_000,'one hour');
  const r=await c.ask(); assert.equal(r.body.approved,true); assert.equal(r.body.approvedUntil,a.body.approvedUntil);
  const second=await request('activate',{licenseKey:c.licenseKey,deviceId:'pc2',sessionId:c.id+'pc2',protocolVersion:2});
  assert.equal((await c.ask(second.body.activationToken,'pc2')).body.approved,true);
  assert.equal(audits(c.id,'approve_machine_copy'),1); assert.equal(audits(c.id,'machine_copy_used'),2);
  const list=await request('admin/licenses',null,'GET');
  assert.equal(list.body.licenses.find(x=>x.id===c.id).machine_copy_until,a.body.approvedUntil);
});
await test('approval does not leak to another customer',async()=>{
  const a=await customer('A'); const b=await customer('B');
  await request(`admin/licenses/${a.id}/machine-copy`,{approve:true});
  assert.equal((await b.ask()).body.approved,false);
});
await test('approval ends after one hour',async()=>{
  const c=await customer('만료');
  await request(`admin/licenses/${c.id}/machine-copy`,{approve:true});
  db.prepare('UPDATE machine_copy_approvals SET approved_until=? WHERE license_id=?').run(new Date(Date.now()-1000).toISOString(),c.id);
  assert.equal((await c.ask()).body.approved,false);
});
await test('administrator can cancel an approval',async()=>{
  const c=await customer('취소');
  await request(`admin/licenses/${c.id}/machine-copy`,{approve:true});
  const r=await request(`admin/licenses/${c.id}/machine-copy`,{approve:false});
  assert.equal(r.status,200); assert.equal(r.body.approvedUntil,null);
  assert.equal((await c.ask()).body.approved,false);
  assert.equal(audits(c.id,'cancel_machine_copy'),1);
});
await test('approving needs the administrator',async()=>{
  const c=await customer('관리자만');
  const r=await request(`admin/licenses/${c.id}/machine-copy`,{approve:true},'POST',false);
  assert.equal(r.status,401);
  assert.equal((await c.ask()).body.approved,false);
});
await test('revoked, stopped or foreign PCs are refused',async()=>{
  const c=await customer('거부');
  await request(`admin/licenses/${c.id}/machine-copy`,{approve:true});
  assert.equal((await c.ask(c.token,'other-pc')).status,403,'device id must match the activation');
  assert.equal((await c.ask('not-a-token')).status,403);
  await request(`admin/licenses/${c.id}/status`,{enabled:false});
  assert.equal((await c.ask()).status,403,'stopped license');
});
await test('unknown license and bad body are rejected',async()=>{
  assert.equal((await request('admin/licenses/nope/machine-copy',{approve:true})).status,404);
  const c=await customer('형식');
  assert.equal((await request(`admin/licenses/${c.id}/machine-copy`,{approve:'yes'})).status,400);
});
await test('deleting a license removes its approval',async()=>{
  const c=await customer('삭제');
  await request(`admin/licenses/${c.id}/machine-copy`,{approve:true});
  assert.equal((await request(`admin/licenses/${c.id}`,null,'DELETE')).status,200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM machine_copy_approvals WHERE license_id=?').get(c.id).n,0);
});
if (failures.length) { console.error(`FAIL ${failures.length} machine-copy case(s)`); process.exit(1); }
console.log('PASS machine copy approval');
