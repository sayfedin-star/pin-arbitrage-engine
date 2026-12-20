/**
 * Campaign Folders Client Mixin — Smart Bulk Pin Pruning (< 120 LOC)
 * Imported & concatenated inside `getFoldersClientSettingsMembers()`.
 */
export function getFoldersClientPruneMembers() {
  return `        pruningLoading: false,
        prunePreviewResult: null,
        pruneKeywords: [],
        pruneKeywordsLoaded: false,
        pruneKeywordsLoading: false,
        pruneKeywordsTotal: 0,
        pruneKeywordsHasMore: false,
        _pruneKeywordsFolderId: null,
        pruneForm: {
          scope: 'displaced',
          min_days_tracked: 3,
          max_daily_save_velocity: 0,
          min_pin_age_days: 30,
          keyword_ids: []
        },

        ensureCampaignKeywordOptionsLoaded() {
          if (!this.activeFolderId) return;
          this.loadPruneKeywords(false).catch(() => {});
        },

        async loadPruneKeywords(forceRefresh = false) {
          if (!this.activeFolderId) return;
          const fid = String(this.activeFolderId);
          if (!forceRefresh && this.pruneKeywordsLoaded && this._pruneKeywordsFolderId === fid) return;
          if (this.pruneKeywordsLoading) return;
          this.pruneKeywordsLoading = true;
          try {
            const collected = [];
            const seenIds = new Set();
            let page = 1;
            let total = 0;
            let hasMore = false;
            const maxPages = 20;
            while (page <= maxPages) {
              const qs = (page > 1 ? ('&page=' + page + '&limit=500') : '') + (forceRefresh ? '&refresh=true' : '');
              const res = await this._apiJson('/api/folders/' + encodeURIComponent(fid) + '/keywords?fields=slim' + qs);
              if (!res.ok || String(this.activeFolderId) !== fid) break;
              const batch = Array.isArray(res.data?.keywords) ? res.data.keywords : [];
              for (const item of batch) {
                const key = item?.id != null ? String(item.id) : String(item?.keyword || '').toLowerCase();
                if (!key || seenIds.has(key)) continue;
                seenIds.add(key);
                collected.push(item);
              }
              total = Math.max(collected.length, Number(res.data?.total ?? res.data?.pagination?.total ?? collected.length));
              hasMore = Boolean(res.data?.has_more ?? res.data?.pagination?.has_more);
              if (!hasMore || batch.length === 0) break;
              page += 1;
            }
            if (String(this.activeFolderId) === fid) {
              this.pruneKeywords = collected;
              this.pruneKeywordsTotal = total;
              this.pruneKeywordsHasMore = hasMore;
              this.pruneKeywordsLoaded = true;
              this._pruneKeywordsFolderId = fid;
            }
          } catch (_) {} finally {
            this.pruneKeywordsLoading = false;
          }
        },

        invalidatePrunePreview() {
          this.prunePreviewResult = null;
        },

        togglePruneKeywordId(id) {
          const kid = Number(id);
          if (!kid) return;
          const cur = Array.isArray(this.pruneForm.keyword_ids) ? this.pruneForm.keyword_ids.map(Number) : [];
          this.pruneForm.keyword_ids = cur.includes(kid) ? cur.filter((x) => x !== kid) : [...cur, kid];
          this.invalidatePrunePreview();
        },

        buildPrunePayload(dryRun = true) {
          const parseOptInt = (v) => (v === '' || v === null || v === undefined ? null : (Number.isFinite(Number(v)) ? Math.round(Number(v)) : v));
          const parseOptNum = (v) => (v === '' || v === null || v === undefined ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
          const rawMinAge = parseOptInt(this.pruneForm.min_pin_age_days);
          const safeMinAge = Math.max(30, rawMinAge === null ? 30 : rawMinAge);
          const rawDaysTracked = parseOptInt(this.pruneForm.min_days_tracked);
          const safeDaysTracked = Math.max(0, rawDaysTracked === null ? 3 : rawDaysTracked);
          const rawMaxVel = parseOptNum(this.pruneForm.max_daily_save_velocity);
          const safeMaxVel = Math.max(0, rawMaxVel === null ? 0 : rawMaxVel);
          const selectedIds = Array.isArray(this.pruneForm.keyword_ids) ? this.pruneForm.keyword_ids.map(Number).filter(Boolean) : [];
          return {
            dry_run: Boolean(dryRun),
            ...(selectedIds.length > 0 ? { keyword_ids: selectedIds } : {}),
            scope: this.pruneForm.scope || 'displaced',
            min_days_tracked: safeDaysTracked,
            max_daily_save_velocity: safeMaxVel,
            min_pin_age_days: safeMinAge
          };
        },

        async runPrunePreview() {
          if (!this.activeFolderId) return;
          this.pruningLoading = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders/' + this.activeFolderId + '/prune-pins', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(this.buildPrunePayload(true))
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
              const count = data.candidates_count ?? data.matched_count ?? 0;
              this.prunePreviewResult = { ...data, candidates_count: count, matched_count: count };
              this.showToast('Dry run: ' + count + ' candidate pin(s) matched', 'info');
            } else {
              this.showToast(data.message || data.error || 'Prune preview failed', 'error');
            }
          } catch (e) {
            this.showToast('Network error during prune preview: ' + e.message, 'error');
          } finally {
            this.pruningLoading = false;
            this._refreshIcons();
          }
        },

        async executePrune() {
          if (!this.activeFolderId) return;
          const count = Number(this.prunePreviewResult?.candidates_count ?? this.prunePreviewResult?.matched_count ?? 0);
          const confirmed = await this.confirmAction(
            'Prune ' + count + ' matching pin(s) from this campaign?',
            { title: 'Prune Candidate Pins', confirmLabel: 'Prune ' + count + ' Pins', danger: true }
          );
          if (!confirmed) return;
          this.pruningLoading = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders/' + this.activeFolderId + '/prune-pins', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(this.buildPrunePayload(false))
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
              this.showToast('Pruned ' + (data.pruned_count || 0) + ' pin(s)', 'success');
              this.prunePreviewResult = null;
              await this.loadActiveFolder(true);
              if (typeof this._emitCampaignPinMutationCounts === 'function') {
                this._emitCampaignPinMutationCounts('executePrune');
              } else if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.emitCampaignCountsUpdated === 'function') {
                window.PAE.emitCampaignCountsUpdated({ folder_id: this.activeFolderId, source: 'executePrune' });
              }
            } else {
              this.showToast(data.message || data.error || 'Pruning failed', 'error');
            }
          } catch (e) {
            this.showToast('Network error during prune: ' + e.message, 'error');
          } finally {
            this.pruningLoading = false;
          }
        }`;
}
