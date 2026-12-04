/**
 * src/routes/newborn-target-helpers.mjs
 *
 * Strict presence-aware target & rule-profile alias validators for `/api/newborn/*`.
 * Re-exported by `src/routes/newborn-helpers.mjs`.
 */

import { getNewbornRuleProfile } from '../modules/newborn/settings.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';

const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const PROFILE_ID_KEYS = ['profile_id', 'profileId', 'default_profile_id'];
const PROFILE_SLUG_KEYS = ['profile', 'rule_profile', 'ruleProfile'];
const LIST_KEYS = ['run_ids', 'runIds', 'ids'];
const SINGLE_KEYS = ['run_id', 'runId', 'id'];
const FOLDER_KEYS = ['folder_id', 'folderId'];

const hasOwn = (obj, k) => Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, k));
const isPlainObject = (obj) => Boolean(obj && typeof obj === 'object' && !Array.isArray(obj));

function makeStatusError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

export function hasNonEmptyIdParam(raw) {
  return raw !== undefined && raw !== null && (typeof raw !== 'string' || raw.trim() !== '');
}

export function assertOptionalSettingsPlainObject(body) {
  if (isPlainObject(body) && hasOwn(body, 'settings') && body.settings !== undefined && !isPlainObject(body.settings)) {
    throw makeStatusError(400, 'BAD_REQUEST', '"settings" must be a JSON object.');
  }
}

export function extractStrictNewbornAliasId(body, searchParams, keys, label, { required = false, additionalSources = [] } = {}) {
  const sources = [body, ...(Array.isArray(additionalSources) ? additionalSources : [])].filter(isPlainObject);
  const rawValues = [];
  for (const src of sources) {
    for (const k of keys) {
      if (hasOwn(src, k) && src[k] !== undefined) rawValues.push(src[k]);
    }
  }
  if (searchParams) {
    for (const k of keys) {
      if (!searchParams?.has?.(k)) continue;
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const v of vals) rawValues.push(v);
    }
  }
  if (rawValues.length === 0) {
    if (required) throw makeStatusError(400, 'BAD_REQUEST', `Valid positive integer ${label} is required.`);
    return null;
  }
  let resolvedId = null;
  for (const raw of rawValues) {
    const pid = parseStrictPositiveInt(raw);
    if (pid === null) throw makeStatusError(400, 'BAD_REQUEST', `Valid positive integer ${label} is required.`);
    if (resolvedId !== null && resolvedId !== pid) throw makeStatusError(400, 'BAD_REQUEST', `Conflicting ${label} values supplied.`);
    resolvedId = pid;
  }
  return resolvedId;
}

function validateRuleProfileSyntax(rawVal, { numericOnly = false } = {}) {
  if (rawVal === null || (typeof rawVal !== 'string' && typeof rawVal !== 'number')) {
    throw makeStatusError(400, 'BAD_REQUEST', numericOnly ? 'Valid positive integer profile_id is required.' : 'Valid profile slug or positive integer profile ID is required.');
  }
  const trimmed = String(rawVal).trim();
  if (!trimmed) {
    throw makeStatusError(400, 'BAD_REQUEST', numericOnly ? 'Valid positive integer profile_id is required.' : 'Valid profile slug or positive integer profile ID is required.');
  }
  const isNumeric = numericOnly || typeof rawVal === 'number' || NUMERIC_LITERAL_RE.test(trimmed);
  if (isNumeric) {
    const pid = parseStrictPositiveInt(rawVal);
    if (pid === null) throw makeStatusError(400, 'BAD_REQUEST', numericOnly ? 'Valid positive integer profile_id is required.' : 'Valid positive integer profile ID is required.');
    return { isNumeric: true, value: pid, trimmed };
  }
  return { isNumeric: false, value: trimmed, trimmed };
}

async function resolveSingleRuleProfile(sql, parsed, workspaceId) {
  if (parsed.isNumeric) {
    if (sql && typeof sql === 'function') {
      const found = await getNewbornRuleProfile(sql, parsed.value, { workspaceId });
      if (!found) throw makeStatusError(404, 'NOT_FOUND', `Rule profile #${parsed.value} not found in current workspace.`);
      return { id: found.id, slug: found.slug || String(found.id) };
    }
    return { id: parsed.value, slug: String(parsed.value) };
  }
  if (sql && typeof sql === 'function') {
    const found = await getNewbornRuleProfile(sql, parsed.trimmed, { workspaceId });
    if (!found) throw makeStatusError(404, 'NOT_FOUND', `Rule profile "${parsed.trimmed}" not found in current workspace.`);
    return { id: found.id, slug: found.slug || parsed.trimmed };
  }
  return { id: parsed.trimmed, slug: parsed.trimmed };
}

