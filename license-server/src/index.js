/*
 * EETO MIRACLE license service.
 * Secrets are added with `wrangler secret put`: ADMIN_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
 * ANTHROPIC_API_KEY (그린 도면 사진 읽기, sketch.js — 없으면 사장님 PC 확인함으로 보낸다. AI 수리요청 글 정리, repair.js — 없으면 쓴 글 그대로).
 * Never add administrator secrets or real customer keys to Git.
 *
 * 관리자(2026-12-02 사장님 지시: 홈페이지와 따로 관리, 텔레그램 번호로 2단계 인증)
 *  - 관리자 화면은 이 서버가 /admin 에서 직접 내준다. 홈페이지에는 화면도 링크도 두지 않는다.
 *  - 텔레그램 비밀값 두 개가 들어 있으면: 비밀번호가 맞은 뒤 텔레그램으로 보낸 6자리 번호까지 맞아야 접속표를 주고,
 *    관리자 요청은 비밀번호(x-admin-key)와 접속표(x-admin-session)가 모두 있어야 받는다.
 *    한 번이라도 번호로 로그인하면, 나중에 비밀값이 빠져도 비밀번호만으로는 열리지 않는다.
 *  - 비밀번호나 번호를 여러 번 틀리면 그 접속지를 잠근다. 접속과 변경은 admin_access_log에 접속지와 함께 남긴다.
 *  - ADMIN_ALLOWED_IPS(쉼표로 구분)를 넣으면 그 접속지에서만 관리자 화면과 요청을 받는다.
 */
