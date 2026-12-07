// 도면전개 학습 사례 (2026-12-07 사장님 지시): "도면전개 기능을 이것도 AI를 거쳐서 내 서버에 빅데이터를 만드는게 낫지 않을까?" → "니가 말한대로 구현하라",
// "4번의 안전장치는 풀어라. 빨리 발전하는데 방해가 된다."(고객 동의 없이 모든 PC에서 모은다)
//  - 미라클(모든 PC): 도면전개에서 사람이 엔진이 읽은 값을 고친 사례, 엔진이 전개하지 못한 도면을 보낸다(/unfold/case).
//    보내는 것은 고른 영역의 선과 읽은 값·고친 값뿐이다(도면 파일 전체·오더·WS는 보내지 않는다).
//  - 사장님 PC(그린 도면 확인 PC로 지정된 PC): 모인 사례를 받아 가고(/unfold/collect), 받은 것을 알린다(/unfold/collected).
//    받아 간 사례는 무거운 내용을 지우고 요약 줄(업체·버전·고친 항목·크기)만 남긴다. D1은 라이선스와 같은 무료 데이터베이스다.
import { findActivation } from "./sketch.js";

const CASE_MAX_BODY = 1_500_000;          // 요청 한 건(바이트)
const CASE_MAX_BYTES = 1_400_000;         // 저장하는 사례 한 건(바이트). D1 한 줄 한도(약 2MB) 안
const CASE_DAILY = 300;                   // PC 하나가 하루에 보내는 사례
const WAITING_MAX_BYTES = 150_000_000;    // 사장님 PC가 받아 가지 않은 사례를 모두 합친 크기. 넘으면 PC가 갖고 있다가 다음에 보낸다
const COLLECT_BATCH = 10;
const OUTCOMES = new Set(["corrected", "reedited", "failed"]);
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS }); }
function fail(status, code, message) { return json({ ok: false, code, message }, status); }
function text(value, max) { return typeof value === "string" && (value = value.trim()) && value.length <= max ? value : null; }
async function readBody(request) { try { return await request.json(); } catch { return null; } }
async function sha256(value) { const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)); return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, "0")).join(""); }

/** 미라클: 사례 한 건을 보낸다. 같은 사례를 다시 보내도 한 번만 남는다. */
export async function unfoldCase(request, env) {
  if (Number(request.headers.get("content-length") ?? 0) > CASE_MAX_BODY) return fail(413, "case_too_large", "사례가 너무 큽니다.");
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.");
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  const item = body.case;
  if (!item || typeof item !== "object" || Array.isArray(item)) return fail(400, "invalid_case", "사례 형식이 올바르지 않습니다.");
  const caseId = text(item.id, 64), outcome = text(item.outcome, 20);
  const changes = Array.isArray(item.changes) ? item.changes : [];
  if (!caseId || !OUTCOMES.has(outcome) || changes.length > 200 || changes.some(c => typeof c !== "string" || c.length > 80) ||
      !item.engine || typeof item.engine !== "object") return fail(400, "invalid_case", "사례 형식이 올바르지 않습니다.");
  const caseJson = JSON.stringify(item), bytes = new TextEncoder().encode(caseJson).length;
  if (bytes > CASE_MAX_BYTES) return fail(413, "case_too_large", "사례가 너무 큽니다.");

  const now = Date.now(), at = new Date(now).toISOString();
  const id = await sha256(`${activation.id}:${caseId}`);
  if (await env.DB.prepare("SELECT id FROM unfold_cases WHERE id = ?").bind(id).first()) return json({ ok: true, id, duplicate: true });
  const used = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM unfold_cases WHERE activation_id = ? AND received_at > ?")
    .bind(activation.id, new Date(now - 86_400_000).toISOString()).first())?.n ?? 0);
  if (used >= CASE_DAILY) return fail(429, "unfold_daily_limit", "오늘 보낼 수 있는 사례를 모두 보냈습니다. 내일 다시 보냅니다.");
  const waiting = Number((await env.DB.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM unfold_cases WHERE collected_at IS NULL").first())?.n ?? 0);
  if (waiting + bytes > WAITING_MAX_BYTES) return fail(429, "unfold_storage_full", "서버에 받아 가지 않은 사례가 많아 나중에 다시 보냅니다.");
  await env.DB.prepare(`INSERT OR IGNORE INTO unfold_cases (id, license_id, activation_id, app_version, outcome, changes, case_json, bytes, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, activation.license_id, activation.id, text(item.appVersion, 40), outcome, JSON.stringify(changes), caseJson, bytes, at).run();
  return json({ ok: true, id });
}

async function operatorFrom(request, env) {
  const body = await readBody(request);
  if (!body) return { error: fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.") };
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation || !(await env.DB.prepare("SELECT activation_id FROM sketch_operators WHERE activation_id = ?").bind(activation.id).first()))
    return { error: fail(403, "unfold_operator_only", "사장님 PC(확인 PC)로 지정된 PC만 쓸 수 있습니다.") };
  return { body };
}

/** 사장님 PC: 아직 받아 가지 않은 사례(오래된 것부터 10건). */
export async function unfoldCollect(request, env) {
  const { error } = await operatorFrom(request, env);
  if (error) return error;
  const rows = await env.DB.prepare(`SELECT u.id, u.app_version, u.outcome, u.case_json, u.received_at, COALESCE(l.customer_name, '') AS customer,
      a.device_label FROM unfold_cases u LEFT JOIN licenses l ON l.id = u.license_id LEFT JOIN activations a ON a.id = u.activation_id
      WHERE u.collected_at IS NULL ORDER BY u.received_at, u.id LIMIT ?`).bind(COLLECT_BATCH).all();
  return json({ ok: true, cases: rows.results.map(r => ({ id: r.id, customer: r.customer, deviceLabel: r.device_label ?? null,
    appVersion: r.app_version, outcome: r.outcome, receivedAt: r.received_at, case: JSON.parse(r.case_json) })) });
}

/** 사장님 PC: 받아 둔 사례. 서버에서는 무거운 내용을 지우고 요약 줄만 남긴다. */
export async function unfoldCollected(request, env) {
  const { body, error } = await operatorFrom(request, env);
  if (error) return error;
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(id => text(id, 64)).filter(Boolean).slice(0, 50);
  if (!ids.length) return json({ ok: true, updated: 0 });
  const updated = await env.DB.prepare(`UPDATE unfold_cases SET case_json = '', collected_at = ?
      WHERE collected_at IS NULL AND id IN (${ids.map(() => "?").join(", ")})`).bind(new Date().toISOString(), ...ids).run();
  return json({ ok: true, updated: updated.meta.changes });
}
