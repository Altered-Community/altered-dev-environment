# altered-dev-environment

Local orchestrator for the Altered community projects, wired together for **production parity**, built on **.NET Aspire**. It clones the repos it needs (or reuses your local checkouts), launches them behind Traefik HTTPS with local wildcard TLS, and gives you a single dashboard with logs and per-service start/stop.

The clones are **normal, full clones** (every branch, full history), so you can switch branches, pull and open PRs straight from them. Checkouts made by older versions of this repo (shallow `--depth 1`) are converted automatically on the next start: the AppHost widens their fetch refspec to all branches and runs `git fetch --unshallow` once. Repos you cloned yourself are left untouched.

## Run

```pwsh
./run.ps1      # Windows / PowerShell
./run.sh       # bash
```

The scripts check the prerequisites — **.NET 10 SDK**, **Aspire CLI**, **Docker** (and warn if **git** is missing for cloning) — and offer to install missing ones (you confirm each one). If you already have everything, you can also just run `aspire run`.

The AppHost is on **Aspire 17**: a file-based `apphost.cs` referencing `Aspire.Hosting.AppHost`, driven by the **Aspire CLI 17** (`aspire update --self`, or `dotnet tool update -g aspire.cli`). `aspire start` runs it in the background and `aspire stop` shuts it down cleanly, containers included (killing the process leaves them running). Project Postgres instances default to **17.6** (except Keycloak on **Postgres 15**, matching prod, and Listmonk on `17-alpine`).

The first run builds the service images and installs PHP/Node/Cargo dependencies into named volumes — it takes a few minutes. Later runs are fast. The Aspire dashboard opens in your browser automatically once it is ready (the URL is also printed in the console).

## Services

With `Tls:Enabled=true` (the default), every service is routed through **Traefik** on `https://*.altered.local.gd` (port `443`, HTTP `:80` redirects to HTTPS). Direct HTTP ports stay exposed as a fallback and for `Tls:Enabled=false`.

| Service | HTTPS (Traefik) | Direct HTTP fallback | Default | Notes |
|---------|-----------------|----------------------|---------|-------|
| `altered-traefik` | https://traefik.altered.local.gd/dashboard/ | `:80` (redirects to `:443`) | on (`Tls:Enabled`) | Traefik v3.6 reverse proxy with local wildcard TLS |
| `altered-auth` | https://auth.altered.local.gd | http://auth.altered.local.gd:18080 | on | Keycloak (`start --optimized --import-realm`) + Postgres 15; realm `players`, admin `admin`/`admin` |
| `altered-decks-api` | https://decks.altered.local.gd | http://localhost:8001 | on | Legacy Symfony/FrankenPHP + Postgres 17.6; admin at `/admin/login` |
| `altered-collection-api` | https://collection.altered.local.gd | http://localhost:8002 | on | Symfony/API Platform/FrankenPHP + Postgres 17.6; docs at `/api/docs` |
| `altered-ownership` | https://ownership.altered.local.gd | http://localhost:8003 | on | AlteredOwnership (.NET) + Postgres 17.6 + Redis 7 (`migrations` one-shot) |
| `altered-uniques-ui` | https://uniques-ui.altered.local.gd | http://localhost:8004 | on | Vite/React demo SPA for `SearchApi` (HMR; `Host: localhost` rewritten by Traefik) |
| `altered-uniques-api` | https://search.altered.local.gd | http://localhost:8005 | on | `SearchApi` (Rust/Axum in-memory search over cards & formats) |
| `altered-deckapi` | https://deckapi.altered.local.gd | http://localhost:8006 | on | DeckApi (.NET) + Postgres 17.6 (`migrations` one-shot); synced with local `altered-decks-api` |
| `altered-bga-api` | https://bga-api.altered.local.gd | http://localhost:8007 | on | BGA gateway (.NET) + Postgres 17.6 (`migrations` one-shot) |
| `altered-cardapi` | https://cardapi.altered.local.gd | http://localhost:8008 | on | CardApi (.NET) + Postgres 17.6 (`migrations` + `seed` one-shots); publishes to S3 |
| `altered-gameapi` | https://gameapi.altered.local.gd | http://localhost:8009 | on | GameApi (.NET) + Postgres 17.6 (`migrations` one-shot); tournament/history API & S3 archives |
| `altered-draft` | https://draft.altered.local.gd | http://localhost:8010 | off | Optional: altered-draft + Postgres (`wal_level=logical`) + `supabase/realtime` (`/realtime`) |
| `altered-access` | https://access.altered.local.gd | http://localhost:8011 | off | Optional: AlteredAccess (.NET, read-only root FS) + Postgres 17.6 |
| `altered-tumult-client` | https://tumult.altered.local.gd | http://localhost:8012 | off | Optional: TumultEngine (`client` + `lobby` + `engine`) + Postgres 17.6 |
| `altered-newsletter` | https://newsletter.altered.local.gd | http://localhost:8013 | off | Optional: Listmonk v6.2.0 + Postgres `17-alpine` + `db-setup` (+ optional `kc-sync`) |
| `altered-s3` | https://s3.altered.local.gd | http://localhost:8333 | on (`S3:Enabled`) | SeaweedFS S3 API (`chrislusf/seaweedfs:latest`); seeded by `altered-s3-init` |
| `altered-s3` (Filer UI) | https://s3-console.altered.local.gd | http://localhost:8888 | on (`S3:Enabled`) | SeaweedFS Filer web UI |
| `altered-mailpit` | https://mail.altered.local.gd | http://localhost:8025 | on (`Mailpit:Enabled`) | Mailpit SMTP catch-all (`altered-mailpit:1025`) & web inbox |
| `altered-website` | https://website.altered.local.gd | http://localhost:18181 | on | Rust/Axum + Angular 22 + **MySQL 8.0**; Keycloak SSO via `main-site`; calls `altered-uniques-api` |
| `altered-dbgate` | https://dbgate.altered.local.gd | http://localhost:18182 | on | Unified web DB client for all enabled Postgres + MySQL 8.0 databases |
| cards | https://cards.alteredcore.org | — | **prod** | Legacy `ALTERED_CORE_URL` read by PHP APIs & ownership metadata backfill |

