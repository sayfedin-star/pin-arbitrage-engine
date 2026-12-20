/**
 * src/ui/newborn/newborn-client-runs.mjs
 *
 * Tab 4 Past Hunts loading, numbered pagination, run selection/details,
 * and bulk/single delete/clear actions for Discovery Studio.
 */

export function getNewbornClientRunsJs() {
  return `
        async loadOverviewAndRuns(_steppedBack = false) {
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
              const total = Number(runsRes.data.total ?? runsRes.data.runs.length);
              const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
                ? this.paeStepBackIfEmptyPage({ itemsLength: runsRes.data.runs.length, total, page, pageSize: size })
                : null;
              if (step?.shouldRetry) { this.runsPage = step.nextPage; return await this.loadOverviewAndRuns(true); }
              this.runs = runsRes.data.runs;
              this.runsTotal = total;
              this.runsLoaded = true;
            }
          } catch (_) {}
        },

        async loadRunsPage(resetPage = false, _steppedBack = false) {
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
              const total = Number(data.total ?? data.runs.length);
              const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
                ? this.paeStepBackIfEmptyPage({ itemsLength: data.runs.length, total, page, pageSize: size })
                : null;
              if (step?.shouldRetry) { this.runsPage = step.nextPage; return await this.loadRunsPage(false, true); }
              this.runs = data.runs;
              this.runsTotal = total;
              this.runsLoaded = true;
            }
          } catch (err) {
            if (err && err.name !== 'AbortError' && !err.aborted) {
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
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Could not load run details: ' + err.message, 'error');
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
          if (!run?.id || this.deletingRunId || this.isRunActiveStatus(run.status)) return;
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
            if (this.activeRunId === Number(run.id)) { this.activeRunId = null; this.activeRun = null; }
            await Promise.all([this.loadOverviewAndRuns(), this.loadCandidates(false)]);
            this.toast('Deleted Hunt #' + run.id, 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Delete failed: ' + err.message, 'error');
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
            const targetIds = this.selectedRunIds.map((x) => Number(x));
            const { data } = await this.apiJson('/api/newborn/runs', {
              method: 'DELETE',
              body: JSON.stringify({ run_ids: this.selectedRunIds })
            });
            const deletedIds = new Set([...targetIds, ...(Array.isArray(data?.deleted_run_ids) ? data.deleted_run_ids.map((x) => Number(x)) : [])]);
            this.selectedRunIds = [];
            if (this.activeRunId && deletedIds.has(Number(this.activeRunId))) {
              this.activeRunId = null;
              this.activeRun = null;
            }
            await Promise.all([this.loadOverviewAndRuns(), this.loadCandidates(false)]);
            this.toast('Deleted selected hunts', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Bulk delete failed: ' + err.message, 'error');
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
            const { data } = await this.apiJson('/api/newborn/runs', {
              method: 'DELETE',
              body: JSON.stringify({ folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined })
            });
            const deletedIds = new Set(Array.isArray(data?.deleted_run_ids) ? data.deleted_run_ids.map((x) => Number(x)) : []);
            if (deletedIds.size === 0) {
              for (const r of (this.runs || [])) {
                if (!r || this.isRunActiveStatus(r.status)) continue;
                const st = String(r.status || '').toLowerCase();
                const funnel = this.getRunFunnel(r);
                if (st === 'failed' || st === 'cancelled' || st === 'error' || (Number(funnel?.verifiedWinners || 0) === 0 && Number(r.candidates_qualified || 0) === 0)) {
                  deletedIds.add(Number(r.id));
                }
              }
            }
            if (deletedIds.size > 0) {
              this.selectedRunIds = this.selectedRunIds.filter((x) => !deletedIds.has(Number(x)));
              if (this.activeRunId && deletedIds.has(Number(this.activeRunId))) {
                this.activeRunId = null;
                this.activeRun = null;
              }
            }
            await Promise.all([this.loadOverviewAndRuns(), this.loadCandidates(false)]);
            this.toast('Cleared failed and empty hunts', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Clear failed: ' + err.message, 'error');
          } finally {
            this.isClearingRuns = false;
          }
        },
  `;
}
