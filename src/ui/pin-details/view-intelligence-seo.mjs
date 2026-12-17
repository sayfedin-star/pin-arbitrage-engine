/**
 * Pin Details UI — Tab 1 Row 2 Leaf: Untruncated SEO & Signals + Reactions Card
 * (`src/ui/pin-details/view-intelligence-seo.mjs`, <= 120 LOC)
 *
 * Renders full untruncated `related_interests` and `visual_objects` (zero `.slice(0, 8)`
 * truncation) inside bounded scrollable containers using compiled Tailwind classes.
 */

const REACTION_CELLS = [
  ['heart', 'love', 'Love'],
  ['lightbulb', 'idea', 'Idea'],
  ['smile', 'haha', 'Haha'],
  ['sparkles', 'wow', 'Wow'],
  ['check-circle-2', 'good_try', 'Tried']
];

export function getPinDetailsIntelligenceSeoRowHtml() {
  const reactionCellsHtml = REACTION_CELLS.map(([icon, key, label]) => `
                    <div class="py-2.5 px-1.5">
                      <i data-lucide="${icon}" class="w-3.5 h-3.5 mx-auto pd-m" aria-hidden="true"></i>
                      <div class="font-mono tabular-nums font-bold pd-i text-xs mt-1" x-text="getReactionCount('${key}')"></div>
                      <div class="text-[9.5px] uppercase tracking-wider pd-m">${label}</div>
                    </div>`).join('');

  return `
            <!-- ROW 2 LEFT (6/12): COMPACT NON-EMPTY-ONLY SEO & SIGNALS (Untruncated 100-Tag Fidelity) -->
            <section data-testid="pin-seo-signals" class="xl:col-span-6 p-5 pd-card space-y-3 text-xs">
              <div class="flex items-center justify-between border-b pd-div pb-2">
                <span class="pd-lbl">SEO &amp; Signals</span>
              </div>

              <div class="space-y-2 text-[11.5px]">
                <template x-if="dossier?.seo?.seo_title">
                  <div>
                    <div class="pd-lbl">Distinct SEO Title</div>
                    <div class="pd-i font-medium mt-0.5" x-text="decodeText(dossier.seo.seo_title)"></div>
                  </div>
                </template>
                <template x-if="dossier?.seo?.seo_description">
                  <div>
                    <div class="pd-lbl">Distinct SEO Description</div>
                    <p class="pd-m mt-0.5 leading-relaxed break-words whitespace-pre-line" x-text="decodeText(dossier.seo.seo_description)"></p>
                  </div>
                </template>
                <template x-if="dossier?.creative?.tracked_link">
                  <div class="flex items-center justify-between gap-2">
                    <span class="pd-m shrink-0">Tracked Link</span>
                    <a :href="safeUrl(dossier.creative.tracked_link)" target="_blank" rel="noopener noreferrer" class="font-mono pd-i hover:underline truncate" x-text="dossier.creative.tracked_link.replace(/^https?:\\/\\//i, '')"></a>
                  </div>
                </template>
                <template x-if="dossier?.seo?.canonical_url">
                  <div class="flex items-center justify-between gap-2">
                    <span class="pd-m shrink-0">Canonical URL</span>
                    <span class="font-mono pd-i truncate" x-text="dossier.seo.canonical_url"></span>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.related_interests || []).length > 0">
                  <div>
                    <div class="flex items-center gap-1.5 mb-1">
                      <span class="pd-lbl">Related Interests</span>
                      <span class="pd-pill font-mono tabular-nums text-[9.5px]" x-text="(dossier?.seo?.related_interests || []).length"></span>
                    </div>
                    <div class="flex flex-wrap gap-1 max-h-52 overflow-y-auto pr-0.5">
                      <template x-for="(rel, ri) in (dossier?.seo?.related_interests || [])" :key="ri">
                        <span class="pd-pill" x-text="formatInterestName(rel)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="(dossier?.seo?.visual_objects || []).length > 0">
                  <div>
                    <div class="flex items-center gap-1.5 mb-1">
                      <span class="pd-lbl">Detected Visual Objects</span>
                      <span class="pd-pill font-mono tabular-nums text-[9.5px]" x-text="(dossier?.seo?.visual_objects || []).length"></span>
                    </div>
                    <div class="flex flex-wrap gap-1 max-h-52 overflow-y-auto pr-0.5">
                      <template x-for="(obj, oi) in (dossier?.seo?.visual_objects || [])" :key="oi">
                        <span class="pd-pill" x-text="formatVisualObject(obj)"></span>
                      </template>
                    </div>
                  </div>
                </template>
                <template x-if="!hasNonEmptySeo()">
                  <div class="text-[11px] pd-m">No distinct SEO overrides or visual object signals recorded beyond the primary creative fields.</div>
                </template>
              </div>
            </section>

            <!-- ROW 2 RIGHT (6/12): ENGAGEMENT & REACTIONS (Single-Responsibility) -->
            <section class="xl:col-span-6 p-5 pd-card flex flex-col justify-between gap-4 text-xs">
              <div class="space-y-3">
                <div class="flex items-center justify-between gap-2 border-b pd-div pb-2">
                  <span class="pd-lbl">Engagement &amp; Reactions</span>
                  <template x-if="dossier?.creative?.pin_share_of_article_saves != null">
                    <span class="pd-pill pd-ok font-mono tabular-nums text-[10px]" x-text="dossier.creative.pin_share_of_article_saves + '% Share of Article Saves'"></span>
                  </template>
                </div>

                <div class="pd-well overflow-hidden">
                  <div class="grid grid-cols-5 divide-x divide-slate-200 dark:divide-slate-800 text-center">${reactionCellsHtml}
                  </div>
                </div>

                <template x-if="dossier?.creative?.pin_share_of_article_saves != null">
                  <div class="pd-well px-3 py-2.5 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                    <span class="pd-m">Pin Share of Article Saves</span>
                    <span class="font-bold pd-i" x-text="dossier.creative.pin_share_of_article_saves + '% (' + formatNumber(dossier?.creative?.save_count) + ' / ' + formatNumber(dossier?.creative?.url_global_saves) + ')'"></span>
                  </div>
                </template>
              </div>
            </section>`;
}
