// 그린 도면 사진 읽기 (2026-12-05 사장님 지시): "일단 내 엔진이 읽고, 그다음 내 서버가 대신 읽기를 해서 교정된 값을 내 엔진에 저장. 내 서버키를 사용하세요."
// 고객 PC는 AI 키 없이, 활성화된 미라클이면 이 서버로 사진을 보낸다. 서버가 사장님 키(ANTHROPIC_API_KEY 비밀값)로 AI에게 읽혀 돌려준다.
//  - 무엇을 읽힐지(설명·응답 모양)는 서버가 정한다(sketch-prompt.js). 고객 PC가 보낸 사진 한 장만 AI에게 간다.
//  - 사진은 서버에 남기지 않는다. 몇 번 읽었는지만 sketch_reads에 남겨 PC 하나가 하루에 읽을 수 있는 수를 제한한다(사용료).
//  - 키(비밀값)가 없으면 사장님 PC 확인함으로 보낸다(아래 '사장님 PC 확인함'). 확인 PC도 없으면 '아직 준비되지 않았다'고 답하고,
//    프로그램은 그때 자체 엔진이 읽은 것만 보여 준다. 확인함의 사진은 답을 받을 때까지만 두고 지운다.
import { INSTRUCTIONS, SCHEMA } from "./sketch-prompt.js";

export const SKETCH_MODEL = "claude-opus-5-5";
const SKETCH_MAX_BYTES = 8 * 1024 * 1024;   // 사진(JPEG, 긴 변 2400) base64를 담은 요청
const SKETCH_DEFAULT_DAILY = 30;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS }); }
function fail(status, code, message) { return json({ ok: false, code, message }, status); }
async function sha256(value) { const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)); return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, "0")).join(""); }
function text(value, max) { return typeof value === "string" && (value = value.trim()) && value.length <= max ? value : null; }

export function sketchDailyLimit(env) {
  const limit = Number(env.SKETCH_DAILY_LIMIT ?? SKETCH_DEFAULT_DAILY);
  return Number.isInteger(limit) && limit >= 0 && limit <= 1000 ? limit : SKETCH_DEFAULT_DAILY;
}

/** AI에게 보낼 요청 본문. 모델·설명·응답 모양은 서버 것만 쓴다. */
export function sketchRequestBody(imageBase64) {
  return {
    model: SKETCH_MODEL,
    max_tokens: 32000,
    fallbacks: "default",
    output_config: { effort: "high", format: { type: "json_schema", schema: JSON.parse(SCHEMA) } },
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: imageBase64 } },
      { type: "text", text: INSTRUCTIONS }
    ] }]
  };
}

