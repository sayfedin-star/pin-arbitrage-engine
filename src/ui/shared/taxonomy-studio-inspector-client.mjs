/**
 * Unified Master-Detail Taxonomy Studio — Filtering, Tree & Sticky Pin Inspector Mixin
 * (`src/ui/shared/taxonomy-studio-inspector-client.mjs`, `< 260 LOC`).
 * Pure client JS snippet embedded by `taxonomy-studio-client.mjs` (`0` `<script>` tags).
 */

export function getTaxonomyStudioInspectorClientMembers() {
  return `        taxStudioTabCount(key) {
          if (key === 'tree') return (this.taxStudioTreeRoots || []).length + (this.taxStudioTreeStandalone ? 1 : 0);
          if (key === 'top') return (this.taxStudioTopInterests || []).length;
          if (key === 'gaps') return (this.taxStudioArbitrageGaps || []).length;
          if (key === 'matrix') return (this.taxStudioMatrixRows || []).length;
          if (key === 'unmapped') return (this.taxStudioUnmappedTerms || []).length + (this.taxStudioZeroAnnotationCount > 0 ? 1 : 0);
          return 0;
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
          const hay = [row?.label, row?.name, row?.path, row?.branch, row?.slug, row?.gap_reason].filter(Boolean).join(' ').toLowerCase();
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

        get taxStudioFilteredMatrix() {
          return (this.taxStudioMatrixRows || []).filter((r) => this._taxStudioMatchesBranch(r.branch, r.is_standalone) && this._taxStudioMatchesSearch(r));
        },

        get taxStudioFilteredUnmapped() {
          return (this.taxStudioUnmappedTerms || []).filter((r) => this._taxStudioMatchesSearch(r));
        },

        taxStudioToggleTreeNode(path) { this.taxStudioExpandedTrees = { ...this.taxStudioExpandedTrees, [path]: !this.taxStudioExpandedTrees[path] }; },
        taxStudioIsTreeExpanded(path) { return Boolean(this.taxStudioExpandedTrees[path]); },
        taxStudioSetTab(tab) { this.taxStudioActiveTab = tab; },
        taxStudioIsInspecting(key) { return Boolean(this.taxStudioInspector?.active && this.taxStudioInspector.key === key); },

        taxStudioClearBranchFilter() {
          this.taxStudioBranchFilter = '';
          if (this.taxStudioInspector?.active && String(this.taxStudioInspector.key || '').startsWith('branch:')) this.taxStudioClearInspector();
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
          if (cap.kind === 'unmapped') {
            this.taxStudioBranchFilter = '';
            this.taxStudioActiveTab = 'unmapped';
            this.taxStudioInspector = { active: true, key: 'branch:__unmapped_emerging__', title: 'Unmapped & Emerging', breadcrumbs: ['Taxonomy', 'Unmapped & Emerging'], trackTerm: '', mode: 'unmapped', tags: [], tree: '__unmapped_emerging__' };
            this.taxStudioLoadPins({ resetPage: true });
            return;
          }
          this.taxStudioBranchFilter = cap.path;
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
            trackTerm, mode: 'any', tags: [row.slug || label], tree: ''
          };
          this.taxStudioLoadPins({ resetPage: true });
        },

        taxStudioInspectPair(pair) {
          if (!pair) return;
          const label = this.decodeText(pair.label || '');
          const tags = Array.isArray(pair.slugs) && pair.slugs.length ? pair.slugs : (Array.isArray(pair.tags) ? pair.tags : [label]);
          this.taxStudioInspector = {
            active: true, key: 'pair:' + (pair.key || label), title: label,
            breadcrumbs: ['Cross-Surface Pair', label], trackTerm: tags.join(' ').replace(/-/g, ' '),
            mode: 'all', tags, tree: ''
          };
          this.taxStudioLoadPins({ resetPage: true });
        },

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
          if (insp.mode === 'zero_annotations') qs.set('mode', 'zero_annotations');
          else if (insp.mode === 'unmapped') qs.set('mode', 'unmapped');
          else if (insp.tree) { qs.set('tree', insp.tree); qs.set('branch', insp.tree); }
          else if (Array.isArray(insp.tags) && insp.tags.length) { qs.set('tags', insp.tags.join('|')); qs.set('mode', insp.mode || 'any'); }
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
              const pins = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(rawPins) : rawPins;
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

        taxStudioSetPinsSort(sort) { this.taxStudioPinsSort = sort || 'velocity'; this.taxStudioLoadPins({ resetPage: true }); },
        taxStudioSetPinsPage(page) { const safe = Math.max(1, Math.min(this.taxStudioPinsTotalPages || 1, Number(page) || 1)); if (safe === this.taxStudioPinsPage) return; this.taxStudioPinsPage = safe; this.taxStudioLoadPins({ resetPage: false }); },
        taxStudioPinThumb(pin) { const raw = String(pin?.image_url || '').trim(); if (!raw) return ''; return typeof this.resolvePinImageUrl === 'function' ? this.resolvePinImageUrl(raw, '236x') : raw; },
        taxStudioPinHref(pin) { const pid = String(pin?.pin_id || '').trim(); if (!pid) return '#'; const fid = this.activeFolder?.id || this.activeFolderId || ''; return '/pin/' + encodeURIComponent(pid) + (fid ? ('?folder_id=' + encodeURIComponent(fid)) : ''); }`;
}
