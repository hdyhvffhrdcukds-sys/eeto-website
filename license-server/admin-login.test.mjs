// 관리자 2단계 인증(텔레그램 번호), 접속표, 잠금, 접속지 제한, 접속 기록. 메모리 SQLite와 실제 서버 경로를 쓰고, 텔레그램은 가짜로 받는다.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './src/index.js';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
db.exec(readFileSync(new URL('./migrations/0015-device-key.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0004-concurrent-sessions.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0013-session-heartbeat.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0005-admin-second-factor.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0007-machine-copy-approval.sql', import.meta.url), 'utf8'));
  db.exec('ALTER TABLE licenses ADD COLUMN key_value TEXT; CREATE TABLE admin_credentials(id INTEGER PRIMARY KEY, key_hash TEXT, bootstrap_hash TEXT, updated_at TEXT)');
  return db;
}
function environment(db, extra = {}) {
  return { ADMIN_API_KEY: 'isolated-admin-password-1', ...extra, DB: { prepare(sql) { return {
    async all() { return { results: db.prepare(sql).all() }; },
    bind(...args) { return {
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async all() { return { results: db.prepare(sql).all(...args) }; },
      async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; }
    }; } }; } } };
}
async function call(env, path, { method = 'GET', key, session, body, ip = '203.0.113.7' } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': ip };
  if (key) headers['x-admin-key'] = key;
  if (session) headers['x-admin-session'] = session;
  const response = await worker.fetch(new Request('https://license.test' + path, { method, headers, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) }), env);
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, body: data, headers: response.headers };
}
// 텔레그램으로 나가는 요청을 가로채 번호를 읽는다.
const telegram = { sent: [], ok: true };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://api.telegram.org/')) return realFetch(url, options);
  telegram.sent.push({ url: String(url), body: JSON.parse(options.body) });
  return new Response(JSON.stringify({ ok: telegram.ok }), { status: telegram.ok ? 200 : 500 });
};
const lastCode = () => /번호: (\d{6})/.exec(telegram.sent.at(-1).body.text)[1];
const failures = [];
async function test(name, action) { try { await action(); console.log('PASS ' + name); } catch (e) { failures.push(name); console.error('FAIL ' + name + ': ' + e.message); } }
const PASSWORD = 'isolated-admin-password-1';
const TELEGRAM = { TELEGRAM_BOT_TOKEN: '000000:TEST-ONLY', TELEGRAM_CHAT_ID: '42' };

await test('텔레그램 설정 전: 비밀번호만으로 열리고(전과 같음), 틀린 비밀번호는 거부', async () => {
  const env = environment(database());
  assert.equal((await call(env, '/v1/admin/licenses', { key: 'wrong' })).status, 401);
  const login = await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD });
  assert.equal(login.status, 200); assert.equal(login.body.secondFactor, false);
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD })).status, 200);
});

