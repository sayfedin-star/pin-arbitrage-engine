/**
 * Dedicated Pin Intelligence Page UI (`src/ui/pin-details/index.mjs`)
 */

import { getPinDetailsStyles } from './styles.mjs';
import { getPinDetailsBodyHtml } from './page-template.mjs';
import { renderClientJsScriptTag, renderPageBootstrapScript } from '../client-assets.mjs';
import { renderSharedDocumentHead, compactHtmlFragment } from '../shared-head.mjs';

export function getPinDetailPageHtml(pinId = '') {
  const safePinId = String(pinId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const escapedPinId = safePinId
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <!-- Pin Dossier ${escapedPinId} -->
${renderSharedDocumentHead({
  title: `Pin Dossier #${escapedPinId} — Pin Arbitrage Engine`,
  referrerPolicy: 'same-origin',
  includeThemeScript: true,
  syncLightClass: true,
  tailwindScriptHtml: `  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          fontFamily: {
            sans: ['Geist', 'system-ui', '-apple-system', 'sans-serif'],
            mono: ['JetBrains Mono', 'monospace']
          }
        }
      }
    };
  </script>`
})}
${getPinDetailsStyles()}
</head>
${compactHtmlFragment(getPinDetailsBodyHtml(safePinId))}
${renderPageBootstrapScript({ pinId: safePinId })}
${renderClientJsScriptTag('pin-details')}
</body>
</html>`;
}
