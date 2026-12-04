/**
 * src/modules/newborn/settings-profiles.mjs
 *
 * Workspace-scoped Newborn Rule Profiles CRUD (`public.newborn_rule_profiles`, `< 500 LOC`).
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { assertFolderInWorkspace } from '../workspaces/context.mjs';
import {
  cleanBool,
  cleanNullablePositiveInt,
  normalizeNewbornSettings
} from './settings-defaults.mjs';

export async function assertSettingsDestinationFoldersInWorkspace(sql, {
  workspaceId = 1,
  folderId = null,
  rawFolderId = undefined,
  automation = null,
  rawAutomation = null
} = {}) {
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const rawCandidates = [
    rawFolderId,
    rawAutomation?.pin_promotion_rules?.destinations?.promote_to_campaign_folder_id
  ];
  for (const raw of rawCandidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
      const err = new Error('Valid positive integer folder_id is required.');
      err.status = 400;
      throw err;
    }
  }
  const folderIds = new Set();
  const addFid = (v) => {
    const n = cleanNullablePositiveInt(v, null);
    if (n !== null) folderIds.add(n);
  };
  addFid(folderId);
  addFid(automation?.pin_promotion_rules?.destinations?.promote_to_campaign_folder_id);
  for (const fid of folderIds) {
    await assertFolderInWorkspace(sql, fid, wid);
  }
}

function slugifyRuleProfileName(raw) {
  return (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'newborn-profile';
}

function normalizeRuleProfileRow(row, { decodeText = true } = {}) {
  if (!row) return null;
  const cleanCfg = (val) => {
    if (!val || typeof val !== 'object') return {};
    const out = sanitizeWireMetadata(val, { parseJson: false, decodeText, fallback: {} });
    return (out && typeof out === 'object' && !Array.isArray(out)) ? out : {};
  };
  return {
    id: Number(row.id),
    workspace_id: row.workspace_id != null ? Number(row.workspace_id) : 1,
    slug: String(row.slug || ''),
    name: decodeText ? decodeHtmlEntities(row.name || '') : String(row.name || ''),
    description: decodeText ? decodeHtmlEntities(row.description || '') : String(row.description || ''),
    is_default: Boolean(row.is_default),
    is_active: row.is_active !== false,
    folder_id: row.folder_id != null ? Number(row.folder_id) : null,
    surfaces_config: cleanCfg(row.surfaces_config),
    qualification_config: cleanCfg(row.qualification_config),
    automation_config: cleanCfg(row.automation_config),
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

export async function listNewbornRuleProfiles(sql, { includeInactive = false, folderId = null, workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') return [];
  const fid = cleanNullablePositiveInt(folderId, null);
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  let rows;
  if (fid !== null) {
    rows = includeInactive
      ? await sql`
          SELECT * FROM newborn_rule_profiles
          WHERE workspace_id = ${wid} AND (folder_id = ${fid} OR is_default = TRUE)
          ORDER BY is_default DESC, id ASC;
        `
      : await sql`
          SELECT * FROM newborn_rule_profiles
          WHERE workspace_id = ${wid} AND is_active = TRUE AND (folder_id = ${fid} OR is_default = TRUE)
          ORDER BY is_default DESC, id ASC;
        `;
  } else {
    rows = includeInactive
      ? await sql`SELECT * FROM newborn_rule_profiles WHERE workspace_id = ${wid} ORDER BY is_default DESC, id ASC;`
      : await sql`SELECT * FROM newborn_rule_profiles WHERE workspace_id = ${wid} AND is_active = TRUE ORDER BY is_default DESC, id ASC;`;
  }
  return (rows || []).map(normalizeRuleProfileRow).filter(Boolean);
}

export async function getNewbornRuleProfile(sql, idOrSlug, { workspaceId = 1, decodeText = true } = {}) {
  if (!sql || typeof sql !== 'function' || idOrSlug === undefined || idOrSlug === null || idOrSlug === '') {
    return null;
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const str = String(idOrSlug).trim();
  const isNum = /^\d+$/.test(str);
  const rows = isNum
    ? await sql`SELECT * FROM newborn_rule_profiles WHERE id = ${Number(str)} AND workspace_id = ${wid} LIMIT 1;`
    : await sql`SELECT * FROM newborn_rule_profiles WHERE slug = ${str.toLowerCase()} AND workspace_id = ${wid} LIMIT 1;`;
  const profile = rows?.[0] ? normalizeRuleProfileRow(rows[0], { decodeText }) : null;
  if (!profile) return null;
  if (profile.folder_id) {
    const [kf] = await sql`SELECT id FROM keyword_folders WHERE id = ${profile.folder_id} AND workspace_id = ${wid} LIMIT 1;`;
    if (!kf) return null;
  }
  return profile;
}

export async function createNewbornRuleProfile(sql, payload = {}, { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to create a rule profile.');
  }
  const badReq = (msg) => Object.assign(new Error(msg), { status: 400, statusCode: 400 });
  const wid = cleanNullablePositiveInt(workspaceId ?? payload.workspace_id, 1) || 1;
  if (typeof payload.name !== 'string' || !payload.name.trim()) throw badReq('Profile name is required.');
  const name = payload.name.trim();
  if (payload.slug !== undefined && payload.slug !== null && (typeof payload.slug !== 'string' || !payload.slug.trim())) {
    throw badReq('Invalid profile slug.');
  }
  const slug = slugifyRuleProfileName(payload.slug || name);
  if (payload.description !== undefined && payload.description !== null && typeof payload.description !== 'string') {
    throw badReq('Profile description must be a string.');
  }
  const description = String(payload.description || '').trim();
  const isDefault = cleanBool(payload.is_default, false);
  const isActive = cleanBool(payload.is_active, true);
  const folderId = cleanNullablePositiveInt(payload.folder_id, null);

  const validatedPreview = normalizeNewbornSettings({
    discovery: payload.surfaces_config || payload.discovery || {},
    qualification: payload.qualification_config || payload.qualification || {},
    automation: payload.automation_config || payload.automation || {}
  });

  const surfacesConfig = (payload.surfaces_config || payload.discovery) ? validatedPreview.discovery : {};
  const qualificationConfig = (payload.qualification_config || payload.qualification) ? validatedPreview.qualification : {};
  const automationConfig = (payload.automation_config || payload.automation) ? validatedPreview.automation : {};

  await assertSettingsDestinationFoldersInWorkspace(sql, {
    workspaceId: wid,
    folderId,
    rawFolderId: payload.folder_id,
    automation: automationConfig,
    rawAutomation: payload.automation_config || payload.automation || null
  });

  return await runInTx(sql, async (tx) => {
    if (isDefault) {
      await tx`UPDATE newborn_rule_profiles SET is_default = FALSE WHERE workspace_id = ${wid} AND is_default = TRUE;`;
    }
    const [inserted] = await tx`
      INSERT INTO newborn_rule_profiles (
        slug, name, description, is_default, is_active, folder_id,
        surfaces_config, qualification_config, automation_config, workspace_id, created_at, updated_at
      )
      VALUES (
        ${slug}, ${name}, ${description}, ${isDefault}, ${isActive}, ${folderId},
        ${jsonbParam(tx, surfacesConfig)}, ${jsonbParam(tx, qualificationConfig)}, ${jsonbParam(tx, automationConfig)},
        ${wid}, NOW(), NOW()
      )
      ON CONFLICT (workspace_id, slug) DO UPDATE SET
        name = EXCLUDED.name,
        description = EXCLUDED.description,
        is_default = EXCLUDED.is_default,
        is_active = EXCLUDED.is_active,
        folder_id = EXCLUDED.folder_id,
        surfaces_config = EXCLUDED.surfaces_config,
        qualification_config = EXCLUDED.qualification_config,
        automation_config = EXCLUDED.automation_config,
        updated_at = NOW()
      RETURNING *;
    `;
    return normalizeRuleProfileRow(inserted);
  });
}

export async function updateNewbornRuleProfile(sql, idOrSlug, patch = {}, { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to update a rule profile.');
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const existing = await getNewbornRuleProfile(sql, idOrSlug, { workspaceId: wid, decodeText: false });
  if (!existing) return null;

  const badReq = (msg) => Object.assign(new Error(msg), { status: 400, statusCode: 400 });
  if (patch.name !== undefined && (typeof patch.name !== 'string' || !patch.name.trim())) throw badReq('Profile name cannot be empty.');
  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (patch.slug !== undefined && patch.slug !== null && (typeof patch.slug !== 'string' || !patch.slug.trim())) {
    throw badReq('Invalid profile slug.');
  }
  if (patch.description !== undefined && patch.description !== null && typeof patch.description !== 'string') {
    throw badReq('Profile description must be a string.');
  }
  const nextDesc = patch.description !== undefined ? String(patch.description || '').trim() : existing.description;
  const nextDefault = patch.is_default !== undefined ? cleanBool(patch.is_default, existing.is_default) : existing.is_default;
  const nextActive = patch.is_active !== undefined ? cleanBool(patch.is_active, existing.is_active) : existing.is_active;
  const nextFolderId = patch.folder_id !== undefined ? cleanNullablePositiveInt(patch.folder_id, null) : existing.folder_id;

  const baseNormalized = normalizeNewbornSettings({
    discovery: existing.surfaces_config,
    qualification: existing.qualification_config,
    automation: existing.automation_config
  });
  const mergedNormalized = normalizeNewbornSettings(
    {
      discovery: patch.surfaces_config ?? patch.discovery,
      qualification: patch.qualification_config ?? patch.qualification,
      automation: patch.automation_config ?? patch.automation
    },
    baseNormalized
  );

  const nextSurfaces = (patch.surfaces_config !== undefined || patch.discovery !== undefined) ? mergedNormalized.discovery : existing.surfaces_config;
  const nextQualification = (patch.qualification_config !== undefined || patch.qualification !== undefined) ? mergedNormalized.qualification : existing.qualification_config;
  const nextAutomation = (patch.automation_config !== undefined || patch.automation !== undefined) ? mergedNormalized.automation : existing.automation_config;

  await assertSettingsDestinationFoldersInWorkspace(sql, {
    workspaceId: wid,
    folderId: nextFolderId,
    rawFolderId: patch.folder_id,
    automation: nextAutomation,
    rawAutomation: patch.automation_config ?? patch.automation ?? null
  });

  return await runInTx(sql, async (tx) => {
    if (nextDefault && !existing.is_default) {
      await tx`UPDATE newborn_rule_profiles SET is_default = FALSE WHERE workspace_id = ${wid} AND id <> ${existing.id} AND is_default = TRUE;`;
    }
    const [updated] = await tx`
      UPDATE newborn_rule_profiles
      SET
        name = ${nextName},
        description = ${nextDesc},
        is_default = ${nextDefault},
        is_active = ${nextActive},
        folder_id = ${nextFolderId},
        surfaces_config = ${jsonbParam(tx, nextSurfaces)},
        qualification_config = ${jsonbParam(tx, nextQualification)},
        automation_config = ${jsonbParam(tx, nextAutomation)},
        updated_at = NOW()
      WHERE id = ${existing.id} AND workspace_id = ${wid}
      RETURNING *;
    `;
    return normalizeRuleProfileRow(updated);
  });
}

export async function deleteNewbornRuleProfile(sql, idOrSlug, { workspaceId = 1 } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to delete a rule profile.');
  }
  const wid = cleanNullablePositiveInt(workspaceId, 1) || 1;
  const existing = await getNewbornRuleProfile(sql, idOrSlug, { workspaceId: wid, decodeText: false });
  if (!existing) return { deleted: false, reason: 'not_found' };
  if (existing.is_default) {
    const err = new Error('Cannot delete the active default rule profile. Assign another default profile first.');
    err.status = 400;
    throw err;
  }
  await sql`DELETE FROM newborn_rule_profiles WHERE id = ${existing.id} AND workspace_id = ${wid};`;
  return { deleted: true, id: existing.id, slug: existing.slug };
}
