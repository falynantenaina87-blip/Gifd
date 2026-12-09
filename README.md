# MediaIndex Worker

Worker TypeScript / Node.js 22 stateless conçu pour fonctionner via **GitHub Actions** (`ubuntu-latest`) et indexer automatiquement un catalogue complet de films, séries et animés (fiches + multi-lecteurs vidéo) dans **Supabase PostgreSQL**.

---

## Architecture

- **Stateless CLI** : aucune mémoire locale persistante entre les exécutions. Toute la file d'attente (`sitemap_entries`) et les données (`films`, `lecteurs`) vivent dans Supabase.
- **Robot 1 (`npm run worker:sitemap`)** : lit `sitemap_index.xml` (ou `/sitemap.xml`, `/wp-sitemap.xml`), ignore les sitemaps non-médias (`page-sitemap`, `category`, `genre`, `author`, etc.), traite les sous-sitemaps en parallèle (`CONCURRENCY=8`, max `15`) et insère/met à jour par lots de 500.
- **Robot 2 (`server/extractor.ts` + `npm run worker:extract`)** :
  - **Niveau A (HTTP + API REST)** : 35 workers parallèles par défaut (max 50), résolution interne parallèle des lecteurs par fiche (concurrence 6), découverte d'épisodes/films, extraction HTML/JSON-LD/OpenGraph, appels `/wp-json/coflix/v1/resolve` et `/play`, `admin-ajax.php`, et résolution des wrappers (`embed.php`, `video.php`, `atob`, scripts `eval(p,a,c,k,e,d)`), avec enregistrement Supabase batch (2 requêtes pour 50 fiches) et sharding optionnel (`shard_index` / `shard_total`).
  - **Niveau B (Fallback Playwright intelligent)** : déclenché uniquement si nécessaire (jamais sur 404/410, 403 non-Cloudflare ni liste `/resolve` vide) avec Chromium headless (pool de 6 onglets max), blocage images/CSS/polices/trackers et attentes réactives courtes.
  - **Coupe-circuit anti-blocage** : arrêt propre au-delà de 10 erreurs `403` / `429` / Cloudflare consécutives et notification optionnelle via `ALERT_WEBHOOK_URL`.
- **Robot 3 (`npm run worker:health`)** : revérifie périodiquement les plus anciens lecteurs `actif` via une seule requête `GET` (`Range: bytes=0-32767`, concurrence 30) pour passer les liens supprimés (`404`, `"video deleted"`) en statut `mort` sans supprimer les fiches.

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
| `SOURCE_PROXY_URL` | Optionnel | Proxy HTTP/HTTPS (`http://user:pass@host:port`) utilisé par **tous** les appels HTTP (`fetch`) et Playwright si Cloudflare bloque les IP datacenter GitHub Actions (ex. erreur 1005). |
| `ALERT_WEBHOOK_URL` | Optionnel | URL de webhook Discord/HTTP pour recevoir une alerte si le coupe-circuit se déclenche. |

### Contournement définitif du blocage Cloudflare `Error 1005` (IP Datacenter)

Lorsque le site cible bloque directement les plages IP des serveurs cloud (Azure/GitHub Actions) avec `HTTP 403` / `error code: 1005`, aucun cookie ni navigateur sur `ubuntu-latest` ne peut passer. Trois options pérennes sont intégrées :

1. **Proxy résidentiel / HTTP (`SOURCE_PROXY_URL`)** *(recommandé sur GitHub Cloud)* : renseignez un proxy `http://user:pass@host:port` dans les secrets GitHub. Tous les workers (`worker:sitemap`, `worker:extract` Niveau A/B et `worker:health`) routent alors leur trafic via ce proxy.
2. **Runner GitHub auto-hébergé (`RUNNER_LABEL=self-hosted`)** *(100 % gratuit)* : installez le [GitHub Actions Runner](https://docs.github.com/actions/hosting-your-own-runners) sur un PC, Raspberry Pi ou VPS non bloqué, puis ajoutez la variable de dépôt **Settings → Secrets and variables → Actions → Variables → `RUNNER_LABEL` = `self-hosted`**.
3. **Import local d'un sitemap XML (`--file=...` ou `sitemap_file`)** : téléchargez le XML du sitemap depuis votre navigateur, puis importez-le directement dans Supabase avec `npm run worker:sitemap -- --file=./sitemap.xml` (ou via l'input `sitemap_file` du workflow `Sitemap Sync`).

---

## 3. Lancer et suivre les workflows depuis un smartphone

1. Ouvrez l'application mobile **GitHub** (iOS / Android) ou github.com dans le navigateur de votre téléphone.
2. Accédez à votre dépôt puis appuyez sur l'onglet **Actions**.
3. Sélectionnez un workflow dans la liste :
   - **Sitemap Sync (Découverte)** : appuyez sur **Run workflow** (vous pouvez laisser `base_url` vide pour utiliser `SOURCE_BASE_URL`).
   - **Scrape Batch (Extraction)** : appuyez sur **Run workflow** et ajustez si besoin `batch_limit` (`1500`), `max_minutes` (`40`), `concurrency` (`20`) ou `playwright_fallback` (`true`/`false`).
   - **Health Check (Vérification Lecteurs)** : appuyez sur **Run workflow** pour contrôler les lecteurs les plus anciens.
4. Appuyez sur l'exécution en cours dans la liste pour suivre en direct les logs de chaque étape (`sitemap`, `extract`, `health`).

### Mode Films & Sagas uniquement (`MOVIES_ONLY=true`, actif par défaut)

Par défaut, `Sitemap Sync` et `Scrape Batch` fonctionnent avec `MOVIES_ONLY=true` :
- Les **films longs métrages** (`/film/`, `/movie/`, `movies-sitemap.xml`, `post-sitemap.xml`) et les **sagas / collections** (`/saga/`, `/collection/`) sont conservés et indexés.
- Les **séries, épisodes et animés** (`series-sitemap.xml`, `animes-sitemap.xml`, `/serie/`, `/episode/`, `/anime/`) sont ignorés pour économiser l'espace de votre base Supabase.
- Vous pouvez repasser `movies_only` à `"false"` dans les options manuelles de **Run workflow** si vous souhaitez inclure les séries plus tard.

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
