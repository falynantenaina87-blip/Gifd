import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  extractMediaPage,
  normalizeCoflixResolvePayload,
  parseCookieHeader,
  parseProxyConfig,
  sanitizeCookieHeader,
} from '../extractor';
import { mapPoolSettled, selectShardEntries } from './concurrency';
import {
  classifyExtractionOutcome,
  formatZeroLecteurDiagnostics,
} from './extract-batch-helpers';
import { detectCloudflareChallenge, parseHtmlPage } from './metadata-parser';
import {
  formatFetchError,
  normalizeProxyUrl,
  parseProxyList,
  proxiedFetch,
  redactProxyUrl,
  resetProxyHealthState,
} from './proxy-fetch';
import { createSampleFetch } from './sample-fixtures';
import {
  buildCandidateSitemapUrls,
  extractMediaLinksFromHtml,
  extractRobotsSitemaps,
  extractWpRestUrls,
  looksLikeXmlSitemap,
} from './sitemap-helpers';
import { validateExternalHttpUrl } from './ssrf';
import { chunkUrlsForQuery, detectSupabaseKeyRole, persistFilmsAndLecteursBatch } from './supabase';
import { decodeAtobCalls, extractEmbedUrlsFromScriptOrHtml, unpackDeanEdwards } from './unpacker';
import {
  detectProvider,
  isAllowedPlayerUrl,
  isEditorialOrIgnoredUrl,
  isSagaOrCollectionUrl,
  isSeriesOrAnimeUrl,
  normalizeLangue,
  normalizeQualite,
  shouldProcessSitemapUrl,
} from './url-filters';
import { parseSitemapString } from './xml-stream';

