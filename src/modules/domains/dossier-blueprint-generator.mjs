/**
 * src/modules/domains/dossier-blueprint-generator.mjs
 *
 * One-Click Arbitrage Attack Blueprint builder from an assembled Domain Deep Dossier.
 */

import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';

export function buildDomainArbitrageBlueprintPayload(dossier) {
  const cleanDomain = dossier.domain;
  const dossierDecoded = isWireDecoded(dossier);

  const topArticles = (dossier.money_urls || [])
    .slice(0, 5)
    .map((art, idx) => {
      const primaryKeywords = (art.keywords || []).slice(0, 3).map((kw) => decodeWireTextOnce(kw || '', dossierDecoded));
      const angles = (art.angles_targeted && art.angles_targeted.length > 0)
        ? art.angles_targeted
        : ['High-Intent Solution'];

      return {
        priority: idx + 1,
        slug: art.clean_slug,
        sample_url: art.sample_url,
        total_saves: art.total_saves,
        creative_pins_count: art.pins_count,
        best_rank: art.best_rank,
        is_vulnerable: Boolean(art.is_vulnerable),
        target_keywords: primaryKeywords,
        angles_used_by_competitor: angles,
        recommended_counter_angles: [
          'Quick & Time-Saving Angle',
          'Step-by-Step Beginner Guide Angle',
          'Budget-Friendly & High-Impact Angle'
        ]
      };
    });

  const topKw = dossier.visual_dna?.top_title_keywords?.slice(0, 3).map((k) => decodeWireTextOnce(k.word || '', dossierDecoded)) || ['Guide', 'Ideas', 'Tips'];
  const titleBlueprints = [
    `The Best ${topKw[0] ? topKw[0].charAt(0).toUpperCase() + topKw[0].slice(1) : 'Guide'} (Step-by-Step Breakdown)`,
    `Top ${topKw.slice(0, 2).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')} Strategies That Convert`,
    `5 Proven ${topKw[0] ? topKw[0].charAt(0).toUpperCase() + topKw[0].slice(1) : 'Topic'} Ideas For Fast Results`
  ];

  const visualTagsChecklist = (dossier.visual_dna?.visual_tags_cloud || [])
    .slice(0, 10)
    .map((t) => ({ tag: decodeWireTextOnce(t.tag || '', dossierDecoded), count: t.count }));

  const colorPalette = (dossier.visual_dna?.dominant_colors_palette || []).slice(0, 4);

  const mdLines = [
    `# Tactical Arbitrage Attack Blueprint: ${cleanDomain}`,
    `Generated on: ${new Date().toISOString().slice(0, 10)} | Domain Age: ${dossier.age_info?.age_years != null ? `${dossier.age_info.age_years}y` : 'Unknown'} | Ad Network: ${dossier.ad_info?.current_ad_network || 'Direct'}`,
    '',
    '## Executive Threat Assessment',
    `- **Total Tracked Pins:** ${dossier.summary.total_pins} pins across ${dossier.summary.unique_urls} articles`,
    `- **Creative Multiplier:** ${dossier.summary.pins_per_url}x pins per article`,
    `- **Decaying Monopoly Slots:** ${dossier.summary.decaying_monopoly_count} vulnerable keywords ready for fresh pin takeover`,
    `- **P2P Creator Network:** ${dossier.summary.accounts_count} creators (${dossier.summary.sybil_accounts_count} satellite/sybil accounts)`,
    '',
    '## Top 5 Target Articles to Clone & Outrank',
    '| # | Article Slug | Saves | Best Rank | Vulnerability | Primary Keywords | Recommended Angles |',
    '|---|---|---|---|---|---|---|'
  ];

  for (const a of topArticles) {
    const vulnBadge = a.is_vulnerable ? 'CRITICAL VULNERABLE' : 'Normal';
    const kwStr = a.target_keywords.join(', ') || '—';
    const angleStr = a.angles_used_by_competitor.join(', ') || 'Classic';
    mdLines.push(`| ${a.priority} | \`${a.slug}\` | ${Number(a.total_saves).toLocaleString()} | #${a.best_rank || '—'} | ${vulnBadge} | ${kwStr} | ${angleStr} |`);
  }

  mdLines.push('', '## Pinterest Computer Vision Tags to Include (Alt-Text & Image Elements)');
  mdLines.push('Include these visual concepts in your image pins so Pinterest AI matches your pin with the #1 slot:');
  for (const t of visualTagsChecklist) {
    mdLines.push(`- **${t.tag}** (Detected ${t.count}x in competitor top pins)`);
  }

  mdLines.push('', '## Winning Color Palette');
  for (const c of colorPalette) {
    mdLines.push(`- \`${c.color}\` (${c.percentage}% of competitor pins)`);
  }

  mdLines.push('', '## High-Converting Title Formulas');
  for (const t of titleBlueprints) {
    mdLines.push(`1. \`${t}\``);
  }

  mdLines.push('', '## Recommended Deployment Plan');
  mdLines.push('1. Write 1 in-depth comprehensive guide covering the top 5 article topics above.');
  mdLines.push('2. Deploy **3 distinct creative pin variations** per article (Multiplier: 3.0x):');
  mdLines.push('   - Pin 1: Quick & Time-Saving Angle targeting speed-conscious searchers.');
  mdLines.push('   - Pin 2: Step-by-Step Guide Angle targeting detail-oriented searchers.');
  mdLines.push('   - Pin 3: Budget-Friendly & Practical Angle targeting value-focused searchers.');
  mdLines.push('3. Launch pins using high-contrast images embedding the visual tags above to steal rank within 72 hours.');

  return {
    success: true,
    domain: cleanDomain,
    generated_at: new Date().toISOString(),
    top_articles: topArticles,
    title_blueprints: titleBlueprints,
    visual_tags_checklist: visualTagsChecklist,
    color_palette: colorPalette,
    recommended_multiplier: 3,
    markdown_blueprint: mdLines.join('\n')
  };
}
