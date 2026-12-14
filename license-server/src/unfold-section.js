// 도면전개: 끊긴 단면을 AI로 잇기 (2026-12-14 사장님 지시 "frame bracket-08도 AI로 연결한 다음 전개하라", 방법은 "프로그램 기능으로").
// 미라클이 단면 선을 하나로 잇지 못한 도면(구멍 자리에서 판 선이 끊기고 어긋난 단면 등)에서, 고른 영역의 선·글자만 보내면
// 서버가 사장님 키(ANTHROPIC_API_KEY)로 AI에게 '판 두께 가운데 선'을 읽혀 돌려준다. 절곡 길이·각도 계산은 미라클이 한다.
//  - 보내는 것은 고른 영역의 선 좌표와 글자뿐이다(도면 파일·오더·WS는 보내지 않는다). 서버에 남기지 않는다.
//  - 그린 도면 사진 읽기와 같은 하루 한도(sketch_reads)를 함께 쓴다.
import { findActivation } from "./sketch.js";
import { SKETCH_MODEL, sketchDailyLimit } from "./sketch.js";

const MAX_BODY = 1_000_000;
const MAX_LINES = 4000;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS }); }
function fail(status, code, message) { return json({ ok: false, code, message }, status); }
function text(value, max) { return typeof value === "string" && (value = value.trim()) && value.length <= max ? value : null; }
const finite = v => typeof v === "number" && Number.isFinite(v);

export const SECTION_INSTRUCTIONS = `You read a 2D sheet-metal shop drawing given as plain geometry (lines, arcs, circles with coordinates in mm) plus the texts found in the same area.
The drawing shows one bent sheet-metal product: usually a front view, a plan view and a bend section (the cross-section, drawn as a thin outline of constant sheet thickness with bend arcs).
The bend section is often drawn badly: its lines are broken where holes cut through, pieces are offset by a few mm, lines run past the bend arcs, small tick marks cross the sheet.
Find the bend section and return the sheet's centre line (the line half-way through the sheet thickness) as a polyline through the virtual sharp corners of each bend, in the drawing's own coordinates, from one free end to the other.
Also return the sheet thickness, the inside bend radius, and the product length (the length of the part perpendicular to the section, normally the width of the front view drawn beside the section; dimension texts help).
Use the dimension texts to correct small drawing errors (e.g. a leg drawn 369.8 long with a 370 dimension is 370). If you cannot find a bend section, return found=false.
Answer only with the JSON object.`;

export const SECTION_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["found", "midline", "thickness", "innerRadius", "length", "note"],
  properties: {
    found: { type: "boolean" },
    midline: { type: "array", items: { type: "object", additionalProperties: false, required: ["x", "y"], properties: { x: { type: "number" }, y: { type: "number" } } } },
    thickness: { type: "number" }, innerRadius: { type: "number" }, length: { type: "number" },
    note: { type: "string" }
  }
};

export function sectionRequestBody(lines, texts) {
  const geometry = lines.map(l => `${l.k} ${l.p.map(v => Math.round(v * 1000) / 1000).join(" ")}${l.h ? " hidden" : ""}`).join("\n");
  return {
    model: SKETCH_MODEL, max_tokens: 16000, fallbacks: "default",
    output_config: { effort: "high", format: { type: "json_schema", schema: SECTION_SCHEMA } },
    messages: [{ role: "user", content: [{ type: "text", text: `${SECTION_INSTRUCTIONS}\n\nGEOMETRY (line x1 y1 x2 y2 | arc cx cy r startDeg endDeg ccw | circle cx cy r):\n${geometry}\n\nTEXTS:\n${texts.join("\n")}` }] }]
  };
}

/** 응답이 쓸 만한지: 가운데 선 점 2개 이상, 두께·길이 양수, 반지름 0 이상. */
export function validSection(reading) {
  return !!reading && reading.found === true && Array.isArray(reading.midline) && reading.midline.length >= 2 && reading.midline.length <= 60 &&
    reading.midline.every(p => p && finite(p.x) && finite(p.y)) && finite(reading.thickness) && reading.thickness > 0 && reading.thickness <= 50 &&
    finite(reading.innerRadius) && reading.innerRadius >= 0 && finite(reading.length) && reading.length > 0;
}

export async function unfoldSection(request, env, fetcher = fetch) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return fail(413, "body_too_large", "보낸 선이 너무 많습니다. 한 제품만 고르세요.");
  let body;
  try { body = await request.json(); } catch { return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다."); }
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  const lines = Array.isArray(body.lines) ? body.lines : null;
  if (!lines || !lines.length || lines.length > MAX_LINES ||
      lines.some(l => !l || !["line", "arc", "circle"].includes(l.k) || !Array.isArray(l.p) || l.p.length > 7 || !l.p.every(finite)))
    return fail(400, "invalid_lines", "선 형식이 올바르지 않습니다.");
  const texts = (Array.isArray(body.texts) ? body.texts : []).filter(t => typeof t === "string").slice(0, 400).map(t => t.slice(0, 200));
  if (!env.ANTHROPIC_API_KEY) return fail(503, "section_not_ready", "AI 단면 잇기가 아직 준비되지 않았습니다(서버 AI 키 없음).");

  const limit = sketchDailyLimit(env);
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const used = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM sketch_reads WHERE activation_id = ? AND requested_at > ?")
    .bind(activation.id, since).first())?.n ?? 0);
  if (used >= limit) return fail(429, "sketch_daily_limit", `이 PC는 오늘 AI 읽기를 ${limit}번 모두 썼습니다. 내일 다시 쓰거나 관리자에게 문의하세요.`);
  const id = crypto.randomUUID(), started = Date.now();
  await env.DB.prepare("INSERT INTO sketch_reads (id, license_id, activation_id, requested_at, status) VALUES (?, ?, ?, ?, 'section')")
    .bind(id, activation.license_id, activation.id, new Date(started).toISOString()).run();
  const finish = (status, usage) => env.DB.prepare("UPDATE sketch_reads SET status = ?, seconds = ?, input_tokens = ?, output_tokens = ? WHERE id = ?")
    .bind(status, Math.round((Date.now() - started) / 1000), usage?.input_tokens ?? null, usage?.output_tokens ?? null, id).run();

  let upstream;
  try {
    upstream = await fetcher("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2026-10-21", "anthropic-beta": "server-side-fallback-2026-07-01" },
      body: JSON.stringify(sectionRequestBody(lines, texts))
    });
  } catch { await finish("section_unreachable"); return fail(502, "ai_unreachable", "AI 서버에 연결하지 못했습니다. 조금 뒤에 다시 시도하세요."); }
  let answer = null;
  try { answer = await upstream.json(); } catch { }
  if (!upstream.ok) { await finish("section_ai_error_" + upstream.status, answer?.usage); return fail(upstream.status === 429 || upstream.status >= 500 ? 503 : 502, "ai_error", "AI 요청이 실패했습니다. 조금 뒤에 다시 시도하세요."); }
  const output = (Array.isArray(answer?.content) ? answer.content : []).filter(b => b?.type === "text").map(b => b.text ?? "").join("");
  let reading;
  try { reading = JSON.parse(output); } catch { }
  if (!validSection(reading)) { await finish("section_none", answer?.usage); return fail(422, "section_not_found", reading?.note ? "AI가 단면을 찾지 못했습니다: " + String(reading.note).slice(0, 200) : "AI가 단면을 찾지 못했습니다."); }
  await finish("section_ok", answer.usage);
  return json({ ok: true, section: reading, model: answer.model ?? SKETCH_MODEL, remaining: Math.max(0, limit - used - 1) });
}
