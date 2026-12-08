/**
 * Keywords Client App — Standalone Newborn Discoveries Tab (`keywords-client-newborn.mjs`)
 *
 * Powers GET /api/keywords/:id/newborn, POST /api/keywords/:id/newborn/extract
 * (works standalone when activeFolderId === null), and 1-click Pin Watchlist toggle.
 */
export function getKeywordsClientNewbornMembers() {
  return `        // Standalone Newborn Tab state
        newbornPins: [],
        newbornTotal: 0,
        newbornWindow: 'all',
        newbornStage: 'all',
        newbornSort: 'recent',
        newbornWindowCounts: { today: 0, yesterday: 0, '7d': 0, all: 0 },
        newbornStageCounts: { discovered: 0, watchlist: 0, promoted: 0, discarded: 0 },
        newbornSummary: {
          total_pins: 0,
          median_saves: null,
          median_repins: null,
          median_age_days: null,
          avg_daily_save_velocity: null,
          watchlisted_count: 0,
          promoted_count: 0
        },
        newbornLoadedForKeywordId: null,
        isNewbornLoading: false,
        isExtractingNewborn: false,
        newbornError: '',
        newbornWatchlistBusyId: null,

        get newbornTabCount() {
          if (this.newbornLoadedForKeywordId === this.selectedKeyword?.id) {
            return Number(this.newbornWindowCounts?.all ?? this.newbornTotal ?? 0);
          }
          return Number(this.selectedKeywordDetails?.newborn_count ?? this.selectedKeyword?.newborn_count ?? 0);
        },

        _resetNewbornState() {
          this.newbornPins = [];
          this.newbornTotal = 0;
          this.newbornWindow = 'all';
          this.newbornStage = 'all';
          this.newbornSort = 'recent';
          this.newbornWindowCounts = { today: 0, yesterday: 0, '7d': 0, all: 0 };
          this.newbornStageCounts = { discovered: 0, watchlist: 0, promoted: 0, discarded: 0 };
          this.newbornSummary = {
            total_pins: 0,
            median_saves: null,
            median_repins: null,
            median_age_days: null,
            avg_daily_save_velocity: null,
            watchlisted_count: 0,
            promoted_count: 0
          };
          this.newbornLoadedForKeywordId = null;
          this.isNewbornLoading = false;
          this.isExtractingNewborn = false;
          this.newbornError = '';
          this.newbornWatchlistBusyId = null;
        },

        async openNewbornTab() {
          this.activeTab = 'newborn';
          const kwId = this.selectedKeyword?.id;
          if (kwId && this.newbornLoadedForKeywordId !== kwId) {
            await this.fetchKeywordNewborn(false);
          }
        },

        async setNewbornWindow(winKey) {
          const valid = ['today', 'yesterday', '7d', 'all'];
          this.newbornWindow = valid.includes(winKey) ? winKey : 'all';
          await this.fetchKeywordNewborn(true);
        },

        async fetchKeywordNewborn(force = false) {
          const kwId = this.selectedKeyword?.id;
          if (!kwId) return;
          if (this.isNewbornLoading && !force) return;
          const req = this._getReqGate('newborn').next();
          this.isNewbornLoading = true;
          this.newbornError = '';
          try {
            const qs = new URLSearchParams({
              window: this.newbornWindow || 'all',
              stage: this.newbornStage || 'all',
              sort: this.newbornSort || 'recent'
            });
            const url = this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/newborn?' + qs.toString());
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.apiFetch || fetch)(url, opts);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            if (!res.ok || data?.success === false) {
              throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            }
            const rows = Array.isArray(data?.pins) ? data.pins : (Array.isArray(data?.items) ? data.items : []);
            this.newbornPins = rows;
            this.newbornTotal = Number(data?.total ?? rows.length);
            const wc = data?.window_counts || {};
            this.newbornWindowCounts = {
              today: Number(wc.today ?? 0),
              yesterday: Number(wc.yesterday ?? 0),
              '7d': Number(wc['7d'] ?? 0),
              all: Number(wc.all ?? this.newbornTotal)
            };
            const sc = data?.stage_counts || {};
            this.newbornStageCounts = {
              discovered: Number(sc.discovered ?? 0),
              watchlist: Number(sc.watchlist ?? 0),
              promoted: Number(sc.promoted ?? 0),
              discarded: Number(sc.discarded ?? 0)
            };
            const sum = data?.summary || {};
            this.newbornSummary = {
              total_pins: Number(sum.total_pins ?? this.newbornTotal),
              median_saves: sum.median_saves ?? null,
              median_repins: sum.median_repins ?? null,
              median_age_days: sum.median_age_days ?? null,
              avg_daily_save_velocity: sum.avg_daily_save_velocity ?? null,
              watchlisted_count: Number(sum.watchlisted_count ?? 0),
              promoted_count: Number(sum.promoted_count ?? 0)
            };
            this.newbornLoadedForKeywordId = kwId;
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.newbornError = err.message || 'Failed to load newborn pins.';
          } finally {
            if (req.isCurrent()) this.isNewbornLoading = false;
          }
        },

        async extractKeywordNewborn() {
          const kwId = this.selectedKeyword?.id;
          if (!kwId || this.isExtractingNewborn) return;
          this.isExtractingNewborn = true;
          try {
            const url = this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/newborn/extract');
            const res = await (window.apiFetch || fetch)(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ folder_id: this.activeFolderId || null })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503) {
              this.showToast(data?.message || 'Newborn fleet extraction is unavailable because automation credentials are not configured on the server.', 'error');
              return;
            }
            if (res.status === 409) {
              this.showToast(data?.message || 'Newborn extraction is paused for this campaign.', 'warning');
              return;
            }
            if (!res.ok && res.status !== 202) {
              throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            }
            const modeLabel = data?.execution_mode === 'direct' ? 'direct queue' : 'background fleet';
            this.showToast('Newborn extraction queued for "' + this.decodeText(this.selectedKeyword?.keyword || 'keyword') + '" via ' + modeLabel + '.', 'success');
          } catch (err) {
            this.showToast('Newborn extraction failed: ' + err.message, 'error');
          } finally {
            this.isExtractingNewborn = false;
          }
        },

        async toggleNewbornWatchlist(pin) {
          const pid = String(pin?.pin_id || '').trim();
          if (!pid || this.newbornWatchlistBusyId === pid) return;
          this.newbornWatchlistBusyId = pid;
          const wasWatchlisted = Boolean(pin.is_watchlisted);
          try {
            const url = wasWatchlisted
              ? this.getApiUrl('/api/watchlist?entity_type=pin&entity_key=' + encodeURIComponent(pid))
              : this.getApiUrl('/api/watchlist');
            const opts = wasWatchlisted
              ? { method: 'DELETE' }
              : {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  entity_type: 'pin',
                  entity_key: pid,
                  display_label: pin.title ? this.decodeText(pin.title) : undefined,
                  folder_id: this.activeFolderId || undefined
                })
              };
            const res = await (window.apiFetch || fetch)(url, opts);
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            pin.is_watchlisted = !wasWatchlisted;
            if (this.newbornSummary && typeof this.newbornSummary.watchlisted_count === 'number') {
              this.newbornSummary.watchlisted_count = Math.max(0, this.newbornSummary.watchlisted_count + (pin.is_watchlisted ? 1 : -1));
            }
            this.showToast(pin.is_watchlisted ? 'Added pin to watchlist.' : 'Removed pin from watchlist.', 'success');
          } catch (err) {
            this.showToast('Watchlist update failed: ' + err.message, 'error');
          } finally {
            this.newbornWatchlistBusyId = null;
          }
        },

        formatNewbornSurface(pin) {
          const raw = String(pin?.first_surface || (Array.isArray(pin?.discovered_surfaces) ? pin.discovered_surfaces[0] : '') || '').toLowerCase();
          if (!raw) return 'Search';
          if (raw.includes('idea')) return 'Idea Page';
          if (raw.includes('board')) return 'Boards';
          if (raw.includes('related')) return 'Related';
          if (raw.includes('home')) return 'Home Feed';
          return 'Search';
        },

        formatNewbornAge(pin) {
          const raw = pin?.pin_age_days ?? pin?.age_days;
          if (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw))) {
            return this.formatAge(Number(raw));
          }
          return this.formatPinAge(pin) || '—';
        },

        newbornWindowBtnClass(winKey) {
          return this.newbornWindow === winKey
            ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold'
            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800';
        },

        newbornStageBadgeClass(stage) {
          const s = String(stage || 'discovered').toLowerCase();
          if (s === 'promoted') return 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800';
          if (s === 'watchlist') return 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800';
          return 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700';
        }`;
}
