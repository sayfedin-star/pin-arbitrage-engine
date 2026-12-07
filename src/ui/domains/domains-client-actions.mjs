/**
 * Domains Client App — Attack Plan Blueprint Modal, Clipboard & CSV Export
 * (`src/ui/domains/domains-client-actions.mjs`)
 */

export function getDomainsClientActionsMembers() {
  return `        async openBlueprintModal(domain) {
          if (!domain) return;
          if (this._blueprintAbortController) {
            try { this._blueprintAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._blueprintAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          this.blueprintLoading = true;
          this.isBlueprintModalOpen = true;
          this.blueprintData = null;
          this._refreshIcons();

          try {
            const activeFid = this.scopedFolderId || this.selectedFolderId || '';
            const folderParam = activeFid ? '&folder_id=' + encodeURIComponent(activeFid) : '';
            const res = await (window.safeApiFetch || fetch)('/api/domains/blueprint?domain=' + encodeURIComponent(domain) + folderParam, { timeout: 18000, ...(signal ? { signal } : {}) });
            if (signal && signal.aborted) return;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            this.blueprintData = await res.json();
          } catch (err) {
            if ((signal && signal.aborted) || (err && err.name === 'AbortError')) return;
            this.showToast('Failed to generate Attack Plan: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            if (!signal || !signal.aborted) {
              this.blueprintLoading = false;
              this._refreshIcons();
            }
          }
        },

        closeBlueprintModal() {
          if (this._blueprintAbortController) {
            try { this._blueprintAbortController.abort(); } catch (_) {}
            this._blueprintAbortController = null;
          }
          this.isBlueprintModalOpen = false;
          this.blueprintData = null;
        },

        copyBlueprintMarkdown() {
          if (!this.blueprintData || !this.blueprintData.markdown_blueprint) return;
          this.copyToClipboard(this.blueprintData.markdown_blueprint, 'Attack Plan copied as Markdown');
        },

        exportBlueprintJson() {
          if (!this.blueprintData) return;
          const jsonStr = JSON.stringify(this.blueprintData, null, 2);
          const blob = new Blob([jsonStr], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'attack_plan_' + (this.blueprintData.domain || 'domain') + '.json';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          this.showToast('Downloaded Attack Plan JSON', 'success');
        },

        copyToClipboard(text, msg = 'Copied to clipboard') {
          if (!text) return;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') {
            window.PAE.copyText(text, { toast: true, successMessage: msg });
            return;
          }
          if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => {
              this.showToast(msg, 'success');
            }).catch(() => {
              this.fallbackCopy(text, msg);
            });
          } else {
            this.fallbackCopy(text, msg);
          }
        },

        fallbackCopy(text, msg = 'Copied to clipboard') {
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            this.showToast(msg, 'success');
          } catch (_) {
            this.showToast('Could not copy to clipboard', 'warning');
          }
        },

        copyAllKeywords() {
          if (!this.dossierData || !this.dossierData.keyword_monopoly || !this.dossierData.keyword_monopoly.length) {
            this.showToast('No keywords available to copy', 'warning');
            return;
          }
          const list = this.dossierData.keyword_monopoly.map(k => k.keyword_name).filter(Boolean).join('\\n');
          this.copyToClipboard(list, 'Copied ' + this.dossierData.keyword_monopoly.length + ' keywords');
        },

        copyAllArticleUrls() {
          if (!this.dossierData || !this.dossierData.money_urls || !this.dossierData.money_urls.length) {
            this.showToast('No articles available to copy', 'warning');
            return;
          }
          const urls = this.dossierData.money_urls.map(u => u.sample_url || ('https://' + this.dossierDomain + u.clean_slug)).join('\\n');
          this.copyToClipboard(urls, 'Copied ' + this.dossierData.money_urls.length + ' article URLs');
        },

        downloadDomainsCsv() {
          const rows = this.visibleDomains();
          if (!rows || rows.length === 0) {
            this.showToast('No domains available to export', 'warning');
            return;
          }
          const headers = [
            'domain',
            'ad_network',
            'ad_manager_domain',
            'previous_ad_network',
            'age_years',
            'age_days',
            'domain_created_at',
            'total_pins',
            'catalog_only_pins',
            'unique_urls',
            'pins_per_url',
            'active_serp_pins',
            'top3_pins',
            'top10_pins',
            'displaced_pins',
            'decay_rate_pct',
            'visibility_score',
            'arbitrage_score',
            'total_saves',
            'avg_velocity',
            'accounts_count'
          ];
          const filename = 'domain_intelligence_' + new Date().toISOString().slice(0, 10) + '.csv';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.downloadCsv === 'function') {
            window.PAE.downloadCsv(filename, rows, { headers, columns: headers });
            this.showToast('Exported domains CSV', 'success');
            return;
          }
          const csvContent = [
            headers.map(h => this.sanitizeCsvCell(h)).join(','),
            ...rows.map(d => headers.map(h => this.sanitizeCsvCell(d[h])).join(','))
          ].join('\\r\\n');
          const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          this.showToast('Exported domains CSV', 'success');
        }`;
}
