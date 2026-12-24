/**
 * src/ui/newborn/newborn-client-hunts.mjs
 *
 * Unified Basket & Omnibar hunt execution (`discover`, `cluster/hunt`, per-pin Related Pins crawl),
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
            await this.scrollRelatedPins([pinId]);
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
          if (this.isSubmittingHunt) return;
          const ids = Array.from(new Set((Array.isArray(pinIds) ? pinIds : [pinIds]).map((x) => String(x || '').trim()).filter(Boolean)));
          if (ids.length === 0) return;
          if (ids.length > 10) {
            this.toast('Related Pins crawls up to 10 seed pins at once (' + ids.length + ' selected; launching first 10).', 'warning');
          }
          this.isSubmittingHunt = true;
          try {
            let launched = 0;
            for (const pid of ids.slice(0, 10)) {
              await this.apiJson('/api/pins/' + encodeURIComponent(pid) + '/related-pins/crawl', {
                method: 'POST',
                body: JSON.stringify({
                  ...(this.scopedFolderId ? { folder_id: Number(this.scopedFolderId) } : {})
                })
              });
              launched++;
            }
            await this.loadOverviewAndRuns();
            this.toast('Launched Related Pins extraction for ' + launched + ' seed pin(s)', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Related Pins launch failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingHunt = false;
          }
        },

        stopPollingRun() {
          if (this.pollTimerId !== null) {
            clearTimeout(this.pollTimerId);
            this.pollTimerId = null;
          }
          this.isPollingRun = false;
          this._pollTargetRunId = null;
        },

        startPollingRun(runId) {
          const id = Number(runId);
          if (!Number.isInteger(id) || id <= 0) return;
          this.stopPollingRun();
          this.isPollingRun = true;
          this._pollTargetRunId = id;
          this.pollRunOnce(id);
        },

        async pollRunOnce(runId) {
          if (!this.isPollingRun || this._pollTargetRunId !== runId || this._pollInFlight) return;
          this._pollInFlight = true;
          let keepPolling = false;
          try {
            const { data } = await this.apiJson('/api/newborn/runs/' + encodeURIComponent(runId) + '?lite=1');
            const run = data?.run || null;
            if (run) {
              this.activeRun = { ...(this.activeRun || {}), ...run };
              if (this.isRunActiveStatus(run.status)) {
                keepPolling = true;
              } else {
                this.stopPollingRun();
                this.showRunCompleteBanner = true;
                await Promise.all([this.loadOverviewAndRuns(), this.loadCandidates(false)]);
              }
            }
          } catch (err) {
            if (err?.name === 'AbortError' || err?.aborted || err?.status === 404) {
              this.stopPollingRun();
            } else {
              keepPolling = true;
            }
          } finally {
            this._pollInFlight = false;
            if (keepPolling && this.isPollingRun && this._pollTargetRunId === runId) {
              this.pollTimerId = setTimeout(() => this.pollRunOnce(runId), 2500);
            }
          }
        },

        async cancelActiveRun() {
          if (!this.activeRun?.id || this.cancellingRun) return;
          const runId = Number(this.activeRun.id);
          this.cancellingRun = true;
          try {
            const { data } = await this.apiJson('/api/newborn/runs/' + encodeURIComponent(runId) + '/cancel', {
              method: 'POST',
              body: JSON.stringify({})
            });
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
