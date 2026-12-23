// AI 수리요청 (2026-12-06 사장님 지시): "업체에서 어떤 수정 요청이 들어오면 … 어떤 문제가 있는지 DWG니 오더, WS파일을 요청하고
// 그것을 내가 승인하면 니가 수정해서 업데이트까지 하고, 고객에게 수정이 완료되었다고 알려줬으면 좋겠다."
//  - 업체 PC(미라클 'AI 수리요청' 창): 문제 종류·설명·붙인 파일을 보낸다(/repair/request). 활성화 정보로 어느 업체인지 안다.
//  - 사장님에게는 텔레그램으로 바로 알린다. 사장님 PC(그린 도면 확인 PC로 지정된 PC)의 미라클이 요청과 파일을 받아 두고
//    (/repair/queue, /repair/file, /repair/update received) 서버의 파일 조각은 지운다.
//  - 사장님이 승인하면 고쳐서 업데이트하고, 완료(버전·한마디)를 적는다(/repair/update done).
//  - 업체 PC는 자기 업체 요청의 상태를 보고(/repair/status) 완료되면 알림을 띄운 뒤 본 것으로 표시한다(/repair/seen).
// 업체 파일은 사장님 PC가 받아 갈 때까지만 서버에 둔다. 받아 가지 않은 파일도 14일 뒤 지운다. 요청 글은 180일 뒤 지운다.
import { findActivation } from "./sketch.js";

const REPAIR_MAX_BYTES = 8 * 1024 * 1024;     // 붙인 파일(base64)을 모두 담은 요청
const REPAIR_MAX_FILES = 5;
const REPAIR_DEFAULT_DAILY = 5;
const CHUNK_CHARS = 900_000;                  // D1 한 줄 한도(약 2MB) 안에 나눠 둔다
const FILE_KEEP_MS = 14 * 86_400_000;
const REQUEST_KEEP_MS = 180 * 86_400_000;
const STATUS_DAYS = 90;
export const REPAIR_SUMMARY_MODEL = "claude-haiku-5-5";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS }); }
function fail(status, code, message) { return json({ ok: false, code, message }, status); }
function text(value, max) { return typeof value === "string" && (value = value.trim()) && value.length <= max ? value : null; }
async function readBody(request) { try { return await request.json(); } catch { return null; } }

export function repairDailyLimit(env) {
  const limit = Number(env.REPAIR_DAILY_LIMIT ?? REPAIR_DEFAULT_DAILY);
  return Number.isInteger(limit) && limit >= 0 && limit <= 100 ? limit : REPAIR_DEFAULT_DAILY;
}

/** 파일 이름에서 폴더·위험한 글자를 뺀다(사장님 PC에 그대로 저장하므로). */
export function safeFileName(name) {
  const base = String(name ?? "").split(/[\\/]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim();
  return base.slice(-150) || "file";
}

function base64Bytes(data) { return Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0); }

