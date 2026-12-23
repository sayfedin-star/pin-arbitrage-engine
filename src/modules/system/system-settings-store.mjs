/**
 * Global System Settings Persistence Store (`src/modules/system/system-settings-store.mjs`)
 *
 * Layer-3 singleton store for `public.system_settings` (`id = 1`, `<= 120 NL`):
 * manages global overnight pipeline stage toggles (Stages 2–5) via OID-3802 `jsonbParam`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseJsonObject, toIsoOrNull } from '../../utils.mjs';

export const OVERNIGHT_STAGE_KEYS = Object.freeze([
  'stage2_creator_sync',
  'stage3_taxonomy',
  'stage4_creator_metrics',
  'stage5_domain_intel'
]);

export const DEFAULT_OVERNIGHT_STAGES = Object.freeze({
  stage2_creator_sync: true,
  stage3_taxonomy: true,
  stage4_creator_metrics: true,
  stage5_domain_intel: true
});

const OVERNIGHT_STAGE_KEY_SET = new Set(OVERNIGHT_STAGE_KEYS);

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function mergeOvernightStages(rawStages, base = DEFAULT_OVERNIGHT_STAGES) {
  const parsed = parseJsonObject(rawStages, { fallback: {} }) || {};
  const out = {};
  for (const key of OVERNIGHT_STAGE_KEYS) {
    out[key] = typeof parsed[key] === 'boolean'
      ? parsed[key]
      : (typeof base?.[key] === 'boolean' ? base[key] : DEFAULT_OVERNIGHT_STAGES[key]);
  }
  return out;
}

function projectSystemSettingsRow(row) {
  if (!row || typeof row !== 'object') {
    return { overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES }, updated_at: null };
  }
  return { overnight_stages: mergeOvernightStages(row.overnight_stages), updated_at: toIsoOrNull(row.updated_at) };
}

export function normalizeOvernightStagesPatch(input) {
  if (!isPlainObject(input)) {
    return { ok: false, error: 'BAD_REQUEST', message: 'overnight_stages must be a plain JSON object.' };
  }
  const keys = Object.keys(input);
  if (keys.length === 0) {
    return { ok: false, error: 'BAD_REQUEST', message: 'overnight_stages must include at least one stage toggle.' };
  }
  const stagesPatch = {};
  for (const key of keys) {
    if (!OVERNIGHT_STAGE_KEY_SET.has(key)) {
      return { ok: false, error: 'BAD_REQUEST', message: `Unknown overnight stage key "${key}". Allowed keys: ${OVERNIGHT_STAGE_KEYS.join(', ')}.` };
    }
    if (typeof input[key] !== 'boolean') {
      return { ok: false, error: 'BAD_REQUEST', message: `overnight_stages.${key} must be a strict boolean.` };
    }
    stagesPatch[key] = input[key];
  }
  return { ok: true, stagesPatch };
}

export async function getSystemSettings(sql, { throwOnTransient = false } = {}) {
  if (!sql || typeof sql !== 'function') {
    return { overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES }, updated_at: null };
  }
  try {
    const rows = await sql`SELECT overnight_stages, updated_at FROM system_settings WHERE id = 1 LIMIT 1;`;
    return projectSystemSettingsRow(Array.isArray(rows) ? (rows[0] || null) : null);
  } catch (err) {
    if (isFatalPgSqlError(err) || throwOnTransient) throw err;
    return { overnight_stages: { ...DEFAULT_OVERNIGHT_STAGES }, updated_at: null };
  }
}

export async function updateSystemSettings(sql, stagesPatch) {
  const norm = normalizeOvernightStagesPatch(stagesPatch);
  if (!norm.ok) {
    throw Object.assign(new Error(norm.message), { status: 400, statusCode: 400, code: norm.error });
  }
  if (!sql || typeof sql !== 'function') {
    throw Object.assign(new Error('Database connection unavailable.'), { status: 503, statusCode: 503, code: 'DB_UNAVAILABLE' });
  }
  const insertStages = { ...DEFAULT_OVERNIGHT_STAGES, ...norm.stagesPatch };
  const rows = await sql`
    INSERT INTO system_settings (id, overnight_stages, updated_at)
    VALUES (1, ${jsonbParam(sql, insertStages)}, NOW())
    ON CONFLICT (id) DO UPDATE SET
      overnight_stages = (${jsonbParam(sql, DEFAULT_OVERNIGHT_STAGES)} || COALESCE(system_settings.overnight_stages, '{}'::jsonb) || ${jsonbParam(sql, norm.stagesPatch)}),
      updated_at = NOW()
    RETURNING overnight_stages, updated_at;
  `;
  const saved = Array.isArray(rows) ? (rows[0] || null) : null;
  return {
    overnight_stages: mergeOvernightStages(saved?.overnight_stages, insertStages),
    updated_at: toIsoOrNull(saved?.updated_at) || new Date().toISOString()
  };
}