`*.local.gd` is public DNS that resolves to `127.0.0.1`, so browsers reach every local subdomain with **no hosts-file edit**.

### Test users (realm `players`)

`alice`, `bob`, and `carol` — password `TestPassword1234`, all with `emailVerified: true` and fixed Keycloak IDs (`sub`):

- `alice` (`11111111-1111-1111-1111-111111111111`): in `/board` (holds `access-board`, `tumult-beta`, `ownership-rewards`, `ownership-rewards-preprod`); auto-seeded as admin in `decks`, `deckapi`, `ownership`, and `website`.
- `bob` (`22222222-2222-2222-2222-222222222222`): regular player (ungrouped, useful for testing permission/beta gates).
- `carol` (`33333333-3333-3333-3333-333333333333`): regular player (`carol@example.test`, `pseudo: "carol"`, ungrouped).

Defined in `AlteredAuth/dev/clean.js` and exported to `AlteredAuth/dev/realm-export.json`.

## Local TLS & Traefik

When `Tls:Enabled` is `true` (default in `appsettings.json`), `apphost.cs` generates a local CA and wildcard certificate in **pure C#** (`ECDsa` P-256 + `CertificateRequest` — no `mkcert` or `openssl` required) under the git-ignored `.data/tls/` directory:

- `ca.crt` / `ca.key` — `CN=Altered Local Dev CA` (10 years).
- `wildcard.crt` / `wildcard.key` — leaf cert for `*.altered.local.gd`, `altered.local.gd`, `localhost`, `*.dev.localhost`, and `127.0.0.1` (825 days, auto-renewed if expiring within 30 days).
- `ca-bundle.crt` — standard public CA bundle (extracted from a local base image, falling back to `alpine:latest`) **with `ca.crt` appended**, so containers trust both local `*.altered.local.gd` HTTPS and external hosts (GitHub, Scaleway, `cards.alteredcore.org`).

**Trust the CA on your machine (optional, one-time, manual):** the AppHost never modifies your OS trust store automatically. Run the helper yourself after the first start:

```pwsh
./trust-ca.ps1      # Windows (certutil -user -addstore Root); use -Remove to uninstall
./trust-ca.sh       # macOS / Linux (system trust store)
```