/**
 * Validates EVERY explicitly present rule-profile alias across `PROFILE_ID_KEYS` and
 * `PROFILE_SLUG_KEYS` (including optional `additionalSources`), rejecting empty/null/malformed
 * values and same-category or cross-category conflicts with `400 BAD_REQUEST`.
 */
export async function validateOptionalNewbornRuleProfile(sql, body, workspaceId, { returnDetails = false, additionalSources = [] } = {}) {
  const sources = [body, ...(Array.isArray(additionalSources) ? additionalSources : [])].filter(isPlainObject);
  const parsedEntries = [];
  let canonicalNumId = null;
  let canonicalSlug = null;
  for (const src of sources) {
    for (const k of PROFILE_ID_KEYS) {
      if (hasOwn(src, k) && src[k] !== undefined) {
        const entry = validateRuleProfileSyntax(src[k], { numericOnly: true });
        if (canonicalNumId !== null && canonicalNumId !== entry.value) {
          throw makeStatusError(400, 'BAD_REQUEST', 'Conflicting rule profile aliases refer to different rule profiles.');
        }
        canonicalNumId = entry.value;
        parsedEntries.push(entry);
      }
    }
    for (const k of PROFILE_SLUG_KEYS) {
      if (hasOwn(src, k) && src[k] !== undefined) {
        const entry = validateRuleProfileSyntax(src[k], { numericOnly: false });
        if (entry.isNumeric) {
          if (canonicalNumId !== null && canonicalNumId !== entry.value) {
            throw makeStatusError(400, 'BAD_REQUEST', 'Conflicting rule profile aliases refer to different rule profiles.');
          }
          canonicalNumId = entry.value;
        } else {
          const normSlug = entry.trimmed.toLowerCase();
          if (canonicalSlug !== null && canonicalSlug !== normSlug) {
            throw makeStatusError(400, 'BAD_REQUEST', 'Conflicting rule profile aliases refer to different rule profiles.');
          }
          canonicalSlug = normSlug;
        }
        parsedEntries.push(entry);
      }
    }
  }
  if (parsedEntries.length === 0) return null;
  const resolved = [];
  for (const entry of parsedEntries) {
    resolved.push(await resolveSingleRuleProfile(sql, entry, workspaceId));
  }
  const canonical = resolved[0];
  for (let i = 1; i < resolved.length; i++) {
    if (String(resolved[i].id) !== String(canonical.id)) {
      throw makeStatusError(400, 'BAD_REQUEST', 'Conflicting rule profile aliases refer to different rule profiles.');
    }
  }
  return returnDetails ? canonical : canonical.id;
}

/**
 * Presence-aware parser for `DELETE /api/newborn/runs`.
 * - Rejects non-plain-object JSON bodies (arrays, primitives, null) with `{ mode: 'invalid' }`.
 * - Inspects every alias in `folderKeys`, `listKeys`, and `singleKeys` by explicit property presence.
 * - Rejects `{ folder_id: null }` / `{ folderId: null }` when no explicit `run_id`/`run_ids` target is supplied.
 */
