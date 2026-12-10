/**
 * src/ui/pin-row.mjs
 *
 * Shared Calm Slate Monochrome PinRow UI Component.
 * Renders standardized Pin table rows with Geist / JetBrains Mono tabular-nums,
 * honest `—` rendering on unhydrated NULL velocity (`0/d` on hydrated zero),
 * subtle emerald strictly for positive deltas, checkbox `aria-label`s, and
 * `window.PAE.decodeHtmlEntities()` text decoding.
 */

export function renderPinRowTemplate({
  pinVar = 'pin',
  indexVar = 'idx',
  pinIdExpr = '',
  showCheckbox = false,
  showRank = true,
  rankPosition = 'beforeThumb',
  showThumb = true,
  showTitle = true,
  showBoard = false,
  boardPosition = 'afterDomain',
  showDomain = true,
  showVelocity = true,
  velocityPosition = 'beforeSaves',
  showSaves = true,
  showRepins = true,
  showAge = true,
  agePosition = 'beforeActions',
  showActions = true,
  onRowClick = '',
  onBlueprintClick = 'openBlueprintModal(pin)',
  onTagClick = 'setTagFilter(tag)',
  dossierUrlExpr = '"/pin/" + pin.pin_id',
  rowClass = 'hover:bg-slate-50 dark:hover:bg-slate-800/50 transition border-b border-slate-100 dark:border-slate-800/70 group cursor-pointer',
  rowDynamicClass = '',
  checkboxTdAttrs = '',
  checkboxHtml = '',
  rankHtml = '',
  thumbTdAttrs = '',
  thumbHtml = '',
  titleTdAttrs = '',
  titleHtml = '',
  extraCellsAfterTitle = '',
  domainHtml = '',
  boardTdAttrs = '',
  boardHtml = '',
  velocityHtml = '',
  savesTdAttrs = '',
  savesHtml = '',
  repinsTdAttrs = '',
  repinsHtml = '',
  extraCellsAfterRepins = '',
  ageTdAttrs = '',
  ageHtml = '',
  extraCellsBeforeAge = '',
  extraCellsBeforeActions = '',
  actionsTdAttrs = '',
  actionsHtml = ''
} = {}) {
  const p = pinVar;
  const idx = indexVar;
  const idExpr = pinIdExpr || `${p}.pin_id`;
  const clickHandler = onRowClick ? `@click="${onRowClick}"` : '';
  const dynClassAttr = rowDynamicClass ? ` :class="${rowDynamicClass}"` : '';
  const decodeExpr = (expr) => `(typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function' ? window.PAE.decodeHtmlEntities(${expr}) : (${expr} || ''))`;

  const rankCell = showRank ? (rankHtml ? rankHtml : `
      <!-- Rank / Index Cell -->
      <td class="py-2.5 px-3 text-center font-mono font-semibold text-slate-500 dark:text-slate-400 text-xs tabular-nums">
        <template x-if="${p}.rank_position">
          <span class="text-slate-900 dark:text-slate-100" x-text="'#' + ${p}.rank_position"></span>
        </template>
        <template x-if="!${p}.rank_position">
          <span x-text="${idx} !== undefined ? (${idx} + 1) : '—'"></span>
        </template>
      </td>`) : '';

  const boardCell = showBoard ? (boardHtml ? boardHtml : `
      <!-- Board Column -->
      <td ${boardTdAttrs} class="py-2.5 px-3">
        <div class="text-slate-700 dark:text-slate-300 font-medium truncate max-w-[130px] text-xs"
             x-text="${decodeExpr(`${p}.board_name || ${p}.metadata?.board_name`)} || '—'"></div>
      </td>`) : '';

  const rawVelValExpr = `(${p}.window_saves_gain !== undefined && ${p}.window_saves_gain !== null ? ${p}.window_saves_gain : (${p}.effective_velocity ?? ${p}.daily_save_velocity ?? ${p}.delta_saves_24h))`;
  const velocityCell = showVelocity ? (velocityHtml ? velocityHtml : `
      <!-- Velocity / Window Saves Gain -->
      <td class="py-2.5 px-3 text-right">
        <div class="font-mono tabular-nums font-semibold text-xs"
             :class="(${rawVelValExpr} !== null && ${rawVelValExpr} !== undefined && ${rawVelValExpr} !== '' && Number(${rawVelValExpr}) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
             x-text="(() => { const hasWin = ${p}.window_saves_gain !== undefined && ${p}.window_saves_gain !== null; const rawVal = hasWin ? ${p}.window_saves_gain : (${p}.effective_velocity ?? ${p}.daily_save_velocity ?? ${p}.delta_saves_24h); if (rawVal === null || rawVal === undefined || (typeof rawVal === 'string' && rawVal.trim() === '')) return '—'; const n = Number(rawVal); if (!Number.isFinite(n)) return '—'; const absRounded = Math.round(Math.abs(n)); if (absRounded === 0) return hasWin ? '0' : '0/d'; const sign = n > 0 ? '+' : '-'; const fmt = typeof formatNumber === 'function' ? formatNumber(absRounded) : absRounded; return sign + fmt + (hasWin ? '' : '/d'); })()">
        </div>
        <div class="text-[9px] font-mono text-slate-400 uppercase" x-text="${p}.window_saves_gain !== undefined && ${p}.window_saves_gain !== null ? 'Gain' : 'Velocity'">Velocity</div>
      </td>`) : '';

  const ageCell = showAge ? (ageHtml ? ageHtml : `
      <!-- Age -->
      <td ${ageTdAttrs} class="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500 dark:text-slate-400 text-xs"
          x-text="typeof formatUniversalAge === 'function' ? formatUniversalAge(${p}.pin_age_days) : (${p}.pin_age_days != null ? ${p}.pin_age_days + 'd' : '—')"></td>`) : '';

  return `
    <tr :data-pin-id="${idExpr}"
        class="${rowClass}"${dynClassAttr}
        ${clickHandler}>

      ${showCheckbox ? (checkboxHtml ? checkboxHtml : `
      <!-- Selection Checkbox -->
      <td ${checkboxTdAttrs} class="py-2.5 px-3 text-center" @click.stop>
        <input type="checkbox"
               :aria-label="'Select pin ' + ${idExpr}"
               :checked="typeof isPinSelected === 'function' ? isPinSelected(${idExpr}) : false"
               @click="typeof togglePinSelection === 'function' ? togglePinSelection(${idExpr}) : null"
               class="w-3.5 h-3.5 rounded text-slate-900 focus:ring-slate-500 border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 cursor-pointer">
      </td>`) : ''}

      ${rankPosition === 'beforeThumb' ? rankCell : ''}

      ${showThumb ? (thumbHtml ? thumbHtml : `
      <!-- Thumbnail Preview with Fallback Waterfall -->
      <td ${thumbTdAttrs} class="py-2.5 px-3" @click.stop>
        <div class="flex items-center space-x-2">
          <a :href="${dossierUrlExpr}"
             class="w-10 h-14 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 overflow-hidden relative shrink-0 block group/img"
             title="Inspect Pin Dossier">
            <template x-if="${p}.image_url">
              <img :src="typeof window !== 'undefined' && window.resolvePinImageUrl ? window.resolvePinImageUrl(${p}.image_url, '236x') : ${p}.image_url"
                   alt="Pin preview"
                   loading="lazy"
                   class="w-full h-full object-cover group-hover/img:scale-105 transition"
                   onerror="typeof window !== 'undefined' && window.handlePinImgError ? window.handlePinImgError(this) : null" />
            </template>
            <template x-if="!${p}.image_url">
              <div class="w-full h-full flex items-center justify-center text-slate-400 text-[10px] font-mono">
                <span>PIN</span>
              </div>
            </template>
          </a>
          <div class="flex flex-col space-y-1">
            <a :href="${dossierUrlExpr}"
               class="text-[10px] font-mono text-slate-700 dark:text-slate-300 hover:underline flex items-center space-x-0.5"
               title="Open Pin Dossier">
              <span>/pin</span>
              <svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M7 17L17 7M17 7H7M17 7V17"/></svg>
            </a>
            <a :href="'https://www.pinterest.com/pin/' + ${idExpr} + '/'"
               target="_blank"
               rel="noopener noreferrer"
               aria-label="View on Pinterest"
               class="text-[10px] text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 flex items-center space-x-0.5"
               title="View on Pinterest">
              <svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3"/></svg>
            </a>
          </div>
        </div>
      </td>`) : ''}

      ${showTitle ? (titleHtml ? titleHtml : `
      <!-- Pin Title, ID & Badges -->
      <td ${titleTdAttrs} class="py-2.5 px-3 min-w-[200px]">
        <div class="space-y-1">
          <a :href="${dossierUrlExpr}"
             class="font-semibold text-slate-900 dark:text-slate-100 line-clamp-1 hover:underline transition text-xs block"
             :title="${decodeExpr(`${p}.title`)} || 'Untitled Pin'"
             x-text="${decodeExpr(`${p}.title`)} || 'Untitled Pin'"></a>

          <div class="flex items-center gap-1.5 flex-wrap text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <a :href="${dossierUrlExpr}"
               class="hover:text-slate-900 dark:hover:text-slate-100 truncate"
               x-text="'ID: ' + ${idExpr}"></a>

            <!-- Compact Non-Standard Format / Repin Badge (omits Standard clutter) -->
            <template x-if="['Video Pin', 'Idea Pin', 'Product Pin', 'Carousel'].includes(typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolvePinFormat === 'function' ? window.PAE.resolvePinFormat(${p}, { style: 'title' }) : '')">
              <span class="px-1.5 py-0.5 rounded text-[9px] font-mono font-semibold border shrink-0 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700"
                    x-text="window.PAE.resolvePinFormat(${p}, { style: 'title' })"></span>
            </template>
            <template x-if="${p}.is_repin === true">
              <span class="px-1.5 py-0.5 rounded text-[9px] font-mono font-semibold border shrink-0 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700">Repin</span>
            </template>

            <!-- Age Badge -->
            <template x-if="${p}.pin_age_days !== null && ${p}.pin_age_days !== undefined && ${p}.pin_age_days !== ''">
              <span class="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400 text-[9.5px] shrink-0" :title="'Age: ' + ${p}.pin_age_days + ' days'">
                <i data-lucide="calendar" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span x-text="typeof formatUniversalAge === 'function' ? formatUniversalAge(${p}.pin_age_days) : (${p}.pin_age_days + 'd')"></span>
              </span>
            </template>

            <!-- SEO Alt-Text Badge -->
            <template x-if="${p}.alt_text">
              <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[9px] font-mono border border-slate-200 dark:border-slate-700 font-semibold"
                    title="SEO Alt-Text Present">Alt</span>
            </template>
          </div>

          <!-- Clickable Visual Annotation Pills -->
          <template x-if="(${p}.visual_annotations && ${p}.visual_annotations.length > 0) || (${p}.annotations && ${p}.annotations.length > 0)">
            <div class="flex items-center gap-1 mt-1 flex-wrap" @click.stop>
              <template x-for="(tag, tidx) in (${p}.visual_annotations || ${p}.annotations || []).slice(0, 3)" :key="tidx">
                <button type="button"
                        @click.stop="${onTagClick.replace(/\btag\b/g, '(tag.display || tag.norm || tag)')}"
                        class="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-[9px] font-mono text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-700 transition cursor-pointer"
                        :title="'Filter by #' + (tag.display || tag.norm || tag)">
                  <span x-text="'#' + (tag.display || tag.norm || tag)"></span>
                </button>
              </template>
            </div>
          </template>
        </div>
      </td>`) : ''}

      ${rankPosition === 'afterTitle' ? rankCell : ''}
      ${boardPosition === 'afterTitle' ? boardCell : ''}
      ${extraCellsAfterTitle}

      ${showDomain ? (domainHtml ? domainHtml : `
      <!-- Domain / Creator Column -->
      <td class="py-2.5 px-3">
        <div class="text-slate-800 dark:text-slate-200 font-mono truncate max-w-[130px] text-xs"
             x-text="${p}.domain || 'Uploaded by user'"></div>
        <div class="text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[130px] font-mono tabular-nums"
             x-text="${p}.creator_username ? '@' + ${p}.creator_username : (${p}.metadata?.pinner?.username ? '@' + ${p}.metadata.pinner.username : 'unknown')"></div>
      </td>`) : ''}

      ${boardPosition === 'afterDomain' ? boardCell : ''}
      ${agePosition === 'afterDomain' ? ageCell : ''}

      ${velocityPosition === 'beforeSaves' ? velocityCell : ''}

      ${showSaves ? (savesHtml ? savesHtml : `
      <!-- Total Saves -->
      <td ${savesTdAttrs} class="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 text-xs"
          x-text="${p}.save_count === null || ${p}.save_count === undefined ? '—' : (typeof formatNumber === 'function' ? formatNumber(${p}.save_count) : ${p}.save_count)"></td>`) : ''}

      ${showRepins ? (repinsHtml ? repinsHtml : `
      <!-- Repins Delta -->
      <td ${repinsTdAttrs} class="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-xs"
          :class="(${p}.delta_repins_24h !== null && ${p}.delta_repins_24h !== undefined && Number(${p}.delta_repins_24h) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'"
          x-text="(() => { const v = ${p}.delta_repins_24h; if (v === null || v === undefined || v === '') return '—'; const n = Number(v); if (!Number.isFinite(n)) return '—'; if (n === 0) return '0'; const fmt = typeof formatNumber === 'function' ? formatNumber(Math.abs(n)) : Math.abs(n); return (n > 0 ? '+' : '-') + fmt; })()"></td>`) : ''}

      ${extraCellsAfterRepins}
      ${velocityPosition === 'afterRepins' ? velocityCell : ''}
      ${extraCellsBeforeAge}
      ${agePosition === 'beforeActions' ? ageCell : ''}
      ${extraCellsBeforeActions}

      ${showActions ? (actionsHtml ? actionsHtml : `
      <!-- Actions -->
      <td ${actionsTdAttrs} class="py-2.5 px-3 text-right" @click.stop>
        <div class="flex items-center justify-end gap-1.5">
          <button type="button"
                  @click="${onBlueprintClick}"
                  class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition cursor-pointer shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                  title="Inspect pin dossier and generate production blueprint">
            <span class="inline-flex items-center gap-1"><i data-lucide="zap" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Blueprint</span></span>
          </button>
          <a :href="${dossierUrlExpr}"
             aria-label="Open Full Pin Dossier"
             class="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-900 hover:text-white dark:hover:bg-slate-100 dark:hover:text-slate-900 text-slate-700 dark:text-slate-300 text-xs font-semibold border border-slate-200 dark:border-slate-700 transition cursor-pointer"
             title="Open Full Pin Dossier">
            <span aria-hidden="true">&#8599;</span>
          </a>
        </div>
      </td>`) : ''}
    </tr>
  `;
}
