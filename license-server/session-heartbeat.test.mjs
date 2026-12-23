// 주기 확인(heartbeat)과 자동 만료. Real SQLite constraints and production worker routes; synthetic data only.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0015-device-key.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0004-concurrent-sessions.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0013-session-heartbeat.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0005-admin-second-factor.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0007-machine-copy-approval.sql', import.meta.url), 'utf8'));
db.exec('ALTER TABLE licenses ADD COLUMN key_value TEXT; CREATE TABLE admin_credentials(id INTEGER PRIMARY KEY, key_hash TEXT, bootstrap_hash TEXT)');
const env = { ADMIN_API_KEY:'isolated-test-only', DB:{
  prepare(sql) { return { async all() { return {results:db.prepare(sql).all()}; }, bind(...args) { return {
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return {results:db.prepare(sql).all(...args)}; },
    async run() { return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}; }
  }; } }; }
}};
async function request(path, body, method='POST') {
  const response = await worker.fetch(new Request('https://example.test/v1/'+path, {
    method, headers:{'content-type':'application/json','x-admin-key':env.ADMIN_API_KEY},
    ...(method==='GET'?{}:{body:JSON.stringify(body)})
  }), env);
  return {status:response.status,body:await response.json()};
}
const failures=[];
async function test(name, action) { try { await action(); console.log('PASS '+name); } catch(e) { failures.push(name); console.error('FAIL '+name+': '+e.message); } }
async function fixture(maxDevices) {
  const created=await request('admin/licenses',{customerName:'synthetic',maxDevices});
  assert.equal(created.status,201); const {id,licenseKey}=created.body;
  const payload=(deviceId,activationToken,sessionId,purpose='startup')=>({deviceId,activationToken,sessionId:id+sessionId,protocolVersion:2,purpose});
  const f={id,licenseKey,
    activate:(deviceId,sessionId=deviceId,heartbeat=true)=>request('activate',{licenseKey,deviceId,sessionId:id+sessionId,protocolVersion:2,heartbeat}),
    check:(deviceId,activationToken,sessionId=deviceId,purpose='nc-export')=>request('check',payload(deviceId,activationToken,sessionId,purpose)),
    release:(deviceId,activationToken,sessionId=deviceId)=>request('release',payload(deviceId,activationToken,sessionId)),
    active:()=>Number(db.prepare('SELECT COUNT(DISTINCT a.id) AS n FROM activations a JOIN license_sessions s ON s.activation_id=a.id WHERE a.license_id=? AND a.revoked_at IS NULL AND s.released_at IS NULL').get(id).n)};
  // 이 업체의 세션이 마지막으로 확인된 때를 minutes분 전으로 돌린다(시간이 흐른 것처럼).
  f.silent=minutes=>db.prepare('UPDATE license_sessions SET last_seen_at=? WHERE last_seen_at IS NOT NULL AND activation_id IN (SELECT id FROM activations WHERE license_id=?)')
    .run(new Date(Date.now()-minutes*60_000).toISOString(),id);
  f.listed=async()=>(await request('admin/licenses',null,'GET')).body.licenses.find(x=>x.id===id).active_devices;
  return f;
}
await test('crashed PC frees its slot after three missed heartbeats',async()=>{
  const f=await fixture(1);const a=await f.activate('a');assert.equal(a.body.heartbeatSeconds,300);
  f.silent(14);assert.equal((await f.activate('b')).status,409);assert.equal(await f.listed(),1);
  f.silent(16);assert.equal(await f.listed(),0);
  assert.equal((await request('admin/licenses/'+f.id+'/sessions',null,'GET')).body.sessions.length,0);
  assert.equal((await f.activate('b')).status,200);assert.equal(f.active(),1);
});
await test('heartbeat keeps the slot',async()=>{
  const f=await fixture(1);const a=await f.activate('a');const t=a.body.activationToken;
  f.silent(14);assert.equal((await f.check('a',t,'a','heartbeat')).status,200);
  f.silent(14);assert.equal((await f.check('a',t,'a','heartbeat')).status,200);
  assert.equal((await f.activate('b')).status,409);
});
await test('crash before the first heartbeat still expires',async()=>{
  const f=await fixture(1);await f.activate('a');f.silent(16);
  assert.equal((await f.activate('b')).status,200);
});
await test('expired session revives while the slot is free: heartbeat or NC export',async()=>{
  for(const purpose of ['heartbeat','nc-export']) {
    const f=await fixture(1);const a=await f.activate('a');const t=a.body.activationToken;
    f.silent(60);assert.equal(await f.listed(),0);
    assert.equal((await f.check('a',t,'a',purpose)).status,200);assert.equal(f.active(),1);
    assert.equal((await f.activate('b')).status,409);
    assert.equal((await f.check('a',t)).status,200);
  }
});
await test('expired session with the slot taken: NC refused until the other PC exits',async()=>{
  const f=await fixture(1);const a=await f.activate('a');const t=a.body.activationToken;
  f.silent(60);const b=await f.activate('b');assert.equal(b.status,200);
  for(const purpose of ['heartbeat','nc-export']) {
    const r=await f.check('a',t,'a',purpose);assert.equal(r.status,403);assert.equal(r.body.code,'session_released');
  }
  assert.equal(f.active(),1);
  await f.release('b',b.body.activationToken);
  assert.equal((await f.check('a',t,'a','heartbeat')).status,200);
  assert.equal((await f.check('a',t)).status,200);
  assert.equal((await f.activate('b','b2')).status,409);
});
await test('second process on the same PC keeps an expired sibling revivable',async()=>{
  const f=await fixture(1);const a=await f.activate('a','p1');const t=a.body.activationToken;
  f.silent(60);assert.equal((await request('check',{deviceId:'a',activationToken:t,sessionId:f.id+'p2',protocolVersion:2,purpose:'startup',heartbeat:true})).status,200);
  assert.equal((await f.check('a',t,'p1','heartbeat')).status,200);assert.equal(f.active(),1);
});
await test('normal exit and administrator release are never revived',async()=>{
  const f=await fixture(1);const a=await f.activate('a');const t=a.body.activationToken;
  f.silent(60);assert.equal(await f.listed(),0);
  await f.release('a',t);
  assert.equal((await f.check('a',t,'a','heartbeat')).status,403);assert.equal((await f.check('a',t)).status,403);
  const g=await fixture(1);const c=await g.activate('c');
  const id=(await request('admin/licenses/'+g.id+'/sessions',null,'GET')).body.sessions[0].activation_id;
  await request('admin/licenses/'+g.id+'/release-device',{activationId:id});
  assert.equal((await g.check('c',c.body.activationToken,'c','heartbeat')).status,403);assert.equal(g.active(),0);
});
await test('old program without heartbeat never expires',async()=>{
  const f=await fixture(1);const a=await f.activate('a','a',false);const t=a.body.activationToken;
  db.prepare('UPDATE license_sessions SET created_at=? WHERE activation_id IN (SELECT id FROM activations WHERE license_id=?)').run('2000-01-01T00:00:00Z',f.id);
  f.silent(600);assert.equal((await f.check('a',t)).status,200);
  assert.equal(await f.listed(),1);assert.equal((await f.activate('b')).status,409);
  assert.equal(db.prepare('SELECT last_seen_at FROM license_sessions WHERE activation_id IN (SELECT id FROM activations WHERE license_id=?)').get(f.id).last_seen_at,null);
});
await test('lowering the quota ignores expired PCs',async()=>{
  const f=await fixture(2);await f.activate('a');await f.activate('b');f.silent(60);
  assert.equal((await request('admin/licenses/'+f.id+'/update',{maxDevices:1})).status,200);
});
await test('interval comes from SESSION_HEARTBEAT_SECONDS; expiry is three intervals',async()=>{
  env.SESSION_HEARTBEAT_SECONDS='600';
  try {
    const f=await fixture(1);const a=await f.activate('a');assert.equal(a.body.heartbeatSeconds,600);
    f.silent(29);assert.equal((await f.activate('b')).status,409);
    f.silent(31);assert.equal((await f.activate('b')).status,200);
  } finally { delete env.SESSION_HEARTBEAT_SECONDS; }
});
db.close();if(failures.length){console.error(failures.length+' scenarios failed');process.exitCode=1;}