export function parseDeleteNewbornRunsTarget(body, searchParams) {
  if (body !== undefined && (!isPlainObject(body))) {
    return { mode: 'invalid', message: 'Request body must be a JSON object.' };
  }
  const b = body || {};
  const presentBodyList = LIST_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined);
  const presentQueryList = LIST_KEYS.filter((k) => searchParams?.has?.(k));
  const presentBodySingle = SINGLE_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined);
  const presentQuerySingle = SINGLE_KEYS.filter((k) => searchParams?.has?.(k));
  const presentBodyFolder = FOLDER_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined);
  const presentQueryFolder = FOLDER_KEYS.filter((k) => searchParams?.has?.(k));

  const hasExplicitRunTarget = presentBodyList.length > 0 || presentQueryList.length > 0
    || presentBodySingle.length > 0 || presentQuerySingle.length > 0;

  let folderId = null;
  const hasQueryFolder = presentQueryFolder.length > 0;
  for (const k of presentBodyFolder) {
    const rawF = b[k];
    if (rawF === null && !hasQueryFolder && hasExplicitRunTarget) continue;
    const pid = parseStrictPositiveInt(rawF);
    if (pid === null) return { mode: 'invalid', message: 'Valid positive integer folder_id is required.' };
    if (folderId !== null && folderId !== pid) return { mode: 'invalid', message: 'Conflicting folder_id values supplied.' };
    folderId = pid;
  }
  for (const k of presentQueryFolder) {
    const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
    for (const rawF of vals) {
      const pid = parseStrictPositiveInt(rawF);
      if (pid === null) return { mode: 'invalid', message: 'Valid positive integer folder_id is required.' };
      if (folderId !== null && folderId !== pid) return { mode: 'invalid', message: 'Conflicting folder_id values supplied.' };
      folderId = pid;
    }
  }

  let singleRunId = null;
  for (const k of presentBodySingle) {
    const rid = parseStrictPositiveInt(b[k]);
    if (rid === null) return { mode: 'invalid', message: `Invalid run ID "${toSafePrimitiveString(b[k]) || '<invalid>'}". Expected a positive integer.` };
    if (singleRunId !== null && singleRunId !== rid) return { mode: 'invalid', message: 'Conflicting run_id values supplied.' };
    singleRunId = rid;
  }
  for (const k of presentQuerySingle) {
    const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
    for (const rawId of vals) {
      const rid = parseStrictPositiveInt(rawId);
      if (rid === null) return { mode: 'invalid', message: `Invalid run ID "${toSafePrimitiveString(rawId) || '<invalid>'}". Expected a positive integer.` };
      if (singleRunId !== null && singleRunId !== rid) return { mode: 'invalid', message: 'Conflicting run_id values supplied.' };
      singleRunId = rid;
    }
  }

  if (presentBodyList.length > 0 || presentQueryList.length > 0) {
    let canonicalList = null;
    let canonicalSig = null;
    const recordGroup = (itemsParsed) => {
      const dedup = Array.from(new Set(itemsParsed));
      const sig = [...dedup].sort((a, c) => a - c).join(',');
      if (canonicalSig !== null && canonicalSig !== sig) return false;
      canonicalSig = sig;
      canonicalList = dedup;
      return true;
    };
    for (const k of presentBodyList) {
      const raw = b[k];
      let items;
      if (Array.isArray(raw)) items = raw;
      else if (typeof raw === 'string') items = raw.trim() ? raw.split(',').map((s) => s.trim()) : [];
      else return { mode: 'invalid', message: 'Provide a non-empty array of valid positive integer run IDs.' };
      if (items.length === 0 || items.some((v) => parseStrictPositiveInt(v) === null)) {
        return { mode: 'invalid', message: 'Every run ID must be a valid positive integer.' };
      }
      if (!recordGroup(items.map((v) => parseStrictPositiveInt(v)))) {
        return { mode: 'invalid', message: 'Conflicting run_ids values supplied.' };
      }
    }
    for (const k of presentQueryList) {
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      const keyIds = [];
      for (const v of vals) {
        const parts = String(v).split(',').map((s) => s.trim());
        if (parts.length === 0 || parts.some((p) => parseStrictPositiveInt(p) === null)) {
          return { mode: 'invalid', message: 'Every run ID must be a valid positive integer.' };
        }
        for (const p of parts) keyIds.push(parseStrictPositiveInt(p));
      }
      if (!recordGroup(keyIds)) {
        return { mode: 'invalid', message: 'Conflicting run_ids values supplied.' };
      }
    }
    const dedupIds = canonicalList || [];
    if (dedupIds.length === 0) return { mode: 'invalid', message: 'Every run ID must be a valid positive integer.' };
    if (singleRunId !== null && (dedupIds.length !== 1 || dedupIds[0] !== singleRunId)) {
      return { mode: 'invalid', message: 'Conflicting run_id and run_ids values supplied.' };
    }
    return { mode: 'bulk', folderId, runIds: dedupIds };
  }

  if (singleRunId !== null) {
    return { mode: 'single', folderId, runId: singleRunId };
  }
  return { mode: 'clear_empty', folderId };
}