await test('텔레그램 설정 뒤: 비밀번호만으로는 열리지 않고, 번호까지 맞아야 접속표를 받음', async () => {
  const db = database(); const env = environment(db, TELEGRAM); telegram.sent.length = 0;
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD })).body.code, 'admin_session_required');
  assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: 'wrong' })).status, 401);
  assert.equal(telegram.sent.length, 0, '틀린 비밀번호에는 번호를 보내지 않음');
  const login = await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD });
  assert.equal(login.status, 200); assert.equal(login.body.secondFactor, true);
  assert.equal(telegram.sent.length, 1);
  assert.ok(telegram.sent[0].url.includes('/bot000000:TEST-ONLY/sendMessage')); assert.equal(telegram.sent[0].body.chat_id, '42');
  assert.ok(telegram.sent[0].body.text.includes('203.0.113.7'), '번호와 함께 접속한 곳을 알림');
  const code = lastCode();
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  assert.equal((await call(env, '/v1/admin/login/verify', { method: 'POST', key: PASSWORD, body: { challengeId: login.body.challengeId, code: wrong } })).body.code, 'code_mismatch');
  assert.equal((await call(env, '/v1/admin/login/verify', { method: 'POST', key: 'wrong', body: { challengeId: login.body.challengeId, code } })).status, 401, '번호 단계에서도 비밀번호가 맞아야 함');
  const verified = await call(env, '/v1/admin/login/verify', { method: 'POST', key: PASSWORD, body: { challengeId: login.body.challengeId, code } });
  assert.equal(verified.status, 200); const session = verified.body.session; assert.ok(session.length >= 40);
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD, session })).status, 200);
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD })).status, 401, '접속표 없이는 거부');
  assert.equal((await call(env, '/v1/admin/licenses', { key: 'wrong', session })).status, 401, '접속표만으로는 거부');
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD, session: 'forged' })).body.code, 'admin_session_expired');
  assert.equal((await call(env, '/v1/admin/login/verify', { method: 'POST', key: PASSWORD, body: { challengeId: login.body.challengeId, code } })).body.code, 'code_expired', '쓴 번호는 다시 못 씀');
  // 번호와 접속표는 그대로 저장하지 않는다.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_login_challenges WHERE code_hash = ?').get(code).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_sessions WHERE token_hash = ?').get(session).n, 0);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM admin_access_log').all()).includes(code));
  // 라이선스 발급은 접속표가 있어야 하고, 기록에 남는다.
  const created = await call(env, '/v1/admin/licenses', { method: 'POST', key: PASSWORD, session, body: { customerName: '시험 고객', maxDevices: 1 } });
  assert.equal(created.status, 201);
  assert.equal((await call(env, '/v1/admin/licenses', { method: 'POST', key: PASSWORD, body: { customerName: '몰래', maxDevices: 1 } })).status, 401);
  const log = await call(env, '/v1/admin/log', { key: PASSWORD, session });
  assert.equal(log.status, 200);
  assert.ok(log.body.access.some(x => x.action === 'login' && x.ip === '203.0.113.7'));
  assert.ok(log.body.access.some(x => x.action === 'password_failed'));
  assert.ok(log.body.access.some(x => x.action === 'request' && x.detail === 'POST /v1/admin/licenses'));
  assert.ok(log.body.changes.some(x => x.action === 'create_license' && x.customer_name === '시험 고객'));
  // 로그아웃하면 접속표는 끝난다.
  assert.equal((await call(env, '/v1/admin/logout', { method: 'POST', key: PASSWORD, session })).status, 200);
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD, session })).body.code, 'admin_session_expired');
});

async function signIn(env, ip = '203.0.113.7') {
  const login = await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD, ip });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const verified = await call(env, '/v1/admin/login/verify', { method: 'POST', key: PASSWORD, ip, body: { challengeId: login.body.challengeId, code: lastCode() } });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body.session;
}

await test('접속표는 15분 동안 쓰지 않거나 8시간이 지나면 끝남', async () => {
  const db = database(); const env = environment(db, TELEGRAM);
  const session = await signIn(env);
  db.prepare('UPDATE admin_sessions SET last_seen_at = ?').run(new Date(Date.now() - 16 * 60_000).toISOString());
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD, session })).body.code, 'admin_session_expired');
  db.exec('DELETE FROM admin_login_challenges');
  const second = await signIn(env);
  db.prepare('UPDATE admin_sessions SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD, session: second })).body.code, 'admin_session_expired');
});

await test('번호는 5분이 지나거나 다섯 번 틀리면 못 씀', async () => {
  const db = database(); const env = environment(db, TELEGRAM);
  const login = await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD });
  const code = lastCode();
  db.prepare('UPDATE admin_login_challenges SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await call(env, '/v1/admin/login/verify', { method: 'POST', key: PASSWORD, body: { challengeId: login.body.challengeId, code } })).body.code, 'code_expired');
  db.exec('DELETE FROM admin_login_challenges; DELETE FROM admin_login_attempts');
  const again = await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD });
  const right = lastCode(); const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, '0');
  for (let i = 0; i < 5; i++) { await call(env, '/v1/admin/login/verify', { method: 'POST', key: PASSWORD, ip: '198.51.100.' + i, body: { challengeId: again.body.challengeId, code: wrong } }); }
  assert.equal((await call(env, '/v1/admin/login/verify', { method: 'POST', key: PASSWORD, ip: '198.51.100.99', body: { challengeId: again.body.challengeId, code: right } })).body.code, 'code_expired', '다섯 번 틀린 뒤에는 맞는 번호도 거부');
});

