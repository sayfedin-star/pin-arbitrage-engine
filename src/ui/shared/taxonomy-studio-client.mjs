/**
 * Unified Master-Detail Taxonomy Studio Client Mixin (src/ui/shared/taxonomy-studio-client.mjs).
 * Shared by BOTH `foldersApp()` (`context: 'campaign'`) and `keywordStudio()` (`context: 'keyword'`).
 * Pure client JS snippet (0 raw script tags), WeakMap non-reactive caches, AbortController race gates,
 * 5 topic-pure surfaces, persistent `include_related` scope toggle, SSR seed/preload boot & alias-backed legacy flags.
 */
import { getTaxonomyStudioInspectorClientMembers } from './taxonomy-studio-inspector-client.mjs';

const EMPTY_TELEMETRY = '{ total_pins: 0, total_unique_slugs: 0, mapped_count: 0, unmapped_count: 0, pending_count: 0, due_count: 0, coverage_pct: 0, zero_annotation_pins_count: 0, last_synced_at: null, last_updated_at: null }';
const PG_DEF = "{ total: 0, page: 1, limit: 25, total_pages: 1, sort: 'velocity' }";
const EMPTY_INSPECTOR = "{ active: false, key: '', title: '', breadcrumbs: [], trackTerm: '', trackTerms: [], mode: 'all', tags: [], tree: '' }";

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
        taxStudioSurface: 'all', taxStudioIncludeRelated: true, taxStudioSavingRelated: false, _taxStudioIncludeRelatedPinned: false, _taxStudioUrlTabApplied: false,
        taxStudioActiveTab: 'pairs', taxStudioPairsMode: 'pairs', taxStudioPairsSort: 'velocity', taxStudioTabPage: 1, taxStudioTabLimit: 25, taxStudioTabSort: '',
        _taxStudioUserSetSort: false, _taxStudioUserSetPinsSort: false, _taxStudioDay1Applied: false,
        taxStudioBranchFilter: '', taxStudioCapsulesExpanded: false, taxStudioSearch: '', taxStudioExpandedTrees: {}, taxStudioExpandedPinTags: {}, taxStudioTrackedSlugs: {},
        taxStudioSurfaceCounts: {}, taxStudioTelemetry: ${EMPTY_TELEMETRY},
        taxStudioCapsules: [], taxStudioTreeRoots: [], taxStudioTopInterests: [], taxStudioPairsList: [], taxStudioTripletsList: [],
        taxStudioPairsTotal: 0, taxStudioTripletsTotal: 0, taxStudioZeroAnnotationCount: 0,
        taxStudioPagination: { top_interests: ${PG_DEF}, pairs: ${PG_DEF}, triplets: ${PG_DEF} },${isCamp ? '' : `
        taxStudioLoading: false,`}
        taxStudioLoaded: false, taxStudioSyncing: false, taxStudioSyncCooldownSec: 0, _taxStudioSyncCooldownKind: 'queued', _taxStudioSyncTimer: null, taxStudioActionBusy: false, taxStudioTargetFolderId: '',
        taxStudioInspector: ${EMPTY_INSPECTOR},
        taxStudioPins: [], taxStudioPinsTotal: 0, taxStudioPinsPage: 1, taxStudioPinsLimit: 24, taxStudioPinsTotalPages: 1, taxStudioPinsSort: 'velocity', taxStudioPinsLoading: false,
        get campTaxLoading() { return this.taxStudioLoading; }, set campTaxLoading(v) { this.taxStudioLoading = Boolean(v); },
        get campTaxLoaded() { return this.taxStudioLoaded; }, set campTaxLoaded(v) { this.taxStudioLoaded = Boolean(v); },
        get kwTaxSurface() { return this.taxStudioSurface; }, set kwTaxSurface(v) { this.taxStudioSurface = v || 'all'; },
        get kwTaxLoading() { return this.taxStudioLoading; }, set kwTaxLoading(v) { this.taxStudioLoading = Boolean(v); },
        get kwTaxPinsLoading() { return this.taxStudioPinsLoading; }, set kwTaxPinsLoading(v) { this.taxStudioPinsLoading = Boolean(v); },
        campTaxTotalUniqueSlugs: 0, campTaxCadenceMode: '', campTaxSavingCadence: false, kwTaxLoadedForKeywordId: null,
        _taxStudioReqSeq: 0, _taxStudioPinsSeq: 0, _taxStudioSyncSeq: 0, _taxStudioAbort: null, _taxStudioPinsAbort: null, _taxStudioSearchTimer: null,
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
          return '/api/' + (this.taxStudioContext === 'campaign' ? 'folders/' : 'keywords/') + encodeURIComponent(id) + '/taxonomy';
        },

        _taxStudioFetch(url, opts = {}) {
          const fn = window.PAE?.apiFetch || window.apiFetch;
          return fn(typeof this.getApiUrl === 'function' ? this.getApiUrl(url) : url, opts);
        },

        _taxStudioApplyUrlTabOnce() {
          if (this._taxStudioUrlTabApplied) return;
          this._taxStudioUrlTabApplied = true;
          try {
            if (typeof window === 'undefined' || !window.location) return;
            const href = String(window.location.href || ''), path = String(window.location.pathname || '');
            const rawSearch = window.location.search || (href.includes('?') ? ('?' + href.split('?')[1]) : '') || (path.includes('?') ? ('?' + path.split('?')[1]) : '');
            if (!rawSearch) return;
            const t = String(new URLSearchParams(rawSearch).get('tab') || '').trim().toLowerCase();
            if (t === 'triplets') { this.taxStudioActiveTab = 'pairs'; this.taxStudioPairsMode = 'triplets'; }
            else if (t === 'tree' || t === 'top') this.taxStudioActiveTab = t;
            else if (t) { this.taxStudioActiveTab = 'pairs'; this.taxStudioPairsMode = 'pairs'; }
          } catch (_) {}
        },

        _buildTaxStudioCacheKey(parts) {
          return [parts.basePath, parts.surf, parts.relKey, parts.folderScope, parts.tree, parts.q, parts.tab, parts.pMode, parts.tPage, parts.tLim, parts.tSort].join('|');
        },

        _taxStudioRequest(surf, options = {}) {
          const basePath = this._taxStudioBasePath();
          if (!basePath) return null;
          const hasExplicitRel = typeof options.includeRelated === 'boolean';
          const sendRel = hasExplicitRel || this._taxStudioIncludeRelatedPinned;
          const incRel = hasExplicitRel ? options.includeRelated : this.taxStudioIncludeRelated;
          const tab = String(this.taxStudioActiveTab || 'pairs');
          const p = {
            basePath, surf, relKey: sendRel ? ('rel:' + (incRel ? 1 : 0)) : 'rel:auto', tab,
            folderScope: this.taxStudioContext === 'keyword' && this.activeFolderId ? String(this.activeFolderId) : '',
            tree: String(this.taxStudioBranchFilter || '').trim(), q: String(this.taxStudioSearch || '').trim(),
            pMode: this.taxStudioPairsMode === 'triplets' ? 'triplets' : 'pairs', tPage: Math.max(1, Number(this.taxStudioTabPage || 1)),
            tLim: Math.max(1, Math.min(40, Number(this.taxStudioTabLimit || 25))),
            tSort: tab === 'pairs' ? (this.taxStudioPairsSort || 'velocity') : String(this.taxStudioTabSort || '')
          };
          const qs = new URLSearchParams({ surface: surf, tab, pairs_mode: p.pMode, tab_page: String(p.tPage), tab_limit: String(p.tLim) });
          if (sendRel) qs.set('include_related', incRel ? 'true' : 'false');
          if (p.folderScope) qs.set('folder_id', p.folderScope);
          if (p.tree && p.tree !== '__unmapped_emerging__') qs.set('tree', p.tree);
          if (p.q) qs.set('q', p.q);
          if (p.tSort) qs.set('tab_sort', p.tSort);
          return { url: basePath + '?' + qs.toString(), cacheKey: this._buildTaxStudioCacheKey(p) };
        },

        taxStudioSeedFromFolder(folder) {
          if (!folder || typeof folder !== 'object' || this.taxStudioLoaded || this.taxStudioContext !== 'campaign') return;
          const hc = folder.header_counts || {}, s = folder.taxonomy_seed || {};
          const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
          const counts = { ...this.taxStudioSurfaceCounts };
          if (num(s.active_pins) !== null) counts.active_serp = num(s.active_pins);
          if (num(s.vault_pins) !== null) counts.displaced_vault = num(s.vault_pins);
          this.taxStudioSurfaceCounts = counts;
          const t = { ...this.taxStudioTelemetry };
          const slugs = num(hc.taxonomy_terms_count ?? folder.taxonomy_terms_count);
          if (slugs !== null) t.total_unique_slugs = slugs;
          if (num(s.mapped) !== null) t.mapped_count = num(s.mapped);
          if (s.last_synced_at || folder.taxonomy_last_synced_at) t.last_synced_at = s.last_synced_at || folder.taxonomy_last_synced_at;
          this.taxStudioTelemetry = t;
          if (typeof s.include_related === 'boolean' && !this._taxStudioIncludeRelatedPinned) this.taxStudioIncludeRelated = s.include_related;
          if (num(s.refresh_days) !== null && [0, 7, 14, 30].includes(num(s.refresh_days))) this.campTaxCadenceMode = String(num(s.refresh_days));
        },

        async taxStudioBootFromSsr() {
          this._taxStudioApplyUrlTabOnce();
          this.taxStudioSeedFromFolder(this.activeFolder);
          const surf = this.taxStudioSurface || 'all';
          const req = this._taxStudioRequest(surf);
          if (!req) { this.taxStudioLoading = false; return; }
          const seq = ++this._taxStudioReqSeq;
          this.taxStudioLoading = true;
          try {
            const pre = typeof this._consumePreload === 'function' ? await this._consumePreload(req.url) : null;
            if (seq !== this._taxStudioReqSeq) return;
            if (pre) { this._taxStudioCache().payloads.set(req.cacheKey, pre.data); await this._taxStudioApply(pre.data); }
            else await this.taxStudioLoad(surf, { refresh: false });
          } finally { if (seq === this._taxStudioReqSeq) this.taxStudioLoading = false; }
        },