/** 업체 PC: 수리요청을 보낸다. notify(text)는 사장님 텔레그램으로 알린다(index.js의 것). */
export async function repairRequest(request, env, notify = async () => false, fetcher = fetch) {
  const size = Number(request.headers.get("content-length") ?? 0);
  if (size > REPAIR_MAX_BYTES + 64 * 1024) return fail(413, "body_too_large", "붙인 파일이 너무 큽니다(모두 합쳐 6MB까지).");
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.");
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  const category = text(body.category, 60), message = text(body.message, 4000);
  if (!category || !message) return fail(400, "invalid_request", "문제 종류와 설명을 적어 주세요.");
  const files = Array.isArray(body.files) ? body.files : [];
  if (files.length > REPAIR_MAX_FILES) return fail(400, "too_many_files", `파일은 ${REPAIR_MAX_FILES}개까지 붙일 수 있습니다.`);
  let total = 0;
  const cleaned = [];
  for (const file of files) {
    const data = typeof file?.data === "string" ? file.data : "";
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) return fail(400, "invalid_file", "붙인 파일을 읽을 수 없습니다.");
    total += data.length;
    cleaned.push({ name: safeFileName(file?.name), data, bytes: base64Bytes(data) });
  }
  if (total > REPAIR_MAX_BYTES) return fail(413, "body_too_large", "붙인 파일이 너무 큽니다(모두 합쳐 6MB까지).");

  const limit = repairDailyLimit(env), now = Date.now(), at = new Date(now).toISOString();
  const used = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM repair_requests WHERE activation_id = ? AND requested_at > ?")
    .bind(activation.id, new Date(now - 86_400_000).toISOString()).first())?.n ?? 0);
  if (used >= limit) return fail(429, "repair_daily_limit", `이 PC는 오늘 수리요청을 ${limit}번 모두 보냈습니다. 급하면 전화로 연락해 주세요.`);

  // 오래된 파일·요청은 정리한다.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM repair_request_chunks WHERE request_id IN (SELECT id FROM repair_requests WHERE requested_at < ?)").bind(new Date(now - FILE_KEEP_MS).toISOString()),
    env.DB.prepare("DELETE FROM repair_requests WHERE requested_at < ?").bind(new Date(now - REQUEST_KEEP_MS).toISOString())
  ]);

  const device = await env.DB.prepare("SELECT device_label FROM activations WHERE id = ?").bind(activation.id).first();
  const summary = await summarize(env, category, message, fetcher);
  const id = crypto.randomUUID();
  const statements = [env.DB.prepare(`INSERT INTO repair_requests (id, license_id, activation_id, device_label, app_version, category, message, summary,
      files_json, status, requested_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)`)
    .bind(id, activation.license_id, activation.id, device?.device_label ?? null, text(body.appVersion, 40), category, message, summary,
      JSON.stringify(cleaned.map(f => ({ name: f.name, bytes: f.bytes }))), at, at)];
  cleaned.forEach((file, index) => {
    for (let i = 0, seq = 0; i < file.data.length; i += CHUNK_CHARS, seq++)
      statements.push(env.DB.prepare("INSERT INTO repair_request_chunks (request_id, file_index, seq, data) VALUES (?, ?, ?, ?)")
        .bind(id, index, seq, file.data.slice(i, i + CHUNK_CHARS)));
  });
  await env.DB.batch(statements);
  // 사장님 지시 2026-12-23 "수리요청이 오면 … 알려주세요. 내용을": 업체가 쓴 글을 줄이지 않고 그대로 보낸다(텔레그램 한 통은 4096자까지).
  const told = await notify([
    "MIRACLE 수리요청",
    `업체: ${activation.customer_name ?? "?"}${device?.device_label ? ` (${device.device_label})` : ""}`,
    `종류: ${category}`,
    `파일: ${cleaned.length ? cleaned.map(f => f.name).join(", ") : "없음"}`,
    ...(summary ? [`요약: ${summary.slice(0, 300)}`] : []),
    "", message.slice(0, 3300)
  ].join("\n"));
  // 알림이 갔는지 관리자 화면의 기록에 남긴다(못 받았을 때 까닭을 찾을 수 있게).
  await env.DB.prepare("INSERT INTO audit_log (id, license_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), activation.license_id, "repair_notify", told ? "수리요청을 텔레그램으로 알림" : "수리요청 텔레그램 알림 실패(설정이 없거나 전송 오류)", at).run();
  return json({ ok: true, id, message: "수리요청을 보냈습니다. 확인 후 수정이 끝나면 이 프로그램으로 알려 드립니다." });
}

/** 서버에 AI 키가 있으면 업체가 쓴 글을 두세 줄로 정리한다. 없거나 실패하면 null(쓴 글 그대로 전달). */
async function summarize(env, category, message, fetcher) {
  if (!env.ANTHROPIC_API_KEY || message.length < 120) return null;
  try {
    const response = await fetcher("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2026-10-21" },
      signal: AbortSignal.timeout(15_000),   // 정리가 늦으면 쓴 글 그대로 받는다(요청을 잃지 않게)
      body: JSON.stringify({ model: REPAIR_SUMMARY_MODEL, max_tokens: 400, messages: [{ role: "user", content:
        `레이저 절단 CAD/CAM 프로그램(MIRACLE) 사용 업체가 보낸 수리요청이다. 문제 종류: ${category}\n` +
        `무엇이 어떻게 잘못되는지, 언제 생기는지, 바라는 결과를 한국어 세 줄 이내로 정리하라. 없는 내용은 지어내지 말라.\n---\n${message}` }] })
    });
    if (!response.ok) return null;
    const answer = await response.json();
    const out = (Array.isArray(answer?.content) ? answer.content : []).filter(b => b?.type === "text").map(b => b.text ?? "").join("").trim();
    return out ? out.slice(0, 1000) : null;
  } catch { return null; }
}

/** 업체 PC: 자기 업체가 보낸 요청과 상태(최근 90일). */
export async function repairStatus(request, env) {
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.");
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  const rows = await env.DB.prepare(`SELECT id, category, message, status, version, note, requested_at, updated_at, seen_at FROM repair_requests
      WHERE license_id = ? AND requested_at > ? ORDER BY requested_at DESC LIMIT 50`)
    .bind(activation.license_id, new Date(Date.now() - STATUS_DAYS * 86_400_000).toISOString()).all();
  return json({ ok: true, requests: rows.results.map(r => ({ id: r.id, category: r.category, message: r.message.slice(0, 200), status: r.status,
    version: r.version, note: r.note, requestedAt: r.requested_at, updatedAt: r.updated_at, seen: !!r.seen_at })) });
}

