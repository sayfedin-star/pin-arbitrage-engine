/**
 * src/modules/keywords/folders-crud-helpers.mjs
 *
 * Shared validation, sanitization, and creator-liveness helpers for Campaign Folder CRUD (`< 500 LOC`).
 * Enforces strict dead-creator liveness checks with zero exemptions.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { VALID_TAXONOMY_REFRESH_DAYS } from '../workspaces/settings-helpers.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';

/**
 * Canonical predicate for alive folder creators (Room 3 & folder rollups).
 * Strictly excludes synced `(0, 0)` and `(1, 1)` dead accounts while preserving
 * newly linked unsynced stubs (`last_synced_at == null` when `is_linked === true`)
 * until their profile sync runs.
 */
export function isAliveFolderCreatorRow(row) {
  if (!row) return false;
  if (row.is_linked === true && row.last_synced_at == null) return true;
  const reach = Number(row.monthly_reach ?? 0);
  const views = Number(row.profile_views ?? 0);
  if (!Number.isFinite(reach) || !Number.isFinite(views)) return false;
  return (reach > 0 || views > 0) && !(reach === 1 && views === 1);
}

export function sanitizeHexColor(raw, fallback = null) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') throw createHttpError(400, 'Invalid hex color. Expected #RRGGBB.');
  const s = raw.trim();
  if (!s) return fallback;
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) {
    throw createHttpError(400, 'Invalid hex color. Expected #RRGGBB.');
  }
  return s;
}

export function normalizePinGraphRulesObject(raw) {
  if (!raw) return {};
  let obj = raw;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
      if (typeof obj === 'string') obj = JSON.parse(obj);
    } catch (_) {
      return {};
    }
  }
  return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
}

export function sanitizeFolderPinGraphRules(raw) {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw createHttpError(400, 'pin_graph_rules must be a JSON object.');
  }
  if (Object.keys(raw).length === 0) return {};

  const out = {};
  if (raw.auto_trigger_enabled !== undefined) {
    if (typeof raw.auto_trigger_enabled !== 'boolean') {
      throw createHttpError(400, 'pin_graph_rules.auto_trigger_enabled must be a boolean.');
    }
    out.auto_trigger_enabled = raw.auto_trigger_enabled;
  }
  if (raw.linkless_only !== undefined) {
    if (typeof raw.linkless_only !== 'boolean') {
      throw createHttpError(400, 'pin_graph_rules.linkless_only must be a boolean.');
    }
    out.linkless_only = raw.linkless_only;
  }
  if (raw.min_saves !== undefined && raw.min_saves !== null && raw.min_saves !== '') {
    const n = Number(raw.min_saves);
    if (!Number.isFinite(n) || n < 0) {
      throw createHttpError(400, 'pin_graph_rules.min_saves must be a non-negative finite number.');
    }
    out.min_saves = Math.min(10_000_000, Math.max(0, Math.round(n)));
  }
  if (raw.min_repins !== undefined && raw.min_repins !== null && raw.min_repins !== '') {
    const n = Number(raw.min_repins);
    if (!Number.isFinite(n) || n < 0) {
      throw createHttpError(400, 'pin_graph_rules.min_repins must be a non-negative finite number.');
    }
    out.min_repins = Math.min(10_000_000, Math.max(0, Math.round(n)));
  }
  if (raw.max_pin_age_days !== undefined && raw.max_pin_age_days !== null && raw.max_pin_age_days !== '') {
    const n = Number(raw.max_pin_age_days);
    if (!Number.isFinite(n) || n < 1) {
      throw createHttpError(400, 'pin_graph_rules.max_pin_age_days must be a positive finite number.');
    }
    out.max_pin_age_days = Math.min(3650, Math.max(1, Math.round(n)));
  }
  if (raw.match_mode !== undefined && raw.match_mode !== null && raw.match_mode !== '') {
    const m = typeof raw.match_mode === 'string' ? raw.match_mode.trim().toLowerCase() : '';
    if (m !== 'any' && m !== 'all') {
      throw createHttpError(400, "pin_graph_rules.match_mode must be 'any' or 'all'.");
    }
    out.match_mode = m;
  }
  if (raw.max_pages !== undefined && raw.max_pages !== null && raw.max_pages !== '') {
    const n = Number(raw.max_pages);
    if (!Number.isFinite(n) || n < 1) {
      throw createHttpError(400, 'pin_graph_rules.max_pages must be a positive finite number.');
    }
    out.max_pages = Math.min(200, Math.max(1, Math.round(n)));
  }
  if (raw.seed_dedup_days !== undefined && raw.seed_dedup_days !== null && raw.seed_dedup_days !== '') {
    const n = Number(raw.seed_dedup_days);
    if (!Number.isFinite(n) || n < 1) {
      throw createHttpError(400, 'pin_graph_rules.seed_dedup_days must be a positive finite number.');
    }
    out.seed_dedup_days = Math.min(365, Math.max(1, Math.round(n)));
  }
  if (raw.engine_mode !== undefined && raw.engine_mode !== null && raw.engine_mode !== '') {
    const em = typeof raw.engine_mode === 'string' ? raw.engine_mode.trim().toLowerCase() : '';
    if (!['seo_pure', 'personalized', 'both'].includes(em)) {
      throw createHttpError(400, "pin_graph_rules.engine_mode must be 'seo_pure', 'personalized', or 'both'.");
    }
    out.engine_mode = em;
  }
  return out;
}

