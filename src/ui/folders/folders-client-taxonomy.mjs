/**
 * Campaign Folders Client Mixin — 6-Surface Taxonomy Studio & Shared Matrix Host (< 450 LOC)
 * All Campaign Taxonomy keys are namespaced `campTax*` (`0` collisions across `folders` bundle).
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
        campTaxSurface: 'all',
        campTaxSurfaceCounts: { all: 0, active_serp: 0, vault: 0, newborn: 0, related: 0, keywords_pivots: 0 },
        campTaxTelemetry: {
          last_synced_at: null, latest_cache_updated_at: null, total_unique_slugs: 0,
          mapped_count: 0, unmapped_count: 0, pending_count: 0, fresh_count: 0, stale_count: 0,
          standalone_count: 0, taxonomy_refresh_days: null, effective_taxonomy_refresh_days: 7
        },
        campTaxCategoryTrees: [], campTaxServerHierarchy: null, campTaxExplorerRows: [], campTaxExplorerTotal: 0,
        campTaxTreeMode: 'hierarchy', campTaxExpandedBranches: {}, campTaxStandaloneOpen: true,
        campTaxViewMode: 'terms', campTaxBranchPins: [], campTaxBranchPinsTotal: 0, campTaxBranchPinsLoading: false,
        campTaxPage: 1, campTaxLimit: 100, campTaxSort: 'velocity', campTaxSearch: '', campTaxTreeFilter: '',
        campTaxMatrix: { last_updated_at: null, pairs: [], triplets: [], bridges: [], modifiers: [] },
        campTaxLoading: false, campTaxLoaded: false, campTaxSyncing: false, campTaxTracking: false,
        campTaxSavingCadence: false, campTaxCadenceMode: '', campTaxSelectedTerms: [],
        _campTaxReqGate: null, _campTaxSearchTimer: null, _campTaxPinsCache: null, _campTaxBranchPinsSeq: 0,

        _campTaxGetGate() { if (!this._campTaxReqGate) this._campTaxReqGate = this.createRequestGate(); return this._campTaxReqGate; },

        async fetchCampaignTaxonomy(options = {}) {
          if (!this.activeFolderId) return;
          if (options.resetPage) this.campTaxPage = 1;
          const req = this._campTaxGetGate().next();
          this.campTaxLoading = true;
          try {
            const params = new URLSearchParams({
              surface: this.campTaxSurface || 'all', sort: this.campTaxSort || 'velocity',
              page: String(Math.max(1, Number(this.campTaxPage) || 1)), limit: String(this.campTaxLimit || 100)
            });
            if (String(this.campTaxTreeFilter || '').trim()) params.set('tree', String(this.campTaxTreeFilter).trim());
            if (String(this.campTaxSearch || '').trim()) params.set('q', String(this.campTaxSearch).trim());

            const url = '/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy?' + params.toString();
            const res = await (window.safeApiFetch || fetch)(url, req.signal ? { signal: req.signal } : {});
            if (!req.isCurrent()) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent()) return;
            if (res.ok && data.success !== false) {
              const sc = (data.surface_counts && typeof data.surface_counts === 'object') ? data.surface_counts : {};
              this.campTaxSurfaceCounts = {
                all: Number(sc.all || 0), active_serp: Number(sc.active_serp || 0), vault: Number(sc.vault || 0),
                newborn: Number(sc.newborn || 0), related: Number(sc.related || 0), keywords_pivots: Number(sc.keywords_pivots || 0)
              };
              const tel = (data.telemetry && typeof data.telemetry === 'object') ? data.telemetry : {};
              const hier = (data.taxonomy_hierarchy && typeof data.taxonomy_hierarchy === 'object') ? data.taxonomy_hierarchy : null;
              this.campTaxServerHierarchy = hier;
              this.campTaxTelemetry = {
                last_synced_at: tel.last_synced_at || null, latest_cache_updated_at: tel.latest_cache_updated_at || null,
                total_unique_slugs: Number(tel.total_unique_slugs || 0), mapped_count: Number(tel.mapped_count || 0),
                unmapped_count: Number(tel.unmapped_count || 0), pending_count: Number(tel.pending_count || 0),
                fresh_count: Number(tel.fresh_count || 0), stale_count: Number(tel.stale_count || 0),
                standalone_count: Number(tel.standalone_count ?? hier?.standalone?.annotation_count ?? hier?.standalone?.count ?? 0),
                taxonomy_refresh_days: tel.taxonomy_refresh_days ?? null,
                effective_taxonomy_refresh_days: Number(tel.effective_taxonomy_refresh_days ?? this.getEffectiveTaxonomyRefreshDays())
              };
              const rawCad = tel.taxonomy_refresh_days;
              this.campTaxCadenceMode = (rawCad !== null && rawCad !== undefined && [0, 7, 14, 30].includes(Number(rawCad))) ? String(Number(rawCad)) : '';
              this.campTaxCategoryTrees = Array.isArray(data.category_trees) ? data.category_trees : [];
              const exp = (data.explorer && typeof data.explorer === 'object') ? data.explorer : {};
              this.campTaxExplorerRows = Array.isArray(exp.rows) ? exp.rows : [];
              this.campTaxExplorerTotal = Number(exp.total || 0);
              this.campTaxPage = Math.max(1, Number(exp.page || this.campTaxPage || 1));
              const mat = (data.matrix && typeof data.matrix === 'object') ? data.matrix : {};
              this.campTaxMatrix = {
                last_updated_at: mat.last_updated_at || tel.last_synced_at || tel.latest_cache_updated_at || null,
                pairs: Array.isArray(mat.pairs) ? mat.pairs : [], triplets: Array.isArray(mat.triplets) ? mat.triplets : [],
                bridges: Array.isArray(mat.bridges) ? mat.bridges : [], modifiers: Array.isArray(mat.modifiers) ? mat.modifiers : []
              };
              this.campTaxLoaded = true;
              if (!this._campTaxPinsCache) this._campTaxPinsCache = new Map();
              this.sharedMatrixTreeFilter = this.campTaxTreeFilter;
              if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
            } else { this.showToast(data.message || data.error || 'Failed to load campaign taxonomy', 'error'); }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.showToast('Network error loading campaign taxonomy: ' + err.message, 'error');
          } finally { if (req.isCurrent()) { this.campTaxLoading = false; this._refreshIcons(); } }
        },

        campTaxHierarchy() { return this.taxNormalizeHierarchy(this.campTaxServerHierarchy, this.campTaxExplorerRows, this.campTaxCategoryTrees, null); },
        campTaxFlatTreeNodes() { return this.taxFlattenHierarchy(this.campTaxHierarchy().roots, this.campTaxExpandedBranches); },
        campTaxTopNiches() { return this.campTaxHierarchy().top_niches; },
        campTaxStandaloneBucket() {
          const st = this.campTaxHierarchy().standalone;
          if (st && st.annotation_count > 0) return st;
          const cnt = Number(this.campTaxTelemetry?.standalone_count || 0);
          return cnt > 0 ? { path: this.STANDALONE_TREE_KEY, name: 'Standalone Interests', annotation_count: cnt, pin_count: 0, velocity_sum: null } : null;
        },
        campTaxBranchCount() { return this.campTaxTopNiches().length || this.campTaxCategoryTrees.length; },
        campTaxToggleBranch(path) {
          const p = String(path || '').trim();
          if (!p) return;
          const node = this.campTaxFlatTreeNodes().find((n) => n.path === p);
          const cur = this.taxIsExpanded(p, node ? node.depth : 0, this.campTaxExpandedBranches);
          this.campTaxExpandedBranches = { ...this.campTaxExpandedBranches, [p]: !cur };
        },
        campTaxSetViewMode(mode) {
          this.campTaxViewMode = mode === 'pins' ? 'pins' : 'terms';
          if (this.campTaxViewMode === 'pins' && this.campTaxTreeFilter) this.campTaxFetchBranchPins(this.campTaxTreeFilter);
          this._refreshIcons();
        },
        campTaxInspectBranchPins(tree) {
          const clean = String(tree || '').trim();
          if (!clean) return;
          const changed = this.campTaxTreeFilter !== clean;
          this.campTaxTreeFilter = clean; this.sharedMatrixTreeFilter = clean; this.campTaxViewMode = 'pins';
          if (changed) { this.campTaxSelectedTerms = []; this.fetchCampaignTaxonomy({ resetPage: true }); }
          this.campTaxFetchBranchPins(clean);
        },
        async campTaxFetchBranchPins(treeOverride = null) {
          const tree = String(treeOverride ?? this.campTaxTreeFilter ?? '').trim();
          if (!this.activeFolderId || !tree) { this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0; this.campTaxBranchPinsLoading = false; return []; }
          const surf = this.campTaxSurface || 'all';
          const cacheKey = 'branch|' + surf + '|' + tree.toLowerCase();
          if (this._campTaxPinsCache && this._campTaxPinsCache.has(cacheKey)) {
            const hit = this._campTaxPinsCache.get(cacheKey);
            this.campTaxBranchPins = hit.pins; this.campTaxBranchPinsTotal = hit.total; this.campTaxBranchPinsLoading = false;
            this._refreshIcons(); return hit.pins;
          }
          const seq = ++this._campTaxBranchPinsSeq;
          this.campTaxBranchPinsLoading = true; this.campTaxBranchPins = [];
          try {
            const qs = new URLSearchParams({ surface: surf, tree, limit: '48' });
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy/pins?' + qs.toString());
            if (seq !== this._campTaxBranchPinsSeq) return [];
            const data = await res.json().catch(() => ({}));
            if (seq !== this._campTaxBranchPinsSeq) return [];
            const pins = (res.ok && Array.isArray(data.pins)) ? data.pins : [];
            const total = Number(data.total ?? pins.length);
            if (!this._campTaxPinsCache) this._campTaxPinsCache = new Map();
            this._campTaxPinsCache.set(cacheKey, { pins, total });
            this.campTaxBranchPins = pins; this.campTaxBranchPinsTotal = total;
            return pins;
          } catch (_) {
            if (seq === this._campTaxBranchPinsSeq) { this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0; }
            return [];
          } finally { if (seq === this._campTaxBranchPinsSeq) { this.campTaxBranchPinsLoading = false; this._refreshIcons(); } }
        },
        campTaxBranchPinHref(pin) {
          return (pin?.internal_pin_href && String(pin.internal_pin_href).startsWith('/pin/')) ? String(pin.internal_pin_href) : this.sharedMatrixPinHref(pin);
        },
        campTaxSetSurface(surface) {
          const next = String(surface || 'all').trim();
          if (!next) return;
          this.campTaxSurface = next; this.campTaxSelectedTerms = []; this._campTaxPinsCache = new Map();
          this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0;
          this.fetchCampaignTaxonomy({ resetPage: true });
          if (this.campTaxViewMode === 'pins' && this.campTaxTreeFilter) this.campTaxFetchBranchPins(this.campTaxTreeFilter);
        },
        campTaxSelectTree(tree) {
          const clean = String(tree || '').trim();
          this.campTaxTreeFilter = this.campTaxTreeFilter === clean ? '' : clean;
          this.sharedMatrixTreeFilter = this.campTaxTreeFilter; this.campTaxSelectedTerms = [];
          this._campTaxBranchPinsSeq += 1; this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0; this.campTaxBranchPinsLoading = false;
          this.fetchCampaignTaxonomy({ resetPage: true });
          if (this.campTaxViewMode === 'pins' && this.campTaxTreeFilter) this.campTaxFetchBranchPins(this.campTaxTreeFilter);
        },
        campTaxClearTreeFilter() {
          if (!this.campTaxTreeFilter && !this.sharedMatrixTreeFilter) return;
          this.campTaxTreeFilter = ''; this.sharedMatrixTreeFilter = '';
          this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0;
          this.fetchCampaignTaxonomy({ resetPage: true });
        },
        campTaxOnSearchInput() {
          if (this._campTaxSearchTimer) clearTimeout(this._campTaxSearchTimer);
          this._campTaxSearchTimer = setTimeout(() => { this.campTaxSelectedTerms = []; this.fetchCampaignTaxonomy({ resetPage: true }); }, 220);
        },
        campTaxOnSortChange() { this.fetchCampaignTaxonomy({ resetPage: true }); },
        campTaxTotalPages() { return Math.max(1, Math.ceil(Number(this.campTaxExplorerTotal || 0) / Math.max(1, Number(this.campTaxLimit || 100)))); },
        campTaxSetPage(page) {
          const safe = Math.max(1, Math.min(this.campTaxTotalPages(), Number(page) || 1));
          if (safe === this.campTaxPage) return;
          this.campTaxPage = safe; this.campTaxSelectedTerms = [];
          this.fetchCampaignTaxonomy({ resetPage: false });
        },
        campTaxVelCls(v) {
          return (v !== null && v !== undefined && v !== '' && Number(v) > 0)
            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800'
            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400';
        },
        campTaxTreeVelCls(v, active) {
          if (active) return 'opacity-85';
          return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400';
        },
        campTaxPillCls(active) {
          return active ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800';
        },
        campTaxSegBtnCls(active) { return active ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'; },
        campTaxTreeRowCls(tree) { return this.campTaxTreeFilter === tree ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'hover:bg-slate-50 dark:hover:bg-slate-800/60 text-slate-900 dark:text-slate-100'; },
        campTaxCrumbCls(path) {
          return this.campTaxTreeFilter === path
            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border-slate-900 dark:border-slate-100'
            : 'bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-slate-400';
        },
        campTaxBarTrackCls(path) { return this.campTaxTreeFilter === path ? 'bg-white/20 dark:bg-slate-900/20' : 'bg-slate-200 dark:bg-slate-800'; },
        campTaxBarFillCls(path) { return this.campTaxTreeFilter === path ? 'bg-white dark:bg-slate-900' : 'bg-slate-700 dark:bg-slate-300'; },
        campTaxVolCls(row) {
          return this.sharedMatrixVolumeIsMapped(row?.search_volume, row?.taxonomy_status)
            ? 'font-semibold text-slate-900 dark:text-slate-100'
            : 'px-1.5 py-0.2 rounded text-[10px] font-sans bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400';
        },
        radioBtnCls(active) { return active ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'; },
        windowDeltaCls(val, allowAll = true) {
          if (val === null || val === undefined) return 'text-slate-500 dark:text-slate-400';
          return ((!allowAll || this.selectedTimeWindow !== 'all') && Number(val) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100';
        },
        pinHref(pinId) {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          return '/pin/' + encodeURIComponent(String(pinId || '')) + (fid ? ('?folder_id=' + encodeURIComponent(String(fid))) : '');
        },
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
          const ts = Date.parse(raw);
          if (!Number.isFinite(ts)) return 'Not synced yet';
          const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
          if (mins < 1) return 'Updated just now';
          if (mins < 60) return 'Updated ' + mins + 'm ago';
          const hrs = Math.floor(mins / 60);
          if (hrs < 24) return 'Updated ' + hrs + 'h ago';
          const days = Math.floor(hrs / 24);
          return days < 30 ? ('Updated ' + days + 'd ago') : ('Updated ' + new Date(ts).toISOString().slice(0, 10));
        },
        campTaxIsSelected(label) { const c = String(label || '').trim(); return Boolean(c && this.campTaxSelectedTerms.includes(c)); },
        campTaxToggleRow(label) {
          const clean = String(label || '').trim(); if (!clean) return;
          this.campTaxSelectedTerms = this.campTaxSelectedTerms.includes(clean) ? this.campTaxSelectedTerms.filter((t) => t !== clean) : [...this.campTaxSelectedTerms, clean];
        },
        campTaxAllVisibleSelected() {
          const rows = Array.isArray(this.campTaxExplorerRows) ? this.campTaxExplorerRows : [];
          return rows.length > 0 && rows.every((r) => this.campTaxSelectedTerms.includes(String(r?.label || '').trim()));
        },
        campTaxToggleSelectAll() {
          const rows = Array.isArray(this.campTaxExplorerRows) ? this.campTaxExplorerRows : []; if (!rows.length) return;
          this.campTaxSelectedTerms = this.campTaxAllVisibleSelected() ? [] : Array.from(new Set(rows.map((r) => String(r?.label || '').trim()).filter(Boolean)));
        },
        campTaxClearSelection() { this.campTaxSelectedTerms = []; },
        campTaxCopySelected() {
          const terms = (this.campTaxSelectedTerms || []).map((t) => this.decodeText(t)).filter(Boolean);
          if (terms.length && typeof window !== 'undefined' && window.PAE?.copyText) window.PAE.copyText(terms.join('\\n'), { toast: true, successMessage: 'Copied ' + terms.length + ' term(s)' });
        },
        async campTaxTrackSelected() {
          if (!this.activeFolderId || this.campTaxTracking) return;
          const terms = Array.from(new Set((this.campTaxSelectedTerms || []).map((t) => this.decodeText(t).trim()).filter(Boolean)));
          if (!terms.length) return;
          this.campTaxTracking = true;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keywords: terms }) });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              const ls = new Set(terms.map((t) => t.toLowerCase()));
              this.campTaxExplorerRows = (this.campTaxExplorerRows || []).map((r) => ls.has(this.decodeText(r?.label || '').trim().toLowerCase()) ? { ...r, is_tracked_keyword: true } : r);
              this.campTaxSelectedTerms = [];
              this.showToast('Tracked ' + (Number(data.added_count ?? data.added ?? terms.length) || terms.length) + ' keyword(s) in this campaign', 'success');
              this.loadActiveFolder(false).catch(() => {});
            } else { this.showToast(data.message || data.error || 'Failed to track keywords', 'error'); }
          } catch (err) { this.showToast('Track keywords failed: ' + err.message, 'error'); }
          finally { this.campTaxTracking = false; }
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
          } catch (err) { this.showToast('Cadence update error: ' + err.message, 'error'); }
          finally { this.campTaxSavingCadence = false; }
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
              if (mode === 'direct' || !data.queued) { this._campTaxPinsCache = new Map(); await this.fetchCampaignTaxonomy({ resetPage: false }); }
            } else if (res.status === 503 || data.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Fleet taxonomy sync unavailable: automation credentials are not configured.', 'error');
            } else { this.showToast(data.message || data.error || 'Failed to sync taxonomy', 'error'); }
          } catch (err) { this.showToast('Taxonomy sync error: ' + err.message, 'error'); }
          finally { this.campTaxSyncing = false; this._refreshIcons(); }
        },
        async campTaxFetchMatrixPins(row) {
          if (!this.activeFolderId || !row) return [];
          const mode = row.tab === 'modifiers' ? 'modifier' : 'tags';
          const tagsList = Array.isArray(row.tags) && row.tags.length ? row.tags : (row.label ? [row.label] : []);
          const tagsParam = tagsList.map((t) => String(t || '').trim()).filter(Boolean).join('|');
          if (!tagsParam) return Array.isArray(row.pins) ? row.pins : [];
          const cacheKey = (this.campTaxSurface || 'all') + '|' + mode + '|' + tagsParam.toLowerCase();
          if (this._campTaxPinsCache && this._campTaxPinsCache.has(cacheKey)) return this._campTaxPinsCache.get(cacheKey);
          try {
            const qs = new URLSearchParams({ surface: this.campTaxSurface || 'all', tags: tagsParam, mode, limit: '24' });
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/taxonomy/pins?' + qs.toString());
            const data = await res.json().catch(() => ({}));
            const pins = (res.ok && Array.isArray(data.pins)) ? data.pins : (Array.isArray(row.pins) ? row.pins : []);
            if (this._campTaxPinsCache) this._campTaxPinsCache.set(cacheKey, pins);
            return pins;
          } catch (_) { return Array.isArray(row.pins) ? row.pins : []; }
        },
        getSharedMatrixDataSource() {
          const mat = this.campTaxMatrix || {};
          const tagRemote = (arr) => (Array.isArray(arr) ? arr : []).map((r) => ({ ...r, needsRemotePins: true }));
          return {
            context: 'campaign-taxonomy', loading: Boolean(this.campTaxLoading),
            lastUpdatedAt: mat.last_updated_at || this.campTaxTelemetry?.last_synced_at || this.campTaxTelemetry?.latest_cache_updated_at || this.activeFolder?.taxonomy_last_synced_at || null,
            tabs: [
              { key: 'pairs', label: 'Pairs', rows: tagRemote(mat.pairs) }, { key: 'triplets', label: 'Triplets', rows: tagRemote(mat.triplets) },
              { key: 'bridges', label: 'Anchors & Bridges', rows: tagRemote(mat.bridges) }, { key: 'modifiers', label: 'Intent Modifiers', rows: tagRemote(mat.modifiers) }
            ],
            fetchInspectorPins: (row) => this.campTaxFetchMatrixPins(row)
          };
        },
        onSharedMatrixTreeClick(tree) {
          this.campTaxTreeFilter = String(tree || '').trim(); this.campTaxSelectedTerms = [];
          this._campTaxBranchPinsSeq += 1; this.campTaxBranchPins = []; this.campTaxBranchPinsTotal = 0; this.campTaxBranchPinsLoading = false;
          this.fetchCampaignTaxonomy({ resetPage: true });
          if (this.campTaxViewMode === 'pins' && this.campTaxTreeFilter) this.campTaxFetchBranchPins(this.campTaxTreeFilter);
        },
        onSharedMatrixFilterPattern(row) {
          if (!row) return;
          const tab = String(row.tab || 'pairs');
          const tags = Array.isArray(row.tags) && row.tags.length ? row.tags : (row.label ? [row.label] : []);
          this.applyMatrixFilter({ tags, tag: tags[0] || row.label, label: row.label, term: row.label }, tab);
          this.switchRoom('crossover');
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
