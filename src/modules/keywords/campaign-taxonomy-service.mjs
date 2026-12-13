/**
 * src/modules/keywords/campaign-taxonomy-service.mjs
 *
 * Thin Campaign-Scope Facade over the Unified Scoped Taxonomy Engine (`< 60 LOC`, 0 SCCs).
 * Delegates 100% of 5-surface querying, 100-tag Apriori mining, `< 125 KiB` server-cached
 * tab slicing, and 1:1 Pin Inspector lookups to `scoped-taxonomy-engine.mjs`.
 */

import { DEFAULT_WORKSPACE_ID } from '../workspaces/context.mjs';
import { getScopedTaxonomyIntelligence, getScopedTaxonomyPins } from './scoped-taxonomy-engine.mjs';

export async function getCampaignTaxonomyIntelligence(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', includeRelated = null, tree = '', q = '',
  sort = 'velocity', page = 1, limit = 25, tab = '',
  tabPage = undefined, tab_page = undefined,
  tabLimit = undefined, tab_limit = undefined,
  tabSort = undefined, tab_sort = undefined,
  pairsMode = undefined, pairs_mode = undefined,
  refresh = false, includeAll = false, verifiedFolder = null
} = {}) {
  return await getScopedTaxonomyIntelligence(sql, {
    scope: 'campaign',
    folderId,
    workspaceId,
    surface,
    includeRelated,
    tree,
    q,
    sort,
    page,
    limit,
    tab,
    tabPage: tabPage ?? tab_page ?? 1,
    tabLimit: tabLimit ?? tab_limit ?? 40,
    tabSort: tabSort ?? tab_sort ?? '',
    pairsMode: pairsMode ?? pairs_mode ?? 'pairs',
    refresh,
    includeAll,
    verifiedFolder
  });
}

export async function getCampaignTaxonomyPins(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', includeRelated = null, tags = [], tree = '', branch = '',
  standalone = false, term = '', mode = 'all', page = 1, limit = 48, offset = null, sort = 'velocity',
  refresh = false, verifiedFolder = null
} = {}) {
  return await getScopedTaxonomyPins(sql, {
    scope: 'campaign',
    folderId,
    workspaceId,
    surface,
    includeRelated,
    tags,
    tree,
    branch,
    standalone,
    term,
    mode,
    page,
    limit,
    offset,
    sort,
    refresh,
    verifiedFolder
  });
}
