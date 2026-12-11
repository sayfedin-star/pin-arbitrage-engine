/**
 * Keywords Client App — Visual Lens, Downloads, Formatters & SVG Helpers
 */
export function getKeywordsClientInspectorMembers() {
  return `        async openVisualLens(pin, refresh = false) {
          if (!pin?.pin_id) return;
          const req = this._getReqGate('visualLens').next();
          this.visualLensPin = pin;
          if (!refresh) this.visualLensResults = [];
          this.visualLensError = '';
          this.relatedGraphLaunchStatus = '';
          this.visualLensMeta = {
            source_mode: '',
            related_graph_count: 0,
            cached: false,
            seed_deep_launch_url: '/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins/crawl',
            related_pins_url: '/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins'
          };
          this.isVisualLensModalOpen = true;
          this.isVisualLensLoading = true;
          try {
            const qs = 'pin_id=' + encodeURIComponent(pin.pin_id) + (refresh ? '&refresh=true' : '');
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/visual-search?' + qs), opts);
            if (!req.isCurrent()) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent()) return;
            if (!res.ok) throw new Error(data.error || data.message || ('HTTP ' + res.status));
            this.visualLensResults = data.matches || data.results || data.pins || [];
            if (data.seed_pin && typeof data.seed_pin === 'object') {
              this.visualLensPin = { ...pin, ...data.seed_pin };
            }
            this.visualLensMeta = {
              source_mode: data.source_mode || '',
              related_graph_count: Number(data.related_graph_count || 0),
              cached: Boolean(data.cached),
              seed_deep_launch_url: data.seed_deep_launch_url || ('/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins/crawl'),
              related_pins_url: data.related_pins_url || ('/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins')
            };
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.visualLensError = err.message || 'Visual similarity scan failed.';
          } finally {
            if (req.isCurrent()) {
              this.isVisualLensLoading = false;
            }
          }
        },

        closeVisualLens() {
          this._abortReqGate('visualLens');
          this.isVisualLensLoading = false;
          this.isVisualLensModalOpen = false;
        },

        getPinDossierUrl(pin) {
          if (!pin?.pin_id) return '#';
          const base = '/pin/' + encodeURIComponent(pin.pin_id);
          return this.selectedKeyword?.id ? (base + '?keyword_id=' + encodeURIComponent(this.selectedKeyword.id)) : base;
        },

        copyToClipboard(text, msg = 'Copied to clipboard') {
          const clean = String(text || '').trim();
          if (!clean) return;
          window.PAE.copyText(clean, { toast: true, successMessage: msg, errorMessage: 'Copy failed' });
        },

        copySEOFormula() {
          const kw = this.selectedKeyword?.keyword || this.activeKeywordQuery || '';
          const guides = (this.selectedKeywordDetails?.guides || []).slice(0, 6).map(g => g.display_label || g.term).filter(Boolean);
          const formula = guides.length ? (kw + ' | ' + guides.join(', ')) : kw;
          this.copyToClipboard(formula, 'Copied SEO title formula.');
        },

        formatDate(d) {
          if (!d) return '—';
          const dt = new Date(d);
          if (Number.isNaN(dt.getTime())) return '—';
          return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        },

        formatRelativeTime(d) {
          if (!d) return 'Never';
          const dt = new Date(d);
          if (Number.isNaN(dt.getTime())) return '—';
          const diffMin = Math.floor((Date.now() - dt.getTime()) / 60000);
          if (diffMin < 1) return 'Just now';
          if (diffMin < 60) return diffMin + 'm ago';
          const hrs = Math.floor(diffMin / 60);
          if (hrs < 24) return hrs + 'h ago';
          return Math.floor(hrs / 24) + 'd ago';
        },

        getCanonicalPinFormat(pin, style = 'upper') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolvePinFormat === 'function') {
            return window.PAE.resolvePinFormat(pin, { style });
          }
          const isTitle = style === 'title';
          if (pin?.is_video === true) return isTitle ? 'Video Pin' : 'VIDEO PIN';
          if (pin?.is_product === true) return isTitle ? 'Product Pin' : 'PRODUCT PIN';
          if (pin?.is_carousel === true) return isTitle ? 'Carousel' : 'CAROUSEL';
          return isTitle ? 'Standard Image' : 'STANDARD IMAGE';
        },

        getNonStandardFormatBadge(pin) {
          const label = this.getCanonicalPinFormat(pin, 'title');
          return label && label !== 'Standard Image' ? label : '';
        },

        getPinMethod(pin) {
          const raw = String(pin?.creation_method || pin?.method || pin?.metadata?.creation_method || pin?.metadata?.method || 'uploaded').toLowerCase();
          if ((raw === 'idea_pin' || raw === 'story_pin') && typeof window !== 'undefined' && window.PAE && typeof window.PAE.isTrueIdeaPin === 'function' && !window.PAE.isTrueIdeaPin(pin)) {
            return pin?.is_video ? 'video' : 'pinterest_platform';
          }
          return raw;
        },

        formatPinMethodLabel(pin) {
          const m = this.getPinMethod(pin);
          if (m.includes('carousel')) return 'Carousel';
          if (m.includes('video')) return 'Video Pin';
          if (m === 'idea_pin' || m === 'story_pin') return 'Idea Pin';
          if (m.includes('scraped') || m.includes('bookmark')) return 'Web Saved';
          if (m.includes('api')) return 'Scheduled API';
          return 'Direct Upload';
        },

        getPinCreatedDate(pin) {
          return pin?.created_at_pinterest || pin?.pin_created_at || pin?.created_at || pin?.metadata?.created_at_pinterest || pin?.metadata?.created_at || null;
        },

        formatPinCreated(pin) {
          return this.formatDate(this.getPinCreatedDate(pin));
        },

        formatPinAge(pin) {
          const d = this.getPinCreatedDate(pin);
          if (!d) return '';
          const ms = Date.now() - new Date(d).getTime();
          if (!Number.isFinite(ms) || ms < 0) return '';
          const days = Math.floor(ms / 86400000);
          return this.formatAge(days);
        },

        formatAge(days) {
          if (days === null || days === undefined || !Number.isFinite(Number(days))) return '—';
          const d = Math.max(0, Math.floor(Number(days)));
          if (d < 30) return d + 'd';
          if (d < 365) return Math.floor(d / 30) + 'mo';
          return (d / 365).toFixed(1) + 'y';
        },

        generateSparklinePath(points, width = 80, height = 20) {
          if (!Array.isArray(points) || points.length < 2) return '';
          const nums = points.map(Number).filter(Number.isFinite);
          if (nums.length < 2) return '';
          const min = Math.min(...nums);
          const max = Math.max(...nums);
          const span = Math.max(1, max - min);
          return nums.map((v, i) => {
            const x = ((i / (nums.length - 1)) * width).toFixed(1);
            const y = (height - ((v - min) / span) * (height - 4) - 2).toFixed(1);
            return (i === 0 ? 'M' : 'L') + x + ',' + y;
          }).join(' ');
        },

        getTrendsAreaPath(points, width = 800, height = 180) {
          if (!Array.isArray(points) || points.length < 2) return { line: '', area: '' };
          const nums = points.map(p => {
            const raw = (p !== null && typeof p === 'object') ? (p.value ?? p.count ?? 0) : p;
            const n = Number(raw);
            return Number.isFinite(n) ? Math.max(0, n) : 0;
          });
          const max = Math.max(100, ...nums);
          const coords = nums.map((v, i) => [
            Number(((i / (nums.length - 1)) * width).toFixed(1)),
            Number((height - (v / max) * (height - 16) - 8).toFixed(1))
          ]);
          const line = coords.map((c, i) => (i === 0 ? 'M' : 'L') + c[0] + ',' + c[1]).join(' ');
          const area = line + ' L' + width + ',' + height + ' L0,' + height + ' Z';
          return { line, area };
        },

        getTrajectoryDualSvg(snapshots, width = 600, height = 180) {
          if (!Array.isArray(snapshots) || snapshots.length < 2) {
            return { savesLine: '', savesArea: '', repinsLine: '', savesMax: 0, repinsMax: 0 };
          }
          const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, n) : 0; };
          const saves = snapshots.map(s => toNum(s?.save_count ?? s?.saves ?? 0));
          const repins = snapshots.map(s => toNum(s?.repin_count ?? s?.repins ?? 0));
          const savesMax = Math.max(1, ...saves);
          const repinsMax = Math.max(1, ...repins);
          const mk = (vals, maxVal) => vals.map((v, i) => {
            const x = ((i / (vals.length - 1)) * width).toFixed(1);
            const y = (height - ((v / maxVal) * (height - 16)) - 8).toFixed(1);
            return (i === 0 ? 'M' : 'L') + x + ',' + y;
          }).join(' ');
          const savesLine = mk(saves, savesMax);
          return { savesLine, savesArea: savesLine + ' L' + width + ',' + height + ' L0,' + height + ' Z', repinsLine: mk(repins, repinsMax), savesMax, repinsMax };
        },

        get cachedTrajectorySvg() {
          const rows = this.visibleTrajectoryRows();
          const len = rows.length;
          const first = len ? rows[0] : null;
          const last = len ? rows[len - 1] : null;
          const key = this.trajectoryRange + '|' + len + '|'
            + (first?.snapshot_date || '') + ':' + (first?.save_count ?? '') + ':' + (first?.repin_count ?? '') + '|'
            + (last?.snapshot_date || '') + ':' + (last?.save_count ?? '') + ':' + (last?.repin_count ?? '');
          if (this._cachedTrajectoryKey === key && this._cachedTrajectoryVal) {
            return this._cachedTrajectoryVal;
          }
          this._cachedTrajectoryKey = key;
          this._cachedTrajectoryVal = this.getTrajectoryDualSvg(rows, 600, 180);
          return this._cachedTrajectoryVal;
        },

        formatVelocitySafe(val, pin = null) {
          if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
            return pin?.is_day1_blocked ? 'Day 1' : '—';
          }
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatVelocity === 'function') {
            return window.PAE.formatVelocity(val);
          }
          const n = Number(val);
          if (!Number.isFinite(n)) return '—';
          const abs = Math.abs(n);
          const disp = Number.isInteger(n) ? Math.round(abs) : Number(abs.toFixed(1));
          if (disp === 0) return '0/d';
          return (n > 0 ? '+' : '-') + (Number.isInteger(n) ? String(disp) : disp.toFixed(1)) + '/d';
        }`;
}
