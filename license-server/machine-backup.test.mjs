// 업체 기계 설정 백업. 실제 SQLite와 실제 Worker 경로를 쓴다. 지어낸 자료만 쓴다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import worker from './src/index.js';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0015-device-key.sql', import.meta.url), 'utf8'));
for (const name of ['0004-concurrent-sessions', '0013-session-heartbeat', '0005-admin-second-factor', '0006-assistant-log', '0007-machine-copy-approval', '0008-sketch-reads', '0009-sketch-queue', '0014-section-queue', '0010-repair-requests', '0011-unfold-cases', '0012-machine-backups'])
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
    ...(method==='GET'||method==='DELETE'?{}:{body:JSON.stringify(body)})
  }), env);
  return {status:response.status,body:await response.json()};
}
const failures=[];
async function test(name, action) { try { await action(); console.log('PASS '+name); } catch(e) { failures.push(name); console.error('FAIL '+name+': '+e.message); } }
async function pc(name, deviceId='pc', license=null) {
  license ??= (await request('admin/licenses',{customerName:name,maxDevices:2},'POST',true)).body;
  const activated=await request('activate',{licenseKey:license.licenseKey,deviceId,sessionId:license.id+deviceId,deviceLabel:'LASER-'+deviceId,protocolVersion:2});
  assert.equal(activated.status,200, JSON.stringify(activated.body));
  const who={activationToken:activated.body.activationToken,deviceId};
  return {id:license.id,license,call:(path,extra={})=>request(path,{...who,...extra})};
}
const file=(note,pad=0)=>JSON.stringify({Product:'MIRACLE',FormatVersion:2,Sections:{machines:{Machines:[{Name:'한스 801',Note:note}]}},Pad:'가'.repeat(pad)});
const send=(who,content,extra={})=>who.call('machine-backup',{appVersion:'1.0.348',machines:['한스 801'],bytes:Buffer.byteLength(content),data:gzipSync(content).toString('base64'),...extra});
const fileOf=async id=>{const r=await request('admin/machine-backups/'+id,null,'GET',true);return {...r,content:r.body.data?gunzipSync(Buffer.from(r.body.data,'base64')).toString('utf8'):null};};
const list=id=>request(`admin/licenses/${id}/machine-backups`,null,'GET',true);

const shop=await pc('해인금속'), other=await pc('나 업체');

await test('an activated PC uploads its settings; the administrator downloads the same file', async()=>{
  const content=file('첫 설정');
  const sent=await send(shop,content);
  assert.equal(sent.status,200, JSON.stringify(sent.body));
  const listed=await list(shop.id);
  assert.equal(listed.status,200); assert.equal(listed.body.backups.length,1);
  const row=listed.body.backups[0];
  assert.equal(row.deviceLabel,'LASER-pc'); assert.equal(row.appVersion,'1.0.348'); assert.equal(row.machines,'한스 801'); assert.equal(row.bytes,Buffer.byteLength(content));
  const got=await fileOf(row.id);
  assert.equal(got.status,200); assert.equal(got.content,content);
  assert.match(got.body.name,/^해인금속-LASER-pc-\d{8}-\d{4}\.set$/);
  assert.equal((await list(other.id)).body.backups.length,0);
});
await test('the same content is not stored twice; changed content is', async()=>{
  const again=await send(shop,file('첫 설정'));
  assert.equal(again.status,200); assert.equal(again.body.duplicate,true);
  assert.equal((await send(shop,file('둘째 설정'))).body.duplicate,undefined);
  assert.equal((await list(shop.id)).body.backups.length,2);
});
await test('a large file is split and comes back whole', async()=>{
  let seed=7; const noise=Array.from({length:900_000},()=>((seed=(seed*1103515245+12345)&0x7fffffff)%36).toString(36)).join('');
  const content=JSON.stringify({Product:'MIRACLE',Noise:noise});
  const sent=await send(shop,content);
  assert.equal(sent.status,200, JSON.stringify(sent.body));
  assert.ok(Number(db.prepare('SELECT COUNT(*) AS n FROM machine_backup_chunks WHERE backup_id = ?').get(sent.body.id).n)>=1);
  assert.equal((await fileOf(sent.body.id)).content,content);
});
await test('only the newest ten per PC are kept, with their pieces', async()=>{
  const second=await pc('해인금속','pc2',shop.license);
  for(let i=0;i<13;i++){ db.exec("UPDATE machine_backups SET created_at = datetime(created_at, '-2 days')"); assert.equal((await send(second,file('설정 '+i))).status,200); }
  const rows=(await list(shop.id)).body.backups;
  assert.equal(rows.filter(x=>x.deviceLabel==='LASER-pc2').length,10);
  assert.equal(rows.filter(x=>x.deviceLabel==='LASER-pc').length,3);   // 다른 PC의 백업은 건드리지 않는다
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM machine_backup_chunks WHERE backup_id NOT IN (SELECT id FROM machine_backups)').get().n),0);
  assert.equal((await fileOf(rows.find(x=>x.deviceLabel==='LASER-pc2').id)).content,file('설정 12'));
  // PC를 해제했다가 다시 등록해도 같은 PC다: 같은 내용은 다시 두지 않고, 예전 백업도 열 개 안에서 정리된다.
  db.exec("DELETE FROM license_sessions WHERE activation_id IN (SELECT id FROM activations WHERE device_label = 'LASER-pc2'); DELETE FROM activations WHERE device_label = 'LASER-pc2'");
  const back=await pc('해인금속','pc2',shop.license);
  assert.equal((await send(back,file('설정 12'))).body.duplicate,true);
  assert.equal((await send(back,file('설정 13'))).status,200);
  assert.equal((await list(shop.id)).body.backups.filter(x=>x.deviceLabel==='LASER-pc2').length,10);
});
await test('uploads need an activation and a gzip file; lists and files need the administrator', async()=>{
  assert.equal((await request('machine-backup',{activationToken:'x',deviceId:'y',bytes:5,data:gzipSync('hello').toString('base64')})).status,403);
  assert.equal((await other.call('machine-backup',{bytes:5,data:Buffer.from('not a gzip file at all, just text').toString('base64')})).status,400);
  assert.equal((await other.call('machine-backup',{bytes:0,data:gzipSync('hello').toString('base64')})).status,400);
  assert.equal((await other.call('machine-backup',{bytes:5,data:'H4sI'+'A'.repeat(5_000_000)})).status,413);
  assert.equal((await request(`admin/licenses/${shop.id}/machine-backups`,null,'GET')).status,401);
  const id=(await list(shop.id)).body.backups[0].id;
  assert.equal((await request('admin/machine-backups/'+id,null,'GET')).status,401);
  assert.equal((await request('admin/machine-backups/none',null,'GET',true)).status,404);
});
await send(other,file('나 업체 설정'));
await test('deleting the customer keeps its backups; they stay listed and downloadable', async()=>{
  assert.equal((await request('admin/licenses/'+other.id,null,'DELETE',true)).status,200);
  const kept=(await request('admin/machine-backups',null,'GET',true)).body.backups;
  assert.equal(kept.length,1); assert.equal(kept[0].customer,'나 업체');
  const got=await fileOf(kept[0].id);
  assert.equal(got.content,file('나 업체 설정')); assert.match(got.body.name,/^나 업체-/);
  assert.equal((await request('admin/machine-backups',null,'GET')).status,401);
  assert.ok((await list(shop.id)).body.backups.length>0);
});
if(failures.length){ console.error(failures.length+' failed'); process.exit(1); }
console.log('machine-backup: all passed');
