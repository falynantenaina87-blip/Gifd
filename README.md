# MediaIndex Worker

Worker TypeScript / Node.js 22 stateless conçu pour fonctionner via **GitHub Actions** (`ubuntu-latest`) et indexer automatiquement un catalogue complet de films, séries et animés (fiches + multi-lecteurs vidéo) dans **Supabase PostgreSQL**.

---

## Architecture

- **Stateless CLI** : aucune mémoire locale persistante entre les exécutions. Toute la file d'attente (`sitemap_entries`) et les données (`films`, `lecteurs`) vivent dans Supabase.
- **Robot 1 (`npm run worker:sitemap`)** : lit `sitemap_index.xml` (ou `/sitemap.xml`, `/wp-sitemap.xml`), ignore les sitemaps non-médias (`page-sitemap`, `category`, `genre`, `author`, etc.), parse en streaming léger et insère/met à jour par lots de 500.
- **Robot 2 (`server/extractor.ts` + `npm run worker:extract`)** :
  - **Niveau A (HTTP + API REST)** : 20 à 35 workers parallèles (`fetch` + `cheerio`), découverte d'épisodes sur les fiches séries, extraction HTML/JSON-LD/OpenGraph, appels `/wp-json/coflix/v1/resolve` et `/play`, `admin-ajax.php`, et résolution des wrappers (`embed.php`, `video.php`, `atob`, scripts `eval(p,a,c,k,e,d)`).
  - **Niveau B (Fallback Playwright)** : si aucun lecteur n'est trouvé en Niveau A, lancement de Chromium headless (pool de 3–5 pages) avec blocage images/CSS/polices/trackers, interception réseau et clics automatiques sur les serveurs.
  - **Coupe-circuit anti-blocage** : arrêt propre au-delà de 10 erreurs `403` / `429` / Cloudflare consécutives et notification optionnelle via `ALERT_WEBHOOK_URL`.
- **Robot 3 (`npm run worker:health`)** : revérifie périodiquement les plus anciens lecteurs `actif` pour passer les liens supprimés (`404`, `"video deleted"`) en statut `mort` sans supprimer les fiches.

---

## 1. Création des tables dans Supabase

1. Connectez-vous à votre projet sur [Supabase](https://supabase.com/dashboard).
2. Dans le menu latéral gauche, ouvrez **SQL Editor** puis cliquez sur **New query**.
3. Copiez-collez l'intégralité du fichier `supabase/schema.sql` (également copiable en un clic depuis l'interface de test locale) et cliquez sur **Run**.
4. Vérifiez dans **Table Editor** que les tables `films`, `lecteurs`, `sitemap_entries` ainsi que la vue `catalogue_complet` ont bien été créées.

---

## 2. Configuration des GitHub Secrets

Dans votre dépôt GitHub, allez dans **Settings → Secrets and variables → Actions → New repository secret** et ajoutez :

| Secret | Obligatoire | Description |
| :--- | :--- | :--- |
| `SUPABASE_URL` | Oui | URL du projet Supabase (ex. `https://xxxx.supabase.co`). |
| `SUPABASE_SERVICE_ROLE_KEY` | Oui | Clé `service_role` (dans *Project Settings → API*). Ne jamais utiliser côté client. |
| `SOURCE_BASE_URL` | Oui | URL racine du site source (ex. `https://exemple-source.com`). |
| `SOURCE_COOKIE` | Recommandé | Cookie de session/bypass éventuel (`cf_clearance=...; ...`). |
| `SOURCE_USER_AGENT` | Optionnel | User-Agent navigateur réaliste (doit correspondre à celui utilisé pour obtenir `SOURCE_COOKIE`). |
| `SOURCE_PROXY_URL` | Optionnel | Proxy HTTP/SOCKS5 (`http://user:pass@host:port`) utilisé par Playwright si Cloudflare bloque l'IP des runners GitHub Actions (ex. code 1005). |
| `ALERT_WEBHOOK_URL` | Optionnel | URL de webhook Discord/HTTP pour recevoir une alerte si le coupe-circuit se déclenche. |

---

## 3. Lancer et suivre les workflows depuis un smartphone

1. Ouvrez l'application mobile **GitHub** (iOS / Android) ou github.com dans le navigateur de votre téléphone.
2. Accédez à votre dépôt puis appuyez sur l'onglet **Actions**.
3. Sélectionnez un workflow dans la liste :
   - **Sitemap Sync (Découverte)** : appuyez sur **Run workflow** (vous pouvez laisser `base_url` vide pour utiliser `SOURCE_BASE_URL`).
   - **Scrape Batch (Extraction)** : appuyez sur **Run workflow** et ajustez si besoin `batch_limit` (`1500`), `max_minutes` (`40`), `concurrency` (`20`) ou `playwright_fallback` (`true`/`false`).
   - **Health Check (Vérification Lecteurs)** : appuyez sur **Run workflow** pour contrôler les lecteurs les plus anciens.
4. Appuyez sur l'exécution en cours dans la liste pour suivre en direct les logs de chaque étape (`sitemap`, `extract`, `health`).

---

## 4. Utilisation en local & Interface de test

```bash
# Installer les dépendances
npm install

# Copier et remplir les variables d'environnement
cp .env.example .env

# Lancer l'interface web de test unitaire + API (http://localhost:3000)
npm run dev

# Exécuter les tests unitaires
npm run test:unit

# Exécuter les workers CLI manuellement
npm run worker:sitemap
npm run worker:extract -- --batch-limit=200 --max-minutes=15
npm run worker:health -- --limit=250
```