**Container CA trust:** `WithLocalTlsTrust` bind-mounts `ca-bundle.crt` to `/etc/ssl/certs/ca-certificates.crt` and `ca.crt` to `/etc/ssl/certs/altered-local-ca.crt` (read-only), sets `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, and `NODE_EXTRA_CA_CERTS`, and adds `--add-host auth.altered.local.gd:host-gateway` (plus `s3.altered.local.gd:host-gateway` where needed) so containers reach Traefik over the host gateway at the same URL the browser uses.

**Traefik routing:** `altered-traefik` (`traefik:v3.6`) mounts [traefik/dynamic.yml](traefik/dynamic.yml) and `.data/tls/` read-only, terminates TLS on `:443`, redirects `:80` to HTTPS, and routes each `*.altered.local.gd` hostname to the corresponding Aspire container alias (`passHostHeader: true` for SigV4 S3 signing). Special routes:
- `search.altered.local.gd` blocks `/internal/*` externally (``!PathPrefix(`/internal`)``); CardApi reaches `http://altered-uniques-api:8080/internal/reload` on the internal Docker network.
- `draft.altered.local.gd/realtime` rewrites `^/realtime/v1/(.*)` to `/socket/$1` and sets `Host: altered-draft` for `supabase/realtime`.
- `uniques-ui.altered.local.gd` rewrites `Host: localhost` because Vite's dev server allowlist does not include `*.local.gd`.

**HTTP fallback:** set `"Tls": { "Enabled": false }` in `appsettings.Local.json` to skip Traefik and run over plain HTTP on the direct ports (`:18080`, `:18181`, `:8001`-`:8013`, `:8333`/`:8888`, `:8025`, `:18182`) with `ASPNETCORE_ENVIRONMENT=Development`.

## SeaweedFS S3 (Object Storage)

> MinIO removed its official Docker Hub/Quay images, so local S3 storage uses **SeaweedFS (`chrislusf/seaweedfs:latest`)**, matching `CardApi`'s integration tests.

- **Container:** `altered-s3` (S3 API on `:8333` / `https://s3.altered.local.gd`, Filer UI on `:8888` / `https://s3-console.altered.local.gd`, data volume `altered-s3-data`).
- **Config & init:** [s3/s3.json](s3/s3.json) defines credentials and bucket ACLs; `altered-s3-init` runs [s3/init-buckets.sh](s3/init-buckets.sh) once on start (idempotent) to push the IAM identity policy into SeaweedFS Filer (`/etc/iam/identity.json`, persisted in `altered-s3-data` — SeaweedFS 4.56 watches the filer rather than the static OS `/etc/s3.json` file), create the buckets, and seed them.
- **Credentials & region:** access key `altereddev`, secret key `altereddevsecret`, region `fr-par`.
- **Buckets:**
  - `altered-reunion-formats` — **public read/list** (`manifest.json`, format pools, `deck-formats.json`, `deckfmt/`, `search/full_index.tar.zst` + `version.json`).
  - `altered-cdn-backup` — **private** (CardApi CDN backups).
  - `altered-gameapi-archives` — **private** (GameApi archives).
- **Seed behavior:** `altered-s3-init` seeds from `.data/cardapi/public` (mounted read-only as `/seed-public`, including versioned `search/nonunique-*.tar.zst` and `search/full_index-*.tar.zst` archives) if present; otherwise it fetches `search/full_index.tar.zst` (+ `version.json`) once from prod Scaleway S3. When `cardapi` is enabled, `altered-s3-init` leaves `manifest.json` absent on a fresh bucket so `altered-cardapi-seed` publishes the real format pools, `manifest.json`, and `deck-formats.json` directly into SeaweedFS (falling back to an empty `[]` `manifest.json` only when `cardapi` is disabled).
- **SearchApi hot-reload:** when `S3:Enabled=true`, `altered-uniques-api` reads its index and formats from this bucket (`INDEX__SOURCE=http`, `FORMATS__SOURCE__TYPE=http`), unless `Uniques:IndexPath` or `Uniques:FormatsDirectory` replaces one of them. CardApi publishes new formats, full indexes and overlays (`search/nonunique.tar.zst`, the card changes between two full indexes) to SeaweedFS, then calls `POST /internal/reload` with `dev-reload-key`; `SearchApi` also polls every 15 s. Nothing needs an AppHost restart.

Toggle with `"S3": { "Enabled": false }` in `appsettings.Local.json` to fall back to CardApi's local `.data/cardapi/public` directory and disk formats (`FORMATS__SOURCE__TYPE=disk`).

## Mailpit

`altered-mailpit` (`axllent/mailpit:latest`) catches all outbound local email:
- Web inbox: **https://mail.altered.local.gd** (fallback: `http://localhost:8025`).
- SMTP (container network): `altered-mailpit:1025` (no auth, no TLS).

The Keycloak realm sets `verifyEmail: true` and points `smtpServer` at `altered-mailpit:1025` (`from: noreply@altered.local.gd`). Pre-seeded users (`alice`, `bob`, `carol`) already have `emailVerified: true`; newly registered users receive their verification email in Mailpit. For optional Listmonk (`newsletter`), configure SMTP in the Listmonk admin UI as `altered-mailpit:1025`.

## Keycloak on Postgres 15

`altered-auth` is built from `AlteredAuth/build/Dockerfile` (custom `unique-attribute` provider + Altered themes) and runs **`start --optimized --import-realm`** backed by **Postgres 15** (`altered-auth-pg`, database/user `keycloak`, volume `altered-auth-pg-data`) — matching production instead of the old ephemeral H2 / `dev` stage setup. Theme/template hot-reload stays enabled via runtime options (`KC_SPI_THEME_CACHE_THEMES/TEMPLATES=false`, `KC_SPI_THEME_STATIC_MAX_AGE=-1`) and a read-only bind-mount of `AlteredAuth/build/themes`.

Key realm additions (`AlteredAuth/dev/realm-export.json`):
- HTTPS + HTTP fallback redirect URIs on `main-site`, `ownership-frontend`, and `toxicity-deckbuilder`.
- Confidential clients for `altered-draft`, `altered-access-web`, `altered-access-svc` (service account), and `altered-reunion-client` (Tumult), alongside `players-readonly-svc`.
- Optional scope `bga-game-history` (required by `GameApi`) attached to `main-site`, `toxicity-deckbuilder`, `altered-draft`, and `altered-reunion-client`.
- Org groups/roles (`board`, `management`, `developer-team`, `beta-tester`, etc., including `access-*`, `tumult-beta`, `tumult-all-replays`, `ownership-rewards*`).

> **Important:** Because Keycloak persists in Postgres (`altered-auth-pg-data`), `--import-realm` skips importing if the `players` realm already exists. After editing `AlteredAuth/dev/realm-export.json` (or running `node dev/clean.js` in `AlteredAuth`), remove the volume and restart to re-import:
>
> ```sh
> docker volume rm altered-auth-pg-data
> ```

## Website on MySQL 8.0

`altered-website` runs the **Rust (Axum 0.8 + SQLx) + Angular 22** server on port `8080` (direct HTTP fallback `:18181`, Traefik HTTPS on `https://website.altered.local.gd`), backed by **`mysql:8.0`** (`altered-website-db`, volume `altered-website-mysql-data`).

All settings and internal/public service URLs are passed directly as environment variables from `apphost.cs` (matching `alteredcore-website/backend/server/src/config.rs`, with no `config.local.php`):
- **`UNIQUES_API_URL`** points to `http://altered-uniques-api:8080` for the server, while **`UNIQUES_API_PUBLIC_URL`** is the one the browser calls (`https://search.altered.local.gd`). Both fall back to production (`https://search.altered.re`) when `Services:uniques` is disabled.
- **`COMMUNITY_CDN_URL`** points internally to `http://altered-cardapi:8080/storage/cdn`, while **`COMMUNITY_CDN_PUBLIC_URL`** serves the browser-facing URL (`https://cardapi.altered.local.gd/storage/cdn`).
- **`TOURNAMENTS_API_URL`** points to `http://altered-gameapi:8080` (`GameApi`) with key `TOURNAMENTS_API_KEY` (`dev-adjustment-key`).
- **`FORMATS_MANIFEST_URL`** points to `http://altered-s3:8333/altered-reunion-formats/manifest.json` when S3 is enabled.
- **`KC_SCOPES`** includes `bga-game-history` for `GameApi` reads.
- `AC_STACK_SEED=1` and `AC_STACK_MIRROR=1` populate the prod menu and public content from `altered.re` on first boot (refresh via `docker exec <altered-website> alteredcore-server mirror-prod --force`).

## .NET Migrations & Production Mode

All C#/.NET services run explicit one-shot EF Core **`migrations`** containers (mirroring prod) before the app starts (`Database__MigrateOnStartup=false` where applicable):
- `altered-cardapi-migrations` (+ `altered-cardapi-seed`)
- `altered-deckapi-migrations`
- `altered-ownership-migrations`
- `altered-bga-migrations`
- `altered-gameapi-migrations`
- `altered-draft-migrations` (when `draft` is enabled)

When `Tls:Enabled=true`, the .NET services run with **`ASPNETCORE_ENVIRONMENT=Production`** (switching back to `Development` when `Tls:Enabled=false`). Note that `AlteredOwnership` only maps `/health` in `Development`, so its Aspire healthcheck automatically uses `/` in `Production`.

## Optional Services

Disabled by default in `appsettings.json`; enable under `Services:<name>:Enabled` in `appsettings.Local.json`:

- **`draft`** (`altered-draft`): built with `draft-pg/Dockerfile` (`postgres:17.6` + `postgresql-17-wal2json`, `wal_level=logical`), `altered-draft-migrations`, `altered-draft` (`:8010`), and `supabase/realtime:v2.102.3` (routed at `/realtime`). When enabled, `decks`, `deckapi`, and `bga` automatically point `ALTERED_DRAFT_URL` / `AlteredDraft__BaseUrl` at `http://altered-draft:8080` instead of `http://host.docker.internal:8080`.
- **`access`** (`altered-access`): AlteredAccess (`:8011`) with Postgres 17.6, hardened container options (`--read-only`, `--cap-drop=ALL`, `no-new-privileges`), wired to `altered-access-web` and `altered-access-svc`.
- **`tumult`** (`altered-tumult-*`): TumultEngine (`engine` with `--stop-signal SIGINT`, `lobby` with `BETA_ROLE=tumult-beta` default, `client` on `:8012`) + Postgres 17.6, wired to `altered-gameapi`, `altered-reunion-client`, `altered-deckapi` (`DECKS_API_URL` / `DECKS_API_KEY` on `lobby` and `DECKS_API_UPSTREAM` / `DECKS_API_HOST` on `client` when `deckapi` is enabled) and SearchApi (`UNIQUES_API_URL`, the Uniques' contents).
- **`newsletter`** (`altered-newsletter`): Listmonk `v6.2.0` (`:8013`) + Postgres `17-alpine` + `db-setup` using `AlteredOps` overlays (`i18n`, `static`, `sql`). `kc-sync` starts once `Newsletter:ListmonkApiToken` is configured in `appsettings.Local.json`.

## Service Details

### decks & deckapi
- `altered-decks-api` (PHP/Symfony, `:8001`) and `altered-deckapi` (C#, `:8006`) share the local realm and sync decks in both directions when both are enabled.
- `alice` is auto-seeded as admin in both DBs on startup.
- Maintenance/API keys: `dev-maintenance-key` (DeckApi maintenance), `dev-bga-key` (BGA read-any-deck), `dev-gameapi-deckapi-key` (GameApi), `dev-deckapi-lobby-key` (TumultEngine's lobby, `ApiKeys__Lobby` / `DECKS_API_KEY`, cleared when `deckapi` is disabled).

### cardapi & gameapi
- `altered-cardapi-seed` imports the latest public CardsData release (`CardApi:SeedTag` pins a tag) on an empty DB and publishes to SeaweedFS (`altered-reunion-formats`). `CardApi:IndexerRef` picks the SearchApi branch or commit whose `cli-indexer` the image builds (needed while SearchApi's `main` lacks `index-core/src/overlay.rs`). To re-seed from scratch, remove `altered-cardapi-pg-data` and `altered-cardapi-cardsdata`. Admin key: `dev-admin-key` (+ `X-Actor`).
- `altered-gameapi` (`:8009`) uses Postgres (`gameapi`), archives to SeaweedFS bucket `altered-gameapi-archives`, and falls back to `http://localhost:8007` for `AlteredBgaApi__BaseUrl` if `bga` is disabled (with a console warning). Keys: `dev-adjustment-key`, `dev-gameapi-deckapi-key`, `dev-gameserver-key`, `dev-lobby-key`, `dev-gamesync-key`.

### SearchApi (`uniques`)
`altered-uniques-api` is built from `SearchApi/docker/dev/Dockerfile` and runs `cargo run -p uniques-http-api --release` on the bind-mounted checkout: restart the resource to pick up a code change. The repo key in `apphost.cs` and `RepoPaths` is **`SearchApi`**, with automatic fallback to `uniques-search-api`.

- **Index**, first match: `Uniques:IndexPath` (local disk) → SeaweedFS `search/full_index.tar.zst` (`S3:Enabled=true`) → the index published by the local `CardApi` on disk → `Uniques:IndexUrl` (default: the production archive).
- **Formats**, first match: `Uniques:FormatsDirectory` → SeaweedFS `manifest.json` (`S3:Enabled=true`) → the ones published by the local `CardApi` on disk → `SearchApi/formats`.
- Everything is configured by environment variables from `apphost.cs`; a `config/local.toml` in the checkout is ignored (`APP_ENV=aspire`).
- The port only opens once the index is loaded, so the first start stays unhealthy during the build and the download.
- Volumes: `altered-uniques-api-cache` keeps the last downloaded index, `altered-uniques-api-target` the cargo build. Neither holds data: remove them freely with `docker volume rm`.

### uniques-ui (`demo-ui`)
Served via Vite dev server (HMR) on `http://localhost:8004` (and proxied at `https://uniques-ui.altered.local.gd`). `VITE_API_BASE_URL` points to `https://search.altered.local.gd` when `Tls:Enabled=true` (or `http://localhost:8005` under HTTP fallback). `node_modules` sits in a `package-lock.json`-hashed volume that auto-refreshes when dependencies change.

### dbgate
`altered-dbgate` (https://dbgate.altered.local.gd / `http://localhost:18182`) pre-seeds connections for every enabled DB: `auth` (Postgres 15), `decks`, `deckapi`, `cardapi`, `bga`, `gameapi`, `collection`, `ownership`, `draft`, `access`, `tumult`, `newsletter`, and `website` (`mysql@dbgate-plugin-mysql`, MySQL 8.0).

## Configuration

- `appsettings.json` — committed defaults (`Tls:Enabled`, `S3:Enabled`, `Mailpit:Enabled`, and `Services:*:Enabled`).
- `appsettings.Local.json` — **not committed** (copy from [appsettings.Local.json.example](appsettings.Local.json.example)). Overrides `ReposDirectory`, `RepoPaths` (including `SearchApi` / `uniques-search-api`), `CardApi:SeedTag`, `CardApi:IndexerRef`, `Uniques:*`, `AlteredDraftUrl`, `Newsletter:ListmonkApiToken`, and service/infra toggles.

## Test data seeding

Once the Aspire stack is running, populate idempotent test data across events, website MySQL 8.0 (or MariaDB), decks (+ `DeckApi` sync), collection, and ownership:

```pwsh
./seed.ps1      # Windows / PowerShell
./seed.sh       # bash
```

Requires **Node.js 20+** (zero npm dependencies). Options:
- `--only=events,website,decks,collection,ownership` (or `--only events,decks`)
- `--dry-run`
- `--help` / `-h`

`seed/seed-test-data.mjs` auto-detects `mysql` (for `mysql:8.0`) with fallback to `mariadb` inside the `altered-website-db` container, and defaults to the exposed direct HTTP ports (`DECKS_API_URL=http://localhost:8001`, `COLLECTION_API_URL=http://localhost:8002`) so it works out of the box. If you override those URLs to `https://*.altered.local.gd`, pass the local CA certificate:

```pwsh
$env:NODE_EXTRA_CA_CERTS = ".data/tls/ca.crt"
$env:DECKS_API_URL = "https://decks.altered.local.gd"
$env:COLLECTION_API_URL = "https://collection.altered.local.gd"
./seed.ps1
```

Other optional env vars: `ALTERED_CORE_URL`, `ALTERED_REPOS_DIR`, `WEBSITE_DB_PASSWORD`, `PG_PASSWORD`.

Note that the `events` module merges seeded tournaments into `alteredcore-website/features/events/data/bga-tournaments.json` (revert with `git checkout -- features/events/data/bga-tournaments.json` when done testing) and copies brand logos into the git-ignored `alteredcore-website/uploads/p_reunion-events/brands/` directory.