test('parseSitemapString parses sitemapindex and urlset in streaming chunks', async () => {
  const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
  <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap><loc>https://site.test/movies-sitemap1.xml</loc><lastmod>2026-01-10T10:00:00Z</lastmod></sitemap>
    <sitemap><loc>https://site.test/page-sitemap.xml</loc><lastmod>2026-01-01T10:00:00Z</lastmod></sitemap>
    <sitemap><loc>https://site.test/wp-sitemap-users-1.xml</loc></sitemap>
  </sitemapindex>`;

  const parsedIndex = await parseSitemapString(indexXml);
  assert.equal(parsedIndex.kind, 'index');
  assert.equal(parsedIndex.items.length, 3);
  const kept = parsedIndex.items.filter((i) => shouldProcessSitemapUrl(i.loc));
  assert.deepEqual(
    kept.map((k) => k.loc),
    ['https://site.test/movies-sitemap1.xml'],
  );

  const urlsetXml = `<urlset>
    <url><loc>https://site.test/film/matrix-1999/</loc><lastmod>2026-02-01T12:00:00Z</lastmod></url>
    <url><loc>https://site.test/category/action/</loc></url>
    <url><loc>https://site.test/</loc></url>
  </urlset>`;
  const parsedUrls = await parseSitemapString(urlsetXml);
  assert.equal(parsedUrls.kind, 'urlset');
  const filteredUrls = parsedUrls.items.filter((i) => !isEditorialOrIgnoredUrl(i.loc));
  assert.equal(filteredUrls.length, 1);
  assert.equal(filteredUrls[0].loc, 'https://site.test/film/matrix-1999/');
});

test('url-filters strictly exclude ads, trackers, trailers, and Cloudflare', () => {
  assert.equal(isAllowedPlayerUrl('https://challenges.cloudflare.com/turnstile/v0/api.js'), false);
  assert.equal(isAllowedPlayerUrl('https://www.googletagmanager.com/ns.html?id=123'), false);
  assert.equal(isAllowedPlayerUrl('https://site.test/assets/gid.js'), false);
  assert.equal(isAllowedPlayerUrl('https://www.youtube.com/embed/abc123', 'Bande-annonce'), false);
  assert.equal(isAllowedPlayerUrl('https://vidmoly.to/embed-xyz.html', 'Vidmoly VF'), true);

  assert.equal(detectProvider('https://uqload.cx/embed-123.html'), 'Uqload');
  assert.equal(detectProvider('https://site.test/wp-json/coflix/v1/hls?id=1'), 'Direct');
  assert.equal(normalizeLangue('VFQ / French'), 'VF');
  assert.equal(normalizeLangue('VOSTFR HD'), 'VOSTFR');
  assert.equal(normalizeQualite('FHD 1080p'), '1080p');
});

test('unpacker safely decodes Dean Edwards P.A.C.K.E.R. and atob()', () => {
  const packed = `eval(function(p,a,c,k,e,d){while(c--){if(k[c]){p=p.replace(new RegExp('\\\\b'+c.toString(a)+'\\\\b','g'),k[c])}}return p}('0.1="2://3.4/5.6";',7,7,'window|location|https|uqload|cx|embed|html'.split('|'),0,{}))`;
  const unpacked = unpackDeanEdwards(packed);
  assert.ok(unpacked?.includes('https://uqload.cx/embed.html'));

  const b64 = Buffer.from('https://filemoon.sx/e/test123', 'utf8').toString('base64');
  const atobDecoded = decodeAtobCalls(`var x = atob("${b64}");`);
  assert.deepEqual(atobDecoded, ['https://filemoon.sx/e/test123']);

  const urls = extractEmbedUrlsFromScriptOrHtml(`${packed}\nvar u = atob("${b64}");`);
  assert.ok(urls.includes('https://uqload.cx/embed.html'));
  assert.ok(urls.includes('https://filemoon.sx/e/test123'));
});

test('ssrf guard blocks private/loopback and non-http schemes', () => {
  assert.throws(() => validateExternalHttpUrl('http://127.0.0.1:3000/test'));
  assert.throws(() => validateExternalHttpUrl('http://localhost/admin'));
  assert.throws(() => validateExternalHttpUrl('http://169.254.169.254/latest/meta-data'));
  assert.throws(() => validateExternalHttpUrl('http://192.168.1.10/'));
  assert.throws(() => validateExternalHttpUrl('javascript:alert(1)'));
  const ok = validateExternalHttpUrl('https://example.com/film/test/');
  assert.equal(ok.hostname, 'example.com');
});

test('metadata parser detects Cloudflare challenges and series episodes', () => {
  assert.equal(detectCloudflareChallenge('<html><title>Just a moment...</title></html>', 403), true);
  assert.equal(detectCloudflareChallenge('<html lang="fr-fr"><head><title>Un instant...</title></head></html>', 403), true);
  assert.equal(looksLikeXmlSitemap('<html lang="fr-fr"><head><title>Un instant...</title></head></html>', 'text/html'), false);

  const serieHtml = `
    <html><head><title>Test Serie</title></head><body>
      <h1>Test Serie</h1>
      <div class="cf-episode-item"><a href="/episode/test-s01e01/">E1</a></div>
      <div class="cf-episode-item"><a href="/episode/test-s01e02/">E2</a></div>
    </body></html>
  `;
  const parsed = parseHtmlPage(serieHtml, 'https://demo.example/serie/test-serie/');
  assert.equal(parsed.pageKind, 'serie_index');
  assert.equal(parsed.discoveredEpisodes.length, 2);
});

test('extractMediaPage executes end-to-end sample scenarios cleanly', async () => {
  const filmRes = await extractMediaPage('https://demo-source.example/film/inception-2010/', {
    fetchImpl: createSampleFetch('coflix-film'),
    playwrightFallback: false,
    allowPrivateInTests: true,
  });
  assert.equal(filmRes.pageKind, 'film');
  assert.equal(filmRes.film?.tmdb_id, '27205');
  assert.equal(filmRes.film?.annee, 2010);
  assert.equal(filmRes.lecteurs.length, 3);
  assert.ok(filmRes.lecteurs.some((l) => l.fournisseur === 'Vidmoly' && l.langue === 'VF'));
  assert.ok(filmRes.lecteurs.some((l) => l.fournisseur === 'Direct' && l.langue === 'VFF'));

  const serieRes = await extractMediaPage('https://demo-source.example/serie/arcane/', {
    fetchImpl: createSampleFetch('serie-episodes'),
    playwrightFallback: false,
    allowPrivateInTests: true,
  });
  assert.equal(serieRes.pageKind, 'serie_index');
  assert.equal(serieRes.discoveredEpisodes.length, 4);

  const epRes = await extractMediaPage('https://demo-source.example/episode/arcane-s01e03/', {
    fetchImpl: createSampleFetch('wrapper-packer'),
    playwrightFallback: false,
    allowPrivateInTests: true,
  });
  assert.equal(epRes.pageKind, 'episode');
  assert.equal(epRes.film?.code_episode, 'S01E03');
  assert.equal(epRes.lecteurs.length, 3);
  assert.ok(epRes.lecteurs.some((l) => l.url_iframe === 'https://uqload.cx/embed-arcane103.html'));
  assert.ok(epRes.lecteurs.some((l) => l.url_iframe === 'https://filemoon.sx/e/arcane103vostfr'));
  assert.ok(epRes.lecteurs.some((l) => l.url_iframe === 'https://voe.sx/e/arcane103vostfr'));
});

test('sitemap-helpers parse robots.txt, detect XML vs Cloudflare HTML, and build candidates', () => {
  const robots = `
    User-agent: *
    Disallow: /wp-admin/
    Sitemap: https://coflix.red/custom-sitemap.xml # comment
    Sitemap: /secondary-sitemap.xml
  `;
  const found = extractRobotsSitemaps(robots, 'https://coflix.red');
  assert.deepEqual(found, [
    'https://coflix.red/custom-sitemap.xml',
    'https://coflix.red/secondary-sitemap.xml',
  ]);

  assert.equal(looksLikeXmlSitemap('<?xml version="1.0"?><sitemapindex></sitemapindex>', 'application/xml'), true);
  assert.equal(looksLikeXmlSitemap('<!doctype html><title>Just a moment...</title>', 'text/html'), false);
  assert.equal(looksLikeXmlSitemap('error code: 1005', 'text/plain'), false);

  const candidates = buildCandidateSitemapUrls(new URL('https://coflix.red/'), found);
  assert.equal(candidates[0], 'https://coflix.red/custom-sitemap.xml');
  assert.ok(candidates.includes('https://coflix.red/sitemap_index.xml'));

  const proxy = parseProxyConfig('http://user1:pass%232@proxy.example.com:8080');
  assert.deepEqual(proxy, {
    server: 'http://proxy.example.com:8080',
    username: 'user1',
    password: 'pass#2',
  });
});

test('parseCookieHeader and sanitizeCookieHeader strip invalid fields, prefixes, newlines, and JSON exports', () => {
  const messy = `"Cookie: cf_clearance=abc.123;\n path=/; domain=.coflix.red; HttpOnly; Secure; bad name=nope; __cf_bm=xyz_456"`;
  const parsed = parseCookieHeader(messy, 'coflix.red', 'https://coflix.red');
  assert.deepEqual(parsed, [
    { name: 'cf_clearance', value: 'abc.123', url: 'https://coflix.red/', secure: true },
    { name: '__cf_bm', value: 'xyz_456', url: 'https://coflix.red/', secure: true },
  ]);
  assert.equal(sanitizeCookieHeader(messy), 'cf_clearance=abc.123; __cf_bm=xyz_456');

  const jsonExport = JSON.stringify([
    { name: 'cf_clearance', value: 'tok999', domain: '.coflix.red' },
    { name: 'bad:name', value: 'x' },
  ]);
  assert.equal(sanitizeCookieHeader(jsonExport), 'cf_clearance=tok999');

  const hostAndGa =
    '__Host-user_session_same_site=1; _ga=GA1.1.1511536274.1796294177; _ga_Y8J8NPBSFW=GS2.1.s1796821226$o2$g1';
  const hostParsed = parseCookieHeader(hostAndGa, 'coflix.red', 'https://coflix.red');
  assert.equal(hostParsed.length, 3);
  assert.deepEqual(hostParsed[0], {
    name: '__Host-user_session_same_site',
    value: '1',
    url: 'https://coflix.red/',
    secure: true,
  });
  assert.equal(hostParsed[2].value, 'GS2.1.s1796821226$o2$g1');
});

test('extractMediaLinksFromHtml and extractWpRestUrls discover catalog items from blocked-sitemap sites', () => {
  const html = `
    <a href="/film/dune-2021/">Dune</a>
    <a href="/serie/fallout/">Fallout</a>
    <a href="/films/page/2/">Page 2</a>
    <a href="https://external.site/film/nope/">External</a>
  `;
  const { mediaUrls, nextPageUrls } = extractMediaLinksFromHtml(
    html,
    'https://coflix.red/films/',
    'https://coflix.red',
  );
  assert.deepEqual(mediaUrls, [
    'https://coflix.red/film/dune-2021/',
    'https://coflix.red/serie/fallout/',
  ]);
  assert.deepEqual(nextPageUrls, ['https://coflix.red/films/page/2/']);

  const dleHtml = `
    <a href="/15141758-omega.html">Omega</a>
    <a href="/index.php?newsid=998877">NewsId Film</a>
    <a href="/films/page/2/">Page 2</a>
    <a href="/?cstart=3">Page 3</a>
  `;
  const dleLinks = extractMediaLinksFromHtml(dleHtml, 'https://flemmix.test/', 'https://flemmix.test', {
    moviesOnly: true,
  });
  assert.deepEqual(dleLinks.mediaUrls, [
    'https://flemmix.test/15141758-omega.html',
    'https://flemmix.test/index.php?newsid=998877',
  ]);
  assert.deepEqual(dleLinks.nextPageUrls, [
    'https://flemmix.test/films/page/2/',
    'https://flemmix.test/?cstart=3',
  ]);
  assert.equal(shouldProcessSitemapUrl('https://flemmix.test/uploads/static.xml', true), false);
  assert.equal(shouldProcessSitemapUrl('https://flemmix.test/uploads/news1.xml', true), true);

  const wp = extractWpRestUrls([
    { link: 'https://coflix.red/film/alien-1979/', modified_gmt: '2026-12-01T10:00:00' },
  ]);
  assert.equal(wp.length, 1);
  assert.equal(wp[0].loc, 'https://coflix.red/film/alien-1979/');
  assert.equal(wp[0].lastmod, '2026-12-01T10:00:00.000Z');
});

test('MOVIES_ONLY filters exclude series/animes/episodes while keeping feature films and sagas', () => {
  // Sitemaps filtering
  assert.equal(shouldProcessSitemapUrl('https://coflix.red/movies-sitemap.xml', true), true);
  assert.equal(shouldProcessSitemapUrl('https://coflix.red/saga-sitemap.xml', true), true);
  assert.equal(shouldProcessSitemapUrl('https://coflix.red/post-sitemap.xml', true), true);
  assert.equal(shouldProcessSitemapUrl('https://coflix.red/series-sitemap.xml', true), false);
  assert.equal(shouldProcessSitemapUrl('https://coflix.red/animes-sitemap.xml', true), false);
  assert.equal(shouldProcessSitemapUrl('https://coflix.red/episodes-sitemap1.xml', true), false);
  assert.equal(shouldProcessSitemapUrl('https://coflix.red/series-sitemap.xml', false), true);

  // URL filtering
  assert.equal(isSeriesOrAnimeUrl('https://coflix.red/serie/arcane/'), true);
  assert.equal(isSeriesOrAnimeUrl('https://coflix.red/episode/arcane-s01e01/'), true);
  assert.equal(isSeriesOrAnimeUrl('https://coflix.red/anime/frieren/'), true);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/serie-streaming/12345-arcane.html'), true);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/serie-en-streaming/12345-arcane.html'), true);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/saison-complete/12345-arcane.html'), true);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/anime-vf/12345-frieren.html'), true);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/dessin-anime/12345-shrek.html'), true);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/12345-arcane-saison-1.html'), true);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/film-streaming/12345-omega.html'), false);
  assert.equal(isSeriesOrAnimeUrl('https://flemmix.bio/film-en-streaming/12345-omega.html'), false);
  assert.equal(isSeriesOrAnimeUrl('https://coflix.red/film/tv-party-2022/'), false);
  assert.equal(isSeriesOrAnimeUrl('https://coflix.red/film/a-series-of-unfortunate-events/'), false);
  assert.equal(isSeriesOrAnimeUrl('https://coflix.red/saga/harry-potter/'), false);
  assert.equal(isSagaOrCollectionUrl('https://coflix.red/saga/harry-potter/'), true);
  assert.equal(isSagaOrCollectionUrl('https://coflix.red/collection/marvel/'), true);

  assert.equal(isEditorialOrIgnoredUrl('https://coflix.red/film/inception/', true), false);
  assert.equal(isEditorialOrIgnoredUrl('https://coflix.red/saga/lord-of-the-rings/', true), false);
  assert.equal(isEditorialOrIgnoredUrl('https://coflix.red/serie/fallout/', true), true);
  assert.equal(isEditorialOrIgnoredUrl('https://coflix.red/serie/fallout/', false), false);

  // HTML discovery with moviesOnly=true
  const catalogHtml = `
    <a href="/film/dune-2021/">Dune</a>
    <a href="/saga/dune-saga/">Saga Dune</a>
    <a href="/collection/sci-fi/">Collection Sci-Fi</a>
    <a href="/serie/fallout/">Fallout</a>
    <a href="/anime/solo-leveling/">Solo Leveling</a>
    <a href="/episode/fallout-s01e01/">E01</a>
  `;
  const { mediaUrls } = extractMediaLinksFromHtml(
    catalogHtml,
    'https://coflix.red/',
    'https://coflix.red',
    { moviesOnly: true },
  );
  assert.deepEqual(mediaUrls, [
    'https://coflix.red/film/dune-2021/',
    'https://coflix.red/saga/dune-saga/',
    'https://coflix.red/collection/sci-fi/',
  ]);

  // Saga index page discovers constituent movies without saving an empty saga row
  const sagaHtml = `
    <html><head><title>Saga Matrix</title></head><body>
      <h1>Saga Matrix</h1>
      <a href="/film/matrix-1999/">Matrix</a>
      <a href="/film/matrix-reloaded-2003/">Matrix Reloaded</a>
      <a href="/serie/animatrix-serie/">Ignoré</a>
    </body></html>
  `;
  const parsedSaga = parseHtmlPage(sagaHtml, 'https://coflix.red/saga/matrix/');
  assert.equal(parsedSaga.pageKind, 'saga_index');
  assert.deepEqual(parsedSaga.discoveredMovies, [
    'https://coflix.red/film/matrix-1999/',
    'https://coflix.red/film/matrix-reloaded-2003/',
  ]);
});

test('chunkUrlsForQuery keeps each PostgREST GET .in() batch under max encoded bytes', () => {
  const longUrls = Array.from(
    { length: 120 },
    (_, idx) => `https://exemple-streaming.com/film/un-titre-de-film-tres-long-numero-${idx}-streaming-vf-hd/`,
  );
  const chunks = chunkUrlsForQuery(longUrls, 3000, 35);
  assert.ok(chunks.length >= 4);
  assert.equal(chunks.flat().length, 120);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 35);
    const encodedSize = chunk.reduce((acc, u) => acc + encodeURIComponent(u).length + 3, 0);
    assert.ok(encodedSize <= 3000);
  }
});