export async function sketchRead(request, env, fetcher = fetch) {
  const size = Number(request.headers.get("content-length") ?? 0);
  if (size > SKETCH_MAX_BYTES) return fail(413, "body_too_large", "사진이 너무 큽니다.");
  let body;
  try { body = await request.json(); } catch { return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다."); }
  const token = text(body.activationToken, 256), device = text(body.deviceId, 256), image = text(body.image, SKETCH_MAX_BYTES);
  if (!token || !device) return fail(400, "invalid_activation", "활성화 정보가 올바르지 않습니다.");
  if (!image || !/^[A-Za-z0-9+/]+={0,2}$/.test(image) || !image.startsWith("/9j/")) return fail(400, "invalid_image", "JPEG 사진이 아닙니다.");

  const activation = await findActivation(env, token, device);
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  // 사진 확인 PC(사장님 PC)가 지정돼 있으면 서버 키보다 먼저 그쪽 확인함으로 보낸다
  // (2026-12-05 사장님 지시: "내 API키가 아니라 max 요금제이니 이것으로"). 둘 다 없으면 아직 준비 전이다.
  const queue = !!(await env.DB.prepare("SELECT activation_id FROM sketch_operators LIMIT 1").first());
  if (!queue && !env.ANTHROPIC_API_KEY)
    return fail(503, "sketch_not_ready", "사진 읽기 서버가 아직 준비되지 않았습니다. 미라클 엔진이 읽은 결과만 보여 드립니다.");

  const limit = sketchDailyLimit(env);
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const used = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM sketch_reads WHERE activation_id = ? AND requested_at > ?")
    .bind(activation.id, since).first())?.n ?? 0);
  if (used >= limit) return fail(429, "sketch_daily_limit", `이 PC는 오늘 사진 읽기를 ${limit}번 모두 썼습니다. 내일 다시 쓰거나 관리자에게 문의하세요.`);
  if (queue) return queueJob(env, activation, image, Math.max(0, limit - used - 1));

  const id = crypto.randomUUID(), started = Date.now();
  // 먼저 한 번으로 센다(동시에 여러 번 보내도 한도를 넘지 않게). 결과는 끝나고 채운다.
  await env.DB.prepare("INSERT INTO sketch_reads (id, license_id, activation_id, requested_at, status) VALUES (?, ?, ?, ?, 'reading')")
    .bind(id, activation.license_id, activation.id, new Date(started).toISOString()).run();
  const finish = (status, usage) => env.DB.prepare("UPDATE sketch_reads SET status = ?, seconds = ?, input_tokens = ?, output_tokens = ? WHERE id = ?")
    .bind(status, Math.round((Date.now() - started) / 1000), usage?.input_tokens ?? null, usage?.output_tokens ?? null, id).run();

  let upstream;
  try {
    upstream = await fetcher("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2026-10-21", "anthropic-beta": "server-side-fallback-2026-07-01" },
      body: JSON.stringify(sketchRequestBody(image))
    });
  } catch {
    await finish("unreachable");
    return fail(502, "ai_unreachable", "AI 서버에 연결하지 못했습니다. 조금 뒤에 다시 시도하세요.");
  }
  let answer = null;
  try { answer = await upstream.json(); } catch { }
  if (!upstream.ok) {
    await finish("ai_error_" + upstream.status, answer?.usage);
    const status = upstream.status;
    return fail(status === 429 || status >= 500 ? 503 : 502, "ai_error",
      status === 429 ? "AI 사용량이 잠시 몰렸습니다. 조금 뒤에 다시 시도하세요." :
      status >= 500 ? "AI 서버가 잠시 응답하지 않습니다. 조금 뒤에 다시 시도하세요." :
      status === 413 ? "사진이 너무 큽니다." : "AI 요청이 거절되었습니다.");
  }
  if (answer?.stop_reason === "refusal") { await finish("refusal", answer.usage); return fail(422, "ai_refusal", "AI가 이 사진을 읽기를 거절했습니다. 도면만 보이게 다시 찍어 보세요."); }
  if (answer?.stop_reason === "max_tokens") { await finish("cut", answer.usage); return fail(422, "ai_cut", "한 장에 제품이 너무 많아 AI 답이 중간에 끊겼습니다. 사진을 나눠 찍어 주세요."); }
  const output = (Array.isArray(answer?.content) ? answer.content : []).filter(b => b?.type === "text").map(b => b.text ?? "").join("");
  let reading;
  try { reading = JSON.parse(output); } catch { }
  if (!reading || !Array.isArray(reading.parts)) { await finish("bad_answer", answer?.usage); return fail(502, "ai_bad_answer", "AI 응답에 도면 내용이 없습니다."); }
  await finish("ok", answer.usage);
  return json({ ok: true, reading, model: answer.model ?? SKETCH_MODEL, remaining: Math.max(0, limit - used - 1) });
}

export async function findActivation(env, token, device) {
  if (!token || !device) return null;
  const activation = await env.DB.prepare(`SELECT a.id, a.license_id, a.device_hash, a.revoked_at, l.expires_at, l.enabled, l.customer_name
      FROM activations a JOIN licenses l ON l.id = a.license_id WHERE a.token_hash = ?`).bind(await sha256(token)).first();
  if (!activation || activation.revoked_at || activation.device_hash !== await sha256(device) || !activation.enabled ||
      (activation.expires_at && new Date(activation.expires_at).getTime() < Date.now())) return null;
  return activation;
}

