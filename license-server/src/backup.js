// 업체 기계 설정 백업 (2026-12-08 사장님 지시): "포스트 백업은 업체의 기계 설정(포스트·조건)을 말합니다 … 업체마다 코드가 다를 수 있기 때문에
// 파일 형식으로 보관하고 그것을 불러 올 수 있어야 합니다. 백업은 지금 업체별로 관리하는 서버에 보관", 올리는 때는 "네, 자동으로".
//  - 미라클(업체 PC): 기계 설정을 저장하면 설정 파일(.set)을 gzip으로 줄여 올린다(/machine-backup). 내용이 같으면 새로 두지 않는다.
//  - 관리자: 업체별 백업 목록을 보고(/admin/licenses/:id/machine-backups) 하나를 설정 파일 그대로 받는다(/admin/machine-backups/:id).
//    서버는 둔 그대로(gzip + base64) 돌려주고 관리 화면이 풀어서 파일로 내려 준다(서버의 계산 시간이 짧다).
//    받은 파일은 미라클의 '설정 받아오기'로 불러온다.
//  - 업체(라이선스)를 지워도 백업은 남긴다(사장님 지시 2026-12-08 "남겨 두기"). 지운 업체의 백업은 /admin/machine-backups 목록에 보인다.
//  - D1은 라이선스와 같은 무료 데이터베이스라 PC마다 최근 KEEP_PER_PC개만 남긴다.
import { findActivation } from "./sketch.js";

const MAX_BODY = 6_000_000;               // 요청 한 건(바이트)
const MAX_STORED_CHARS = 5_000_000;       // gzip + base64 글자 수
const MAX_FILE_BYTES = 20 * 1024 * 1024;  // 미라클이 읽는 설정 파일 한도와 같다
const CHUNK_CHARS = 900_000;              // D1 한 줄 한도(약 2MB) 안
const KEEP_PER_PC = 10;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS }); }
function fail(status, code, message) { return json({ ok: false, code, message }, status); }
function text(value, max) { return typeof value === "string" && (value = value.trim()) && value.length <= max ? value : null; }
async function readBody(request) { try { return await request.json(); } catch { return null; } }
async function sha256(value) { const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)); return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, "0")).join(""); }
function safeName(value) { return (value || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 60) || "업체"; }

