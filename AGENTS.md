# AGENTS.md — `altered-dev-environment`

Operational guide for AI coding agents working on this repository or driving the local Altered development stack. For human-facing overview and onboarding, see [README.md](README.md).

## 1. Repository Role & File Map

This repo orchestrates all local Altered repositories via **.NET Aspire 17** (file-based `apphost.cs`, no `.csproj`), wired for production parity with `AlteredOps`.

| Path | Purpose |
|------|---------|
| `apphost.cs` | Single source of truth for containers, DBs, EF migrations, TLS cert generation, env wiring, healthchecks, and DbGate. |
| `appsettings.json` | Committed defaults: `Tls:Enabled`, `S3:Enabled`, `Mailpit:Enabled`, and `Services:*:Enabled`. |
| `appsettings.Local.json` | **Git-ignored** per-developer overrides (copy from `appsettings.Local.json.example`). Never commit it. |
| `traefik/dynamic.yml` | Traefik v3.6 dynamic TLS/HTTP router, middleware, and service definitions for `*.altered.local.gd`. |
| `s3/s3.json` | SeaweedFS IAM identities and bucket ACLs (`altered-reunion-formats` public-read; others private). |
| `s3/init-buckets.sh` | Idempotent POSIX `sh` init (LF): pushes IAM to SeaweedFS Filer `/etc/iam/identity.json`, creates buckets, seeds index/formats. |
| `draft-pg/Dockerfile` | `postgres:17.6` + `postgresql-17-wal2json` for optional `draft` realtime CDC. |
| `seed/seed-test-data.mjs` | Idempotent Node 20+ seeder (`events`, `website`, `decks`, `collection`, `ownership`). Wrapped by `seed.ps1` / `seed.sh`. |
| `trust-ca.ps1` / `trust-ca.sh` | **Manual user-only** OS trust store helpers for `.data/tls/ca.crt`. Never run unattended from an agent. |
| `.data/` | **Git-ignored** runtime state (`tls/`, `cardapi/public/`, `cardapi/cdn/`, `bin/cli-indexer`). Never commit anything under `.data/`. |

## 2. Aspire Stack Lifecycle & Commands

- **Interactive human use:** `./run.ps1` / `./run.sh` or `aspire start` (`aspire stop` tears down cleanly, keeping volumes).
- **Non-interactive agent shells on Windows:** `aspire start` spawns detached children that Windows Job Objects kill when the shell command returns. Launch it instead with:
  ```powershell
  Set-Location c:\Users\epall\IDEA\Altered\altered-dev-environment
  aspire run --non-interactive
  ```
  as a **long-running daemon** (`IsDaemon: true`), and stop it with `aspire stop`.
- **Inspecting state:**
  - `aspire ps`
  - `docker ps -a --format "table {{.Names}}\t{{.Status}}"`
  - `docker logs <container>`
- **Safety rule:** only stop/remove `altered-*` containers and volumes belonging to this stack. Never touch unrelated pre-existing containers on the host (e.g. standalone checkouts or other projects).
- **Compile check before pushing `apphost.cs` changes:**
  ```powershell
  dotnet build apphost.cs -c Release --no-restore -o "$env:TEMP\apphost-compile-check"
  ```
  *(Default Debug output may be locked while an AppHost daemon is running.)*

## 3. Service Matrix, URLs & Network Rules

When `Tls:Enabled=true` (default), Traefik terminates HTTPS on `:443` and redirects `:80` → `:443`. Direct HTTP ports stay exposed as fallback and for `Tls:Enabled=false`.

