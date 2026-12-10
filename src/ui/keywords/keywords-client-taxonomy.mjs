/**
 * Keywords Client App — 6-Surface Taxonomy Switcher, 0-15ms Prefix-Indexed Navigation,
 * Honest Volume/Status Helpers & Paginated Branch Pins (< 360 LOC)
 */
import { getTaxonomyTreeClientMembers } from '../shared/taxonomy-tree-client.mjs';
import { getKeywordsClientTaxonomyStoreMembers } from './keywords-client-taxonomy-store.mjs';

export function getKeywordsClientTaxonomyMembers() {
  return `${getTaxonomyTreeClientMembers()},
${getKeywordsClientTaxonomyStoreMembers()},
        UNMAPPED_TREE_KEY: '__pending_unmapped__',
        kwTaxSurfaces: [
          { key: 'all', label: 'All' }, { key: 'serp', label: 'Active SERP' },
          { key: 'vault', label: 'Displaced Vault' }, { key: 'newborn', label: 'Newborn' },
          { key: 'related', label: 'Related Pins' }, { key: 'keywords', label: 'Keywords & Pivots' }
        ],
        kwTaxStatusOptions: [
          { key: 'all', label: 'All' }, { key: 'mapped', label: 'Mapped' }, { key: 'standalone', label: 'Standalone' }, { key: 'pending', label: 'Pending' }, { key: 'unmapped', label: 'Unmapped' }
        ],
        kwTaxSurface: 'all', kwTaxSurfaceCounts: { all: 0, serp: 0, vault: 0, newborn: 0, related: 0, keywords: 0 },
        kwTaxHasServerCounts: false, kwTaxSummary: null, kwTaxLastUpdatedAt: null, kwTaxLoading: false, kwTaxLoadedForKeywordId: null,
        kwTaxPinsLoading: false, kwTaxRemotePinsActive: false, kwTaxRemotePins: [], kwTaxRemotePinsTotal: 0, kwTaxRemotePinsLimit: 24,
        kwTaxTreeFilter: '', kwTaxPatternFilter: null, kwTaxStatusFilter: 'all', kwTaxViewMode: 'terms', kwTaxSearch: '', kwTaxSort: 'velocity', kwTaxSourceFilter: 'all',
        kwTaxSelectedSlugs: [], kwTaxBulkBusy: false, kwTaxSyncBusy: false, kwTaxCampaignFolderId: '',
        kwTaxPage: 1, kwTaxPageSize: 25, kwTaxPinsSort: 'velocity', kwTaxPinsPage: 1, kwTaxPinsPageSize: 48, kwTaxStoreVersion: 0,

        _kwTaxResetRemotePins() {
          this._abortReqGate('kwTaxPins');
          this.kwTaxPinsLoading = false; this.kwTaxRemotePinsActive = false; this.kwTaxRemotePins = []; this.kwTaxRemotePinsTotal = 0; this.kwTaxPinsPage = 1;
        },
        _resetKwTaxState() {
          this._abortReqGate('kwTaxonomy'); this._kwTaxResetRemotePins();
          this.kwTaxSurface = 'all'; this.kwTaxHasServerCounts = false; this.kwTaxSummary = null;
          this.kwTaxSurfaceCounts = { all: 0, serp: 0, vault: 0, newborn: 0, related: 0, keywords: 0 };
          this.kwTaxLastUpdatedAt = null; this.kwTaxLoading = false; this.kwTaxLoadedForKeywordId = null;
          this.kwTaxTreeFilter = ''; this.kwTaxPatternFilter = null; this.kwTaxStatusFilter = 'all'; this.kwTaxViewMode = 'terms'; this.kwTaxSearch = ''; this.kwTaxSort = 'velocity';
          this.kwTaxSourceFilter = 'all'; this.kwTaxSelectedSlugs = []; this.kwTaxBulkBusy = false; this.kwTaxSyncBusy = false;
          this.kwTaxPage = 1; this.kwTaxPinsSort = 'velocity'; this.kwTaxPinsPage = 1;
          this.sharedMatrixTreeFilter = ''; this.sharedMatrixSearch = ''; this.sharedMatrixSelectedKey = ''; this.sharedMatrixInspectorPins = [];
          this._kwTaxClearStore(); this.kwTaxStoreVersion = (Number(this.kwTaxStoreVersion) || 0) + 1;
        },

        kwTaxSlugify(term) { return (typeof window !== 'undefined' && window.PAE?.slugifyInterestTerm) ? window.PAE.slugifyInterestTerm(term) : this._slugifyIdeaTerm(this.decodeText(term || '')); },
        kwTaxFormatSourceLabel(src) { return ({ seed: 'Seed', interest: 'Related Interest', pivot: 'Guided Pivot', expansion: 'Expansion', annotation: 'SERP Annotation', related: 'Related Pin', newborn: 'Newborn', vault: 'Vault', serp: 'SERP' })[src] || src; },
        kwTaxSegCls(active) { return active ? 'kw-pri font-semibold' : 'kw-m hover:text-slate-900 dark:hover:text-slate-100'; },
        kwTaxSurfaceTabCls(key) { return this.kwTaxSurface === key ? 'kw-pri border-slate-900 dark:border-slate-100 font-semibold' : 'kw-btn hover:border-slate-400 dark:hover:border-slate-600'; },
        kwTaxCrumbCls(path) { return this.kwTaxTreeFilter === path ? 'kw-pri border-slate-900 dark:border-slate-100' : 'kw-p hover:border-slate-400'; },
        kwTaxCapsuleCls(path) { return this.kwTaxTreeFilter === path ? 'kw-pri border-slate-900 dark:border-slate-100' : 'kw-btn hover:border-slate-400 dark:hover:border-slate-600'; },
        kwTaxStatusPillCls(status) { return this.kwTaxStatusFilter === status ? 'kw-pri border-slate-900 dark:border-slate-100 font-semibold' : 'kw-btn'; },
        kwTaxVelCls(v) { return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'kw-em' : 'kw-p'; },
        kwTaxTreeVelCls(v, active) { return active ? 'opacity-85' : ((v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'kw-m'); },

        kwTaxHasMapping(row) {
          if (!row || typeof row !== 'object') return false;
          const st = String(row.taxonomy_status || '').trim().toLowerCase();
          return Boolean(st === 'mapped' || row.mapped === true || row.has_taxonomy === true || row._isStandalone === true || row.is_standalone === true || row.interest_id || row.standalone_url || row.canonical_url || (Array.isArray(row._crumbs) && row._crumbs.length > 0) || (Array.isArray(row.display_links) && row.display_links.length > 0) || String(row.parent_branch || row.category_tree || '').trim());
        },
        kwTaxResolveStatus(row) {
          if (!row || typeof row !== 'object') return 'pending';
          const hasMap = row._hasMapping !== undefined ? Boolean(row._hasMapping) : this.kwTaxHasMapping(row);
          if (typeof this.sharedMatrixRowTaxonomyStatus === 'function') return this.sharedMatrixRowTaxonomyStatus(row.search_volume, row.taxonomy_status, hasMap);
          const st = String(row.taxonomy_status || '').trim().toLowerCase(); const v = row.search_volume;
          if (st === 'mapped' || hasMap || (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0)) return 'mapped';
          return (st === 'unmapped' || st === 'not_found') ? 'unmapped' : 'pending';
        },
        kwTaxFormatVolume(row) {
          if (!row || typeof row !== 'object') return 'Pending';
          const hasMap = row._hasMapping !== undefined ? Boolean(row._hasMapping) : this.kwTaxHasMapping(row);
          if (typeof this.sharedMatrixRowTaxonomyStatus === 'function' && typeof this.formatSharedMatrixVolume === 'function') return this.formatSharedMatrixVolume(row.search_volume, row.taxonomy_status, hasMap);
          const v = row.search_volume;
          if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) return Math.round(Number(v)).toLocaleString('en-US');
          const st = this.kwTaxResolveStatus(row); return st === 'mapped' ? '—' : (st === 'unmapped' ? 'Unmapped' : 'Pending');
        },
        kwTaxUnmappedCapsuleLabel(pendingCount, unmappedCount) {
          if (typeof this.formatUnmappedPendingCapsuleLabel === 'function') return this.formatUnmappedPendingCapsuleLabel(pendingCount, unmappedCount);
          const p = Math.max(0, Number(pendingCount || 0)); const u = Math.max(0, Number(unmappedCount || 0));
          return (p <= 0 && u > 0) ? 'Unmapped' : ((u <= 0 && p > 0) ? 'Pending' : 'Pending / Unmapped');
        },
        kwTaxVolCls(row) {
          if (this.kwTaxResolveStatus(row) === 'mapped') { const v = row?.search_volume; return (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? 'font-semibold kw-i' : 'kw-m'; }
          return 'inline-flex px-1.5 py-0.5 rounded text-[10px] font-sans font-medium kw-p';
        },
        kwTaxSurfaceDisplayCount(key) {
          if (this.kwTaxHasServerCounts) return Number(this.kwTaxSurfaceCounts?.[key] ?? 0);
          if (key === 'serp') return (this.selectedKeywordDetails?.current_pins || []).length;
          if (key === 'vault') return Number(this.totalDisplacedCount || 0);
          if (key === 'newborn') return Number(this.newbornScopedCount || 0);
          if (key === 'related') return Number(this.kwTaxSurfaceCounts?.related || 0);
          if (key === 'keywords') return this.kwTaxExplorerRows.filter((r) => Array.isArray(r.sources) && r.sources.some((s) => s !== 'annotation')).length;
          return Number(this.totalCatalogCount || 0);
        },
        async kwTaxSetSurface(surface) {
          const next = ['all', 'serp', 'vault', 'newborn', 'related', 'keywords'].includes(String(surface || '').trim().toLowerCase()) ? String(surface).trim().toLowerCase() : 'all';
          this.kwTaxSurface = next; this.kwTaxTreeFilter = ''; if (next === 'keywords') this.kwTaxPatternFilter = null;
          this.kwTaxStatusFilter = 'all'; this.kwTaxPage = 1; this.kwTaxPinsPage = 1; this.kwTaxSelectedSlugs = [];
          this.sharedMatrixTreeFilter = ''; this.sharedMatrixSelectedKey = ''; this.sharedMatrixInspectorPins = []; this._kwTaxResetRemotePins();
          await this.fetchKeywordTaxonomy(next);
        },
        async fetchKeywordTaxonomy(surface = null, options = {}) {
          const kwId = this.selectedKeyword?.id; if (!kwId) return null;
          const surf = ['all', 'serp', 'vault', 'newborn', 'related', 'keywords'].includes(String(surface || this.kwTaxSurface || 'all')) ? String(surface || this.kwTaxSurface || 'all') : 'all';
          const st = this._kwTaxStore();
          if (st.keywordId && st.keywordId !== String(kwId)) { st.surfaceCache = new Map(); st.pinsCache = new Map(); }
          if (!options.refresh && st.surfaceCache.has(surf)) {
            const hit = st.surfaceCache.get(surf); this._kwTaxIngestSurfacePayload(surf, hit); this.kwTaxLoadedForKeywordId = kwId;
            if (this.kwTaxViewMode === 'pins') await this.kwTaxFetchBranchPins({ resetPage: true });
            return hit;
          }
          const req = this._getReqGate('kwTaxonomy').next(); this.kwTaxLoading = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/taxonomy?surface=' + encodeURIComponent(surf)), req.signal ? { signal: req.signal } : undefined);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return null;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return null;
            if (res.ok && data && data.success !== false && Array.isArray(data.rows)) {
              st.surfaceCache.set(surf, data); this._kwTaxIngestSurfacePayload(surf, data); this.kwTaxLoadedForKeywordId = kwId;
              if (this.kwTaxViewMode === 'pins') await this.kwTaxFetchBranchPins({ resetPage: true });
              return data;
            }
            return null;
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return null;
            if (!options.silent) this.showToast('Failed to load keyword taxonomy: ' + err.message, 'error');
            return null;
          } finally { if (req.isCurrent()) this.kwTaxLoading = false; }
        },
        async kwTaxFetchBranchPins(options = {}) {
          const kwId = this.selectedKeyword?.id; const st = this._kwTaxStore();
          if (!kwId || !st.hasServerPayload) { this.kwTaxRemotePinsActive = false; return []; }
          const pf = this.kwTaxPatternFilter;
          const surf = (this.kwTaxSurface === 'keywords' ? 'all' : this.kwTaxSurface) || 'all';
          const tf = String(options.tree ?? this.kwTaxTreeFilter ?? '').trim();
          const sort = ['velocity', 'saves', 'age'].includes(String(options.sort ?? this.kwTaxPinsSort ?? 'velocity')) ? String(options.sort ?? this.kwTaxPinsSort ?? 'velocity') : 'velocity';
          const lim = Math.max(1, Math.min(100, Number(this.kwTaxRemotePinsLimit || 24)));
          const page = options.resetPage ? 1 : Math.max(1, Number(options.page ?? this.kwTaxPinsPage) || 1);
          const offset = (page - 1) * lim; const qTerm = String(this.kwTaxSearch || '').trim();
          this.kwTaxPinsSort = sort; this.kwTaxPinsPage = page;
          const pfKey = (pf && Array.isArray(pf.tags) && pf.tags.length) ? ('pf:' + (pf.mode || 'all') + ':' + pf.tags.join('|').toLowerCase()) : '';
          const cacheKey = ['bp', surf, pfKey || tf.toLowerCase(), pfKey ? '' : qTerm.toLowerCase(), sort, lim, offset].join('|');
          if (!options.refresh && st.pinsCache.has(cacheKey)) {
            const hit = st.pinsCache.get(cacheKey); this.kwTaxRemotePins = hit.pins; this.kwTaxRemotePinsTotal = hit.total; this.kwTaxRemotePinsActive = true; this.kwTaxPinsLoading = false; return hit.pins;
          }
          const req = this._getReqGate('kwTaxPins').next(); this.kwTaxPinsLoading = true;
          try {
            const qs = new URLSearchParams({ surface: surf, sort, limit: String(lim), offset: String(offset) });
            if (pf && Array.isArray(pf.tags) && pf.tags.length) {
              qs.set('tags', pf.tags.join('|'));
              qs.set('mode', pf.mode || 'all');
            } else {
              if (tf === this.STANDALONE_TREE_KEY) qs.set('standalone', 'true');
              else if (tf === this.UNMAPPED_TREE_KEY) {
                const tags = this._kwTaxBranchScopedRows(this.UNMAPPED_TREE_KEY).slice(0, 30).map((r) => r.label).filter(Boolean);
                if (tags.length) qs.set('tags', tags.join(','));
              } else if (tf) qs.set('branch', tf);
              if (qTerm) qs.set('term', qTerm);
            }
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/taxonomy/pins?' + qs.toString()), req.signal ? { signal: req.signal } : undefined);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return [];
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent() || !res.ok || data?.success === false || !Array.isArray(data?.pins)) return [];
            const pins = data.pins; const total = Number(data.total ?? pins.length);
            st.pinsCache.set(cacheKey, { pins, total }); this.kwTaxRemotePins = pins; this.kwTaxRemotePinsTotal = total; this.kwTaxRemotePinsActive = true; return pins;
          } catch (_) { return []; } finally { if (req.isCurrent()) this.kwTaxPinsLoading = false; }
        },
        _kwTaxRowStatus(row) { return row ? (row._isStandalone ? 'standalone' : this.kwTaxResolveStatus(row)) : 'pending'; },
        _kwTaxRowMatchesStatus(row, sf) { return (!sf || sf === 'all') ? true : (sf === 'standalone' ? Boolean(row._isStandalone) : (sf === 'mapped' ? this.kwTaxResolveStatus(row) === 'mapped' : this._kwTaxRowStatus(row) === sf)); },
        _kwTaxBranchScopedRows(tf) {
          const allRows = this.kwTaxExplorerRows; if (!tf) return allRows;
          const st = this._kwTaxStore(); const idx = st.hasServerPayload ? st.serverBranchIndex : st.localBranchIndex;
          const key = (tf === this.STANDALONE_TREE_KEY || tf === this.UNMAPPED_TREE_KEY) ? tf : this.taxSplitSegments(tf).map((s) => s.toLowerCase()).join(' > ');
          return idx.get(key) || [];
        },
        get kwTaxExplorerRows() { void this.kwTaxStoreVersion; const st = this._kwTaxStore(); return st.hasServerPayload ? st.serverRows : this._kwTaxBuildLocalExplorerRows(); },
        get kwTaxHierarchy() {
          void this.kwTaxStoreVersion; const st = this._kwTaxStore(); if (st.hasServerPayload) return st.serverHierarchy;
          const rows = this.kwTaxExplorerRows; const serpMap = this._kwTaxSerpAnnotationStats(); const rawExp = this._getKwRawTaxonomyExplorer();
          if (st.hierRefs && st.hierRefs[0] === rows && st.hierRefs[1] === serpMap && st.hierRefs[2] === rawExp) return st.hierarchy;
          let hier = this.taxBuildClientHierarchy(rows, serpMap);
          if (hier.roots.length === 0 && !hier.standalone) hier = this.taxNormalizeHierarchy(rawExp?.taxonomy_hierarchy, [], rawExp?.category_trees || [], null);
          st.hierRefs = [rows, serpMap, rawExp]; st.hierarchy = hier; st.nodeMap = this._kwTaxBuildNodeMap(hier); return hier;
        },
        get kwTaxTopNiches() { return this.kwTaxHierarchy.top_niches; },
        get kwTaxCategoryTrees() { return this.kwTaxTopNiches.map((n) => ({ ...n, category_tree: n.path, leaf: n.name, term_count: n.annotation_count })); },
        get kwTaxStandaloneBucket() {
          const st = this.kwTaxHierarchy.standalone; if (st && st.annotation_count > 0) return st;
          const cnt = Number(this._getKwRawTaxonomyExplorer()?.standalone_count || 0);
          return cnt > 0 ? { path: this.STANDALONE_TREE_KEY, name: 'Standalone Interests', annotation_count: cnt, pin_count: 0, velocity_sum: null } : null;
        },
        get kwTaxUnmappedBucket() {
          const rows = this._kwTaxBranchScopedRows(this.UNMAPPED_TREE_KEY); if (!rows.length) return null;
          let pendCnt = 0; let unmCnt = 0;
          for (let i = 0; i < rows.length; i++) { const s = this.kwTaxResolveStatus(rows[i]); if (s === 'unmapped') unmCnt++; else if (s === 'pending') pendCnt++; }
          const st = this._kwTaxStore(); let pinCount = 0; let sum = 0; let vn = 0;
          if (st.hasServerPayload) {
            for (const r of rows) { pinCount += Number(r.pin_count || 0); if (r.daily_save_velocity != null) { sum += Math.max(0, Number(r.daily_save_velocity)); vn++; } }
          } else {
            const serpMap = this._kwTaxSerpAnnotationStats(); const pinVel = new Map();
            for (const r of rows) for (const p of (serpMap.get(r.slug)?.pins || [])) {
              const pid = String(p?.pin_id || '').trim(); if (!pid) continue;
              const rv = p?.daily_save_velocity; const v = (rv !== null && rv !== undefined && rv !== '' && Number.isFinite(Number(rv))) ? Math.max(0, Number(rv)) : null;
              if (!pinVel.has(pid) || (pinVel.get(pid) === null && v !== null)) pinVel.set(pid, v);
            }
            pinCount = pinVel.size; for (const v of pinVel.values()) if (v !== null) { sum += v; vn++; }
          }
          return { path: this.UNMAPPED_TREE_KEY, name: this.kwTaxUnmappedCapsuleLabel(pendCnt, unmCnt), annotation_count: rows.length, pin_count: pinCount, velocity_sum: vn > 0 ? Math.round(sum * 10) / 10 : null, child_count: 0, kind: 'unmapped' };
        },
        kwTaxPruneMicroLeaves(nodes) { return Array.isArray(nodes) ? nodes.filter((n) => n && typeof n === 'object' && !(Number(n.depth ?? 0) >= 1 && !(Array.isArray(n.children) && n.children.length) && Number(n.annotation_count ?? n.term_count ?? 0) <= 1 && Number(n.pin_count ?? 0) <= 1)) : []; },
        _kwTaxActiveNode() {
          const tf = String(this.kwTaxTreeFilter || '').trim(); if (!tf || tf === this.STANDALONE_TREE_KEY || tf === this.UNMAPPED_TREE_KEY) return null;
          void this.kwTaxHierarchy; const st = this._kwTaxStore();
          return (st.hasServerPayload ? st.serverNodeMap : st.nodeMap).get(this.taxSplitSegments(tf).map((s) => s.toLowerCase()).join(' > ')) || null;
        },
        get kwTaxBreadcrumbTrail() {
          const tf = String(this.kwTaxTreeFilter || '').trim(); if (!tf) return [];
          if (tf === this.STANDALONE_TREE_KEY) return [{ name: 'Standalone', path: this.STANDALONE_TREE_KEY, isCurrent: true }];
          if (tf === this.UNMAPPED_TREE_KEY) return [{ name: this.kwTaxUnmappedBucket?.name || this.kwTaxUnmappedCapsuleLabel(this.kwTaxStatusCounts.pending, this.kwTaxStatusCounts.unmapped), path: this.UNMAPPED_TREE_KEY, isCurrent: true }];
          const segs = this.taxSplitSegments(tf); return segs.map((name, idx) => ({ name, path: segs.slice(0, idx + 1).join(' > '), isCurrent: idx === segs.length - 1 }));
        },
        get kwTaxSubNicheCapsules() {
          const tf = String(this.kwTaxTreeFilter || '').trim();
          const toCap = (n, depth) => ({ path: n.path, name: n.name, depth, annotation_count: Number(n.annotation_count || 0), pin_count: Number(n.pin_count || 0), velocity_sum: n.velocity_sum ?? null, child_count: Array.isArray(n.children) ? n.children.length : 0, kind: 'branch' });
          if (!tf) {
            const caps = (this.kwTaxHierarchy.roots || []).map((n) => toCap(n, 0));
            const st = this.kwTaxStandaloneBucket; if (st && st.annotation_count > 0) caps.push({ ...st, name: 'Standalone', depth: 0, child_count: 0, kind: 'standalone' });
            const unm = this.kwTaxUnmappedBucket; if (unm && unm.annotation_count > 0) caps.push(unm);
            return caps;
          }
          if (tf === this.STANDALONE_TREE_KEY || tf === this.UNMAPPED_TREE_KEY) return [];
          return this.kwTaxPruneMicroLeaves(Array.isArray(this._kwTaxActiveNode()?.children) ? this._kwTaxActiveNode().children : []).map((n) => toCap(n, Number(n.depth ?? 1)));
        },
        get kwTaxFoldedMicroLeafCount() {
          const active = this._kwTaxActiveNode(); if (!active) return 0;
          const kids = Array.isArray(active.children) ? active.children : [];
          return Number(active.folded_micro_leaf_count || 0) + Math.max(0, kids.length - this.kwTaxPruneMicroLeaves(kids).length);
        },
        get kwTaxStatusCounts() {
          const scoped = this._kwTaxBranchScopedRows(String(this.kwTaxTreeFilter || '').trim());
          const counts = { all: scoped.length, mapped: 0, standalone: 0, pending: 0, unmapped: 0 };
          for (let i = 0; i < scoped.length; i++) {
            const r = scoped[i]; if (r._isStandalone) counts.standalone++;
            const st = this.kwTaxResolveStatus(r); if (st === 'mapped') counts.mapped++; else if (st === 'unmapped') counts.unmapped++; else counts.pending++;
          }
          return counts;
        },
        get kwTaxSummaryCounts() {
          if (!this.kwTaxTreeFilter && this.kwTaxSummary) return { total: this.kwTaxSummary.total_terms, mapped: this.kwTaxSummary.mapped_terms, unmapped: this.kwTaxSummary.unmapped_terms, pending: this.kwTaxSummary.pending_terms };
          const c = this.kwTaxStatusCounts; return { total: c.all, mapped: c.mapped, unmapped: c.unmapped, pending: c.pending };
        },
        get kwTaxActiveBranchSummary() {
          const tf = String(this.kwTaxTreeFilter || '').trim(); const active = this._kwTaxActiveNode();
          let velocity = active ? (active.velocity_sum ?? null) : null;
          if (!tf && !this.kwTaxRemotePinsActive) {
            let sum = 0; let vn = 0;
            for (const p of this.kwTaxBranchPinsAll) { const rv = p?.daily_save_velocity; if (rv !== null && rv !== undefined && rv !== '' && Number.isFinite(Number(rv))) { sum += Math.max(0, Number(rv)); vn++; } }
            velocity = vn > 0 ? Math.round(sum * 10) / 10 : null;
          } else if (tf === this.STANDALONE_TREE_KEY) velocity = this.kwTaxStandaloneBucket?.velocity_sum ?? null;
          else if (tf === this.UNMAPPED_TREE_KEY) velocity = this.kwTaxUnmappedBucket?.velocity_sum ?? null;
          return { terms: this.kwTaxFilteredRows.length, pins: this.kwTaxRemotePinsActive ? this.kwTaxRemotePinsTotal : (active && this._kwTaxStore().hasServerPayload ? Number(active.pin_count || 0) : this.kwTaxBranchPinsTotal), velocity };
        },
        kwTaxBranchDisplayLabel(tree) { const c = String(tree || '').trim(); return c === this.UNMAPPED_TREE_KEY ? (this.kwTaxUnmappedBucket?.name || 'Unmapped') : this.taxBranchLabel(c); },
        kwTaxClearTreeFilter() { this.kwTaxPatternFilter = null; this.kwTaxSelectBranch(''); },
        kwTaxClearPatternFilter() {
          if (!this.kwTaxPatternFilter) return;
          this.kwTaxPatternFilter = null; this.kwTaxPinsPage = 1;
          if (this.kwTaxViewMode === 'pins' && this._kwTaxStore().hasServerPayload) this.kwTaxFetchBranchPins({ resetPage: true });
        },
        kwTaxPatternBadge() { const pf = this.kwTaxPatternFilter; return !pf ? '' : (pf.mode === 'modifier' ? 'Intent Modifier' : (pf.tab === 'pairs' ? 'Pair Pattern' : (pf.tab === 'triplets' ? 'Triplet Pattern' : 'Pattern'))); },
        kwTaxSelectBranch(tree) {
          const clean = String(tree || '').trim(); this.kwTaxPatternFilter = null; this.kwTaxTreeFilter = clean; this.kwTaxPage = 1; this.kwTaxPinsPage = 1;
          this.sharedMatrixTreeFilter = clean === this.UNMAPPED_TREE_KEY ? '' : clean;
          if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
          if (this.kwTaxViewMode === 'pins' && this._kwTaxStore().hasServerPayload) this.kwTaxFetchBranchPins({ tree: clean, resetPage: true });
        },
        setKeywordTreeFilter(tree) { const c = String(tree || '').trim(); this.kwTaxSelectBranch(this.kwTaxTreeFilter === c ? '' : c); },
        setKwTaxStatusFilter(status) { this.kwTaxStatusFilter = ['all', 'mapped', 'standalone', 'pending', 'unmapped'].includes(status) ? status : 'all'; this.kwTaxPage = 1; this.kwTaxPinsPage = 1; },
        kwTaxSetViewMode(mode) { this.kwTaxViewMode = mode === 'pins' ? 'pins' : 'terms'; if (this.kwTaxViewMode === 'pins' && this._kwTaxStore().hasServerPayload) this.kwTaxFetchBranchPins({ resetPage: true }); },
        kwTaxInspectBranchPins(tree) { const c = String(tree || '').trim(); if (!c) return; this.kwTaxViewMode = 'pins'; this.kwTaxSelectBranch(c); },
        kwTaxSetPinsSort(sort) { const clean = ['velocity', 'saves', 'age'].includes(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity'; this.kwTaxPinsSort = clean; this.kwTaxPinsPage = 1; if (this._kwTaxStore().hasServerPayload) this.kwTaxFetchBranchPins({ sort: clean, resetPage: true }); },
        kwTaxSetPinsPage(page) { const safe = Math.max(1, Math.min(this.kwTaxPinsTotalPages, Number(page) || 1)); this.kwTaxPinsPage = safe; if (this._kwTaxStore().hasServerPayload) this.kwTaxFetchBranchPins({ page: safe }); },

        get kwTaxFilteredRows() {
          const tf = String(this.kwTaxTreeFilter || '').trim(); const baseRows = this._kwTaxBranchScopedRows(tf);
          const sf = String(this.kwTaxStatusFilter || 'all'); const srcF = String(this.kwTaxSourceFilter || 'all');
          const q = String(this.kwTaxSearch || '').trim().toLowerCase(); const sort = this.kwTaxSort || 'velocity'; const st = this._kwTaxStore();
          const filtKey = [tf, sf, srcF, q, sort, this.kwTaxStoreVersion || 0].join('\\u001f');
          if (st.filtRowsRef === baseRows && st.filtKey === filtKey) return st.filtRows;
          let rows = baseRows;
          if (sf !== 'all') rows = rows.filter((r) => this._kwTaxRowMatchesStatus(r, sf));
          if (srcF !== 'all') rows = rows.filter((r) => Array.isArray(r.sources) && r.sources.includes(srcF));
          if (q) rows = rows.filter((r) => (r._searchBlob || '').indexOf(q) !== -1);
          const sorted = rows === baseRows ? [...rows] : rows;
          const nv = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : -1e15);
          sorted.sort((a, b) => sort === 'volume' ? ((nv(b.search_volume) - nv(a.search_volume)) || (b.pin_count - a.pin_count)) : (sort === 'pin_count' ? ((b.pin_count - a.pin_count) || (nv(b.daily_save_velocity) - nv(a.daily_save_velocity))) : (sort === 'label' ? a.label.localeCompare(b.label) : ((nv(b.daily_save_velocity) - nv(a.daily_save_velocity)) || (b.pin_count - a.pin_count) || (nv(b.search_volume) - nv(a.search_volume))))));
          st.filtRowsRef = baseRows; st.filtKey = filtKey; st.filtRows = sorted; return sorted;
        },
        get kwTaxBranchPinsAll() {
          const pf = this.kwTaxPatternFilter;
          const tf = String(this.kwTaxTreeFilter || '').trim(); const serpMap = this._kwTaxSerpAnnotationStats();
          const sourceRows = tf ? this._kwTaxBranchScopedRows(tf) : this.kwTaxFilteredRows;
          const sort = String(this.kwTaxPinsSort || 'velocity'); const st = this._kwTaxStore();
          const pfSig = (pf && Array.isArray(pf.tags) && pf.tags.length) ? (pf.mode + ':' + pf.tags.join('|').toLowerCase()) : '';
          const pinsKey = [pfSig, tf, sort, tf ? '' : this.kwTaxStatusFilter, tf ? '' : this.kwTaxSourceFilter, tf ? '' : this.kwTaxSearch].join('\\u001f');
          const rowsAnchor = tf ? this.kwTaxExplorerRows : sourceRows;
          if (st.pinsKey === pinsKey && st.pinsRowsRef === rowsAnchor && st.pinsSerpRef === serpMap) return st.branchPinsAll;
          const byPin = new Map();
          if (pfSig) {
            const reqSlugs = pf.tags.map((t) => this.kwTaxSlugify(t)).filter(Boolean);
            const pool = this.allCombinedPins.length ? this.allCombinedPins : (this.selectedKeywordDetails?.current_pins || []);
            for (const pin of pool) {
              if (pin?.is_newborn_only && pin?.is_repin === true) continue;
              const pid = String(pin?.pin_id || '').trim(); if (!pid || byPin.has(pid)) continue;
              const pTagSlugs = this.getPinVisualTags(pin).map((t) => this.kwTaxSlugify(t)).filter(Boolean);
              let ok = false;
              if (pf.mode === 'modifier') {
                const s = reqSlugs[0]; const tSlug = this.kwTaxSlugify(pin?.title || '');
                ok = Boolean(s && (('-' + tSlug + '-').includes('-' + s + '-') || pTagSlugs.some((ts) => ('-' + ts + '-').includes('-' + s + '-'))));
              } else {
                const set = new Set(pTagSlugs);
                ok = reqSlugs.length > 0 && reqSlugs.every((rs) => set.has(rs));
              }
              if (ok) byPin.set(pid, { ...pin, matching_tags: pf.tags.slice(), surface_badge: this.kwTaxPinProvenanceBadge(pin) });
            }
          } else {
            for (const r of sourceRows) {
              const hit = r.slug ? serpMap.get(r.slug) : null; if (!hit || !hit.pins.length) continue;
              for (const pin of hit.pins) {
                const pid = String(pin?.pin_id || '').trim(); if (!pid) continue;
                let entry = byPin.get(pid);
                if (!entry) { entry = { ...pin, matching_tags: [r.label], surface_badge: this.kwTaxPinProvenanceBadge(pin) }; byPin.set(pid, entry); }
                else if (!entry.matching_tags.includes(r.label)) entry.matching_tags.push(r.label);
              }
            }
          }
          const out = Array.from(byPin.values());
          const nv = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : -1e15);
          out.sort((a, b) => sort === 'saves' ? ((nv(b.save_count ?? b.metadata?.raw_saves) - nv(a.save_count ?? a.metadata?.raw_saves)) || (nv(b.daily_save_velocity) - nv(a.daily_save_velocity)) || (this.getEffectiveSortRank(a) - this.getEffectiveSortRank(b))) : (sort === 'age' ? (((new Date(this.getPinCreatedDate(b) || 0).getTime() || 0) - (new Date(this.getPinCreatedDate(a) || 0).getTime() || 0)) || (nv(b.daily_save_velocity) - nv(a.daily_save_velocity))) : ((nv(b.daily_save_velocity) - nv(a.daily_save_velocity)) || (nv(b.save_count ?? b.metadata?.raw_saves) - nv(a.save_count ?? a.metadata?.raw_saves)) || (this.getEffectiveSortRank(a) - this.getEffectiveSortRank(b)))));
          st.pinsKey = pinsKey; st.pinsRowsRef = rowsAnchor; st.pinsSerpRef = serpMap; st.branchPinsAll = out; return out;
        },
        get kwTaxBranchPinsTotal() { return this.kwTaxRemotePinsActive ? Number(this.kwTaxRemotePinsTotal || 0) : this.kwTaxBranchPinsAll.length; },
        get kwTaxPinsTotalPages() { return Math.max(1, Math.ceil(this.kwTaxBranchPinsTotal / Math.max(1, Number(this.kwTaxRemotePinsActive ? this.kwTaxRemotePinsLimit : (this.kwTaxPinsPageSize || 48))))); },
        get kwTaxPinsEffectivePage() { return Math.min(Math.max(1, Number(this.kwTaxPinsPage) || 1), this.kwTaxPinsTotalPages); },
        get kwTaxBranchPins() { if (this.kwTaxRemotePinsActive) return this.kwTaxRemotePins; const sz = Math.max(1, Number(this.kwTaxPinsPageSize || 48)); const start = (this.kwTaxPinsEffectivePage - 1) * sz; return this.kwTaxBranchPinsAll.slice(start, start + sz); },
        get kwTaxTotalPages() { return Math.max(1, Math.ceil(this.kwTaxFilteredRows.length / Number(this.kwTaxPageSize || 25))); },
        get kwTaxEffectivePage() { return Math.min(Math.max(1, Number(this.kwTaxPage) || 1), this.kwTaxTotalPages); },
        get kwTaxPaginatedRows() { const sz = Math.max(1, Number(this.kwTaxPageSize || 25)); const start = (this.kwTaxEffectivePage - 1) * sz; return this.kwTaxFilteredRows.slice(start, start + sz); },
        kwTaxToggleSelect(slug) { this.kwTaxSelectedSlugs = this.kwTaxSelectedSlugs.includes(slug) ? this.kwTaxSelectedSlugs.filter((s) => s !== slug) : [...this.kwTaxSelectedSlugs, slug]; },
        kwTaxToggleSelectAll() {
          const pageSlugs = this.kwTaxPaginatedRows.map((r) => r.slug);
          const allSel = pageSlugs.length > 0 && pageSlugs.every((s) => this.kwTaxSelectedSlugs.includes(s));
          this.kwTaxSelectedSlugs = allSel ? this.kwTaxSelectedSlugs.filter((s) => !pageSlugs.includes(s)) : Array.from(new Set([...this.kwTaxSelectedSlugs, ...pageSlugs]));
        },
        kwTaxClearSelection() { this.kwTaxSelectedSlugs = []; },
        _kwTaxSelectedTerms() { const sel = new Set(this.kwTaxSelectedSlugs || []); return Array.from(new Set(this.kwTaxExplorerRows.filter((r) => sel.has(r.slug)).map((r) => this.decodeText(r.track_term || r.term || r.label || '').trim()).filter(Boolean))); },
        async _kwTaxPostBulk(url, body, okMsg, errPrefix, afterFn) {
          this.kwTaxBulkBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl(url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const data = await res.json().catch(() => ({})); if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast(okMsg, 'success'); this.kwTaxClearSelection(); await afterFn();
          } catch (err) { this.showToast(errPrefix + ': ' + err.message, 'error'); } finally { this.kwTaxBulkBusy = false; }
        },
        async kwTaxTrackSelected() {
          const terms = this._kwTaxSelectedTerms(); if (!terms.length || this.kwTaxBulkBusy) return;
          await this._kwTaxPostBulk('/api/keywords/intake', { keywords: terms, folder_id: this.activeFolderId || null, run_expansion: false, run_serp: false, extract_newborn_pins: false, run_newborn: false }, 'Tracked ' + terms.length + ' keyword(s).', 'Track keywords failed', () => this.fetchKeywords(true));
        },
        async kwTaxAddSelectedToCampaign() {
          const terms = this._kwTaxSelectedTerms(); if (!terms.length || this.kwTaxBulkBusy) return;
          const folderId = Number(this.activeFolderId || this.kwTaxCampaignFolderId || this.folders?.[0]?.id || 0);
          if (!folderId) { this.showToast('Select or create a campaign first.', 'warning'); return; }
          await this._kwTaxPostBulk('/api/folders/' + encodeURIComponent(folderId) + '/items', { keywords: terms }, 'Added ' + terms.length + ' keyword(s) to campaign.', 'Add to campaign failed', () => Promise.all([this.fetchKeywords(true), this.fetchFolders()]));
        },
        kwTaxCopySelected() { const terms = this._kwTaxSelectedTerms(); if (terms.length) this.copyToClipboard(terms.join('\\n'), 'Copied ' + terms.length + ' term(s).'); },
        async triggerKeywordTaxonomySync(forceRefresh = false) {
          const kwId = this.selectedKeyword?.id; if (!kwId || this.kwTaxSyncBusy) return;
          this.kwTaxSyncBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/taxonomy/sync'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force_refresh: Boolean(forceRefresh) }) });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 || res.status === 429) { this.showToast(data?.message || (res.status === 503 ? 'Taxonomy sync requires background automation credentials.' : 'Pinterest rate limit active. Retry shortly.'), res.status === 503 ? 'error' : 'warning'); return; }
            if (!res.ok && res.status !== 202) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            if (res.status === 202 || data?.queued || data?.execution_mode === 'fleet') this.showToast('Taxonomy sync queued via Zero-Cookie background harvester.', 'success');
            else {
              this.showToast('Taxonomy dictionary synced.', 'success');
              const st = this._kwTaxStore(); st.surfaceCache = new Map(); st.pinsCache = new Map();
              await this.selectKeyword(this.selectedKeyword, false);
              if (this.activeTab === 'intelligence') await this.fetchKeywordTaxonomy(this.kwTaxSurface, { refresh: true });
            }
          } catch (err) { this.showToast('Taxonomy sync failed: ' + err.message, 'error'); } finally { this.kwTaxSyncBusy = false; }
        }`;
}
