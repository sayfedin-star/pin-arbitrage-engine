/**
 * Pin Details Client App — Related Pins Tracking, Cross-Page Select All Filtered,
 * Accurate `tracked_count` Sync & Fleet Dispatch (`src/ui/pin-details/client-related-track.mjs`, < 350 LOC)
 */

export function getPinDetailsClientRelatedTrackMembers() {
  return `        syncDefaultRelatedTargetCampaign() {
          if (String(this.relatedTargetFolderId || '').trim() !== '') return;
          const defId = this.originFolderId || this.uniqueTrackedCampaigns?.[0]?.folder_id || null;
          if (defId && Number.isInteger(Number(defId)) && Number(defId) > 0) this.relatedTargetFolderId = String(Number(defId));
        },

        async ensureRelatedCampaignFoldersLoaded() {
          if (this.relatedCampaignOptionsLoaded || (Array.isArray(this.v4CampaignFolders) && this.v4CampaignFolders.length > 0)) return;
          if (typeof this._fetchCampaignFoldersLite === 'function') {
            try { await this._fetchCampaignFoldersLite(); } catch (_) {}
            return;
          }
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : null;
          const bootFolders = Array.isArray(boot?.folders) ? boot.folders : (Array.isArray(boot) ? boot : null);
          if (bootFolders !== null && !boot?.partial) {
            this.v4CampaignFolders = bootFolders;
            this.relatedCampaignOptionsLoaded = true;
            return;
          }
          this.relatedCampaignOptionsLoaded = true;
          const res = await this._relatedApiJson('/api/folders?lite=true');
          if (res.ok && Array.isArray(res.data?.folders)) this.v4CampaignFolders = res.data.folders;
        },

        getRelatedCampaignOptions() {
          const byId = new Map();
          for (const tc of (this.uniqueTrackedCampaigns || [])) {
            const fid = Number(tc?.folder_id);
            if (Number.isInteger(fid) && fid > 0 && !byId.has(fid)) byId.set(fid, { id: fid, name: this.decodeText(tc.folder_name || ('Campaign #' + fid)) });
          }
          for (const f of (this.v4CampaignFolders || [])) {
            const fid = Number(f?.id);
            if (Number.isInteger(fid) && fid > 0) byId.set(fid, { id: fid, name: this.decodeText(f.name || ('Campaign #' + fid)) });
          }
          return Array.from(byId.values());
        },

        _buildRelatedTrackPayload(basePayload) {
          const sel = String(this.relatedTargetFolderId || '').trim();
          if (sel === 'none' || sel === 'watchlist') return { ...basePayload, folder_id: 'none', watchlist_only: true };
          if (/^\\d+$/.test(sel) && Number(sel) > 0) return { ...basePayload, folder_id: Number(sel) };
          const defId = this.originFolderId || this.uniqueTrackedCampaigns?.[0]?.folder_id || null;
          if (defId && Number.isInteger(Number(defId)) && Number(defId) > 0) return { ...basePayload, folder_id: Number(defId) };
          return null;
        },

        _buildTrackedRelatedNode(node, data) {
          if (!node) return node;
          const enrolled = Array.isArray(data?.enrolled_campaigns) && data.enrolled_campaigns.length > 0
            ? data.enrolled_campaigns
            : (data?.folder_id ? [{ folder_id: Number(data.folder_id), name: String(data.folder_name || ('Campaign #' + data.folder_id)) }] : []);
          const isWatchlisted = typeof data?.is_watchlisted === 'boolean'
            ? data.is_watchlisted
            : Boolean(data?.destination === 'watchlist');
          let trackedCampaigns = Array.isArray(node.tracked_campaigns) ? node.tracked_campaigns : [];
          if (enrolled.length > 0) {
            const map = new Map(trackedCampaigns.map((c) => [Number(c.folder_id), c]));
            for (const ec of enrolled) {
              const fid = Number(ec?.folder_id);
              if (Number.isInteger(fid) && fid > 0) map.set(fid, { folder_id: fid, name: String(ec.name || ('Campaign #' + fid)) });
            }
            trackedCampaigns = Array.from(map.values());
          }
          const base = typeof this._prepareRelatedNodeForFreeze === 'function'
            ? this._prepareRelatedNodeForFreeze(node)
            : { ...node };
          const updated = {
            ...base,
            is_tracked: true,
            has_dossier: true,
            is_watchlisted: isWatchlisted,
            tracked_campaigns: trackedCampaigns
          };
          return typeof this._freezeLeafRow === 'function'
            ? this._freezeLeafRow(updated)
            : ((typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeShallow === 'function')
              ? window.PAE.freezeShallow(updated)
              : updated);
        },

        _applyRelatedTrackResultToNode(nodeOrIdSet, data) {
          const idSet = nodeOrIdSet instanceof Set
            ? nodeOrIdSet
            : new Set([typeof nodeOrIdSet === 'string' ? nodeOrIdSet : this.getRelatedNodeId(nodeOrIdSet)].filter(Boolean));
          if (!idSet.size || !this.dossier?.related_pins || !Array.isArray(this.dossier.related_pins.nodes)) return;
          const nextNodes = this.dossier.related_pins.nodes.map((n) => (
            idSet.has(this.getRelatedNodeId(n)) ? this._buildTrackedRelatedNode(n, data) : n
          ));
          this.dossier.related_pins.nodes = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function')
            ? window.PAE.freezeRows(nextNodes)
            : nextNodes;
        },

        _updateRelatedTrackedCountSummary(deltaNewlyTracked, serverTrackedCount = undefined) {
          const summary = this.dossier?.related_pins?.summary;
          if (!summary || typeof summary !== 'object') return;
          if (serverTrackedCount !== undefined && serverTrackedCount !== null && Number.isFinite(Number(serverTrackedCount))) {
            summary.tracked_count = Math.max(0, Number(serverTrackedCount));
            return;
          }
          const allNodes = typeof this.getAllRelatedNodes === 'function' ? this.getAllRelatedNodes() : [];
          const pageTracked = allNodes.filter((n) => this.isRelatedNodeTracked(n)).length;
          const prevCount = Number(summary.tracked_count ?? 0);
          const safePrev = Number.isFinite(prevCount) && prevCount >= 0 ? prevCount : 0;
          const safeDelta = Number.isFinite(Number(deltaNewlyTracked)) ? Math.max(0, Number(deltaNewlyTracked)) : 0;
          const nextCount = Math.max(pageTracked, safePrev + safeDelta);
          const totalExtracted = Number(summary.total_extracted ?? this.dossier?.related_pins?.total_related_pins ?? 0);
          summary.tracked_count = totalExtracted > 0 ? Math.min(totalExtracted, nextCount) : nextCount;
        },

        getRelatedNodeTrackedBadge(node) {
          const camps = Array.isArray(node?.tracked_campaigns) ? node.tracked_campaigns : [];
          if (camps.length > 0 && camps[0]?.name) {
            const primary = this.decodeText(camps[0].name).trim();
            return 'Tracked · ' + primary + (camps.length > 1 ? (' +' + (camps.length - 1)) : '');
          }
          return node?.is_watchlisted ? 'Watchlist' : 'Tracked';
        },

        isTrackingRelatedPin(pinIdVal) { const k = String(pinIdVal || '').trim(); return Boolean(k && this.trackingRelatedPinIds[k]); },

        async trackRelatedPin(node) {
          const cid = String(node?.pin_id || node?.candidate_pin_id || '').trim();
          if (!cid || !this.pinId || this.trackingRelatedPinIds[cid]) return;
          const reqPayload = typeof this._buildRelatedTrackPayload === 'function'
            ? this._buildRelatedTrackPayload({ candidate_pin_id: cid })
            : null;
          if (!reqPayload) {
            if (typeof this.ensureRelatedCampaignFoldersLoaded === 'function') this.ensureRelatedCampaignFoldersLoaded();
            this.showToast('Select a destination campaign or Personal Watchlist before tracking.', 'warning');
            return;
          }
          const wasTracked = this.isRelatedNodeTracked(node);
          this.trackingRelatedPinIds = { ...this.trackingRelatedPinIds, [cid]: true };
          try {
            const res = await this._relatedApiJson('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins/track', {
              method: 'POST',
              json: reqPayload
            });
            const data = res.data || {};
            if (res.ok) {
              const updatedNode = this._buildTrackedRelatedNode(node, data);
              this._applyRelatedTrackResultToNode(new Set([cid]), data);
              if (node && typeof node === 'object' && !Object.isFrozen(node)) {
                node.is_tracked = updatedNode.is_tracked;
                node.has_dossier = updatedNode.has_dossier;
                node.is_watchlisted = updatedNode.is_watchlisted;
                if (updatedNode.tracked_campaigns) node.tracked_campaigns = updatedNode.tracked_campaigns;
              }
              const delta = data?.newly_tracked_count !== undefined
                ? Number(data.newly_tracked_count || 0)
                : (wasTracked ? 0 : 1);
              this._updateRelatedTrackedCountSummary(delta, data?.tracked_count);
              if (Array.isArray(this.relatedSelectedIds) && this.relatedSelectedIds.includes(cid)) {
                this.relatedSelectedIds = this.relatedSelectedIds.filter((id) => id !== cid);
              }
              const trackedFid = Number(reqPayload.folder_id);
              if (Number.isInteger(trackedFid) && trackedFid > 0 && typeof window !== 'undefined') {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: trackedFid });
              }
              const destMsg = data?.folder_name
                ? (' tracked in ' + data.folder_name + '.')
                : (data?.is_watchlisted || data?.destination === 'watchlist' ? ' added to Personal Watchlist.' : ' tracked.');
              this.showToast('Pin #' + cid + destMsg);
            } else if (!res.aborted) {
              this.showToast(data?.message || data?.error || res.error || ('Could not track pin #' + cid), 'error');
            }
          } finally {
            const next = { ...this.trackingRelatedPinIds };
            delete next[cid];
            this.trackingRelatedPinIds = next;
          }
        },

        async launchRelatedFleet() {
          if (this.isLaunchingRelatedFleet || !this.pinId) return;
          this.isLaunchingRelatedFleet = true;
          try {
            const payload = { pin_ids: [String(this.pinId)] };
            const defaultFolderId = this.originFolderId || this.uniqueTrackedCampaigns?.[0]?.folder_id || null;
            if (defaultFolderId) payload.folder_id = Number(defaultFolderId);
            const res = await this._relatedApiJson('/api/related-pins/extract', {
              method: 'POST',
              json: payload
            });
            const data = res.data || {};
            const errCode = String(data?.error || data?.code || '').toUpperCase();
            if (res.status === 202 || res.ok) {
              if (defaultFolderId && typeof window !== 'undefined') {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: Number(defaultFolderId) });
              }
              this.showToast('Related pin crawl dispatched for #' + this.pinId + '.');
              await this.loadDossier(true, true);
            } else if (res.status === 409) {
              this.showToast(data?.message || 'Related Pins crawl is already queued for this pin.', 'warning');
            } else if (res.status === 503 && errCode.includes('TOKEN_MISSING')) {
              this.showToast('Fleet dispatch is unavailable because workflow authentication is not configured on this server.', 'error');
            } else if (res.status === 503) {
              this.showToast(data?.message || 'Fleet dispatch service is temporarily unavailable.', 'error');
            } else if (!res.aborted) {
              this.showToast(data?.message || data?.error || res.error || ('Failed to launch related fleet (HTTP ' + res.status + ')'), 'error');
            }
          } finally {
            this.isLaunchingRelatedFleet = false;
          }
        },

        isRelatedNodeSelected(node) { const id = this.getRelatedNodeId(node); return Boolean(id && Array.isArray(this.relatedSelectedIds) && this.relatedSelectedIds.includes(id)); },

        toggleRelatedNodeSelection(node) {
          const id = this.getRelatedNodeId(node);
          if (!id || this.isRelatedNodeTracked(node)) return;
          const cur = Array.isArray(this.relatedSelectedIds) ? this.relatedSelectedIds : [];
          this.relatedSelectedIds = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
        },

        areAllVisibleRelatedSelected() {
          const pageTrackable = this.getPaginatedRelatedNodes().filter((n) => this.getRelatedNodeId(n) && !this.isRelatedNodeTracked(n));
          if (!pageTrackable.length) return false;
          const sel = new Set(Array.isArray(this.relatedSelectedIds) ? this.relatedSelectedIds : []);
          return pageTrackable.every((n) => sel.has(this.getRelatedNodeId(n)));
        },

        toggleSelectAllVisibleRelated() {
          const pageIds = this.getPaginatedRelatedNodes().filter((n) => !this.isRelatedNodeTracked(n)).map((n) => this.getRelatedNodeId(n)).filter(Boolean);
          if (!pageIds.length) return;
          const sel = new Set(Array.isArray(this.relatedSelectedIds) ? this.relatedSelectedIds : []);
          if (pageIds.every((id) => sel.has(id))) { for (const id of pageIds) sel.delete(id); } else { for (const id of pageIds) sel.add(id); }
          this.relatedSelectedIds = Array.from(sel);
        },

        async selectAllFilteredRelated() {
          const seen = new Set();
          const localIds = this.getTrackableFilteredRelatedNodes().map((n) => this.getRelatedNodeId(n)).filter((id) => {
            if (!id || seen.has(id)) return false;
            seen.add(id);
            return true;
          });
          this.relatedSelectedIds = localIds;
          const effTotal = typeof this._getRelatedEffectiveTotal === 'function' ? this._getRelatedEffectiveTotal() : localIds.length;
          const loadedCount = this.getAllRelatedNodes().length;
          if (!this.pinId || effTotal <= loadedCount || typeof this._buildRelatedQueryParams !== 'function') return localIds;

          const allIds = [];
          const allSeen = new Set();
          let offset = 0;
          const batchLimit = 500;
          for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
            const params = this._buildRelatedQueryParams({ limit: batchLimit, offset });
            const res = await this._relatedApiJson('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins?' + params.toString());
            if (!res.ok) break;
            const data = res.data || {};
            const nodes = Array.isArray(data.nodes) ? data.nodes : [];
            for (const n of nodes) {
              const id = this.getRelatedNodeId(n);
              if (!id || allSeen.has(id) || this.isRelatedNodeTracked(n)) continue;
              allSeen.add(id);
              allIds.push(id);
            }
            const totalMatch = Number(data.filtered_total ?? data.total_related_pins ?? nodes.length);
            offset += nodes.length;
            if (nodes.length === 0 || offset >= totalMatch) break;
          }
          if (allIds.length > 0) this.relatedSelectedIds = allIds;
          return this.relatedSelectedIds;
        },

        clearRelatedSelection() { this.relatedSelectedIds = []; },

        async bulkTrackSelectedRelatedPins() {
          if (this.isBulkTrackingRelated || !this.pinId) return;
          const nodes = this.getAllRelatedNodes();
          const trackedSet = new Set(nodes.filter((n) => this.isRelatedNodeTracked(n)).map((n) => this.getRelatedNodeId(n)));
          const targets = Array.from(new Set((Array.isArray(this.relatedSelectedIds) ? this.relatedSelectedIds : []).map((x) => String(x || '').trim()).filter((id) => id && !trackedSet.has(id))));
          if (!targets.length) { this.relatedSelectedIds = []; return this.showToast('All selected pins are already tracked.'); }
          const bulkPayloadCheck = this._buildRelatedTrackPayload({ candidate_pin_ids: targets.slice(0, 1) });
          if (!bulkPayloadCheck) {
            if (typeof this.ensureRelatedCampaignFoldersLoaded === 'function') this.ensureRelatedCampaignFoldersLoaded();
            return this.showToast('Select a destination campaign or Personal Watchlist before tracking.', 'warning');
          }
          this.isBulkTrackingRelated = true;
          let newlyCount = 0; let alreadyCount = 0; let hadError = false; let lastData = null;
          const enrolledIds = new Set();
          try {
            for (let i = 0; i < targets.length; i += 250) {
              const chunk = targets.slice(i, i + 250);
              const res = await this._relatedApiJson('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins/track', {
                method: 'POST',
                json: this._buildRelatedTrackPayload({ candidate_pin_ids: chunk })
              });
              const data = res.data || {};
              if (res.ok) {
                lastData = data;
                const returnedIds = Array.isArray(data.tracked_pin_ids) ? data.tracked_pin_ids : chunk;
                for (const id of returnedIds) enrolledIds.add(String(id));
                newlyCount += Number(data.newly_tracked_count ?? returnedIds.length);
                alreadyCount += Number(data.already_tracked_count ?? 0);
              } else {
                hadError = true;
                if (!res.aborted) {
                  this.showToast(data?.message || data?.error || res.error || ('Bulk track failed (HTTP ' + res.status + ')'), 'error');
                }
                break;
              }
            }
            if (enrolledIds.size > 0) {
              this._applyRelatedTrackResultToNode(enrolledIds, lastData);
              this._updateRelatedTrackedCountSummary(newlyCount, lastData?.tracked_count);
              this.relatedSelectedIds = (this.relatedSelectedIds || []).filter((id) => !enrolledIds.has(id));
              const trackedFid = Number(bulkPayloadCheck.folder_id);
              if (Number.isInteger(trackedFid) && trackedFid > 0 && typeof window !== 'undefined') {
                window.PAE?.emitCampaignCountsUpdated?.({ folder_id: trackedFid });
              }
              if (!hadError) {
                const extra = alreadyCount > 0 ? (' (' + alreadyCount + ' already tracked)') : '';
                const destHint = lastData?.folder_name ? (' in ' + lastData.folder_name) : (lastData?.destination === 'watchlist' ? ' in Personal Watchlist' : '');
                this.showToast('Tracked ' + this.formatNumber(newlyCount) + (newlyCount === 1 ? ' pin' : ' pins') + destHint + extra + '.');
              }
            }
          } finally {
            this.isBulkTrackingRelated = false;
          }
        }`;
}
