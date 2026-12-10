import * as cheerio from 'cheerio';
import type {
  ExtractionContextHints,
  FilmRecord,
  LecteurDraft,
} from '../types';
import { extractEmbedUrlsFromScriptOrHtml } from './unpacker';
import {
  buildSortKey,
  detectProvider,
  inferMediaType,
  isAllowedPlayerUrl,
  isEditorialOrIgnoredUrl,
  isSagaOrCollectionUrl,
  isSeriesOrAnimeUrl,
  normalizeLangue,
  normalizeQualite,
} from './url-filters';

export interface PlayerButtonCandidate {
  label: string;
  serverName: string;
  langueRaw: string;
  qualiteRaw: string;
  directUrl: string | null;
  postId: string | null;
  nume: string | null;
  type: string | null;
  nonce: string | null;
  action: string | null;
  key: string | null;
  index: string | null;
}

export interface ParsedHtmlPage {
  pageKind: 'film' | 'episode' | 'serie_index' | 'saga_index' | 'ignored';
  htmlTitle: string | null;
  isDleSite: boolean;
  film: FilmRecord;
  hints: ExtractionContextHints;
  discoveredEpisodes: string[];
  discoveredMovies: string[];
  playerButtons: PlayerButtonCandidate[];
  playerButtonsSample: string[];
  directLecteurs: LecteurDraft[];
  wrapperUrls: Array<{ url: string; label: string; langueRaw: string; qualiteRaw: string }>;
  requiresJsChallenge: boolean;
}

function safeJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function extractSlugFromUrl(pageUrl: string): string {
  try {
    const pathname = new URL(pageUrl).pathname.replace(/\/+$/, '');
    const parts = pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? 'item';
  } catch {
    return 'item';
  }
}

function parseSeasonEpisodeFromText(text: string): { saison: number; episode: number } {
  // Formats: S01E05, S1 E5, 1x05, Saison 2 Episode 3
  const sxe = text.match(/S(\d{1,3})\s*[-_.]?\s*E(\d{1,4})/i);
  if (sxe) {
    return { saison: Number.parseInt(sxe[1], 10), episode: Number.parseInt(sxe[2], 10) };
  }
  const xFmt = text.match(/\b(\d{1,3})x(\d{1,4})\b/i);
  if (xFmt) {
    return { saison: Number.parseInt(xFmt[1], 10), episode: Number.parseInt(xFmt[2], 10) };
  }
  const frFmt = text.match(/saison\s*(\d{1,3}).{0,24}?[ée]pisode\s*(\d{1,4})/i);
  if (frFmt) {
    return { saison: Number.parseInt(frFmt[1], 10), episode: Number.parseInt(frFmt[2], 10) };
  }
  const epOnly = text.match(/[ée]pisode[-\s_]*(\d{1,4})\b/i);
  if (epOnly) {
    return { saison: 1, episode: Number.parseInt(epOnly[1], 10) };
  }
  return { saison: 0, episode: 0 };
}

function formatEpisodeCode(saison: number, episode: number): string | null {
  if (saison <= 0 && episode <= 0) return null;
  const s = String(Math.max(saison, 1)).padStart(2, '0');
  const e = String(Math.max(episode, 1)).padStart(2, '0');
  return `S${s}E${e}`;
}

export function detectCloudflareChallenge(html: string, status?: number | null): boolean {
  const lower = html.toLowerCase();
  if (
    lower.includes('<title>just a moment...</title>') ||
    lower.includes('<title>un instant...</title>') ||
    lower.includes('<title>un instant…</title>') ||
    lower.includes('<title>attention required! | cloudflare</title>') ||
    lower.includes('window._cf_chl_opt') ||
    (lower.includes('just a moment...') && !lower.includes('</h1>') && !lower.includes('</article>')) ||
    (lower.includes('un instant...') && !lower.includes('</h1>') && !lower.includes('</article>')) ||
    (lower.includes('attention required!') && lower.includes('cloudflare') && !lower.includes('</h1>'))
  ) {
    return true;
  }
  if (
    (status === 403 || status === 503) &&
    (lower.includes('cloudflare') ||
      lower.includes('challenges.cloudflare.com') ||
      lower.includes('cf-turnstile') ||
      lower.includes('/cdn-cgi/challenge-platform'))
  ) {
    return true;
  }
  return false;
}

