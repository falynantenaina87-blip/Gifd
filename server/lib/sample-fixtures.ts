/**
 * Jeux de données déterministes locaux pour tester le pipeline complet d'extraction
 * (HTML, JSON-LD, API /wp-json/coflix/v1/, wrapper P.A.C.K.E.R., série) sans accès réseau externe.
 */

export type SampleScenarioId = 'coflix-film' | 'serie-episodes' | 'wrapper-packer';

export interface SampleScenario {
  id: SampleScenarioId;
  label: string;
  url: string;
  description: string;
}

export const SAMPLE_SCENARIOS: SampleScenario[] = [
  {
    id: 'coflix-film',
    label: 'Film Coflix + API REST',
    url: 'https://demo-source.example/film/inception-2010/',
    description: 'Fiche film avec JSON-LD, API /wp-json/coflix/v1/resolve + /play et flux HLS direct.',
  },
  {
    id: 'serie-episodes',
    label: 'Fiche Série (Découverte épisodes)',
    url: 'https://demo-source.example/serie/arcane/',
    description: 'Page série contenant une liste complète d’épisodes à injecter dans sitemap_entries.',
  },
  {
    id: 'wrapper-packer',
    label: 'Épisode + Wrapper P.A.C.K.E.R.',
    url: 'https://demo-source.example/episode/arcane-s01e03/',
    description: 'Épisode avec wrapper embed.php contenant atob() et script eval(p,a,c,k,e,d) + filtrage pub.',
  },
];

