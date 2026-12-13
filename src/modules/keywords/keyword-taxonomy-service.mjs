/**
 * src/modules/keywords/keyword-taxonomy-service.mjs
 *
 * Thin Keyword-Scope Facade over the Unified Scoped Taxonomy Engine (`< 75 LOC`, 0 SCCs).
 * Delegates 100% of 5-surface querying, 100-tag Apriori mining, `< 125 KiB` server-cached
 * tab slicing, and 1:1 Pin Inspector lookups to `scoped-taxonomy-engine.mjs`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { keywordTaxonomyCache, keywordTaxonomyPinsCache } from '../../lib/cache-registry.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { getScopedTaxonomyIntelligence, getScopedTaxonomyPins } from './scoped-taxonomy-engine.mjs';

export function invalidateKeywordTaxonomyCache(workspaceId = null, keywordId = null) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const kid = parseStrictPositiveInt(keywordId);
  const prefix = wid && kid ? `ws:${wid}:kw:${kid}:` : (wid ? `ws:${wid}:kw:` : undefined);
  keywordTaxonomyCache.invalidate(prefix);
  keywordTaxonomyPinsCache.invalidate(prefix);
}

export async function getKeywordTaxonomyIntelligence(sql, keywordId, {
  workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, verifiedFolder = null,
  surface = 'all', includeRelated = null, tree = '', q = '',
  sort = 'velocity', page = 1, limit = 25, tab = '', tabPage = 1, tabLimit = 25, tabSort = '',
  pairsMode = 'pairs', refresh = false
} = {}) {
  return await getScopedTaxonomyIntelligence(sql, {
    scope: 'keyword',
    keywordId,
    folderId,
    verifiedFolder,
    workspaceId,
    surface,
    includeRelated,
    tree,
    q,
    sort,
    page,
    limit,
    tab,
    tabPage,
    tabLimit,
    tabSort,
    pairsMode,
    refresh
  });
}

export async function getKeywordTaxonomyPins(sql, keywordId, {
  workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, verifiedFolder = null,
  surface = 'all', includeRelated = null, branch = '', standalone = false,
  term = '', tags = [], mode = 'all', sort = 'velocity', limit = 24, offset = 0, refresh = false
} = {}) {
  return await getScopedTaxonomyPins(sql, {
    scope: 'keyword',
    keywordId,
    folderId,
    verifiedFolder,
    workspaceId,
    surface,
    includeRelated,
    branch,
    standalone,
    term,
    tags,
    mode,
    sort,
    limit,
    offset,
    refresh
  });
}