// ── 사장님 PC 확인함 (2026-12-05 사장님 지시: "내가 하는 일을 최소화 해라") ──
// 고객 PC: 사진을 보내면 작업 번호를 받고(/sketch/read → 202), /sketch/result로 답이 왔는지 본다.
// 사장님 PC: 미라클이 대기 수를 보고 알림 카드를 띄운다. 사장님이 '읽어 보내기'를 한 번 누르면
// 그 PC의 Claude(사장님 Max 요금제)가 대기한 사진을 차례로 읽어 답을 보낸다(/sketch/queue, /sketch/job, /sketch/answer).
export const CHUNK_CHARS = 900_000;                  // D1 한 줄 한도(약 2MB) 안에 사진 조각을 나눠 둔다
export const JOB_KEEP_MS = 7 * 86_400_000;           // 7일 지난 작업은 사진·답 모두 지운다
export const CLAIM_MS = 30 * 60_000;                 // 확인 PC가 가져간 뒤 30분 안에 답이 없으면 다시 대기로 본다
const READING_MAX_CHARS = 1_000_000;

async function queueJob(env, activation, image, remaining) {
  const now = Date.now(), id = crypto.randomUUID(), at = new Date(now).toISOString();
  const old = new Date(now - JOB_KEEP_MS).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sketch_job_chunks WHERE job_id IN (SELECT id FROM sketch_jobs WHERE requested_at < ?)").bind(old),
    env.DB.prepare("DELETE FROM sketch_jobs WHERE requested_at < ?").bind(old)
  ]);
  const statements = [
    env.DB.prepare("INSERT INTO sketch_reads (id, license_id, activation_id, requested_at, status) VALUES (?, ?, ?, ?, 'queued')")
      .bind(id, activation.license_id, activation.id, at),
    env.DB.prepare("INSERT INTO sketch_jobs (id, license_id, activation_id, requested_at, status) VALUES (?, ?, ?, ?, 'waiting')")
      .bind(id, activation.license_id, activation.id, at)
  ];
  for (let i = 0, seq = 0; i < image.length; i += CHUNK_CHARS, seq++)
    statements.push(env.DB.prepare("INSERT INTO sketch_job_chunks (job_id, seq, data) VALUES (?, ?, ?)").bind(id, seq, image.slice(i, i + CHUNK_CHARS)));
  await env.DB.batch(statements);
  return json({ ok: true, queued: true, jobId: id, remaining,
    message: "사진을 MIRACLE 확인함으로 보냈습니다. 확인이 끝나면 결과가 자동으로 들어옵니다." }, 202);
}

export async function readBody(request) { try { return await request.json(); } catch { return null; } }

/** 고객 PC: 보낸 사진의 답이 왔는지. 자기 PC가 보낸 것만 볼 수 있다. */
export async function sketchResult(request, env) {
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.");
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  const job = await env.DB.prepare("SELECT id, status, reading, message FROM sketch_jobs WHERE id = ? AND activation_id = ? AND kind IS NULL")
    .bind(text(body.jobId, 64) ?? "", activation.id).first();
  if (!job) return fail(404, "sketch_job_missing", "이 사진의 확인 작업이 없습니다(7일이 지나 지워졌을 수 있습니다).");
  if (job.status === "done") {
    await env.DB.prepare("UPDATE sketch_jobs SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ?").bind(new Date().toISOString(), job.id).run();
    return json({ ok: true, status: "done", reading: JSON.parse(job.reading) });
  }
  if (job.status === "failed") return json({ ok: true, status: "failed", message: job.message ?? "사진을 읽지 못했습니다." });
  return json({ ok: true, status: "waiting" });
}

/** 관리자(비밀번호·텔레그램 번호)가 이 PC를 사진 확인 PC로 지정한다. requireAdmin은 index.js의 것을 받는다. */
export async function sketchOperatorRegister(request, env, requireAdmin) {
  await requireAdmin(request, env);
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.");
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "이 PC의 활성화가 유효하지 않습니다.");
  await env.DB.prepare("INSERT INTO sketch_operators (activation_id, registered_at) VALUES (?, ?) ON CONFLICT(activation_id) DO UPDATE SET registered_at = excluded.registered_at")
    .bind(activation.id, new Date().toISOString()).run();
  return json({ ok: true });
}

export async function operatorFrom(request, env) {
  const body = await readBody(request);
  if (!body) return { error: fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.") };
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation || !(await env.DB.prepare("SELECT activation_id FROM sketch_operators WHERE activation_id = ?").bind(activation.id).first()))
    return { error: fail(403, "sketch_operator_only", "사진 확인 PC로 지정된 PC만 쓸 수 있습니다.") };
  return { body };
}

