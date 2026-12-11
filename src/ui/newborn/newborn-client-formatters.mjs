/**
 * src/ui/newborn/newborn-client-formatters.mjs
 *
 * Pure formatting, URL/color sanitization, and entity decoding helpers for Discovery Studio.
 * Preserves `getAuthHeaders()`, `formatBoardUrl()`, and `safeColor()` contracts verified by `tests/09`.
 */

export function getNewbornClientFormattersJs() {
  return `
        getAuthHeaders(extra = {}) {
          const out = { ...(extra || {}) };
          if (out['x-api-key'] !== undefined) delete out['x-api-key'];
          return out;
        },

        isRunActiveStatus(status) {
          const s = String(status || '').toLowerCase();
          return s === 'queued' || s === 'running' || s === 'in_progress' || s === 'cancelling';
        },

        getRunFunnel(run) {
          if (!run || typeof run !== 'object') return { scrolled: null, matchedRepins: null, verifiedWinners: null };
          const t = run.telemetry || {};
          const f = (t.funnel && typeof t.funnel === 'object') ? t.funnel : {};
          return {
            scrolled: f.scrolled_pins ?? t.total_scanned_count ?? t.pins_scanned ?? run.candidates_discovered ?? run.pins_scanned ?? run.raw_pins_found ?? null,
            matchedRepins: f.matched_repins ?? t.repin_matched ?? run.repin_matched ?? run.candidates_ingested ?? null,
            verifiedWinners: f.verified_winners ?? t.winners_verified ?? run.golden_pins_count ?? run.candidates_qualified ?? null
          };
        },

        extractPinAnnotationNames(pin) {
          const raw = pin?.visual_annotations || pin?.annotations || [];
          if (!Array.isArray(raw)) return [];
          const out = [];
          const seen = new Set();
          for (const item of raw) {
            const label = typeof item === 'string' ? item : (item?.name || item?.label || item?.text || '');
            const clean = String(label || '').trim();
            if (!clean) continue;
            const key = clean.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              out.push(clean);
            }
          }
          return out;
        },

        getPinDisplaySurfaces(pin) {
          const arr = Array.isArray(pin?.discovered_surfaces) && pin.discovered_surfaces.length > 0
            ? pin.discovered_surfaces
            : (Array.isArray(pin?.run_surfaces) && pin.run_surfaces.length > 0
              ? pin.run_surfaces
              : (Array.isArray(pin?.discovery_surfaces) && pin.discovery_surfaces.length > 0
                ? pin.discovery_surfaces
                : []));
          const fallback = pin?.first_surface || pin?.effective_surface || pin?.discovery_surface || null;
          const raw = arr.length > 0 ? arr : (fallback ? [fallback] : []);
          return Array.from(new Set(raw.filter(Boolean)));
        },

        formatSurfaceLabel(surface) {
          const map = {
            pin_serp_capsules: 'Search',
            boards: 'Boards',
            board_more_ideas: 'Boards',
            fresh_boards: 'Boards',
            board_feed: 'Board',
            ideas_feeds: 'Idea Page',
            home_feed: 'Home Feed',
            related_pin_snowball: 'Related Pins'
          };
          return map[String(surface || '').toLowerCase()] || String(surface || 'Discovery');
        },

        formatCreationMethodLabel(method, pin = null) {
          const pinObj = (pin && typeof pin === 'object') ? pin : (method && typeof method === 'object' ? method : null);
          const raw = typeof method === 'string' ? method : (pinObj?.creation_method || pinObj?.raw_creation_method || '');
          const m = String(raw || '').trim().toLowerCase();
          if (!m) return '';
          if (m.includes('schedule')) return 'Scheduled';
          if (m.includes('ios')) return 'iOS Share';
          if (m.includes('android')) return 'Android Share';
          if (m.includes('carousel')) return 'Carousel';
          if (m.includes('idea') || m.includes('story')) {
            if (pinObj && typeof window !== 'undefined' && window.PAE && typeof window.PAE.isTrueIdeaPin === 'function' && !window.PAE.isTrueIdeaPin(pinObj)) {
              return pinObj.is_video ? 'Video' : 'Pinterest Platform';
            }
            return 'Idea Pin';
          }
          if (m.includes('upload')) return 'Uploaded';
          return m.replace(/_/g, ' ');
        },

        getPinCanonicalFormat(pin, style = 'title') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolvePinFormat === 'function') {
            return window.PAE.resolvePinFormat(pin, { style });
          }
          return style === 'title' ? 'Standard Image' : 'STANDARD IMAGE';
        },

        formatRunSeedLabel(run) {
          if (!run) return '';
          if (Array.isArray(run.seed_queries) && run.seed_queries.length > 0) {
            return run.seed_queries.length === 1
              ? String(run.seed_queries[0])
              : (String(run.seed_queries[0]) + ' +' + (run.seed_queries.length - 1));
          }
          return String(run.seed_query || run.query || '');
        },

        getRunStatusLabel(status) {
          const s = String(status || '').toLowerCase();
          const map = {
            queued: 'Queued',
            running: 'Running',
            completed: 'Completed',
            partial: 'Partial',
            partial_rate_limited: 'Partial (Rate Limit)',
            cancelled: 'Cancelled',
            failed: 'Failed'
          };
          return map[s] || (s || 'Unknown');
        },

        getRunStatusBadgeClass(status) {
          const s = String(status || '').toLowerCase();
          if (s === 'running' || s === 'queued') {
            return 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900';
          }
          return 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700';
        },

        getHumanProgressStep(stage) {
          const s = String(stage || '').toLowerCase();
          if (s.includes('queue')) return 'Queued for worker execution...';
          if (s.includes('pidget') || s.includes('hydrat')) return 'Refreshing pin metrics...';
          if (s.includes('done') || s.includes('complet')) return 'Hunt complete.';
          return 'Scanning selected Pinterest surfaces...';
        },

        computePinAgeDays(iso) {
          if (!iso) return null;
          const t = new Date(iso).getTime();
          if (!Number.isFinite(t)) return null;
          const days = (Date.now() - t) / 86400000;
          return days >= 0 ? Math.max(0.05, Number(days.toFixed(1))) : null;
        },

        formatRootAge(ageDays) {
          if (ageDays === null || ageDays === undefined || ageDays === '') return '—';
          const n = Number(ageDays);
          if (!Number.isFinite(n) || n < 0) return '—';
          if (n < 1) return Math.max(1, Math.round(n * 24)) + 'h';
          if (n >= 365) return (n / 365).toFixed(1) + 'y';
          return Math.round(n) + 'd';
        },

        formatUtcDateOnly(iso) {
          if (!iso) return '';
          try {
            const d = new Date(iso);
            return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
          } catch (_) {
            return '';
          }
        },

        formatNullableCount(val) {
          return this.formatNumber(val);
        },

        formatReach(val) {
          return this.fmtNum(val);
        },

        formatBoardUrl(rawUrl) {
          const str = String(rawUrl || '').replace(/[\\u0000-\\u001F\\u007F]/g, '').trim().replace(/'/g, '%27');
          if (!str || /["<>]/.test(str)) return '';
          if (str.startsWith('//') || str.startsWith('/\\\\')) return '';
          if (/^[a-zA-Z][a-zA-Z0-9+-]*:/.test(str) && !/^https?:\\/\\//i.test(str)) return '';
          if (/^https?:\\/\\//i.test(str)) {
            if (typeof URL === 'function') {
              try {
                const parsed = new URL(str);
                if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return str;
              } catch (_) {
                return '';
              }
              return '';
            }
            return /^https?:\\/\\/[^/\\s"<>]+/i.test(str) ? str : '';
          }
          const cleanPath = str.startsWith('/') ? str : ('/' + str);
          if (cleanPath.startsWith('//') || cleanPath.startsWith('/\\\\')) return '';
          return 'https://www.pinterest.com' + cleanPath;
        },

        formatShortTimestamp(iso) {
          if (!iso) return '—';
          try {
            const d = new Date(iso);
            if (Number.isNaN(d.getTime())) return '—';
            return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
              d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
          } catch (_) {
            return '—';
          }
        },

        parseFilterTerms(raw) {
          return String(raw || '')
            .split(',')
            .map((t) => String(t || '').trim().toLowerCase())
            .filter(Boolean);
        },

        buildKeywordHref(rawTerm) {
          const clean = this.decodeText(rawTerm || '').trim();
          if (!clean) return '/keywords';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.keywordHref === 'function') {
            return window.PAE.keywordHref(clean);
          }
          const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
          return slug ? ('/keywords/' + encodeURIComponent(slug)) : '/keywords';
        },

        buildPinDetailsHref(pinId) {
          const returnUrl = this.scopedFolderId
            ? ('/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/discover')
            : '/discover';
          const params = new URLSearchParams({ source: 'newborn', return_url: returnUrl });
          if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
          return '/pin/' + encodeURIComponent(pinId) + '?' + params.toString();
        }
  `;
}
