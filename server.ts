import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { extractMediaPage } from './server/extractor';
import {
  createSampleFetch,
  SAMPLE_SCENARIOS,
  type SampleScenarioId,
} from './server/lib/sample-fixtures';
import { validateExternalHttpUrl } from './server/lib/ssrf';

const PORT = 3000;
const PROJECT_ROOT = process.cwd();

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      envConfigured: {
        supabaseUrl: Boolean(process.env.SUPABASE_URL?.trim()),
        supabaseKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()),
        sourceBaseUrl: Boolean(process.env.SOURCE_BASE_URL?.trim()),
        sourceCookie: Boolean(process.env.SOURCE_COOKIE?.trim()),
      },
    });
  });

  app.get('/api/schema', (_req, res) => {
    try {
      const schemaPath = path.resolve(PROJECT_ROOT, 'supabase', 'schema.sql');
      if (!schemaPath.startsWith(PROJECT_ROOT + path.sep)) {
        res.status(400).json({ error: 'Chemin de schéma invalide.' });
        return;
      }
      const sql = fs.readFileSync(schemaPath, 'utf8');
      res.json({ sql });
    } catch {
      res.status(500).json({ error: 'Impossible de charger supabase/schema.sql.' });
    }
  });

  app.get('/api/samples', (_req, res) => {
    res.json({ samples: SAMPLE_SCENARIOS });
  });

  app.post('/api/test-extract', async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
    const sampleId = typeof body?.sampleScenarioId === 'string' ? body.sampleScenarioId : '';
    const playwrightFallback = body?.playwrightFallback !== false;
    const customUserAgent =
      typeof body?.userAgent === 'string' && body.userAgent.trim()
        ? body.userAgent.trim().slice(0, 300)
        : undefined;

    if (sampleId) {
      const scenario = SAMPLE_SCENARIOS.find((s) => s.id === sampleId);
      if (!scenario) {
        res.status(400).json({ error: 'Scénario de démonstration inconnu.' });
        return;
      }
      const result = await extractMediaPage(scenario.url, {
        fetchImpl: createSampleFetch(scenario.id as SampleScenarioId),
        playwrightFallback: false,
        allowPrivateInTests: true,
        userAgent: customUserAgent,
      });
      res.json({ result, isSample: true, sampleLabel: scenario.label });
      return;
    }

    if (!rawUrl) {
      res.status(400).json({ error: 'Veuillez saisir une URL http(s) valide à tester.' });
      return;
    }

    try {
      const validated = validateExternalHttpUrl(rawUrl);
      const result = await extractMediaPage(validated.toString(), {
        playwrightFallback,
        userAgent: customUserAgent,
      });
      res.json({ result, isSample: false });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erreur de validation ou extraction.',
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(PROJECT_ROOT, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MediaIndex Worker — Interface de test locale sur http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Erreur démarrage serveur :', err);
  process.exit(1);
});
