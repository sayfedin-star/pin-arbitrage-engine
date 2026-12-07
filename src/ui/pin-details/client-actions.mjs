/**
 * Pin Details Client App — Dossier Loading, Sync, Related Fleet & Annotations Inspector
 * (`src/ui/pin-details/client-actions.mjs`)
 */

export function getPinDetailsClientActionsMembers() {
  return `        async loadDossier(forceRefresh = false, silent = false) {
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
            const qs = forceRefresh ? ('?refresh=true&_ts=' + Date.now()) : ('?_ts=' + Date.now());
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
              this.dossier = data;
              this.errorMessage = '';
              this.isWatchlisted = Boolean(data?.is_watchlisted || data?.watchlist?.is_watchlisted);
              this.watchlistItemId = data?.watchlist_item_id ?? data?.watchlist?.item_id ?? null;
              this.trackedCampaigns = Array.isArray(data?.campaigns)
                ? data.campaigns
                : (Array.isArray(data?.tracked_campaigns) ? data.tracked_campaigns : []);
              this.isDbBusy = Boolean(data?.is_degraded);
              this.rebuildDateMapCache();

              if (data?.is_degraded) {
                this._autoRefreshAttempts = (this._autoRefreshAttempts || 0) + 1;
                if (this._autoRefreshAttempts <= 3) {
                  const delayMs = this._autoRefreshAttempts === 1 ? 1200 : (this._autoRefreshAttempts === 2 ? 3000 : 5000);
                  setTimeout(() => {
                    if (this.pinId === requestPinId) this.loadDossier(true, true);
                  }, delayMs);
                }
              } else {
                this._autoRefreshAttempts = 0;
              }
              this.syncWatchlistStatuses(requestPinId);
              if (this.dossier?.creative?.destination_url && this.dossier.creative.url_global_saves == null) {
                this.hydrateUrlGlobalSaves(this.dossier.creative.destination_url, requestPinId);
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

        async syncWatchlistStatuses(expectedPinId = null) {
          const targetPinId = expectedPinId || this.pinId;
          const creatorUser = this.getCreatorUsername().toLowerCase();
          const domainKey = this.isExternalDomain() ? this.getPinDomain() : '';
          if (!creatorUser && !domainKey) return;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            if (!fetcher) return;
            const res = await fetcher('/api/watchlist?limit=500', { headers: { Accept: 'application/json' } });
            if (!res.ok || targetPinId !== this.pinId) return;
            const data = await res.json().catch(() => ({}));
            const items = Array.isArray(data?.items) ? data.items : [];
            if (creatorUser) {
              this.isCreatorWatchlisted = items.some((it) =>
                String(it?.entity_type || '').toLowerCase() === 'creator' &&
                String(it?.entity_key || '').replace(/^@+/, '').trim().toLowerCase() === creatorUser
              );
            }
            if (domainKey) {
              this.isDomainWatchlisted = items.some((it) =>
                String(it?.entity_type || '').toLowerCase() === 'domain' &&
                String(it?.entity_key || '').trim().toLowerCase() === domainKey
              );
            }
          } catch (_) {}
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
            if (data && data.global_saves !== undefined) {
              if (this.dossier?.creative) {
                this.dossier.creative.url_global_saves = Number(data.global_saves || 0);
              } else if (this.dossier) {
                this.dossier.url_global_saves = Number(data.global_saves || 0);
              }
            }
          } catch (_) {}
        },

        async triggerLiveDeepSync() {
          if (this.isSyncing || !this.pinId) return;
          this.isSyncing = true;
          this.showToast('Syncing live pin telemetry...');
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/sync', { method: 'POST' });
            const data = await res.json().catch(() => ({}));
            if (res.status === 202) {
              this.showToast(data?.message || ('Pin #' + this.pinId + ' sync queued in background.'));
              await this.loadDossier(true, true);
            } else if (res.ok && data?.success !== false) {
              this.showToast('Pin #' + this.pinId + ' synced successfully.');
              this.annotationsIntelData = null;
              this.annotationsIntelPinId = null;
              this.annotationsIntelError = '';
              await this.loadDossier(true);
              if (this.annotationsIntelOpen) await this.loadAnnotationsIntel(true);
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
              this.showToast('Related pin fleet dispatched for #' + this.pinId + runLabel + '.');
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

        activeLiveTags() {
          const list = this.dossier?.creative?.visual_annotations_detailed;
          if (Array.isArray(list) && list.length > 0) {
            return list.filter((t) => t.is_live);
          }
          return (this.dossier?.creative?.visual_annotations || []).map((t) => ({
            name: typeof t === 'object' && t !== null ? (t.name || t.tag || t.label || t.term || '') : t,
            is_live: true
          }));
        },

        async toggleAnnotationsIntel() {
          this.annotationsIntelOpen = !this.annotationsIntelOpen;
          if (this.annotationsIntelOpen) {
            const hasCachedForPin = Boolean(this.annotationsIntelData && this.annotationsIntelPinId === this.pinId);
            if (!hasCachedForPin && !this.annotationsIntelLoading) {
              await this.loadAnnotationsIntel(false);
            }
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
            if (res.ok && data && data.success) {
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

        annotationsIntelRows() {
          return Array.isArray(this.annotationsIntelData?.annotations) ? this.annotationsIntelData.annotations : [];
        },

        formatAnnotationDate(rawDate, fallbackLabel) {
          if (fallbackLabel && typeof fallbackLabel === 'string') return fallbackLabel;
          if (!rawDate) return '—';
          const str = String(rawDate).trim();
          if (!str || str.includes('1970')) return '—';
          const d = /^\\d{10}$/.test(str)
            ? new Date(Number(str) * 1000)
            : (/^\\d{13}$/.test(str) ? new Date(Number(str)) : new Date(str));
          if (isNaN(d.getTime()) || d.getUTCFullYear() <= 1970) return '—';
          return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
        },

        copyAnnotationId(id) {
          if (!id) return;
          this.copyText(String(id), 'Annotation ID');
        },

        copyAllAnnotations() {
          const rows = this.annotationsIntelRows();
          const names = rows.length > 0
            ? rows.map((r) => r?.annotation).filter(Boolean)
            : this.activeLiveTags().map((t) => t?.name).filter(Boolean);
          if (!names.length) {
            this.showToast('No annotations available to copy', 'error');
            return;
          }
          this.copyText(names.join('\\n'), names.length + ' Annotations');
        }`;
}
