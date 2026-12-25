/**
 * Taxonomy Studio Display Formatters (`src/ui/shared/taxonomy-studio-formatters-client.mjs`, pure leaf, 0 imports).
 * Pure client JS snippet composed by `taxonomy-studio-inspector-client.mjs`: honest signal formatting,
 * pin-card age/velocity/annotation helpers and telemetry text, delegating to `window.PAE.*` when present.
 */

export function getTaxonomyStudioFormatterMembers() {
  return `        taxStudio404Cls: 'px-1 py-0.2 rounded text-[9px] kw-n font-semibold bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300 border border-rose-200 dark:border-rose-800',
        taxStudioOkCls: 'px-1.5 py-0.2 rounded text-[9px] kw-n bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800',
        taxStudioWarnCls: 'px-2 py-0.5 rounded-md text-[10px] kw-n bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800',

        _taxPae(fn) {
          const P = typeof window !== 'undefined' ? window.PAE : null;
          return (P && typeof P[fn] === 'function') ? P[fn].bind(P) : null;
        },
        _taxDec(v) { return typeof this.decodeText === 'function' ? this.decodeText(v) : String(v ?? ''); },
        _taxNormTerm(v) { return String(v ?? '').trim().toLowerCase().replace(/[-_\\s]+/g, ' '); },
        _taxFmtNum(v) {
          if (typeof this.formatNumber === 'function') return this.formatNumber(v);
          const f = this._taxPae('formatNumber');
          if (f) return f(v);
          if (v === null || v === undefined || v === '') return '—';
          const n = Number(v);
          return Number.isFinite(n) ? (Math.round(n) || 0).toLocaleString('en-US') : '—';
        },
        taxStudioFormatNon100Pct(pct, num, den) {
          const f = this._taxPae('formatNon100Pct') || (typeof this.formatNon100Pct === 'function' ? this.formatNon100Pct.bind(this) : null);
          if (f) return f(pct, num, den);
          const d = Number(den); const n = Number(num);
          if (den != null && Number.isFinite(d) && d > 0 && num != null && Number.isFinite(n)) {
            if (n >= d) return '100%';
            if (n <= 0) return '0%';
            return String(Math.min(99.9, Math.floor(((n / d) * 100 + 1e-9) * 10) / 10)) + '%';
          }
          const v = Number(pct);
          if (!Number.isFinite(v) || v <= 0) return '0%';
          if (v >= 100) return '100%';
          return String(Math.min(99.9, Math.floor((v + 1e-9) * 10) / 10)) + '%';
        },
        taxStudioFormatVel(v) {
          const f = this._taxPae('formatRelatedVelocity');
          if (f) return f(v);
          return (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? '—' : (Number(v) <= 0 ? '0/d' : ('+' + (Math.round(Number(v) * 10) / 10) + '/d'));
        },
        taxStudioVelCls(v) {
          return (v !== null && v !== undefined && v !== '' && Number(v) > 0)
            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800'
            : 'kw-p kw-m';
        },
        taxStudioFormatUpdated() {
          const ts = Date.parse(this.taxStudioTelemetry?.last_synced_at || this.taxStudioTelemetry?.last_updated_at || this.activeFolder?.taxonomy_last_synced_at || '');
          if (!Number.isFinite(ts)) return 'Not synced yet';
          const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
          if (mins < 1) return 'Synced just now';
          if (mins < 60) return 'Synced ' + mins + 'm ago';
          const hrs = Math.floor(mins / 60);
          if (hrs < 24) return 'Synced ' + hrs + 'h ago';
          const days = Math.floor(hrs / 24);
          return days < 30 ? ('Synced ' + days + 'd ago') : ('Synced ' + new Date(ts).toISOString().slice(0, 10));
        },
        get taxStudioIsDay1Campaign() {
          const t = this.taxStudioTelemetry || {};
          return Number(t.total_pins || 0) > 0 && t.velocity_ready_pins != null && Number(t.velocity_ready_pins) === 0;
        },
        taxStudioHeaderMappedText() {
          const t = this.taxStudioTelemetry || {};
          const slugs = Number(t.total_unique_slugs || 0);
          const cov = this.taxStudioFormatNon100Pct(t.coverage_pct || 0, slugs > 0 ? (t.mapped_count || 0) : null, slugs > 0 ? slugs : null);
          return this._taxFmtNum(t.mapped_count || 0) + ' / ' + this._taxFmtNum(slugs) + ' mapped (' + cov + ')';
        },
        taxStudioHeaderModeText() {
          const m = String(this.taxStudioTelemetry?.execution_mode || '').trim().toLowerCase();
          return (m === 'direct' || m === 'local') ? 'Direct' : 'Fleet';
        },
        taxStudioSyncBtnText() {
          if (this.taxStudioSyncing) return 'Syncing…';
          return Number(this.taxStudioSyncCooldownSec || 0) > 0 ? ('Queued (' + this.taxStudioSyncCooldownSec + 's)') : 'Sync Now';
        },
        taxStudioSurfaceCntText(key) {
          if (key === 'related' && !this.taxStudioIncludeRelated) return 'Off';
          const v = (this.taxStudioSurfaceCounts || {})[key];
          if (this.taxStudioLoading && !this.taxStudioLoaded && v == null) return '—';
          return this._taxFmtNum(v ?? 0);
        },
        taxStudioSurfaceBtnCls(key) {
          if (key === 'related' && !this.taxStudioIncludeRelated) return 'kw-w kw-m border-dashed opacity-65';
          return this.taxStudioSurface === key ? 'kw-pri border-transparent font-semibold' : 'kw-btn';
        },
        taxStudioCapsuleCls(cap) {
          if (this.taxStudioBranchFilter === cap?.path) return 'kw-pri border-transparent';
          if (cap?.kind === 'unmapped') return 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800 hover:border-slate-400';
          return 'kw-w kw-t hover:border-slate-400 dark:hover:border-slate-600';
        },
        taxStudioShareText(row) {
          const totalPins = Number(this.taxStudioTelemetry?.total_pins || 0);
          const pc = row?.pin_count != null ? Number(row.pin_count) : null;
          const okRatio = totalPins > 0 && pc !== null && Number.isFinite(pc) && pc <= totalPins;
          return this.taxStudioFormatNon100Pct(row?.share_pct || 0, okRatio ? pc : null, okRatio ? totalPins : null);
        },
        taxStudioCapCntText(cap) {
          const totalPins = Number(this.taxStudioTelemetry?.total_pins || 0);
          const pc = Number(cap?.pin_count || 0);
          const hasShare = (cap?.share_pct != null && Number(cap.share_pct) > 0) || (totalPins > 0 && pc > 0 && pc <= totalPins);
          if (!hasShare) return this._taxFmtNum(pc);
          const okRatio = totalPins > 0 && cap?.pin_count != null && pc <= totalPins;
          return this._taxFmtNum(pc) + ' · ' + this.taxStudioFormatNon100Pct(cap?.share_pct, okRatio ? pc : null, okRatio ? totalPins : null);
        },
        taxStudioNodeCovText(node) {
          const tc = Number(node?.term_count || 0);
          const mc = node?.mapped_count != null ? Number(node.mapped_count) : null;
          const okRatio = tc > 0 && mc !== null && Number.isFinite(mc) && mc <= tc;
          return this.taxStudioFormatNon100Pct(node?.coverage_pct || 0, okRatio ? mc : null, okRatio ? tc : null) + ' cov · ' + this._taxFmtNum(tc) + ' terms';
        },
        taxStudioBranchText(r) { return r?.branch || 'Unmapped'; },
        taxStudioTopScopeText() {
          if ((this.taxStudioSurface || 'all') === 'all') return 'Unit: merged pin tags + keyword expansions across all surfaces';
          const s = (this.taxStudioSurfaces || []).find((x) => x.key === this.taxStudioSurface);
          return 'Unit: pin annotations on ' + (s ? s.label : this.taxStudioSurface);
        },
        taxStudioIsTermTracked(rowOrTerm) {
          const map = this.taxStudioTrackedSlugs || {};
          if (rowOrTerm && typeof rowOrTerm === 'object') {
            if (rowOrTerm.is_tracked) return true;
            const a = this._taxNormTerm(rowOrTerm.slug), b = this._taxNormTerm(rowOrTerm.track_term || rowOrTerm.label);
            return Boolean((a && map[a]) || (b && map[b]));
          }
          const k = this._taxNormTerm(rowOrTerm);
          return Boolean(k && map[k]);
        },
        taxStudioRowCls(key) { return this.taxStudioIsInspecting(key) ? 'bg-slate-100 dark:bg-slate-800/80' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'; },
        taxStudioTabBtnCls(key) { return this.taxStudioActiveTab === key ? 'kw-pri font-semibold' : 'kw-btn'; },
        taxStudioPairsModeCls(m) { return this.taxStudioPairsMode === m ? 'kw-pri font-semibold' : 'kw-btn'; },
        taxStudioPagerText() {
          const m = this.taxStudioActiveTabMeta || { page: 1, total_pages: 1, total: 0 };
          return 'Page ' + m.page + ' / ' + m.total_pages + ' · ' + this._taxFmtNum(m.total) + ' rows';
        },
        taxStudioPinsPagerText() { return 'Page ' + this.taxStudioPinsPage + ' / ' + this.taxStudioPinsTotalPages; },
        taxStudioEmptyTuplesText() {
          return this.taxStudioPairsMode === 'triplets' ? 'No co-occurring 3-tag triplets found on this surface yet.' : 'No co-occurring 2-tag pairs found on this surface yet.';
        },
        taxStudioFormatAvgVel(v) { const n = (v && typeof v === 'object') ? v.velocity_avg : v; return (n === null || n === undefined || n === '' || !Number.isFinite(Number(n))) ? '' : ('avg ' + this.taxStudioFormatVel(n)); },
        taxStudioFormatAvgSaves(v) { return (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? '' : ('avg ' + this._taxFmtNum(v)); },
        taxStudioFormatLift(v) { const n = Number(v); return (!Number.isFinite(n) || n <= 0) ? '—' : ((Math.round(n * 10) / 10) + 'x'); },
        taxStudioFormatPairMeta(row) {
          const parts = [];
          if (this.taxStudioContext === 'campaign' && Number(row?.kw_count || 0) > 0) parts.push(this._taxFmtNum(row.kw_count) + ' kw');
          parts.push(this._taxFmtNum(row?.domain_count || 0) + ' domains');
          return parts.join(' · ');
        },
        taxStudioFormatAnchorVol(row) {
          const v = row?.anchor_volume ?? row?.search_volume;
          const f = this._taxPae('formatKeywordSearchVolume');
          if (f) return f(v);
          return (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0) ? this._taxFmtNum(v) : '—';
        },
        taxStudioAnchorVolSource(row) {
          const src = String(row?.anchor_volume_source || '').trim();
          return src === 'direct' ? 'Direct vol' : (src === 'constituent' ? 'Peak tag' : '');
        },
        taxStudioAnchorVolTitle(row) {
          if (row?.anchor_volume_source === 'direct') return 'Direct phrase search volume';
          return row?.anchor_volume_label ? ('Peak constituent: ' + this._taxDec(row.anchor_volume_label)) : null;
        },
        taxStudioPinTitle(pin) { return this._taxDec(pin?.title || ('Pin #' + (pin?.pin_id || ''))); },
        taxStudioFormatPinVel(pin) {
          if (pin?.is_tombstoned) return 'Removed';
          const f = this._taxPae('formatVelocitySafe');
          if (f) return f(pin?.daily_save_velocity, { is_day1_blocked: Boolean(pin?.is_day1_blocked), day1Label: 'Day 1' });
          return pin?.is_day1_blocked ? 'Day 1' : (pin?.daily_save_velocity == null ? '—' : this.taxStudioFormatVel(pin.daily_save_velocity));
        },
        taxStudioPinVelTitle(pin) { return (pin?.is_day1_blocked && pin?.daily_save_velocity == null) ? 'First 24h tracking window — velocity calculates tomorrow' : null; },
        taxStudioFormatPinAge(pin) {
          const raw = pin?.pin_age_days ?? pin?.created_at_pinterest;
          if (raw === null || raw === undefined || raw === '') return '';
          const f = this._taxPae('formatAge');
          const n = Number(raw);
          const age = f ? f(raw, { months: true }) : (Number.isFinite(n) ? (Math.max(0, Math.floor(n)) + 'd') : '');
          if (!age || age === '—') return '';
          const ts = Date.parse(pin?.created_at_pinterest || '');
          const ym = Number.isFinite(ts) ? new Date(ts).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
          return 'Age: ' + age + (ym ? ' · ' + ym : '');
        },
        taxStudioPinCreatedTitle(pin) { const iso = String(pin?.created_at_pinterest || ''); return iso ? ('Created on Pinterest: ' + iso.slice(0, 10)) : null; },
        taxStudioFormatCreationMethod(pin) {
          const f = this._taxPae('formatPinCreationMethod') || (typeof this.formatPinCreationMethod === 'function' ? this.formatPinCreationMethod.bind(this) : null);
          return f ? f(pin) : 'Pinterest Platform';
        },
        taxStudioFormatPinSynced(pin) {
          const ts = Date.parse(pin?.last_synced_at || pin?.last_scraped_at || pin?.deleted_at || '');
          return Number.isFinite(ts) ? (' · Synced ' + new Date(ts).toISOString().slice(0, 10)) : '';
        },
        taxStudioOrderedPinTags(pin) {
          const lbl = (it) => this._taxDec(typeof it === 'string' ? it : String(it?.name || it?.label || it?.term || '')).trim();
          const ann = (Array.isArray(pin?.visual_annotations) ? pin.visual_annotations : []).map(lbl).filter(Boolean);
          const annByKey = new Map(ann.map((a) => [this._taxNormTerm(a), a]));
          const seen = new Set(); const out = [];
          const push = (txt, matched) => {
            const k = this._taxNormTerm(txt);
            if (!k || seen.has(k) || out.length >= 9) return;
            seen.add(k); out.push({ label: matched ? (annByKey.get(k) || txt) : txt, matched });
          };
          for (const t of (Array.isArray(pin?.matching_tags) ? pin.matching_tags : [])) push(lbl(t), true);
          for (const a of ann) push(a, false);
          return out;
        },
        taxStudioVisiblePinTags(pin) {
          const ordered = this.taxStudioOrderedPinTags(pin);
          return Boolean((this.taxStudioExpandedPinTags || {})[pin?.pin_id]) ? ordered : ordered.slice(0, 1);
        },
        taxStudioHiddenPinTagsCount(pin) { return Math.max(0, this.taxStudioOrderedPinTags(pin).length - this.taxStudioVisiblePinTags(pin).length); },
        taxStudioPinTagsBtnText(pin) { const h = this.taxStudioHiddenPinTagsCount(pin); return h > 0 ? ('See More (+' + h + ')') : 'Show less'; },
        taxStudioTogglePinTags(pinId) {
          const cur = this.taxStudioExpandedPinTags || {};
          this.taxStudioExpandedPinTags = { ...cur, [pinId]: !cur[pinId] };
        },
        taxStudioPinThumb(pin) { const raw = String(pin?.image_url || '').trim(); if (!raw) return ''; return typeof this.resolvePinImageUrl === 'function' ? this.resolvePinImageUrl(raw, '236x') : raw; },
        taxStudioPinHref(pin) {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          const nav = typeof window !== 'undefined' && window.PAE ? window.PAE.nav : null;
          if (nav && typeof nav.pinHref === 'function') return nav.pinHref(pin, { folder_id: fid });
          const pid = String(pin?.pin_id || '').trim();
          if (!pid) return '#';
          return '/pin/' + encodeURIComponent(pid) + (fid ? ('?folder_id=' + encodeURIComponent(fid)) : '');
        }`;
}
