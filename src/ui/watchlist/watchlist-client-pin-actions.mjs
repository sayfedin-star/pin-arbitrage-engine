/**
 * src/ui/watchlist/watchlist-client-pin-actions.mjs
 *
 * Watchlist Pin auto-related settings and single/bulk related-pin extraction
 * methods (composed into `watchlist-client-actions.mjs`).
 */

export function getWatchlistClientPinActionsJs() {
  return `
    async loadWatchlistPinSettings(forceRefresh = false) {
      try {
        let data = (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
          ? window.PAE.getBootstrapSlice('workspace_settings')
          : null;
        if (!data || data.success === false) {
          const res = await this._reqFetch('/api/workspaces/settings', { headers: { Accept: 'application/json' } });
          data = await res.json().catch(() => ({}));
          if (!res.ok || !data || data.success === false) return;
        }
        const s = (data.settings && typeof data.settings === 'object') ? data.settings : data;
        const enabled = typeof data.watchlist_pins_auto_related_enabled === 'boolean'
          ? data.watchlist_pins_auto_related_enabled
          : Boolean(s.watchlist_pins_auto_related_enabled);
        const rawLimit = Number(data.watchlist_pins_related_limit ?? s.watchlist_pins_related_limit ?? 30);
        this.watchlistPinsAutoRelatedEnabled = enabled;
        this.watchlistPinsRelatedLimit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(10, Math.round(rawLimit))) : 30;
      } catch (_) {}
    },

    async toggleWatchlistPinsAutoRelated() {
      if (this.isSavingPinsAutoRelated) return;
      const nextVal = !Boolean(this.watchlistPinsAutoRelatedEnabled);
      this.isSavingPinsAutoRelated = true;
      try {
        const res = await this._reqFetch('/api/workspaces/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ watchlist_pins_auto_related_enabled: nextVal })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Failed to update auto-extract setting');
        window.PAE?.invalidateBootstrap?.('workspace_settings');
        const saved = typeof data.watchlist_pins_auto_related_enabled === 'boolean' ? data.watchlist_pins_auto_related_enabled : nextVal;
        this.watchlistPinsAutoRelatedEnabled = saved;
        this.showToast(
          saved ? ('Daily Auto-Extract enabled (up to ' + this.watchlistPinsRelatedLimit + ' watched pins/day)') : 'Daily Auto-Extract disabled for Watchlist Pins',
          'success'
        );
      } catch (err) {
        this.showToast(err.message || 'Could not update Daily Auto-Extract setting', 'error');
      } finally {
        this.isSavingPinsAutoRelated = false;
      }
    },

    async extractWatchlistPinRelated(item) {
      const pinId = String(item?.entity_key || '').trim();
      if (!pinId || this.extractingPinKeys[pinId]) return;
      this.extractingPinKeys[pinId] = true;
      try {
        const res = await this._reqFetch('/api/watchlist/pins/extract-related', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ pin_id: pinId })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Related Pins fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (res.status === 202 || data.dispatched) {
          this.showToast('Related Pins extraction dispatched for Pin #' + pinId + '.', 'success');
          return;
        }
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Failed to extract related pins');
        this.showToast('Extracted ' + Number(data.total_discovered || 0) + ' related pin(s) for Pin #' + pinId + '.', 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Could not extract related pins', 'error');
      } finally {
        this.extractingPinKeys[pinId] = false;
      }
    },

    async extractAllWatchlistPinsRelated() {
      if (this.isBulkExtractingPins) return;
      this.isBulkExtractingPins = true;
      try {
        const res = await this._reqFetch('/api/watchlist/pins/extract-related', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ limit: this.watchlistPinsRelatedLimit })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Related Pins fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Bulk related extraction failed');
        const count = Number(data.seed_count || 0);
        if (count === 0) { this.showToast('No active watchlisted pins to extract.', 'info'); return; }
        if (res.status === 202 || data.dispatched) { this.showToast('Dispatched Related Pins extraction for ' + count + ' watchlisted pin(s).', 'success'); return; }
        this.showToast('Extracted ' + Number(data.total_discovered || 0) + ' related pin(s) across ' + count + ' watchlisted pin(s).', 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Bulk related extraction failed', 'error');
      } finally {
        this.isBulkExtractingPins = false;
      }
    }`;
}
