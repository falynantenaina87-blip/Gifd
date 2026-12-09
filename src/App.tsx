import { useEffect, useState } from 'react';
import { ExtractionTester } from './components/ExtractionTester';
import { SqlSchemaView } from './components/SqlSchemaView';
import { TopBar, type NavTab } from './components/TopBar';
import { WorkflowsView } from './components/WorkflowsView';
import type { SampleScenario } from '../server/lib/sample-fixtures';

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('tester');
  const [sql, setSql] = useState('');
  const [sqlLoading, setSqlLoading] = useState(true);
  const [sqlCopied, setSqlCopied] = useState(false);
  const [samples, setSamples] = useState<SampleScenario[]>([]);
  const [envConfigured, setEnvConfigured] = useState({
    supabaseUrl: false,
    supabaseKey: false,
    sourceBaseUrl: false,
    sourceCookie: false,
  });

  useEffect(() => {
    let cancelled = false;

    const loadInitialData = async () => {
      try {
        const [schemaRes, samplesRes, healthRes] = await Promise.all([
          fetch('/api/schema'),
          fetch('/api/samples'),
          fetch('/api/health'),
        ]);

        if (!cancelled && schemaRes.ok) {
          const data = (await schemaRes.json()) as { sql?: string };
          setSql(data.sql ?? '');
        }
        if (!cancelled && samplesRes.ok) {
          const data = (await samplesRes.json()) as { samples?: SampleScenario[] };
          setSamples(data.samples ?? []);
        }
        if (!cancelled && healthRes.ok) {
          const data = (await healthRes.json()) as {
            envConfigured?: typeof envConfigured;
          };
          if (data.envConfigured) {
            setEnvConfigured(data.envConfigured);
          }
        }
      } finally {
        if (!cancelled) {
          setSqlLoading(false);
        }
      }
    };

    void loadInitialData();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleCopySql = async () => {
    if (!sql) {
      setActiveTab('schema');
      return;
    }
    try {
      await navigator.clipboard.writeText(sql);
      setSqlCopied(true);
      setTimeout(() => setSqlCopied(false), 2200);
    } catch {
      setActiveTab('schema');
    }
  };

  return (
    <div id="top" className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onCopySql={handleCopySql}
        sqlCopied={sqlCopied}
      />

      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
        {activeTab === 'tester' && <ExtractionTester samples={samples} />}
        {activeTab === 'schema' && (
          <SqlSchemaView
            sql={sql}
            loading={sqlLoading}
            onCopySql={handleCopySql}
            sqlCopied={sqlCopied}
          />
        )}
        {activeTab === 'workflows' && <WorkflowsView envConfigured={envConfigured} />}
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4 text-xs text-slate-500">
          <span>MediaIndex Worker · Console de test locale</span>
          <span>Node.js 22 · Supabase PostgreSQL · GitHub Actions</span>
        </div>
      </footer>
    </div>
  );
}
