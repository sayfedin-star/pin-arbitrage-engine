/**
 * Keywords Client App — SERP Columns Picker, Floating Overlays, Visual Lens Launch & Compact Class Helpers (< 260 LOC)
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

        openAnnotationPopover(pin, evt = null) {
          if (!pin) return;
          const pinId = String(pin.pin_id || '');
          if (this.annotationPopover.open && this.annotationPopover.pinId === pinId) {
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
            pinId,
            pinTitle: this.decodeText(pin.title || 'Pin Annotations'),
            tags: extraTags,
            x: Math.round(x),
            y: Math.round(y)
          };
          this.expandedPinTagIds = { [pinId]: true };
          this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
        },

        closeAnnotationPopover() {
          this.annotationPopover = { open: false, pinId: null, pinTitle: '', tags: [], x: 0, y: 0 };
          this.expandedPinTagIds = {};
        },

        formatVisualLensSource(mode) {
          const m = String(mode || '').trim().toLowerCase();
          if (m === 'visual_cache') return 'Cached Preview';
          if (m === 'candidate_graph_nodes') return 'Related Graph Cache';
          if (m === 'related_modules_auth_preview') return 'Live Auth Preview';
          if (m === 'related_modules_guest_preview') return 'Live Guest Preview';
          return 'Hybrid Preview';
        },

        async launchRelatedPinsGraph(pin = null) {
          const targetPin = pin || this.visualLensPin;
          if (!targetPin?.pin_id || this.isLaunchingRelatedGraph) return;
          this.isLaunchingRelatedGraph = true;
          try {
            const url = this.visualLensMeta?.seed_deep_launch_url
              || ('/api/pins/' + encodeURIComponent(targetPin.pin_id) + '/related-pins/crawl');
            const res = await (window.apiFetch || fetch)(this.getApiUrl(url), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                folder_id: this.activeFolderId || null,
                max_pages: Number(this.appSettings?.pin_graph_rules?.max_pages || 20),
                force_recrawl: false
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 200 || res.status === 202) {
              this.relatedGraphLaunchStatus = 'queued';
              this.showToast('Related Pins Graph crawl queued for Pin ' + targetPin.pin_id + '.', 'success');
              return;
            }
            if (res.status === 409) {
              this.showToast(data?.message || 'Related Pins Graph crawl is already queued for this pin.', 'warning');
              return;
            }
            if (res.status === 503) {
              this.showToast(data?.message || 'Related Pins Graph dispatch is unavailable because automation credentials are not configured.', 'error');
              return;
            }
            throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
          } catch (err) {
            this.showToast('Failed to launch Related Pins Graph: ' + err.message, 'error');
          } finally {
            this.isLaunchingRelatedGraph = false;
            this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
          }
        },

        serpTabBtnClass(tab) {
          return this.activeTab === tab
            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 shadow-xs'
            : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800';
        },

        serpTabBadgeClass(tab, variant = 'default') {
          if (this.activeTab === tab) return 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900';
          if (variant === 'amber') return 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300';
          return 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300';
        },

        serpScopeBtnClass(scope, variant = 'default') {
          if (this.serpScope === scope) {
            return 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100';
          }
          if (variant === 'sky') {
            return 'bg-white dark:bg-slate-900 border-sky-200 dark:border-sky-800/70 text-sky-700 dark:text-sky-300 hover:bg-sky-50 dark:hover:bg-sky-950/40';
          }
          return 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800';
        },

        serpScopeBadgeClass(scope, variant = 'default') {
          if (this.serpScope === scope) return 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900';
          if (variant === 'sky') return 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300';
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
          this.popularPinsView = mode;
          this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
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

        async onOmnibarInput() {
          const q = (this.omnibarQuery || '').trim();
          if (q.length < 2) {
            this.typeaheadSuggestions = [];
            return;
          }
          this.isTypeaheadLoading = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/typeahead?q=' + encodeURIComponent(q)));
            if (res.ok) {
              const data = await res.json();
              const list = data?.suggestions || data?.items || [];
              this.typeaheadSuggestions = list.map(s => (typeof s === 'string' ? s : (s.term || s.query || ''))).filter(Boolean).slice(0, 10);
            }
          } catch (_) {
          } finally {
            this.isTypeaheadLoading = false;
          }
        },

        async submitOmnibarKeyword() {
          const q = (this.omnibarQuery || '').trim();
          if (!q) return;
          this.isOmnibarDropdownOpen = false;
          if (/^https?:\\/\\/(pin\\.it|www\\.pinterest\\.|pinterest\\.)/i.test(q)) {
            await this.resolveAndInspectShortlink(q);
            return;
          }
          const existing = (this.keywords || []).find(k => String(k.keyword || '').toLowerCase() === q.toLowerCase());
          this.omnibarQuery = '';
          if (existing) await this.selectKeyword(existing, true);
          else this.openIntakeModal(q);
        },

        async resolveAndInspectShortlink(url) {
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/pins/resolve-shortlink?url=' + encodeURIComponent(url)));
            if (!res.ok) return;
            const data = await res.json();
            if (data?.success && data.pin_id) {
              await this.openPinInspector({ pin_id: data.pin_id });
            }
          } catch (_) {}
        },

        researchKeywordTag(tag) {
          const clean = String(tag || '').trim();
          if (!clean) return;
          this.openIntakeModal(clean);
        }`;
}
