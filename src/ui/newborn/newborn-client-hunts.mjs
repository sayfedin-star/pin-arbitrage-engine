/**
 * src/ui/newborn/newborn-client-hunts.mjs
 *
 * Unified Basket & Omnibar hunt execution (`discover`, `cluster/hunt`, per-pin Related Pins crawl),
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
          }
        },

        async launchClusterHunt(overrideList = null) {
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
          }
        },

        async scrollRelatedPins(pinIds = []) {
          const ids = Array.from(new Set((Array.isArray(pinIds) ? pinIds : [pinIds]).map((x) => String(x || '').trim()).filter(Boolean)));
          if (ids.length === 0) return;
          this.isSubmittingHunt = true;
          try {
            const targetPins = Number(this.huntPaths.related.target_pins || 300);
            const maxPages = Math.max(5, Math.min(80, Math.ceil(targetPins / 24)));
            let launched = 0;
            for (const pid of ids.slice(0, 10)) {
              await this.apiJson('/api/pins/' + encodeURIComponent(pid) + '/related-pins/crawl', {
                method: 'POST',
                body: JSON.stringify({
                  max_pages: maxPages,
                  folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
                })
              });
              launched++;
            }
            await this.loadOverviewAndRuns();
            this.toast('Launched Related Pins extraction for ' + launched + ' seed pin(s)', 'success');
          } catch (err) {
            this.toast('Related Pins launch failed: ' + err.message, 'error');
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
            const ovQs = params.toString() ? ('?' + params.toString()) : '';
            const size = (this.runsPageSize === 10 || this.runsPageSize === 25 || this.runsPageSize === 50) ? this.runsPageSize : 10;
            const page = Math.max(1, Math.floor(Number(this.runsPage) || 1));
            params.set('limit', String(size));
            params.set('offset', String((page - 1) * size));
            const [ovRes, runsRes] = await Promise.all([
              this.apiJson('/api/newborn/overview' + ovQs).catch(() => null),
              this.apiJson('/api/newborn/runs?' + params.toString()).catch(() => null)
            ]);
            if (ovRes?.data) this.overview = ovRes.data;
            if (runsRes?.data && Array.isArray(runsRes.data.runs)) {
              this.runs = runsRes.data.runs;
              this.runsTotal = Number(runsRes.data.total ?? this.runs.length);
              this.runsLoaded = true;
            }
          } catch (_) {}
        },

        async loadRunsPage(resetPage = false) {
          if (resetPage === true) this.runsPage = 1;
          try {
            const params = new URLSearchParams();
            if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
            const size = (this.runsPageSize === 10 || this.runsPageSize === 25 || this.runsPageSize === 50) ? this.runsPageSize : 10;
            const page = Math.max(1, Math.min(this.getRunsTotalPages(), Math.floor(Number(this.runsPage) || 1)));
            this.runsPage = page;
            params.set('limit', String(size));
            params.set('offset', String((page - 1) * size));
            const { data } = await this.apiJson('/api/newborn/runs?' + params.toString(), {
              signal: this._nextAbortSignal('runs')
            });
            if (data && Array.isArray(data.runs)) {
              this.runs = data.runs;
              this.runsTotal = Number(data.total ?? this.runs.length);
              this.runsLoaded = true;
            }
          } catch (err) {
            if (err && err.name !== 'AbortError') {
              this.toast('Failed to load past hunts: ' + err.message, 'error');
            }
          }
        },

        getRunsTotalPages() {
          const size = Math.max(1, Number(this.runsPageSize) || 10);
          return Math.max(1, Math.ceil((Number(this.runsTotal) || this.runs.length || 0) / size));
        },

        getSafeRunsPage() {
          return Math.max(1, Math.min(this.getRunsTotalPages(), Math.floor(Number(this.runsPage) || 1)));
        },

        getRunsPageRangeText() {
          const total = Number(this.runsTotal ?? this.runs.length ?? 0);
          const size = Math.max(1, Number(this.runsPageSize) || 10);
          const page = this.getSafeRunsPage();
          if (total === 0) return 'Showing 0 of 0';
          const start = (page - 1) * size + 1;
          const end = Math.min(total, start + this.runs.length - 1);
          return 'Showing ' + start + '–' + Math.max(start, end) + ' of ' + total;
        },

        setRunsPage(nextPage) {
          const next = Math.max(1, Math.min(this.getRunsTotalPages(), Math.floor(Number(nextPage) || 1)));
          if (next === this.runsPage) return;
          this.runsPage = next;
          this.loadRunsPage(false);
        },

        prevRunsPage() {
          if (this.getSafeRunsPage() <= 1) return;
          this.setRunsPage(this.getSafeRunsPage() - 1);
        },

        nextRunsPage() {
          if (this.getSafeRunsPage() >= this.getRunsTotalPages()) return;
          this.setRunsPage(this.getSafeRunsPage() + 1);
        },

        setRunsPageSize(nextSize) {
          const n = Number(nextSize);
          this.runsPageSize = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.loadRunsPage(true);
        },

        async selectPastRun(run) {
          if (!run?.id) return;
          this.activeRunId = Number(run.id);
          this.activeRun = run;
          this.activeView = 'results';
          this.selectedPinIds = [];
          await this.loadCandidates(true);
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