${getTaxonomyStudioInspectorClientMembers()},

        taxStudioApplyPayload(data) {
          if (!data || typeof data !== 'object') return false;
          this.taxStudioSurface = data.surface || this.taxStudioSurface || 'all';
          if (typeof data.include_related === 'boolean') this.taxStudioIncludeRelated = data.include_related;
          this.taxStudioSurfaceCounts = { all: 0, active_serp: 0, displaced_vault: 0, newborn: 0, related: 0, ...(data.surface_counts || {}) };
          const tel = data.telemetry || {};
          this.taxStudioTelemetry = { ...this.taxStudioTelemetry, ...tel };
          this.campTaxTotalUniqueSlugs = Number(tel.campaign_total_unique_slugs ?? tel.total_unique_slugs ?? data.surface_counts?.total_unique_slugs ?? this.campTaxTotalUniqueSlugs ?? 0);
          const clean = (rows) => (Array.isArray(rows) ? rows : []).filter((r) => r && r.path !== '__standalone__' && r.kind !== 'standalone');
          this.taxStudioCapsules = clean(data.category_capsules);
          const tabs = data.tabs && typeof data.tabs === 'object' ? data.tabs : {};
          this.taxStudioTreeRoots = clean(tabs.hierarchy_tree?.roots);
          const fr = this._taxPae('freezeRows');
          const _fr = (rows) => (fr ? fr(rows) : (Array.isArray(rows) ? rows : []));
          this.taxStudioTopInterests = _fr(Array.isArray(tabs.top_interests) ? tabs.top_interests : []);
          this._taxStudioMarkTracked(this.taxStudioTopInterests.filter((r) => r && r.is_tracked).flatMap((r) => [r.slug, r.track_term || r.label]));
          const pt = tabs.pairs_triplets && typeof tabs.pairs_triplets === 'object' ? tabs.pairs_triplets : {};
          this.taxStudioPairsList = _fr(Array.isArray(pt.pairs) ? pt.pairs : []);
          this.taxStudioTripletsList = _fr(Array.isArray(pt.triplets) ? pt.triplets : []);
          this.taxStudioPairsTotal = Number(pt.pairs_total ?? this.taxStudioPairsList.length);
          this.taxStudioTripletsTotal = Number(pt.triplets_total ?? this.taxStudioTripletsList.length);
          this.taxStudioZeroAnnotationCount = Number(tel.zero_annotation_pins_count ?? tabs.unmapped_emerging?.zero_annotation_pins_count ?? 0);
          const pg = tabs.pagination && typeof tabs.pagination === 'object' ? tabs.pagination : {};
          const pgDef = (total) => ({ total, page: 1, limit: 25, total_pages: 1, sort: 'velocity' });
          this.taxStudioPagination = { top_interests: pg.top_interests || pgDef(this.taxStudioTopInterests.length), pairs: pg.pairs || pgDef(this.taxStudioPairsTotal), triplets: pg.triplets || pgDef(this.taxStudioTripletsTotal) };
          this.taxStudioLoaded = true;
          if (this.taxStudioContext === 'keyword' && this.selectedKeyword?.id) this.kwTaxLoadedForKeywordId = this.selectedKeyword.id;
          if (this._taxStudioDay1Applied || !(Number(tel.total_pins) > 0 && tel.velocity_ready_pins != null && Number(tel.velocity_ready_pins) === 0)) return false;
          this._taxStudioDay1Applied = true;
          if (!this._taxStudioUserSetPinsSort && this.taxStudioPinsSort === 'velocity') this.taxStudioPinsSort = 'saves';
          if (this._taxStudioUserSetSort) return false;
          const tab = this.taxStudioActiveTab;
          let reload = false;
          if (this.taxStudioPairsSort === 'velocity') { this.taxStudioPairsSort = 'pins'; reload = tab === 'pairs'; }
          if (!this.taxStudioTabSort || this.taxStudioTabSort === 'velocity') { this.taxStudioTabSort = 'pins'; reload = reload || tab === 'top'; }
          return reload;
        },

        _taxStudioApply(data) {
          if (this.taxStudioApplyPayload(data)) return this.taxStudioLoad(this.taxStudioSurface, { silent: true });
          return undefined;
        },

        async taxStudioLoad(surfaceOverride = null, options = {}) {
          this._taxStudioApplyUrlTabOnce();
          const surf = surfaceOverride || this.taxStudioSurface || 'all';
          const req = this._taxStudioRequest(surf, options);
          if (!req) return;
          const store = this._taxStudioCache();
          const isRefresh = options.refresh === true;
          if (this._taxStudioAbort) { try { this._taxStudioAbort.abort(); } catch (_) {} this._taxStudioAbort = null; }
          const seq = ++this._taxStudioReqSeq;
          if (isRefresh) { store.payloads.clear(); store.pins.clear(); }
          else if (store.payloads.has(req.cacheKey)) {
            try {
              const p = this._taxStudioApply(store.payloads.get(req.cacheKey));
              if (p) await p;
            } finally { if (seq === this._taxStudioReqSeq) this.taxStudioLoading = false; }
            return;
          }
          const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._taxStudioAbort = ac;
          this.taxStudioLoading = true;
          try {
            const res = await this._taxStudioFetch(req.url + (isRefresh ? '&refresh=true' : ''), ac ? { signal: ac.signal } : {});
            if (seq !== this._taxStudioReqSeq) return;
            const data = await res.json().catch(() => ({}));
            if (seq !== this._taxStudioReqSeq) return;
            if (res.ok && data.success !== false) {
              store.payloads.set(req.cacheKey, data);
              const reload = this.taxStudioApplyPayload(data);
              if (isRefresh && this.taxStudioInspector?.active) this.taxStudioLoadPins({ resetPage: false });
              if (reload) await this.taxStudioLoad(this.taxStudioSurface, { silent: true });
            } else if (!options.silent) {
              this.showToast(data.message || data.error || 'Failed to load taxonomy studio', 'error');
            }
          } catch (err) {
            if (seq === this._taxStudioReqSeq && err?.name !== 'AbortError' && !options.silent) this.showToast('Taxonomy load failed: ' + err.message, 'error');
          } finally {
            if (this._taxStudioAbort === ac) this._taxStudioAbort = null;
            if (seq === this._taxStudioReqSeq) this.taxStudioLoading = false;
          }
        },

        async taxStudioSetSurface(surf) {
          if (!surf || surf === this.taxStudioSurface || (surf === 'related' && !this.taxStudioIncludeRelated)) return;
          this.taxStudioSurface = surf;
          this.taxStudioTabPage = 1;
          await this.taxStudioLoad(surf, this._taxStudioIncludeRelatedPinned ? { includeRelated: this.taxStudioIncludeRelated } : {});
          if (this.taxStudioInspector?.active) await this.taxStudioLoadPins({ resetPage: true });
        },

        async taxStudioToggleIncludeRelated() {
          if (this.taxStudioSavingRelated) return;
          this.taxStudioSavingRelated = true;
          const prev = this.taxStudioIncludeRelated, prevSurf = this.taxStudioSurface, next = !prev;
          try {
            this.taxStudioIncludeRelated = next;
            this._taxStudioIncludeRelatedPinned = true;
            this.taxStudioTabPage = 1;
            if (!next && this.taxStudioSurface === 'related') this.taxStudioSurface = 'all';
            const st = this._taxStudioCache();
            st.payloads.clear();
            st.pins.clear();
            try {
              const fid = this.taxStudioContext === 'campaign' ? (this.activeFolderId || this.activeFolder?.id || null) : (this.activeFolderId || null);
              const patch = (url, body) => this._taxStudioFetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
              const res = fid
                ? await patch('/api/folders/' + encodeURIComponent(fid), { taxonomy_scope_include_related: next, metadata: { taxonomy_scope_include_related: next } })
                : await patch('/api/workspaces/settings', { taxonomy_scope_include_related: next });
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
          } finally { this.taxStudioSavingRelated = false; }
        },

        _taxStudioStopSyncCooldown() {
          if (this._taxStudioSyncTimer) { clearInterval(this._taxStudioSyncTimer); this._taxStudioSyncTimer = null; }
          this.taxStudioSyncCooldownSec = 0;
        },

        _taxStudioStartSyncCooldown(sec, kind = 'queued') {
          this._taxStudioStopSyncCooldown();
          this._taxStudioSyncCooldownKind = kind;
          this.taxStudioSyncCooldownSec = Math.max(1, Math.round(Number(sec) || 15));
          if (typeof setInterval !== 'function') return;
          this._taxStudioSyncTimer = setInterval(() => {
            this.taxStudioSyncCooldownSec = Math.max(0, this.taxStudioSyncCooldownSec - 1);
            if (this.taxStudioSyncCooldownSec <= 0) this._taxStudioStopSyncCooldown();
          }, 1000);
        },

        async taxStudioTriggerSync(forceRefresh = false) {
          const basePath = this._taxStudioBasePath();
          if (!basePath || this.taxStudioSyncing || this.taxStudioSyncCooldownSec > 0) return;
          const syncSeq = ++this._taxStudioSyncSeq;
          this.taxStudioSyncing = true;
          try {
            const res = await this._taxStudioFetch(basePath + '/sync', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force_refresh: Boolean(forceRefresh) })
            });
            if (syncSeq !== this._taxStudioSyncSeq) return;
            const data = await res.json().catch(() => ({}));
            if (syncSeq !== this._taxStudioSyncSeq) return;
            const retry = Number(data.retry_after_seconds) || 15;
            if (res.status === 409 || res.status === 429) {
              this.showToast(data.message || (res.status === 409 ? 'Overnight taxonomy stage is active. Retry in ' + retry + 's.' : 'Fleet dispatch cooling down. Retry in ' + retry + 's.'), 'warning');
              this._taxStudioStartSyncCooldown(retry, 'retry');
              return;
            }
            if (res.status === 503) { this.showToast(data.message || 'Fleet taxonomy sync requires automation credentials.', 'error'); return; }
            if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            const isFleet = res.status === 202 || Boolean(data.queued || data.dispatched);
            this.showToast(data.message || (isFleet ? 'Taxonomy sync queued via background fleet.' : 'Taxonomy synced.'), 'success');
            if (isFleet) this._taxStudioStartSyncCooldown(retry);
            else if (syncSeq === this._taxStudioSyncSeq) await this.taxStudioLoad(this.taxStudioSurface, { refresh: true });
          } catch (err) {
            if (syncSeq === this._taxStudioSyncSeq) this.showToast('Taxonomy sync failed: ' + err.message, 'error');
          } finally {
            if (syncSeq === this._taxStudioSyncSeq) this.taxStudioSyncing = false;
          }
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
          ++this._taxStudioReqSeq;
          ++this._taxStudioSyncSeq;
          this.taxStudioLoading = false;
          this.taxStudioSyncing = false;
          if (this._taxStudioSearchTimer) { clearTimeout(this._taxStudioSearchTimer); this._taxStudioSearchTimer = null; }
          this._taxStudioStopSyncCooldown();
          const st = this._taxStudioCache();
          st.payloads.clear();
          st.pins.clear();
          Object.assign(this, {
            taxStudioSurface: 'all', taxStudioActiveTab: 'pairs', taxStudioPairsMode: 'pairs', taxStudioPairsSort: 'velocity', taxStudioTabSort: '', taxStudioPinsSort: 'velocity',
            _taxStudioUrlTabApplied: false, _taxStudioIncludeRelatedPinned: false, _taxStudioUserSetSort: false, _taxStudioUserSetPinsSort: false, _taxStudioDay1Applied: false,
            taxStudioBranchFilter: '', taxStudioCapsulesExpanded: false, taxStudioSearch: '', taxStudioExpandedTrees: {}, taxStudioTrackedSlugs: {}, taxStudioTabPage: 1,
            taxStudioCapsules: [], taxStudioTreeRoots: [], taxStudioTopInterests: [], taxStudioPairsList: [], taxStudioTripletsList: [],
            taxStudioPairsTotal: 0, taxStudioTripletsTotal: 0, taxStudioZeroAnnotationCount: 0, taxStudioSurfaceCounts: {},
            taxStudioTelemetry: ${EMPTY_TELEMETRY}, taxStudioLoaded: false, kwTaxLoadedForKeywordId: null
          });
          this.taxStudioClearInspector();
        }`;
}
