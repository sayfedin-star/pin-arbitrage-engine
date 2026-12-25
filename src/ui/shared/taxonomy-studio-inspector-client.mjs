/**
 * Unified Master-Detail Taxonomy Studio — Server-Sliced Tabs, Tree, Pairs & Sticky Pin Inspector Mixin
 * (`src/ui/shared/taxonomy-studio-inspector-client.mjs`).
 * Pure client JS snippet embedded by `taxonomy-studio-client.mjs` (`0` raw script tags); composes the pure
 * display-formatter leaf and owns the multi-keyword tracking CTAs. Rows arrive pre-filtered, pre-sorted and
 * pre-deduplicated from the server.
 */
import { getTaxonomyStudioFormatterMembers } from './taxonomy-studio-formatters-client.mjs';

export function getTaxonomyStudioInspectorClientMembers() {
  return `        taxStudioTabCount(key) {
          const pg = this.taxStudioPagination || {};
          if (key === 'pairs') return Number(this.taxStudioPairsTotal || (this.taxStudioPairsList || []).length) + Number(this.taxStudioTripletsTotal || (this.taxStudioTripletsList || []).length);
          if (key === 'top') return Number(pg.top_interests?.total ?? (this.taxStudioTopInterests || []).length);
          if (key === 'tree') return (this.taxStudioTreeRoots || []).filter((r) => r && r.path !== '__standalone__' && r.kind !== 'standalone').length;
          return 0;
        },

        get taxStudioActiveTabMeta() {
          const pg = this.taxStudioPagination || {};
          const t = this.taxStudioActiveTab;
          if (t === 'pairs') return (this.taxStudioPairsMode === 'triplets' ? pg.triplets : pg.pairs) || { total: 0, page: 1, limit: 25, total_pages: 1 };
          if (t === 'top') return pg.top_interests || { total: 0, page: 1, limit: 25, total_pages: 1 };
          return { total: 0, page: 1, limit: 25, total_pages: 1 };
        },

        get taxStudioFilteredTreeRows() {
          const out = [];
          const q = String(this.taxStudioSearch || '').trim().toLowerCase();
          const bf = String(this.taxStudioBranchFilter || '').trim().toLowerCase();
          const walk = (nodes) => {
            for (const n of (Array.isArray(nodes) ? nodes : [])) {
              if (!n || !n.path || n.path === '__standalone__' || n.kind === 'standalone') continue;
              const kids = (Array.isArray(n.children) ? n.children : []).filter((k) => k && k.path !== '__standalone__' && k.kind !== 'standalone');
              const p = n.path.toLowerCase();
              const branchOk = !bf || bf === '__unmapped_emerging__' || p.startsWith(bf) || bf.startsWith(p);
              const searchOk = !q || (String(n.name || '') + ' ' + String(n.path || '')).toLowerCase().includes(q);
              if (branchOk && searchOk) out.push({ ...n, hasChildren: kids.length > 0 });
              if (kids.length > 0 && (Boolean(q) || Boolean(this.taxStudioExpandedTrees[n.path]) || (bf && bf.startsWith(p)))) walk(kids);
            }
          };
          walk(this.taxStudioTreeRoots);
          return out;
        },

        get taxStudioFilteredTop() { return this.taxStudioTopInterests || []; },
        get taxStudioActiveTuples() { return (this.taxStudioPairsMode === 'triplets' ? this.taxStudioTripletsList : this.taxStudioPairsList) || []; },
        get taxStudioInspectTerms() { const t = this.taxStudioInspector?.trackTerms; return Array.isArray(t) ? t : []; },
        get taxStudioUntrackedInspectTerms() { return this.taxStudioInspectTerms.filter((t) => !this.taxStudioIsTermTracked(t)); },

        taxStudioToggleCapsulesExpanded() { this.taxStudioCapsulesExpanded = !this.taxStudioCapsulesExpanded; },
        get _taxStudioCleanCapsules() {
          return (this.taxStudioCapsules || []).filter((c) => c && c.path !== '__standalone__' && c.kind !== 'standalone');
        },
        get taxStudioVisibleCapsules() {
          const clean = this._taxStudioCleanCapsules;
          if (this.taxStudioCapsulesExpanded || clean.length <= 6) return clean;
          const head = clean.slice(0, 6);
          const bf = String(this.taxStudioBranchFilter || '').trim();
          if (bf && !head.some((c) => c.path === bf)) {
            const active = clean.find((c) => c.path === bf);
            if (active) return [...head, active];
          }
          return head;
        },
        get taxStudioHasMinorCapsules() { return this._taxStudioCleanCapsules.length > 6; },
        get taxStudioMinorCapsulesCount() {
          const clean = this._taxStudioCleanCapsules;
          if (clean.length <= 6) return 0;
          return this.taxStudioCapsulesExpanded ? (clean.length - 6) : Math.max(0, clean.length - this.taxStudioVisibleCapsules.length);
        },

        taxStudioToggleTreeNode(path) { this.taxStudioExpandedTrees = { ...this.taxStudioExpandedTrees, [path]: !this.taxStudioExpandedTrees[path] }; },
        taxStudioIsTreeExpanded(path) { return Boolean(this.taxStudioExpandedTrees[path]); },
        _taxStudioReloadSilent() {
          if (this.taxStudioLoaded) return this.taxStudioLoad(this.taxStudioSurface, { silent: true });
          if (this.taxStudioLoading) return this.taxStudioLoad(this.taxStudioSurface, { silent: false });
          return undefined;
        },

        taxStudioSetTab(tab) {
          this._taxStudioUrlTabApplied = true;
          if (tab === this.taxStudioActiveTab && this.taxStudioTabPage === 1 && !this.taxStudioLoaded) return undefined;
          this.taxStudioActiveTab = tab;
          this.taxStudioTabPage = 1;
          return this._taxStudioReloadSilent();
        },

        taxStudioSetPairsMode(mode) {
          this._taxStudioUrlTabApplied = true;
          const clean = mode === 'triplets' ? 'triplets' : 'pairs';
          if (clean === this.taxStudioPairsMode) return undefined;
          this.taxStudioPairsMode = clean;
          this.taxStudioTabPage = 1;
          return this._taxStudioReloadSilent();
        },

        taxStudioSetTabSort(sort) {
          const clean = String(sort || 'velocity').trim().toLowerCase();
          this._taxStudioUserSetSort = true;
          if (this.taxStudioActiveTab === 'pairs') this.taxStudioPairsSort = clean;
          else this.taxStudioTabSort = clean;
          this.taxStudioTabPage = 1;
          return this._taxStudioReloadSilent();
        },

        taxStudioSetTabPage(page) {
          const meta = this.taxStudioActiveTabMeta;
          const safe = Math.max(1, Math.min(meta.total_pages || 1, Number(page) || 1));
          if (safe === this.taxStudioTabPage) return undefined;
          this.taxStudioTabPage = safe;
          return this._taxStudioReloadSilent();
        },

        taxStudioOnSearchInput() {
          this.taxStudioTabPage = 1;
          if (!this.taxStudioLoaded && !this.taxStudioLoading) return;
          if (this._taxStudioSearchTimer) clearTimeout(this._taxStudioSearchTimer);
          this._taxStudioSearchTimer = setTimeout(() => {
            this._taxStudioSearchTimer = null;
            this._taxStudioReloadSilent();
          }, 180);
        },

        taxStudioIsInspecting(key) { return Boolean(this.taxStudioInspector?.active && this.taxStudioInspector.key === key); },

        taxStudioClearBranchFilter() {
          this.taxStudioBranchFilter = '';
          this.taxStudioTabPage = 1;
          if (this.taxStudioInspector?.active && String(this.taxStudioInspector.key || '').startsWith('branch:')) this.taxStudioClearInspector();
          return this._taxStudioReloadSilent();
        },

        taxStudioClearInspector() {
          if (this._taxStudioPinsAbort) { try { this._taxStudioPinsAbort.abort(); } catch (_) {} this._taxStudioPinsAbort = null; }
          ++this._taxStudioPinsSeq;
          this.taxStudioPinsLoading = false;
          this.taxStudioExpandedPinTags = {};
          this.taxStudioInspector = { active: false, key: '', title: '', breadcrumbs: [], trackTerm: '', trackTerms: [], mode: 'all', tags: [], tree: '' };
          this.taxStudioPins = [];
          this.taxStudioPinsTotal = 0;
          this.taxStudioPinsPage = 1;
          this.taxStudioPinsTotalPages = 1;
        },

        _taxStudioOpenInspector(fields) {
          this.taxStudioInspector = { active: true, key: '', title: '', breadcrumbs: [], trackTerm: '', trackTerms: [], mode: 'all', tags: [], tree: '', ...fields };
          this.taxStudioLoadPins({ resetPage: true });
        },

        taxStudioSelectCapsule(cap) {
          if (!cap?.path) return;
          this.taxStudioTabPage = 1;
          if (cap.kind === 'unmapped') {
            const hadBranch = Boolean(this.taxStudioBranchFilter);
            this.taxStudioBranchFilter = '';
            if (hadBranch) this._taxStudioReloadSilent();
            this._taxStudioOpenInspector({ key: 'branch:__unmapped_emerging__', title: 'Unmapped & Emerging', breadcrumbs: ['Taxonomy', 'Unmapped & Emerging'], mode: 'unmapped', tree: '__unmapped_emerging__' });
            return;
          }
          this.taxStudioBranchFilter = cap.path;
          this._taxStudioReloadSilent();
          this.taxStudioInspectBranch({ path: cap.path, name: cap.name });
        },

        taxStudioInspectBranch(node) {
          if (!node?.path || node.path === '__standalone__' || node.kind === 'standalone') return;
          const name = node.name || node.path;
          this._taxStudioOpenInspector({
            key: 'branch:' + node.path, title: name, breadcrumbs: ['Taxonomy', ...String(node.path).split(/\\s*>\\s*/).filter(Boolean)],
            trackTerm: name, trackTerms: [name], mode: 'tree', tree: node.path
          });
        },

        taxStudioInspectTerm(row) {
          if (!row) return;
          const label = this._taxDec(row.label || row.slug || '');
          const trackTerm = this._taxDec(row.track_term || row.term || row.label || '').trim();
          const branchParts = row.branch ? String(row.branch).split(/\\s*>\\s*/).filter(Boolean) : [];
          this._taxStudioOpenInspector({
            key: 'term:' + (row.slug || label), title: label, breadcrumbs: branchParts.length ? [...branchParts, label] : ['Taxonomy', label],
            trackTerm, trackTerms: trackTerm ? [trackTerm] : [], mode: row.match_mode === 'modifier' ? 'modifier' : 'all', tags: [row.slug || label]
          });
        },

        taxStudioInspectTuple(tupleRow) {
          if (!tupleRow) return;
          const label = this._taxDec(tupleRow.label || '');
          const slugs = Array.isArray(tupleRow.slugs) && tupleRow.slugs.length ? tupleRow.slugs : (Array.isArray(tupleRow.tags) ? tupleRow.tags : []);
          const tags = slugs.length ? slugs : [label];
          const fromLabel = label.split(/\\s+\\+\\s+/).map((t) => t.trim()).filter(Boolean);
          const raw = Array.isArray(tupleRow.tags) && tupleRow.tags.length ? tupleRow.tags
            : (fromLabel.length === slugs.length || !slugs.length ? fromLabel : slugs.map((s) => String(s).replace(/-/g, ' ')));
          const seen = new Set();
          const trackTerms = raw.map((t) => this._taxDec(t).trim()).filter((t) => { const k = this._taxNormTerm(t); if (!k || seen.has(k)) return false; seen.add(k); return true; });
          const kind = Number(tupleRow.tuple_size || tags.length) >= 3 ? '3-Tag Triplet' : '2-Tag Pair';
          const branchParts = tupleRow.branch ? String(tupleRow.branch).split(/\\s*>\\s*/).filter(Boolean) : [];
          this._taxStudioOpenInspector({
            key: 'pair:' + (tupleRow.key || label), title: label, breadcrumbs: branchParts.length ? [kind, ...branchParts] : [kind, label],
            trackTerm: trackTerms[0] || '', trackTerms, tags
          });
        },

        taxStudioInspectZeroAnnotations() {
          this._taxStudioOpenInspector({ key: 'zero_annotations', title: '0-Annotation Pins', breadcrumbs: ['Unmapped & Emerging', '0-Annotation Pins'], mode: 'zero_annotations' });
        },

        async taxStudioLoadPins({ resetPage = false, _steppedBack = false } = {}) {
          const basePath = this._taxStudioBasePath();
          const insp = this.taxStudioInspector;
          if (!basePath || !insp?.active) return;
          if (resetPage) this.taxStudioPinsPage = 1;
          this.taxStudioExpandedPinTags = {};
          const page = Math.max(1, Number(this.taxStudioPinsPage || 1));
          const lim = Math.max(1, Number(this.taxStudioPinsLimit || 24));
          const qs = new URLSearchParams({
            surface: this.taxStudioSurface || 'all',
            include_related: this.taxStudioIncludeRelated ? 'true' : 'false',
            sort: this.taxStudioPinsSort || 'velocity',
            limit: String(lim), page: String(page), offset: String((page - 1) * lim)
          });
          if (this.taxStudioContext === 'keyword' && this.activeFolderId) qs.set('folder_id', String(this.activeFolderId));
          if (insp.mode === 'zero_annotations' || insp.mode === 'unmapped') qs.set('mode', insp.mode);
          else if (insp.tree) { qs.set('tree', insp.tree); qs.set('branch', insp.tree); }
          else if (Array.isArray(insp.tags) && insp.tags.length) { qs.set('tags', insp.tags.join('|')); qs.set('mode', insp.mode === 'modifier' ? 'modifier' : 'all'); }
          const fullUrl = basePath + '/pins?' + qs.toString();
          const store = this._taxStudioCache();
          if (this._taxStudioPinsAbort) { try { this._taxStudioPinsAbort.abort(); } catch (_) {} this._taxStudioPinsAbort = null; }
          const seq = ++this._taxStudioPinsSeq;
          if (store.pins.has(fullUrl)) {
            const cached = store.pins.get(fullUrl);
            this.taxStudioPins = cached.pins || [];
            this.taxStudioPinsTotal = Number(cached.total || 0);
            this.taxStudioPinsTotalPages = Math.max(1, Math.ceil(this.taxStudioPinsTotal / lim));
            this.taxStudioPinsLoading = false;
            return;
          }
          const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._taxStudioPinsAbort = ac;
          this.taxStudioPinsLoading = true;
          try {
            const res = await this._taxStudioFetch(fullUrl, ac ? { signal: ac.signal } : {});
            if (seq !== this._taxStudioPinsSeq) return;
            const data = await res.json().catch(() => ({}));
            if (seq !== this._taxStudioPinsSeq) return;
            if (res.ok && data.success !== false) {
              const rawPins = Array.isArray(data.pins) ? data.pins : [];
              const total = Number(data.total ?? rawPins.length);
              const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function' ? this.paeStepBackIfEmptyPage({ itemsLength: rawPins.length, total, page, pageSize: lim }) : null;
              if (step?.shouldRetry) { this.taxStudioPinsPage = step.nextPage; return await this.taxStudioLoadPins({ resetPage: false, _steppedBack: true }); }
              const fr = this._taxPae('freezeRows');
              const pins = fr ? fr(rawPins) : rawPins;
              store.pins.set(fullUrl, { pins, total });
              this.taxStudioPins = pins;
              this.taxStudioPinsTotal = total;
              this.taxStudioPinsTotalPages = Math.max(1, Math.ceil(total / lim));
            }
          } catch (err) {
            if (seq === this._taxStudioPinsSeq && !(err?.name === 'AbortError' || err?.aborted)) this.showToast('Failed to load matching pins: ' + err.message, 'error');
          } finally {
            if (this._taxStudioPinsAbort === ac) this._taxStudioPinsAbort = null;
            if (seq === this._taxStudioPinsSeq) this.taxStudioPinsLoading = false;
          }
        },

        taxStudioSetPinsSort(sort) { this._taxStudioUserSetPinsSort = true; this.taxStudioPinsSort = sort || 'velocity'; this.taxStudioLoadPins({ resetPage: true }); },
        taxStudioSetPinsPage(page) { const safe = Math.max(1, Math.min(this.taxStudioPinsTotalPages || 1, Number(page) || 1)); if (safe === this.taxStudioPinsPage) return; this.taxStudioPinsPage = safe; this.taxStudioLoadPins({ resetPage: false }); },

        _taxStudioMarkTracked(terms) {
          const keys = (Array.isArray(terms) ? terms : []).map((t) => this._taxNormTerm(t)).filter((k) => k && !this.taxStudioTrackedSlugs[k]);
          if (keys.length) this.taxStudioTrackedSlugs = { ...this.taxStudioTrackedSlugs, ...Object.fromEntries(keys.map((k) => [k, true])) };
        },

        async _taxStudioSubmitKeywords(termsArr, folderId, successLabel, failLabel, refreshFolders = false, onlyUntracked = true) {
          const seen = new Set();
          const terms = (Array.isArray(termsArr) ? termsArr : [termsArr]).map((t) => this._taxDec(t || '').trim())
            .filter((t) => { const k = this._taxNormTerm(t); if (!k || seen.has(k)) return false; seen.add(k); return true; });
          const sendTerms = onlyUntracked ? terms.filter((t) => !this.taxStudioIsTermTracked(t)) : terms;
          if (!sendTerms.length || this.taxStudioActionBusy) return;
          this.taxStudioActionBusy = true;
          try {
            const fid = Number(folderId || 0) || null;
            const idemKey = window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('taxin') : ('taxin_' + Date.now());
            const res = await this._taxStudioFetch('/api/keywords/intake', {
              method: 'POST', timeout: 45000, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
              body: JSON.stringify({ keywords: sendTerms, folder_id: fid })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            const keys = new Set(sendTerms.map((t) => this._taxNormTerm(t)));
            this._taxStudioMarkTracked(sendTerms);
            const hit = (r) => r && !r.is_tracked && (keys.has(this._taxNormTerm(r.slug)) || keys.has(this._taxNormTerm(r.track_term || r.label)));
            if ((this.taxStudioTopInterests || []).some(hit)) {
              const fr = this._taxPae('freezeRows');
              const rows = this.taxStudioTopInterests.map((r) => (hit(r) ? { ...r, is_tracked: true } : r));
              this.taxStudioTopInterests = fr ? fr(rows) : rows;
            }
            this._taxStudioCache().payloads.clear();
            this.showToast(successLabel.replace('%s', sendTerms.length === 1 ? sendTerms[0] : (sendTerms.length + ' keywords')), 'success');
            window.PAE?.invalidateBootstrap?.('folders');
            if (fid && Number(data.linked_to_folder_count ?? 1) !== 0) window.PAE?.emitCampaignCountsUpdated?.({ folder_id: fid, ...(data?.folder ? { folder: data.folder } : {}), refresh: true });
            if (typeof this.fetchKeywords === 'function') this.fetchKeywords(true).catch(() => {});
            if (refreshFolders && typeof this.fetchFolders === 'function') this.fetchFolders().catch(() => {});
            if (typeof this.loadActiveFolder === 'function') this.loadActiveFolder(false).catch(() => {});
          } catch (err) { this.showToast(failLabel + ': ' + err.message, 'error'); } finally { this.taxStudioActionBusy = false; }
        },

        _taxStudioResolveTargetFolderId() {
          const toId = (v) => { const n = Number(v || 0); return Number.isFinite(n) && n > 0 ? n : null; };
          return this.taxStudioContext === 'campaign'
            ? (toId(this.activeFolderId) || toId(this.activeFolder?.id))
            : (toId(this.taxStudioTargetFolderId) || toId(this.activeFolderId));
        },

        async taxStudioTrackTerm(rawTerms) {
          return this._taxStudioSubmitKeywords(rawTerms, this._taxStudioResolveTargetFolderId(), 'Tracked keyword "%s"', 'Track keyword failed', false);
        },

        async taxStudioAddToCampaign(rawTerms) {
          const folderId = this._taxStudioResolveTargetFolderId();
          if (!folderId) { this.showToast('Select or create a campaign first.', 'warning'); return; }
          return this._taxStudioSubmitKeywords(rawTerms, folderId, 'Added "%s" to campaign', 'Add to campaign failed', true, false);
        },

${getTaxonomyStudioFormatterMembers()}`;
}