import ADMIN_PAGE from "./admin-page.js";
import { sketchRead, sketchUsage, sketchResult, sketchOperatorRegister, sketchQueue, sketchJob, sketchAnswer } from "./sketch.js";
import { repairRequest, repairStatus, repairSeen, repairQueue, repairFile, repairUpdate } from "./repair.js";
import { unfoldCase, unfoldCollect, unfoldCollected } from "./unfold.js";
import { unfoldSection, unfoldSectionResult, unfoldSectionQueue, unfoldSectionJob, unfoldSectionAnswer } from "./unfold-section.js";
import { machineBackup, machineBackupList, machineBackupFile } from "./backup.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const LICENSE_KEY_PREFIX = "MIR";
const MAX_BODY_BYTES = 16_384;
const ADMIN_SESSION_IDLE_MS = 15 * 60_000;      // 화면은 10분에 잠근다. 서버는 조금 더 길게 본다.
const ADMIN_SESSION_MAX_MS = 8 * 3_600_000;
const ADMIN_CODE_TTL_MS = 5 * 60_000;
const ADMIN_CODE_MAX_TRIES = 5;
const ADMIN_FREE_FAILURES = 5;                   // 이 횟수부터 잠근다(1분, 2분, 4분 … 최대 1시간).
const MACHINE_COPY_MS = 3_600_000;               // 기계 복사 승인은 1시간 동안 유효하다.
const SESSION_EXPIRY_BEATS = 3;                  // 주기 확인이 이 횟수만큼 연달아 없으면 사용권을 푼다.
function requireSession(body) {
  if (body.protocolVersion !== 2) throw new HttpError(426, "client_update_required", "동시 사용 인증을 지원하는 최신 미라클로 업데이트해 주세요.");
  return requiredString(body.sessionId, "sessionId", 128);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    try {
      let response;
      if (request.method === "GET" && url.pathname === "/v1/health")
        response = json({ ok: true, service: "eeto-miracle-license" });
      else if (request.method === "POST" && url.pathname === "/v1/activate")
        response = await activate(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/check")
        response = await check(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/release")
        response = await releaseSession(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/assistant/log")
        response = await assistantLog(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/machine-copy")
        response = await machineCopy(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/sketch/read")
        response = await sketchRead(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/sketch/result")
        response = await sketchResult(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/sketch/queue")
        response = await sketchQueue(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/sketch/job")
        response = await sketchJob(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/sketch/answer")
        response = await sketchAnswer(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/repair/request")
        response = await repairRequest(request, env, text => env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? sendTelegram(env, text) : Promise.resolve(false));
      else if (request.method === "POST" && url.pathname === "/v1/repair/status")
        response = await repairStatus(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/repair/seen")
        response = await repairSeen(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/repair/queue")
        response = await repairQueue(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/repair/file")
        response = await repairFile(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/repair/update")
        response = await repairUpdate(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/machine-backup")
        response = await machineBackup(request, env);
      else if (request.method === "GET" && /^\/v1\/admin\/licenses\/[^/]+\/machine-backups$/.test(url.pathname))
        response = await machineBackupList(request, env, requireAdmin, url.pathname.split("/")[4]);
      else if (request.method === "GET" && url.pathname === "/v1/admin/machine-backups")
        response = await machineBackupList(request, env, requireAdmin, null);
      else if (request.method === "GET" && /^\/v1\/admin\/machine-backups\/[^/]+$/.test(url.pathname))
        response = await machineBackupFile(request, env, requireAdmin, url.pathname.split("/")[4]);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/section")
        response = await unfoldSection(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/section/result")
        response = await unfoldSectionResult(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/section/queue")
        response = await unfoldSectionQueue(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/section/job")
        response = await unfoldSectionJob(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/section/answer")
        response = await unfoldSectionAnswer(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/case")
        response = await unfoldCase(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/collect")
        response = await unfoldCollect(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/unfold/collected")
        response = await unfoldCollected(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/admin/sketch/operator")
        response = await sketchOperatorRegister(request, env, requireAdmin);
      else if (request.method === "GET" && url.pathname === "/v1/admin/sketch")
        response = await (async () => { await requireAdmin(request, env); return json({ ok: true, customers: await sketchUsage(env) }); })();
      else if (request.method === "GET" && url.pathname === "/v1/admin/assistant")
        response = await adminAssistant(request, env);
      else if (request.method === "GET" && (url.pathname === "/admin" || url.pathname === "/admin/"))
        return adminPage(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/admin/login")
        response = await adminLogin(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/admin/login/verify")
        response = await adminVerify(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/admin/logout")
        response = await adminLogout(request, env);
      else if (request.method === "GET" && url.pathname === "/v1/admin/log")
        response = await adminLog(request, env);
      else if (request.method === "POST" && url.pathname === "/v1/admin/key")
        response = await changeAdminKey(request, env);
      else if (request.method === "POST" && /^\/v1\/admin\/licenses\/[^/]+\/permanent$/.test(url.pathname))
        response = await setPermanentLicense(request, env, url.pathname.split("/")[4]);
      else if (request.method === "POST" && /^\/v1\/admin\/licenses\/[^/]+\/machine-copy$/.test(url.pathname))
        response = await setMachineCopy(request, env, url.pathname.split("/")[4]);
      else if (request.method === "POST" && url.pathname === "/v1/admin/licenses")
        response = await createLicense(request, env);
      else if (request.method === "GET" && url.pathname === "/v1/admin/licenses")
        response = await listLicenses(request, env);
      else if (request.method === "GET" && /^\/v1\/admin\/licenses\/[^/]+\/sessions$/.test(url.pathname))
        response = await listSessions(request, env, url.pathname.split("/")[4]);
      else if (request.method === "POST" && /^\/v1\/admin\/licenses\/[^/]+\/release-device$/.test(url.pathname))
        response = await releaseDevice(request, env, url.pathname.split("/")[4]);
      else if (request.method === "POST" && /^\/v1\/admin\/licenses\/[^/]+\/revoke$/.test(url.pathname))
        response = await revokeActivation(request, env, url.pathname.split("/")[4]);
      else if (request.method === "POST" && /^\/v1\/admin\/licenses\/[^/]+\/restore$/.test(url.pathname))
        response = await restoreActivation(request, env, url.pathname.split("/")[4]);
      else if (request.method === "POST" && /^\/v1\/admin\/licenses\/[^/]+\/status$/.test(url.pathname))
        response = await setLicenseStatus(request, env, url.pathname.split("/")[4]);
      else if (request.method === "POST" && /^\/v1\/admin\/licenses\/[^/]+\/update$/.test(url.pathname))
        response = await updateLicense(request, env, url.pathname.split("/")[4]);
      else if (request.method === "DELETE" && /^\/v1\/admin\/licenses\/[^/]+$/.test(url.pathname))
        response = await deleteLicense(request, env, url.pathname.split("/")[4]);
      else response = error(404, "not_found", "요청한 주소가 없습니다.");

      return withHeaders(response, headers);
    } catch (cause) {
      if (cause instanceof HttpError)
        return withHeaders(error(cause.status, cause.code, cause.message), headers);
      console.error(cause);
      return withHeaders(error(500, "server_error", "라이선스 서버 오류입니다."), headers);
    }
  }
};

async function activate(request, env) {
  const body = await readJson(request);
  const sessionId = requireSession(body);
  const licenseKey = requiredString(body.licenseKey, "licenseKey", 128).toUpperCase();
  const deviceId = requiredString(body.deviceId, "deviceId", 256);
  const deviceLabel = requiredString(body.deviceLabel ?? "MIRACLE PC", "deviceLabel", 100);
  const keyHash = await sha256(licenseKey);
  const deviceHash = await sha256(deviceId);
  const deviceKey = await deviceKeyHash(body);
  const now = isoNow();
  const license = await env.DB.prepare(
    "SELECT id, customer_name, max_devices, expires_at, enabled, features_json FROM licenses WHERE key_hash = ?"
  ).bind(keyHash).first();

  if (!license || !license.enabled || isExpired(license.expires_at))
    return error(403, "license_unavailable", "사용할 수 없는 라이선스입니다.");

  // 관리자가 막은 PC는 키를 다시 넣어도 살아나지 않는다(2026-12-23). 풀려면 관리자가 restore를 부른다.
  if (await env.DB.prepare("SELECT 1 FROM activations WHERE license_id = ? AND device_hash = ? AND revoked_at IS NOT NULL")
      .bind(license.id, deviceHash).first())
    return error(403, "device_revoked", "관리자가 이 PC의 사용을 막았습니다. 라이선스 관리자에게 연락해 주세요.");

  const token = randomToken();
  const tokenHash = await sha256(token);
  await expireSilentSessions(env, now);
  // Registration is not a concurrent usage slot.
  const result = await env.DB.prepare(`INSERT INTO activations
      (id, license_id, device_hash, device_label, token_hash, activated_at, last_seen_at, device_key)
      SELECT ?, l.id, ?, ?, ?, ?, ?, ? FROM licenses l
      WHERE l.id = ? AND l.enabled = 1 AND (l.expires_at IS NULL OR l.expires_at > ?)
      ON CONFLICT(license_id, device_hash) DO UPDATE SET
        device_label = excluded.device_label, token_hash = excluded.token_hash,
        last_seen_at = excluded.last_seen_at, device_key = excluded.device_key
      WHERE activations.revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM license_sessions s WHERE s.activation_id=activations.id AND s.released_at IS NULL)`)
    .bind(crypto.randomUUID(), deviceHash, deviceLabel, tokenHash, now, now, deviceKey, license.id, now).run();
  if (!result.meta.changes) return error(409, "device_in_use", "이 PC의 미라클이 이미 사용 중이거나 라이선스를 사용할 수 없습니다. 기존 프로그램을 종료하거나 관리자에게 사용 해제를 요청하세요.");
  return check(new Request(request.url, {method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({activationToken:token,deviceId,deviceKey:body.deviceKey,sessionId,protocolVersion:2,purpose:"startup",heartbeat:body.heartbeat===true})}), env);
}

// 프로그램이 보내는 PC 고유값(윈도우 설치 고유값의 해시). 없으면 null.
async function deviceKeyHash(body) {
  return body.deviceKey == null ? null : await sha256(requiredString(body.deviceKey, "deviceKey", 256));
}

async function check(request, env) {
  const body = await readJson(request);
  const sessionId = requireSession(body);
  const activationToken = requiredString(body.activationToken, "activationToken", 256);
  const deviceId = requiredString(body.deviceId, "deviceId", 256);
  const tokenHash = await sha256(activationToken);
  const deviceHash = await sha256(deviceId);
  const activation = await env.DB.prepare(`SELECT a.id, a.license_id, a.device_hash, a.revoked_at, a.device_key,
      l.customer_name, l.expires_at, l.enabled, l.features_json
      FROM activations a JOIN licenses l ON l.id = a.license_id WHERE a.token_hash = ?`)
    .bind(tokenHash).first();

  if (!activation || activation.revoked_at || activation.device_hash !== deviceHash || !activation.enabled || isExpired(activation.expires_at))
    return error(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  // PC 이름만 같게 하고 license.json을 복사한 PC를 막는다(2026-12-23). 처음 고유값을 보낸 PC에 묶고, 그 뒤로는 같은 값만 받는다.
  // 고유값을 보내지 않는 예전 프로그램은 아직 묶이지 않은 활성화에서만 그대로 통과한다.
  const deviceKey = await deviceKeyHash(body);
  if (activation.device_key && activation.device_key !== deviceKey)
    return error(403, "device_mismatch", "이 활성화는 다른 PC에서 받은 것입니다. 이 PC에서 라이선스 키로 다시 활성화해 주세요.");
  if (!activation.device_key && deviceKey &&
      !(await env.DB.prepare("UPDATE activations SET device_key = ? WHERE id = ? AND device_key IS NULL").bind(deviceKey, activation.id).run()).meta.changes)
    return error(403, "device_mismatch", "이 활성화는 다른 PC에서 받은 것입니다. 이 PC에서 라이선스 키로 다시 활성화해 주세요.");

  const now = isoNow();
  const sessionHash = await sha256(sessionId);
  await expireSilentSessions(env, now);
  if (body.purpose === "nc-export" || body.purpose === "heartbeat") {
    // 주기 확인(heartbeat)만 last_seen_at을 적는다. 예전 프로그램은 보내지 않으므로 NULL로 남아 만료되지 않는다.
    const live = body.purpose === "heartbeat"
      ? (await env.DB.prepare("UPDATE license_sessions SET last_seen_at=? WHERE session_hash=? AND activation_id=? AND released_at IS NULL")
          .bind(now,sessionHash,activation.id).run()).meta.changes
      : await env.DB.prepare("SELECT activation_id FROM license_sessions WHERE session_hash=? AND activation_id=? AND released_at IS NULL")
          .bind(sessionHash,activation.id).first();
    // 주기 확인이 끊겨 풀린 세션은 자리가 남아 있으면 되살린다. 종료했거나 관리자가 해제한 세션(expired=0)은 되살리지 않는다.
    const revived = live || (await env.DB.prepare(`UPDATE license_sessions SET released_at=NULL, expired=0, last_seen_at=?
      WHERE session_hash=? AND activation_id=? AND expired=1
        AND (EXISTS(SELECT 1 FROM license_sessions s WHERE s.activation_id=? AND s.released_at IS NULL)
          OR (SELECT COUNT(DISTINCT s.activation_id) FROM license_sessions s
            JOIN activations other ON other.id=s.activation_id
            WHERE other.license_id=? AND other.revoked_at IS NULL AND s.released_at IS NULL)
            < (SELECT max_devices FROM licenses WHERE id=?))`)
      .bind(now,sessionHash,activation.id,activation.id,activation.license_id,activation.license_id).run()).meta.changes;
    if (!revived) return error(403,"session_released","이 PC의 사용권이 해제되었습니다. 작업을 저장한 뒤 미라클을 다시 실행하세요. NC는 내보내지 않았습니다.");
  } else if (body.purpose === "startup") {
    // 정상 종료, 관리자 해제, 주기 확인 끊김(expireSilentSessions)만 자리를 돌려준다. Tombstones fence stale NC requests.
    // heartbeat:true로 시작한 프로그램만 last_seen_at을 받는다(첫 주기 확인 전에 꺼져도 만료되게).
    const acquired = await env.DB.prepare(`INSERT INTO license_sessions(session_hash,activation_id,created_at,last_seen_at)
      SELECT ?, a.id, ?, ? FROM activations a JOIN licenses l ON l.id=a.license_id
      WHERE a.id=? AND a.token_hash=? AND a.revoked_at IS NULL AND l.enabled=1
        AND (l.expires_at IS NULL OR l.expires_at>?)
        AND (EXISTS(SELECT 1 FROM license_sessions s WHERE s.activation_id=a.id AND s.released_at IS NULL)
          OR (SELECT COUNT(DISTINCT s.activation_id) FROM license_sessions s
            JOIN activations other ON other.id=s.activation_id
            WHERE other.license_id=l.id AND other.revoked_at IS NULL AND s.released_at IS NULL) < l.max_devices)
      ON CONFLICT(session_hash) DO UPDATE SET session_hash=excluded.session_hash
        WHERE license_sessions.activation_id=excluded.activation_id AND license_sessions.released_at IS NULL`)
      .bind(sessionHash, now, body.heartbeat===true ? now : null, activation.id, tokenHash, now).run();
    if (!acquired.meta.changes)
      return error(409, "concurrent_limit", "다른 PC에서 미라클을 사용 중입니다. 허용된 동시 사용 대수를 모두 사용 중이므로 해당 PC에서 종료한 뒤 다시 실행하세요. 비정상 종료한 경우 관리자에게 사용 해제를 요청하세요.");
  } else return error(400,"invalid_purpose","인증 요청 종류를 확인하세요.");
  await env.DB.prepare("UPDATE activations SET last_seen_at = ? WHERE id = ?").bind(now, activation.id).run();
  return json({...leaseResponse(activation, activationToken, now, env), protocolVersion:2, sessionConfirmed:true});
}

async function releaseSession(request, env) {
  const body=await readJson(request);
  const sessionHash=await sha256(requireSession(body));
  const tokenHash=await sha256(requiredString(body.activationToken,"activationToken",256));
  const deviceHash=await sha256(requiredString(body.deviceId,"deviceId",256));
  await env.DB.prepare(`UPDATE license_sessions SET released_at=?, expired=0 WHERE session_hash=? AND activation_id IN
    (SELECT id FROM activations WHERE token_hash=? AND device_hash=?)`).bind(isoNow(),sessionHash,tokenHash,deviceHash).run();
  return json({ok:true});
}

// 조수 기록 (2026-12-02 사장님 지시): 미라클 조수가 AI에게 물은 문장과 결과를 고객 PC에서 받아 모은다.
// 활성화된 PC만 보낼 수 있다. 사용권(세션)을 새로 잡거나 확인하지 않으므로 라이선스 동작에는 영향이 없다.
// 한 번에 20줄, PC 하나가 하루에 1,000줄까지만 받는다. 같은 줄은 한 번만 남긴다.
const ASSISTANT_BATCH = 20;
const ASSISTANT_DAILY_LIMIT = 1000;
async function assistantLog(request, env) {
  const body = await readJson(request);
  const tokenHash = await sha256(requiredString(body.activationToken, "activationToken", 256));
  const deviceHash = await sha256(requiredString(body.deviceId, "deviceId", 256));
  const activation = await env.DB.prepare(`SELECT a.id, a.license_id, a.device_hash, a.revoked_at, l.expires_at, l.enabled
      FROM activations a JOIN licenses l ON l.id = a.license_id WHERE a.token_hash = ?`).bind(tokenHash).first();
  if (!activation || activation.revoked_at || activation.device_hash !== deviceHash || !activation.enabled || isExpired(activation.expires_at))
    return error(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  if (!Array.isArray(body.entries) || !body.entries.length || body.entries.length > ASSISTANT_BATCH)
    throw new HttpError(400, "invalid_entries", "entries 값이 올바르지 않습니다.");

  const now = isoNow();
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM assistant_log WHERE activation_id = ? AND received_at > ?")
    .bind(activation.id, new Date(Date.now() - 86_400_000).toISOString()).first();
  let room = ASSISTANT_DAILY_LIMIT - Number(recent?.n ?? 0);
  // 넘친 줄은 받지 않되 받았다고 답한다(프로그램이 같은 줄을 끝없이 다시 보내지 않게).
  if (room <= 0) return json({ ok: true, accepted: 0, limited: true });

  let accepted = 0;
  for (const entry of body.entries) {
    if (room <= 0) break;
    // 형식이 어긋난 줄은 건너뛴다. 한 줄 때문에 나머지를 버리지 않는다.
    if (!entry || typeof entry !== "object") continue;
    const lineId = typeof entry.id === "string" ? entry.id.trim() : "";
    const sentence = typeof entry.sentence === "string" ? entry.sentence.trim() : "";
    if (!lineId || lineId.length > 128 || !sentence || sentence.length > 200) continue;
    const result = typeof entry.result === "string" ? entry.result.trim().slice(0, 300) : "";
    const requestJson = entry.request && typeof entry.request === "object" ? JSON.stringify(entry.request) : "{}";
    const saidAt = typeof entry.time === "string" ? entry.time.trim().slice(0, 40) : "";
    const saved = await env.DB.prepare(`INSERT OR IGNORE INTO assistant_log
        (id, license_id, activation_id, sentence, result, request_json, understood, executed, said_at, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(await sha256(activation.id + ":" + lineId), activation.license_id, activation.id, sentence, result,
        requestJson.length <= 600 ? requestJson : "{}", entry.understood === true ? 1 : 0, entry.executed === true ? 1 : 0, saidAt, now).run();
    if (saved.meta.changes) { accepted++; room--; }
  }
  return json({ ok: true, accepted });
}

// 관리 화면의 '조수 기록': 같은 문장·같은 결과를 묶어 많이 나온 순서로 보여 준다.
async function adminAssistant(request, env) {
  await requireAdmin(request, env);
  const total = await env.DB.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT license_id) AS customers FROM assistant_log").first();
  const rows = await env.DB.prepare(`SELECT g.sentence, g.result, g.understood, MAX(g.request_json) AS request_json,
      COUNT(*) AS count, SUM(g.executed) AS executed, COUNT(DISTINCT g.license_id) AS customers,
      GROUP_CONCAT(DISTINCT COALESCE(l.customer_name, '삭제된 라이선스')) AS customer_names, MAX(g.received_at) AS last_at
      FROM assistant_log g LEFT JOIN licenses l ON l.id = g.license_id
      GROUP BY g.sentence, g.result, g.understood ORDER BY count DESC, last_at DESC LIMIT 1000`).all();
  return json({ total: Number(total?.n ?? 0), customers: Number(total?.customers ?? 0), phrases: rows.results });
}

// 기계 복사 승인 (2026-12-04 사장님 지시): 관리자가 승인하면 1시간 동안 그 업체의 PC는
// 설정 받아오기에서 기계 설정을 비밀번호 없이 받는다. 승인은 업체(라이선스) 단위이며, 다시 누르면 지금부터 1시간으로 늘어난다.
async function setMachineCopy(request, env, licenseId) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  if (typeof body.approve !== "boolean") throw new HttpError(400, "invalid_approve", "승인 여부를 확인하세요.");
  const license = await env.DB.prepare("SELECT id FROM licenses WHERE id = ?").bind(licenseId).first();
  if (!license) return error(404, "license_not_found", "라이선스를 찾을 수 없습니다.");
  if (!body.approve) {
    await env.DB.prepare("DELETE FROM machine_copy_approvals WHERE license_id = ?").bind(licenseId).run();
    await audit(env, licenseId, "cancel_machine_copy", "");
    return json({ ok: true, approvedUntil: null });
  }
  const now = Date.now();
  const approvedUntil = new Date(now + MACHINE_COPY_MS).toISOString();
  await env.DB.prepare(`INSERT INTO machine_copy_approvals (license_id, approved_until, approved_at) VALUES (?, ?, ?)
      ON CONFLICT(license_id) DO UPDATE SET approved_until = excluded.approved_until, approved_at = excluded.approved_at`)
    .bind(licenseId, approvedUntil, new Date(now).toISOString()).run();
  await audit(env, licenseId, "approve_machine_copy", approvedUntil);
  return json({ ok: true, approvedUntil });
}

// 미라클이 기계 설정을 받아오기 직전에 묻는다. 활성화된 PC만 물을 수 있고, 사용권(세션)은 잡지도 확인하지도 않는다.
// 승인 중이면 승인 끝 시각을 돌려주고, 비밀번호 없이 받은 일을 기록에 남긴다. 승인이 없으면 미라클은 비밀번호를 묻는다.
async function machineCopy(request, env) {
  const body = await readJson(request);
  const tokenHash = await sha256(requiredString(body.activationToken, "activationToken", 256));
  const deviceHash = await sha256(requiredString(body.deviceId, "deviceId", 256));
  const activation = await env.DB.prepare(`SELECT a.id, a.license_id, a.device_hash, a.device_label, a.revoked_at, l.expires_at, l.enabled
      FROM activations a JOIN licenses l ON l.id = a.license_id WHERE a.token_hash = ?`).bind(tokenHash).first();
  if (!activation || activation.revoked_at || activation.device_hash !== deviceHash || !activation.enabled || isExpired(activation.expires_at))
    return error(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  const approval = await env.DB.prepare("SELECT approved_until FROM machine_copy_approvals WHERE license_id = ? AND approved_until > ?")
    .bind(activation.license_id, isoNow()).first();
  if (!approval) return json({ ok: true, approved: false });
  await audit(env, activation.license_id, "machine_copy_used", activation.device_label);
  return json({ ok: true, approved: true, approvedUntil: approval.approved_until });
}

async function listSessions(request, env, licenseId) {
  await requireAdmin(request,env);
  await expireSilentSessions(env, isoNow());
  const rows=await env.DB.prepare(`SELECT a.id AS activation_id,a.device_label,MIN(s.created_at) AS started_at
    FROM activations a JOIN license_sessions s ON s.activation_id=a.id
    WHERE a.license_id=? AND a.revoked_at IS NULL AND s.released_at IS NULL GROUP BY a.id`).bind(licenseId).all();
  return json({sessions:rows.results});
}

async function releaseDevice(request, env, licenseId) {
  await requireAdmin(request,env);
  const body=await readJson(request);
  const id=requiredString(body.activationId,"activationId",64);
  const result=await env.DB.prepare(`UPDATE license_sessions SET released_at=? WHERE released_at IS NULL
    AND activation_id IN (SELECT id FROM activations WHERE id=? AND license_id=?)`).bind(isoNow(),id,licenseId).run();
  await audit(env,licenseId,"release_device",id);
  return json({ok:true,released:result.meta.changes});
}

async function createLicense(request, env) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const customerName = requiredString(body.customerName, "customerName", 120);
  const maxDevices = integer(body.maxDevices ?? 1, "maxDevices", 1, 50);
  const expiresAt = optionalDate(body.expiresAt);
  const features = Array.isArray(body.features) ? body.features.filter(x => typeof x === "string").slice(0, 30) : [];
  const licenseKey = body.licenseKey ? requiredString(body.licenseKey, "licenseKey", 128).toUpperCase() : createLicenseKey();
  const now = isoNow();
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(`INSERT INTO licenses
      (id, key_hash, key_value, key_suffix, customer_name, max_devices, expires_at, enabled, features_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
      .bind(id, await sha256(licenseKey), licenseKey, licenseKey.slice(-5), customerName, maxDevices, expiresAt,
        JSON.stringify(features), now, now).run();
  } catch {
    return error(409, "duplicate_key", "이미 등록된 라이선스 키입니다.");
  }
  await audit(env, id, "create_license", customerName);
  return json({ id, licenseKey, customerName, maxDevices, expiresAt, features }, 201);
}

async function listLicenses(request, env) {
  await requireAdmin(request, env);
  await expireSilentSessions(env, isoNow());
  const results = await env.DB.prepare(`SELECT l.id, l.key_value, l.key_suffix, l.customer_name, l.max_devices, l.expires_at, l.enabled,
      l.features_json, l.created_at, l.updated_at,
      COUNT(DISTINCT CASE WHEN a.revoked_at IS NULL AND s.released_at IS NULL AND s.session_hash IS NOT NULL THEN a.id END) AS active_devices,
      COUNT(DISTINCT CASE WHEN a.revoked_at IS NULL THEN a.id END) AS registered_devices,
      (SELECT m.approved_until FROM machine_copy_approvals m WHERE m.license_id = l.id) AS machine_copy_until
      FROM licenses l LEFT JOIN activations a ON a.license_id = l.id LEFT JOIN license_sessions s ON s.activation_id=a.id GROUP BY l.id ORDER BY l.created_at DESC LIMIT 500`).all();
  return json({ licenses: results.results.map(x => ({ ...x, features: JSON.parse(x.features_json) })) });
}

async function revokeActivation(request, env, licenseId) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const activationId = requiredString(body.activationId, "activationId", 64);
  const result = await env.DB.prepare("UPDATE activations SET revoked_at = ? WHERE id = ? AND license_id = ? AND revoked_at IS NULL")
    .bind(isoNow(), activationId, licenseId).run();
  if (!result.meta.changes) return error(404, "activation_not_found", "활성화를 찾을 수 없습니다.");
  await env.DB.prepare("UPDATE license_sessions SET released_at=? WHERE activation_id=? AND released_at IS NULL")
    .bind(isoNow(),activationId).run();
  await audit(env, licenseId, "revoke_activation", activationId);
  return json({ ok: true });
}

// 막은 PC를 다시 쓰게 한다. 그 PC는 저장해 둔 활성화로 바로 다시 쓸 수 있다.
async function restoreActivation(request, env, licenseId) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const activationId = requiredString(body.activationId, "activationId", 64);
  const result = await env.DB.prepare("UPDATE activations SET revoked_at = NULL WHERE id = ? AND license_id = ? AND revoked_at IS NOT NULL")
    .bind(activationId, licenseId).run();
  if (!result.meta.changes) return error(404, "activation_not_found", "막아 둔 활성화를 찾을 수 없습니다.");
  await audit(env, licenseId, "restore_activation", activationId);
  return json({ ok: true });
}

async function setLicenseStatus(request, env, licenseId) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const enabled = body.enabled === true;
  const result = await env.DB.prepare("UPDATE licenses SET enabled = ?, updated_at = ? WHERE id = ?")
    .bind(enabled ? 1 : 0, isoNow(), licenseId).run();
  if (!result.meta.changes) return error(404, "license_not_found", "라이선스를 찾을 수 없습니다.");
  await audit(env, licenseId, enabled ? "enable_license" : "disable_license", "");
  return json({ ok: true, enabled });
}

async function setPermanentLicense(request, env, licenseId) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  if (typeof body.permanent !== 'boolean') throw new HttpError(400, 'invalid_permanent', '영구락 설정을 확인하세요.');
  const expiresAt = body.permanent ? null : optionalDate(body.expiresAt);
  if (!body.permanent && (!expiresAt || isExpired(expiresAt)))
    throw new HttpError(400, 'invalid_expiresAt', '영구락 해제 시 미래의 만료일을 지정하세요.');
  const result = await env.DB.prepare('UPDATE licenses SET expires_at = ?, updated_at = ? WHERE id = ?')
    .bind(expiresAt, isoNow(), licenseId).run();
  if (!result.meta.changes) return error(404, 'license_not_found', '라이선스를 찾을 수 없습니다.');
  await audit(env, licenseId, 'set_permanent', body.permanent ? 'permanent' : expiresAt);
  return json({ ok: true, permanent: body.permanent, expiresAt });
}

async function updateLicense(request, env, licenseId) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const expiresAt = optionalDate(body.expiresAt);
  const maxDevices = integer(body.maxDevices, "maxDevices", 1, 50);
  await expireSilentSessions(env, isoNow());
  // Do not evict arbitrary PCs. This condition is atomic with the limit update.
  const result = await env.DB.prepare(`UPDATE licenses SET expires_at = ?, max_devices = ?, updated_at = ?
      WHERE id = ? AND (SELECT COUNT(DISTINCT a.id) FROM activations a JOIN license_sessions s ON s.activation_id=a.id
        WHERE a.license_id = ? AND a.revoked_at IS NULL AND s.released_at IS NULL AND s.session_hash IS NOT NULL) <= ?`)
    .bind(expiresAt, maxDevices, isoNow(), licenseId, licenseId, maxDevices).run();
  if (!result.meta.changes) {
    const exists = await env.DB.prepare("SELECT id FROM licenses WHERE id = ?").bind(licenseId).first();
    if (!exists) return error(404, "license_not_found", "라이선스를 찾을 수 없습니다.");
    return error(409, "active_devices_exceed_limit", "현재 사용 중인 PC 수보다 동시 사용 대수를 줄일 수 없습니다. 먼저 다른 PC에서 미라클을 종료하세요.");
  }
  await audit(env, licenseId, "update_license", `expiresAt=${expiresAt ?? "none"};maxDevices=${maxDevices}`);
  return json({ ok: true, expiresAt, maxDevices });
}

async function deleteLicense(request, env, licenseId) {
  await requireAdmin(request, env);
  const license = await env.DB.prepare("SELECT id FROM licenses WHERE id = ?").bind(licenseId).first();
  if (!license) return error(404, "license_not_found", "라이선스를 찾을 수 없습니다.");

  await env.DB.batch([
    env.DB.prepare("DELETE FROM activations WHERE license_id = ?").bind(licenseId),
    env.DB.prepare("DELETE FROM audit_log WHERE license_id = ?").bind(licenseId),
    env.DB.prepare("DELETE FROM machine_copy_approvals WHERE license_id = ?").bind(licenseId),
    env.DB.prepare("DELETE FROM licenses WHERE id = ?").bind(licenseId)
  ]);
  return json({ ok: true });
}

function leaseResponse(license, activationToken, now, env) {
  const until = new Date(new Date(now).getTime() + leaseDays(env) * 86_400_000);
  const licenseEnd = license.expires_at ? new Date(license.expires_at) : null;
  if (licenseEnd && licenseEnd < until) until.setTime(licenseEnd.getTime());
  return {
    activationToken,
    customerName: license.customer_name,
    features: JSON.parse(license.features_json),
    licenseExpiresAt: license.expires_at ?? null,
    checkUntil: until.toISOString(),
    heartbeatSeconds: heartbeatSeconds(env),
    serverTime: now
  };
}

// 관리자 요청: 허용된 접속지 → 잠금 여부 → 비밀번호 → (2단계 인증이 켜져 있으면) 접속표.
async function requireAdmin(request, env) {
  const ip = clientIp(request);
  requireAllowedIp(env, ip);
  const auth = await verifyAdminKey(request.headers.get("x-admin-key"), env, ip);
  if (await secondFactorRequired(env)) await requireAdminSession(request, env);
  if (request.method !== "GET") await accessLog(env, "request", `${request.method} ${new URL(request.url).pathname}`, ip);
  return auth;
}
async function verifyAdminKey(key, env, ip) {
  await assertNotBlocked(env, ip);
  if (!env.ADMIN_API_KEY || !key || key.length > 256) throw new HttpError(401, "admin_unauthorized", "관리자 인증이 필요합니다.");
  // Changing the Cloudflare secret remains an out-of-band recovery mechanism.
  const bootstrap = await sha256(env.ADMIN_API_KEY);
  const saved = await env.DB.prepare("SELECT key_hash FROM admin_credentials WHERE id = 1 AND bootstrap_hash = ?").bind(bootstrap).first();
  const expected = saved?.key_hash ?? bootstrap;
  if (!timingSafeEqual(await sha256(key), expected)) {
    await recordFailure(env, ip, "password_failed");
    throw new HttpError(401, "admin_unauthorized", "관리자 인증이 필요합니다.");
  }
  return { bootstrap, expected };
}
function clientIp(request) { return request.headers.get("cf-connecting-ip") || "unknown"; }
function requireAllowedIp(env, ip) {
  const allowed = String(env.ADMIN_ALLOWED_IPS ?? "").split(",").map(x => x.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(ip)) throw new HttpError(403, "admin_ip_denied", "허용되지 않은 곳에서의 관리자 접속입니다.");
}
function secondFactorConfigured(env) { return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID); }
async function secondFactorRequired(env) {
  if (secondFactorConfigured(env)) return true;
  const row = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = ?").bind("second_factor_enforced").first();
  return row?.value === "1";
}
async function assertNotBlocked(env, ip) {
  const row = await env.DB.prepare("SELECT blocked_until FROM admin_login_attempts WHERE ip = ?").bind(ip).first();
  const until = row?.blocked_until ? new Date(row.blocked_until).getTime() : 0;
  if (until > Date.now())
    throw new HttpError(429, "admin_blocked", `여러 번 틀려 잠겼습니다. ${Math.ceil((until - Date.now()) / 1000)}초 뒤에 다시 시도하세요.`);
}
async function recordFailure(env, ip, action) {
  const now = Date.now();
  const row = await env.DB.prepare("SELECT failures, updated_at FROM admin_login_attempts WHERE ip = ?").bind(ip).first();
  // 한 시간 넘게 지난 실패는 이어서 세지 않는다.
  const earlier = row && now - new Date(row.updated_at).getTime() < 3_600_000 ? Number(row.failures) || 0 : 0;
  const failures = earlier + 1;
  const blockSeconds = failures < ADMIN_FREE_FAILURES ? 0 : Math.min(3600, 60 * 2 ** (failures - ADMIN_FREE_FAILURES));
  await env.DB.prepare(`INSERT INTO admin_login_attempts(ip, failures, blocked_until, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET failures=excluded.failures, blocked_until=excluded.blocked_until, updated_at=excluded.updated_at`)
    .bind(ip, failures, blockSeconds ? new Date(now + blockSeconds * 1000).toISOString() : null, new Date(now).toISOString()).run();
  await accessLog(env, action, `${failures}번째 실패${blockSeconds ? ` · ${blockSeconds}초 잠금` : ""}`, ip);
}
async function clearFailures(env, ip) { await env.DB.prepare("DELETE FROM admin_login_attempts WHERE ip = ?").bind(ip).run(); }
async function accessLog(env, action, detail, ip) {
  await env.DB.prepare("INSERT INTO admin_access_log (id, action, detail, ip, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), action, detail, ip, isoNow()).run();
}
async function requireAdminSession(request, env) {
  const token = request.headers.get("x-admin-session");
  if (!token || token.length > 256) throw new HttpError(401, "admin_session_required", "텔레그램 로그인 번호로 다시 접속하세요.");
  const hash = await sha256(token);
  const now = Date.now();
  const row = await env.DB.prepare("SELECT last_seen_at, expires_at, revoked_at FROM admin_sessions WHERE token_hash = ?").bind(hash).first();
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= now || now - new Date(row.last_seen_at).getTime() > ADMIN_SESSION_IDLE_MS)
    throw new HttpError(401, "admin_session_expired", "접속 시간이 끝났습니다. 다시 접속하세요.");
  await env.DB.prepare("UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?").bind(new Date(now).toISOString(), hash).run();
}
// 1단계: 비밀번호. 2단계 인증이 켜져 있으면 텔레그램으로 번호를 보내고, 아니면(아직 설정 전) 비밀번호만으로 연다.
async function adminLogin(request, env) {
  const ip = clientIp(request);
  requireAllowedIp(env, ip);
  await verifyAdminKey(request.headers.get("x-admin-key"), env, ip);
  if (!(await secondFactorRequired(env))) {
    await clearFailures(env, ip);
    await accessLog(env, "login", "비밀번호만(텔레그램 번호 미설정)", ip);
    return json({ ok: true, secondFactor: false });
  }
  if (!secondFactorConfigured(env))
    throw new HttpError(503, "second_factor_unavailable", "텔레그램 설정이 없어 로그인 번호를 보낼 수 없습니다. 라이선스 서버의 TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID를 확인하세요.");
  const now = Date.now();
  // 지난 번호와 끝난 접속표, 1년 넘은 접속 기록은 지운다.
  await env.DB.prepare("DELETE FROM admin_login_challenges WHERE expires_at < ?").bind(new Date(now - 3_600_000).toISOString()).run();
  await env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at < ?").bind(new Date(now - 86_400_000).toISOString()).run();
  await env.DB.prepare("DELETE FROM admin_access_log WHERE created_at < ?").bind(new Date(now - 366 * 86_400_000).toISOString()).run();
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_login_challenges WHERE created_at > ?").bind(new Date(now - 60_000).toISOString()).first();
  if (Number(recent?.n ?? 0) >= 3) throw new HttpError(429, "too_many_codes", "로그인 번호를 너무 자주 요청했습니다. 1분 뒤에 다시 시도하세요.");
  const id = crypto.randomUUID();
  const code = randomCode();
  await env.DB.prepare("INSERT INTO admin_login_challenges (id, code_hash, ip, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, await sha256(id + ":" + code), ip, new Date(now).toISOString(), new Date(now + ADMIN_CODE_TTL_MS).toISOString()).run();
  if (!(await sendTelegram(env, `MIRACLE 관리자 로그인 번호: ${code}\n5분 안에 입력하세요. 접속한 곳: ${ip}\n본인이 아니면 관리자 비밀번호를 바꾸세요.`))) {
    await env.DB.prepare("DELETE FROM admin_login_challenges WHERE id = ?").bind(id).run();
    throw new HttpError(502, "telegram_failed", "텔레그램으로 로그인 번호를 보내지 못했습니다. 잠시 뒤 다시 시도하세요.");
  }
  await accessLog(env, "login_code_sent", "", ip);
  return json({ ok: true, secondFactor: true, challengeId: id, expiresInSeconds: ADMIN_CODE_TTL_MS / 1000 });
}
// 2단계: 텔레그램으로 받은 번호. 맞으면 접속표를 준다(저장은 해시만).
async function adminVerify(request, env) {
  const ip = clientIp(request);
  requireAllowedIp(env, ip);
  await verifyAdminKey(request.headers.get("x-admin-key"), env, ip);
  const body = await readJson(request);
  const id = requiredString(body.challengeId, "challengeId", 64);
  const code = requiredString(String(body.code ?? ""), "code", 12).replace(/\s/g, "");
  const row = await env.DB.prepare("SELECT code_hash, expires_at, attempts, used_at FROM admin_login_challenges WHERE id = ?").bind(id).first();
  if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now() || Number(row.attempts) >= ADMIN_CODE_MAX_TRIES)
    throw new HttpError(401, "code_expired", "로그인 번호가 만료되었습니다. 비밀번호부터 다시 입력하세요.");
  await env.DB.prepare("UPDATE admin_login_challenges SET attempts = attempts + 1 WHERE id = ?").bind(id).run();
  if (!timingSafeEqual(await sha256(id + ":" + code), row.code_hash)) {
    await recordFailure(env, ip, "code_failed");
    throw new HttpError(401, "code_mismatch", "로그인 번호가 맞지 않습니다.");
  }
  const used = await env.DB.prepare("UPDATE admin_login_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL").bind(isoNow(), id).run();
  if (!used.meta.changes) throw new HttpError(401, "code_expired", "로그인 번호가 만료되었습니다. 비밀번호부터 다시 입력하세요.");
  const token = randomToken();
  const now = Date.now();
  const expiresAt = new Date(now + ADMIN_SESSION_MAX_MS).toISOString();
  await env.DB.prepare("INSERT INTO admin_sessions (token_hash, ip, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256(token), ip, new Date(now).toISOString(), new Date(now).toISOString(), expiresAt).run();
  // 한 번 번호로 로그인했으면, 뒤에 비밀값이 빠져도 비밀번호만으로는 열리지 않게 한다.
  await env.DB.prepare("INSERT INTO admin_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind("second_factor_enforced", "1").run();
  await clearFailures(env, ip);
  await accessLog(env, "login", "텔레그램 번호 확인", ip);
  return json({ ok: true, session: token, expiresAt });
}
async function adminLogout(request, env) {
  const token = request.headers.get("x-admin-session");
  if (token && token.length <= 256)
    await env.DB.prepare("UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").bind(isoNow(), await sha256(token)).run();
  return json({ ok: true });
}
async function adminLog(request, env) {
  await requireAdmin(request, env);
  const access = await env.DB.prepare("SELECT action, detail, ip, created_at FROM admin_access_log ORDER BY created_at DESC LIMIT 150").all();
  const changes = await env.DB.prepare(`SELECT a.action, a.detail, a.created_at, l.customer_name FROM audit_log a
      LEFT JOIN licenses l ON l.id = a.license_id ORDER BY a.created_at DESC LIMIT 150`).all();
  return json({ access: access.results, changes: changes.results });
}
async function sendTelegram(env, text) {
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true })
    });
    return response.ok;
  } catch { return false; }
}
function randomCode() {
  const buffer = new Uint32Array(1);
  let value;
  do { crypto.getRandomValues(buffer); value = buffer[0]; } while (value >= 4_294_000_000); // 치우치지 않게
  return String(value % 1_000_000).padStart(6, "0");
}
// 관리자 화면. 홈페이지가 아니라 이 서버에서만 내준다(다른 사이트에 끼워 넣을 수 없게, 저장·검색되지 않게).
function adminPage(request, env) {
  try { requireAllowedIp(env, clientIp(request)); }
  catch { return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }); }
  return new Response(ADMIN_PAGE, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
  } });
}
async function changeAdminKey(request, env) {
  const auth = await requireAdmin(request, env);
  const body = await readJson(request);
  const next = requiredString(body.newKey, "newKey", 128);
  if (!/^[!-~]{12,128}$/.test(next)) throw new HttpError(400, "weak_key", "새 키는 공백 없이 영문·숫자·기호 12~128자로 입력하세요. 안전한 키 자동 생성을 권장합니다.");
  if (next !== body.confirmKey) throw new HttpError(400, "key_mismatch", "새 키와 확인 값이 다릅니다.");
  const hash = await sha256(next);
  if (hash === auth.expected || hash === auth.bootstrap) throw new HttpError(400, "same_key", "기존 키와 다른 새 키를 입력하세요.");
  const result = await env.DB.prepare(`INSERT INTO admin_credentials(id, bootstrap_hash, key_hash, updated_at)
    VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET bootstrap_hash=excluded.bootstrap_hash,
    key_hash=excluded.key_hash, updated_at=excluded.updated_at
    WHERE admin_credentials.bootstrap_hash != excluded.bootstrap_hash OR admin_credentials.key_hash = ?`)
    .bind(auth.bootstrap, hash, isoNow(), auth.expected).run();
  if (!result.meta.changes) throw new HttpError(409, "key_changed", "다른 화면에서 키가 변경되었습니다. 현재 키로 다시 로그인하세요.");
  return json({ ok: true });
}
async function readJson(request) {
  const size = Number(request.headers.get("content-length") ?? 0);
  if (size > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large", "요청이 너무 큽니다.");
  try { return await request.json(); } catch { throw new HttpError(400, "invalid_json", "JSON 형식이 올바르지 않습니다."); }
}
function requiredString(value, name, max) {
  if (typeof value !== "string" || !(value = value.trim()) || value.length > max) throw new HttpError(400, "invalid_" + name, `${name} 값이 올바르지 않습니다.`);
  return value;
}
function integer(value, name, min, max) { if (!Number.isInteger(value) || value < min || value > max) throw new HttpError(400, "invalid_" + name, `${name} 값이 올바르지 않습니다.`); return value; }
function optionalDate(value) { if (value == null || value === "") return null; const date = new Date(value); if (Number.isNaN(date.getTime())) throw new HttpError(400, "invalid_expiresAt", "만료일이 올바르지 않습니다."); return date.toISOString(); }
function isExpired(value) { return value && new Date(value).getTime() < Date.now(); }
function leaseDays(env) { const days = Number(env.LEASE_DAYS ?? 7); return Number.isInteger(days) && days >= 1 && days <= 30 ? days : 7; }
// 주기 확인 간격(초). 프로그램은 응답의 heartbeatSeconds를 따른다. 만료는 이 간격의 SESSION_EXPIRY_BEATS배.
function heartbeatSeconds(env) { const seconds = Number(env.SESSION_HEARTBEAT_SECONDS ?? 300); return Number.isInteger(seconds) && seconds >= 60 && seconds <= 3600 ? seconds : 300; }
// 주기 확인을 보내던 세션이 조용해지면 사용권을 푼다(PC 전원 차단·강제 종료·인터넷 끊김). last_seen_at이 NULL인 예전 프로그램 세션은 건드리지 않는다.
async function expireSilentSessions(env, now) {
  const cutoff = new Date(new Date(now).getTime() - SESSION_EXPIRY_BEATS * heartbeatSeconds(env) * 1000).toISOString();
  await env.DB.prepare("UPDATE license_sessions SET released_at=?, expired=1 WHERE released_at IS NULL AND last_seen_at < ?").bind(now, cutoff).run();
}
function isoNow() { return new Date().toISOString(); }
function randomToken() { const bytes = new Uint8Array(32); crypto.getRandomValues(bytes); return base64Url(bytes); }
function createLicenseKey() { const bytes = new Uint8Array(15); crypto.getRandomValues(bytes); return `${LICENSE_KEY_PREFIX}-${base64Url(bytes).toUpperCase().replaceAll("_", "X").replaceAll("-", "Y").slice(0, 5)}-${base64Url(bytes).toUpperCase().replaceAll("_", "X").replaceAll("-", "Y").slice(5, 10)}-${base64Url(bytes).toUpperCase().replaceAll("_", "X").replaceAll("-", "Y").slice(10, 15)}`; }
function base64Url(bytes) { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""); }
async function sha256(value) { const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)); return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, "0")).join(""); }
function timingSafeEqual(a, b) { if (a.length !== b.length) return false; let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i); return diff === 0; }
async function audit(env, licenseId, action, detail) { await env.DB.prepare("INSERT INTO audit_log (id, license_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), licenseId, action, detail, isoNow()).run(); }
function corsHeaders(request, env) { const origin = request.headers.get("origin"); return origin && origin === env.CORS_ORIGIN ? { ...JSON_HEADERS, "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, x-admin-key", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS", "vary": "Origin" } : JSON_HEADERS; }
function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS }); }
function error(status, code, message) { return json({ ok: false, code, message }, status); }
function withHeaders(response, headers) { const result = new Headers(response.headers); for (const [key, value] of Object.entries(headers)) result.set(key, value); return new Response(response.body, { status: response.status, headers: result }); }
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
