/**
 * Keywords Client App — Bulk Actions & Campaign Folder CRUD
 */
export function getKeywordsClientBulkMembers() {
  return `        async bulkSyncKeywords() {
          if (!this.selectedKeywordIds.length || this.isBulkLoading) return;
          this.isBulkLoading = true;
          try {
            const payload = {
              keyword_ids: [...this.selectedKeywordIds],
              ...(this.activeFolderId ? { folder_id: this.activeFolderId } : {}),
              force: true
            };
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/sync'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
              this.showToast('Background fleet sync is unavailable because GitHub automation credentials are not configured on the server.', 'error');
              return;
            }
            if (res.status === 202 || res.ok) {
              const queuedCount = Number(data?.dispatched_count ?? this.selectedKeywordIds.length);
              const skippedCount = Number(data?.skipped_count || 0);
              if (skippedCount > 0) {
                this.showToast('Queued ' + queuedCount + ' keyword(s); ' + skippedCount + ' skipped.', 'warning');
              } else {
                this.showToast('Queued ' + queuedCount + ' keyword(s) for background fleet sync.', 'success');
              }
              this.clearSelectedKeywords();
              await this.fetchKeywords(true);
            } else {
              const errMsg = data?.message || data?.error || ('HTTP ' + res.status);
              this.showToast('Sync skipped for ' + this.selectedKeywordIds.length + ' keyword(s): ' + errMsg, 'warning');
            }
          } catch (err) {
            this.showToast('Bulk sync failed: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        async bulkToggleKeywordStatus(targetStatus) {
          if (!this.selectedKeywordIds.length || this.isBulkLoading) return;
          this.isBulkLoading = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/status'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids: this.selectedKeywordIds, is_active: Boolean(targetStatus) })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast((targetStatus ? 'Resumed ' : 'Paused ') + this.selectedKeywordIds.length + ' keyword(s).', 'success');
            this.clearSelectedKeywords();
            await this.fetchKeywords(true);
          } catch (err) {
            this.showToast('Failed to update status: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        async bulkDeleteKeywords() {
          if (!this.selectedKeywordIds.length || this.isBulkLoading) return;
          const ok = await this.confirmAction({
            title: 'Delete selected keywords?',
            message: 'Permanently delete ' + this.selectedKeywordIds.length + ' keyword(s) and their SERP history across all campaigns.',
            confirmLabel: 'Delete',
            danger: true
          });
          if (!ok) return;
          this.isBulkLoading = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords'), {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids: this.selectedKeywordIds })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast('Deleted ' + this.selectedKeywordIds.length + ' keyword(s).', 'success');
            this.clearSelectedKeywords();
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
            if (this.activeFolderId) this._emitHeaderCountsForFolder(this.activeFolderId, this._resolvedActiveFolderKeywordCount(), data?.folder || null);
          } catch (err) {
            this.showToast('Bulk delete failed: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        async bulkRemoveFromActiveFolder() {
          if (!this.activeFolderId || !this.selectedKeywordIds.length || this.isBulkLoading) return;
          const ok = await this.confirmAction({
            title: 'Remove selected keywords from campaign?',
            message: 'Remove ' + this.selectedKeywordIds.length + ' keyword(s) from this campaign? Global SERP history is preserved.',
            confirmLabel: 'Remove'
          });
          if (!ok) return;
          this.isBulkLoading = true;
          let removedCount = 0;
          try {
            for (const id of this.selectedKeywordIds) {
              const res = await (window.PAE?.apiFetch || window.apiFetch)(
                this.getApiUrl('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/items/' + encodeURIComponent(id)),
                { method: 'DELETE' }
              );
              if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData?.message || errData?.error || ('HTTP ' + res.status));
              }
              removedCount++;
            }
            this.showToast('Removed ' + removedCount + ' keyword(s) from campaign.', 'success');
            this.clearSelectedKeywords();
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
            this._emitHeaderCountsForFolder(this.activeFolderId, this._resolvedActiveFolderKeywordCount());
          } catch (err) {
            this.showToast('Remove failed: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        openBulkFolderModal() {
          if (!this.selectedKeywordIds.length) return;
          if (this._foldersListPartial && typeof this.ensureFoldersListLoaded === 'function') this.ensureFoldersListLoaded();
          this.bulkTargetFolderId = this.folders?.[0]?.id || '';
          this.isBulkFolderModalOpen = true;
        },

        async commitBulkFolder() {
          if (!this.bulkTargetFolderId || !this.selectedKeywordIds.length) return;
          this.isBulkLoading = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(
              this.getApiUrl('/api/folders/' + encodeURIComponent(this.bulkTargetFolderId) + '/items'),
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ keyword_ids: this.selectedKeywordIds })
              }
            );
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            const targetFid = this.bulkTargetFolderId;
            this.showToast('Added ' + this.selectedKeywordIds.length + ' keyword(s) to campaign.', 'success');
            this.isBulkFolderModalOpen = false;
            this.clearSelectedKeywords();
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
            const sameAsActive = this.activeFolderId && String(targetFid) === String(this.activeFolderId);
            this._emitHeaderCountsForFolder(targetFid, sameAsActive ? this._resolvedActiveFolderKeywordCount() : null, data?.folder || null);
          } catch (err) {
            this.showToast('Failed to add to campaign: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        async toggleKeywordStatus(kw) {
          if (!kw?.id) return;
          const nextActive = kw.is_active === false;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/keywords/status'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: kw.id, is_active: nextActive })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            if (!Object.isFrozen(kw)) kw.is_active = nextActive;
            if (Array.isArray(this.keywords) && this.keywords.length > 0) {
              this.keywords = this._freezeRows(this.keywords.map(row => (
                String(row?.id) === String(kw.id) ? { ...row, is_active: nextActive } : row
              )));
            }
            if (this.selectedKeyword && String(this.selectedKeyword.id) === String(kw.id)) {
              if (!Object.isFrozen(this.selectedKeyword)) this.selectedKeyword.is_active = nextActive;
              else this.selectedKeyword = this._freezeShallow({ ...this.selectedKeyword, is_active: nextActive });
            }
            this.showToast(nextActive ? 'Tracking resumed.' : 'Tracking paused.', 'success');
          } catch (err) {
            this.showToast('Status update failed: ' + err.message, 'error');
          }
        },

        ensureFoldersListLoaded() {
          if ((this.folders && this.folders.length > 0 && !this._foldersListPartial) || this._foldersLoading) return;
          this.fetchFolders().catch(() => {});
        },

        async fetchFolders() {
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : null;
          const bootFolders = Array.isArray(boot?.folders) ? boot.folders : (Array.isArray(boot) ? boot : null);
          if (bootFolders !== null) {
            this.folders = this._freezeRows(bootFolders);
            this._foldersListPartial = Boolean(boot?.partial);
            if (this.intakeForm && !this.intakeForm.folder_id && this.folders.length > 0) {
              this.intakeForm.folder_id = this.activeFolderId ? String(this.activeFolderId) : String(this.folders[0].id);
            }
            if (!boot?.partial) return;
          }
          this._foldersLoading = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/folders?lite=true'));
            if (res.ok) {
              const data = await res.json();
              this.folders = this._freezeRows(Array.isArray(data) ? data : (data.folders || []));
              this._foldersListPartial = false;
              if (this.intakeForm && !this.intakeForm.folder_id && this.folders.length > 0) {
                this.intakeForm.folder_id = this.activeFolderId ? String(this.activeFolderId) : String(this.folders[0].id);
              }
            }
          } catch (err) {
            console.error('fetchFolders error:', err);
          } finally {
            this._foldersLoading = false;
          }
        },

        openCreateFolderModal() {
          this.newFolder = { name: '', description: '', color: '#334155' };
          this.newFolderConflict = null;
          this.isCreateFolderModalOpen = true;
        },

        getDuplicateNewCampaignMatch() {
          const norm = String(this.newFolder?.name || '').trim().toLowerCase();
          if (!norm) return null;
          const hit = (this.folders || []).find(f => String(f?.name || '').trim().toLowerCase() === norm);
          if (hit) return hit;
          const c = this.newFolderConflict;
          return (c && String(c.name || '').trim().toLowerCase() === norm) ? c : null;
        },

        selectExistingDuplicateCampaign(folder) {
          if (!folder?.id) return;
          const fid = String(folder.id);
          if (!(this.folders || []).some(f => String(f?.id) === fid)) {
            this.folders = this._freezeRows([...(this.folders || []), { id: Number(folder.id), name: String(folder.name || ('Campaign #' + fid)) }]);
          }
          this.isCreateFolderModalOpen = false;
          this.newFolderConflict = null;
          if (this.isIntakeModalOpen) {
            this.intakeForm.folder_id = fid;
            if (typeof this.onIntakeFolderChange === 'function') this.onIntakeFolderChange();
          } else {
            this.filterByFolder(Number(folder.id));
          }
        },

        async saveNewCampaignFolder() {
          const name = String(this.newFolder?.name || '').trim();
          if (!name || this.getDuplicateNewCampaignMatch()) return;
          this.newFolderConflict = null;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/folders'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name,
                description: String(this.newFolder?.description || '').trim(),
                color: this.safeColor(this.newFolder?.color, '#334155')
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 409 || data?.error === 'FOLDER_NAME_EXISTS' || data?.code === 'FOLDER_NAME_EXISTS') {
              const ef = data?.existing_folder || (data?.existing_folder_id ? { id: data.existing_folder_id, name } : null);
              this.newFolderConflict = ef ? { id: Number(ef.id) || null, name: String(ef.name || name).trim() } : { id: null, name };
              this.showToast(data?.message || ('Campaign "' + name + '" already exists.'), 'warning');
              return;
            }
            if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            this.isCreateFolderModalOpen = false;
            this.newFolderConflict = null;
            this.showToast('Campaign created.', 'success');
            window.PAE?.invalidateBootstrap?.('folders');
            await this.fetchFolders();
            const createdId = data?.folder?.id || data?.id;
            if (createdId && this.isIntakeModalOpen) {
              this.intakeForm.folder_id = String(createdId);
              if (typeof this.onIntakeFolderChange === 'function') this.onIntakeFolderChange();
            }
          } catch (err) {
            this.showToast('Failed to create campaign: ' + err.message, 'error');
          }
        },

        async fetchCurrentKeywordFolders() {
          const kwId = this.selectedKeyword?.id;
          if (!kwId) {
            this._abortReqGate('kwFolders');
            this.currentKeywordFolders = this._freezeRows([]);
            return;
          }
          const req = this._getReqGate('kwFolders').next();
          try {
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/folders/by-keyword?keyword_id=' + encodeURIComponent(kwId)), opts);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
            if (res.ok) {
              const data = await res.json();
              if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(kwId)) return;
              this.currentKeywordFolders = this._freezeRows(Array.isArray(data) ? data : (data.folders || []));
            }
          } catch (_) {}
        },

        isKeywordInFolder(folderId) {
          return (this.currentKeywordFolders || []).some(f => Number(f.id) === Number(folderId));
        },

        async toggleCurrentKeywordFolder(folderId) {
          if (!this.selectedKeyword?.id || !folderId) return;
          const exists = this.isKeywordInFolder(folderId);
          try {
            const url = exists
              ? this.getApiUrl('/api/folders/' + encodeURIComponent(folderId) + '/items/' + encodeURIComponent(this.selectedKeyword.id))
              : this.getApiUrl('/api/folders/' + encodeURIComponent(folderId) + '/items');
            const res = await (window.PAE?.apiFetch || window.apiFetch)(url, exists
              ? { method: 'DELETE' }
              : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword_ids: [this.selectedKeyword.id] }) });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchCurrentKeywordFolders(), this.fetchFolders(), this.fetchKeywords(true)]);
            const sameAsActive = this.activeFolderId && String(folderId) === String(this.activeFolderId);
            this._emitHeaderCountsForFolder(folderId, sameAsActive ? this._resolvedActiveFolderKeywordCount() : null, data?.folder || null);
            this.showToast(exists ? 'Removed from campaign.' : 'Added to campaign.', 'success');
          } catch (err) {
            this.showToast('Campaign update failed: ' + err.message, 'error');
          }
        },

        _resolvedActiveFolderKeywordCount() {
          const hasSubFilter = Boolean((this.dashboardSearch || '').trim()) || (this.dashboardStatusFilter && this.dashboardStatusFilter !== 'ALL');
          if (hasSubFilter) return null;
          return this.keywordsServerPaginated ? Number(this.keywordsTotal || 0) : (this.keywords || []).length;
        },

        _emitHeaderCountsForFolder(folderId, kwCountOverride = null, serverFolder = null) {
          const fid = folderId != null ? String(folderId).trim() : '';
          if (!fid || typeof window === 'undefined' || !window.PAE || typeof window.PAE.emitCampaignCountsUpdated !== 'function') return;
          const matched = serverFolder || (this.folders || []).find(f => String(f?.id) === fid) || null;
          const kwCount = kwCountOverride !== null ? Number(kwCountOverride) : (matched?.header_counts?.keyword_count ?? matched?.keyword_count);
          const headerCounts = {
            ...(matched?.header_counts && typeof matched.header_counts === 'object' ? matched.header_counts : {}),
            ...(Number.isFinite(Number(kwCount)) ? { keyword_count: Number(kwCount) } : {})
          };
          window.PAE.emitCampaignCountsUpdated({
            folder_id: fid,
            ...(matched ? { folder: matched } : {}),
            header_counts: headerCounts,
            refresh: true
          });
        }`;
}
