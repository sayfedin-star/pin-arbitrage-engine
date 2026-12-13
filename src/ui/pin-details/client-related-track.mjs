/**
 * Pin Details Client App — Related Pins Tracking, Bulk Selection, Fleet Dispatch & Hydration
 * (`src/ui/pin-details/client-related-track.mjs`, < 350 LOC)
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
          if (bootFolders !== null) {
            this.v4CampaignFolders = bootFolders;
            this.relatedCampaignOptionsLoaded = true;
            return;
          }
          this.relatedCampaignOptionsLoaded = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            if (!fetcher) return;
            const res = await fetcher('/api/folders?lite=true', { headers: { Accept: 'application/json' } });
            if (res && res.ok) {
              const data = await res.json().catch(() => ({}));
              if (Array.isArray(data?.folders)) this.v4CampaignFolders = data.folders;
            }
          } catch (_) {}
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

        getRelatedNodeTrackedBadge(node) {
          const camps = Array.isArray(node?.tracked_campaigns) ? node.tracked_campaigns : [];
          if (camps.length > 0 && camps[0]?.name) {
            const primary = this.decodeText(camps[0].name).trim();
            return 'Tracked · ' + primary + (camps.length > 1 ? (' +' + (camps.length - 1)) : '');
          }
          return node?.is_watchlisted ? 'Watchlist' : 'Tracked';
        },

        isTrackingRelatedPin(pinIdVal) { const k = String(pinIdVal || '').trim(); return Boolean(k && this.trackingRelatedPinIds[k]); },

        async hydrateRemainingRelatedPins(expectedPinId = null) {
          const targetPinId = expectedPinId || this.pinId;
          const rel = this.dossier?.related_pins;
          const total = Number(rel?.total_related_pins || 0);
          const existing = Array.isArray(rel?.nodes) ? rel.nodes : [];
          if (!targetPinId || existing.length >= total) return;
          const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
          if (!fetcher) return;
          this._relatedHydrateSeq = (this._relatedHydrateSeq || 0) + 1;
          const seq = this._relatedHydrateSeq;
          const seenIds = new Set(existing.map((n) => String(n?.pin_id || n?.candidate_pin_id || '')).filter(Boolean));
          let offset = existing.length;
          for (let page = 0; page < 10 && offset < total; page++) {
            try {
              const res = await fetcher('/api/pins/' + encodeURIComponent(targetPinId) + '/related-pins?limit=500&offset=' + offset);
              if (seq !== this._relatedHydrateSeq || targetPinId !== this.pinId || !this.dossier?.related_pins) return;
              if (!res || !res.ok) break;
              const pageData = await res.json().catch(() => null);
              if (seq !== this._relatedHydrateSeq || targetPinId !== this.pinId || !this.dossier?.related_pins) return;
              if (pageData?.summary && typeof pageData.summary === 'object') {
                this.dossier.related_pins.summary = pageData.summary;
              }
              const batch = Array.isArray(pageData?.nodes)
                ? pageData.nodes
                : (Array.isArray(pageData?.related_pins) ? pageData.related_pins : []);
              if (batch.length === 0) break;
              const added = [];
              for (const n of batch) {
                const pid = String(n?.pin_id || n?.candidate_pin_id || '').trim();
                if (!pid || seenIds.has(pid)) continue;
                seenIds.add(pid);
                added.push(n);
              }
              if (added.length > 0) {
                const prepAdded = typeof this._prepareRelatedNodes === 'function' ? this._prepareRelatedNodes(added) : added;
                const merged = [...(this.dossier.related_pins.nodes || []), ...prepAdded];
                this.dossier.related_pins.nodes = typeof this._freezeLeafRows === 'function'
                  ? this._freezeLeafRows(merged)
                  : ((typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function')
                    ? window.PAE.freezeRows(merged)
                    : merged);
              }
              offset += batch.length;
              if (batch.length < 500) break;
            } catch (_) {
              break;
            }
          }
        },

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
          this.trackingRelatedPinIds = { ...this.trackingRelatedPinIds, [cid]: true };
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins/track', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify(reqPayload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              const updatedNode = this._buildTrackedRelatedNode(node, data);
              this._applyRelatedTrackResultToNode(new Set([cid]), data);
              if (node && typeof node === 'object' && !Object.isFrozen(node)) {
                node.is_tracked = updatedNode.is_tracked;
                node.has_dossier = updatedNode.has_dossier;
                node.is_watchlisted = updatedNode.is_watchlisted;
                if (updatedNode.tracked_campaigns) node.tracked_campaigns = updatedNode.tracked_campaigns;
              }
              if (this.dossier?.related_pins?.summary && typeof this.dossier.related_pins.summary === 'object') {
                const allNodes = typeof this.getAllRelatedNodes === 'function' ? this.getAllRelatedNodes() : [];
                this.dossier.related_pins.summary.tracked_count = allNodes.filter((n) => this.isRelatedNodeTracked(n)).length;
              }
              if (Array.isArray(this.relatedSelectedIds) && this.relatedSelectedIds.includes(cid)) {
                this.relatedSelectedIds = this.relatedSelectedIds.filter((id) => id !== cid);
              }
              const destMsg = data?.folder_name
                ? (' tracked in ' + data.folder_name + '.')
                : (data?.is_watchlisted || data?.destination === 'watchlist' ? ' added to Personal Watchlist.' : ' tracked.');
              this.showToast('Pin #' + cid + destMsg);
            } else {
              this.showToast(data?.message || data?.error || ('Could not track pin #' + cid), 'error');
            }
          } catch (err) {
            this.showToast('Track error: ' + err.message, 'error');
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
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const payload = {};
            const defaultFolderId = this.originFolderId || this.uniqueTrackedCampaigns?.[0]?.folder_id || null;
            if (defaultFolderId) payload.folder_id = Number(defaultFolderId);
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins/crawl', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            const errCode = String(data?.error || data?.code || '').toUpperCase();
            if (res.status === 202 || (res.ok && data?.success !== false)) {
              const runLabel = data?.run?.id ? (' (Run #' + data.run.id + ')') : '';
              this.showToast('Related pin crawl dispatched for #' + this.pinId + runLabel + '.');
              await this.loadDossier(true, true);
            } else if (res.status === 503 && errCode.includes('TOKEN_MISSING')) {
              this.showToast('Fleet dispatch is unavailable because workflow authentication is not configured on this server.', 'error');
            } else if (res.status === 503) {
              this.showToast(data?.message || 'Fleet dispatch service is temporarily unavailable.', 'error');
            } else {
              this.showToast(data?.message || data?.error || ('Failed to launch related fleet (HTTP ' + res.status + ')'), 'error');
            }
          } catch (err) {
            this.showToast('Fleet launch error: ' + err.message, 'error');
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

        selectAllFilteredRelated() {
          const seen = new Set();
          this.relatedSelectedIds = this.getTrackableFilteredRelatedNodes().map((n) => this.getRelatedNodeId(n)).filter((id) => { if (!id || seen.has(id)) return false; seen.add(id); return true; });
        },

        clearRelatedSelection() { this.relatedSelectedIds = []; },

        async bulkTrackSelectedRelatedPins() {
          if (this.isBulkTrackingRelated || !this.pinId) return;
          const nodes = this.getAllRelatedNodes();
          const trackedSet = new Set(nodes.filter((n) => this.isRelatedNodeTracked(n)).map((n) => this.getRelatedNodeId(n)));
          const targets = Array.from(new Set((Array.isArray(this.relatedSelectedIds) ? this.relatedSelectedIds : []).map((x) => String(x || '').trim()).filter((id) => id && !trackedSet.has(id))));
          if (!targets.length) { this.relatedSelectedIds = []; return this.showToast('All selected pins are already tracked.'); }
          if (!this._buildRelatedTrackPayload({ candidate_pin_ids: targets.slice(0, 1) })) {
            if (typeof this.ensureRelatedCampaignFoldersLoaded === 'function') this.ensureRelatedCampaignFoldersLoaded();
            return this.showToast('Select a destination campaign or Personal Watchlist before tracking.', 'warning');
          }
          this.isBulkTrackingRelated = true;
          const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
          let newlyCount = 0; let alreadyCount = 0; let hadError = false; let lastData = null;
          const enrolledIds = new Set();
          try {
            for (let i = 0; i < targets.length; i += 250) {
              const chunk = targets.slice(i, i + 250);
              const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins/track', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(this._buildRelatedTrackPayload({ candidate_pin_ids: chunk }))
              });
              const data = await res.json().catch(() => ({}));
              if (res.ok && data?.success !== false) {
                lastData = data;
                const returnedIds = Array.isArray(data.tracked_pin_ids) ? data.tracked_pin_ids : chunk;
                for (const id of returnedIds) enrolledIds.add(String(id));
                newlyCount += Number(data.newly_tracked_count ?? returnedIds.length);
                alreadyCount += Number(data.already_tracked_count ?? 0);
              } else {
                hadError = true;
                this.showToast(data?.message || data?.error || ('Bulk track failed (HTTP ' + res.status + ')'), 'error');
                break;
              }
            }
            if (enrolledIds.size > 0) {
              this._applyRelatedTrackResultToNode(enrolledIds, lastData);
              const updatedNodes = this.getAllRelatedNodes();
              if (this.dossier?.related_pins?.summary && typeof this.dossier.related_pins.summary === 'object') {
                this.dossier.related_pins.summary.tracked_count = updatedNodes.filter((n) => this.isRelatedNodeTracked(n)).length;
              }
              this.relatedSelectedIds = (this.relatedSelectedIds || []).filter((id) => !enrolledIds.has(id));
              if (!hadError) {
                const extra = alreadyCount > 0 ? (' (' + alreadyCount + ' already tracked)') : '';
                const destHint = lastData?.folder_name ? (' in ' + lastData.folder_name) : (lastData?.destination === 'watchlist' ? ' in Personal Watchlist' : '');
                this.showToast('Tracked ' + this.formatNumber(newlyCount) + (newlyCount === 1 ? ' pin' : ' pins') + destHint + extra + '.');
              }
            }
          } catch (err) {
            this.showToast('Bulk track error: ' + err.message, 'error');
          } finally {
            this.isBulkTrackingRelated = false;
          }
        }`;
}
