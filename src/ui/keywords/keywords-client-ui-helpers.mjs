/**
 * Keywords Client App — SERP Columns Picker, Floating Overlays & Compact Class Helpers (< 260 LOC)
 */
export function getKeywordsClientUiHelpersMembers() {
  return `        toggleSerpColumn(key) {
          const def = (this.serpColumnDefinitions || []).find(c => c.key === key);
          if (!def || def.required) return;
          this.serpVisibleColumns = {
            ...this.serpVisibleColumns,
            [key]: !this.serpVisibleColumns[key]
          };
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('pae_serp_visible_cols_v6', JSON.stringify(this.serpVisibleColumns));
            }
          } catch (_) {}
        },

        resetSerpColumns() {
          this.serpVisibleColumns = {
            dual_rank: true,
            annotations: true,
            board: false,
            saves: true,
            repins: true,
            comments: false,
            shares: true,
            velocity: true,
            domain: true
          };
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.removeItem('pae_serp_visible_cols_v6');
            }
          } catch (_) {}
        },

        get hiddenSerpColumnCount() {
          return Object.values(this.serpVisibleColumns || {}).filter(v => v === false).length;
        },

        resolveHoverPreviewUrl(url) {
          const safe = this.safeUrl(url);
          if (!/^https?:\\/\\//i.test(safe)) return '';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolvePinImageUrl === 'function') {
            const upgraded = window.PAE.resolvePinImageUrl(safe, '736x');
            return /^https?:\\/\\//i.test(upgraded) ? upgraded : safe;
          }
          return safe.replace(/[/](236x|474x)[/]/, '/736x/');
        },

        openHoverPreview(imageUrl, title = '', meta = '', evt = null) {
          const src = this.resolveHoverPreviewUrl(imageUrl);
          if (!src) return;
          let x = 24;
          let y = 24;
          const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
          const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
          const rect = evt?.currentTarget?.getBoundingClientRect ? evt.currentTarget.getBoundingClientRect() : null;
          if (rect) {
            x = rect.right + 12;
            if (x + 272 > vw - 12) x = Math.max(12, rect.left - 272);
            y = Math.min(Math.max(12, rect.top - 24), Math.max(12, vh - 380));
          }
          this.hoverPreview = {
            open: true,
            src,
            title: this.decodeText(title || ''),
            meta: String(meta || ''),
            x: Math.round(x),
            y: Math.round(y)
          };
        },

        closeHoverPreview() {
          this.hoverPreview = { open: false, src: '', title: '', meta: '', x: 0, y: 0 };
        },

        getPinRowKey(pin) {
          if (!pin || typeof pin !== 'object') return '';
          const pid = String(pin.pin_id || '').trim();
          if (pid) return pid;
          const sig = String(pin.image_signature || '').trim();
          if (sig) return 'sig:' + sig;
          const fallback = String(pin.image_url || pin.destination_url || pin.title || '').trim();
          const gr = pin.guest_rank_position != null ? String(pin.guest_rank_position) : '';
          return (fallback || gr) ? ('guest:' + gr + ':' + fallback) : '';
        },

        openAnnotationPopover(pin, evt = null) {
          if (!pin) return;
          const pinKey = this.getPinRowKey(pin);
          if (!pinKey) return;
          if (this.annotationPopover.open && this.annotationPopover.pinId === pinKey) {
            this.closeAnnotationPopover();
            return;
          }
          const extraTags = this.getPinVisualTags(pin).slice(1);
          if (!extraTags.length) {
            this.closeAnnotationPopover();
            return;
          }
          let x = 24;
          let y = 24;
          const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
          const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
          const rect = evt?.currentTarget?.getBoundingClientRect ? evt.currentTarget.getBoundingClientRect() : null;
          if (rect) {
            x = Math.min(Math.max(12, rect.left), Math.max(12, vw - 292));
            y = rect.bottom + 6;
            if (y + 200 > vh - 12) y = Math.max(12, rect.top - 200);
          }
          this.annotationPopover = {
            open: true,
            pinId: pinKey,
            pinTitle: this.decodeText(pin.title || 'Pin Annotations'),
            tags: extraTags,
            x: Math.round(x),
            y: Math.round(y)
          };
          this.expandedPinTagIds = { [pinKey]: true };
        },

        closeAnnotationPopover() {
          this.annotationPopover = { open: false, pinId: null, pinTitle: '', tags: [], x: 0, y: 0 };
          this.expandedPinTagIds = {};
        },

        serpTabBtnClass(tab) {
          return this.activeTab === tab
            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs'
            : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800';
        },

        serpTabBadgeClass(tab, variant = 'default') {
          if (this.activeTab === tab) return 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900';
          if (variant === 'amber') return 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300';
          if (variant === 'emerald') return 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400';
          return 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300';
        },

        serpScopeBtnClass(scope, variant = 'default') {
          const cur = this.serpScope === 'guest_gems' ? 'guest_only' : this.serpScope;
          const target = scope === 'guest_gems' ? 'guest_only' : scope;
          if (cur === target) {
            return 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100';
          }
          if (variant === 'sky') {
            return 'bg-white dark:bg-slate-900 border-sky-200 dark:border-sky-800/70 text-sky-700 dark:text-sky-300 hover:bg-sky-50 dark:hover:bg-sky-950/40';
          }
          if (variant === 'emerald') {
            return 'bg-white dark:bg-slate-900 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 hover:bg-slate-100 dark:hover:bg-slate-800';
          }
          return 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800';
        },

        serpScopeBadgeClass(scope, variant = 'default') {
          const cur = this.serpScope === 'guest_gems' ? 'guest_only' : this.serpScope;
          const target = scope === 'guest_gems' ? 'guest_only' : scope;
          if (cur === target) return 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900';
          if (variant === 'sky') return 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300';
          if (variant === 'emerald') return 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400';
          return 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400';
        },

        serpTagBtnClass(vtag) {
          return this.activeVisualTagFilter === String(vtag || '').toLowerCase()
            ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold'
            : 'bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-slate-400';
        },

        pinVelocityBadgeClass(pin) {
          const v = pin?.daily_save_velocity;
          return v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) > 0
            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400'
            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400';
        },

        pinAuthRankBadgeClass(rank) {
          return Number(rank) <= 10
            ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
            : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700';
        },

        promotedStatusBadgeClass(ad) {
          return ad?.is_active_latest
            ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700';
        },

        trendHdUrl(url) {
          return this.safeUrl(String(url || '').replace('/236x/', '/736x/').replace('/474x/', '/736x/'));
        },

        setPopularPinsView(mode) {
          this.popularPinsView = mode === 'full' ? 'full' : 'collage';
        },

        popularPinsBtnClass(mode) {
          return this.popularPinsView === mode
            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold'
            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200';
        },

        pageBtnClass(active) {
          return active
            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
            : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800';
        },

        get effectivePinPageSize() {
          const n = Number(this.pinPageSize);
          return (Number.isFinite(n) && n > 0) ? Math.min(50, Math.max(10, Math.floor(n))) : 10;
        },
        get isServerDisplacedPaging() {
          return this.serpScope === 'displaced' && Boolean(this.displacedLoadedFromVaultApi);
        },
        get effectivePinTotalCount() {
          return this.isServerDisplacedPaging ? Math.max(this.filteredPins.length, Number(this.totalDisplacedCountServer || 0)) : this.filteredPins.length;
        },
        get pinTotalPages() {
          return Math.max(1, Math.ceil(this.effectivePinTotalCount / this.effectivePinPageSize));
        },
        get effectivePinPage() { return Math.min(Math.max(1, Number(this.pinPage) || 1), this.pinTotalPages); },
        get pinRangeStart() {
          const total = this.effectivePinTotalCount;
          if (total === 0) return 0;
          return ((this.effectivePinPage - 1) * this.effectivePinPageSize) + 1;
        },
        get pinRangeEnd() {
          const total = this.effectivePinTotalCount;
          if (total === 0) return 0;
          return Math.min(this.effectivePinPage * this.effectivePinPageSize, total);
        },
        get paginatedPins() {
          const list = this.filteredPins;
          if (this.isServerDisplacedPaging) return list;
          const size = this.effectivePinPageSize;
          const start = (this.effectivePinPage - 1) * size;
          return list.slice(start, start + size);
        },
        get pinPageNumbers() {
          const total = this.pinTotalPages;
          const cur = this.effectivePinPage;
          if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
          const pages = [1];
          if (cur > 3) pages.push('...');
          for (let i = Math.max(2, cur - 1); i <= Math.min(total - 1, cur + 1); i++) pages.push(i);
          if (cur < total - 2) pages.push('...');
          pages.push(total);
          return pages;
        },
        setPinPage(p) {
          const num = Number(p);
          if (!Number.isFinite(num)) return;
          this.pinPage = Math.min(Math.max(1, num), this.pinTotalPages);
          if (this.serpScope === 'displaced' && this.selectedKeyword?.id) {
            this.fetchDisplacedPins(this.selectedKeyword.id, { page: this.pinPage });
          }
        },
        onPinPageSizeChange() {
          this.pinPage = 1;
          if (this.serpScope === 'displaced' && this.selectedKeyword?.id) {
            this.fetchDisplacedPins(this.selectedKeyword.id, { page: 1 });
          }
        },
        getPinGlobalIndex(idx) {
          return ((this.effectivePinPage - 1) * this.effectivePinPageSize) + idx;
        },
        clearSelectedPins() {
          this.selectedPinIds = [];
        },
        async extractSelectedPinsRelated() {
          if (this.isExtractingRelatedBulk) return;
          const pinIds = Array.from(new Set((this.selectedPinIds || []).map(id => String(id || '').trim()).filter(id => /^\\d{10,30}$/.test(id))));
          if (!pinIds.length) {
            this.showToast('Select at least one pin first.', 'warning');
            return;
          }
          this.isExtractingRelatedBulk = true;
          try {
            let res;
            if (this.activeFolderId) {
              res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(this.getApiUrl('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/pin-graph-seeds'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin_ids: pinIds, depth: 1, dispatch_now: true, max_pages: Number(this.appSettings?.pin_graph_rules?.max_pages || 20) })
              });
            } else if (this.selectedKeyword?.id) {
              res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(this.getApiUrl('/api/keywords/' + encodeURIComponent(this.selectedKeyword.id) + '/related-pins/crawl'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin_ids: pinIds, max_pages: Number(this.appSettings?.pin_graph_rules?.max_pages || 20), force_recrawl: false })
              });
            } else {
              res = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)(this.getApiUrl('/api/pins/' + encodeURIComponent(pinIds[0]) + '/related-pins/crawl'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ max_pages: Number(this.appSettings?.pin_graph_rules?.max_pages || 20), force_recrawl: false })
              });
            }
            const data = await res.json().catch(() => ({}));
            if (res.status === 200 || res.status === 202) {
              const disp = data?.dispatch || data;
              const skipped = Number(disp?.skipped_fresh_count || 0);
              const queued = Number(disp?.dispatched_count ?? disp?.seed_count ?? data?.added ?? pinIds.length);
              const msg = skipped > 0 && queued === 0
                ? (disp?.message || ('All ' + skipped + ' pin(s) were already crawled within 14 days.'))
                : ('Related Pins extraction queued for ' + queued + ' pin(s)' + (skipped > 0 ? (' (' + skipped + ' fresh skipped)') : '') + '.');
              this.showToast(msg, skipped > 0 && queued === 0 ? 'info' : 'success');
              this.selectedPinIds = [];
              return;
            }
            if (res.status === 409) {
              this.showToast(data?.message || 'Related Pins crawl is already queued for the selected pin(s).', 'warning');
              return;
            }
            if (res.status === 503) {
              this.showToast(data?.message || 'Related Pins dispatch is unavailable because automation credentials are not configured.', 'error');
              return;
            }
            throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
          } catch (err) {
            this.showToast('Failed to extract Related Pins: ' + err.message, 'error');
          } finally {
            this.isExtractingRelatedBulk = false;
          }
        },
        togglePinSelection(pinId) {
          if (!pinId) return;
          this.selectedPinIds = this.selectedPinIds.includes(pinId)
            ? this.selectedPinIds.filter(id => id !== pinId)
            : [...this.selectedPinIds, pinId];
        },
        toggleSelectAllPins() {
          const ids = this.paginatedPins.map(p => p.pin_id).filter(Boolean);
          if (ids.length === 0) return;
          const allSelected = ids.every(id => this.selectedPinIds.includes(id));
          this.selectedPinIds = allSelected ? this.selectedPinIds.filter(id => !ids.includes(id)) : Array.from(new Set([...this.selectedPinIds, ...ids]));
        },
        isPinSelected(pinId) { return Boolean(pinId) && this.selectedPinIds.includes(pinId); }`;
}