export function parseHtmlPage(
  html: string,
  pageUrl: string,
  lastmod: string | null = null,
): ParsedHtmlPage {
  const $ = cheerio.load(html);
  const baseOrigin = (() => {
    try {
      return new URL(pageUrl).origin;
    } catch {
      return '';
    }
  })();

  const requiresJsChallenge = detectCloudflareChallenge(html);

  // 1. Collect JSON-LD blocks
  const jsonLdObjects: Record<string, unknown>[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    const parsed = safeJsonParse(raw);
    if (!parsed) return;
    if (Array.isArray(parsed['@graph'])) {
      for (const node of parsed['@graph']) {
        if (node && typeof node === 'object') {
          jsonLdObjects.push(node as Record<string, unknown>);
        }
      }
    } else {
      jsonLdObjects.push(parsed);
    }
  });

  // 2. Gather inline script text for hints (tmdb, pid, tid, nonce, player arrays)
  const scriptTexts: string[] = [];
  $('script:not([src])').each((_, el) => {
    const txt = $(el).text();
    if (txt) scriptTexts.push(txt);
  });
  const combinedScripts = scriptTexts.join('\n');

  // 3. Extract hints (tmdb_id, pid, tid, type, nonce)
  const extractFirstMatch = (patterns: RegExp[]): string | null => {
    for (const re of patterns) {
      const m = combinedScripts.match(re) ?? html.match(re);
      if (m && m[1]) return m[1].trim();
    }
    return null;
  };

  const bodyClassMatch = ($('body').attr('class') ?? '').match(/\bpostid-(\d{1,10})\b/i);
  const articleIdMatch = ($('article[id^="post-"]').first().attr('id') ?? '').match(/^post-(\d{1,10})$/i);
  const wpJsonAltMatch = (
    $('link[rel="alternate"][type="application/json"]').attr('href') ?? ''
  ).match(/\/wp-json\/wp\/v2\/(?:posts|movies|tvshows|series|episodes|films|film)\/(\d{1,10})\b/i);
  const dleNewsIdQueryMatch = pageUrl.match(/[?&]newsid=(\d{1,12})\b/i);
  const dleSlugIdMatch = pageUrl.match(/\/(\d{4,12})-[^/?#]+\.html(?:$|[?#])/i);

  const isDleSite =
    Boolean(dleNewsIdQueryMatch || dleSlugIdMatch) ||
    html.includes('/engine/ajax/') ||
    html.includes('dle_root') ||
    html.includes('ajax_player.php') ||
    html.includes('flemmix') ||
    $('#x_player_wfx').length > 0 ||
    $('.player-option, button.play-button').length > 0;

  const tmdbId =
    $('[data-tmdb]').first().attr('data-tmdb')?.trim() ||
    $('[data-tmdb-id]').first().attr('data-tmdb-id')?.trim() ||
    extractFirstMatch([
      /["']?tmdb(?:_?id)?["']?\s*[:=]\s*["']?(\d{2,10})["']?/i,
      /tmdb=(\d{2,10})/i,
    ]);

  const pid =
    $('[data-pid]').first().attr('data-pid')?.trim() ||
    $('[data-post]').first().attr('data-post')?.trim() ||
    $('[data-post-id]').first().attr('data-post-id')?.trim() ||
    $('[data-newsid]').first().attr('data-newsid')?.trim() ||
    $('[data-news-id]').first().attr('data-news-id')?.trim() ||
    $('[data-movie-id]').first().attr('data-movie-id')?.trim() ||
    bodyClassMatch?.[1] ||
    articleIdMatch?.[1] ||
    wpJsonAltMatch?.[1] ||
    dleNewsIdQueryMatch?.[1] ||
    dleSlugIdMatch?.[1] ||
    extractFirstMatch([
      /["']?(?:pid|post_id|postId|news_id|newsid|movie_id)["']?\s*[:=]\s*["']?(\d{1,12})["']?/i,
    ]);

  const tid =
    $('[data-tid]').first().attr('data-tid')?.trim() ||
    extractFirstMatch([/["']?(?:tid|tv_id|serie_id)["']?\s*[:=]\s*["']?(\d{1,10})["']?/i]);

  const nonce =
    $('[data-nonce]').first().attr('data-nonce')?.trim() ||
    extractFirstMatch([
      /["']?(?:_wpnonce|nonce|security)["']?\s*[:=]\s*["']([a-zA-Z0-9_-]{6,64})["']/i,
    ]);

  // 4. Discover episode links (series pages or episode navigation)
  const episodeUrls = new Set<string>();
  const episodeSelectors = [
    '.cf-episode-item a[href]',
    'a.cf-episode-item[href]',
    'a.cf-ep-nav-btn[href]',
    '.episodios a[href]',
    '.episodes-list a[href]',
    'a[href*="/episode/"]',
    'a[href*="/episodes/"]',
  ];

  $(episodeSelectors.join(', ')).each((_, el) => {
    const href = $(el).attr('href')?.trim();
    if (!href) return;
    try {
      const abs = new URL(href, pageUrl).toString();
      if (abs.startsWith('http') && !isEditorialOrIgnoredUrl(abs) && abs !== pageUrl) {
        if (!baseOrigin || new URL(abs).origin === baseOrigin) {
          episodeUrls.add(abs);
        }
      }
    } catch {
      // ignore invalid href
    }
  });

  // 4b. Discover movie links when inspecting a saga/collection page
  const movieUrls = new Set<string>();
  const isSagaPage = isSagaOrCollectionUrl(pageUrl);
  if (isSagaPage) {
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href')?.trim();
      if (!href) return;
      try {
        const absUrl = new URL(href, pageUrl);
        const abs = absUrl.toString();
        const lowerPath = absUrl.pathname.toLowerCase();
        if (
          abs.startsWith('http') &&
          (!baseOrigin || absUrl.origin === baseOrigin) &&
          abs !== pageUrl &&
          !isEditorialOrIgnoredUrl(abs, true) &&
          !isSeriesOrAnimeUrl(abs) &&
          /\/(?:film|films|movie|movies)\//i.test(lowerPath) &&
          !/^\/(?:films|movies)\/?$/i.test(lowerPath)
        ) {
          movieUrls.add(abs);
        }
      } catch {
        // ignore invalid href
      }
    });
  }

  // 5. Determine pageKind
  const lowerUrl = pageUrl.toLowerCase();
  const hasEpisodePatternInUrl = /\/episode[s]?\/|s\d{1,2}e\d{1,3}|saison-\d+-episode-\d+/i.test(lowerUrl);
  const hasSeriePatternInUrl = /\/serie[s]?\/|\/anime[s]?\//i.test(lowerUrl) && !hasEpisodePatternInUrl;
  const playerButtonElements = $(
    'button.cfp-item, .cfp-item, button.cfp-menu-btn, .cfp-menu-btn, .cfp-menu button, .cfp-menu a, .dooplay_player_option, button.player-option, .player-option, button.play-button, .play-button, .players-tabs a, #player-servers a, .player-servers a, .server-item a, a.active-host, a[onclick*="ajax_player"], a[data-server], [data-player], [data-player-url], [data-iframe], [data-embed], [data-embed-url], select.player-select option, select[name*="player"] option',
  );

  let pageKind: ParsedHtmlPage['pageKind'] = 'film';
  if (hasEpisodePatternInUrl) {
    pageKind = 'episode';
  } else if (hasSeriePatternInUrl && episodeUrls.size > 0 && playerButtonElements.length === 0 && $('iframe').length === 0) {
    pageKind = 'serie_index';
  } else if (episodeUrls.size >= 3 && playerButtonElements.length === 0 && $('iframe').length === 0 && !lowerUrl.includes('/film')) {
    pageKind = 'serie_index';
  } else if (
    isSagaPage &&
    movieUrls.size > 0 &&
    playerButtonElements.length === 0 &&
    $('iframe').length === 0 &&
    !tmdbId &&
    !pid
  ) {
    pageKind = 'saga_index';
  }

  // 6. Metadata extraction (HTML + OpenGraph + JSON-LD)
  const jsonLdMedia = jsonLdObjects.find((o) =>
    ['Movie', 'TVSeries', 'TVEpisode', 'VideoObject'].includes(String(o['@type'] ?? '')),
  );

  const ogTitle = $('meta[property="og:title"]').attr('content')?.trim() ?? '';
  const h1Title = $('h1').first().text().replace(/\s+/g, ' ').trim();
  const titleTag = $('title').text().replace(/\s+/g, ' ').trim();
  const rawTitle =
    (typeof jsonLdMedia?.name === 'string' ? jsonLdMedia.name : '') ||
    h1Title ||
    ogTitle ||
    titleTag ||
    extractSlugFromUrl(pageUrl);

  const cleanTitle = rawTitle
    .replace(/\s*[-|–]\s*(?:streaming|vf|vostfr|hd|voir|gratuit|coflix).*$/i, '')
    .trim();

  const posterUrl =
    $('meta[property="og:image"]').attr('content')?.trim() ||
    (typeof jsonLdMedia?.image === 'string' ? jsonLdMedia.image : null) ||
    $('.poster img, .cf-poster img, img.wp-post-image').first().attr('src')?.trim() ||
    null;

  const synopsis =
    $('meta[property="og:description"]').attr('content')?.trim() ||
    $('meta[name="description"]').attr('content')?.trim() ||
    (typeof jsonLdMedia?.description === 'string' ? jsonLdMedia.description : null) ||
    $('.synopsis, .wp-content p, .cf-synopsis').first().text().replace(/\s+/g, ' ').trim() ||
    null;

  const yearMatch =
    $('[data-year]').first().attr('data-year')?.match(/\b(19\d{2}|20\d{2})\b/) ||
    combinedScripts.match(/["']?year["']?\s*[:=]\s*["']?(19\d{2}|20\d{2})["']?/i) ||
    rawTitle.match(/\b(19\d{2}|20\d{2})\b/) ||
    titleTag.match(/\b(19\d{2}|20\d{2})\b/) ||
    ogTitle.match(/\b(19\d{2}|20\d{2})\b/) ||
    $('.year, .release-year, .date').first().text().match(/\b(19\d{2}|20\d{2})\b/) ||
    pageUrl.match(/(?:^|[/_-])(19\d{2}|20\d{2})(?:[/_.-]|$)/);

  const annee = yearMatch ? Number.parseInt(yearMatch[1], 10) : null;

  // Season & episode detection
  let saison = 0;
  let episode = 0;
  const dataSeason = $('[data-season]').first().attr('data-season') ?? extractFirstMatch([/["']?season["']?\s*[:=]\s*["']?(\d{1,3})["']?/i]);
  const dataEpisode = $('[data-episode]').first().attr('data-episode') ?? extractFirstMatch([/["']?episode["']?\s*[:=]\s*["']?(\d{1,4})["']?/i]);

  if (dataSeason && /^\d+$/.test(dataSeason)) saison = Number.parseInt(dataSeason, 10);
  if (dataEpisode && /^\d+$/.test(dataEpisode)) episode = Number.parseInt(dataEpisode, 10);

  if (saison === 0 && episode === 0) {
    const parsedFromUrl = parseSeasonEpisodeFromText(`${pageUrl} ${cleanTitle}`);
    saison = parsedFromUrl.saison;
    episode = parsedFromUrl.episode;
  }
  if (pageKind === 'episode' && saison === 0 && episode > 0) {
    saison = 1;
  }

  const titreSerie =
    pageKind === 'episode' || pageKind === 'serie_index'
      ? $('.cf-serie-title, .serie-name, .breadcrumb a[href*="/serie"]')
          .first()
          .text()
          .replace(/\s+/g, ' ')
          .trim() ||
        cleanTitle.replace(/\s*[-–:]?\s*(?:Saison|Season|S)\s*\d+.*$/i, '').trim() ||
        cleanTitle
      : null;

  const breadcrumbsText = $('.breadcrumb, .breadcrumbs, .genres, .category').text();
  const mediaType = inferMediaType(pageUrl, `${breadcrumbsText} ${cleanTitle} ${titleTag} ${ogTitle}`);
  const typeHint: 'movie' | 'tv' =
    pageKind === 'episode' || pageKind === 'serie_index' || mediaType === 'serie' || saison > 0
      ? 'tv'
      : 'movie';

  const slug = extractSlugFromUrl(pageUrl);

  let resolvedPosterUrl: string | null = null;
  if (posterUrl) {
    try {
      const candidate = new URL(posterUrl, pageUrl).toString();
      if (candidate.startsWith('http://') || candidate.startsWith('https://')) {
        resolvedPosterUrl = candidate;
      }
    } catch {
      resolvedPosterUrl = null;
    }
  }

  const film: FilmRecord = {
    media_type: pageKind === 'episode' && mediaType === 'film' ? 'serie' : mediaType,
    titre: cleanTitle,
    titre_serie: titreSerie,
    saison,
    episode,
    code_episode: formatEpisodeCode(saison, episode),
    annee,
    slug,
    cle_tri: buildSortKey(titreSerie ?? cleanTitle),
    tmdb_id: tmdbId,
    poster_url: resolvedPosterUrl,
    synopsis,
    url_source: pageUrl,
    lastmod,
  };

  // 7. Player buttons, direct iframes, <select>, inline JSON
  const playerButtons: PlayerButtonCandidate[] = [];
  const directLecteurs: LecteurDraft[] = [];
  const wrapperUrls: Array<{ url: string; label: string; langueRaw: string; qualiteRaw: string }> = [];

  const seenUrls = new Set<string>();

  const registerCandidateUrl = (
    rawUrl: string,
    serverName: string,
    langueRaw: string,
    qualiteRaw: string,
    stepName: string,
  ) => {
    try {
      const absUrl = new URL(rawUrl.trim(), pageUrl).toString();
      if (!isAllowedPlayerUrl(absUrl, serverName)) return;
      if (seenUrls.has(absUrl)) return;
      seenUrls.add(absUrl);

      const lower = absUrl.toLowerCase();
      if (
        lower.includes('embed.php') ||
        lower.includes('video.php') ||
        (baseOrigin && new URL(absUrl).origin === baseOrigin && !lower.includes('/hls') && !/\.(m3u8|mp4)(\?|$)/i.test(lower))
      ) {
        wrapperUrls.push({ url: absUrl, label: serverName, langueRaw, qualiteRaw });
      } else {
        directLecteurs.push({
          nom_serveur: serverName || detectProvider(absUrl),
          fournisseur: detectProvider(absUrl, serverName),
          langue: normalizeLangue(langueRaw || serverName),
          qualite: normalizeQualite(qualiteRaw || serverName),
          url_iframe: absUrl,
          statut: 'actif',
          source_step: stepName,
        });
      }
    } catch {
      // ignore invalid URL
    }
  };

  const playerButtonsSample: string[] = [];

  playerButtonElements.each((_, el) => {
    const $el = $(el);
    const label = $el.text().replace(/\s+/g, ' ').trim();
    const onclickAttr = $el.attr('onclick') ?? '';
    const onclickUrl = onclickAttr ? extractEmbedUrlsFromScriptOrHtml(onclickAttr, pageUrl)[0] ?? null : null;
    const hrefAttr = $el.attr('href')?.trim();
    const validHref =
      hrefAttr && hrefAttr !== '#' && !hrefAttr.startsWith('javascript:') && !hrefAttr.startsWith('#')
        ? hrefAttr
        : null;

    const directUrl =
      $el.attr('data-url') ||
      $el.attr('data-player-url') ||
      $el.attr('data-embed-url') ||
      $el.attr('data-src') ||
      $el.attr('data-iframe') ||
      $el.attr('data-embed') ||
      $el.attr('data-link') ||
      $el.attr('data-href') ||
      $el.attr('data-player') ||
      ($el.is('option') ? $el.attr('value') : undefined) ||
      validHref ||
      onclickUrl ||
      null;

    if (playerButtonsSample.length < 5) {
      const attrsSummary = Object.entries(el.attribs ?? {})
        .slice(0, 5)
        .map(([k, v]) => `${k}=${String(v).slice(0, 60)}`)
        .join(' ');
      playerButtonsSample.push(`<${el.tagName} ${attrsSummary}>${label.slice(0, 40)}`);
    }

    const langueRaw =
      $el.attr('data-lang') ||
      $el.attr('data-langue') ||
      $el.attr('data-version') ||
      $el.closest('[data-lang]').attr('data-lang') ||
      label;

    const qualiteRaw = $el.attr('data-quality') || $el.attr('data-qualite') || label;
    const serverName =
      $el.attr('data-server') ||
      $el.attr('data-name') ||
      $el.attr('data-host') ||
      label ||
      'Serveur';

    if (directUrl && /^https?:\/\/|^\/[^/]/i.test(directUrl.trim())) {
      registerCandidateUrl(directUrl, serverName, langueRaw, qualiteRaw, 'html-button-data');
    }

    playerButtons.push({
      label,
      serverName,
      langueRaw,
      qualiteRaw,
      directUrl,
      postId: $el.attr('data-post') ?? $el.attr('data-pid') ?? $el.attr('data-newsid') ?? null,
      nume: $el.attr('data-nume') ?? null,
      type: $el.attr('data-type') ?? null,
      nonce: $el.attr('data-nonce') ?? nonce,
      action: $el.attr('data-action') ?? null,
      key: $el.attr('data-k') ?? $el.attr('data-key') ?? null,
      index: $el.attr('data-i') ?? $el.attr('data-index') ?? null,
    });
  });

  // Direct iframes in DOM (hors iframes bande-annonce)
  $('iframe').each((_, el) => {
    const idAttr = ($(el).attr('id') ?? '').toLowerCase();
    if (idAttr.includes('trailer')) return;
    const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-lazy-src');
    if (src) {
      const title = $(el).attr('title') || $(el).attr('data-server') || 'Iframe directe';
      const lang = $(el).attr('data-lang') || title;
      registerCandidateUrl(src, title, lang, '', 'html-iframe');
    }
  });

  // Inline scripts (atob, eval(p,a,c,k,e,d), direct player objects)
  for (const extracted of extractEmbedUrlsFromScriptOrHtml(combinedScripts, pageUrl)) {
    registerCandidateUrl(extracted, detectProvider(extracted), '', '', 'inline-script');
  }

  return {
    pageKind,
    htmlTitle: titleTag || null,
    isDleSite,
    film,
    hints: {
      tmdb_id: tmdbId,
      pid,
      tid,
      type: typeHint,
      nonce,
      playerButtonsCount: playerButtons.length,
    },
    discoveredEpisodes: Array.from(episodeUrls),
    discoveredMovies: Array.from(movieUrls),
    playerButtons,
    playerButtonsSample,
    directLecteurs,
    wrapperUrls,
    requiresJsChallenge,
  };
}
