/**
 * src/ui/newborn/newborn-client-hunts.mjs
 *
 * Unified Basket & Omnibar hunt execution (`discover`, `cluster/hunt`, batched Related Pins extract),
 * HTTP 202 live run polling, and Tab 4 Past Hunts CRUD.
 */

import { getNewbornClientRunsJs } from './newborn-client-runs.mjs';

export function getNewbornClientHuntsJs() {
  return `
        hasAnyLaunchpadSurface() {
          const p = this.huntPaths || {};
          return Boolean(p.search?.enabled || p.boards?.enabled || p.idea_page?.enabled || p.home_feed?.enabled);
        },

        buildSurfaceOverrides() {
          const includeGuestOnly = Boolean(this.workspaceSettingsLoaded || this.guestOnlyOverrideTouched);
          return {
            ...(includeGuestOnly ? { guest_only_discovery: Boolean(this.guestOnlyDiscovery) } : {}),
            capsule_mode: this.capsuleMode || 'smart_compound',
            paths: {
              search: { enabled: Boolean(this.huntPaths.search.enabled), target_pins: Number(this.huntPaths.search.target_pins || 800) },
              boards: {
                enabled: Boolean(this.huntPaths.boards.enabled),
                max_boards_per_keyword: Number(this.huntPaths.boards.max_boards_per_keyword || 5),
                target_pins_per_board: Number(this.huntPaths.boards.target_pins_per_board || 100)
              },
              idea_page: { enabled: Boolean(this.huntPaths.idea_page.enabled), target_pins: Number(this.huntPaths.idea_page.target_pins || 250) },
              home_feed: { enabled: Boolean(this.huntPaths.home_feed.enabled), target_pins: Number(this.huntPaths.home_feed.target_pins || 250) }
            }
          };
        },

        _attachLaunchedRun(data, fallbackDetail) {
          const runId = Number(data?.run_id || data?.run?.id || 0);
          if (!runId) return;
          this.activeRunId = runId;
          this.activeRun = data.run || {
            id: runId,
            status: 'queued',
            progress_pct: 5,
            progress_detail: fallbackDetail || 'Queued discovery run...'
          };
          this.activeView = 'results';
          this.showRunCompleteBanner = false;
          this.startPollingRun(runId);
        },

        _nextHuntIdemKey(slot, prefix, bodyJson) {
          const cur = this[slot];
          if (cur && cur.sig === bodyJson) return cur.key;
          const key = window.PAE?.generateIdempotencyKey
            ? window.PAE.generateIdempotencyKey(prefix)
            : (prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
          this[slot] = { sig: bodyJson, key };
          return key;
        },

        async launchUnifiedDockHunt() {
          if (this.isSubmittingHunt || this.isLaunchingClusterHunt) return;
          if (this.clusterBasket.length > 0) {
            await this.launchClusterHunt(this.clusterBasket);
            return;
          }
          await this.runFocusedHunt(this.huntInput);
        },

        async runFocusedHunt(explicitSeed = null) {
          if (this.isSubmittingHunt) return;
          const rawSeed = String(explicitSeed != null ? explicitSeed : this.huntInput || '').trim();
          const pinId = typeof this.extractOmnibarPinId === 'function' ? this.extractOmnibarPinId(rawSeed) : '';
          if (pinId) {
            if (await this.scrollRelatedPins([pinId]) && String(this.huntInput || '').trim() === rawSeed) this.huntInput = '';
            return;
          }
          if (!this.hasAnyLaunchpadSurface()) {
            this.toast('Enable at least one discovery surface in the Surfaces bar.', 'warning');
            return;
          }
          if (!rawSeed && !this.huntPaths.home_feed.enabled) {
            this.toast('Enter a seed keyword, board URL, or pin ID first.', 'warning');
            return;
          }
          this.isSubmittingHunt = true;
          try {
            const payload = {
              query: rawSeed || undefined,
              folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined,
              ...this.buildSurfaceOverrides()
            };
            const bodyJson = JSON.stringify(payload);
            const idemKey = this._nextHuntIdemKey('_discoverHuntIdem', 'discover', bodyJson);
            const { data } = await this.apiJson('/api/newborn/discover', {
              method: 'POST',
              timeout: 45000,
              headers: { 'Idempotency-Key': idemKey },
              body: bodyJson
            });
            this._discoverHuntIdem = null;
            this._attachLaunchedRun(data, 'Discovery hunt queued for "' + rawSeed + '"');
            await this.loadOverviewAndRuns();
            this.toast('Discovery Hunt #' + (data?.run_id || data?.run?.id || '') + ' launched', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Launch failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingHunt = false;
          }
        },

        async launchClusterHunt(overrideList = null) {
          if (this.isLaunchingClusterHunt) return;
          if (!this.hasAnyLaunchpadSurface()) {
            this.toast('Enable at least one discovery surface in the Surfaces bar.', 'warning');
            return;
          }
          const src = Array.isArray(overrideList) ? overrideList : this.selectedClusterKeywords;
          const picked = Array.from(new Set(src.map((k) => String(k || '').trim()).filter(Boolean)));
          if (picked.length === 0) {
            this.toast('Select at least one keyword first.', 'warning');
            return;
          }
          if (picked.length > 500) {
            this.toast('Maximum 500 keywords allowed per batch hunt (selected ' + picked.length + ').', 'warning');
            return;
          }
          this.isLaunchingClusterHunt = true;
          try {
            const payload = {
              ...(this.activeCluster?.id ? { cluster_id: Number(this.activeCluster.id) } : {}),
              keywords: picked,
              folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined,
              ...this.buildSurfaceOverrides()
            };
            const bodyJson = JSON.stringify(payload);
            const idemKey = this._nextHuntIdemKey('_clusterHuntIdem', 'chunt', bodyJson);
            const { data } = await this.apiJson('/api/newborn/cluster/hunt', {
              method: 'POST',
              timeout: 45000,
              headers: { 'Idempotency-Key': idemKey },
              body: bodyJson
            });
            this._clusterHuntIdem = null;
            this._attachLaunchedRun(data, 'Cluster hunt queued for ' + picked.length + ' keywords');
            await this.loadOverviewAndRuns();
            this.toast('Cluster Hunt launched for ' + picked.length + ' keywords', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Cluster hunt failed: ' + err.message, 'error');
          } finally {
            this.isLaunchingClusterHunt = false;
          }
        },

        async scrollRelatedPins(pinIds = []) {
          if (this.isSubmittingHunt) return false;
          const ids = Array.from(new Set((Array.isArray(pinIds) ? pinIds : [pinIds]).map((x) => String(x || '').trim()).filter(Boolean)));
          if (ids.length === 0) return false;
          const batch = ids.slice(0, 50);
          if (ids.length > 50) this.toast('Related Pins extracts up to 50 seed pins per batch (' + ids.length + ' selected; launching first 50).', 'warning');
          this.isSubmittingHunt = true;
          try {
            const { data } = await this.apiJson('/api/related-pins/extract', { method: 'POST', body: JSON.stringify({ pin_ids: batch, ...(this.scopedFolderId ? { folder_id: Number(this.scopedFolderId) } : {}) }) });
            const launched = Number(data?.seed_count ?? batch.length);
            const skipped = Number(data?.skipped_leased_count || 0);
            if (Array.isArray(this.selectedPinIds) && this.selectedPinIds.length > 0) this.selectedPinIds = [];
            if (this.scopedFolderId && typeof window !== 'undefined') {
              const detail = { folder_id: Number(this.scopedFolderId) };
              if (window.PAE?.emitCampaignCountsUpdated) window.PAE.emitCampaignCountsUpdated(detail);
              else if (typeof window.dispatchEvent === 'function') window.dispatchEvent(new CustomEvent('pae:campaign-counts-updated', { detail }));
            }
            await this.loadOverviewAndRuns();
            this.toast('Launched Related Pins extraction for ' + launched + ' seed pin(s)' + (skipped > 0 ? (' (' + skipped + ' already leased)') : ''), 'success');
            return true;
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) {
              const is409 = Number(err?.status) === 409;
              this.toast(is409 ? (err.message || 'Related Pins crawl is already queued for the selected pin(s).') : ('Related Pins launch failed: ' + err.message), is409 ? 'warning' : 'error');
            }
            return false;
          } finally {
            this.isSubmittingHunt = false;
          }
        },

        _isDocumentHidden() {
          return typeof document !== 'undefined' && Boolean(document.hidden);
        },

        _nextPollDelayMs() {
          const schedule = [2500, 5000, 10000];
          const step = Math.max(0, Math.min(schedule.length - 1, Number(this._pollBackoffStep) || 0));
          return schedule[step];
        },

        _detachPollVisibilityListener() {
          if (this._pollVisibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', this._pollVisibilityHandler);
          }
          this._pollVisibilityHandler = null;
        },

        _ensurePollVisibilityListener() {
          if (this._pollVisibilityHandler || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
          this._pollVisibilityHandler = () => {
            this._onPollVisibilityChange();
          };
          document.addEventListener('visibilitychange', this._pollVisibilityHandler);
        },

        _buildRunProgressFingerprint(run) {
          if (!run || typeof run !== 'object') return '';
          return [
            String(run.status ?? ''),
            String(run.progress_stage ?? ''),
            String(run.progress_pct ?? ''),
            String(run.shards_completed ?? '')
          ].join('|');
        },

        _abortPollController() {
          const ctrl = this._pollAbortController;
          this._pollAbortController = null;
          if (ctrl && typeof ctrl.abort === 'function') {
            try { ctrl.abort(); } catch (_) {}
          }
        },

        _scheduleNextPoll(runId, epoch, advanceStep = true) {
          const curEpoch = Number(this._pollEpoch) || 0;
          if (epoch !== curEpoch || !this.isPollingRun || this._pollTargetRunId !== runId) return;
          if (this._isDocumentHidden()) {
            this._pollPausedByVisibility = true;
            return;
          }
          if (this.pollTimerId !== null) {
            clearTimeout(this.pollTimerId);
            this.pollTimerId = null;
          }
          const delayMs = this._nextPollDelayMs();
          if (advanceStep) {
            this._pollBackoffStep = Math.min(2, (Number(this._pollBackoffStep) || 0) + 1);
          }
          this.pollTimerId = setTimeout(() => {
            if (epoch !== (Number(this._pollEpoch) || 0) || !this.isPollingRun || this._pollTargetRunId !== runId) return;
            this.pollTimerId = null;
            this.pollRunOnce(runId, epoch);
          }, delayMs);
        },

        _onPollVisibilityChange() {
          if (!this.isPollingRun || !this._pollTargetRunId) {
            this._detachPollVisibilityListener();
            return;
          }
          if (this._isDocumentHidden()) {
            if (this.pollTimerId !== null) {
              clearTimeout(this.pollTimerId);
              this.pollTimerId = null;
            }
            this._pollPausedByVisibility = true;
            return;
          }
          this._pollPausedByVisibility = false;
          this._pollBackoffStep = 0;
          if (!this._pollInFlight && this.pollTimerId === null) {
            this.pollRunOnce(this._pollTargetRunId, Number(this._pollEpoch) || 0);
          }
        },

        stopPollingRun() {
          this._pollEpoch = (Number(this._pollEpoch) || 0) + 1;
          this._abortPollController();
          if (this.pollTimerId !== null) {
            clearTimeout(this.pollTimerId);
            this.pollTimerId = null;
          }
          this._detachPollVisibilityListener();
          this.isPollingRun = false;
          this._pollInFlight = false;
          this._pollTargetRunId = null;
          this._pollBackoffStep = 0;
          this._pollProgressFingerprint = null;
          this._pollPausedByVisibility = false;
        },

        startPollingRun(runId) {
          const id = Number(runId);
          if (!Number.isInteger(id) || id <= 0) return;
          this.stopPollingRun();
          const epoch = this._pollEpoch;
          this.isPollingRun = true;
          this._pollTargetRunId = id;
          this._pollBackoffStep = 0;
          this._pollProgressFingerprint = Number(this.activeRun?.id) === id
            ? this._buildRunProgressFingerprint(this.activeRun)
            : null;
          this._pollPausedByVisibility = false;
          this._ensurePollVisibilityListener();
          if (this._isDocumentHidden()) {
            this._pollPausedByVisibility = true;
            return;
          }
          this.pollRunOnce(id, epoch);
        },

        async pollRunOnce(runId, expectedEpoch = null) {
          const curEpoch = Number(this._pollEpoch) || 0;
          if (this._pollEpoch === undefined) this._pollEpoch = curEpoch;
          const epoch = expectedEpoch !== null ? expectedEpoch : curEpoch;
          if (!this.isPollingRun || this._pollTargetRunId !== runId || epoch !== this._pollEpoch || this._pollInFlight) return;
          this._ensurePollVisibilityListener();
          if (this._isDocumentHidden()) {
            if (this.pollTimerId !== null) {
              clearTimeout(this.pollTimerId);
              this.pollTimerId = null;
            }
            this._pollPausedByVisibility = true;
            return;
          }
          this._pollPausedByVisibility = false;
          this._pollInFlight = true;
          this._abortPollController();
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._pollAbortController = controller;
          const isStale = () => epoch !== this._pollEpoch || !this.isPollingRun || this._pollTargetRunId !== runId;
          let keepPolling = false;
          let completedRun = false;
          try {
            const { data } = await this.apiJson(
              '/api/newborn/runs/' + encodeURIComponent(runId) + '?lite=1',
              controller ? { signal: controller.signal } : {}
            );
            if (isStale()) return;
            const run = data?.run || null;
            if (run) {
              const nextFp = this._buildRunProgressFingerprint(run);
              const prevFp = this._pollProgressFingerprint;
              this.activeRun = { ...(this.activeRun || {}), ...run };
              if (this.isRunActiveStatus(run.status)) {
                if (prevFp !== null && nextFp !== prevFp) {
                  this._pollBackoffStep = 0;
                }
                this._pollProgressFingerprint = nextFp;
                keepPolling = true;
              } else {
                completedRun = true;
                this.stopPollingRun();
                this.showRunCompleteBanner = true;
                await Promise.all([this.loadOverviewAndRuns(), this.loadCandidates(false)]);
              }
            }
          } catch (err) {
            if (isStale()) return;
            if (err?.name === 'AbortError' || err?.aborted) {
              if (!controller || !controller.signal.aborted) this.stopPollingRun();
            } else if (err?.status === 404) {
              this.stopPollingRun();
            } else {
              keepPolling = true;
            }
          } finally {
            if (this._pollAbortController === controller) this._pollAbortController = null;
            if (epoch === this._pollEpoch) {
              this._pollInFlight = false;
              if (keepPolling && this.isPollingRun && this._pollTargetRunId === runId) {
                this._scheduleNextPoll(runId, epoch, true);
              } else if (!keepPolling && !completedRun && this.isPollingRun && this._pollTargetRunId === runId) {
                this.stopPollingRun();
              }
            }
          }
        },

        async cancelActiveRun() {
          if (!this.activeRun?.id || this.cancellingRun) return;
          const runId = Number(this.activeRun.id);
          if (this.isPollingRun && this._pollTargetRunId === runId) {
            this._pollBackoffStep = 0;
          }
          this.cancellingRun = true;
          try {
            const { data } = await this.apiJson('/api/newborn/runs/' + encodeURIComponent(runId) + '/cancel', {
              method: 'POST',
              body: JSON.stringify({})
            });
            if (Number(this.activeRun?.id) === runId) {
              if (data?.run) {
                this.activeRun = { ...this.activeRun, ...data.run };
              } else if (data?.status || data?.cancel_requested_at) {
                this.activeRun = {
                  ...this.activeRun,
                  ...(data.status ? { status: data.status } : {}),
                  ...(data.cancel_requested_at ? { cancel_requested_at: data.cancel_requested_at } : {})
                };
              }
              if (!this.isRunActiveStatus(this.activeRun?.status)) {
                this.stopPollingRun();
                this.showRunCompleteBanner = true;
                await this.loadOverviewAndRuns();
              } else if (this.isPollingRun && this._pollTargetRunId === runId) {
                this._pollBackoffStep = 0;
                if (this.pollTimerId !== null && !this._isDocumentHidden()) {
                  this._scheduleNextPoll(runId, Number(this._pollEpoch) || 0, false);
                }
              }
            }
            this.toast('Cancellation requested for Hunt #' + runId, 'info');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Cancel failed: ' + err.message, 'error');
          } finally {
            this.cancellingRun = false;
          }
        },
${getNewbornClientRunsJs()}
  `;
}
