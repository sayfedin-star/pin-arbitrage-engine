/**
 * src/ui/newborn/newborn-client-hunts.mjs
 *
 * Unified Launch Dock execution (`discover`, `cluster/hunt`, `snowball`, `auto-run`, `fleet-dispatch`),
 * HTTP 202 live run polling, and Tab 4 Past Hunts CRUD.
 */

export function getNewbornClientHuntsJs() {
  return `
        buildSurfaceOverrides() {
          const includeGuestOnly = Boolean(this.workspaceSettingsLoaded || this.guestOnlyOverrideTouched);
          return {
            ...(includeGuestOnly ? { guest_only_discovery: Boolean(this.guestOnlyDiscovery) } : {}),
            enable_related_pins: Boolean(this.relatedAutoTriggerEnabled || this.huntPaths.related.enabled),
            paths: {
              search: { enabled: Boolean(this.huntPaths.search.enabled), target_pins: Number(this.huntPaths.search.target_pins || 500) },
              boards: {
                enabled: Boolean(this.huntPaths.boards.enabled),
                max_boards: Number(this.huntPaths.boards.max_boards || 10),
                target_pins_per_board: Number(this.huntPaths.boards.target_pins_per_board || 100)
              },
              idea_page: { enabled: Boolean(this.huntPaths.idea_page.enabled), target_pins: Number(this.huntPaths.idea_page.target_pins || 250) },
              home_feed: { enabled: Boolean(this.huntPaths.home_feed.enabled), target_pins: Number(this.huntPaths.home_feed.target_pins || 250) },
              related: { enabled: Boolean(this.huntPaths.related.enabled), target_pins: Number(this.huntPaths.related.target_pins || 300) }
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

        async launchUnifiedDockHunt() {
          if (this.clusterBasket.length > 0) {
            await this.launchClusterHunt(this.clusterBasket);
            return;
          }
          await this.runFocusedHunt(this.huntInput);
        },

        async runFocusedHunt(explicitSeed = null) {
          const rawSeed = String(explicitSeed != null ? explicitSeed : this.huntInput || '').trim();
          const hasSurface = this.huntPaths.search.enabled || this.huntPaths.boards.enabled || this.huntPaths.idea_page.enabled || this.huntPaths.home_feed.enabled;
          if (!hasSurface) {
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
            const { data } = await this.apiJson('/api/newborn/discover', {
              method: 'POST',
              body: JSON.stringify(payload)
            });
            this._attachLaunchedRun(data, 'Discovery hunt queued for "' + rawSeed + '"');
            await this.loadOverviewAndRuns();
            this.toast('Discovery Hunt #' + (data?.run_id || data?.run?.id || '') + ' launched', 'success');
          } catch (err) {
            this.toast('Launch failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingHunt = false;
            this.refreshIcons();
          }
        },

        async launchClusterHunt(overrideList = null) {
          const src = Array.isArray(overrideList) ? overrideList : this.selectedClusterKeywords;
          const picked = Array.from(new Set(src.map((k) => String(k || '').trim()).filter(Boolean)));
          if (picked.length === 0) {
            this.toast('Select at least one keyword first.', 'warning');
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
            const { data } = await this.apiJson('/api/newborn/cluster/hunt', {
              method: 'POST',
              body: JSON.stringify(payload)
            });
            this._attachLaunchedRun(data, 'Cluster hunt queued for ' + picked.length + ' keywords');
            await this.loadOverviewAndRuns();
            this.toast('Cluster Hunt launched for ' + picked.length + ' keywords', 'success');
          } catch (err) {
            this.toast('Cluster hunt failed: ' + err.message, 'error');
          } finally {
            this.isLaunchingClusterHunt = false;
            this.refreshIcons();
          }
        },

        async scrollRelatedPins(pinIds = []) {
          const ids = Array.from(new Set((Array.isArray(pinIds) ? pinIds : [pinIds]).map((x) => String(x || '').trim()).filter(Boolean)));
          if (ids.length === 0) return;
          this.isSubmittingHunt = true;
          try {
            const includeGuestOnly = Boolean(this.workspaceSettingsLoaded || this.guestOnlyOverrideTouched);
            const { data } = await this.apiJson('/api/newborn/snowball', {
              method: 'POST',
              body: JSON.stringify({
                seed_pin_ids: ids,
                target_pins: Number(this.huntPaths.related.target_pins || 300),
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined,
                enable_related_pins: true,
                ...(includeGuestOnly ? { guest_only_discovery: Boolean(this.guestOnlyDiscovery) } : {})
              })
            });
            this._attachLaunchedRun(data, 'Related Pins snowball queued for ' + ids.length + ' seed pin(s)');
            await this.loadOverviewAndRuns();
            this.toast('Related Pins snowball launched', 'success');
          } catch (err) {
            this.toast('Snowball launch failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingHunt = false;
            this.refreshIcons();
          }
        },

        async runAutoCycleNow() {
          if (this.isSubmittingHunt) return;
          this.isSubmittingHunt = true;
          try {
            const seeds = this.clusterBasket.length > 0
              ? this.clusterBasket
              : (this.huntInput.trim() ? [this.huntInput.trim()] : []);
            const { data } = await this.apiJson('/api/newborn/auto-run', {
              method: 'POST',
              body: JSON.stringify({
                force: true,
                seed_queries: seeds,
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined,
                ...this.buildSurfaceOverrides()
              })
            });
            this._attachLaunchedRun(data, 'Auto-run cycle queued');
            await this.loadOverviewAndRuns();
            this.toast('Auto-run cycle dispatched', 'success');
          } catch (err) {
            this.toast('Auto-run failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingHunt = false;
            this.refreshIcons();
          }
        },

        async dispatchFleetWorkflow() {
          if (this.isSubmittingHunt) return;
          this.isSubmittingHunt = true;
          try {
            const { data } = await this.apiJson('/api/newborn/fleet-dispatch', {
              method: 'POST',
              body: JSON.stringify({
                mode: 'auto_cycle',
                query: String(this.huntInput || '').trim(),
                cluster_id: this.activeCluster?.id || undefined,
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
              })
            });
            this.toast('Fleet workflow dispatched (' + (data?.workflow || 'newborn-hunter.yml') + ')', 'success');
          } catch (err) {
            this.toast('Fleet dispatch failed: ' + err.message, 'error');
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
          } catch (_) {
            keepPolling = true;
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
            this.toast('Cancel failed: ' + err.message, 'error');
          } finally {
            this.cancellingRun = false;
          }
        },

        async loadOverviewAndRuns() {
          try {
            const params = new URLSearchParams();
            if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
            const qs = params.toString() ? ('?' + params.toString()) : '';
            const [ovRes, runsRes] = await Promise.all([
              this.apiJson('/api/newborn/overview' + qs).catch(() => null),
              this.apiJson('/api/newborn/runs' + (qs ? (qs + '&limit=40') : '?limit=40')).catch(() => null)
            ]);
            if (ovRes?.data) this.overview = ovRes.data;
            if (runsRes?.data && Array.isArray(runsRes.data.runs)) this.runs = runsRes.data.runs;
          } catch (_) {}
        },

        async selectPastRun(run) {
          if (!run?.id) return;
          this.activeRunId = Number(run.id);
          this.activeRun = run;
          this.activeView = 'results';
          this.selectedPinIds = [];
          await this.loadCandidates(true);
          this.refreshIcons();
        },

        async openRunDetails(runId) {
          if (!runId) return;
          this.runDetailsModalOpen = true;
          this.isLoadingRunDetails = true;
          this.runDetailsData = null;
          try {
            const { data } = await this.apiJson('/api/newborn/runs/' + encodeURIComponent(runId));
            this.runDetailsData = data?.run || null;
          } catch (err) {
            this.toast('Could not load run details: ' + err.message, 'error');
          } finally {
            this.isLoadingRunDetails = false;
            this.refreshIcons();
          }
        },

        async clearRunScope() {
          this.activeRunId = null;
          this.selectedPinIds = [];
          await this.loadCandidates(true);
        },

        failedOrEmptyRunsCount() {
          return (this.runs || []).filter((r) => {
            if (!r || this.isRunActiveStatus(r.status)) return false;
            const st = String(r.status || '').toLowerCase();
            if (st === 'failed' || st === 'cancelled' || st === 'error') return true;
            const funnel = this.getRunFunnel(r);
            return Number(funnel?.verifiedWinners || 0) === 0 && Number(r.candidates_qualified || 0) === 0;
          }).length;
        },

        isRunSelected(runId) {
          return this.selectedRunIds.includes(Number(runId));
        },

        toggleRunSelection(runId) {
          const id = Number(runId);
          if (this.selectedRunIds.includes(id)) {
            this.selectedRunIds = this.selectedRunIds.filter((x) => x !== id);
          } else {
            this.selectedRunIds = [...this.selectedRunIds, id];
          }
        },

        areAllVisibleRunsSelected() {
          const deletable = (this.runs || []).filter((r) => r && r.id && !this.isRunActiveStatus(r.status)).map((r) => Number(r.id));
          return deletable.length > 0 && deletable.every((id) => this.selectedRunIds.includes(id));
        },

        toggleSelectAllRuns() {
          const deletable = (this.runs || []).filter((r) => r && r.id && !this.isRunActiveStatus(r.status)).map((r) => Number(r.id));
          this.selectedRunIds = this.areAllVisibleRunsSelected() ? [] : deletable;
        },

        async deletePastRun(run) {
          if (!run?.id || this.deletingRunId) return;
          const ok = await this.confirmAction({
            title: 'Delete Past Hunt',
            message: 'Delete Hunt #' + run.id + ' and any unpromoted pins exclusive to this run?',
            confirmLabel: 'Delete Hunt',
            cancelLabel: 'Cancel',
            destructive: true
          });
          if (!ok) return;
          this.deletingRunId = Number(run.id);
          try {
            await this.apiJson('/api/newborn/runs/' + encodeURIComponent(run.id), { method: 'DELETE' });
            this.selectedRunIds = this.selectedRunIds.filter((x) => x !== Number(run.id));
            if (this.activeRunId === Number(run.id)) this.activeRunId = null;
            await Promise.all([this.loadOverviewAndRuns(), this.loadCandidates(false)]);
            this.toast('Deleted Hunt #' + run.id, 'success');
          } catch (err) {
            this.toast('Delete failed: ' + err.message, 'error');
          } finally {
            this.deletingRunId = null;
          }
        },

        async deleteSelectedRuns() {
          if (this.selectedRunIds.length === 0 || this.isBulkDeletingRuns) return;
          const ok = await this.confirmAction({
            title: 'Delete Selected Hunts',
            message: 'Delete ' + this.selectedRunIds.length + ' selected past hunts?',
            confirmLabel: 'Delete Selected',
            cancelLabel: 'Cancel',
            destructive: true
          });
          if (!ok) return;
          this.isBulkDeletingRuns = true;
          try {
            await this.apiJson('/api/newborn/runs', {
              method: 'DELETE',
              body: JSON.stringify({ run_ids: this.selectedRunIds })
            });
            this.selectedRunIds = [];
            await Promise.all([this.loadOverviewAndRuns(), this.loadCandidates(false)]);
            this.toast('Deleted selected hunts', 'success');
          } catch (err) {
            this.toast('Bulk delete failed: ' + err.message, 'error');
          } finally {
            this.isBulkDeletingRuns = false;
          }
        },

        async clearFailedAndEmptyRuns() {
          if (this.isClearingRuns) return;
          const ok = await this.confirmAction({
            title: 'Clear Failed & Empty Hunts',
            message: 'Remove all failed, cancelled, and zero-result hunts from this workspace?',
            confirmLabel: 'Clear Hunts',
            cancelLabel: 'Cancel',
            destructive: true
          });
          if (!ok) return;
          this.isClearingRuns = true;
          try {
            await this.apiJson('/api/newborn/runs', {
              method: 'DELETE',
              body: JSON.stringify({ folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined })
            });
            await this.loadOverviewAndRuns();
            this.toast('Cleared failed and empty hunts', 'success');
          } catch (err) {
            this.toast('Clear failed: ' + err.message, 'error');
          } finally {
            this.isClearingRuns = false;
          }
        },
  `;
}
