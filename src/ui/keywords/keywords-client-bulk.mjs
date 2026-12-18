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
              force: true,
              execution_mode: 'fleet'
            };
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/sync'), {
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
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/status'), {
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
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords'), {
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
            if (this.activeFolderId) this._emitHeaderCountsForFolder(this.activeFolderId, (this.keywords || []).length, data?.folder || null);
          } catch (err) {
            this.showToast('Bulk delete failed: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        async removeKeywordFromActiveFolder(kw) {
          if (!this.activeFolderId || !kw?.id) return;
          const ok = await this.confirmAction({
            title: 'Remove from campaign?',
            message: 'Remove "' + this.decodeText(kw.keyword) + '" from this campaign? Global SERP history is preserved.',
            confirmLabel: 'Remove'
          });
          if (!ok) return;
          try {
            const res = await (window.apiFetch || fetch)(
              this.getApiUrl('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/items/' + encodeURIComponent(kw.id)),
              { method: 'DELETE' }
            );
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast('Removed keyword from campaign.', 'success');
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
            this._emitHeaderCountsForFolder(this.activeFolderId, (this.keywords || []).length, data?.folder || null);
          } catch (err) {
            this.showToast('Remove failed: ' + err.message, 'error');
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
              const res = await (window.apiFetch || fetch)(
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
            this._emitHeaderCountsForFolder(this.activeFolderId, (this.keywords || []).length);
          } catch (err) {
            this.showToast('Remove failed: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        openBulkFolderModal() {
          if (!this.selectedKeywordIds.length) return;
          this.bulkTargetFolderId = this.folders?.[0]?.id || '';
          this.isBulkFolderModalOpen = true;
        },

        async commitBulkFolder() {
          if (!this.bulkTargetFolderId || !this.selectedKeywordIds.length) return;
          this.isBulkLoading = true;
          try {
            const res = await (window.apiFetch || fetch)(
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
            this._emitHeaderCountsForFolder(targetFid, sameAsActive ? (this.keywords || []).length : null, data?.folder || null);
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
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/status'), {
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

        async deleteKeyword(id) {
          if (!id) return;
          const ok = await this.confirmAction({
            title: 'Delete keyword?',
            message: 'Permanently delete this keyword and its SERP history.',
            confirmLabel: 'Delete',
            danger: true
          });
          if (!ok) return;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords?id=' + encodeURIComponent(id)), { method: 'DELETE' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.keywords = this._freezeRows((this.keywords || []).filter(k => k.id !== id));
            if (this.selectedKeyword?.id === id) this.switchToDashboard();
            this.showToast('Keyword deleted.', 'success');
            window.PAE?.invalidateBootstrap?.('folders');
            if (this.activeFolderId) {
              await this.fetchFolders();
              this._emitHeaderCountsForFolder(this.activeFolderId, (this.keywords || []).length, data?.folder || null);
            }
          } catch (err) {
            this.showToast('Delete failed: ' + err.message, 'error');
          }
        },

        async fetchFolders() {
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : null;
          const bootFolders = Array.isArray(boot?.folders) ? boot.folders : (Array.isArray(boot) ? boot : null);
          if (bootFolders !== null) {
            this.folders = this._freezeRows(bootFolders);
            if (this.intakeForm && !this.intakeForm.folder_id && this.folders.length > 0) {
              this.intakeForm.folder_id = this.activeFolderId ? String(this.activeFolderId) : String(this.folders[0].id);
            }
            if (!boot?.partial) return;
          }
          this.isFoldersLoading = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/folders?lite=true'));
            if (res.ok) {
              const data = await res.json();
              this.folders = this._freezeRows(Array.isArray(data) ? data : (data.folders || []));
              if (this.intakeForm && !this.intakeForm.folder_id && this.folders.length > 0) {
                this.intakeForm.folder_id = this.activeFolderId ? String(this.activeFolderId) : String(this.folders[0].id);
              }
            }
          } catch (err) {
            console.error('fetchFolders error:', err);
          } finally {
            this.isFoldersLoading = false;
          }
        },

        openCreateFolderModal() {
          this.newFolder = { name: '', description: '', color: '#334155' };
          this.isCreateFolderModalOpen = true;
        },

        async saveNewCampaignFolder() {
          const name = String(this.newFolder?.name || '').trim();
          if (!name) return;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/folders'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name,
                description: String(this.newFolder?.description || '').trim(),
                color: this.safeColor(this.newFolder?.color, '#334155')
              })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
            this.isCreateFolderModalOpen = false;
            this.showToast('Campaign created.', 'success');
            await this.fetchFolders();
            const createdId = data?.folder?.id || data?.id;
            if (createdId && this.isIntakeModalOpen) {
              this.intakeForm.folder_id = String(createdId);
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
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/folders/by-keyword?keyword_id=' + encodeURIComponent(kwId)), opts);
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
            const res = await (window.apiFetch || fetch)(url, exists
              ? { method: 'DELETE' }
              : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword_ids: [this.selectedKeyword.id] }) });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            window.PAE?.invalidateBootstrap?.('folders');
            await Promise.all([this.fetchCurrentKeywordFolders(), this.fetchFolders()]);
            const sameAsActive = this.activeFolderId && String(folderId) === String(this.activeFolderId);
            this._emitHeaderCountsForFolder(folderId, sameAsActive ? (this.keywords || []).length : null, data?.folder || null);
            this.showToast(exists ? 'Removed from campaign.' : 'Added to campaign.', 'success');
          } catch (err) {
            this.showToast('Campaign update failed: ' + err.message, 'error');
          }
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