| Service | Container Alias (internal) | Traefik HTTPS (browser / external) | Direct HTTP | Default |
|---------|----------------------------|------------------------------------|-------------|---------|
| `traefik` | `altered-traefik` | `https://traefik.altered.local.gd/dashboard/` | `:80` → `:443` | `Tls:Enabled` |
| `auth` | `http://altered-auth:8080` | `https://auth.altered.local.gd` | `http://auth.altered.local.gd:18080` | on |
| `decks` | `http://altered-decks-api:80` | `https://decks.altered.local.gd` | `http://localhost:8001` | on |
| `collection` | `http://altered-collection-api:80` | `https://collection.altered.local.gd` | `http://localhost:8002` | on |
| `ownership` | `http://altered-ownership:8080` | `https://ownership.altered.local.gd` | `http://localhost:8003` | on |
| `uniques-ui` | `http://altered-uniques-ui:8004` | `https://uniques-ui.altered.local.gd` | `http://localhost:8004` | on |
| `uniques` (`SearchApi`) | `http://altered-uniques-api:8080` | `https://search.altered.local.gd` | `http://localhost:8005` | on |
| `deckapi` | `http://altered-deckapi:8080` | `https://deckapi.altered.local.gd` | `http://localhost:8006` | on |
| `bga` | `http://altered-bga-api:8080` | `https://bga-api.altered.local.gd` | `http://localhost:8007` | on |
| `cardapi` | `http://altered-cardapi:8080` | `https://cardapi.altered.local.gd` | `http://localhost:8008` | on |
| `gameapi` | `http://altered-gameapi:8080` | `https://gameapi.altered.local.gd` | `http://localhost:8009` | on |
| `draft` | `http://altered-draft:8080` | `https://draft.altered.local.gd` (+ `/realtime`) | `http://localhost:8010` | off |
| `access` | `http://altered-access:8080` | `https://access.altered.local.gd` | `http://localhost:8011` | off |
| `tumult` | `http://altered-tumult-client:8080` | `https://tumult.altered.local.gd` | `http://localhost:8012` | off |
| `newsletter` | `http://altered-newsletter:9000` | `https://newsletter.altered.local.gd` | `http://localhost:8013` | off |
| `s3` (SeaweedFS API) | `http://altered-s3:8333` | `https://s3.altered.local.gd` | `http://localhost:8333` | `S3:Enabled` |
| `s3` (Filer UI) | `http://altered-s3:8888` | `https://s3-console.altered.local.gd` | `http://localhost:8888` | `S3:Enabled` |
| `mailpit` | `altered-mailpit:1025` (SMTP) | `https://mail.altered.local.gd` | `http://localhost:8025` | `Mailpit:Enabled` |
| `website` | `http://altered-website:8080` | `https://website.altered.local.gd` | `http://localhost:18181` | on |
| `dbgate` | `http://altered-dbgate:3000` | `https://dbgate.altered.local.gd` | `http://localhost:18182` | on |

**Strict internal vs public URL rule:**
- Server-to-server calls inside Docker **must** use the container alias (`*_URL`, e.g. `COMMUNITY_CDN_URL=http://altered-cardapi:8080/storage/cdn`, `CARDAPI_URL=http://altered-cardapi:8080`, `SearchApi__BaseUrl`, `UniquesSearch__BaseUrl` and `UNIQUES_API_URL=http://altered-uniques-api:8080`, `DECKS_API_URL=http://altered-deckapi:8080`, `TOURNAMENTS_API_URL=http://altered-gameapi:8080`, `FORMATS_MANIFEST_URL=http://altered-s3:8333/altered-reunion-formats/manifest.json`). Never put `localhost:<port>` in a container-side constant.
- `altered-tumult-lobby` receives `DECKS_API_URL` (`http://altered-deckapi:8080` when `deckapi` is enabled, else prod `https://deckapi.altered.re`), `DECKS_API_KEY` (`dev-deckapi-lobby-key` when `deckapi` is enabled, else `""` so dev keys are never sent to prod), and `UNIQUES_API_URL` (`http://altered-uniques-api:8080` when `uniques` is enabled, else prod `https://search.altered.re`). `altered-tumult-client` (Caddy) receives `DECKS_API_UPSTREAM=http://altered-deckapi:8080` and `DECKS_API_HOST=altered-deckapi:8080` when `deckapi` is enabled (otherwise Caddy defaults to `https://deckapi.altered.re`).
- Browser-facing URLs emitted to SPAs/links **must** use `*_PUBLIC_URL` / `*_WEB_URL` (`https://*.altered.local.gd` under TLS, or `http://localhost:<port>` under HTTP fallback).
- Exception: `auth.altered.local.gd` (and `s3.altered.local.gd` when needed) are mapped via `--add-host <host>:host-gateway` so containers reach Traefik at the exact same URL as the browser (required for OIDC `iss` matching and S3 SigV4).

