/**
 * Unified Master-Detail Taxonomy Studio Client Mixin (src/ui/shared/taxonomy-studio-client.mjs) (< 300 LOC)
 * Shared by BOTH `foldersApp()` (`context: 'campaign'`) and `keywordStudio()` (`context: 'keyword'`).
 * Pure client JS snippet (0 `<script>` tags), WeakMap non-reactive caches, AbortController race gates,
 * 6 canonical surfaces, end-to-end `include_related` scope toggle, Sync Now & Track/Campaign actions.
 */
import { getTaxonomyStudioInspectorClientMembers } from './taxonomy-studio-inspector-client.mjs';

export function getTaxonomyStudioClientMembers({ context = 'campaign' } = {}) {
  const isCamp = context === 'campaign';
  return `        taxStudioContext: ${JSON.stringify(isCamp ? 'campaign' : 'keyword')},
        taxStudioSurfaces: [
          { key: 'all', label: 'All' },
          { key: 'organic_serp', label: 'Organic SERP' },
          { key: 'newborn', label: 'Newborn' },
          { key: 'related', label: 'Related' },
          { key: 'creators', label: 'Creators' },
          { key: 'promoted_ads', label: 'Promoted Ads' }
        ],
        taxStudioTabs: [
          { key: 'tree', label: 'Hierarchy Tree' },
          { key: 'top', label: 'Top Interests' },
          { key: 'gaps', label: 'Arbitrage Gaps' },
          { key: 'matrix', label: 'Cross-Surface Matrix' },
          { key: 'unmapped', label: 'Unmapped & Emerging' }
        ],
        taxStudioSurface: 'all',
        taxStudioIncludeRelated: true,
        taxStudioActiveTab: 'tree',
        taxStudioBranchFilter: '',
        taxStudioSearch: '',
        taxStudioExpandedTrees: {},
        taxStudioSurfaceCounts: { all: 0, organic_serp: 0, newborn: 0, related: 0, creators: 0, promoted_ads: 0 },
        taxStudioTelemetry: { total_pins: 0, total_unique_slugs: 0, mapped_count: 0, unmapped_count: 0, pending_count: 0, due_count: 0, coverage_pct: 0, zero_annotation_pins_count: 0, execution_mode: 'fleet', interactive_sync_limit: 5000, last_synced_at: null, last_updated_at: null },
        taxStudioCapsules: [],
        taxStudioTreeRoots: [],
        taxStudioTreeStandalone: null,
        taxStudioTopInterests: [],
        taxStudioArbitrageGaps: [],
        taxStudioMatrixRows: [],
        taxStudioMatrixPairs: [],
        taxStudioUnmappedTerms: [],
        taxStudioZeroAnnotationCount: 0,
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
          const fn = typeof window !== 'undefined' ? (window.safeApiFetch || window.apiFetch || fetch) : fetch;
          return fn(this._taxStudioApiUrl(url), opts);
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

        taxStudioFormatPinVel(pin) {
          if (pin?.is_day1_blocked) return 'Day 1';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatVelocitySafe === 'function') return window.PAE.formatVelocitySafe(pin?.daily_save_velocity, { is_day1_blocked: true, day1Label: 'Day 1' });
          return pin?.daily_save_velocity == null ? 'Day 1' : this.taxStudioFormatVel(pin.daily_save_velocity);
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
          this.taxStudioSurfaceCounts = { all: 0, organic_serp: 0, newborn: 0, related: 0, creators: 0, promoted_ads: 0, ...(data.surface_counts || {}) };
          this.taxStudioTelemetry = { ...this.taxStudioTelemetry, ...(data.telemetry || {}) };
          this.campTaxTotalUniqueSlugs = Number(data.telemetry?.campaign_total_unique_slugs ?? data.telemetry?.total_unique_slugs ?? data.surface_counts?.total_unique_slugs ?? this.campTaxTotalUniqueSlugs ?? 0);
          this.taxStudioCapsules = Array.isArray(data.category_capsules) ? data.category_capsules : [];
          const tabs = data.tabs && typeof data.tabs === 'object' ? data.tabs : {};
          this.taxStudioTreeRoots = Array.isArray(tabs.hierarchy_tree?.roots) ? tabs.hierarchy_tree.roots : [];
          this.taxStudioTreeStandalone = tabs.hierarchy_tree?.standalone || null;
          const _fr = (rows) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(rows) : (Array.isArray(rows) ? rows : []);
          this.taxStudioTopInterests = _fr(Array.isArray(tabs.top_interests) ? tabs.top_interests : []);
          this.taxStudioArbitrageGaps = _fr(Array.isArray(tabs.arbitrage_gaps) ? tabs.arbitrage_gaps : []);
          this.taxStudioMatrixRows = _fr(Array.isArray(tabs.cross_surface_matrix?.rows) ? tabs.cross_surface_matrix.rows : []);
          this.taxStudioMatrixPairs = Array.isArray(tabs.cross_surface_matrix?.pairs) ? tabs.cross_surface_matrix.pairs : [];
          this.taxStudioUnmappedTerms = _fr(Array.isArray(tabs.unmapped_emerging?.terms) ? tabs.unmapped_emerging.terms : []);
          this.taxStudioZeroAnnotationCount = Number(tabs.unmapped_emerging?.zero_annotation_pins_count ?? data.telemetry?.zero_annotation_pins_count ?? 0);
          this.taxStudioLoaded = true;
          this.campTaxLoaded = true;
          if (this.taxStudioContext === 'keyword' && this.selectedKeyword?.id) this.kwTaxLoadedForKeywordId = this.selectedKeyword.id;
        },

        async taxStudioLoad(surfaceOverride = null, options = {}) {
          const basePath = this._taxStudioBasePath();
          if (!basePath) return;
          const surf = surfaceOverride || this.taxStudioSurface || 'all';
          const incRel = typeof options.includeRelated === 'boolean' ? options.includeRelated : this.taxStudioIncludeRelated;
          const cacheKey = basePath + '|' + surf + '|rel:' + (incRel ? 1 : 0);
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
            const qs = new URLSearchParams({ surface: surf, include_related: incRel ? 'true' : 'false' });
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
          await this.taxStudioLoad(surf, { includeRelated: this.taxStudioIncludeRelated });
          if (this.taxStudioInspector?.active) await this.taxStudioLoadPins({ resetPage: true });
        },

        async taxStudioToggleIncludeRelated() {
          const next = !this.taxStudioIncludeRelated;
          this.taxStudioIncludeRelated = next;
          if (!next && this.taxStudioSurface === 'related') this.taxStudioSurface = 'all';
          this._taxStudioCache().pins.clear();
          await this.taxStudioLoad(this.taxStudioSurface, { includeRelated: next, refresh: false });
          if (this.taxStudioInspector?.active) await this.taxStudioLoadPins({ resetPage: true });
        },

        async taxStudioTrackTerm(rawTerm) {
          const term = this.decodeText(rawTerm || '').trim();
          if (!term || this.taxStudioActionBusy) return;
          this.taxStudioActionBusy = true;
          try {
            const res = await this._taxStudioFetch('/api/keywords/intake', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                keywords: [term],
                folder_id: this.activeFolderId ? Number(this.activeFolderId) : null
              })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            this.showToast('Tracked keyword "' + term + '"', 'success');
            if (typeof this.fetchKeywords === 'function') this.fetchKeywords(true).catch(() => {});
            if (typeof this.loadActiveFolder === 'function') this.loadActiveFolder(false).catch(() => {});
          } catch (err) { this.showToast('Track keyword failed: ' + err.message, 'error'); } finally { this.taxStudioActionBusy = false; }
        },

        async taxStudioAddToCampaign(rawTerm) {
          const term = this.decodeText(rawTerm || '').trim();
          if (!term || this.taxStudioActionBusy) return;
          const folderId = Number(this.activeFolderId || this.taxStudioTargetFolderId || 0);
          if (!folderId) { this.showToast('Select or create a campaign first.', 'warning'); return; }
          this.taxStudioActionBusy = true;
          try {
            const res = await this._taxStudioFetch('/api/keywords/intake', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ keywords: [term], folder_id: folderId })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            this.showToast('Added "' + term + '" to campaign', 'success');
            if (typeof this.fetchKeywords === 'function') this.fetchKeywords(true).catch(() => {});
            if (typeof this.fetchFolders === 'function') this.fetchFolders().catch(() => {});
            if (typeof this.loadActiveFolder === 'function') this.loadActiveFolder(false).catch(() => {});
          } catch (err) { this.showToast('Add to campaign failed: ' + err.message, 'error'); } finally { this.taxStudioActionBusy = false; }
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
            } else { this.showToast(data.message || data.error || 'Failed to update cadence', 'error'); }
          } catch (err) { this.showToast('Cadence update failed: ' + err.message, 'error'); } finally { this.campTaxSavingCadence = false; }
        },

        loadCampaignTaxonomy(surface = 'all', options = {}) { return this.taxStudioLoad(surface, options); },
        fetchCampaignTaxonomy(options = {}) { return this.taxStudioLoad(this.taxStudioSurface || 'all', { refresh: Boolean(options?.refresh) }); },
        fetchKeywordTaxonomy(surface = 'all', options = {}) { return this.taxStudioLoad(surface, options); },
        triggerKeywordTaxonomySync(forceRefresh = false) { return this.taxStudioTriggerSync(forceRefresh); },
        _resetKwTaxState() {
          const st = this._taxStudioCache();
          st.payloads.clear();
          st.pins.clear();
          this.taxStudioSurface = 'all';
          this.kwTaxSurface = 'all';
          this.taxStudioBranchFilter = '';
          this.taxStudioSearch = '';
          this.taxStudioLoaded = false;
          this.kwTaxLoadedForKeywordId = null;
          this.taxStudioClearInspector();
        }`;
}