await test('번호를 못 보내면 접속을 열지 않고, 번호 요청은 1분에 세 번까지', async () => {
  const db = database(); const env = environment(db, TELEGRAM);
  telegram.ok = false;
  const failed = await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD });
  telegram.ok = true;
  assert.equal(failed.status, 502); assert.equal(failed.body.code, 'telegram_failed');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_login_challenges').get().n, 0);
  for (let i = 0; i < 3; i++) assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD })).status, 200);
  assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD })).body.code, 'too_many_codes');
});

await test('한 번 번호로 로그인했으면, 텔레그램 설정이 빠져도 비밀번호만으로는 열리지 않음', async () => {
  const db = database(); const env = environment(db, TELEGRAM);
  await signIn(env);
  const stripped = environment(db);
  assert.equal((await call(stripped, '/v1/admin/licenses', { key: PASSWORD })).body.code, 'admin_session_required');
  assert.equal((await call(stripped, '/v1/admin/login', { method: 'POST', key: PASSWORD })).body.code, 'second_factor_unavailable');
});

await test('비밀번호를 다섯 번 틀리면 그 접속지를 잠그고, 다른 접속지는 그대로', async () => {
  const db = database(); const env = environment(db);
  for (let i = 0; i < 4; i++) assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: 'wrong', ip: '192.0.2.1' })).status, 401);
  assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD, ip: '192.0.2.1' })).status, 200, '네 번까지는 잠기지 않고, 맞으면 횟수가 지워짐');
  for (let i = 0; i < 5; i++) assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: 'wrong', ip: '192.0.2.1' })).status, 401);
  const blocked = await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD, ip: '192.0.2.1' });
  assert.equal(blocked.status, 429); assert.equal(blocked.body.code, 'admin_blocked');
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD, ip: '192.0.2.1' })).status, 429, '잠긴 동안에는 맞는 비밀번호도 거부');
  assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD, ip: '192.0.2.2' })).status, 200);
  db.prepare('UPDATE admin_login_attempts SET blocked_until = ?').run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD, ip: '192.0.2.1' })).status, 200, '잠금 시간이 지나면 다시 됨');
});

await test('허용한 접속지를 정하면 다른 곳에서는 화면도 요청도 받지 않음', async () => {
  const env = environment(database(), { ADMIN_ALLOWED_IPS: '192.0.2.10, 192.0.2.11' });
  assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD, ip: '192.0.2.99' })).body.code, 'admin_ip_denied');
  assert.equal((await call(env, '/v1/admin/licenses', { key: PASSWORD, ip: '192.0.2.99' })).status, 403);
  assert.equal((await call(env, '/admin', { ip: '192.0.2.99' })).status, 404);
  assert.equal((await call(env, '/admin', { ip: '192.0.2.11' })).status, 200);
  assert.equal((await call(env, '/v1/admin/login', { method: 'POST', key: PASSWORD, ip: '192.0.2.10' })).status, 200);
});

await test('관리자 화면은 이 서버에서만 내주고, 프로그램이 쓰는 주소는 그대로', async () => {
  const env = environment(database());
  const page = await call(env, '/admin');
  assert.equal(page.status, 200);
  assert.ok(page.headers.get('content-type').startsWith('text/html'));
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.ok(page.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
  assert.ok(page.body.includes('텔레그램 로그인 번호') && !page.body.includes('index.html') && !page.body.includes('ADMIN_API_KEY'));
  const health = await call(env, '/v1/health');
  assert.equal(health.status, 200); assert.equal(health.body.ok, true);
  // 다른 사이트(홈페이지 포함)에서 관리자 요청을 부를 수 없다: 허용 출처를 내주지 않는다.
  const response = await worker.fetch(new Request('https://license.test/v1/admin/licenses', { headers: { origin: 'https://hdyhvffhrdcukds-sys.github.io', 'x-admin-key': PASSWORD } }), env);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  // 활성화 요청은 관리자 인증과 무관하게 전과 같은 응답을 한다(없는 키 → 403).
  const activation = await call(env, '/v1/activate', { method: 'POST', body: { licenseKey: 'MIR-NONE', deviceId: 'pc', sessionId: 's', protocolVersion: 2 } });
  assert.equal(activation.status, 403);
});

globalThis.fetch = realFetch;
if (failures.length) { console.error(`\n${failures.length} scenarios failed`); process.exit(1); }
console.log('PASS admin second factor: all scenarios');
