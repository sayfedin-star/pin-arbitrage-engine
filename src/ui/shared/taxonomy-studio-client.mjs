/**
 * Unified Master-Detail Taxonomy Studio Client Mixin (src/ui/shared/taxonomy-studio-client.mjs) (< 410 LOC)
 * Shared by BOTH `foldersApp()` (`context: 'campaign'`) and `keywordStudio()` (`context: 'keyword'`).
 * Pure client JS snippet (0 raw script tags), WeakMap non-reactive caches, AbortController race gates,
 * 5 topic-pure surfaces, persistent `include_related` scope toggle, server-cached slicing & Pairs/Triplets helpers.
 */
import { getTaxonomyStudioInspectorClientMembers } from './taxonomy-studio-inspector-client.mjs';

export function getTaxonomyStudioClientMembers({ context = 'campaign' } = {}) {
  const isCamp = context === 'campaign';
  return `        taxStudioContext: ${JSON.stringify(isCamp ? 'campaign' : 'keyword')},
        taxStudioSurfaces: [
          { key: 'all', label: 'All' },
          { key: 'active_serp', label: 'Active Search Results' },
          { key: 'displaced_vault', label: 'Displaced Vault' },
          { key: 'newborn', label: 'Newborn' },
          { key: 'related', label: 'Related Pins' }
        ],
        taxStudioTabs: [
          { key: 'pairs', label: 'Winning Tag Pairs & Triplets' },
          { key: 'top', label: 'Top Interests' },
          { key: 'tree', label: 'Hierarchy Tree' }
        ],
        taxStudioSurface: 'all',
        taxStudioIncludeRelated: true,
        _taxStudioIncludeRelatedPinned: false,
        _taxStudioUrlTabApplied: false,
        taxStudioActiveTab: 'pairs',
        taxStudioPairsMode: 'pairs',
        taxStudioPairsSort: 'velocity',
        taxStudioTabPage: 1,
        taxStudioTabLimit: 25,
        taxStudioTabSort: '',
        taxStudioBranchFilter: '',
        taxStudioCapsulesExpanded: false,
        taxStudioSearch: '',
        taxStudioExpandedTrees: {},
        taxStudioSurfaceCounts: { all: 0, active_serp: 0, displaced_vault: 0, newborn: 0, related: 0 },
        taxStudioTelemetry: { total_pins: 0, total_unique_slugs: 0, mapped_count: 0, unmapped_count: 0, pending_count: 0, due_count: 0, coverage_pct: 0, zero_annotation_pins_count: 0, execution_mode: 'fleet', last_synced_at: null, last_updated_at: null },
        taxStudioCapsules: [],
        taxStudioTreeRoots: [],
        taxStudioTopInterests: [],
        taxStudioPairsList: [],
        taxStudioTripletsList: [],
        taxStudioPairsTotal: 0,
        taxStudioTripletsTotal: 0,
        taxStudioZeroAnnotationCount: 0,
        taxStudioPagination: {
          top_interests: { total: 0, page: 1, limit: 25, total_pages: 1, sort: 'velocity' },
          pairs: { total: 0, page: 1, limit: 25, total_pages: 1, sort: 'velocity' },
          triplets: { total: 0, page: 1, limit: 25, total_pages: 1, sort: 'velocity' }
        },
        taxStudioLoading: false,
        taxStudioLoaded: false,
        taxStudioSyncing: false,
        taxStudioActionBusy: false,
        taxStudioTargetFolderId: '',
        taxStudioInspector: { active: false, key: '', title: '', breadcrumbs: [], trackTerm: '', mode: 'all', tags: [], tree: '' },
        taxStudioPins: [],
        taxStudioPinsTotal: 0,
        taxStudioPinsPage: 1,
        taxStudioPinsLimit: 24,
        taxStudioPinsTotalPages: 1,
        taxStudioPinsSort: 'velocity',
        taxStudioPinsLoading: false,
        campTaxLoaded: false,
        campTaxLoading: false,
        campTaxTotalUniqueSlugs: 0,
        campTaxCadenceMode: '',
        campTaxSavingCadence: false,
        kwTaxSurface: 'all',
        kwTaxLoading: false,
        kwTaxPinsLoading: false,
        kwTaxLoadedForKeywordId: null,
        _taxStudioReqSeq: 0,
        _taxStudioPinsSeq: 0,
        _taxStudioAbort: null,
        _taxStudioPinsAbort: null,
        _taxStudioSearchTimer: null,
        _taxStudioInstKey: () => 0,

        _taxStudioCache: (() => {
          const wm = new WeakMap();
          const fb = { payloads: new Map(), pins: new Map() };
          return function () {
            const k = (this && typeof this._taxStudioInstKey === 'function') ? this._taxStudioInstKey : null;
            if (!k) return fb;
            let st = wm.get(k);
            if (!st) { st = { payloads: new Map(), pins: new Map() }; wm.set(k, st); }
            return st;
          };
        })(),

        _taxStudioEntityId() {
          return this.taxStudioContext === 'campaign' ? (this.activeFolderId || this.activeFolder?.id || null) : (this.selectedKeyword?.id || null);
        },

        _taxStudioBasePath() {
          const id = this._taxStudioEntityId();
          if (!id) return '';
          return this.taxStudioContext === 'campaign'
            ? ('/api/folders/' + encodeURIComponent(id) + '/taxonomy')
            : ('/api/keywords/' + encodeURIComponent(id) + '/taxonomy');
        },

        _taxStudioApiUrl(path) { return typeof this.getApiUrl === 'function' ? this.getApiUrl(path) : path; },

        _taxStudioFetch(url, opts = {}) {
          const fn = window.PAE?.apiFetch || window.apiFetch;
          return fn(this._taxStudioApiUrl(url), opts);
        },

        _taxStudioApplyUrlTabOnce() {
          if (this._taxStudioUrlTabApplied) return;
          this._taxStudioUrlTabApplied = true;
          try {
            if (typeof window === 'undefined' || !window.location) return;
            const rawSearch = window.location.search
              || (String(window.location.href || '').includes('?') ? ('?' + String(window.location.href).split('?')[1]) : '')
              || (String(window.location.pathname || '').includes('?') ? ('?' + String(window.location.pathname).split('?')[1]) : '');
            if (!rawSearch) return;
            const qp = new URLSearchParams(rawSearch);
            const t = String(qp.get('tab') || '').trim().toLowerCase();
            if (t === 'pairs') { this.taxStudioActiveTab = 'pairs'; this.taxStudioPairsMode = 'pairs'; }
            else if (t === 'triplets') { this.taxStudioActiveTab = 'pairs'; this.taxStudioPairsMode = 'triplets'; }
            else if (t === 'tree' || t === 'top') { this.taxStudioActiveTab = t; }
            else if (t) { this.taxStudioActiveTab = 'pairs'; }
          } catch (_) {}
        },

        taxStudioFormatUpdated() {
          const raw = this.taxStudioTelemetry?.last_synced_at || this.taxStudioTelemetry?.last_updated_at || this.activeFolder?.taxonomy_last_synced_at || '';
          const ts = Date.parse(raw);
          if (!Number.isFinite(ts)) return 'Not synced yet';
          const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
          if (mins < 1) return 'Synced just now';
          if (mins < 60) return 'Synced ' + mins + 'm ago';
          const hrs = Math.floor(mins / 60);
          if (hrs < 24) return 'Synced ' + hrs + 'h ago';
          const days = Math.floor(hrs / 24);
          return days < 30 ? ('Synced ' + days + 'd ago') : ('Synced ' + new Date(ts).toISOString().slice(0, 10));
        },

        taxStudioVelCls(v) {
          return (v !== null && v !== undefined && v !== '' && Number(v) > 0)
            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800'
            : 'kw-p kw-m';
        },

        taxStudioFormatVel(v) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatRelatedVelocity === 'function') return window.PAE.formatRelatedVelocity(v);
          return (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? '—' : (Number(v) <= 0 ? '0/d' : ('+' + (Math.round(Number(v) * 10) / 10) + '/d'));
        },

        taxStudioSurfaceBtnCls(key) {
          if (key === 'related' && !this.taxStudioIncludeRelated) return 'kw-w kw-m border-dashed opacity-65';
          return this.taxStudioSurface === key ? 'kw-pri border-transparent font-semibold' : 'kw-btn';
        },

        taxStudioCapsuleCls(cap) {
          if (this.taxStudioBranchFilter === cap?.path) return 'kw-pri border-transparent';
          if (cap?.kind === 'unmapped') return 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800 hover:border-slate-400';
          return 'kw-w kw-t hover:border-slate-400 dark:hover:border-slate-600';
        },

${getTaxonomyStudioInspectorClientMembers()},

        taxStudioApplyPayload(data) {
          if (!data || typeof data !== 'object') return;
          this.taxStudioSurface = data.surface || this.taxStudioSurface || 'all';
          this.kwTaxSurface = this.taxStudioSurface;
          if (typeof data.include_related === 'boolean') this.taxStudioIncludeRelated = data.include_related;
          this.taxStudioSurfaceCounts = { all: 0, active_serp: 0, displaced_vault: 0, newborn: 0, related: 0, ...(data.surface_counts || {}) };
          this.taxStudioTelemetry = { ...this.taxStudioTelemetry, ...(data.telemetry || {}) };
          this.campTaxTotalUniqueSlugs = Number(data.telemetry?.campaign_total_unique_slugs ?? data.telemetry?.total_unique_slugs ?? data.surface_counts?.total_unique_slugs ?? this.campTaxTotalUniqueSlugs ?? 0);
          this.taxStudioCapsules = (Array.isArray(data.category_capsules) ? data.category_capsules : [])
            .filter((c) => c && c.path !== '__standalone__' && c.kind !== 'standalone');
          const tabs = data.tabs && typeof data.tabs === 'object' ? data.tabs : {};
          this.taxStudioTreeRoots = (Array.isArray(tabs.hierarchy_tree?.roots) ? tabs.hierarchy_tree.roots : [])
            .filter((r) => r && r.path !== '__standalone__' && r.kind !== 'standalone');
          const _fr = (rows) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(rows) : (Array.isArray(rows) ? rows : []);
          this.taxStudioTopInterests = _fr(Array.isArray(tabs.top_interests) ? tabs.top_interests : []);
          const pt = tabs.pairs_triplets && typeof tabs.pairs_triplets === 'object' ? tabs.pairs_triplets : {};
          this.taxStudioPairsList = _fr(Array.isArray(pt.pairs) ? pt.pairs : []);
          this.taxStudioTripletsList = _fr(Array.isArray(pt.triplets) ? pt.triplets : []);
          this.taxStudioPairsTotal = Number(pt.pairs_total ?? this.taxStudioPairsList.length);
          this.taxStudioTripletsTotal = Number(pt.triplets_total ?? this.taxStudioTripletsList.length);
          this.taxStudioZeroAnnotationCount = Number(data.telemetry?.zero_annotation_pins_count ?? tabs.unmapped_emerging?.zero_annotation_pins_count ?? 0);
          const pg = tabs.pagination && typeof tabs.pagination === 'object' ? tabs.pagination : {};
          this.taxStudioPagination = {
            top_interests: pg.top_interests || { total: this.taxStudioTopInterests.length, page: 1, limit: 25, total_pages: 1, sort: 'velocity' },
            pairs: pg.pairs || { total: this.taxStudioPairsTotal, page: 1, limit: 25, total_pages: 1, sort: 'velocity' },
            triplets: pg.triplets || { total: this.taxStudioTripletsTotal, page: 1, limit: 25, total_pages: 1, sort: 'velocity' }
          };
          this.taxStudioLoaded = true;
          this.campTaxLoaded = true;
          if (this.taxStudioContext === 'keyword' && this.selectedKeyword?.id) this.kwTaxLoadedForKeywordId = this.selectedKeyword.id;
        },

        async taxStudioLoad(surfaceOverride = null, options = {}) {
          this._taxStudioApplyUrlTabOnce();
          const basePath = this._taxStudioBasePath();
          if (!basePath) return;
          const surf = surfaceOverride || this.taxStudioSurface || 'all';
          const hasExplicitRel = typeof options.includeRelated === 'boolean';
          const sendRel = hasExplicitRel || this._taxStudioIncludeRelatedPinned;
          const incRel = hasExplicitRel ? options.includeRelated : this.taxStudioIncludeRelated;
          const tree = String(this.taxStudioBranchFilter || '').trim();
          const q = String(this.taxStudioSearch || '').trim();
          const tab = String(this.taxStudioActiveTab || 'pairs');
          const pMode = this.taxStudioPairsMode === 'triplets' ? 'triplets' : 'pairs';
          const tPage = Math.max(1, Number(this.taxStudioTabPage || 1));
          const tLim = Math.max(1, Math.min(40, Number(this.taxStudioTabLimit || 25)));
          const tSort = tab === 'pairs' ? (this.taxStudioPairsSort || 'velocity') : String(this.taxStudioTabSort || '');
          const folderScope = this.taxStudioContext === 'keyword' && this.activeFolderId ? String(this.activeFolderId) : '';
          const cacheKey = [basePath, surf, sendRel ? ('rel:' + (incRel ? 1 : 0)) : 'rel:auto', folderScope, tree, q, tab, pMode, tPage, tLim, tSort].join('|');
          const store = this._taxStudioCache();
          if (!options.refresh && store.payloads.has(cacheKey)) {
            this.taxStudioApplyPayload(store.payloads.get(cacheKey));
            return;
          }
          if (this._taxStudioAbort) { try { this._taxStudioAbort.abort(); } catch (_) {} }
          const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._taxStudioAbort = ac;
          const seq = ++this._taxStudioReqSeq;
          this.taxStudioLoading = true;
          this.campTaxLoading = true;
          this.kwTaxLoading = true;
          try {
            const qs = new URLSearchParams({ surface: surf, tab, pairs_mode: pMode, tab_page: String(tPage), tab_limit: String(tLim) });
            if (sendRel) qs.set('include_related', incRel ? 'true' : 'false');
            if (folderScope) qs.set('folder_id', folderScope);
            if (tree && tree !== '__unmapped_emerging__') qs.set('tree', tree);
            if (q) qs.set('q', q);
            if (tSort) qs.set('tab_sort', tSort);
            if (options.refresh) qs.set('refresh', 'true');
            const res = await this._taxStudioFetch(basePath + '?' + qs.toString(), ac ? { signal: ac.signal } : {});
            if (seq !== this._taxStudioReqSeq) return;
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              store.payloads.set(cacheKey, data);
              this.taxStudioApplyPayload(data);
            } else if (!options.silent) {
              this.showToast(data.message || data.error || 'Failed to load taxonomy studio', 'error');
            }
          } catch (err) {
            if (err?.name !== 'AbortError' && !options.silent) this.showToast('Taxonomy load failed: ' + err.message, 'error');
          } finally {
            if (seq === this._taxStudioReqSeq) { this.taxStudioLoading = false; this.campTaxLoading = false; this.kwTaxLoading = false; }
          }
        },

        async taxStudioSetSurface(surf) {
          if (!surf || surf === this.taxStudioSurface) return;
          this.taxStudioSurface = surf;
          this.kwTaxSurface = surf;
          this.taxStudioTabPage = 1;
          await this.taxStudioLoad(surf, this._taxStudioIncludeRelatedPinned ? { includeRelated: this.taxStudioIncludeRelated } : {});
          if (this.taxStudioInspector?.active) await this.taxStudioLoadPins({ resetPage: true });
        },

        async taxStudioToggleIncludeRelated() {
          const prev = this.taxStudioIncludeRelated;
          const prevSurf = this.taxStudioSurface;
          const next = !prev;
          this.taxStudioIncludeRelated = next;
          this._taxStudioIncludeRelatedPinned = true;
          this.taxStudioTabPage = 1;
          if (!next && this.taxStudioSurface === 'related') this.taxStudioSurface = 'all';
          const st = this._taxStudioCache();
          st.payloads.clear();
          st.pins.clear();
          try {
            const fid = this.taxStudioContext === 'campaign' ? (this.activeFolderId || this.activeFolder?.id || null) : (this.activeFolderId || null);
            const res = fid
              ? await this._taxStudioFetch('/api/folders/' + encodeURIComponent(fid), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taxonomy_scope_include_related: next, metadata: { taxonomy_scope_include_related: next } }) })
              : await this._taxStudioFetch('/api/workspaces/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taxonomy_scope_include_related: next }) });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            if (fid) {
              if (data.folder && typeof data.folder === 'object') this.activeFolder = this.activeFolder ? { ...this.activeFolder, ...data.folder } : data.folder;
              else if (this.activeFolder && typeof this.activeFolder === 'object') this.activeFolder = { ...this.activeFolder, taxonomy_scope_include_related: next };
              if (typeof this.syncFolderSettingsFromActive === 'function') this.syncFolderSettingsFromActive();
            }
            window.PAE?.invalidateBootstrap?.(fid ? 'folders' : 'workspace_settings');
          } catch (err) {
            this.taxStudioIncludeRelated = prev;
            this.taxStudioSurface = prevSurf;
            if (!(err?.name === 'AbortError' || err?.aborted)) this.showToast('Could not update include related setting: ' + (err?.message || 'Error'), 'error');
            return;
          }
          await this.taxStudioLoad(this.taxStudioSurface, { includeRelated: next, refresh: false });
          if (this.taxStudioInspector?.active) await this.taxStudioLoadPins({ resetPage: true });
        },

        async _taxStudioSubmitKeyword(rawTerm, folderId, successLabel, failLabel, refreshFolders = false) {
          const term = this.decodeText(rawTerm || '').trim();
          if (!term || this.taxStudioActionBusy) return;
          this.taxStudioActionBusy = true;
          try {
            const fid = Number(folderId || 0) || null;
            const idemKey = window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('taxin') : ('taxin_' + Date.now());
            const res = await this._taxStudioFetch('/api/keywords/intake', {
              method: 'POST', timeout: 45000, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
              body: JSON.stringify({ keywords: [term], folder_id: fid })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            this.showToast(successLabel.replace('%s', term), 'success');
            window.PAE?.invalidateBootstrap?.('folders');
            if (fid) window.PAE?.emitCampaignCountsUpdated?.({ folder_id: fid, ...(data?.folder ? { folder: data.folder } : {}), refresh: true });
            if (typeof this.fetchKeywords === 'function') this.fetchKeywords(true).catch(() => {});
            if (refreshFolders && typeof this.fetchFolders === 'function') this.fetchFolders().catch(() => {});
            if (typeof this.loadActiveFolder === 'function') this.loadActiveFolder(false).catch(() => {});
          } catch (err) { this.showToast(failLabel + ': ' + err.message, 'error'); } finally { this.taxStudioActionBusy = false; }
        },

        async taxStudioTrackTerm(rawTerm) {
          const folderId = Number(this.activeFolderId || this.taxStudioTargetFolderId || 0) || null;
          return this._taxStudioSubmitKeyword(rawTerm, folderId, 'Tracked keyword "%s"', 'Track keyword failed', false);
        },

        async taxStudioAddToCampaign(rawTerm) {
          const term = this.decodeText(rawTerm || '').trim();
          if (!term || this.taxStudioActionBusy) return;
          const folderId = Number(this.activeFolderId || this.taxStudioTargetFolderId || 0);
          if (!folderId) { this.showToast('Select or create a campaign first.', 'warning'); return; }
          return this._taxStudioSubmitKeyword(term, folderId, 'Added "%s" to campaign', 'Add to campaign failed', true);
        },

        async taxStudioTriggerSync(forceRefresh = false) {
          const basePath = this._taxStudioBasePath();
          if (!basePath || this.taxStudioSyncing) return;
          this.taxStudioSyncing = true;
          try {
            const res = await this._taxStudioFetch(basePath + '/sync', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force_refresh: Boolean(forceRefresh) })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 || res.status === 429) {
              this.showToast(data.message || (res.status === 503 ? 'Fleet taxonomy sync requires automation credentials.' : 'Pinterest rate limit active. Retry shortly.'), res.status === 503 ? 'error' : 'warning');
              return;
            }
            if (!res.ok && res.status !== 202) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            const isFleet = res.status === 202 || data.queued || data.execution_mode === 'fleet';
            this.showToast(data.message || (isFleet ? 'Taxonomy sync queued via background fleet.' : 'Taxonomy synced.'), 'success');
            if (!isFleet) { const st = this._taxStudioCache(); st.payloads.clear(); st.pins.clear(); await this.taxStudioLoad(this.taxStudioSurface, { refresh: true }); }
          } catch (err) { this.showToast('Taxonomy sync failed: ' + err.message, 'error'); } finally { this.taxStudioSyncing = false; }
        },

        async campTaxSaveCadence(rawMode) {
          if (!this.activeFolderId || this.campTaxSavingCadence) return;
          const mode = String(rawMode ?? '').trim();
          const inherited = mode === '';
          const numericVal = inherited ? null : Number(mode);
          if (!inherited && ![0, 7, 14, 30].includes(numericVal)) return;
          const prevMode = this.campTaxCadenceMode;
          const prevFolderMode = this.folderSettings ? this.folderSettings.taxonomy_refresh_mode : undefined;
          const rollback = () => { this.campTaxCadenceMode = prevMode; if (this.folderSettings && prevFolderMode !== undefined) this.folderSettings.taxonomy_refresh_mode = prevFolderMode; };
          this.campTaxCadenceMode = mode;
          if (this.folderSettings) this.folderSettings.taxonomy_refresh_mode = mode;
          this.campTaxSavingCadence = true;
          try {
            const res = await this._taxStudioFetch('/api/folders/' + encodeURIComponent(this.activeFolderId), {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ taxonomy_refresh_days: numericVal, reset_taxonomy_refresh_days: inherited })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              if (data.folder) { this.activeFolder = this.activeFolder ? { ...this.activeFolder, ...data.folder } : data.folder; if (typeof this.syncFolderSettingsFromActive === 'function') this.syncFolderSettingsFromActive(); }
              this.showToast('Taxonomy refresh cadence updated', 'success');
            } else { rollback(); this.showToast(data.message || data.error || 'Failed to update cadence', 'error'); }
          } catch (err) { rollback(); if (!(err?.name === 'AbortError' || err?.aborted)) this.showToast('Cadence update failed: ' + err.message, 'error'); } finally { this.campTaxSavingCadence = false; }
        },

        fetchCampaignTaxonomy(options = {}) { return this.taxStudioLoad(this.taxStudioSurface || 'all', { refresh: Boolean(options?.refresh) }); },
        fetchKeywordTaxonomy(surface = 'all', options = {}) { return this.taxStudioLoad(surface, options); },
        _resetTaxStudioState() {
          if (this._taxStudioAbort) { try { this._taxStudioAbort.abort(); } catch (_) {} this._taxStudioAbort = null; }
          if (this._taxStudioPinsAbort) { try { this._taxStudioPinsAbort.abort(); } catch (_) {} this._taxStudioPinsAbort = null; }
          if (this._taxStudioSearchTimer) { clearTimeout(this._taxStudioSearchTimer); this._taxStudioSearchTimer = null; }
          const st = this._taxStudioCache();
          st.payloads.clear();
          st.pins.clear();
          this.taxStudioSurface = 'all';
          this.kwTaxSurface = 'all';
          this.taxStudioActiveTab = 'pairs';
          this.taxStudioPairsMode = 'pairs';
          this.taxStudioPairsSort = 'velocity';
          this.taxStudioTabSort = '';
          this._taxStudioUrlTabApplied = false;
          this._taxStudioIncludeRelatedPinned = false;
          this.taxStudioBranchFilter = '';
          this.taxStudioCapsulesExpanded = false;
          this.taxStudioSearch = '';
          this.taxStudioExpandedTrees = {};
          this.taxStudioTabPage = 1;
          this.taxStudioCapsules = [];
          this.taxStudioTreeRoots = [];
          this.taxStudioTopInterests = [];
          this.taxStudioPairsList = [];
          this.taxStudioTripletsList = [];
          this.taxStudioPairsTotal = 0;
          this.taxStudioTripletsTotal = 0;
          this.taxStudioZeroAnnotationCount = 0;
          this.taxStudioSurfaceCounts = { all: 0, active_serp: 0, displaced_vault: 0, newborn: 0, related: 0 };
          this.taxStudioTelemetry = { total_pins: 0, total_unique_slugs: 0, mapped_count: 0, unmapped_count: 0, pending_count: 0, due_count: 0, coverage_pct: 0, zero_annotation_pins_count: 0, execution_mode: 'fleet', last_synced_at: null, last_updated_at: null };
          this.taxStudioLoaded = false;
          this.campTaxLoaded = false;
          this.kwTaxLoadedForKeywordId = null;
          this.taxStudioClearInspector();
        },
        _resetKwTaxState() { return this._resetTaxStudioState(); }`;
}
