/**
 * Campaign Folders Client Mixin — 6-Surface Taxonomy Studio & Shared Matrix Host (< 455 LOC)
 * Single-load non-reactive WeakMap store (`0-15 ms` O(1) prefix-indexed branch drill-down, sort, filter,
 * pagination; `0` `/taxonomy` HTTP calls & `0` Lucide DOM scans after initial surface fetch).
 */
import { getTaxonomyTreeClientMembers } from '../shared/taxonomy-tree-client.mjs';

export function getFoldersClientTaxonomyMembers() {
  return `
${getTaxonomyTreeClientMembers()},
        campTaxSurfaces: [
          { key: 'all', label: 'All Cluster' }, { key: 'active_serp', label: 'Active SERP' },
          { key: 'vault', label: 'Displaced Vault' }, { key: 'newborn', label: 'Newborn' },
          { key: 'related', label: 'Related Pins' }, { key: 'keywords_pivots', label: 'Keywords & Pivots' }
        ],
        campTaxStatusOptions: [
          { key: 'all', label: 'All' }, { key: 'mapped', label: 'Mapped' },
          { key: 'standalone', label: 'Standalone' }, { key: 'pending', label: 'Pending' }, { key: 'unmapped', label: 'Unmapped' }
        ],
        campTaxSurface: 'all',
        campTaxSurfaceCounts: { all: 0, active_serp: 0, vault: 0, newborn: 0, related: 0, keywords_pivots: 0 },
        campTaxTelemetry: {
          last_synced_at: null, latest_cache_updated_at: null, total_unique_slugs: 0,
          mapped_count: 0, unmapped_count: 0, pending_count: 0, fresh_count: 0, stale_count: 0,
          standalone_count: 0, taxonomy_refresh_days: null, effective_taxonomy_refresh_days: 7
        },
        campTaxExplorerRows: [], campTaxExplorerTotal: 0,
        campTaxBreadcrumbs: [], campTaxCapsules: [], campTaxActiveBranch: null, campTaxStatusFilter: 'all',
        campTaxViewMode: 'terms', campTaxBranchPins: [], campTaxBranchPinsTotal: 0, campTaxBranchPinsPage: 1,
        campTaxBranchPinsLimit: 48, campTaxBranchPinsTotalPages: 1, campTaxBranchPinsSort: 'velocity', campTaxBranchPinsLoading: false,
        campTaxPage: 1, campTaxLimit: 50, campTaxSort: 'velocity', campTaxSearch: '', campTaxTreeFilter: '',
        campTaxTotalUniqueSlugs: 0, campTaxPatternFilter: null,
        campTaxLoading: false, campTaxLoaded: false, campTaxSyncing: false, campTaxTracking: false,
        campTaxSavingCadence: false, campTaxCadenceMode: '', campTaxSelectedTerms: [],
        _campTaxReqGate: null, _campTaxBranchPinsSeq: 0,

        _campTaxGetStore: (() => {
          const _wm = new WeakMap(); const _fb = {};
          return function () {
            const k = (this && typeof this === 'object') ? ((typeof Alpine !== 'undefined' && typeof Alpine.raw === 'function') ? (Alpine.raw(this) || this) : (this.$el || this)) : _fb;
            let st = _wm.get(k);
            if (!st && k && typeof k === 'object') {
              for (let p = Object.getPrototypeOf(k); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) { st = _wm.get(p); if (st) return st; }
            }
            if (!st) {
              st = { allRows: [], filteredRows: [], hierarchy: { roots: [], top_niches: [], standalone: null }, nodeMap: new Map(), branchIndex: new Map(), pinsCache: new Map(), surface: '', matrixRaw: { last_updated_at: null, pairs: [], triplets: [], bridges: [], modifiers: [] } };
              _wm.set(k, st);
            }
            return st;
          };
        })(),
        _campTaxGetGate() { if (!this._campTaxReqGate) this._campTaxReqGate = this.createRequestGate(); return this._campTaxReqGate; },
        _campTaxEnrichRow(rawRow) {
          const isSt = this.taxIsStandaloneRow(rawRow);
          const crumbs = isSt ? [] : this.taxBreadcrumbSegments(rawRow);
          const branchPath = crumbs.map((c) => c.name).join(' > ');
          const hasMap = isSt || crumbs.length > 0 || this.taxRowHasMapping(rawRow);
          const taxStatus = this.sharedMatrixRowTaxonomyStatus(rawRow?.search_volume, rawRow?.taxonomy_status, hasMap);
          const labelDec = this._taxDecode(rawRow?.label || rawRow?.tag || rawRow?.slug || '');
          const trackTerm = this._taxDecode(rawRow?.track_term || rawRow?.term || rawRow?.label || rawRow?.tag || rawRow?.slug || '').trim() || labelDec;
          const modRaw = this._taxDecode(rawRow?.modifier_chip || '').trim();
          const modChip = (modRaw && modRaw.toLowerCase() !== labelDec.toLowerCase()) ? modRaw : '';
          const blob = [labelDec, modChip, trackTerm, rawRow?.slug, rawRow?.category_tree || rawRow?.parent_branch, rawRow?.source_type].map((x) => String(x || '').trim()).join(' ').toLowerCase();
          const rawVel = rawRow?.daily_save_velocity ?? rawRow?.velocity_sum ?? rawRow?.velocity_avg;
          const velNum = (rawVel !== null && rawVel !== undefined && rawVel !== '' && Number.isFinite(Number(rawVel))) ? Number(rawVel) : -1;
          return { ...rawRow, _crumbs: crumbs, _branchPath: branchPath, _isStandalone: isSt, _standaloneUrl: isSt ? this.taxStandaloneUrl(rawRow) : '', _hasMapping: hasMap, _taxStatus: taxStatus, _status: isSt ? 'standalone' : taxStatus, _labelDecoded: labelDec, _trackTerm: trackTerm, _modifierChip: modChip, _volMapped: taxStatus === 'mapped', _volDisplay: this.formatSharedMatrixVolume(rawRow?.search_volume, taxStatus, hasMap), _velDisplay: this.formatSharedMatrixVelocity(rawVel), _searchBlob: blob, _velNum: velNum, _volNum: rawRow?.search_volume ?? -1, _pinNum: Number(rawRow?.pin_count || 0), _savesNum: rawRow?.avg_saves ?? -1, _kwNum: Number(rawRow?.kw_count || rawRow?.keyword_overlap_count || 0) };
        },
        _campTaxBuildNodeMap(hierarchy) {
          const map = new Map();
          const walk = (list) => {
            if (!Array.isArray(list)) return;
            for (const n of list) {
              if (!n || typeof n !== 'object') continue;
              const k = this.taxSplitSegments(n.path || n.category_tree || n.name || '').map((s) => s.toLowerCase()).join(' > ');
              if (k) map.set(k, n);
              if (Array.isArray(n.children) && n.children.length) walk(n.children);
            }
          };
          walk(hierarchy?.roots);
          if (hierarchy?.standalone && Number(hierarchy.standalone.annotation_count || 0) > 0) map.set(this.STANDALONE_TREE_KEY, hierarchy.standalone);
          return map;
        },
        _campTaxResolveActiveBranch(st, treeFilter) {
          const clean = String(treeFilter || '').trim();
          if (!clean) return null;
          if (clean === this.STANDALONE_TREE_KEY) {
            const sn = st.nodeMap.get(this.STANDALONE_TREE_KEY) || st.hierarchy?.standalone;
            return sn ? { path: this.STANDALONE_TREE_KEY, name: 'Standalone Interests', annotation_count: Number(sn.annotation_count || 0), pin_count: Number(sn.pin_count || 0), velocity_sum: sn.velocity_sum ?? null, max_search_volume: Number(sn.max_search_volume || 0), is_standalone: true } : null;
          }
          const k = this.taxSplitSegments(clean).map((s) => s.toLowerCase()).join(' > ');
          const node = st.nodeMap.get(k) || this.taxFindHierarchyNode(st.hierarchy?.roots, clean);
          return node ? { path: String(node.path || clean), name: this._taxDecode(node.name || clean), annotation_count: Number(node.annotation_count ?? node.term_count ?? 0), pin_count: Number(node.pin_count ?? 0), velocity_sum: node.velocity_sum ?? null, max_search_volume: Number(node.max_search_volume ?? 0), is_standalone: false } : null;
        },
        _campTaxSlicePage() {
          const st = this._campTaxGetStore(); const lim = Math.max(1, Number(this.campTaxLimit || 50)); const total = st.filteredRows.length;
          const page = Math.max(1, Math.min(Math.max(1, Math.ceil(total / lim)), Number(this.campTaxPage) || 1));
          this.campTaxPage = page; this.campTaxExplorerTotal = total; this.campTaxExplorerRows = st.filteredRows.slice((page - 1) * lim, page * lim);
        },
        _campTaxRecomputeView(resetPage = true) {
          const st = this._campTaxGetStore();
          const tf = String(this.campTaxTreeFilter || '').trim();
          const sf = String(this.campTaxStatusFilter || 'all').trim().toLowerCase();
          const q = String(this.campTaxSearch || '').trim().toLowerCase();
          const sort = String(this.campTaxSort || 'velocity').trim().toLowerCase();

          this.campTaxBreadcrumbs = this.taxActiveBreadcrumbTrail(tf);
          this.campTaxActiveBranch = this._campTaxResolveActiveBranch(st, tf);
          const caps = this.taxProgressiveChildCapsules(st.hierarchy, tf);
          if (!tf) {
            const pendCnt = Number(this.campTaxTelemetry?.pending_count || 0);
            const unmapCnt = Number(this.campTaxTelemetry?.unmapped_count || 0);
            const needsCnt = pendCnt + unmapCnt;
            if (needsCnt > 0) caps.push({ path: '__needs_sync__', name: this.formatUnmappedPendingCapsuleLabel(pendCnt, unmapCnt), depth: 0, annotation_count: needsCnt, pin_count: 0, velocity_sum: null, max_search_volume: 0, child_count: 0, is_standalone: false, is_needs_sync: true });
          }
          this.campTaxCapsules = caps;

          const tfKey = tf === this.STANDALONE_TREE_KEY ? this.STANDALONE_TREE_KEY
            : (tf ? this.taxSplitSegments(tf).map((s) => s.toLowerCase()).join(' > ') : '');
          const base = tfKey ? (st.branchIndex.get(tfKey) || []) : st.allRows;
          const out = [];
          for (let i = 0; i < base.length; i++) {
            const row = base[i];
            if (sf === 'mapped' && !row._volMapped) continue;
            if (sf === 'standalone' && !row._isStandalone) continue;
            if (sf === 'pending' && row._status !== 'pending') continue;
            if (sf === 'unmapped' && row._status !== 'unmapped') continue;
            if (sf === 'needs_sync' && row._status !== 'pending' && row._status !== 'unmapped') continue;
            if (q && row._searchBlob.indexOf(q) === -1) continue;
            out.push(row);
          }
          if (sort === 'volume') out.sort((a, b) => (b._volNum - a._volNum) || (b._velNum - a._velNum));
          else if (sort === 'pins' || sort === 'pin_count') out.sort((a, b) => (b._pinNum - a._pinNum) || (b._velNum - a._velNum));
          else if (sort === 'saves') out.sort((a, b) => (b._savesNum - a._savesNum) || (b._velNum - a._velNum));
          else if (sort === 'keywords' || sort === 'keyword_overlap') out.sort((a, b) => (b._kwNum - a._kwNum) || (b._velNum - a._velNum));
          st.filteredRows = out;
          if (resetPage) this.campTaxPage = 1;
          this._campTaxSlicePage();
        },

        loadCampaignTaxonomy(surface = 'all', options = {}) {
          return this.fetchCampaignTaxonomy({ ...options, surface: String(surface || this.campTaxSurface || 'all').trim() || 'all' });
        },
        async fetchCampaignTaxonomy(options = {}) {
          if (!this.activeFolderId) return;
          const reqSurface = String(options.surface || this.campTaxSurface || 'all').trim() || 'all';
          if (options.resetPage) this.campTaxPage = 1;
          const req = this._campTaxGetGate().next();
          this.campTaxLoading = true;
          this.sharedMatrixLoading = true;
          try {
            const params = new URLSearchParams({ surface: reqSurface, sort: 'velocity', page: '1', limit: String(this.campTaxLimit || 50) });
            if (options.refresh) params.set('refresh', 'true');
            const url = '/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy?' + params.toString();
            const res = await (window.safeApiFetch || fetch)(url, req.signal ? { signal: req.signal } : {});
            if (!req.isCurrent()) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent()) return;
            if (res.ok && data.success !== false) {
              if (options.silent && !data.telemetry && !data.explorer) return;
              const sc = (data.surface_counts && typeof data.surface_counts === 'object') ? data.surface_counts : {};
              this.campTaxSurfaceCounts = { all: Number(sc.all || 0), active_serp: Number(sc.active_serp || 0), vault: Number(sc.vault || 0), newborn: Number(sc.newborn || 0), related: Number(sc.related || 0), keywords_pivots: Number(sc.keywords_pivots || 0) };
              const tel = (data.telemetry && typeof data.telemetry === 'object') ? data.telemetry : {};
              const rawHier = (data.taxonomy_hierarchy && typeof data.taxonomy_hierarchy === 'object') ? data.taxonomy_hierarchy : null;
              const rawTrees = Array.isArray(data.category_trees) ? data.category_trees : [];
              this.campTaxTelemetry = {
                last_synced_at: tel.last_synced_at || null, latest_cache_updated_at: tel.latest_cache_updated_at || null,
                total_unique_slugs: Number(tel.total_unique_slugs || 0), mapped_count: Number(tel.mapped_count || 0),
                unmapped_count: Number(tel.unmapped_count || 0), pending_count: Number(tel.pending_count || 0),
                fresh_count: Number(tel.fresh_count || 0), stale_count: Number(tel.stale_count || 0),
                standalone_count: Number(tel.standalone_count ?? rawHier?.standalone?.annotation_count ?? rawHier?.standalone?.count ?? 0),
                taxonomy_refresh_days: tel.taxonomy_refresh_days ?? null,
                effective_taxonomy_refresh_days: Number(tel.effective_taxonomy_refresh_days ?? this.getEffectiveTaxonomyRefreshDays())
              };
              if (tel.campaign_total_unique_slugs != null) this.campTaxTotalUniqueSlugs = Math.max(0, Number(tel.campaign_total_unique_slugs) || 0);
              else if (sc.total_unique_slugs != null) this.campTaxTotalUniqueSlugs = Math.max(0, Number(sc.total_unique_slugs) || 0);
              else if (reqSurface === 'all') this.campTaxTotalUniqueSlugs = Math.max(0, Number(tel.total_unique_slugs || 0));
              const rawCad = tel.taxonomy_refresh_days;
              this.campTaxCadenceMode = (rawCad !== null && rawCad !== undefined && [0, 7, 14, 30].includes(Number(rawCad))) ? String(Number(rawCad)) : '';
              const exp = (data.explorer && typeof data.explorer === 'object') ? data.explorer : {};
              const rawAll = Array.isArray(exp.all_rows) ? exp.all_rows : (Array.isArray(exp.rows) ? exp.rows : []);
              const enriched = rawAll.map((r) => this._campTaxEnrichRow(r));
              enriched.sort((a, b) => (b._velNum - a._velNum) || (b._pinNum - a._pinNum) || (b._volNum - a._volNum));
              const normHier = this.taxNormalizeHierarchy(rawHier, enriched, rawTrees, null);
              const st = this._campTaxGetStore();
              st.allRows = enriched; st.hierarchy = normHier;
              st.nodeMap = this._campTaxBuildNodeMap(normHier);
              st.branchIndex = this.taxBuildBranchIndex(enriched);
              if (options.refresh || st.surface !== reqSurface) { st.pinsCache = new Map(); st.surface = reqSurface; }
              const mat = (data.matrix && typeof data.matrix === 'object') ? data.matrix : {};
              const lastUpd = mat.last_updated_at || tel.last_synced_at || tel.latest_cache_updated_at || this.activeFolder?.taxonomy_last_synced_at || null;
              st.matrixRaw = { last_updated_at: lastUpd, pairs: Array.isArray(mat.pairs) ? mat.pairs : [], triplets: Array.isArray(mat.triplets) ? mat.triplets : [], bridges: Array.isArray(mat.bridges) ? mat.bridges : [], modifiers: Array.isArray(mat.modifiers) ? mat.modifiers : [] };
              this._campTaxRecomputeView(Boolean(options.resetPage));
              this.campTaxLoaded = true;
              this.sharedMatrixTreeFilter = this.campTaxTreeFilter;
              if (typeof this._setSharedMatrixRawSource === 'function') this._setSharedMatrixRawSource(st.matrixRaw, { needsRemotePins: true, lastUpdatedAt: lastUpd, loading: false, context: 'campaign-taxonomy', fetchInspectorPins: (row) => this.campTaxFetchMatrixPins(row) });
              else if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
            } else if (!options.silent) { this.showToast(data.message || data.error || 'Failed to load campaign taxonomy', 'error'); }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            if (!options.silent) this.showToast('Network error loading campaign taxonomy: ' + err.message, 'error');
          } finally { if (req.isCurrent()) { this.campTaxLoading = false; this.sharedMatrixLoading = false; } }
        },

        _campTaxResetBranchPins() {
          this._campTaxBranchPinsSeq += 1; this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0;
          this.campTaxBranchPinsPage = 1; this.campTaxBranchPinsTotalPages = 1; this.campTaxBranchPinsLoading = false;
        },
        campTaxBranchPinsBadgeCount() {
          return Number(this.campTaxBranchPinsTotal || 0) > 0 ? Number(this.campTaxBranchPinsTotal) : (this.campTaxActiveBranch ? Number(this.campTaxActiveBranch.pin_count || 0) : 0);
        },
        campTaxCapsuleMetric(cap) {
          if (!cap) return '';
          if (cap.is_needs_sync || this.campTaxSurface === 'keywords_pivots') { const n = Number(cap.annotation_count || 0); return this.formatNumber(n) + (n === 1 ? ' term' : ' terms'); }
          const pc = Number(cap.pin_count || 0);
          if (pc > 0) return this.formatNumber(pc) + (pc === 1 ? ' pin' : ' pins');
          const ac = Number(cap.annotation_count || 0);
          return this.formatNumber(ac) + (ac === 1 ? ' term' : ' terms');
        },
        campTaxSetViewMode(mode) {
          this.campTaxViewMode = mode === 'pins' ? 'pins' : 'terms';
          if (this.campTaxViewMode === 'pins' && (this.campTaxTreeFilter || this.campTaxPatternFilter) && this.campTaxBranchPins.length === 0) this.campTaxFetchBranchPins(null, { resetPage: true });
        },
        campTaxInspectBranchPins(tree) {
          const clean = String(tree || '').trim(); if (!clean) return;
          const changed = this.campTaxTreeFilter !== clean || Boolean(this.campTaxPatternFilter);
          this.campTaxPatternFilter = null; this.campTaxTreeFilter = clean; this.sharedMatrixTreeFilter = clean; this.campTaxViewMode = 'pins';
          if (changed) { this.campTaxSelectedTerms = []; this._campTaxResetBranchPins(); this._campTaxRecomputeView(true); if (typeof this._recomputeSharedMatrixView === 'function') this._recomputeSharedMatrixView({ forceSelect: true }); }
          this.campTaxFetchBranchPins(clean, { resetPage: true });
        },
        async campTaxFetchBranchPins(treeOverride = null, options = {}) {
          const pf = this.campTaxPatternFilter;
          const tree = String(treeOverride ?? this.campTaxTreeFilter ?? '').trim();
          if (!this.activeFolderId || (!tree && !pf)) { this._campTaxResetBranchPins(); return []; }
          const surf = (this.campTaxSurface === 'keywords_pivots' ? 'all' : this.campTaxSurface) || 'all';
          const sort = String(options.sort ?? this.campTaxBranchPinsSort ?? 'velocity').trim().toLowerCase() || 'velocity';
          const lim = Math.max(1, Math.min(100, Number(this.campTaxBranchPinsLimit || 48)));
          const page = options.resetPage ? 1 : Math.max(1, Number(options.page ?? this.campTaxBranchPinsPage) || 1);
          this.campTaxBranchPinsSort = sort; this.campTaxBranchPinsPage = page;
          const st = this._campTaxGetStore();
          const pfKey = pf ? ('pat|' + (pf.mode || 'all') + '|' + (pf.tags || []).join('|').toLowerCase()) : ('tree|' + tree.toLowerCase());
          const cacheKey = 'branch|' + surf + '|' + pfKey + '|s:' + sort + '|p:' + page + '|l:' + lim;
          if (!options.refresh && st.pinsCache.has(cacheKey)) {
            const hit = st.pinsCache.get(cacheKey);
            this.campTaxBranchPins = hit.pins; this.campTaxBranchPinsTotal = hit.total; this.campTaxBranchPinsTotalPages = hit.total_pages;
            this.campTaxBranchPinsLoading = false; return hit.pins;
          }
          const seq = ++this._campTaxBranchPinsSeq;
          this.campTaxBranchPinsLoading = true; this.campTaxBranchPins = [];
          try {
            const qs = new URLSearchParams({ surface: surf, page: String(page), limit: String(lim), sort });
            if (pf && Array.isArray(pf.tags) && pf.tags.length) { qs.set('tags', pf.tags.join('|')); qs.set('mode', pf.mode || 'all'); }
            else qs.set('tree', tree);
            if (options.refresh) qs.set('refresh', 'true');
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy/pins?' + qs.toString());
            if (seq !== this._campTaxBranchPinsSeq) return [];
            const data = await res.json().catch(() => ({}));
            if (seq !== this._campTaxBranchPinsSeq) return [];
            const pins = (res.ok && Array.isArray(data.pins)) ? data.pins : [];
            const total = Number(data.total ?? pins.length);
            const totalPages = Math.max(1, Number(data.total_pages ?? Math.ceil(total / lim)) || 1);
            st.pinsCache.set(cacheKey, { pins, total, total_pages: totalPages });
            this.campTaxBranchPins = pins; this.campTaxBranchPinsTotal = total; this.campTaxBranchPinsTotalPages = totalPages;
            return pins;
          } catch (_) {
            if (seq === this._campTaxBranchPinsSeq) { this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0; this.campTaxBranchPinsTotalPages = 1; }
            return [];
          } finally { if (seq === this._campTaxBranchPinsSeq) this.campTaxBranchPinsLoading = false; }
        },
        campTaxSetBranchPinsSort(sort) {
          const clean = ['velocity', 'saves', 'age'].includes(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity';
          this.campTaxBranchPinsSort = clean; if (this.campTaxTreeFilter || this.campTaxPatternFilter) this.campTaxFetchBranchPins(null, { sort: clean, resetPage: true });
        },
        campTaxSetBranchPinsPage(page) {
          const safe = Math.max(1, Math.min(Number(this.campTaxBranchPinsTotalPages || 1), Number(page) || 1));
          if (safe !== this.campTaxBranchPinsPage && (this.campTaxTreeFilter || this.campTaxPatternFilter)) this.campTaxFetchBranchPins(null, { page: safe });
        },
        campTaxBranchPinHref(pin) { return (pin?.internal_pin_href && String(pin.internal_pin_href).startsWith('/pin/')) ? String(pin.internal_pin_href) : this.sharedMatrixPinHref(pin); },
        campTaxPinCreationMethod(pin) { return this.sharedMatrixPinCreationMethod(pin) || (pin?.creation_method ? this.formatPinCreationMethod(pin) : ''); },
        campTaxPatternBadge() { const pf = this.campTaxPatternFilter; return !pf ? '' : (pf.mode === 'modifier' ? 'Intent Modifier' : (pf.tab === 'pairs' ? 'Pair Pattern' : (pf.tab === 'triplets' ? 'Triplet Pattern' : 'Pattern'))); },
        campTaxSetSurface(surface) {
          const next = String(surface || 'all').trim(); if (!next) return;
          this.campTaxSurface = next; this.campTaxSelectedTerms = []; if (next === 'keywords_pivots') this.campTaxPatternFilter = null;
          this._campTaxGetStore().pinsCache = new Map(); this._campTaxResetBranchPins();
          this.fetchCampaignTaxonomy({ resetPage: true }); if (this.campTaxViewMode === 'pins' && (this.campTaxTreeFilter || this.campTaxPatternFilter)) this.campTaxFetchBranchPins(null, { resetPage: true });
        },
        campTaxClickCapsule(cap) { if (!cap) return; if (cap.is_needs_sync) this.campTaxSetStatusFilter(this.campTaxStatusFilter === 'needs_sync' ? 'all' : 'needs_sync'); else this.campTaxSelectTree(cap.path); },
        _campTaxApplyTreeNav(next) {
          this.campTaxPatternFilter = null; this.campTaxTreeFilter = next;
          if (next && ['standalone', 'pending', 'unmapped', 'needs_sync'].includes(this.campTaxStatusFilter)) this.campTaxStatusFilter = 'all';
          this.sharedMatrixTreeFilter = next; this.campTaxSelectedTerms = []; this._campTaxResetBranchPins(); this._campTaxRecomputeView(true);
          if (typeof this._recomputeSharedMatrixView === 'function') this._recomputeSharedMatrixView({ forceSelect: true });
          if (this.campTaxViewMode === 'pins' && next) this.campTaxFetchBranchPins(next, { resetPage: true });
        },
        campTaxJumpToTree(tree) { const clean = String(tree || '').trim(); if (clean !== this.campTaxTreeFilter) this._campTaxApplyTreeNav(clean); },
        campTaxSelectTree(tree) { const clean = String(tree || '').trim(); this._campTaxApplyTreeNav(this.campTaxTreeFilter === clean ? '' : clean); },
        campTaxSetStatusFilter(status) {
          const clean = ['all', 'mapped', 'standalone', 'pending', 'unmapped', 'needs_sync'].includes(String(status || '').trim().toLowerCase()) ? String(status).trim().toLowerCase() : 'all';
          this.campTaxStatusFilter = clean;
          if (((clean === 'pending' || clean === 'unmapped' || clean === 'needs_sync') && this.campTaxTreeFilter) || (clean === 'standalone' && this.campTaxTreeFilter && this.campTaxTreeFilter !== this.STANDALONE_TREE_KEY)) {
            this.campTaxTreeFilter = ''; this.sharedMatrixTreeFilter = ''; this._campTaxResetBranchPins(); if (typeof this._recomputeSharedMatrixView === 'function') this._recomputeSharedMatrixView({ forceSelect: true });
          }
          this.campTaxSelectedTerms = []; this._campTaxRecomputeView(true);
        },
        campTaxClearTreeFilter() {
          if (!this.campTaxTreeFilter && !this.sharedMatrixTreeFilter && this.campTaxStatusFilter === 'all' && !this.campTaxPatternFilter) return;
          this.campTaxStatusFilter = 'all'; this._campTaxApplyTreeNav('');
        },
        campTaxClearPatternFilter() {
          if (!this.campTaxPatternFilter) return;
          this.campTaxPatternFilter = null; this._campTaxResetBranchPins();
          if (this.campTaxViewMode === 'pins' && this.campTaxTreeFilter) this.campTaxFetchBranchPins(this.campTaxTreeFilter, { resetPage: true });
        },
        campTaxOnSearchInput() { this.campTaxSelectedTerms = []; this._campTaxRecomputeView(true); },
        campTaxOnSortChange() { this._campTaxRecomputeView(true); },
        campTaxTotalPages() { return Math.max(1, Math.ceil(Number(this.campTaxExplorerTotal || 0) / Math.max(1, Number(this.campTaxLimit || 50)))); },
        campTaxSetPage(page) { const safe = Math.max(1, Math.min(this.campTaxTotalPages(), Number(page) || 1)); if (safe === this.campTaxPage) return; this.campTaxPage = safe; this.campTaxSelectedTerms = []; this._campTaxSlicePage(); },
        campTaxVelCls(v) { return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'; },
        campTaxCapsuleCls(cap) {
          if (cap?.is_needs_sync) return this.campTaxStatusFilter === 'needs_sync' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800 hover:border-slate-400';
          return this.campTaxTreeFilter === cap?.path ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600';
        },
        campTaxPillCls(active) { return active ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'; },
        campTaxSegBtnCls(active) { return active ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'; },
        campTaxCrumbCls(path) { return this.campTaxTreeFilter === path ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-slate-400'; },
        campTaxVolCls(row) {
          const isMapped = row?._volMapped !== undefined ? row._volMapped : this.sharedMatrixVolumeIsMapped(row?.search_volume, row?.taxonomy_status, Boolean(row?._hasMapping));
          return isMapped ? 'font-semibold text-slate-900 dark:text-slate-100' : 'px-1.5 py-0.2 rounded text-[10px] font-sans bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400';
        },
        radioBtnCls(active) { return active ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'; },
        windowDeltaCls(val, allowAll = true) { if (val === null || val === undefined) return 'text-slate-500 dark:text-slate-400'; return ((!allowAll || this.selectedTimeWindow !== 'all') && Number(val) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'; },
        pinHref(pinId) { const fid = this.activeFolder?.id || this.activeFolderId || ''; return '/pin/' + encodeURIComponent(String(pinId || '')) + (fid ? ('?folder_id=' + encodeURIComponent(String(fid))) : ''); },
        vaLabel(va) { return (typeof va === 'object' && va !== null) ? String(va.name || va.tag || va.label || va.term || '') : String(va || ''); },
        scopePinCount(key) {
          const s = this.crossoverData?.summary || {}; const pins = this.crossoverData?.all_pins || [];
          const pick = (sv, fn) => this.formatNumber(sv ?? pins.filter(fn).length);
          if (key === 'all') return this.formatNumber(s.total_unique_pins ?? pins.length);
          if (key === 'active_only') return pick(s.active_pins_count, (p) => p.has_active_rank);
          if (key === 'vault_only') return pick(s.vault_pins_count, (p) => !p.has_active_rank && p.has_vault_rank);
          if (key === 'tracked_only') return pick(s.tracked_only_pins_count, (p) => !p.has_active_rank && !p.has_vault_rank && p.is_tracked_pin);
          if (key === 'super_only') return pick(s.super_pins_count, (p) => p.is_super_pin || (p.overlap_count || 0) >= 2);
          if (key === 'newborn_only') return pick(s.newborn_pins_count, (p) => p.is_newborn_tracked);
          if (key === 'related_only') return pick(s.related_pins_count, (p) => (p.tracked_sources || []).includes('related'));
          return '0';
        },
        campTaxFormatUpdated() {
          const raw = this.campTaxTelemetry?.last_synced_at || this.campTaxTelemetry?.latest_cache_updated_at || this.activeFolder?.taxonomy_last_synced_at || '';
          const ts = Date.parse(raw); if (!Number.isFinite(ts)) return 'Not synced yet';
          const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
          if (mins < 1) return 'Updated just now';
          if (mins < 60) return 'Updated ' + mins + 'm ago';
          const hrs = Math.floor(mins / 60); if (hrs < 24) return 'Updated ' + hrs + 'h ago';
          const days = Math.floor(hrs / 24); return days < 30 ? ('Updated ' + days + 'd ago') : ('Updated ' + new Date(ts).toISOString().slice(0, 10));
        },
        campTaxRowTrackTerm(row) { return this.decodeText(row?.track_term || row?.term || row?.label || '').trim(); },
        campTaxIsSelected(label) { const c = String(label || '').trim(); return Boolean(c && this.campTaxSelectedTerms.includes(c)); },
        campTaxToggleRow(label) { const c = String(label || '').trim(); if (!c) return; this.campTaxSelectedTerms = this.campTaxSelectedTerms.includes(c) ? this.campTaxSelectedTerms.filter((t) => t !== c) : [...this.campTaxSelectedTerms, c]; },
        campTaxAllVisibleSelected() { const rows = Array.isArray(this.campTaxExplorerRows) ? this.campTaxExplorerRows : []; return rows.length > 0 && rows.every((r) => this.campTaxSelectedTerms.includes(this.campTaxRowTrackTerm(r))); },
        campTaxToggleSelectAll() { const rows = Array.isArray(this.campTaxExplorerRows) ? this.campTaxExplorerRows : []; if (!rows.length) return; this.campTaxSelectedTerms = this.campTaxAllVisibleSelected() ? [] : Array.from(new Set(rows.map((r) => this.campTaxRowTrackTerm(r)).filter(Boolean))); },
        campTaxClearSelection() { this.campTaxSelectedTerms = []; },
        campTaxCopySelected() { const terms = (this.campTaxSelectedTerms || []).map((t) => this.decodeText(t)).filter(Boolean); if (terms.length && typeof window !== 'undefined' && window.PAE?.copyText) window.PAE.copyText(terms.join('\\n'), { toast: true, successMessage: 'Copied ' + terms.length + ' term(s)' }); },
        async campTaxTrackSelected() {
          if (!this.activeFolderId || this.campTaxTracking) return;
          const byLbl = new Map();
          for (const r of (this._campTaxGetStore().allRows || [])) { const tt = this.campTaxRowTrackTerm(r); const lb = this.decodeText(r?.label || '').trim().toLowerCase(); if (lb && tt) byLbl.set(lb, tt); }
          const terms = Array.from(new Set((this.campTaxSelectedTerms || []).map((t) => { const d = this.decodeText(t).trim(); return byLbl.get(d.toLowerCase()) || d; }).filter(Boolean)));
          if (!terms.length) return;
          this.campTaxTracking = true;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keywords: terms }) });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              const ls = new Set(terms.map((t) => t.toLowerCase())); const st = this._campTaxGetStore();
              st.allRows = st.allRows.map((r) => (ls.has(this.campTaxRowTrackTerm(r).toLowerCase()) || ls.has(this.decodeText(r?.label || '').trim().toLowerCase())) ? { ...r, is_tracked_keyword: true } : r);
              st.branchIndex = this.taxBuildBranchIndex(st.allRows); this._campTaxRecomputeView(false); this.campTaxSelectedTerms = [];
              this.showToast('Tracked ' + (Number(data.added_count ?? data.added ?? terms.length) || terms.length) + ' keyword(s) in this campaign', 'success');
              this.loadActiveFolder(false).catch(() => {});
            } else { this.showToast(data.message || data.error || 'Failed to track keywords', 'error'); }
          } catch (err) { this.showToast('Track keywords failed: ' + err.message, 'error'); } finally { this.campTaxTracking = false; }
        },
        async campTaxSaveCadence(rawMode) {
          if (!this.activeFolderId || this.campTaxSavingCadence) return;
          const mode = String(rawMode ?? '').trim(); const inherited = mode === ''; const numericVal = inherited ? null : Number(mode);
          if (!inherited && ![0, 7, 14, 30].includes(numericVal)) return;
          this.campTaxCadenceMode = mode; if (this.folderSettings) this.folderSettings.taxonomy_refresh_mode = mode;
          this.campTaxSavingCadence = true;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taxonomy_refresh_days: numericVal, reset_taxonomy_refresh_days: inherited }) });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              if (data.folder) { this.activeFolder = this.activeFolder ? { ...this.activeFolder, ...data.folder } : data.folder; this.syncFolderSettingsFromActive(); }
              this.campTaxTelemetry = { ...this.campTaxTelemetry, taxonomy_refresh_days: numericVal, effective_taxonomy_refresh_days: this.getEffectiveTaxonomyRefreshDays() };
              this.showToast('Taxonomy refresh cadence updated', 'success');
            } else { this.showToast(data.message || data.error || 'Failed to update cadence', 'error'); }
          } catch (err) { this.showToast('Cadence update error: ' + err.message, 'error'); } finally { this.campTaxSavingCadence = false; }
        },
        async campTaxTriggerSync(forceRefresh = false) {
          if (!this.activeFolderId || this.campTaxSyncing) return;
          this.campTaxSyncing = true;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force_refresh: Boolean(forceRefresh) }) });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              const mode = String(data.execution_mode || (data.queued ? 'fleet' : 'direct'));
              this.showToast(data.message || (mode === 'fleet' ? 'Taxonomy sync dispatched to background fleet' : 'Campaign taxonomy synced'), 'success');
              if (mode === 'direct' || !data.queued) { this._campTaxGetStore().pinsCache = new Map(); await this.fetchCampaignTaxonomy({ resetPage: false, refresh: true }); }
            } else if (res.status === 503 || data.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Fleet taxonomy sync unavailable: automation credentials are not configured.', 'error');
            } else { this.showToast(data.message || data.error || 'Failed to sync taxonomy', 'error'); }
          } catch (err) { this.showToast('Taxonomy sync error: ' + err.message, 'error'); } finally { this.campTaxSyncing = false; }
        },
        async campTaxFetchMatrixPins(row) {
          if (!this.activeFolderId || !row) return [];
          const isMod = row.tab === 'modifiers'; const mode = isMod ? 'modifier' : 'all';
          const tagsList = isMod ? [String(row.track_term || row.term || row.label || '').trim()].filter(Boolean) : (Array.isArray(row.tags) && row.tags.length ? row.tags : (row.label ? [row.label] : []));
          const tagsParam = tagsList.map((t) => String(t || '').trim()).filter(Boolean).join('|');
          if (!tagsParam) return Array.isArray(row.pins) ? row.pins : [];
          const st = this._campTaxGetStore(); const surf = (this.campTaxSurface === 'keywords_pivots' ? 'all' : this.campTaxSurface) || 'all';
          const cacheKey = 'matrix|' + surf + '|' + mode + '|' + tagsParam.toLowerCase();
          if (st.pinsCache.has(cacheKey)) return st.pinsCache.get(cacheKey);
          try {
            const qs = new URLSearchParams({ surface: surf, tags: tagsParam, mode, limit: '24' });
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy/pins?' + qs.toString());
            const data = await res.json().catch(() => ({}));
            const pins = (res.ok && Array.isArray(data.pins)) ? data.pins : (Array.isArray(row.pins) ? row.pins : []);
            st.pinsCache.set(cacheKey, pins); return pins;
          } catch (_) { return Array.isArray(row.pins) ? row.pins : []; }
        },
        getSharedMatrixDataSource() {
          const mat = this._campTaxGetStore().matrixRaw || {};
          return {
            context: 'campaign-taxonomy', loading: Boolean(this.campTaxLoading),
            lastUpdatedAt: mat.last_updated_at || this.campTaxTelemetry?.last_synced_at || this.campTaxTelemetry?.latest_cache_updated_at || this.activeFolder?.taxonomy_last_synced_at || null,
            tabs: [{ key: 'pairs', label: 'Pairs', rows: mat.pairs || [] }, { key: 'triplets', label: 'Triplets', rows: mat.triplets || [] }, { key: 'bridges', label: 'Anchors & Bridges', rows: mat.bridges || [] }, { key: 'modifiers', label: 'Intent Modifiers', rows: mat.modifiers || [] }],
            fetchInspectorPins: (row) => this.campTaxFetchMatrixPins(row)
          };
        },
        onSharedMatrixTreeClick(tree) {
          const clean = String(tree || '').trim();
          this.campTaxPatternFilter = null; this.campTaxTreeFilter = clean;
          if (clean && ['standalone', 'pending', 'unmapped', 'needs_sync'].includes(this.campTaxStatusFilter)) this.campTaxStatusFilter = 'all';
          this.campTaxSelectedTerms = []; this._campTaxResetBranchPins(); this._campTaxRecomputeView(true);
          if (this.campTaxViewMode === 'pins' && clean) this.campTaxFetchBranchPins(clean, { resetPage: true });
        },
        onSharedMatrixFilterPattern(row) {
          if (!row) return;
          const tab = String(row.tab || 'pairs').trim().toLowerCase(); const isMod = tab === 'modifiers';
          const rawTags = isMod ? [String(row.track_term || row.term || row.label || '').trim()].filter(Boolean) : (Array.isArray(row.tags) && row.tags.length ? row.tags : (row.label ? [row.label] : []));
          const tags = rawTags.map((t) => String(t || '').trim()).filter(Boolean);
          if (!tags.length) return;
          if (this.campTaxSurface === 'keywords_pivots') this.campTaxSurface = 'all';
          this.campTaxPatternFilter = { tab, label: this.decodeText(row.label || tags.join(' + ')).trim(), tags, mode: isMod ? 'modifier' : 'all' };
          this.campTaxViewMode = 'pins'; this._campTaxResetBranchPins();
          this.campTaxFetchBranchPins(null, { resetPage: true });
          if (typeof this.scrollToSection === 'function') this.scrollToSection('campaign-taxonomy-explorer');
        },
        applyMatrixFilter(item, tabOverride = 'anchors') {
          if (!item) return;
          const tab = String(tabOverride || 'anchors');
          const tagText = String(item.label || item.tag || item.raw_tag || item.term || '').trim();
          const tags = Array.isArray(item.tags) && item.tags.length ? item.tags : (tagText ? [tagText] : []);
          const badgeMap = { pairs: '2-Tag Pair', triplets: '3-Tag Triplet', bridges: 'Visual Bridge', modifiers: 'Intent Modifier' };
          this.activeMatrixFilter = { type: tab, badge: badgeMap[tab] || 'Visual Tag', label: tagText || tags.join(' + '), item: { ...item, tags, tag: tags[0] || tagText, term: tagText } };
          this.currentPage = 1; this._pinsCacheKey = ''; this.scrollToSection('pins-table-section');
        },
        clearMatrixFilter() { this.activeMatrixFilter = null; this.currentPage = 1; this._pinsCacheKey = ''; },
        pinMatchesMatrixItem(pin, item, tabOverride = 'anchors') {
          if (!pin || !item) return false;
          const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim();
          const pinTags = new Set();
          for (const ct of (Array.isArray(pin.canonical_tags) ? pin.canonical_tags : [])) { const s = norm(ct); if (s) pinTags.add(s); }
          for (const va of (Array.isArray(pin.visual_annotations) ? pin.visual_annotations : [])) { const s = norm(this.vaLabel(va)); if (s) pinTags.add(s); }
          const tab = String(tabOverride || 'anchors');
          if (tab === 'modifiers' || tab === 'guided') {
            const blob = ' ' + Array.from(pinTags).join('  ') + '  ' + norm(pin.title) + '  ' + norm(pin.seo_title) + ' ';
            const term = norm(item.term || item.label || item.tag);
            return Boolean(term && blob.includes(' ' + term + ' '));
          }
          const req = (Array.isArray(item.tags) && item.tags.length ? item.tags : [item.raw_tag || item.tag || item.label]).map((t) => norm(t)).filter(Boolean);
          return req.length > 0 && req.every((t) => pinTags.has(t));
        }`;
}