test('detectSupabaseKeyRole identifies anon/publishable keys vs service_role/secret keys', () => {
  const makeJwt = (role: string) =>
    `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.sig`;

  assert.equal(detectSupabaseKeyRole('sb_publishable_abc123'), 'anon');
  assert.equal(detectSupabaseKeyRole('sb_secret_xyz989'), 'service_role');
  assert.equal(detectSupabaseKeyRole(makeJwt('anon')), 'anon');
  assert.equal(detectSupabaseKeyRole(makeJwt('service_role')), 'service_role');
  assert.equal(detectSupabaseKeyRole('not-a-jwt'), 'unknown');
});

test('mapPoolSettled isolates slow/failing tasks and selectShardEntries partitions URLs without overlap', async () => {
  const results = await mapPoolSettled([1, 2, 3, 4], 4, async (n) => {
    if (n === 2) throw new Error('dead host');
    return n * 10;
  });
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[2].status, 'fulfilled');
  assert.equal(results[3].status, 'fulfilled');

  const urls = Array.from({ length: 100 }, (_, i) => ({ url: `https://site.test/film/movie-${i}/` }));
  const s0 = selectShardEntries(urls, 0, 3, 100);
  const s1 = selectShardEntries(urls, 1, 3, 100);
  const s2 = selectShardEntries(urls, 2, 3, 100);
  assert.equal(s0.length + s1.length + s2.length, 100);
  const allUnique = new Set([...s0, ...s1, ...s2].map((x) => x.url));
  assert.equal(allUnique.size, 100);
});

