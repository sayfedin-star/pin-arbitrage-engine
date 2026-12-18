/**
 * Pin Details Client App — Campaign Membership & Related Pin Graph Seed Actions
 * (`src/ui/pin-details/client-campaigns.mjs`)
 */

export function getPinDetailsClientCampaignsMembers() {
  return `        async _fetchCampaignFoldersLite() {
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : null;
          const bootFolders = Array.isArray(boot?.folders) ? boot.folders : (Array.isArray(boot) ? boot : null);
          if (bootFolders !== null && !boot?.partial) {
            this.v4CampaignFolders = bootFolders;
            this.relatedCampaignOptionsLoaded = true;
            return { ok: true, folders: bootFolders };
          }
          if (this._campaignFoldersPromise) return this._campaignFoldersPromise;
          const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
          if (!fetcher) return { ok: false, folders: [] };
          this._campaignFoldersPromise = (async () => {
            try {
              const res = await fetcher('/api/folders?lite=true', { headers: { Accept: 'application/json' } });
              const data = await res.json().catch(() => ({}));
              if (res && res.ok) {
                const folders = Array.isArray(data?.folders) ? data.folders : [];
                this.v4CampaignFolders = folders;
                this.relatedCampaignOptionsLoaded = true;
                return { ok: true, folders };
              }
              return { ok: false, error: data?.error || 'Failed to load campaigns list', folders: [] };
            } finally {
              this._campaignFoldersPromise = null;
            }
          })();
          return this._campaignFoldersPromise;
        },

        async openV4CampaignModal() {
          this.v4CampaignModalOpen = true;
          if (!this.v4SelectedFolderId && this.originFolderId) {
            this.v4SelectedFolderId = String(this.originFolderId);
          }
          try {
            const result = await this._fetchCampaignFoldersLite();
            if (result.ok) {
              if (!this.v4SelectedFolderId && this.v4CampaignFolders.length > 0) {
                this.v4SelectedFolderId = String(this.v4CampaignFolders[0].id);
              }
            } else if (result.error) {
              this.showToast(result.error, 'error');
            }
          } catch (err) {
            if (!err || err.name !== 'AbortError') {
              this.showToast('Failed to load campaigns list: ' + (err?.message || 'network error'), 'error');
            }
          }
          this._refreshIcons();
        },

        get uniqueTrackedCampaigns() {
          const list = Array.isArray(this.trackedCampaigns) ? this.trackedCampaigns : [];
          const seen = new Map();
          for (const item of list) {
            const fid = Number(item?.folder_id);
            if (!Number.isInteger(fid) || fid <= 0) continue;
            if (!seen.has(fid)) seen.set(fid, item);
          }
          return Array.from(seen.values());
        },

        get isInCampaign() {
          return this.uniqueTrackedCampaigns.length > 0;
        },

        isFolderAssigned(folderId) {
          const fid = Number(folderId);
          if (!Number.isInteger(fid) || fid <= 0) return false;
          return this.uniqueTrackedCampaigns.some((tc) => Number(tc.folder_id) === fid);
        },

        getFolderMembership(folderId) {
          const fid = Number(folderId);
          if (!Number.isInteger(fid) || fid <= 0) return null;
          return (this.trackedCampaigns || []).find((tc) => Number(tc.folder_id) === fid) || null;
        },

        formatCampaignSourceBadge(tc) {
          if (!tc) return 'tracked';
          const src = String(tc.source_type || 'tracked').trim().toLowerCase();
          const parts = [src];
          if (tc.discovery_surface) parts.push(String(tc.discovery_surface).trim());
          if (tc.parent_seed_pin_id) parts.push('seed #' + String(tc.parent_seed_pin_id).slice(-6));
          const kwCount = Number(tc.keyword_count || 0);
          const bestRank = Number(tc.best_rank || 0);
          if (kwCount > 0) {
            parts.push(kwCount + ' ' + (kwCount === 1 ? 'kw' : 'kws'));
            if (bestRank > 0) parts.push('#' + bestRank);
          }
          return parts.join(' · ');
        },

        formatCampaignSelectOption(folder) {
          if (!folder) return '';
          const fid = Number(folder.id);
          const name = this.decodeText(String(folder.name || ('Campaign #' + fid)));
          const existing = (this.trackedCampaigns || []).find((tc) => Number(tc.folder_id) === fid);
          if (!existing) return name;
          return existing.can_remove === false ? (name + ' (In Cluster)') : (name + ' (Tracked)');
        },

        async addPinToSpecificCampaign(folderId) {
          const fid = Number(folderId);
          if (!Number.isInteger(fid) || fid <= 0 || this.v4CampaignActionBusy) return;
          this.v4SelectedFolderId = String(fid);
          await this.addPinToCampaignTracked();
        },

        async addPinToCampaignTracked() {
          if (!this.v4SelectedFolderId || this.v4CampaignActionBusy) return;
          this.v4CampaignActionBusy = true;
          try {
            const fid = Number(this.v4SelectedFolderId);
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/folders/' + encodeURIComponent(this.v4SelectedFolderId) + '/tracked-pins', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ pin_ids: [String(this.pinId)], source_type: 'related', source_ref: 'pin_dossier' })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              const matchedFolder = (this.v4CampaignFolders || []).find((f) => Number(f.id) === fid);
              const folderName = this.decodeText(matchedFolder?.name || ('Campaign #' + fid));
              const folderColor = matchedFolder?.color || null;
              const exists = (this.trackedCampaigns || []).some((tc) => Number(tc.folder_id) === fid && String(tc.source_type || '') === 'related');
              if (!exists && Number.isInteger(fid) && fid > 0) {
                const clusterRow = (this.trackedCampaigns || []).find((tc) => Number(tc.folder_id) === fid && tc.can_remove === false);
                const entry = {
                  folder_id: fid,
                  folder_name: folderName,
                  folder_color: folderColor,
                  source_type: 'related',
                  source_query: null,
                  seed_query: null,
                  added_at: new Date().toISOString(),
                  notes: null,
                  membership_type: 'tracked',
                  can_remove: true,
                  keyword_count: clusterRow ? Number(clusterRow.keyword_count || 0) : 0,
                  best_rank: clusterRow ? (clusterRow.best_rank ?? null) : null
                };
                const remaining = (this.trackedCampaigns || []).filter((tc) => !(Number(tc.folder_id) === fid && tc.can_remove === false));
                this.trackedCampaigns = [...remaining, entry];
                if (this.dossier) {
                  this.dossier.campaigns = [...this.trackedCampaigns];
                }
              }
              if (Number.isInteger(fid) && fid > 0 && typeof window !== 'undefined') {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: fid });
              }
              this.showToast('Pin #' + this.pinId + ' added to ' + folderName);
            } else {
              this.showToast(data?.error || 'Failed to add pin to campaign', 'error');
            }
          } catch (err) {
            this.showToast('Campaign tracking error: ' + err.message, 'error');
          } finally {
            this.v4CampaignActionBusy = false;
          }
        },

        async removePinFromCampaign(folderId, sourceType = null) {
          const fid = Number(folderId);
          if (!Number.isInteger(fid) || fid <= 0 || this.v4CampaignActionBusy) return;
          this.v4CampaignActionBusy = true;
          try {
            const qs = sourceType ? ('?source_type=' + encodeURIComponent(sourceType)) : '';
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/folders/' + encodeURIComponent(fid) + '/tracked-pins/' + encodeURIComponent(String(this.pinId)) + qs, {
              method: 'DELETE',
              headers: { Accept: 'application/json' }
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              this.trackedCampaigns = (this.trackedCampaigns || []).filter((tc) => {
                if (Number(tc.folder_id) !== fid) return true;
                if (sourceType && String(tc.source_type || '') !== String(sourceType)) return true;
                return false;
              });
              if (this.dossier) {
                this.dossier.campaigns = [...this.trackedCampaigns];
                if (this.dossier.newborn_context && Number(this.dossier.newborn_context.folder_id) === fid) {
                  if (!sourceType || String(sourceType) === 'newborn') {
                    this.dossier.newborn_context.folder_id = null;
                    this.dossier.newborn_context.folder_name = null;
                    this.dossier.newborn_context.folder_color = null;
                  }
                }
              }
              if (Number.isInteger(fid) && fid > 0 && typeof window !== 'undefined') {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: fid });
              }
              this.showToast('Removed Pin #' + this.pinId + ' from campaign');
            } else {
              this.showToast(data?.error || 'Failed to remove pin from campaign', 'error');
            }
          } catch (err) {
            this.showToast('Campaign removal error: ' + err.message, 'error');
          } finally {
            this.v4CampaignActionBusy = false;
          }
        },

        async queuePinAsGraphSeed() {
          if (!this.v4SelectedFolderId || this.v4CampaignActionBusy) return;
          this.v4CampaignActionBusy = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/folders/' + encodeURIComponent(this.v4SelectedFolderId) + '/pin-graph-seeds', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ pin_ids: [String(this.pinId)], source_type: 'manual', dispatch_now: true })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              this.showToast(
                data?.dispatch?.dispatched
                  ? ('Dispatched Related Pins crawl for Pin #' + this.pinId)
                  : ('Queued Pin #' + this.pinId + ' as campaign graph seed')
              );
              this.v4CampaignModalOpen = false;
            } else {
              this.showToast(data?.message || data?.error || 'Failed to launch Related Pins crawl', 'error');
            }
          } catch (err) {
            this.showToast('Seed queue error: ' + err.message, 'error');
          } finally {
            this.v4CampaignActionBusy = false;
          }
        },

        async openTrackCreatorModal(username, opts = {}) {
          const handle = this.cleanHandle(username || '');
          if (!handle) return false;
          if (this.isHandlePersonalAccount(handle)) {
            this.showToast('@' + handle + ' is a Personal Account and cannot be tracked as a business creator.', 'warning');
            return false;
          }
          if (this.canOpenCreatorStudioFor(handle)) return true;
          this.trackCreatorHandle = handle;
          this.trackCreatorDomain = String((opts && opts.domain) || this.getPinDomain() || '').trim();
          this.trackCreatorMode = 'metrics_only';
          this.trackCreatorModalOpen = true;
          const defaultFid = this.originFolderId || this.uniqueTrackedCampaigns?.[0]?.folder_id || '';
          if (defaultFid) this.trackCreatorFolderId = String(defaultFid);
          if (!Array.isArray(this.v4CampaignFolders) || this.v4CampaignFolders.length === 0) {
            try { await this._fetchCampaignFoldersLite(); } catch (_) {}
          }
          const folders = Array.isArray(this.v4CampaignFolders) ? this.v4CampaignFolders : [];
          if (folders.length > 0 && !folders.some((f) => String(f.id) === String(this.trackCreatorFolderId))) {
            this.trackCreatorFolderId = String(folders[0].id);
          }
          this._refreshIcons();
          return true;
        },

        closeTrackCreatorModal() {
          this.trackCreatorModalOpen = false;
          this.trackCreatorHandle = '';
          this.trackCreatorDomain = '';
          this.trackCreatorSubmitting = false;
        },

        async confirmTrackCreatorModal() {
          const handle = this.cleanHandle(this.trackCreatorHandle || '');
          const fid = Number(this.trackCreatorFolderId || 0);
          const mode = this.trackCreatorMode === 'full_sweep' ? 'full_sweep' : 'metrics_only';
          if (!handle || this.trackCreatorSubmitting) return false;
          if (!Number.isInteger(fid) || fid <= 0) {
            this.showToast('Select a target campaign before tracking this creator.', 'warning');
            return false;
          }
          this.trackCreatorSubmitting = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/creators', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({
                username: handle,
                folder_id: fid,
                tracking_mode: mode,
                sweep_mode: mode,
                is_active: true,
                add_to_watchlist: false
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              this.markHandleEnrolled(handle);
              if (Number.isInteger(fid) && fid > 0 && typeof window !== 'undefined') {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: fid });
              }
              this.showToast('Enrolled @' + handle + ' in campaign.');
              this.closeTrackCreatorModal();
              return true;
            }
            if (this._isPersonalAccount422Response(res, data)) {
              this.markHandlePersonalAccount(handle);
              this.showToast(data?.message || ('@' + handle + ' is a Personal Account and cannot be tracked.'), 'error');
              this.closeTrackCreatorModal();
              return false;
            }
            this.showToast(data?.message || data?.error || ('Could not track creator (HTTP ' + res.status + ')'), 'error');
            return false;
          } catch (err) {
            this.showToast('Track creator error: ' + err.message, 'error');
            return false;
          } finally {
            this.trackCreatorSubmitting = false;
          }
        }`;
}
