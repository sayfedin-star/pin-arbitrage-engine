/**
 * Keywords Client App — Integrated Newborn Scope Controls & Actions (`keywords-client-newborn.mjs`)
 *
 * Powers eager Newborn hydration, inline Window/Stage filtering inside SERP & Newborn Matrix,
 * POST /api/keywords/:id/newborn/extract, and per-pin Track / Dismiss stage updates.
 */
export function getKeywordsClientNewbornMembers() {
  return `        // Newborn Scope state
        newbornPins: [],
        newbornTotal: 0,
        newbornSort: 'recent',
        newbornAgeWindow: 'all',
        newbornStageFilter: 'all',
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
        newbornActionBusyId: null,

        get newbornScopedCount() {
          const scopedLen = (this._cachedNewbornScopedPins || []).length;
          if (this.newbornLoadedForKeywordId === this.selectedKeyword?.id) {
            return Math.max(Number(this.newbornTotal || 0), scopedLen);
          }
          return Math.max(
            Number(this.selectedKeywordDetails?.scope_counts?.newborn ?? this.selectedKeywordDetails?.newborn_count ?? this.selectedKeyword?.newborn_count ?? this.newbornTotal ?? 0),
            scopedLen
          );
        },

        _resetNewbornState() {
          this.newbornPins = this._freezeRows([]);
          this.newbornTotal = 0;
          this.newbornSort = 'recent';
          this.newbornAgeWindow = 'all';
          this.newbornStageFilter = 'all';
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
          this.newbornActionBusyId = null;
        },

        setNewbornAgeWindow(winKey) {
          const valid = ['all', '7d', '14d', '30d', '60d', '90d'];
          this.newbornAgeWindow = valid.includes(winKey) ? winKey : 'all';
          this.pinPage = 1;
        },

        setNewbornStageFilter(stageKey) {
          const valid = ['all', 'discovered', 'tracked'];
          this.newbornStageFilter = valid.includes(stageKey) ? stageKey : 'all';
          this.pinPage = 1;
        },

        async fetchKeywordNewborn(optsOrForce = false) {
          const opts = (optsOrForce && typeof optsOrForce === 'object') ? optsOrForce : { force: Boolean(optsOrForce) };
          const force = Boolean(opts.force || opts.resetOffset);
          const kwId = this.selectedKeyword?.id;
          if (!kwId) return;
          if (this.isNewbornLoading && !force) return;
          const req = this._getReqGate('newborn').next();
          this.isNewbornLoading = true;
          this.newbornError = '';
          try {
            const qs = new URLSearchParams({
              window: 'all',
              stage: 'all',
              sort: this.newbornSort || 'recent',
              limit: '150'
            });
            const url = this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/newborn?' + qs.toString());
            const fetchOpts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.PAE?.apiFetch || window.apiFetch)(url, fetchOpts);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            if (!res.ok || data?.success === false) {
              throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            }
            const rows = Array.isArray(data?.pins) ? data.pins : (Array.isArray(data?.items) ? data.items : []);
            this.newbornPins = this._freezeRows(rows.map(p => this._normalizePinRecord(p)));
            this.newbornTotal = Number(data?.total ?? rows.length);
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
            if (typeof this._recomputePinScopes === 'function') this._recomputePinScopes();
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.newbornError = err.message || 'Failed to load newborn pins.';
          } finally {
            if (req.isCurrent()) this.isNewbornLoading = false;
          }
        },

        async triggerKeywordNewbornExtract() {
          return this.extractKeywordNewborn();
        },

        async extractKeywordNewborn() {
          const kwId = this.selectedKeyword?.id;
          if (!kwId || this.isExtractingNewborn) return;
          this.isExtractingNewborn = true;
          try {
            const url = this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/newborn/extract');
            const res = await (window.PAE?.apiFetch || window.apiFetch)(url, {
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
            this.showToast('Newborn extraction queued for "' + this.decodeText(this.selectedKeyword?.keyword || 'keyword') + '" via background fleet.', 'success');
          } catch (err) {
            this.showToast('Newborn extraction failed: ' + err.message, 'error');
          } finally {
            this.isExtractingNewborn = false;
          }
        },

        isNewbornPinTracked(pin) {
          if (!pin) return false;
          const st = String(pin.newborn_stage || pin.stage || '').toLowerCase();
          return st === 'watchlist' || st === 'promoted' || pin.is_watchlisted === true;
        },

        async trackNewbornPin(pin) {
          const pid = String(pin?.pin_id || '').trim();
          if (!pid || this.newbornActionBusyId === pid) return;
          this.newbornActionBusyId = pid;
          const nextStage = this.isNewbornPinTracked(pin) ? 'discovered' : 'watchlist';
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/newborn/candidates/stage'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pin_ids: [pid], stage: nextStage })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            const nextWatch = nextStage === 'watchlist';
            if (!Object.isFrozen(pin)) {
              pin.stage = nextStage;
              pin.newborn_stage = nextStage;
              pin.is_watchlisted = nextWatch;
            }
            this.newbornPins = this._freezeRows((this.newbornPins || []).map(p => (
              String(p.pin_id) === pid ? { ...p, stage: nextStage, newborn_stage: nextStage, is_watchlisted: nextWatch } : p
            )));
            if (this.activeInspectorPin && String(this.activeInspectorPin.pin_id) === pid) {
              if (!Object.isFrozen(this.activeInspectorPin)) {
                this.activeInspectorPin.stage = nextStage;
                this.activeInspectorPin.newborn_stage = nextStage;
                this.activeInspectorPin.is_watchlisted = nextWatch;
              } else {
                this.activeInspectorPin = this._freezeShallow({ ...this.activeInspectorPin, stage: nextStage, newborn_stage: nextStage, is_watchlisted: nextWatch });
              }
            }
            this._recomputePinScopes();
            this.showToast(nextStage === 'watchlist' ? 'Newborn pin marked as tracked.' : 'Newborn pin returned to discovered.', 'success');
          } catch (err) {
            this.showToast('Failed to update newborn pin: ' + err.message, 'error');
          } finally {
            this.newbornActionBusyId = null;
          }
        },

        async dismissNewbornPin(pin) {
          const pid = String(pin?.pin_id || '').trim();
          if (!pid || this.newbornActionBusyId === pid) return;
          this.newbornActionBusyId = pid;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/newborn/candidates/stage'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pin_ids: [pid], stage: 'discarded' })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.newbornPins = this._freezeRows((this.newbornPins || []).filter(p => String(p.pin_id) !== pid));
            this.newbornTotal = Math.max(0, Number(this.newbornTotal || 0) - 1);
            if (this.selectedKeywordDetails?.scope_counts && typeof this.selectedKeywordDetails.scope_counts === 'object') {
              const sc = this.selectedKeywordDetails.scope_counts;
              this.selectedKeywordDetails.scope_counts = {
                ...sc,
                newborn: Math.max(0, Number(sc.newborn ?? 0) - 1),
                all: pin.is_newborn_only ? Math.max(0, Number(sc.all ?? 0) - 1) : Number(sc.all ?? 0)
              };
            }
            this._recomputePinScopes();
            if (this.activeFolderId) {
              window.PAE?.invalidateBootstrap?.('folders');
              window.PAE?.emitCampaignCountsUpdated?.({ folder_id: this.activeFolderId, action: 'newborn_dismissed', pin_id: pid, refresh: true });
            }
            this.showToast('Newborn pin dismissed.', 'success');
          } catch (err) {
            this.showToast('Failed to dismiss newborn pin: ' + err.message, 'error');
          } finally {
            this.newbornActionBusyId = null;
          }
        },

        formatNewbornSurface(pin) {
          const raw = String(pin?.newborn_surface || pin?.first_surface || (Array.isArray(pin?.discovered_surfaces) ? pin.discovered_surfaces[0] : '') || '').toLowerCase();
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
            return this.formatAge(Number(raw), { months: true });
          }
          return this.formatPinAge(pin) || '';
        },

        newbornStageBadgeClass(stage) {
          const s = String(stage || 'discovered').toLowerCase();
          if (s === 'promoted') return 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800';
          if (s === 'watchlist' || s === 'tracked') return 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800';
          return 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700';
        }`;
}