test('extractMediaPage never invokes Playwright on 403 non-Cloudflare or empty API resolve list', async () => {
  let playwrightInvoked = false;
  const fakePool = {
    withPage: async () => {
      playwrightInvoked = true;
      throw new Error('Playwright should not be invoked');
    },
  } as unknown as import('../extractor').PlaywrightPool;

  const forbiddenRes = await extractMediaPage('https://demo.example/film/blocked/', {
    fetchImpl: async () => new Response('<html><body>403 Forbidden nginx</body></html>', { status: 403 }),
    playwrightFallback: true,
    playwrightPool: fakePool,
    allowPrivateInTests: true,
  });
  assert.equal(forbiddenRes.blockedReason, 'forbidden');
  assert.equal(playwrightInvoked, false);

  const emptyResolveRes = await extractMediaPage('https://demo.example/film/no-links/', {
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('/wp-json/coflix/v1/resolve')) {
        return new Response(JSON.stringify({ servers: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        '<html><head><title>Empty Film</title></head><body data-tmdb="999"><h1>Empty Film</h1></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    },
    playwrightFallback: true,
    playwrightPool: fakePool,
    allowPrivateInTests: true,
  });
  assert.equal(emptyResolveRes.pageKind, 'film');
  assert.equal(emptyResolveRes.lecteurs.length, 0);
  assert.equal(playwrightInvoked, false);
});

test('persistFilmsAndLecteursBatch writes films and lecteurs in 2 batch requests without N+1', async () => {
  const calls: Array<{ table: string; rowsCount: number }> = [];
  const fakeSupabase = {
    from(table: string) {
      return {
        upsert(rows: Array<Record<string, unknown>>) {
          calls.push({ table, rowsCount: rows.length });
          if (table === 'films') {
            return {
              select() {
                return Promise.resolve({
                  data: rows.map((r, idx) => ({ id: 100 + idx, url_source: r.url_source })),
                  error: null,
                });
              },
            };
          }
          return Promise.resolve({ error: null });
        },
      };
    },
  } as unknown as import('@supabase/supabase-js').SupabaseClient;

  const stats = await persistFilmsAndLecteursBatch(fakeSupabase, [
    {
      film: {
        media_type: 'film',
        titre: 'Film A',
        titre_serie: null,
        saison: 0,
        episode: 0,
        code_episode: null,
        annee: 2024,
        slug: 'film-a',
        cle_tri: 'film a',
        tmdb_id: '10',
        poster_url: null,
        synopsis: null,
        url_source: 'https://site.test/film/a/',
        lastmod: null,
      },
      lecteurs: [
        {
          nom_serveur: 'Vidmoly',
          fournisseur: 'Vidmoly',
          langue: 'VF',
          qualite: 'HD',
          url_iframe: 'https://vidmoly.to/e/1',
        },
        {
          nom_serveur: 'Vidmoly Dup',
          fournisseur: 'Vidmoly',
          langue: 'VF',
          qualite: 'HD',
          url_iframe: 'https://vidmoly.to/e/1',
        },
      ],
    },
    {
      film: {
        media_type: 'film',
        titre: 'Film B',
        titre_serie: null,
        saison: 0,
        episode: 0,
        code_episode: null,
        annee: 2025,
        slug: 'film-b',
        cle_tri: 'film b',
        tmdb_id: '20',
        poster_url: null,
        synopsis: null,
        url_source: 'https://site.test/film/b/',
        lastmod: null,
      },
      lecteurs: [
        {
          nom_serveur: 'Uqload',
          fournisseur: 'Uqload',
          langue: 'VOSTFR',
          qualite: '1080p',
          url_iframe: 'https://uqload.cx/e/2',
        },
      ],
    },
  ]);

  assert.equal(stats.filmsSaved, 2);
  assert.equal(stats.lecteursSaved, 2);
  assert.deepEqual(calls, [
    { table: 'films', rowsCount: 2 },
    { table: 'lecteurs', rowsCount: 2 },
  ]);
});

test('extractMediaPage handles WordPress mdtheme hints (postid, embed.php -> video.php -> uqload, /coflix/v1/hls)', async () => {
  const mdHtml = `
    <!doctype html>
    <html>
      <head>
        <title>Avengers (2012) Streaming VF - Coflix</title>
        <link rel="alternate" type="application/json" href="https://demo-md.example/wp-json/wp/v2/movies/19477" />
      </head>
      <body class="movie-template postid-19477">
        <h1>Avengers</h1>
        <script>window.__CF_CFG__ = { tmdbId: 24428 };</script>
      </body>
    </html>
  `;

  const parsed = parseHtmlPage(mdHtml, 'https://demo-md.example/film/avengers/');
  assert.equal(parsed.hints.pid, '19477');
  assert.equal(parsed.hints.tmdb_id, '24428');
  assert.equal(parsed.htmlTitle, 'Avengers (2012) Streaming VF - Coflix');

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'https://demo-md.example/film/avengers/') {
      return new Response(mdHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === 'https://demo-md.example/wp-json/coflix/v1/resolve?tmdb=24428&type=movie&year=2012&pid=19477') {
      return new Response(
        JSON.stringify({
          data: {
            k: 'res4:tmdb24428:movie:::p19477',
            embeds: [
              { name: 'Uqload', lang: 'VF', i: 0 },
              { name: 'Direct', lang: 'VFF', i: 1 },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://demo-md.example/wp-json/coflix/v1/play?k=res4%3Atmdb24428%3Amovie%3A%3A%3Ap19477&i=0') {
      return new Response(JSON.stringify({ url: 'https://demo-md.example/embed.php?id=av12' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://demo-md.example/embed.php?id=av12') {
      return new Response('<iframe src="/video.php?link=abc&sb=uqload"></iframe>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://demo-md.example/video.php?link=abc&sb=uqload') {
      return new Response('', {
        status: 302,
        headers: { location: 'https://uqload.cx/embed-avengers2012.html' },
      });
    }
    if (url === 'https://demo-md.example/wp-json/coflix/v1/play?k=res4%3Atmdb24428%3Amovie%3A%3A%3Ap19477&i=1') {
      return new Response(
        JSON.stringify({ hls: '/wp-json/coflix/v1/hls?u=abc&r=def' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('Not found', { status: 404 });
  }) as typeof fetch;

  const result = await extractMediaPage('https://demo-md.example/film/avengers/', {
    fetchImpl,
    playwrightFallback: false,
    allowPrivateInTests: true,
  });

  assert.equal(result.lecteurs.length, 2);
  assert.ok(result.lecteurs.some((l) => l.url_iframe === 'https://uqload.cx/embed-avengers2012.html'));
  assert.ok(
    result.lecteurs.some(
      (l) => l.url_iframe === 'https://demo-md.example/wp-json/coflix/v1/hls?u=abc&r=def' && l.fournisseur === 'Direct',
    ),
  );
});

test('normalizeCoflixResolvePayload distinguishes canonical empty vs nested/variant formats', () => {
  assert.equal(normalizeCoflixResolvePayload({ servers: [] }).isCanonicalEmpty, true);
  assert.equal(normalizeCoflixResolvePayload({ ok: true, count: 0, servers: [] }).isCanonicalEmpty, true);
  assert.equal(
    normalizeCoflixResolvePayload({ html: '<button class="cfp-item">Vidmoly</button>' }).isCanonicalEmpty,
    false,
  );

  const nested = normalizeCoflixResolvePayload({
    vf: {
      Vidmoly: 'https://vidmoly.to/embed-test.html',
    },
  });
  assert.equal(nested.items.length, 1);
  assert.equal(nested.items[0].langue, 'vf');
  assert.equal(nested.items[0].name, 'Vidmoly');
});

test('classifyExtractionOutcome never marks 0-lecteur film/episode as done and formats diagnostics', () => {
  const zeroFilmResult = {
    url: 'https://demo.example/film/sans-lecteur/',
    pageKind: 'film' as const,
    levelUsed: 'A+B' as const,
    httpStatus: 200,
    blockedReason: null,
    film: {
      media_type: 'film' as const,
      titre: 'Film Test',
      titre_serie: null,
      saison: 0,
      episode: 0,
      code_episode: null,
      annee: 2024,
      slug: 'sans-lecteur',
      cle_tri: 'film test',
      tmdb_id: '123',
      poster_url: null,
      synopsis: null,
      url_source: 'https://demo.example/film/sans-lecteur/',
      lastmod: null,
    },
    lecteurs: [],
    discoveredEpisodes: [],
    discoveredMovies: [],
    hints: {
      tmdb_id: '123',
      pid: '456',
      tid: null,
      type: 'movie' as const,
      nonce: null,
      playerButtonsCount: 0,
    },
    apiCalls: [],
    warnings: [],
    durationMs: 1200,
    diagnostics: {
      htmlTitle: 'Film Test Streaming',
      resolveUrl: 'https://demo.example/wp-json/coflix/v1/resolve?tmdb=123',
      resolveStatus: 200,
      resolveBodySnippet: '{"servers":[]}',
      playwrightTriggered: false,
      playwrightSkipReason: 'API /resolve a retourné une liste canonique vide',
      capturedRequests: [],
    },
  };

  const action = classifyExtractionOutcome(zeroFilmResult.url, zeroFilmResult, true);
  assert.equal(action.kind, 'error');
  if (action.kind === 'error') {
    assert.ok(action.lastError.includes('0 lecteur trouvé'));
    assert.ok(action.lastError.includes('tmdb=123'));
  }

  const diagText = formatZeroLecteurDiagnostics(zeroFilmResult, 1);
  assert.ok(diagText.includes('[Extract][Diag #1/5]'));
  assert.ok(diagText.includes('Film Test Streaming'));
  assert.ok(diagText.includes('API /resolve a retourné une liste canonique vide'));
});

test('extractMediaPage and url-filters support DataLife Engine (DLE FSV1) sites', async () => {
  assert.equal(isEditorialOrIgnoredUrl('https://source1.test/xfsearch/version-film/VOSTFR/', true), true);
  assert.equal(isEditorialOrIgnoredUrl('https://source1.test/index.php?do=xfsearch&xfname=version-film', true), true);
  assert.equal(isEditorialOrIgnoredUrl('https://source1.test/s-tv/s-vf/', true), true);
  assert.equal(isEditorialOrIgnoredUrl('https://source1.test/15141748-the-devils-hour-saison-3-2022.html', true), true);
  assert.equal(isEditorialOrIgnoredUrl('https://source1.test/15141758-omega.html', true), false);

  const parsedSeasonTitle = parseHtmlPage(
    '<html><head><title>série The Devil\'s Hour saison 3 en streaming complet</title></head><body><h1>The Devil\'s Hour</h1></body></html>',
    'https://source1.test/15141748-the-devils-hour.html',
  );
  assert.equal(parsedSeasonTitle.film.media_type, 'serie');

  const dleHtml = `
    <!doctype html>
    <html>
      <head><title>Omega streaming complet 2026</title></head>
      <body>
        <h1>Omega</h1>
        <iframe id="trailer-iframe" src="https://www.youtube.com/embed/jzwvBzTC_6c"></iframe>
        <button class="player-option" data-url="https://vidzy.test/embed-omega1.html" data-lang="VF">Vidzy VF</button>
        <button class="player-option">UQLOAD</button>
      </body>
    </html>
  `;

  const parsed = parseHtmlPage(dleHtml, 'https://source1.test/15141758-omega.html');
  assert.equal(parsed.isDleSite, true);
  assert.equal(parsed.hints.pid, '15141758');
  assert.equal(parsed.hints.playerButtonsCount, 2);

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'https://source1.test/15141758-omega.html') {
      return new Response(dleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === 'https://source1.test/engine/ajax/film_api.php?id=15141758') {
      return new Response(
        JSON.stringify({
          players: {
            french: {
              VOE: 'https://voe.sx/e/omega123',
            },
            vostfr: [
              { name: 'Uqload', lang: 'VOSTFR', url: 'https://uqload.cx/embed-omega456.html' },
            ],
          },
          meta: {
            affiche: 'https://image.tmdb.org/t/p/w500/omega.jpg',
            trailer: 'Cseg1HBQSOM',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('Not found', { status: 404 });
  }) as typeof fetch;

  const result = await extractMediaPage('https://source1.test/15141758-omega.html', {
    fetchImpl,
    playwrightFallback: false,
    allowPrivateInTests: true,
  });

  assert.equal(result.pageKind, 'film');
  assert.equal(result.film?.poster_url, 'https://image.tmdb.org/t/p/w500/omega.jpg');
  assert.equal(result.lecteurs.length, 3);
  assert.ok(result.lecteurs.some((l) => l.url_iframe === 'https://vidzy.test/embed-omega1.html'));
  assert.ok(result.lecteurs.some((l) => l.url_iframe === 'https://voe.sx/e/omega123' && l.langue === 'VF'));
  assert.ok(
    result.lecteurs.some((l) => l.url_iframe === 'https://uqload.cx/embed-omega456.html' && l.langue === 'VOSTFR'),
  );
  assert.ok(!result.lecteurs.some((l) => l.url_iframe.includes('youtube.com') || l.url_iframe.includes('image.tmdb.org')));
});

test('proxy-fetch normalizes host:port:user:pass, redacts credentials, and unwraps fetch error causes', () => {
  assert.equal(
    normalizeProxyUrl('"198.51.100.10:8080:myuser:p@ss#1"'),
    'http://myuser:p%40ss%231@198.51.100.10:8080',
  );
  assert.equal(normalizeProxyUrl('203.0.113.5:3128'), 'http://203.0.113.5:3128');
  assert.deepEqual(
    parseProxyList('http://u1:p1@p1.test:8080, socks5://u2:p2@p2.test:1080\n203.0.113.9:9000'),
    [
      'http://u1:p1@p1.test:8080',
      'socks5://u2:p2@p2.test:1080',
      'http://203.0.113.9:9000',
    ],
  );
  assert.equal(redactProxyUrl('http://user:secret@proxy.example.com:8080'), 'http://***@proxy.example.com:8080');

  const innerErr = Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  });
  const topErr = new TypeError('fetch failed', { cause: innerErr });
  const formatted = formatFetchError(topErr);
  assert.ok(formatted.includes('Proxy response (403)'));
  assert.ok(formatted.includes('UND_ERR_CONNECT_TIMEOUT'));
});

test('proxiedFetch falls back to direct request when configured proxy tunnel fails', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end('<urlset><url><loc>https://site.test/film/ok/</loc></url></urlset>');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const targetUrl = `http://127.0.0.1:${address.port}/sitemap.xml`;

  // Port fermé sur localhost pour simuler un proxy mort / ERR_TUNNEL_CONNECTION_FAILED
  const deadProxyServer = http.createServer();
  await new Promise<void>((resolve) => deadProxyServer.listen(0, '127.0.0.1', resolve));
  const deadAddr = deadProxyServer.address();
  assert.ok(deadAddr && typeof deadAddr === 'object');
  const deadPort = deadAddr.port;
  await new Promise<void>((resolve) => deadProxyServer.close(() => resolve()));

  const prevProxy = process.env.SOURCE_PROXY_URL;
  const prevStrict = process.env.SOURCE_PROXY_STRICT;
  resetProxyHealthState();
  process.env.SOURCE_PROXY_URL = `http://127.0.0.1:${deadPort}`;
  delete process.env.SOURCE_PROXY_STRICT;

  try {
    const res = await proxiedFetch(targetUrl, { signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('<urlset>'));
  } finally {
    resetProxyHealthState();
    if (prevProxy === undefined) delete process.env.SOURCE_PROXY_URL;
    else process.env.SOURCE_PROXY_URL = prevProxy;
    if (prevStrict === undefined) delete process.env.SOURCE_PROXY_STRICT;
    else process.env.SOURCE_PROXY_STRICT = prevStrict;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});




