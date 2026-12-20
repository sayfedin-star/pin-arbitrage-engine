/**
 * Keywords Client App — Fleet Dispatch & Single-Keyword Rescan
 * Composed into `getKeywordsClientIntakeMembers()` so bare-VM & `client-assets.mjs` require zero edits.
 */
export function getKeywordsClientIntakeFleetMembers() {
  return `        async rescanActiveKeyword(force = true) {
          if (!this.selectedKeyword?.id) return;
          await this.rescanKeyword(this.selectedKeyword.id, force);
        },

        async rescanKeyword(id, force = true) {
          if (!id || this.syncingKeywordId === id) return;
          this.syncingKeywordId = id;
          const kwObj = this.keywords.find(k => k.id === id) || this.selectedKeyword;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/sync'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                keyword_id: id,
                keyword: kwObj?.keyword || '',
                force: Boolean(force),
                execution_mode: this.appSettings?.execution_mode || 'fleet'
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet sync is unavailable because GitHub automation credentials are not configured on the server.', 'error');
              return;
            }
            if (!res.ok && res.status !== 202) {
              throw new Error(data.error || data.message || ('HTTP ' + res.status));
            }
            if (res.status === 202 || data?.queued || data?.dispatched || data?.execution_mode === 'fleet') {
              this.showToast('Background fleet sync queued for "' + this.decodeText(kwObj?.keyword || 'keyword') + '".', 'success');
            } else {
              this.showToast('Sync completed.', 'success');
            }
            await this.fetchKeywords(true);
            if (this.viewModeLevel === 'serp_studio' && this.selectedKeyword?.id === id) {
              await this.selectKeyword(this.selectedKeyword, false);
            }
          } catch (err) {
            this.showToast('Sync failed: ' + err.message, 'error');
          } finally {
            this.syncingKeywordId = null;
          }
        },

        openFleetDispatchModal(target = null) {
          let kwObj = null;
          if (typeof target === 'object' && target !== null) {
            kwObj = target;
          } else if (typeof target === 'string' && target) {
            kwObj = this.keywords.find(k => String(k.keyword || '').toLowerCase() === target.toLowerCase()) || { keyword: target };
          } else if (this.viewModeLevel === 'serp_studio') {
            kwObj = this.selectedKeyword;
          }
          if (!kwObj && this.effectiveDashboardTotalCount === 0) {
            this.showToast('Add at least one keyword before dispatching a fleet sync.', 'info');
            return;
          }
          this.fleetDispatchTargetKeyword = kwObj?.keyword || '';
          this.fleetDispatchHarvestSerp = true;
          const rawPins = Number(kwObj?.target_pin_count || this.appSettings?.default_serp_top_n || 25);
          this.fleetDispatchMaxPins = Math.min(50, Math.max(5, Number.isFinite(rawPins) ? rawPins : 25));
          this.isFleetDispatchModalOpen = true;
        },

        onFleetTargetKeywordChange() {
          const fallbackTopN = Math.min(50, Math.max(5, Number(this.appSettings?.default_serp_top_n || 25)));
          if (!this.fleetDispatchTargetKeyword) {
            this.fleetDispatchMaxPins = fallbackTopN;
            return;
          }
          const kw = this.keywords.find(k => String(k.keyword || '').toLowerCase() === this.fleetDispatchTargetKeyword.toLowerCase());
          const rawPins = Number(kw?.target_pin_count || fallbackTopN);
          this.fleetDispatchMaxPins = Math.min(50, Math.max(5, Number.isFinite(rawPins) ? rawPins : fallbackTopN));
        },

        async executeFleetDispatch() {
          this.isWorkflowDispatching = true;
          this.isFleetDispatchModalOpen = false;
          this.showToast('Dispatching background fleet sync...', 'info');
          try {
            const targetKw = this.fleetDispatchTargetKeyword || '';
            const rawPins = Number(this.fleetDispatchMaxPins || this.selectedKeyword?.target_pin_count || this.appSettings?.default_serp_top_n || 25);
            const targetPins = String(Math.min(50, Math.max(5, Number.isFinite(rawPins) ? rawPins : 25)));
            const scopedFolderId = (!targetKw && this.activeFolderId) ? String(this.activeFolderId) : '';
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/dispatch-workflow'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                target_keyword: targetKw,
                keyword: targetKw,
                ...(scopedFolderId ? { folder_id: scopedFolderId } : {}),
                max_serp_pins: targetPins,
                enable_serp_harvest: this.fleetDispatchHarvestSerp ? 'true' : 'false'
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet dispatch is unavailable because GitHub automation credentials are not configured on the server.', 'error');
              return;
            }
            if (res.ok && data?.success) {
              const msg = data.execution_mode === 'direct'
                ? 'Direct SERP sync completed.'
                : 'Background fleet sync dispatched.';
              this.showToast(msg, 'success');
            } else {
              this.showToast('Dispatch note: ' + (data.message || data.error || 'Background fleet dispatch unavailable'), 'error');
            }
          } catch (err) {
            this.showToast('Fleet dispatch failed: ' + err.message, 'error');
          } finally {
            this.isWorkflowDispatching = false;
          }
        }`;
}
