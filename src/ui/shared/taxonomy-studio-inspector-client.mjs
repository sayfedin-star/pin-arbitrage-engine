/**
 * Unified Master-Detail Taxonomy Studio — Server-Sliced Filtering, Tree, Pairs & Sticky Pin Inspector Mixin
 * (`src/ui/shared/taxonomy-studio-inspector-client.mjs`, `< 260 LOC`).
 * Pure client JS snippet embedded by `taxonomy-studio-client.mjs` (`0` raw script tags).
 */

export function getTaxonomyStudioInspectorClientMembers() {
  return `        taxStudioTabCount(key) {
          const pg = this.taxStudioPagination || {};
          if (key === 'tree') return (this.taxStudioTreeRoots || []).length + (this.taxStudioTreeStandalone ? 1 : 0);
          if (key === 'top') return Number(pg.top_interests?.total ?? (this.taxStudioTopInterests || []).length);
          if (key === 'gaps') return Number(pg.arbitrage_gaps?.total ?? (this.taxStudioArbitrageGaps || []).length);
          if (key === 'pairs') return Number(this.taxStudioPairsTotal || (this.taxStudioPairsList || []).length) + Number(this.taxStudioTripletsTotal || (this.taxStudioTripletsList || []).length);
          if (key === 'unmapped') return Number(pg.unmapped_emerging?.total ?? (this.taxStudioUnmappedTerms || []).length) + (this.taxStudioZeroAnnotationCount > 0 ? 1 : 0);
          return 0;
        },

        get taxStudioActiveTabMeta() {
          const pg = this.taxStudioPagination || {};
          const t = this.taxStudioActiveTab;
          if (t === 'top') return pg.top_interests || { total: 0, page: 1, limit: 40, total_pages: 1 };
          if (t === 'gaps') return pg.arbitrage_gaps || { total: 0, page: 1, limit: 40, total_pages: 1 };
          if (t === 'pairs') return (this.taxStudioPairsMode === 'triplets' ? pg.triplets : pg.pairs) || { total: 0, page: 1, limit: 40, total_pages: 1 };
          if (t === 'unmapped') return pg.unmapped_emerging || { total: 0, page: 1, limit: 40, total_pages: 1 };
          return { total: 0, page: 1, limit: 40, total_pages: 1 };
        },

        _taxStudioMatchesBranch(branchStr, isStandalone) {
          const bf = String(this.taxStudioBranchFilter || '').trim();
          if (!bf || bf === '__unmapped_emerging__') return true;
          if (bf === '__standalone__') return Boolean(isStandalone);
          const normB = String(branchStr || '').trim().toLowerCase();
          const normF = bf.toLowerCase();
          return normB === normF || normB.startsWith(normF + ' > ');
        },

        _taxStudioMatchesSearch(row) {
          const q = String(this.taxStudioSearch || '').trim().toLowerCase();
          if (!q) return true;
          const hay = [row?.label, row?.name, row?.path, row?.branch, row?.slug, Array.isArray(row?.slugs) ? row.slugs.join(' ') : '', row?.gap_reason].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(q);
        },

        get taxStudioFilteredTreeRows() {
          const out = [];
          const q = String(this.taxStudioSearch || '').trim().toLowerCase();
          const bf = String(this.taxStudioBranchFilter || '').trim();
          const walk = (nodes) => {
            for (const n of (Array.isArray(nodes) ? nodes : [])) {
              if (!n || !n.path) continue;
              const kids = Array.isArray(n.children) ? n.children : [];
              const branchOk = !bf || bf === '__unmapped_emerging__' || n.path.toLowerCase().startsWith(bf.toLowerCase()) || bf.toLowerCase().startsWith(n.path.toLowerCase());
              const searchOk = !q || (String(n.name || '') + ' ' + String(n.path || '')).toLowerCase().includes(q);
              if (branchOk && searchOk) out.push({ ...n, hasChildren: kids.length > 0 });
              if (kids.length > 0 && (Boolean(q) || Boolean(this.taxStudioExpandedTrees[n.path]) || (bf && bf.toLowerCase().startsWith(n.path.toLowerCase())))) {
                walk(kids);
              }
            }
          };
          walk(this.taxStudioTreeRoots);
          if (this.taxStudioTreeStandalone && Number(this.taxStudioTreeStandalone.term_count || 0) > 0) {
            const st = this.taxStudioTreeStandalone;
            if ((!bf || bf === '__standalone__') && (!q || 'standalone interests'.includes(q))) {
              out.push({ path: '__standalone__', name: 'Standalone Interests', depth: 0, term_count: st.term_count, mapped_count: st.term_count, coverage_pct: 100, pin_count: st.pin_count, share_pct: st.share_pct, velocity_sum: st.velocity_sum, hasChildren: false });
            }
          }
          return out;
        },

        get taxStudioFilteredTop() {
          return (this.taxStudioTopInterests || []).filter((r) => this._taxStudioMatchesBranch(r.branch, r.is_standalone) && this._taxStudioMatchesSearch(r));
        },

        get taxStudioFilteredGaps() {
          return (this.taxStudioArbitrageGaps || []).filter((r) => this._taxStudioMatchesBranch(r.branch, r.is_standalone) && this._taxStudioMatchesSearch(r));
        },

        get taxStudioActiveTuples() {
          const list = this.taxStudioPairsMode === 'triplets' ? (this.taxStudioTripletsList || []) : (this.taxStudioPairsList || []);
          return list.filter((r) => this._taxStudioMatchesBranch(r.branch, r.is_standalone) && this._taxStudioMatchesSearch(r));
        },

        get taxStudioFilteredUnmapped() {
          return (this.taxStudioUnmappedTerms || []).filter((r) => this._taxStudioMatchesSearch(r));
        },

        taxStudioToggleTreeNode(path) { this.taxStudioExpandedTrees = { ...this.taxStudioExpandedTrees, [path]: !this.taxStudioExpandedTrees[path] }; },
        taxStudioIsTreeExpanded(path) { return Boolean(this.taxStudioExpandedTrees[path]); },

        taxStudioSetTab(tab) {
          this.taxStudioActiveTab = tab;
          this.taxStudioTabPage = 1;
          if (this.taxStudioLoaded) this.taxStudioLoad(this.taxStudioSurface, { silent: true });
        },

        taxStudioSetPairsMode(mode) {
          const clean = mode === 'triplets' ? 'triplets' : 'pairs';
          if (clean === this.taxStudioPairsMode) return;
          this.taxStudioPairsMode = clean;
          this.taxStudioTabPage = 1;
          if (this.taxStudioLoaded) this.taxStudioLoad(this.taxStudioSurface, { silent: true });
        },

        taxStudioSetTabSort(sort) {
          const clean = String(sort || 'velocity').trim().toLowerCase();
          if (this.taxStudioActiveTab === 'pairs') this.taxStudioPairsSort = clean;
          else this.taxStudioTabSort = clean;
          this.taxStudioTabPage = 1;
          if (this.taxStudioLoaded) this.taxStudioLoad(this.taxStudioSurface, { silent: true });
        },

        taxStudioSetTabPage(page) {
          const meta = this.taxStudioActiveTabMeta;
          const safe = Math.max(1, Math.min(meta.total_pages || 1, Number(page) || 1));
          if (safe === this.taxStudioTabPage) return;
          this.taxStudioTabPage = safe;
          if (this.taxStudioLoaded) this.taxStudioLoad(this.taxStudioSurface, { silent: true });
        },

        taxStudioOnSearchInput() {
          this.taxStudioTabPage = 1;
          if (!this.taxStudioLoaded) return;
          if (this._taxStudioSearchTimer) clearTimeout(this._taxStudioSearchTimer);
          this._taxStudioSearchTimer = setTimeout(() => {
            this._taxStudioSearchTimer = null;
            this.taxStudioLoad(this.taxStudioSurface, { silent: true });
          }, 180);
        },

        taxStudioIsInspecting(key) { return Boolean(this.taxStudioInspector?.active && this.taxStudioInspector.key === key); },

        taxStudioClearBranchFilter() {
          this.taxStudioBranchFilter = '';
          this.taxStudioTabPage = 1;
          if (this.taxStudioInspector?.active && String(this.taxStudioInspector.key || '').startsWith('branch:')) this.taxStudioClearInspector();
          if (this.taxStudioLoaded) this.taxStudioLoad(this.taxStudioSurface, { silent: true });
        },

        taxStudioClearInspector() {
          this.taxStudioInspector = { active: false, key: '', title: '', breadcrumbs: [], trackTerm: '', mode: 'all', tags: [], tree: '' };
          this.taxStudioPins = [];
          this.taxStudioPinsTotal = 0;
          this.taxStudioPinsPage = 1;
          this.taxStudioPinsTotalPages = 1;
        },

        taxStudioSelectCapsule(cap) {
          if (!cap?.path) return;
          this.taxStudioTabPage = 1;
          if (cap.kind === 'unmapped') {
            this.taxStudioBranchFilter = '';
            this.taxStudioInspector = { active: true, key: 'branch:__unmapped_emerging__', title: 'Unmapped & Emerging', breadcrumbs: ['Taxonomy', 'Unmapped & Emerging'], trackTerm: '', mode: 'unmapped', tags: [], tree: '__unmapped_emerging__' };
            this.taxStudioLoadPins({ resetPage: true });
            return;
          }
          this.taxStudioBranchFilter = cap.path;
          if (this.taxStudioLoaded) this.taxStudioLoad(this.taxStudioSurface, { silent: true });
          this.taxStudioInspectBranch({ path: cap.path, name: cap.name });
        },

        taxStudioInspectBranch(node) {
          if (!node?.path) return;
          const isSt = node.path === '__standalone__';
          const crumbs = isSt ? ['Taxonomy', 'Standalone Interests'] : ['Taxonomy', ...String(node.path).split(/\\s*>\\s*/).filter(Boolean)];
          this.taxStudioInspector = {
            active: true, key: 'branch:' + node.path, title: isSt ? 'Standalone Interests' : (node.name || node.path),
            breadcrumbs: crumbs, trackTerm: isSt ? '' : (node.name || ''), mode: 'tree', tags: [], tree: node.path
          };
          this.taxStudioLoadPins({ resetPage: true });
        },

        taxStudioInspectTerm(row) {
          if (!row) return;
          const label = this.decodeText(row.label || row.slug || '');
          const trackTerm = this.decodeText(row.track_term || row.term || row.label || '').trim();
          const branchParts = row.branch ? String(row.branch).split(/\\s*>\\s*/).filter(Boolean) : [];
          this.taxStudioInspector = {
            active: true, key: 'term:' + (row.slug || label), title: label,
            breadcrumbs: branchParts.length ? [...branchParts, label] : ['Taxonomy', label],
            trackTerm, mode: 'all', tags: [row.slug || label], tree: ''
          };
          this.taxStudioLoadPins({ resetPage: true });
        },

        taxStudioInspectTuple(tupleRow) {
          if (!tupleRow) return;
          const label = this.decodeText(tupleRow.label || '');
          const tags = Array.isArray(tupleRow.slugs) && tupleRow.slugs.length ? tupleRow.slugs : (Array.isArray(tupleRow.tags) ? tupleRow.tags : [label]);
          const kind = Number(tupleRow.tuple_size || tags.length) >= 3 ? '3-Tag Triplet' : '2-Tag Pair';
          const branchParts = tupleRow.branch ? String(tupleRow.branch).split(/\\s*>\\s*/).filter(Boolean) : [];
          this.taxStudioInspector = {
            active: true, key: 'pair:' + (tupleRow.key || label), title: label,
            breadcrumbs: branchParts.length ? [kind, ...branchParts] : [kind, label],
            trackTerm: tags.join(' ').replace(/-/g, ' '),
            mode: 'all', tags, tree: ''
          };
          this.taxStudioLoadPins({ resetPage: true });
        },

        taxStudioInspectPair(pair) { return this.taxStudioInspectTuple(pair); },

        taxStudioInspectZeroAnnotations() {
          this.taxStudioInspector = {
            active: true, key: 'zero_annotations', title: '0-Annotation Pins',
            breadcrumbs: ['Unmapped & Emerging', '0-Annotation Pins'], trackTerm: '', mode: 'zero_annotations', tags: [], tree: ''
          };
          this.taxStudioLoadPins({ resetPage: true });
        },

        async taxStudioLoadPins({ resetPage = false } = {}) {
          const basePath = this._taxStudioBasePath();
          const insp = this.taxStudioInspector;
          if (!basePath || !insp?.active) return;
          if (resetPage) this.taxStudioPinsPage = 1;
          const page = Math.max(1, Number(this.taxStudioPinsPage || 1));
          const lim = Math.max(1, Number(this.taxStudioPinsLimit || 24));
          const qs = new URLSearchParams({
            surface: this.taxStudioSurface || 'all',
            include_related: this.taxStudioIncludeRelated ? 'true' : 'false',
            sort: this.taxStudioPinsSort || 'velocity',
            limit: String(lim), page: String(page), offset: String((page - 1) * lim)
          });
          if (this.taxStudioContext === 'keyword' && this.activeFolderId) qs.set('folder_id', String(this.activeFolderId));
          if (insp.mode === 'zero_annotations') qs.set('mode', 'zero_annotations');
          else if (insp.mode === 'unmapped') qs.set('mode', 'unmapped');
          else if (insp.tree) { qs.set('tree', insp.tree); qs.set('branch', insp.tree); }
          else if (Array.isArray(insp.tags) && insp.tags.length) { qs.set('tags', insp.tags.join('|')); qs.set('mode', insp.mode || 'all'); }
          const fullUrl = basePath + '/pins?' + qs.toString();
          const store = this._taxStudioCache();
          if (store.pins.has(fullUrl)) {
            const cached = store.pins.get(fullUrl);
            this.taxStudioPins = cached.pins || [];
            this.taxStudioPinsTotal = Number(cached.total || 0);
            this.taxStudioPinsTotalPages = Math.max(1, Math.ceil(this.taxStudioPinsTotal / lim));
            return;
          }
          if (this._taxStudioPinsAbort) { try { this._taxStudioPinsAbort.abort(); } catch (_) {} }
          const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._taxStudioPinsAbort = ac;
          const seq = ++this._taxStudioPinsSeq;
          this.taxStudioPinsLoading = true;
          this.kwTaxPinsLoading = true;
          try {
            const res = await this._taxStudioFetch(fullUrl, ac ? { signal: ac.signal } : {});
            if (seq !== this._taxStudioPinsSeq) return;
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              const rawPins = Array.isArray(data.pins) ? data.pins : [];
              const seenSig = new Set();
              const dedupedRaw = [];
              for (let i = 0; i < rawPins.length; i++) {
                const p = rawPins[i];
                const sig = p && p.image_signature ? String(p.image_signature).trim().toLowerCase() : '';
                const dKey = sig || String(p?.pin_id || i);
                if (seenSig.has(dKey)) continue;
                seenSig.add(dKey);
                dedupedRaw.push(p);
              }
              const pins = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(dedupedRaw) : dedupedRaw;
              const total = Number(data.total ?? pins.length);
              store.pins.set(fullUrl, { pins, total });
              this.taxStudioPins = pins;
              this.taxStudioPinsTotal = total;
              this.taxStudioPinsTotalPages = Math.max(1, Math.ceil(total / lim));
            }
          } catch (err) {
            if (err?.name !== 'AbortError') this.showToast('Failed to load matching pins: ' + err.message, 'error');
          } finally {
            if (seq === this._taxStudioPinsSeq) { this.taxStudioPinsLoading = false; this.kwTaxPinsLoading = false; }
          }
        },

        taxStudio404Cls: 'px-1 py-0.2 rounded text-[9px] kw-n font-semibold bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300 border border-rose-200 dark:border-rose-800',
        taxStudioOkCls: 'px-1.5 py-0.2 rounded text-[9px] kw-n bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800',
        taxStudioWarnCls: 'px-2 py-0.5 rounded-md text-[10px] kw-n bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800',

        taxStudioHeaderMappedText() {
          const t = this.taxStudioTelemetry || {};
          return this.formatNumber(t.mapped_count || 0) + ' / ' + this.formatNumber(t.total_unique_slugs || 0) + ' mapped (' + (t.coverage_pct || 0) + '%)';
        },
        taxStudioHeaderModeText() {
          const t = this.taxStudioTelemetry || {};
          return (t.execution_mode === 'direct' ? 'Direct' : 'Fleet') + ' · cap ' + this.formatNumber(t.interactive_sync_limit || 5000);
        },
        taxStudioSurfaceCntText(key) {
          return (key === 'related' && !this.taxStudioIncludeRelated) ? 'Off' : this.formatNumber((this.taxStudioSurfaceCounts || {})[key] ?? 0);
        },
        taxStudioCapCntText(cap) { return this.formatNumber(cap?.pin_count || 0) + (cap?.share_pct ? (' · ' + cap.share_pct + '%') : ''); },
        taxStudioNodeCovText(node) { return (node?.coverage_pct || 0) + '% cov · ' + this.formatNumber(node?.term_count || 0) + ' terms'; },
        taxStudioBranchText(r) { return r?.branch || (r?.is_standalone ? 'Standalone Interest' : 'Unmapped'); },
        taxStudioRowCls(key) { return this.taxStudioIsInspecting(key) ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'; },
        taxStudioTabBtnCls(key) { return this.taxStudioActiveTab === key ? 'kw-pri font-semibold' : 'kw-btn'; },
        taxStudioPairsModeCls(m) { return this.taxStudioPairsMode === m ? 'kw-pri font-semibold' : 'kw-btn'; },
        taxStudioPagerText() {
          const m = this.taxStudioActiveTabMeta || { page: 1, total_pages: 1, total: 0 };
          return 'Page ' + m.page + ' / ' + m.total_pages + ' · ' + this.formatNumber(m.total) + ' rows';
        },
        taxStudioPinsPagerText() { return 'Page ' + this.taxStudioPinsPage + ' / ' + this.taxStudioPinsTotalPages; },
        taxStudioEmptyTuplesText() {
          return this.taxStudioPairsMode === 'triplets' ? 'No co-occurring 3-tag triplets found on this surface yet.' : 'No co-occurring 2-tag pairs found on this surface yet.';
        },
        taxStudioPinTitle(pin) { return this.decodeText(pin?.title || ('Pin #' + (pin?.pin_id || ''))); },
        taxStudioFormatAvgVel(v) { const n = (v && typeof v === 'object') ? v.velocity_avg : v; return (n === null || n === undefined || n === '' || !Number.isFinite(Number(n))) ? '' : ('avg ' + this.taxStudioFormatVel(n)); },
        taxStudioFormatAvgSaves(v) { return (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? '' : ('avg ' + this.formatNumber(v)); },
        taxStudioFormatLift(v) { const n = Number(v); return (!Number.isFinite(n) || n <= 0) ? '—' : ((Math.round(n * 10) / 10) + 'x'); },
        taxStudioFormatPairMeta(row) {
          const parts = [];
          if (this.taxStudioContext === 'campaign' && Number(row?.kw_count || 0) > 0) parts.push(this.formatNumber(row.kw_count) + ' kw');
          parts.push(this.formatNumber(row?.domain_count || 0) + ' domains');
          return parts.join(' · ');
        },
        taxStudioFormatAnchorVol(row) {
          const v = row?.anchor_volume ?? row?.search_volume;
          return (v !== null && v !== undefined && Number.isFinite(Number(v))) ? this.formatNumber(v) : '—';
        },
        taxStudioAnchorVolSource(row) {
          const src = String(row?.anchor_volume_source || '').trim();
          if (src === 'direct') return 'Direct phrase';
          if (src === 'constituent') return row?.anchor_volume_label ? ('Peak: ' + this.decodeText(row.anchor_volume_label)) : 'Peak tag';
          return '';
        },
        taxStudioFormatPinVel(pin) {
          if (pin?.is_tombstoned) return 'Removed';
          if (pin?.is_day1_blocked) return 'Day 1';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatVelocitySafe === 'function') return window.PAE.formatVelocitySafe(pin?.daily_save_velocity, { is_day1_blocked: true, day1Label: 'Day 1' });
          return pin?.daily_save_velocity == null ? 'Day 1' : this.taxStudioFormatVel(pin.daily_save_velocity);
        },
        taxStudioFormatCreationMethod(pin) {
          const raw = String(pin?.creation_method || '').trim().toLowerCase();
          if (!raw || raw === 'pinterest_platform') return 'Platform';
          if (raw === 'api' || raw === 'uploaded_api') return 'API';
          if (raw === 'web' || raw === 'browser_extension') return 'Web';
          if (raw === 'mobile' || raw === 'ios' || raw === 'android') return 'Mobile';
          return raw.replace(/_/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());
        },
        taxStudioFormatPinSynced(pin) {
          const raw = pin?.last_synced_at || pin?.last_scraped_at || pin?.deleted_at || '';
          const ts = Date.parse(raw);
          return Number.isFinite(ts) ? (' · Synced ' + new Date(ts).toISOString().slice(0, 10)) : '';
        },
        taxStudioPinTags(pin) {
          const raw = Array.isArray(pin?.visual_annotations) ? pin.visual_annotations : [];
          const out = [];
          for (let i = 0; i < raw.length && out.length < 9; i++) {
            const it = raw[i];
            const txt = typeof it === 'string' ? it.trim() : String(it?.name || it?.label || it?.term || '').trim();
            if (txt) out.push(this.decodeText(txt));
          }
          return out;
        },

        taxStudioSetPinsSort(sort) { this.taxStudioPinsSort = sort || 'velocity'; this.taxStudioLoadPins({ resetPage: true }); },
        taxStudioSetPinsPage(page) { const safe = Math.max(1, Math.min(this.taxStudioPinsTotalPages || 1, Number(page) || 1)); if (safe === this.taxStudioPinsPage) return; this.taxStudioPinsPage = safe; this.taxStudioLoadPins({ resetPage: false }); },
        taxStudioPinThumb(pin) { const raw = String(pin?.image_url || '').trim(); if (!raw) return ''; return typeof this.resolvePinImageUrl === 'function' ? this.resolvePinImageUrl(raw, '236x') : raw; },
        taxStudioPinHref(pin) {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return window.PAE.nav.pinHref(pin, { folder_id: fid });
          }
          const pid = String(pin?.pin_id || '').trim();
          if (!pid) return '#';
          return '/pin/' + encodeURIComponent(pid) + (fid ? ('?folder_id=' + encodeURIComponent(fid)) : '');
        }`;
}