export function parseOptionalNonNegativeInt(raw, fieldName) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw createHttpError(400, `${fieldName} must be a non-negative finite number.`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw createHttpError(400, `${fieldName} must be a non-negative finite number.`);
  }
  return Math.round(n);
}

export function parseOptionalBoolean(raw, defaultValue = false) {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  return Boolean(raw);
}

export function parseNullableCampaignSwitch(raw, fieldName) {
  if (raw === undefined) return null;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  throw createHttpError(400, `${fieldName} must be a boolean.`);
}

export function parseNullableTaxonomyRefreshDays(raw) {
  if (raw === undefined) return { provided: false, value: null };
  if (raw === null || raw === '') return { provided: true, value: null };
  if (typeof raw === 'boolean' || (typeof raw !== 'number' && typeof raw !== 'string')) {
    throw createHttpError(400, `Invalid taxonomy_refresh_days. Allowed values: null (inherit), ${VALID_TAXONOMY_REFRESH_DAYS.join(', ')}.`);
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : raw;
  if (trimmed === '') return { provided: true, value: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n) || !VALID_TAXONOMY_REFRESH_DAYS.includes(n)) {
    throw createHttpError(400, `Invalid taxonomy_refresh_days '${String(raw)}'. Allowed values: null (inherit), ${VALID_TAXONOMY_REFRESH_DAYS.join(', ')}.`);
  }
  return { provided: true, value: n };
}

export function parseNullableTaxonomyIncludeRelated(raw) {
  if (raw === undefined) return { provided: false, value: null };
  if (raw === null || raw === '') return { provided: true, value: null };
  if (typeof raw === 'boolean') return { provided: true, value: raw };
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === '') return { provided: true, value: null };
    if (s === 'true' || s === '1') return { provided: true, value: true };
    if (s === 'false' || s === '0') return { provided: true, value: false };
  }
  throw createHttpError(400, 'taxonomy_scope_include_related must be a boolean or null.');
}

export function sanitizeFolderMetadataPatch(rawMeta) {
  const clean = { ...normalizeFolderMetadata(rawMeta) };
  if (Object.prototype.hasOwnProperty.call(clean, 'taxonomy_refresh_days')) {
    const parsedTax = parseNullableTaxonomyRefreshDays(clean.taxonomy_refresh_days);
    clean.taxonomy_refresh_days = parsedTax.value;
  }
  if (Object.prototype.hasOwnProperty.call(clean, 'taxonomy_scope_include_related')) {
    const parsedIncRel = parseNullableTaxonomyIncludeRelated(clean.taxonomy_scope_include_related);
    clean.taxonomy_scope_include_related = parsedIncRel.value;
  }
  if (clean.status !== undefined && clean.status !== null && String(clean.status).trim() !== '') {
    const normalizedStatus = String(clean.status).trim().toLowerCase();
    if (!['active', 'archived', 'paused', 'completed'].includes(normalizedStatus)) {
      throw createHttpError(400, 'Invalid folder status. Allowed values: active, archived, paused, completed');
    }
    clean.status = normalizedStatus;
  }
  for (const key of ['max_serp_pins', 'max_pins']) {
    if (clean[key] !== undefined && clean[key] !== null && String(clean[key]).trim() !== '') {
      const n = Number(clean[key]);
      if (!Number.isFinite(n)) throw createHttpError(400, `metadata.${key} must be a finite number.`);
      clean[key] = Math.min(500, Math.max(5, Math.round(n)));
    }
  }
  if (clean.max_serp_pins !== undefined && clean.max_serp_pins !== null && String(clean.max_serp_pins).trim() !== '') {
    clean.max_pins = clean.max_serp_pins;
  }
  for (const boolKey of [
    'pause_competitors', 'pause_crawlers', 'block_fleet',
    'auto_discover_creators', 'enable_serp_harvest', 'serp_top_n_inherited'
  ]) {
    if (clean[boolKey] !== undefined) {
      clean[boolKey] = parseOptionalBoolean(clean[boolKey], boolKey === 'auto_discover_creators' || boolKey === 'enable_serp_harvest');
    }
  }
  return clean;
}