/** 확인 PC: 기다리는 사진 목록(오래된 것부터). */
export async function sketchQueue(request, env) {
  const { error } = await operatorFrom(request, env);
  if (error) return error;
  const stale = new Date(Date.now() - CLAIM_MS).toISOString();
  const rows = await env.DB.prepare(`SELECT j.id, j.requested_at, COALESCE(l.customer_name, '') AS customer FROM sketch_jobs j
      LEFT JOIN licenses l ON l.id = j.license_id
      WHERE j.kind IS NULL AND (j.status = 'waiting' OR (j.status = 'reading' AND j.claimed_at < ?)) ORDER BY j.requested_at LIMIT 50`).bind(stale).all();
  return json({ ok: true, jobs: rows.results.map(r => ({ id: r.id, requestedAt: r.requested_at, customer: r.customer })) });
}

/** 확인 PC: 사진 하나를 가져간다(다른 확인 PC가 겹쳐 읽지 않게 표시). */
export async function sketchJob(request, env) {
  const { body, error } = await operatorFrom(request, env);
  if (error) return error;
  const id = text(body.jobId, 64) ?? "", now = Date.now();
  const claimed = await env.DB.prepare("UPDATE sketch_jobs SET status = 'reading', claimed_at = ? WHERE id = ? AND kind IS NULL AND (status = 'waiting' OR (status = 'reading' AND claimed_at < ?))")
    .bind(new Date(now).toISOString(), id, new Date(now - CLAIM_MS).toISOString()).run();
  if (!claimed.meta.changes) return fail(409, "sketch_job_taken", "이미 읽었거나 다른 PC가 읽고 있는 사진입니다.");
  const chunks = await env.DB.prepare("SELECT data FROM sketch_job_chunks WHERE job_id = ? ORDER BY seq").bind(id).all();
  return json({ ok: true, jobId: id, image: chunks.results.map(c => c.data).join("") });
}

/** 확인 PC: 읽은 답(또는 못 읽은 까닭)을 보낸다. 사진 조각은 이때 지운다. */
export async function sketchAnswer(request, env) {
  const { body, error } = await operatorFrom(request, env);
  if (error) return error;
  const id = text(body.jobId, 64) ?? "", now = new Date().toISOString();
  const reading = body.reading && typeof body.reading === "object" && Array.isArray(body.reading.parts) ? JSON.stringify(body.reading) : null;
  if (reading && reading.length > READING_MAX_CHARS) return fail(413, "reading_too_large", "읽은 내용이 너무 큽니다.");
  const message = reading ? null : (text(body.message, 500) ?? "사진을 읽지 못했습니다.");
  const status = reading ? "done" : "failed";
  const updated = await env.DB.prepare("UPDATE sketch_jobs SET status = ?, reading = ?, message = ?, answered_at = ? WHERE id = ? AND status = 'reading' AND kind IS NULL")
    .bind(status, reading, message, now, id).run();
  if (!updated.meta.changes) return fail(409, "sketch_job_not_reading", "가져간 사진이 아닙니다.");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sketch_job_chunks WHERE job_id = ?").bind(id),
    env.DB.prepare("UPDATE sketch_reads SET status = ?, seconds = CAST((julianday(?) - julianday(requested_at)) * 86400 AS INTEGER) WHERE id = ?")
      .bind(reading ? "ok" : "failed", now, id)
  ]);
  return json({ ok: true });
}

// 관리 화면용: 최근 30일 업체별 사진 읽기 수.
export async function sketchUsage(env) {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const rows = await env.DB.prepare(`SELECT COALESCE(l.customer_name, '삭제된 라이선스') AS customer, COUNT(*) AS reads,
      SUM(CASE WHEN r.status = 'ok' THEN 1 ELSE 0 END) AS ok, SUM(COALESCE(r.input_tokens, 0)) AS input_tokens,
      SUM(COALESCE(r.output_tokens, 0)) AS output_tokens, MAX(r.requested_at) AS last_at
      FROM sketch_reads r LEFT JOIN licenses l ON l.id = r.license_id WHERE r.requested_at > ?
      GROUP BY r.license_id ORDER BY reads DESC`).bind(since).all();
  return rows.results;
}
