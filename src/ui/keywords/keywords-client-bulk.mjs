/**
 * Keywords Client App — Bulk Actions & Campaign Folder CRUD
 */
export function getKeywordsClientBulkMembers() {
  return `        async bulkSyncKeywords() {
          if (!this.selectedKeywordIds.length || this.isBulkLoading) return;
          this.isBulkLoading = true;
          let queuedCount = 0;
          let skippedCount = 0;
          let lastErrorMsg = '';
          let tokenMissing = false;
          try {
            for (const id of this.selectedKeywordIds) {
              const kwObj = this.keywords.find(k => k.id === id);
              const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/sync'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  keyword_id: id,
                  keyword: kwObj?.keyword || '',
                  force: true,
                  execution_mode: 'fleet'
                })
              });
              const data = await res.json().catch(() => ({}));
              if (res.status === 503 && data?.error === 'GITHUB_TOKEN_MISSING') {
                tokenMissing = true;
                break;
              }
              if (res.status === 202 || res.ok) {
                queuedCount++;
              } else {
                skippedCount++;
                lastErrorMsg = data?.message || data?.error || ('HTTP ' + res.status);
              }
            }
            if (tokenMissing) {
              this.showToast('Background fleet sync is unavailable because GitHub automation credentials are not configured on the server.', 'error');
            } else if (queuedCount === 0 && skippedCount > 0) {
              this.showToast('Sync skipped for ' + skippedCount + ' keyword(s): ' + (lastErrorMsg || 'campaign crawl paused or disabled'), 'warning');
            } else if (skippedCount > 0) {
              this.showToast('Queued ' + queuedCount + ' keyword(s); ' + skippedCount + ' skipped (' + (lastErrorMsg || 'paused') + ').', 'warning');
              this.clearSelectedKeywords();
              await this.fetchKeywords(true);
            } else {
              this.showToast('Queued ' + queuedCount + ' keyword(s) for background fleet sync.', 'success');
              this.clearSelectedKeywords();
              await this.fetchKeywords(true);
            }
          } catch (err) {
            this.showToast('Bulk sync failed: ' + err.message, 'error');
          } finally {
            this.isBulkLoading = false;
          }
        },

        async bulkRefreshKeywords() {
          return this.bulkSyncKeywords();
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
            await this.fetchKeywords(true);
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
            await this.fetchKeywords(true);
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
            await this.fetchKeywords(true);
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
          this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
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
            this.showToast('Added ' + this.selectedKeywordIds.length + ' keyword(s) to campaign.', 'success');
            this.isBulkFolderModalOpen = false;
            this.clearSelectedKeywords();
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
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
            kw.is_active = nextActive;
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
            this.keywords = this.keywords.filter(k => k.id !== id);
            if (this.selectedKeyword?.id === id) this.switchToDashboard();
            this.showToast('Keyword deleted.', 'success');
          } catch (err) {
            this.showToast('Delete failed: ' + err.message, 'error');
          }
        },

        async fetchFolders() {
          this.isFoldersLoading = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/folders'));
            if (res.ok) {
              const data = await res.json();
              this.folders = Array.isArray(data) ? data : (data.folders || []);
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
          this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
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
            this.currentKeywordFolders = [];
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
              this.currentKeywordFolders = Array.isArray(data) ? data : (data.folders || []);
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
            await this.fetchCurrentKeywordFolders();
            await this.fetchFolders();
            this.showToast(exists ? 'Removed from campaign.' : 'Added to campaign.', 'success');
          } catch (err) {
            this.showToast('Campaign update failed: ' + err.message, 'error');
          }
        }`;
}
