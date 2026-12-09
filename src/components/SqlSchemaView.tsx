import { Check, Copy, Download } from 'lucide-react';

interface SqlSchemaViewProps {
  sql: string;
  loading: boolean;
  onCopySql: () => void;
  sqlCopied: boolean;
}

export function SqlSchemaView({ sql, loading, onCopySql, sqlCopied }: SqlSchemaViewProps) {
  const handleDownload = () => {
    const blob = new Blob([sql], { type: 'text/sql;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mediaindex-supabase-schema.sql';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Schéma Supabase PostgreSQL
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-600">
            Script SQL complet incluant les tables <code className="font-mono text-slate-800">films</code>,{' '}
            <code className="font-mono text-slate-800">lecteurs</code>,{' '}
            <code className="font-mono text-slate-800">sitemap_entries</code>, les index de tri et la vue{' '}
            <code className="font-mono text-slate-800">catalogue_complet</code>.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleDownload}
            disabled={!sql}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Télécharger .sql
          </button>
          <button
            type="button"
            onClick={onCopySql}
            disabled={!sql}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {sqlCopied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            {sqlCopied ? 'Script SQL copié' : 'Copier le script SQL'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
        {[
          { label: 'public.films', desc: 'Fiches films, séries & animés' },
          { label: 'public.lecteurs', desc: 'Serveurs & flux vidéo (CASCADE)' },
          { label: 'public.sitemap_entries', desc: 'File stateless & retries' },
          { label: 'public.catalogue_complet', desc: 'Vue SQL jointe prête à requêter' },
        ].map((item) => (
          <div key={item.label} className="rounded-lg border border-slate-200 bg-white p-4">
            <div className="font-mono text-xs font-semibold text-slate-900">{item.label}</div>
            <div className="mt-1 text-xs text-slate-600">{item.desc}</div>
          </div>
        ))}
      </div>

      <div className="rounded-lg border border-slate-200 bg-slate-950 overflow-hidden">
        {loading ? (
          <div className="p-6 text-sm text-slate-400">Chargement du script SQL...</div>
        ) : (
          <pre className="max-h-[560px] overflow-auto p-5 font-mono text-xs leading-relaxed text-slate-100">
            {sql}
          </pre>
        )}
      </div>
    </section>
  );
}