/** 업체 PC: 완료(반려) 알림을 띄웠다. */
export async function repairSeen(request, env) {
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.");
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  await env.DB.prepare("UPDATE repair_requests SET seen_at = COALESCE(seen_at, ?) WHERE id = ? AND license_id = ? AND status IN ('done', 'rejected')")
    .bind(new Date().toISOString(), text(body.id, 64) ?? "", activation.license_id).run();
  return json({ ok: true });
}

async function operatorFrom(request, env) {
  const body = await readBody(request);
  if (!body) return { error: fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.") };
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation || !(await env.DB.prepare("SELECT activation_id FROM sketch_operators WHERE activation_id = ?").bind(activation.id).first()))
    return { error: fail(403, "repair_operator_only", "사장님 PC(확인 PC)로 지정된 PC만 쓸 수 있습니다.") };
  return { body };
}

/** 사장님 PC: 끝나지 않은 요청(새 요청·받음·승인). */
export async function repairQueue(request, env) {
  const { error } = await operatorFrom(request, env);
  if (error) return error;
  const rows = await env.DB.prepare(`SELECT r.*, COALESCE(l.customer_name, '') AS customer,
      (SELECT COUNT(*) FROM repair_request_chunks c WHERE c.request_id = r.id) AS chunks
      FROM repair_requests r LEFT JOIN licenses l ON l.id = r.license_id
      WHERE r.status IN ('new', 'received', 'approved') ORDER BY r.requested_at LIMIT 100`).all();
  return json({ ok: true, requests: rows.results.map(r => ({ id: r.id, customer: r.customer, deviceLabel: r.device_label, appVersion: r.app_version,
    category: r.category, message: r.message, summary: r.summary, files: JSON.parse(r.files_json), filesOnServer: r.chunks > 0,
    status: r.status, version: r.version, note: r.note, requestedAt: r.requested_at, updatedAt: r.updated_at })) });
}

/** 사장님 PC: 붙인 파일 하나를 받는다. */
export async function repairFile(request, env) {
  const { body, error } = await operatorFrom(request, env);
  if (error) return error;
  const id = text(body.id, 64) ?? "", index = Number(body.index);
  const row = await env.DB.prepare("SELECT files_json FROM repair_requests WHERE id = ?").bind(id).first();
  const files = row ? JSON.parse(row.files_json) : [];
  if (!Number.isInteger(index) || index < 0 || index >= files.length) return fail(404, "repair_file_missing", "이 요청에 그런 파일이 없습니다.");
  const chunks = await env.DB.prepare("SELECT data FROM repair_request_chunks WHERE request_id = ? AND file_index = ? ORDER BY seq").bind(id, index).all();
  if (!chunks.results.length && files[index].bytes > 0) return fail(410, "repair_file_gone", "파일이 이미 지워졌습니다(받아 갔거나 14일이 지났습니다).");
  return json({ ok: true, name: files[index].name, data: chunks.results.map(c => c.data).join("") });
}

const NEXT = { received: ["new"], approved: ["new", "received"], done: ["new", "received", "approved"], rejected: ["new", "received", "approved"] };

/** 사장님 PC: 상태를 바꾼다. 받음이면 서버의 파일 조각을 지운다. 완료면 버전이 있어야 한다. */
export async function repairUpdate(request, env) {
  const { body, error } = await operatorFrom(request, env);
  if (error) return error;
  const id = text(body.id, 64) ?? "", status = text(body.status, 20) ?? "";
  if (!NEXT[status]) return fail(400, "invalid_status", "상태가 올바르지 않습니다.");
  const version = text(body.version, 40), note = text(body.note, 500);
  if (status === "done" && !version) return fail(400, "version_required", "완료에는 고친 버전을 적어야 합니다.");
  const allowed = NEXT[status];
  const updated = await env.DB.prepare(`UPDATE repair_requests SET status = ?, version = COALESCE(?, version), note = COALESCE(?, note), updated_at = ?,
      seen_at = CASE WHEN ? IN ('done', 'rejected') THEN NULL ELSE seen_at END
      WHERE id = ? AND status IN (${allowed.map(() => "?").join(", ")})`)
    .bind(status, version, note, new Date().toISOString(), status, id, ...allowed).run();
  if (!updated.meta.changes) return fail(409, "repair_status_conflict", "이 요청은 그 상태로 바꿀 수 없습니다(없거나 이미 끝났습니다).");
  if (status !== "approved")
    await env.DB.prepare("DELETE FROM repair_request_chunks WHERE request_id = ?").bind(id).run();
  return json({ ok: true });
}
