/**
 * Pin Details Client App — Dossier Loading, Sync, Related Fleet & Annotations Inspector
 * (`src/ui/pin-details/client-actions.mjs`, <= 340 LOC)
 */

export function getPinDetailsClientActionsMembers() {
  return `        isSyncingRepins: false,
        isEnrichingDomain: false,
        isRecheckingAnnotations: false,

        _applyDossierData(data) {
          this._relatedHydrateSeq = (this._relatedHydrateSeq || 0) + 1;
          this.dossier = data;
          this.errorMessage = '';
          this.isDbBusy = false;
          this.isWatchlisted = Boolean(data?.watchlist?.is_watchlisted);
          this.watchlistItemId = data?.watchlist?.item_id ?? null;
          this.isCreatorWatchlisted = Boolean(data?.creator_summary?.is_watchlisted);
          this.isDomainWatchlisted = Boolean(data?.domain_summary?.is_watchlisted);
          this.trackedCampaigns = Array.isArray(data?.campaigns) ? data.campaigns : [];
          this.rebuildDateMapCache();
          if (typeof this.rebuildPinTaxonomyStore === 'function') {
            this.rebuildPinTaxonomyStore(data);
          }
          if (typeof this.clearRelatedSelection === 'function') {
            this.clearRelatedSelection();
          }
          if (typeof this.syncDefaultRelatedTargetCampaign === 'function') {
            this.syncDefaultRelatedTargetCampaign();
          }
          const relTotal = Number(data?.related_pins?.total_related_pins || 0);
          const relLoaded = Array.isArray(data?.related_pins?.nodes) ? data.related_pins.nodes.length : 0;
          if (relTotal > relLoaded && relLoaded > 0) {
            this.hydrateRemainingRelatedPins(this.pinId);
          }
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
            });
          }
        },

        async loadDossier(forceRefresh = false, silent = false) {
          if (!this._dossierGate) {
            this._dossierGate = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.createRequestGate === 'function')
              ? window.PAE.createRequestGate()
              : {
                  _seq: 0,
                  next() {
                    const s = ++this._seq;
                    return { seq: s, signal: undefined, isCurrent: () => s === this._seq };
                  }
                };
          }
          const req = this._dossierGate.next();
          if (!silent) {
            this.loading = true;
            this.errorMessage = '';
          }
          if (silent) this.isSilentRefreshing = true;
          const requestPinId = this.pinId;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            if (!fetcher) return;
            const params = [];
            if (this.originKeywordId) params.push('keyword_id=' + encodeURIComponent(String(this.originKeywordId)));
            if (forceRefresh) params.push('refresh=true');
            params.push('_ts=' + Date.now());
            const qs = '?' + params.join('&');
            const timeoutSig = (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') ? AbortSignal.timeout(12000) : undefined;
            const combinedSig = (req.signal && timeoutSig && typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function')
              ? AbortSignal.any([req.signal, timeoutSig])
              : (req.signal || timeoutSig);
            const res = await fetcher('/api/pins/' + encodeURIComponent(requestPinId) + qs, {
              cache: 'no-store',
              headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
              signal: combinedSig
            });
            if (!req.isCurrent() || requestPinId !== this.pinId) return;
            if (res.ok) {
              const data = await res.json().catch(() => null);
              if (!req.isCurrent() || requestPinId !== this.pinId) return;
              if (!data || data.success === false) {
                this.isDbBusy = Boolean(data?.error === 'DB_UNAVAILABLE');
                this.errorMessage = data?.message || data?.error || 'Failed to parse pin dossier response.';
                if (!silent) {
                  this.dossier = null;
                  this.showToast(this.errorMessage, 'error');
                }
                return;
              }
              this._applyDossierData(data);

              if (!data?.domain_summary?.is_linkless && data?.creative?.destination_url && data.creative.url_global_saves == null) {
                this.hydrateUrlGlobalSaves(data.creative.destination_url, requestPinId);
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.isDbBusy = (res.status === 503);
              const defaultMsg = res.status === 503
                ? 'Database is temporarily busy. Please retry.'
                : (res.status === 404
                  ? ('Pin #' + requestPinId + ' was not found in this workspace.')
                  : ('Failed to load pin dossier (HTTP ' + res.status + ').'));
              this.errorMessage = errData?.message || errData?.error || defaultMsg;
              if (!silent) {
                this.dossier = null;
                this.showToast(this.errorMessage, 'error');
              }
            }
          } catch (e) {
            if (!silent) {
              this.dossier = null;
              this.isDbBusy = false;
              this.errorMessage = e?.message || 'Network error loading pin dossier.';
              this.showToast('Network error loading pin dossier', 'error');
            }
          } finally {
            if (!silent) this.loading = false;
            this.isSilentRefreshing = false;
            if (typeof this.$nextTick === 'function') {
              this.$nextTick(() => {
                if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
              });
            }
          }
        },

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
                this.dossier.related_pins.nodes = [...(this.dossier.related_pins.nodes || []), ...added];
              }
              offset += batch.length;
              if (batch.length < 500) break;
            } catch (_) {
              break;
            }
          }
        },

        async hydrateUrlGlobalSaves(url, expectedPinId = null) {
          if (!url) return;
          const targetPinId = expectedPinId || this.pinId;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            if (!fetcher) return;
            const res = await fetcher('/api/urls/global-saves?url=' + encodeURIComponent(url));
            if (targetPinId !== this.pinId || !res.ok) return;
            const data = await res.json().catch(() => null);
            if (data?.success && data.global_saves !== undefined && this.dossier?.creative) {
              this.dossier.creative.url_global_saves = Number(data.global_saves || 0);
            }
          } catch (_) {}
        },

        async triggerLiveDeepSync() {
          if (this.isSyncing || this.isSyncingRepins || !this.pinId) return;
          this.isSyncing = true;
          this.showToast('Syncing live pin telemetry...');
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ mode: 'deep' })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 202) {
              this.showToast(data?.message || ('Pin #' + this.pinId + ' sync queued in background.'));
              await this.loadDossier(true, true);
            } else if (res.ok && data?.success !== false) {
              this.annotationsIntelData = null;
              this.annotationsIntelPinId = null;
              this.annotationsIntelError = '';
              const hasFullDossier = Boolean(
                data?.dossier && data.dossier.success === true && data.dossier.pin_id && data.dossier.creative && !this.originKeywordId
              );
              if (hasFullDossier) {
                this._applyDossierData(data.dossier);
              } else {
                await this.loadDossier(true, true);
              }
              this.showToast('Pin #' + this.pinId + ' synced successfully.');
            } else if (res.status === 429) {
              const waitHint = data?.retry_after ? (' Retry in ' + data.retry_after + 's.') : '';
              this.showToast(data?.message || ('Pinterest rate limit active.' + waitHint), 'error');
            } else if (res.status === 503) {
              this.showToast(data?.message || 'Sync service is currently unavailable. Please retry shortly.', 'error');
            } else {
              this.showToast(data?.message || data?.error || ('Sync failed (HTTP ' + res.status + ')'), 'error');
            }
          } catch (err) {
            this.showToast('Sync error: ' + err.message, 'error');
          } finally {
            this.isSyncing = false;
          }
        },

        async triggerRefreshRepins() {
          if (this.isSyncingRepins || this.isSyncing || !this.pinId) return;
          this.isSyncingRepins = true;
          this.showToast('Refreshing repins via Pidgets...');
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ mode: 'repins' })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              const hasFullDossier = Boolean(
                data?.dossier && data.dossier.success === true && data.dossier.pin_id && data.dossier.creative && !this.originKeywordId
              );
              if (hasFullDossier) {
                this._applyDossierData(data.dossier);
              } else {
                await this.loadDossier(true, true);
              }
              const repinsVal = this.dossier?.creative?.repin_count ?? data?.pin?.repin_count;
              const repLabel = repinsVal != null ? (this.formatNumber(repinsVal) + ' repins') : 'repins updated';
              this.showToast('Pin #' + this.pinId + ' refreshed (' + repLabel + ').');
            } else if (res.status === 429) {
              const waitHint = data?.retry_after ? (' Retry in ' + data.retry_after + 's.') : '';
              this.showToast(data?.message || ('Pidgets rate limit active.' + waitHint), 'error');
            } else {
              this.showToast(data?.message || data?.error || ('Repin refresh failed (HTTP ' + res.status + ')'), 'error');
            }
          } catch (err) {
            this.showToast('Repin refresh error: ' + err.message, 'error');
          } finally {
            this.isSyncingRepins = false;
          }
        },

        async triggerPidgetsRepinSync() {
          return this.triggerRefreshRepins();
        },

        async trackRelatedPin(node) {
          const cid = String(node?.pin_id || node?.candidate_pin_id || '').trim();
          if (!cid || !this.pinId || this.trackingRelatedPinIds[cid]) return;
          this.trackingRelatedPinIds = { ...this.trackingRelatedPinIds, [cid]: true };
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const reqPayload = typeof this._buildRelatedTrackPayload === 'function'
              ? this._buildRelatedTrackPayload({ candidate_pin_id: cid })
              : { candidate_pin_id: cid };
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins/track', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify(reqPayload)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              if (typeof this._applyRelatedTrackResultToNode === 'function') {
                this._applyRelatedTrackResultToNode(node, data);
              } else {
                node.is_tracked = true;
                node.has_dossier = true;
                node.is_watchlisted = true;
              }
              if (this.dossier?.related_pins?.summary && typeof this.dossier.related_pins.summary === 'object') {
                const allNodes = typeof this.getAllRelatedNodes === 'function' ? this.getAllRelatedNodes() : [];
                this.dossier.related_pins.summary.tracked_count = allNodes.filter((n) => this.isRelatedNodeTracked(n)).length;
              }
              if (Array.isArray(this.relatedSelectedIds) && this.relatedSelectedIds.includes(cid)) {
                this.relatedSelectedIds = this.relatedSelectedIds.filter((id) => id !== cid);
              }
              const destMsg = data?.folder_name ? (' tracked in ' + data.folder_name + '.') : ' tracked & added to Watchlist.';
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

        async enrichPinDomain(force = false) {
          const domain = this.getPinDomain();
          if (!domain || this.isEnrichingDomain) return;
          this.isEnrichingDomain = true;
          this.showToast('Enriching WHOIS & ads.txt for ' + domain + '...');
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/domains/enrich', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ domain, pin_id: this.pinId, force: Boolean(force) })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false && data?.facts) {
              if (!this.dossier) this.dossier = {};
              if (!this.dossier.domain_summary) this.dossier.domain_summary = { clean_domain: domain, is_linkless: false };
              this.dossier.domain_summary.facts = data.facts;
              this.showToast('Enriched ' + domain + ' (' + (data.facts.ad_network || 'checked') + ').');
            } else {
              this.showToast(data?.message || data?.error || ('Domain enrichment failed (HTTP ' + res.status + ')'), 'error');
            }
          } catch (err) {
            this.showToast('Domain enrichment error: ' + err.message, 'error');
          } finally {
            this.isEnrichingDomain = false;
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

        async recheckPinAnnotations() {
          if (this.isRecheckingAnnotations || !this.pinId) return;
          this.isRecheckingAnnotations = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/annotations/recheck', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: '{}'
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              this.annotationsIntelData = null;
              this.annotationsIntelPinId = null;
              this.annotationsIntelError = '';
              if (data?.dossier?.success && data.dossier.creative && !this.originKeywordId) {
                this._applyDossierData(data.dossier);
              } else {
                if (this.dossier?.creative) {
                  if (data.checked_at) this.dossier.creative.deep_dna_checked_at = data.checked_at;
                  if (Array.isArray(data.visual_annotations) && data.visual_annotations.length > 0) {
                    this.dossier.creative.visual_annotations = data.visual_annotations;
                  }
                }
                await this.loadDossier(true, true);
              }
              const cnt = Number(data?.annotations_count ?? this.activeLiveTags().length ?? 0);
              this.showToast(cnt > 0 ? ('Found ' + cnt + ' Vision Tags via PinResource.') : 'Stage-1 check completed (0 Vision Tags on Pinterest).');
            } else if (res.status === 429) {
              const waitHint = data?.retry_after ? (' Retry in ' + data.retry_after + 's.') : '';
              this.showToast(data?.message || ('Pinterest rate limit active.' + waitHint), 'error');
            } else {
              this.showToast(data?.message || data?.error || ('Annotation re-check failed (HTTP ' + res.status + ')'), 'error');
            }
          } catch (err) {
            this.showToast('Annotation re-check error: ' + err.message, 'error');
          } finally {
            this.isRecheckingAnnotations = false;
          }
        },

        activeLiveTags() {
          const list = this.dossier?.creative?.visual_annotations_detailed;
          if (Array.isArray(list) && list.length > 0) return list.filter((t) => t.is_live);
          return (this.dossier?.creative?.visual_annotations || []).map((t) => ({
            name: typeof t === 'object' && t !== null ? (t.name || t.tag || t.label || t.term || '') : t,
            is_live: true
          }));
        },

        async toggleAnnotationsIntel() {
          this.annotationsIntelOpen = !this.annotationsIntelOpen;
          if (this.annotationsIntelOpen && !(this.annotationsIntelData && this.annotationsIntelPinId === this.pinId) && !this.annotationsIntelLoading) {
            await this.loadAnnotationsIntel(false);
          }
        },

        async loadAnnotationsIntel(forceRefresh = false) {
          if (!this.pinId || this.annotationsIntelLoading) return;
          this.annotationsIntelLoading = true;
          this.annotationsIntelError = '';
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            if (!fetcher) return;
            const qs = forceRefresh ? ('?refresh=true&_ts=' + Date.now()) : '';
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/annotations-intel' + qs, {
              cache: 'no-store',
              headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
              signal: (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') ? AbortSignal.timeout(20000) : undefined
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              this.annotationsIntelData = data;
              this.annotationsIntelPinId = this.pinId;
            } else {
              this.annotationsIntelError = data?.message || data?.error || ('Failed to inspect annotations (HTTP ' + res.status + ')');
            }
          } catch (err) {
            this.annotationsIntelError = err?.message || 'Network error while loading annotations intelligence';
          } finally {
            this.annotationsIntelLoading = false;
          }
        },

        annotationsIntelRows() { return Array.isArray(this.annotationsIntelData?.annotations) ? this.annotationsIntelData.annotations : []; },

        copyAllAnnotations() {
          const rows = this.annotationsIntelRows();
          const names = rows.length > 0 ? rows.map((r) => r?.annotation).filter(Boolean) : this.activeLiveTags().map((t) => t?.name).filter(Boolean);
          if (!names.length) return this.showToast('No annotations available to copy', 'error');
          this.copyText(names.join('\\n'), names.length + ' Annotations');
        }`;
}