export function createSampleFetch(scenarioId: SampleScenarioId): typeof fetch {
  const routes = new Map<string, { status: number; contentType: string; body: string }>();

  // 1. Film Coflix + API REST
  routes.set('https://demo-source.example/film/inception-2010/', {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: `
      <!doctype html>
      <html lang="fr">
        <head>
          <title>Inception (2010) Streaming VF / VOSTFR</title>
          <meta property="og:title" content="Inception" />
          <meta property="og:image" content="https://demo-source.example/posters/inception.jpg" />
          <meta property="og:description" content="Dom Cobb est un voleur expérimenté dans l'art périlleux de l'extraction." />
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Movie",
              "name": "Inception",
              "description": "Dom Cobb est un voleur expérimenté dans l'art périlleux de l'extraction."
            }
          </script>
        </head>
        <body>
          <h1>Inception</h1>
          <span class="year">2010</span>
          <div class="cfp-menu" data-tmdb="27205" data-pid="44812">
            <button class="cfp-item" data-server="Vidmoly" data-lang="VF" data-quality="1080p">Vidmoly VF</button>
            <button class="cfp-item" data-server="Vidoza" data-lang="VOSTFR" data-quality="720p">Vidoza VOSTFR</button>
          </div>
          <iframe src="https://challenges.cloudflare.com/turnstile/v0/api.js" title="Ignore"></iframe>
          <iframe src="https://www.youtube.com/embed/YoHD9XEInc0?trailer=1" title="Bande-annonce"></iframe>
        </body>
      </html>
    `,
  });

  routes.set('https://demo-source.example/wp-json/coflix/v1/resolve?tmdb=27205&type=movie&year=2010&pid=44812', {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      k: 'tok_27205',
      servers: [
        { name: 'Vidmoly', lang: 'VF', quality: '1080p', i: 0 },
        { name: 'Vidoza', lang: 'VOSTFR', quality: '720p', i: 1 },
        { name: 'Direct HLS', lang: 'VFF', quality: '1080p', hls: 'https://demo-source.example/wp-json/coflix/v1/hls?id=27205.m3u8' },
      ],
    }),
  });

  routes.set('https://demo-source.example/wp-json/coflix/v1/play?k=tok_27205&i=0', {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ url: 'https://vidmoly.to/embed-inception-vf.html' }),
  });

  routes.set('https://demo-source.example/wp-json/coflix/v1/play?k=tok_27205&i=1', {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ url: 'https://vidoza.net/embed-inception-vostfr.html' }),
  });

  // 2. Série avec découverte d'épisodes
  routes.set('https://demo-source.example/serie/arcane/', {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: `
      <!doctype html>
      <html lang="fr">
        <head>
          <title>Arcane Streaming VF / VOSTFR</title>
          <meta property="og:title" content="Arcane" />
          <meta property="og:description" content="Championnes de leurs cités jumelles et rivales, deux sœurs se battent." />
        </head>
        <body>
          <h1>Arcane</h1>
          <div class="episodes-list">
            <div class="cf-episode-item"><a href="/episode/arcane-s01e01/">S01E01</a></div>
            <div class="cf-episode-item"><a href="/episode/arcane-s01e02/">S01E02</a></div>
            <div class="cf-episode-item"><a href="/episode/arcane-s01e03/">S01E03</a></div>
            <a class="cf-ep-nav-btn" href="/episode/arcane-s01e04/">S01E04</a>
          </div>
        </body>
      </html>
    `,
  });

  // 3. Épisode + Wrapper P.A.C.K.E.R. + atob
  routes.set('https://demo-source.example/episode/arcane-s01e03/', {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: `
      <!doctype html>
      <html lang="fr">
        <head>
          <title>Arcane Saison 1 Épisode 3</title>
          <meta property="og:title" content="Arcane - S01E03" />
          <meta property="og:description" content="La violence secoue les bas-fonds de Zaun." />
        </head>
        <body>
          <nav class="breadcrumb"><a href="/serie/arcane/">Arcane</a></nav>
          <h1>Arcane S01E03</h1>
          <script>
            var tmdb_id = "94605";
            var tid = "8801";
          </script>
          <button class="cfp-item" data-server="Uqload" data-lang="VF" data-quality="1080p" data-url="/embed.php?id=arc103">Uqload VF</button>
          <button class="cfp-item" data-server="Filemoon" data-lang="VOSTFR" data-quality="720p" data-url="/video.php?link=fm103">Filemoon VOSTFR</button>
          <iframe src="https://www.googletagmanager.com/ns.html?id=GTM-XYZ"></iframe>
        </body>
      </html>
    `,
  });

  routes.set('https://demo-source.example/wp-json/coflix/v1/resolve?tmdb=94605&type=tv&season=1&episode=3&tid=8801', {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      servers: [
        { name: 'VOE', lang: 'VOSTFR', quality: '1080p', url: 'https://voe.sx/e/arcane103vostfr' },
      ],
    }),
  });

  // Wrapper 1 : script P.A.C.K.E.R. qui déballe window.location = 'https://uqload.cx/embed-arcane103.html'
  routes.set('https://demo-source.example/embed.php?id=arc103', {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: `
      <html><body><script>
        eval(function(p,a,c,k,e,d){while(c--){if(k[c]){p=p.replace(new RegExp('\\\\b'+c.toString(a)+'\\\\b','g'),k[c])}}return p}('0.1="2://3.4/5-6.7";',8,8,'window|location|https|uqload|cx|embed|arcane103|html'.split('|'),0,{}))
      </script></body></html>
    `,
  });

  // Wrapper 2 : atob base64
  const encodedFilemoon = Buffer.from('https://filemoon.sx/e/arcane103vostfr', 'utf8').toString('base64');
  routes.set('https://demo-source.example/video.php?link=fm103', {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: `
      <html><body><script>
        var target = atob("${encodedFilemoon}");
        location.replace(target);
      </script></body></html>
    `,
  });

  void scenarioId;

  return (async (input: RequestInfo | URL) => {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hit = routes.get(reqUrl);
    if (!hit) {
      return new Response('Not found in sample fixture', { status: 404 });
    }
    return new Response(hit.body, {
      status: hit.status,
      headers: { 'Content-Type': hit.contentType },
    });
  }) as typeof fetch;
}