**`altered-website` dev container contract (`alteredcore-website/docker/dev/Dockerfile`):**
- Built from `alteredcore-website/docker/dev/Dockerfile` (Rust + Angular 22). It calls `SearchApi` over HTTP and never needs its checkout.
- Bind mount: `alteredcore-website` → `/workspace/alteredcore-website` (rw).
- Persistent volumes: `altered-website-cargo-target` → `/workspace/alteredcore-website/backend/server/target`, `altered-website-frontend-node-modules-<hash>` → `/workspace/alteredcore-website/frontend/node_modules`, `altered-website-card-renderer-node-modules-<hash>` → `/workspace/alteredcore-website/shared/card-renderer/node_modules`.
- Configured 100% via environment variables matching `alteredcore-website/backend/server/src/config.rs` (no `config.local.php`). Listens on `:8080` (`GET /healthz/ready` healthcheck verifies MySQL; `GET /healthz/live` is liveness-only).

**`altered-uniques-api` dev container contract (`SearchApi/docker/dev/Dockerfile`):**
- Bind mount: `SearchApi` → `/app` (rw); runs `cargo run -p uniques-http-api --release`.
- Persistent volumes: `altered-uniques-api-target` → `/app/target`, `altered-uniques-api-cache` → `/var/cache/uniques-http-api` (`INDEX__HTTP__CACHE_DIR`).
- Configured 100% via `INDEX__*` / `FORMATS__*` environment variables (`APP_ENV=aspire` ignores the checkout's `config/local.toml`). Listens on `:8080` (`GET /healthz`) once the index is loaded.

## 4. Local TLS & CA Handling (Critical for Agents)

- `apphost.cs` generates `.data/tls/{ca.crt,ca.key,wildcard.crt,wildcard.key,ca-bundle.crt}` in pure C# (`ECDsa` P-256 + `CertificateRequest`). No `mkcert` or `openssl` is needed.
- **Containers:** `WithLocalTlsTrust` bind-mounts the **combined** `ca-bundle.crt` (Debian/Alpine system roots + `ca.crt`) to `/etc/ssl/certs/ca-certificates.crt` and `ca.crt` to `/etc/ssl/certs/altered-local-ca.crt` (read-only), and sets `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, and `NODE_EXTRA_CA_CERTS`. Never point `SSL_CERT_FILE` at `ca.crt` alone — that breaks outbound HTTPS (GitHub, Scaleway, `cards.alteredcore.org`).
- **Host HTTPS requests with strict CA verification:**
  - Node.js: set `NODE_EXTRA_CA_CERTS=c:\Users\epall\IDEA\Altered\altered-dev-environment\.data\tls\ca.crt`.
  - Windows `curl.exe` (Schannel): pass `--cacert .data/tls/ca.crt --ssl-no-revoke` (the local CA has no CRL/OCSP endpoint).
  - Never use `-k` / `--insecure` as your primary verification check.
- **NEVER run `.\trust-ca.ps1` unattended from an agent:** `certutil -user -addstore Root` blocks indefinitely waiting for a manual Windows Security Warning GUI dialog. Tell the user to run it manually in their interactive terminal instead.
- **Playwright:** until the user runs `.\trust-ca.ps1`, Chromium ignores `NODE_EXTRA_CA_CERTS` on Windows. Use `ignoreHTTPSErrors: true` **only** when targeting local hosts (`*.altered.local.gd`, `localhost`, `127.0.0.1`), never for external origins.

## 5. Dev Fixtures, Test Users & Shared API Keys (Non-Secret)

### Keycloak (`realm: players`, admin console `admin` / `admin`)
| User | Fixed `sub` | Password | Notes |
|------|-------------|----------|-------|
| `alice` | `11111111-1111-1111-1111-111111111111` | `TestPassword1234` | `emailVerified: true`, group `/board` (`access-board`, `tumult-beta`, `ownership-rewards*`); auto-seeded admin in `decks`, `deckapi`, `ownership`, `website`. |
| `bob` | `22222222-2222-2222-2222-222222222222` | `TestPassword1234` | `emailVerified: true`, ungrouped (tests denial paths & owns seeded community decks). |
| `carol` | `33333333-3333-3333-3333-333333333333` | `TestPassword1234` | `emailVerified: true`, `carol@example.test`, `pseudo: "carol"`, ungrouped. |

**Keycloak client secrets:**
- `main-site`: `dev-main-site-secret` (`directAccessGrantsEnabled: true` in local dev for `seed-decks`)
- `toxicity-deckbuilder`: `dev-toxicity-deckbuilder-secret`
- `ownership-frontend`: `preprod-ownership-frontend-secret`
- `players-readonly-svc`: `dev-players-readonly-svc-secret`
- `altered-draft`: `dev-altered-draft-secret`
- `altered-access-web`: `dev-altered-access-web-secret`
- `altered-access-svc`: `dev-altered-access-svc-secret`
- `altered-reunion-client`: `dev-tumult-client-secret`

### Service API Keys & S3 Credentials
| Key | Value | Consumer → Provider |
|-----|-------|---------------------|
| `ApiKeys__Admin` / `CARDAPI_ADMIN_KEY` | `dev-admin-key` | `website` → `cardapi` (`+ X-Actor`) |
| `ApiKeys__Maintenance` / `DECKS_API_MAINTENANCE_KEY` | `dev-maintenance-key` | `website` / `cardapi` → `deckapi` |
| `ApiKeys__Bga` / `DeckApi__ApiKey` | `dev-bga-key` | `bga` → `deckapi` |
| `ApiKeys__EndGame` | `dev-endgame-key` | BGA → `bga` |
| `ApiKeys__Ownership` / `BgaApi__ApiKey` | `dev-ownership-key` | `ownership` → `bga` |
| `ApiKeys__GameSync` / `AlteredBgaApi__ApiKey` | `dev-gamesync-key` | `gameapi` → `bga` |
| `ApiKeys__DeckApi` / `GameApi__ApiKey` | `dev-gameapi-deckapi-key` | `deckapi` → `gameapi` |
| `ApiKeys__Adjustment` / `TOURNAMENTS_API_KEY` | `dev-adjustment-key` | `website` → `gameapi` |
| `ApiKeys__GameServer` / `ALTERED_GAME_API_KEY` | `dev-gameserver-key` | `tumult-engine` → `gameapi` |
| `ApiKeys__Lobby` / `GAME_API_KEY` | `dev-lobby-key` | `tumult-lobby` → `gameapi` |
| `ApiKeys__Lobby` / `DECKS_API_KEY` | `dev-deckapi-lobby-key` | `tumult-lobby` → `deckapi` (cleared to `""` when `deckapi` is disabled) |
| `SearchApi__ReloadKey` / `INDEX__RELOAD__API_KEY` | `dev-reload-key` | `cardapi` → `SearchApi` |
| SeaweedFS S3 (`fr-par`) | `altereddev` / `altereddevsecret` | `cardapi`, `gameapi`, `s3-init` |

## 6. Databases, Migrations & Resets

- **Website (`altered-website-db`):** **MySQL 8.0** (matching prod), volume `altered-website-mysql-data` (do **not** reuse legacy MariaDB volume `altered-website-db-data`), CLI `mysql`, table prefix `dev_`, credentials `alteredcore`/`alteredcore` (root `root`).
- **Keycloak (`altered-auth-pg`):** **Postgres 15**, volume `altered-auth-pg-data`, user/db `keycloak`/`keycloak`. Runs `start --optimized --import-realm`: Keycloak **skips** importing `realm-export.json` if the `players` realm already exists. To re-import after editing `AlteredAuth/dev/realm-export.json`:
  ```powershell
  docker volume rm altered-auth-pg-data
  ```
- **.NET services (`cardapi`, `deckapi`, `ownership`, `bga`, `gameapi`):** Postgres **17.6** + Redis **7** (`ownership`), explicit one-shot EF Core **`migrations`** containers (`Database__MigrateOnStartup=false`), and `ASPNETCORE_ENVIRONMENT=Production` when `Tls:Enabled=true`.
  - `AlteredOwnership` only maps `/health` in `Development`, so its healthcheck uses `/` in `Production`.
- **CardApi re-seed:** remove `altered-cardapi-pg-data` and `altered-cardapi-cardsdata`.
- **Test data seeding:**
  ```powershell
  ./seed.ps1 --dry-run
  ./seed.ps1
  ```
  (`seed/seed-test-data.mjs` auto-detects `mysql` then `mariadb` inside `altered-website-db`; set `NODE_EXTRA_CA_CERTS=.data/tls/ca.crt` if overriding URLs to HTTPS.)
- **Community decks / prod mirror (Rust CLI subcommands inside `altered-website`):**
  - `docker exec <altered-website> alteredcore-server seed-decks`
  - `docker exec <altered-website> alteredcore-server mirror-prod --force`

## 7. Known Pitfalls

1. **SeaweedFS 4.56 IAM:** official MinIO images are gone; we use `chrislusf/seaweedfs:latest`. SeaweedFS 4.56 ignores the static OS `-s3.config=/etc/s3.json` file and watches the Filer's `/etc/iam/` tree instead — `s3/init-buckets.sh` POSTs the policy to `${FILER_URL}/etc/iam/identity.json` (persisted inside `altered-s3-data`). Always verify anonymous GET returns `200` on `altered-reunion-formats/manifest.json` and `403` on `altered-cdn-backup/`.
2. **`SearchApi` (`uniques`):** repo key is `SearchApi` with legacy fallback to `uniques-search-api`. It stays unhealthy until its index is loaded: several minutes on a first start (cargo build + ~80 MB download), seconds afterwards. A missing overlay (`nonunique.tar.zst`) is normal until CardApi publishes one.
3. **Disabled `bga` in `appsettings.Local.json`:** `GameApi` and `AlteredOwnership` throw on startup if `AlteredBgaApi__BaseUrl` or `ExternalHosts__BgaApiBase` is empty. Keep a non-empty fallback (`http://localhost:8007`) when `bga` is disabled.
4. **`.NET` repos on Windows need `.dockerignore`:** without excluding `**/bin/` and `**/obj/`, `COPY src/ src/` overwrites Linux `dotnet restore` assets with Windows `obj/project.assets.json` (`NETSDK1064`).
5. **Cold-start race on `seed-decks`:** `altered-website` only waits on `altered-website-db`, so its first entrypoint run may log a token error for `bob` before `altered-auth` is ready. Re-running `alteredcore-server seed-decks` once `auth` and `deckapi` are healthy succeeds (`exit 0`).
6. **Optional services (`draft`, `access`, `tumult`, `newsletter`):** default `false` in `appsettings.json`. When `draft` is enabled, `alteredDraftUrl` automatically switches from `http://host.docker.internal:8080` to `http://altered-draft:8080`. `access` runs `--read-only`, `--cap-drop=ALL`, `no-new-privileges`. `tumult` enforces `BETA_ROLE=tumult-beta`, wires `tumult-lobby` to `altered-deckapi` (`DECKS_API_URL` / `DECKS_API_KEY`) and `altered-uniques-api` (`UNIQUES_API_URL`), and wires `tumult-client` Caddy (`DECKS_API_UPSTREAM` / `DECKS_API_HOST`) to `altered-deckapi` when `deckapi` is enabled (leaving `DECKS_API_KEY=""` when `deckapi` is disabled).
7. **`CardApi:IndexerRef` build arg:** set `CardApi:IndexerRef` in `appsettings.Local.json` (trimmed, passed as Docker build arg `INDEXER_REF` to both `altered-cardapi-seed` and `altered-cardapi`) to select the `SearchApi` branch or commit whose `cli-indexer` is built — required while `SearchApi`'s `main` lacks `index-core/src/overlay.rs`.

## 8. Verification Checklist Before Opening a PR

1. Confirm LF line endings (`CRLF=0`) on all `*.sh` files (`s3/init-buckets.sh`, `trust-ca.sh`, `run.sh`).
2. Confirm `git status -s` contains zero `.data/` files and no `appsettings.Local.json`.
3. Validate syntax/compile:
   - `dotnet build apphost.cs -c Release --no-restore -o "$env:TEMP\apphost-compile-check"`
   - `node --check seed/seed-test-data.mjs`
   - JSON validity on `appsettings.json`, `appsettings.Local.json.example`, `s3/s3.json`.
4. Live verification against the running stack:
   - One-shots `Exited (0)`: `altered-s3-init`, `altered-cardapi-migrations`, `altered-cardapi-seed`, `altered-deckapi-migrations`, `altered-gameapi-migrations`, `altered-ownership-migrations`.
   - Strict-CA HTTPS (`NODE_EXTRA_CA_CERTS=.data/tls/ca.crt`, no `-k`): `301` HTTP→HTTPS redirect, `200` on enabled service endpoints, `200` anon `altered-reunion-formats/manifest.json`, `403` anon `altered-cdn-backup/`.
   - Single deduplicated security headers on `https://website.altered.local.gd/`.
   - `node seed/seed-test-data.mjs --dry-run` exits `0`.
   - Autonomous admin check: `node C:\Users\epall\.gemini\config\skills\altered-admin-login\scripts\admin-login.mjs --path /admin/`.