/** 미라클: 기계 설정 파일을 올린다. 그 PC가 마지막에 올린 것과 내용이 같으면 새로 두지 않는다. */
export async function machineBackup(request, env) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return fail(413, "backup_too_large", "설정 파일이 너무 큽니다.");
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_json", "JSON 형식이 올바르지 않습니다.");
  const activation = await findActivation(env, text(body.activationToken, 256), text(body.deviceId, 256));
  if (!activation) return fail(403, "activation_unavailable", "활성화가 유효하지 않습니다.");
  const data = typeof body.data === "string" ? body.data : "", bytes = Number(body.bytes);
  if (data.length > MAX_STORED_CHARS) return fail(413, "backup_too_large", "설정 파일이 너무 큽니다.");
  // gzip으로 줄인 것만 받는다(base64로 "H4sI"로 시작한다).
  if (data.length < 24 || !data.startsWith("H4sI") || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_FILE_BYTES)
    return fail(400, "invalid_backup", "설정 파일 형식이 올바르지 않습니다.");
  const machines = (Array.isArray(body.machines) ? body.machines : []).filter(x => typeof x === "string").map(x => x.trim().slice(0, 60)).filter(Boolean).slice(0, 30);

  const at = new Date().toISOString(), hash = await sha256(data);
  // 같은 PC는 업체와 기기 지문으로 본다(PC를 해제했다가 다시 등록해도 같은 PC다).
  const last = await env.DB.prepare("SELECT id, sha256 FROM machine_backups WHERE license_id = ? AND device_hash = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .bind(activation.license_id, activation.device_hash).first();
  if (last?.sha256 === hash) return json({ ok: true, id: last.id, duplicate: true });

  const id = crypto.randomUUID();
  const label = (await env.DB.prepare("SELECT device_label FROM activations WHERE id = ?").bind(activation.id).first())?.device_label ?? null;
  const statements = [];
  // 조각을 먼저 넣고 목록 줄을 마지막에 넣는다: 도중에 끊겨도 목록에는 온전한 백업만 보인다.
  for (let seq = 0, at0 = 0; at0 < data.length; seq++, at0 += CHUNK_CHARS)
    statements.push(env.DB.prepare("INSERT INTO machine_backup_chunks (backup_id, seq, data) VALUES (?, ?, ?)").bind(id, seq, data.slice(at0, at0 + CHUNK_CHARS)));
  statements.push(env.DB.prepare(`INSERT INTO machine_backups (id, license_id, customer_name, activation_id, device_hash, device_label, app_version, machines, bytes, stored_chars, sha256, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, activation.license_id, activation.customer_name ?? "", activation.id, activation.device_hash, label, text(body.appVersion, 40), machines.join(", "), bytes, data.length, hash, at));
  // 이 PC의 오래된 백업을 지운다(최근 KEEP_PER_PC개만 남긴다).
  const old = `SELECT id FROM machine_backups WHERE license_id = ? AND device_hash = ? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ${KEEP_PER_PC}`;
  statements.push(env.DB.prepare(`DELETE FROM machine_backup_chunks WHERE backup_id IN (${old})`).bind(activation.license_id, activation.device_hash));
  statements.push(env.DB.prepare(`DELETE FROM machine_backups WHERE id IN (${old})`).bind(activation.license_id, activation.device_hash));
  await env.DB.batch(statements);
  return json({ ok: true, id });
}

/** 관리자: 한 업체의 백업 목록(새것부터). licenseId가 없으면 지운 업체의 백업 목록. */
export async function machineBackupList(request, env, requireAdmin, licenseId) {
  await requireAdmin(request, env);
  const columns = "id, customer_name, device_label, app_version, machines, bytes, created_at";
  const rows = licenseId
    ? await env.DB.prepare(`SELECT ${columns} FROM machine_backups WHERE license_id = ? ORDER BY created_at DESC, id DESC LIMIT 200`).bind(licenseId).all()
    : await env.DB.prepare(`SELECT ${columns} FROM machine_backups WHERE license_id NOT IN (SELECT id FROM licenses) ORDER BY created_at DESC, id DESC LIMIT 200`).all();
  return json({ ok: true, backups: rows.results.map(r => ({ id: r.id, customer: r.customer_name ?? "", deviceLabel: r.device_label ?? "", appVersion: r.app_version ?? "",
    machines: r.machines ?? "", bytes: r.bytes, createdAt: r.created_at })) });
}

/** 관리자: 백업 하나. data는 설정 파일(.set)을 gzip으로 줄여 base64로 적은 것이다(관리 화면이 풀어 파일로 내려 준다). */
export async function machineBackupFile(request, env, requireAdmin, backupId) {
  await requireAdmin(request, env);
  const row = await env.DB.prepare(`SELECT b.id, b.device_label, b.created_at, COALESCE(l.customer_name, b.customer_name, '') AS customer
      FROM machine_backups b LEFT JOIN licenses l ON l.id = b.license_id WHERE b.id = ?`).bind(backupId).first();
  if (!row) return fail(404, "backup_missing", "그런 백업이 없습니다.");
  const chunks = await env.DB.prepare("SELECT data FROM machine_backup_chunks WHERE backup_id = ? ORDER BY seq").bind(backupId).all();
  if (!chunks.results.length) return fail(410, "backup_gone", "백업 파일이 지워졌습니다.");
  const stamp = row.created_at.slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  return json({ ok: true, name: `${safeName(row.customer)}-${safeName(row.device_label || "PC")}-${stamp}.set`, data: chunks.results.map(c => c.data).join("") });
}
