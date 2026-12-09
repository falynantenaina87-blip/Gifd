import { useState, type FormEvent } from 'react';
import { Play, Copy, Check, ExternalLink, Film, AlertCircle } from 'lucide-react';
import type { ExtractionResult } from '../../server/types';
import type { SampleScenario } from '../../server/lib/sample-fixtures';

interface ExtractionTesterProps {
  samples: SampleScenario[];
}

type ResultTab = 'summary' | 'lecteurs' | 'trace' | 'json';

export function ExtractionTester({ samples }: ExtractionTesterProps) {
  const [urlInput, setUrlInput] = useState('');
  const [playwrightFallback, setPlaywrightFallback] = useState(true);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractionResult | null>(null);
  const [activeSampleLabel, setActiveSampleLabel] = useState<string | null>(null);
  const [activeResultTab, setActiveResultTab] = useState<ResultTab>('summary');
  const [jsonCopied, setJsonCopied] = useState(false);

  const runExtraction = async (payload: {
    url?: string;
    sampleScenarioId?: string;
    playwrightFallback: boolean;
  }) => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/test-extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        result?: ExtractionResult;
        error?: string;
        sampleLabel?: string;
      };
      if (!res.ok || !data.result) {
        setErrorMsg(data.error ?? "L'extraction a échoué.");
        setResult(null);
        return;
      }
      setResult(data.result);
      setActiveSampleLabel(data.sampleLabel ?? null);
      setActiveResultTab('summary');
    } catch {
      setErrorMsg('Impossible de joindre le serveur local (/api/test-extract).');
      setResult(null);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setErrorMsg('Veuillez saisir une URL http(s) valide avant de lancer le test.');
      return;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setErrorMsg('Seuls les protocoles http:// et https:// sont autorisés.');
        return;
      }
    } catch {
      setErrorMsg('Format d’URL invalide (ex. https://exemple-source.com/film/...).');
      return;
    }

    void runExtraction({ url: trimmed, playwrightFallback });
  };

  const handleSampleRun = (sample: SampleScenario) => {
    setUrlInput(sample.url);
    void runExtraction({ sampleScenarioId: sample.id, playwrightFallback: false });
  };

  const handleCopyJson = async () => {
    if (!result) return;
    await navigator.clipboard.writeText(JSON.stringify(result, null, 2));
    setJsonCopied(true);
    setTimeout(() => setJsonCopied(false), 2000);
  };

  return (
    <section className="space-y-8">
      <div className="border-b border-slate-200 pb-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 text-balance">
          Testeur d’extraction unitaire
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm text-slate-600">
          Inspectez le pipeline Niveau A (HTTP + API Coflix + wrappers) et Niveau B (Playwright) sur
          une URL cible ou sur les scénarios de démonstration intégrés.
        </p>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-6">
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="target-url" className="block text-sm font-medium text-slate-900">
              URL de la fiche à extraire (film, série ou épisode)
            </label>
            <div className="mt-2 flex flex-col gap-3 sm:flex-row">
              <input
                id="target-url"
                type="url"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://exemple-source.com/film/inception-2010/"
                className="flex-1 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
              />
              <button
                type="submit"
                disabled={loading}
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                {loading ? 'Extraction en cours...' : 'Lancer l’extraction'}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
            <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={playwrightFallback}
                onChange={(e) => setPlaywrightFallback(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>Activer le fallback Playwright (Niveau B) si aucun lecteur HTTP</span>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-500">Exemples locaux :</span>
              {samples.map((sample) => (
                <button
                  key={sample.id}
                  type="button"
                  disabled={loading}
                  onClick={() => handleSampleRun(sample)}
                  className="rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-100 whitespace-nowrap shrink-0"
                >
                  {sample.label}
                </button>
              ))}
            </div>
          </div>
        </form>

        {errorMsg && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        )}
      </div>

      {loading && (
        <div className="rounded-lg border border-slate-200 bg-white p-6 space-y-4">
          <div className="h-5 w-48 animate-pulse rounded bg-slate-200" />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
            <div className="h-14 animate-pulse rounded bg-slate-100" />
            <div className="h-14 animate-pulse rounded bg-slate-100" />
            <div className="h-14 animate-pulse rounded bg-slate-100" />
            <div className="h-14 animate-pulse rounded bg-slate-100" />
          </div>
        </div>
      )}

      {!loading && !result && !errorMsg && (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white p-10 text-center">
          <Film className="mx-auto h-8 w-8 text-slate-400" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-900">
            Prêt pour une inspection unitaire
          </h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-600">
            Saisissez une URL cible ou cliquez sur un des exemples locaux ci-dessus pour inspecter les
            métadonnées, appels API et lecteurs résolus.
          </p>
        </div>
      )}

      {!loading && result && (
        <div className="rounded-lg border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-6 py-4">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span>Type : {result.pageKind}</span>
                <span aria-hidden="true">·</span>
                <span>Niveau : {result.levelUsed}</span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">HTTP {result.httpStatus ?? 'N/A'}</span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{result.durationMs} ms</span>
                {activeSampleLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>Scénario : {activeSampleLabel}</span>
                  </>
                )}
              </div>
              <h2 className="text-lg font-semibold text-slate-900">
                {result.film?.titre ?? result.url}
              </h2>
            </div>

            <div className="flex max-w-full overflow-x-auto items-center gap-1 rounded-lg bg-slate-100 p-1">
              {(
                [
                  { id: 'summary', label: 'Résumé & Fiche' },
                  { id: 'lecteurs', label: `Lecteurs (${result.lecteurs.length})` },
                  { id: 'trace', label: `Appels API (${result.apiCalls.length})` },
                  { id: 'json', label: 'JSON Brut' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveResultTab(tab.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    activeResultTab === tab.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="p-6">
            {activeResultTab === 'summary' && (
              <div className="space-y-6">
                <div className="grid grid-cols-2 gap-4 border-b border-slate-200 pb-6 sm:grid-cols-4">
                  <div>
                    <div className="text-xs text-slate-500">Média</div>
                    <div className="mt-1 text-sm font-semibold text-slate-900">
                      {result.film?.media_type ?? 'N/A'}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">TMDB ID</div>
                    <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-slate-900">
                      {result.film?.tmdb_id ?? '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Année / Épisode</div>
                    <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-slate-900">
                      {result.film?.code_episode ?? result.film?.annee ?? '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Lecteurs valides</div>
                    <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-slate-900">
                      {result.lecteurs.length}
                    </div>
                  </div>
                </div>

                {result.film && (
                  <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                    <div className="md:col-span-2 space-y-3">
                      <h3 className="text-sm font-semibold text-slate-900">Métadonnées extraites</h3>
                      <dl className="divide-y divide-slate-100 border-t border-slate-100 text-sm">
                        <div className="flex justify-between gap-4 py-2">
                          <dt className="text-slate-500">Titre</dt>
                          <dd className="font-medium text-slate-900 text-right">{result.film.titre}</dd>
                        </div>
                        <div className="flex justify-between gap-4 py-2">
                          <dt className="text-slate-500">Titre série</dt>
                          <dd className="font-medium text-slate-900 text-right">
                            {result.film.titre_serie ?? '—'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-4 py-2">
                          <dt className="text-slate-500">Slug / Clé de tri</dt>
                          <dd className="font-mono text-xs text-slate-700 text-right">
                            {result.film.slug} / {result.film.cle_tri}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-4 py-2">
                          <dt className="text-slate-500">Indices (pid / tid)</dt>
                          <dd className="font-mono text-xs tabular-nums text-slate-700 text-right">
                            pid={result.hints.pid ?? '—'} / tid={result.hints.tid ?? '—'}
                          </dd>
                        </div>
                      </dl>
                      {result.film.synopsis && (
                        <div className="pt-2">
                          <div className="text-xs font-medium text-slate-500">Synopsis</div>
                          <p className="mt-1 text-sm leading-relaxed text-slate-700">
                            {result.film.synopsis}
                          </p>
                        </div>
                      )}
                    </div>

                    <div>
                      <div className="text-xs font-medium text-slate-500 mb-2">Affiche</div>
                      <div className="flex aspect-[3/4] w-full max-w-[200px] items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-slate-100 text-center">
                        {result.film.poster_url && !activeSampleLabel ? (
                          <img
                            src={result.film.poster_url}
                            alt={`Affiche de ${result.film.titre}`}
                            referrerPolicy="no-referrer"
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="p-4 text-xs text-slate-500">
                            <Film className="mx-auto mb-2 h-6 w-6 text-slate-400" aria-hidden="true" />
                            <span>{result.film.titre}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {result.discoveredEpisodes.length > 0 && (
                  <div className="border-t border-slate-200 pt-5">
                    <h3 className="text-sm font-semibold text-slate-900">
                      Épisodes découverts à injecter dans sitemap_entries ({result.discoveredEpisodes.length})
                    </h3>
                    <ul className="mt-2 divide-y divide-slate-100 rounded-lg border border-slate-200 text-xs font-mono">
                      {result.discoveredEpisodes.map((ep) => (
                        <li key={ep} className="px-3 py-2 text-slate-700 break-all">
                          {ep}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {result.warnings.length > 0 && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                    {result.warnings.join(' · ')}
                  </div>
                )}
              </div>
            )}

            {activeResultTab === 'lecteurs' && (
              <div>
                {result.lecteurs.length === 0 ? (
                  <p className="text-sm text-slate-600">
                    Aucun lecteur vidéo valide détecté sur cette page.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                          <th className="py-2.5 pr-4">Serveur</th>
                          <th className="py-2.5 pr-4">Fournisseur</th>
                          <th className="py-2.5 pr-4">Langue</th>
                          <th className="py-2.5 pr-4">Qualité</th>
                          <th className="py-2.5 pr-4">Étape</th>
                          <th className="py-2.5">URL finale</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {result.lecteurs.map((l) => (
                          <tr key={l.url_iframe} className="hover:bg-slate-50">
                            <td className="py-2.5 pr-4 font-medium text-slate-900 whitespace-nowrap">
                              {l.nom_serveur}
                            </td>
                            <td className="py-2.5 pr-4 text-slate-700 whitespace-nowrap">
                              {l.fournisseur}
                            </td>
                            <td className="py-2.5 pr-4 text-slate-700 whitespace-nowrap">{l.langue}</td>
                            <td className="py-2.5 pr-4 font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                              {l.qualite}
                            </td>
                            <td className="py-2.5 pr-4 font-mono text-xs text-slate-500 whitespace-nowrap">
                              {l.source_step ?? '—'}
                            </td>
                            <td className="py-2.5 font-mono text-xs text-blue-700 break-all">
                              <a
                                href={l.url_iframe}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 hover:underline"
                              >
                                <span>{l.url_iframe}</span>
                                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                              </a>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {activeResultTab === 'trace' && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                      <th className="py-2.5 pr-4">Méthode</th>
                      <th className="py-2.5 pr-4">Statut</th>
                      <th className="py-2.5 pr-4">Durée</th>
                      <th className="py-2.5 pr-4">Note</th>
                      <th className="py-2.5">URL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.apiCalls.map((call, idx) => (
                      <tr key={`${call.url}-${idx}`} className="hover:bg-slate-50">
                        <td className="py-2 pr-4 font-mono text-xs font-semibold text-slate-900 whitespace-nowrap">
                          {call.method}
                        </td>
                        <td className="py-2 pr-4 font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                          {call.status ?? '—'}
                        </td>
                        <td className="py-2 pr-4 font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                          {call.durationMs} ms
                        </td>
                        <td className="py-2 pr-4 text-xs text-slate-600 whitespace-nowrap">
                          {call.note ?? '—'}
                        </td>
                        <td className="py-2 font-mono text-xs text-slate-700 break-all">{call.url}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {activeResultTab === 'json' && (
              <div className="space-y-3">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleCopyJson}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {jsonCopied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                    {jsonCopied ? 'JSON copié' : 'Copier le JSON'}
                  </button>
                </div>
                <pre className="max-h-[480px] overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
                  {JSON.stringify(result, null, 2)}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
