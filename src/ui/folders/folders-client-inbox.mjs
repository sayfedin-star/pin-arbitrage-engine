/**
 * Campaign Folders Client Mixin — Campaign Newborn Inbox Controller (< 240 LOC)
 *
 * Binds to:
 * - GET /api/folders/:id/newborn-inbox
 * - POST /api/folders/:id/newborn-inbox/promote ({ mode: 'ids', pin_ids } | { mode: 'filter', filters })
 * - POST /api/folders/:id/newborn-inbox/discard ({ mode: 'ids', pin_ids } | { mode: 'filter', filters })
 */
export function getFoldersClientInboxMembers() {
  return `
        inboxItems: [],
        inboxTotal: 0,
        inboxCountsLoaded: false,
        inboxCounts: { discovered: null, watchlist: null, promoted: null, discarded: null },
        inboxLoading: false,
        inboxSubmitting: false,
        inboxStage: 'discovered',
        inboxFilters: {
          surface: 'all',
          linkMode: 'all',
          max_age_days: '',
          min_saves: '',
          min_repins: '',
          q: '',
          sort: 'golden_score'
        },
        inboxLimit: 50,
        inboxOffset: 0,
        selectedInboxPinIds: [],
        inboxSelectAllFiltered: false,
        _inboxReqGate: null,

        _getInboxReqGate() {
          if (!this._inboxReqGate) {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.createRequestGate === 'function') {
              this._inboxReqGate = window.PAE.createRequestGate();
            } else {
              let seq = 0;
              let ctrl = null;
              this._inboxReqGate = {
                next() {
                  const s = ++seq;
                  if (ctrl && typeof ctrl.abort === 'function') { try { ctrl.abort(); } catch (_) {} }
                  ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                  const sig = ctrl ? ctrl.signal : undefined;
                  return { seq: s, signal: sig, isCurrent: () => s === seq && !(sig && sig.aborted) };
                }
              };
            }
          }
          return this._inboxReqGate;
        },

        setInboxStage(stage) {
          this.inboxStage = stage || 'discovered';
          this.clearInboxSelection();
          this.loadNewbornInbox(true);
        },

        resolveInboxServerSurfaceParam(rawSurface) {
          const s = String(rawSurface || '').trim().toLowerCase();
          if (!s || s === 'all') return '';
          const map = {
            search: 'pin_serp_capsules',
            pin_serp_capsules: 'pin_serp_capsules',
            idea_page: 'ideas_feeds',
            ideas_feeds: 'ideas_feeds',
            boards: 'boards',
            fresh_boards: 'fresh_boards',
            board_more_ideas: 'board_more_ideas',
            related_pins: 'related_pin_snowball',
            related_pin_snowball: 'related_pin_snowball',
            home_feed: 'home_feed',
            serp_dual_capture: 'serp_dual_capture'
          };
          return map[s] || s;
        },

        canUseInboxFilterMode() {
          return true;
        },

        buildInboxFilterPayload() {
          const f = this.inboxFilters || {};
          const payload = { stage: this.inboxStage || 'discovered' };
          if (f.min_saves !== '' && f.min_saves !== null && f.min_saves !== undefined) payload.min_saves = Number(f.min_saves);
          if (f.min_repins !== '' && f.min_repins !== null && f.min_repins !== undefined) payload.min_repins = Number(f.min_repins);
          if (f.max_age_days !== '' && f.max_age_days !== null && f.max_age_days !== undefined) payload.max_age_days = Number(f.max_age_days);
          if (f.linkMode === 'linkless') {
            payload.link_filter = 'linkless';
            payload.linkless_only = true;
          } else if (f.linkMode === 'has_link') {
            payload.link_filter = 'linked';
          }
          const serverSurface = this.resolveInboxServerSurfaceParam(f.surface);
          if (serverSurface) {
            payload.surface = serverSurface;
          }
          if (String(f.q || '').trim()) payload.q = String(f.q).trim();
          return payload;
        },

        async loadNewbornInbox(resetOffset = false) {
          if (!this.activeFolderId) return;
          const req = this._getInboxReqGate().next();
          if (resetOffset) this.inboxOffset = 0;
          this.inboxLoading = true;
          this.clearInboxSelection();
          try {
            const params = new URLSearchParams();
            params.set('stage', this.inboxStage || 'discovered');
            params.set('sort', this.inboxFilters.sort || 'golden_score');
            params.set('limit', String(this.inboxLimit || 50));
            params.set('offset', String(this.inboxOffset || 0));
            if (this.inboxFilters.min_saves !== '' && this.inboxFilters.min_saves !== null) params.set('min_saves', String(this.inboxFilters.min_saves));
            if (this.inboxFilters.min_repins !== '' && this.inboxFilters.min_repins !== null) params.set('min_repins', String(this.inboxFilters.min_repins));
            if (this.inboxFilters.max_age_days !== '' && this.inboxFilters.max_age_days !== null) params.set('max_age_days', String(this.inboxFilters.max_age_days));
            if (this.inboxFilters.linkMode === 'linkless') {
              params.set('link_filter', 'linkless');
              params.set('linkless_only', 'true');
            } else if (this.inboxFilters.linkMode === 'has_link') {
              params.set('link_filter', 'linked');
            }
            const serverSurface = this.resolveInboxServerSurfaceParam(this.inboxFilters.surface);
            if (serverSurface) {
              params.set('surface', serverSurface);
            }
            if (String(this.inboxFilters.q || '').trim()) params.set('q', String(this.inboxFilters.q).trim());

            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/newborn-inbox?' + params.toString(), opts);
            if (!req.isCurrent()) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent()) return;
            if (res.ok) {
              this.inboxItems = Array.isArray(data.items) ? data.items : [];
              this.inboxTotal = Number(data.total || 0);
              if (data.counts && typeof data.counts === 'object') {
                const discoveredCount = Number(data.counts.discovered || 0);
                this.inboxCountsLoaded = true;
                this.inboxCounts = {
                  discovered: discoveredCount,
                  watchlist: Number(data.counts.watchlist || 0),
                  promoted: Number(data.counts.promoted || 0),
                  discarded: Number(data.counts.discarded || 0)
                };
                if (this.activeFolder) {
                  this.activeFolder = { ...this.activeFolder, newborn_inbox_count: discoveredCount };
                }
              }
            } else {
              this.showToast(data.message || data.error || 'Failed to load newborn inbox', 'error');
            }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.showToast('Network error loading newborn inbox: ' + err.message, 'error');
          } finally {
            if (req.isCurrent()) {
              this.inboxLoading = false;
              this._refreshIcons();
            }
          }
        },

        formatInboxSurfaceLabel(surface) {
          const map = {
            pin_serp_capsules: 'Search',
            search: 'Search',
            ideas_feeds: 'Idea Page',
            idea_page: 'Idea Page',
            fresh_boards: 'Boards',
            board_more_ideas: 'Boards',
            board_feed: 'Boards',
            boards: 'Boards',
            related_pin_snowball: 'Related Pins',
            related_pins: 'Related Pins',
            home_feed: 'Home Feed',
            serp_dual_capture: 'Daily SERP Catch'
          };
          const key = String(surface || '').toLowerCase();
          return map[key] || (surface ? String(surface) : 'Search');
        },

        getVisibleInboxItems() {
          let list = Array.isArray(this.inboxItems) ? this.inboxItems : [];
          if (this.inboxFilters.surface && this.inboxFilters.surface !== 'all') {
            const target = String(this.inboxFilters.surface).toLowerCase();
            const canonicalMap = {
              search: ['search', 'pin_serp_capsules'],
              pin_serp_capsules: ['search', 'pin_serp_capsules'],
              idea_page: ['idea_page', 'ideas_feeds'],
              ideas_feeds: ['idea_page', 'ideas_feeds'],
              boards: ['boards', 'fresh_boards', 'board_more_ideas', 'board_feed'],
              fresh_boards: ['boards', 'fresh_boards', 'board_more_ideas', 'board_feed'],
              related_pins: ['related_pins', 'related_pin_snowball'],
              related_pin_snowball: ['related_pins', 'related_pin_snowball'],
              home_feed: ['home_feed'],
              serp_dual_capture: ['serp_dual_capture']
            };
            const accepted = canonicalMap[target] || [target];
            list = list.filter((item) => {
              const first = String(item.first_surface || '').toLowerCase();
              const arr = Array.isArray(item.discovered_surfaces) ? item.discovered_surfaces.map((s) => String(s || '').toLowerCase()) : [];
              return accepted.includes(first) || arr.some((s) => accepted.includes(s));
            });
          }
          if (this.inboxFilters.linkMode === 'has_link') {
            list = list.filter((item) => !item.is_linkless && Boolean(item.destination_url || item.clean_domain));
          } else if (this.inboxFilters.linkMode === 'linkless') {
            list = list.filter((item) => Boolean(item.is_linkless) || (!item.destination_url && !item.clean_domain));
          }
          return list;
        },

        toggleInboxPinSelection(pinId) {
          const pid = String(pinId || '').trim();
          if (!pid) return;
          this.inboxSelectAllFiltered = false;
          this.selectedInboxPinIds = this.selectedInboxPinIds.includes(pid)
            ? this.selectedInboxPinIds.filter((id) => id !== pid)
            : [...this.selectedInboxPinIds, pid];
        },

        toggleSelectAllVisibleInbox() {
          const visible = this.getVisibleInboxItems();
          const allSelected = visible.length > 0 && visible.every((p) => this.selectedInboxPinIds.includes(String(p.pin_id)));
          this.inboxSelectAllFiltered = false;
          this.selectedInboxPinIds = allSelected ? [] : visible.map((p) => String(p.pin_id));
        },

        enableSelectAllFilteredInbox() {
          if (!this.canUseInboxFilterMode()) return;
          this.inboxSelectAllFiltered = true;
          this.selectedInboxPinIds = this.getVisibleInboxItems().map((p) => String(p.pin_id));
        },

        clearInboxSelection() {
          this.selectedInboxPinIds = [];
          this.inboxSelectAllFiltered = false;
        },

        async promoteInboxSelection(pinIdsOverride = null) {
          if (!this.activeFolderId || this.inboxSubmitting) return;
          const isExplicit = Array.isArray(pinIdsOverride) && pinIdsOverride.length > 0;
          const useFilter = !isExplicit && this.inboxSelectAllFiltered && this.canUseInboxFilterMode();
          const pinIds = isExplicit ? pinIdsOverride.map(String) : this.selectedInboxPinIds.map(String);
          if (!useFilter && !pinIds.length) return;

          this.inboxSubmitting = true;
          try {
            const body = useFilter
              ? { mode: 'filter', filters: this.buildInboxFilterPayload() }
              : { mode: 'ids', pin_ids: pinIds };
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/newborn-inbox/promote', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              this.showToast('Promoted ' + (data.promoted_count ?? pinIds.length) + ' pin(s) to campaign tracking', 'success');
              this.clearInboxSelection();
              await this.loadNewbornInbox(false);
            } else {
              this.showToast(data.message || data.error || 'Failed to promote pins', 'error');
            }
          } catch (err) {
            this.showToast('Promote error: ' + err.message, 'error');
          } finally {
            this.inboxSubmitting = false;
          }
        },

        async discardInboxSelection(pinIdsOverride = null) {
          if (!this.activeFolderId || this.inboxSubmitting) return;
          const isExplicit = Array.isArray(pinIdsOverride) && pinIdsOverride.length > 0;
          const useFilter = !isExplicit && this.inboxSelectAllFiltered && this.canUseInboxFilterMode();
          const pinIds = isExplicit ? pinIdsOverride.map(String) : this.selectedInboxPinIds.map(String);
          if (!useFilter && !pinIds.length) return;

          this.inboxSubmitting = true;
          try {
            const body = useFilter
              ? { mode: 'filter', filters: this.buildInboxFilterPayload() }
              : { mode: 'ids', pin_ids: pinIds };
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/newborn-inbox/discard', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              this.showToast('Dismissed ' + (data.discarded_count ?? pinIds.length) + ' pin(s)', 'info');
              this.clearInboxSelection();
              await this.loadNewbornInbox(false);
            } else {
              this.showToast(data.message || data.error || 'Failed to dismiss pins', 'error');
            }
          } catch (err) {
            this.showToast('Dismiss error: ' + err.message, 'error');
          } finally {
            this.inboxSubmitting = false;
          }
        },

        resetInboxFilters() {
          this.inboxFilters = { surface: 'all', linkMode: 'all', max_age_days: '', min_saves: '', min_repins: '', q: '', sort: 'golden_score' };
          this.loadNewbornInbox(true);
        },

        inboxTotalPages() {
          const lim = Math.max(1, Number(this.inboxLimit || 50));
          return Math.max(1, Math.ceil(Number(this.inboxTotal || 0) / lim));
        },

        inboxCurrentPage() {
          const lim = Math.max(1, Number(this.inboxLimit || 50));
          return Math.floor(Number(this.inboxOffset || 0) / lim) + 1;
        },

        setInboxPage(page) {
          const maxP = this.inboxTotalPages();
          const safe = Math.max(1, Math.min(maxP, Number(page) || 1));
          this.inboxOffset = (safe - 1) * Math.max(1, Number(this.inboxLimit || 50));
          this.loadNewbornInbox(false);
        }`;
}
