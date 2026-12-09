interface WorkflowsViewProps {
  envConfigured: {
    supabaseUrl: boolean;
    supabaseKey: boolean;
    sourceBaseUrl: boolean;
    sourceCookie: boolean;
  };
}

export function WorkflowsView({ envConfigured }: WorkflowsViewProps) {
  const workflows = [
    {
      file: '.github/workflows/sitemap-sync.yml',
      name: 'Sitemap Sync (Découverte)',
      schedule: 'Quotidien (03:00 UTC) + workflow_dispatch',
      command: 'npm run worker:sitemap',
      description:
        'Lit sitemap_index.xml, filtre les sitemaps non-médias et synchronise par lots de 500 dans sitemap_entries.',
    },
    {
      file: '.github/workflows/scrape-batch.yml',
      name: 'Scrape Batch (Extraction)',
      schedule: 'Toutes les 4 heures (0 */4 * * *) + workflow_dispatch',
      command: 'npm run worker:extract',
      description:
        'Traite jusqu’à 1500 URLs pending/error (triées par lastmod DESC) avec Niveau A HTTP + Niveau B Playwright en cache.',
    },
    {
      file: '.github/workflows/health-check.yml',
      name: 'Health Check (Vérification)',
      schedule: 'Hebdomadaire (dimanche 04:00 UTC) + workflow_dispatch',
      command: 'npm run worker:health',
      description:
        'Contrôle les lecteurs actifs les plus anciens et passe les liens supprimés (404 / video deleted) en statut mort.',
    },
  ];

  const secrets = [
    { key: 'SUPABASE_URL', required: true, configured: envConfigured.supabaseUrl },
    { key: 'SUPABASE_SERVICE_ROLE_KEY', required: true, configured: envConfigured.supabaseKey },
    { key: 'SOURCE_BASE_URL', required: true, configured: envConfigured.sourceBaseUrl },
    { key: 'SOURCE_COOKIE', required: false, configured: envConfigured.sourceCookie },
    { key: 'SOURCE_USER_AGENT', required: false, configured: false },
    { key: 'ALERT_WEBHOOK_URL', required: false, configured: false },
  ];

  return (
    <section className="space-y-8">
      <div className="border-b border-slate-200 pb-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Workflows GitHub Actions & CLI
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm text-slate-600">
          Trois workflows stateless prêts pour les runners <code className="font-mono">ubuntu-latest</code>{' '}
          (Node.js 22), déclenchables automatiquement ou manuellement depuis l’application GitHub mobile.
        </p>
      </div>

      <div className="space-y-4">
        {workflows.map((wf) => (
          <div
            key={wf.file}
            className="flex flex-col justify-between gap-4 rounded-lg border border-slate-200 bg-white p-5 sm:flex-row sm:items-center"
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span className="font-mono">{wf.file}</span>
                <span aria-hidden="true">·</span>
                <span>{wf.schedule}</span>
              </div>
              <h2 className="text-base font-semibold text-slate-900">{wf.name}</h2>
              <p className="text-sm text-slate-600">{wf.description}</p>
            </div>
            <div className="shrink-0 rounded-md border border-slate-200 bg-slate-50 px-3.5 py-2 font-mono text-xs text-slate-900">
              {wf.command}
            </div>
          </div>
        ))}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-6">
        <h2 className="text-base font-semibold text-slate-900">
          GitHub Secrets & Variables d’environnement locales
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Aucune clé n’est stockée dans le dépôt. En local, renseignez ces variables dans{' '}
          <code className="font-mono text-slate-800">.env</code> ; sur GitHub, ajoutez-les dans{' '}
          <span className="font-medium text-slate-800">Settings → Secrets and variables → Actions</span>.
        </p>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 pr-4">Variable / Secret</th>
                <th className="py-2.5 pr-4">Niveau</th>
                <th className="py-2.5">État serveur local (.env)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {secrets.map((s) => (
                <tr key={s.key}>
                  <td className="py-2.5 pr-4 font-mono text-xs font-semibold text-slate-900">
                    {s.key}
                  </td>
                  <td className="py-2.5 pr-4 text-xs text-slate-600">
                    {s.required ? 'Obligatoire' : 'Optionnel'}
                  </td>
                  <td className="py-2.5 text-xs text-slate-700">
                    {s.configured ? 'Configuré dans .env' : 'Non défini en local (normal avant déploiement)'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
