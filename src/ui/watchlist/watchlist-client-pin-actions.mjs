/**
 * src/ui/watchlist/watchlist-client-pin-actions.mjs
 *
 * Watchlist Pin single, selected-batch, and watchlist-all related-pin extraction
 * methods calling canonical `POST /api/related-pins/extract` (composed into `watchlist-client-actions.mjs`).
 */

export function getWatchlistClientPinActionsJs() {
  return `
    async extractWatchlistPinRelated(item) {
      const pinId = String(item?.entity_key || '').trim();
      if (!pinId || this.extractingPinKeys[pinId]) return;
      this.extractingPinKeys[pinId] = true;
      try {
        const res = await this._reqFetch('/api/related-pins/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ pin_ids: [pinId] })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) {
          this.showToast(data.message || ('Related Pins crawl is already queued for Pin #' + pinId + '.'), 'warning');
          return;
        }
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Related Pins fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (res.status === 202 || data.dispatched) {
          this.showToast('Related Pins extraction dispatched for Pin #' + pinId + '.', 'success');
          return;
        }
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Failed to extract related pins');
        this.showToast('Related Pins extraction dispatched for Pin #' + pinId + '.', 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not extract related pins', 'error');
      } finally {
        this.extractingPinKeys[pinId] = false;
      }
    },

    async extractSelectedWatchlistPinsRelated() {
      if (this.isBulkExtractingPins) return;
      const selSet = new Set((this.selectedPinIds || []).map((x) => String(x)));
      const pinIds = Array.from(new Set(
        (this.items || [])
          .filter((it) => it && it.entity_type === 'pin' && selSet.has(String(it.id)) && it.pin_is_removed_404 !== true)
          .map((it) => String(it.entity_key || '').trim())
          .filter((pid) => /^\\d{10,30}$/.test(pid))
      ));
      if (pinIds.length === 0) {
        this.showToast('Select at least one active watchlisted pin first.', 'warning');
        return;
      }
      if (pinIds.length > 50) {
        this.showToast('Select up to 50 pins per Related Pins extraction batch.', 'warning');
        return;
      }
      this.isBulkExtractingPins = true;
      try {
        const res = await this._reqFetch('/api/related-pins/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ pin_ids: pinIds })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) {
          this.showToast(data.message || 'Related Pins crawl is already queued for the selected pin(s).', 'warning');
          return;
        }
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Related Pins fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Selected related extraction failed');
        const count = Number(data.seed_count ?? pinIds.length);
        const skippedLeased = Number(data.skipped_leased_count || 0);
        this.showToast('Dispatched Related Pins extraction for ' + count + ' selected pin(s)' + (skippedLeased > 0 ? (' (' + skippedLeased + ' already leased)') : '') + '.', 'success');
        this.clearTabSelection('pin');
      } catch (err) {
        this.showToast(err.message || 'Selected related extraction failed', 'error');
      } finally {
        this.isBulkExtractingPins = false;
      }
    },

    async extractAllWatchlistPinsRelated() {
      if (this.isBulkExtractingPins) return;
      this.isBulkExtractingPins = true;
      try {
        const res = await this._reqFetch('/api/related-pins/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ scope: 'watchlist_all' })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && (data.error === 'NO_ELIGIBLE_WATCHLIST_PINS' || data.code === 'NO_ELIGIBLE_WATCHLIST_PINS')) {
          this.showToast('No active watchlisted pins to extract.', 'info');
          return;
        }
        if (res.status === 409) {
          this.showToast(data.message || 'Related Pins crawl is already queued for active watchlisted pins.', 'warning');
          return;
        }
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Related Pins fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Bulk related extraction failed');
        const count = Number(data.seed_count || 0);
        if (count === 0) { this.showToast('No active watchlisted pins to extract.', 'info'); return; }
        const skippedLeased = Number(data.skipped_leased_count || 0);
        this.showToast('Dispatched Related Pins extraction for ' + count + ' watchlisted pin(s)' + (skippedLeased > 0 ? (' (' + skippedLeased + ' already leased)') : '') + '.', 'success');
      } catch (err) {
        this.showToast(err.message || 'Bulk related extraction failed', 'error');
      } finally {
        this.isBulkExtractingPins = false;
      }
    }`;
}
