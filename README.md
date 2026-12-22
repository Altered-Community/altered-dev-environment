# altered-dev-environment

Local orchestrator for the Altered community projects, wired together, built on
**.NET Aspire**. It clones the repos it needs (or reuses your local checkouts),
launches them, and gives you a single dashboard with logs and per-service
start/stop.

The clones are **normal, full clones** (every branch, full history), so you can switch
branches, pull and open PRs straight from them. Checkouts made by older versions of this
repo (shallow `--depth 1`, so a single branch) are converted automatically on the next
start: the AppHost widens their fetch refspec to all branches and runs
`git fetch --unshallow` once. Repos you cloned yourself are left untouched.

## Run

```pwsh
./run.ps1      # Windows / PowerShell
./run.sh       # bash
```

The scripts check the prerequisites — **.NET 10 SDK**, **Aspire CLI**, **Docker** —
and offer to install any that are missing (you confirm each one). If you already
have everything, you can also just `aspire run`.

The AppHost is on **Aspire 17**: a file-based `apphost.cs` referencing `Aspire.Hosting.AppHost` (the old
`Aspire.AppHost.Sdk` is obsolete), so the dashboard and the orchestrator come from the **Aspire CLI 17**
(`aspire update --self`, or `dotnet tool update -g aspire.cli`). `aspire start` runs it in the background and
`aspire stop` shuts it down cleanly, containers included (killing the process leaves them running).
Every Postgres is pinned to **17.6**: Aspire 17 defaults to postgres 18, which refuses the existing data volumes.

The first run builds the Keycloak (custom) and decks-api images and installs the
PHP dependencies into a volume — it takes a few minutes. Later runs are fast.
The Aspire dashboard opens in your browser automatically once it's ready (the URL
is also printed in the console).

## What runs (milestone 1)

| Service     | URL (browser)                     | Source | Notes |
|-------------|-----------------------------------|--------|-------|
| `altered-auth`      | http://auth.altered.local.gd:18080    | local  | Keycloak, realm `players`, admin `admin`/`admin` |
| `altered-decks-api` | http://decks.altered.local.gd:8001 (or http://localhost:8001) | local | Symfony/FrankenPHP + Postgres; admin at `/admin/login` |
| `altered-deckapi` | http://deckapi.altered.local.gd:8006 (or http://localhost:8006) | local | DeckApi (C#/.NET 10) + Postgres: the decks API altered-draft uses in prod; synced with the local `altered-decks-api` |
| `altered-cardapi` | http://cardapi.altered.local.gd:8008 (or http://localhost:8008) | local | CardApi (C#/.NET 11) + Postgres: card referential, formats and ban lists, Frontier pools, Deckfmt, search index builds. Seeded from the latest CardsData release; no GitHub, no object storage |
| `altered-bga-api` | http://localhost:8007 | local | The gateway Board Game Arena calls (C#) + Postgres (EF migrations image runs first); decks from DeckApi |
| `altered-collection-api` | http://collection.altered.local.gd:8002 (or http://localhost:8002) | local | Symfony/API Platform/FrankenPHP + Postgres; docs at `/api/docs` |
| `altered-website`   | http://website.altered.local.gd:18181 (or http://localhost:18181) | local | Plain PHP/Apache + MariaDB; Keycloak SSO via the `main-site` client |
| `altered-uniques-api` | http://uniques.altered.local.gd:8005 (or http://localhost:8005) | local | Rust in-memory search over **Unique** cards (`/api/v2/*`); no DB/auth. Standalone — NOT the prod cards API |
| `altered-uniques-ui` | http://localhost:8004             | local | Vite/React demo SPA for the uniques API (Vite dev server, HMR; browser → API direct) |
| `altered-dbgate`    | http://localhost:18182            | local | One web DB client for **all** project DBs (decks + collection Postgres, website MariaDB) |
| cards               | https://cards.alteredcore.org     | **prod** | decks (and the website) read cards from prod |

`*.local.gd` is public DNS that resolves to `127.0.0.1`, so the browser reaches
Keycloak with **no hosts-file edit**. `*.dev.localhost` resolves to `127.0.0.1` in
every modern browser too (RFC 6761).

### Test users (realm `players`)

`alice` / `bob`, password `TestPassword1234`, each with a fixed Keycloak id
(`sub`) and a `pseudo` attribute. Defined in `AlteredAuth/dev/clean.js`.

### decks data & admins

The decks Postgres is kept in a named volume (`altered-decks-pg-data`), so the DB
**survives restarts**. On every start the AppHost runs (in-process, once decks-api
is ready — no separate dashboard resource) an idempotent UPSERT that makes **alice**
a decks admin (keyed on her fixed Keycloak id), so even after wiping the DB you come
back to a known state. Because
the id is fixed, that row *is* the same user alice logs in as via Keycloak — so the
decks `/admin` UI (http://localhost:8001/admin/login) accepts her. Add more admins
by adding rows to the seed SQL in `apphost.cs` (e.g. bob = `2222…`).

### decks ↔ altered-draft (sealed pools)

decks-api validates **sealed** decks against the player's pool, which it fetches from
[altered-draft](https://github.com/Altered-Re-Union/altered-draft) (`GET /api/tournament-pool-by-deck`,
forwarding the caller's token). altered-draft is not an Aspire resource: run it on the host
with its own `make dev` (API on `:8080`). The AppHost points decks-api's `ALTERED_DRAFT_URL`
at `http://host.docker.internal:8080` by default; override it with `AlteredDraftUrl` in
`appsettings.Local.json`.

If altered-draft isn't running, nothing breaks: decks-api just can't verify the pool, so
sealed decks report *"Could not verify your sealed pool"* and stay invalid — every other
format is unaffected. (Without this setting decks-api would call the **prod** altered-draft
with a local-realm token, which is always rejected — same result.)

### deckapi (DeckApi)

`altered-deckapi` is [Altered-Re-Union/DeckApi](https://github.com/Altered-Re-Union/DeckApi), the C# replacement
of the PHP decks-api (same routes and JSON shapes). It is built from the repo's `build/Dockerfile` (`app` stage,
compiled: restart the resource to pick up a code change) and runs in `Development`, so it applies its EF
migrations on startup and accepts plain-HTTP Keycloak metadata. Its Postgres keeps its data in the
`altered-deckapi-pg-data` volume and shows up in DbGate as `deckapi`.

- **Auth**: the local realm. Tokens need the `read-decks` / `write-deck` scopes (as in prod); the realm gives
  them to every client as default optional scopes, so a client just has to request them.
- **Cards**: the prod uniques-search-api (`https://search.altered.re`, public). DeckApi loads its catalog at boot
  and the local `uniques` service needs a slow first cargo build, so it is not the default. Override with
  `"DeckApi": { "UniquesSearchUrl": "http://altered-uniques-api:8080" }` in `appsettings.Local.json`.
- **Sync with the old API**: when `decks` is enabled, DeckApi replays its writes on the **local** PHP decks-api
  and pulls the decks created or changed there on each listing, exactly like prod does with
  decks.alteredcore.org. Both validate the same local tokens (DeckApi forwards the caller's bearer). Disable
  `decks` and the sync is off.
- **Sealed pools**: altered-draft on the host, same `AlteredDraftUrl` as decks-api.
- **Admin**: alice is upserted as a DeckApi admin (`GET /api/admin/*`) on every start.
- **Keys**: maintenance endpoints take `X-Api-Key: dev-maintenance-key`, altered-bga-api's read-any-deck key is `dev-bga-key`.

### cardapi (CardApi)

`altered-cardapi` is [Altered-Re-Union/CardApi](https://github.com/Altered-Re-Union/CardApi), the referential of
every card and of what decks are checked against. Built from the repo's `build/Dockerfile` (`app` stage, compiled:
restart the resource to rebuild; the first build also compiles uniques-search-api's `cli-indexer`). In prod it
pushes its releases to the CardsData repo and publishes to an object storage bucket; here both are local directories:

- **Seed**: `altered-cardapi-seed` (same image, one shot) runs `import-cardsdata --release --if-empty`: on an empty
  DB it clones the **latest CardsData release** (public repo, highest `vN` tag, ~1.5 minute with the import), loads
  cards, formats and pools, records the release (the next local one is `v{N+1}`) and copies it into the
  `altered-cardapi-cardsdata` volume. CardApi starts once it is done; on later starts the seed exits at once.
  `"CardApi": { "SeedTag": "v3" }` pins a release. To start over, remove the `altered-cardapi-pg-data` and
  `altered-cardapi-cardsdata` volumes.
- **Releases** (`POST /api/admin/releases`): written to the `altered-cardapi-cardsdata` volume (latest release only),
  never pushed.
- **Public bucket**: the git-ignored host directory `.data/cardapi/public`, served by CardApi at
  `http://altered-cardapi:8080/storage/public/` (formats `manifest.json` and pools, `deck-formats.json`, `deckfmt/`,
  `search/full_index.tar.zst`). Its consumers keep their prod code paths:
  - DeckApi reads `deck-formats.json` (`Formats:ConfigUrl`) and `manifest.json` (`Formats:ManifestUrl`) from it, and
    CardApi calls DeckApi's reload / season endpoints (`dev-maintenance-key`). The seed publishes the release's rules
    and pools; DeckApi, which does not wait for CardApi, picks them up within 30 s (`Formats:ConfigRefreshSeconds`).
  - The uniques API loads the index CardApi built (`POST /api/admin/search-index`) and the pools it published, when
    there are some: the AppHost checks the directory **at start**, so restart the AppHost after the first index build
    or pool publication. Before that: `Uniques:IndexUrl` (default: prod index) and the repo's formats, as before.
    `Uniques:IndexPath` and `Uniques:FormatsDirectory` still win.
- **Admin**: `X-Api-Key: dev-admin-key`, plus `X-Actor: <name>` on writes.
- **Checkout**: `"RepoPaths": { "CardApi": "C:/…/CardApi" }` in `appsettings.Local.json` when it is not in
  `ReposDirectory` (works for any repo).

### bga (altered-bga-api)

`altered-bga-api` is the gateway Board Game Arena calls. Built from the repo's `build/Dockerfile` (`app` stage); its
schema is applied first by the `migrations` stage, run as the one-shot `altered-bga-migrations`. Its Postgres keeps
its data in the `altered-bga-pg-data` volume and shows up in DbGate as `bga`.

- **Decks**: `/api/bga/decks`, `/api/bga/decks/{id}` and `/api/bga/cards/{ref}` come from DeckApi, with format
  inclusion (standard ⊃ frontier ⊃ nuc, singleton ⊃ singleton_nuc, sandbox ⊃ all but test), reading any deck with
  DeckApi's dev Bga key (`dev-bga-key`). Everything else is forwarded to DeckApi (the local PHP decks-api, or prod,
  when DeckApi is off).
- **Cards**: the local uniques API when it runs, otherwise `Bga:UniquesSearchUrl` (default: prod).
- **Alt arts**: AlteredOwnership (deck choices pinned, ownership checked). **Sealed**: altered-draft on the host.
- Call it with a player's token: `curl -H "Authorization: Bearer <token>" "http://localhost:8007/api/bga/decks?eventFormat=STANDARD"`.

### website

`altered-website` is plain PHP 8.4 + Apache with its own MariaDB — no framework, no
build step. Its image is built from the `Dockerfile` of your website checkout, so the
PHP version follows the branch checked out there (8.4.27 since the PHP 8.4 migration). The site reads plain `define()` constants from `config.local.php` (it
has no env-var support), so the dev-environment **owns** that file: a dev copy lives
at [website/config.local.php](website/config.local.php) and is bind-mounted over the
website checkout's own copy. That one file is where the wiring lives:

- **Database** — a MariaDB container (the typed Aspire MySQL integration pointed at
  the `mariadb:10.11` image, so we get a readiness health check + phpMyAdmin). The
  official image creates the `alteredcore` user+db and runs the repo's
  `docker/init-db.sh` (schema + migrations, prefix `dev_`) on **first init**; data
  persists in the `altered-website-db-data` volume. To re-seed, remove that volume.
- **Auth** — wired to the local Keycloak via the **`main-site`** client (seeded by
  `AlteredAuth/dev/clean.js` with a dev secret + the local redirect/logout URIs).
  The alice/bob test users log in here too. The site does the auth-code/token
  exchange server-side, so its container gets the same `auth.altered.local.gd`
  host-gateway override as decks.
- **decks** — `DECKS_API_URL` points at the **local DeckApi** (`altered-deckapi:8080`)
  over the Aspire network (server-side calls only), like prod. The site forwards the
  user's Keycloak access token (it requests the `read-decks` / `write-deck` scopes),
  which DeckApi validates against the same realm. DeckApi syncs with the local PHP
  decks-api, so decks created there still show up. `DECKS_API_MAINTENANCE_KEY` is
  DeckApi's dev maintenance key, so the admin *Uniques format* page notifies it of the
  Frontier season. cards/cdn stay on **prod** (not wired locally yet).
- **CardApi** — `CARDAPI_URL` (`http://altered-cardapi:8080`) and `CARDAPI_ADMIN_KEY`
  (`dev-admin-key`) wire server-side PHP calls for all 7 admin *Referential* pages
  (`cardref-banlists`, `cardref-formats`, `cardref-cards`, `cardref-lore`,
  `cardref-rulings`, `cardref-releases`, `cardref-index`) and `uniquesFrontierFormat()`
  to the local `altered-cardapi` service. `CARDAPI_PUBLIC_URL` (`http://localhost:8008`)
  is emitted to the browser via `spaPublicServiceUrl('CARDAPI')` (`CardApi` allows all origins
  for `GET`/`OPTIONS` when `Cors:AllowOriginRegex` is empty; switch to `https://cardapi.altered.re`
  if `cardapi` is disabled).
- **Uniques search** — `UNIQUES_API_URL` (`http://altered-uniques-api:8080`) handles
  server-side PHP batch hydration (`POST /api/v2/search`) inside the container, while
  `UNIQUES_API_PUBLIC_URL` (`http://localhost:8005`) is emitted to the browser via
  `spaPublicServiceUrl('UNIQUES_API')`.
- **admins** — like decks, the AppHost runs (in-process, once the DB is ready — no
  separate dashboard resource) an idempotent UPSERT that makes **alice** a website
  admin, keyed on her fixed Keycloak `sub`. Admin access is group-based, so she's
  put in the seeded **Admin** group (id 1, all perms) with `is_admin` set; after a
  Keycloak login she reaches the admin panel at `/admin`. A real login never resets
  it, and it survives a DB wipe. Add more admins via the seed SQL in `apphost.cs`.
  (The bundled local `admin`/`admin` account still exists for `KC_URL`-less setups.)
- **plugins (legacy)** — for older pre-SPA website branches, the container still receives
  `AC_ACTIVATE_PLUGINS="core-altered-cards reunion-events"` so `docker/entrypoint.sh` can run
  `php bin/plugins.php activate` on startup. Current `alteredcore-website` builds have promoted
  those into built-in features (`features/`) and ignore `AC_ACTIVATE_PLUGINS` cleanly.
- **content** — the container gets `AC_STACK_SEED=1` and `AC_STACK_MIRROR=1`, so the repo's
  own entrypoint loads the production **main menu** (`docker/stack/seed.php`) and copies the
  public content of altered.re — news articles, content pages, side menu, footer, and their
  images into the git-ignored `uploads/` (`docker/stack/mirror-prod.php`). Each runs once
  per version (tracked in the settings table), so a fresh DB volume re-triggers them. To
  refresh the copy: `docker exec <altered-website container> php docker/stack/mirror-prod.php --force`
  (add `--source=https://website-preprod.altered.re` for preprod). Users, plugin data and
  anything behind a login are not copied.

Browse the website's MariaDB (and every other project DB) with **DbGate** — see
below.

> Editing the realm seed (a new client, changed URIs) means re-running
> `node dev/clean.js` in `AlteredAuth` and restarting the `altered-auth` resource so
> it re-imports (its H2 store is ephemeral, so a restart picks up the new export).

### collection-api

`altered-collection-api` is a Symfony / API Platform service on FrankenPHP with its
own Postgres — the same shape as decks-api. Its auth is simpler than the others: the
`KeycloakJwtDecoder` validates a bearer token **only against the realm JWKS**
(signature), with no client secret, audience, or issuer check, so it accepts any
token the local realm signs — including the one the website forwards. It reads cards
from **prod** (`ALTERED_CORE_URL`) and supports the `DEV_AUTH_ENABLED` HS256 dev
token like decks.

The upstream repo ships **no Dockerfile** (it's meant to run under the Symfony CLI),
so the FrankenPHP scaffolding lives here in [collection/](collection/) — the standard
`dunglas/symfony-docker` template, tuned for `pdo_pgsql`. The AppHost builds its
`frankenphp_dev` target with that folder as the build context and bind-mounts the
collection-api source at `/app`, leaving the upstream repo untouched. Migrations run
on start (entrypoint); the DB persists in the `altered-collection-pg-data` volume.

The local **website** points its `COLLECTION_API_URL` at this service (over the
Aspire network), so the collection features use it — though the DB starts empty.

### uniques (uniques-search-api)

`altered-uniques-api` is [Altered-Re-Union/uniques-search-api](https://github.com/Altered-Re-Union/uniques-search-api)
(the Altered-Re-Union fork of [Taum/rust-cards-api](https://github.com/Taum/rust-cards-api)),
a Rust in-memory search engine over the Altered **Unique** cards. It is **not** the
prod cards API: it has its own contract (`/api/v2/cards`, `/api/v2/card/{reference}`,
`/api/v2/effects`) and only covers Unique characters, so it does **not** replace the
`cards.alteredcore.org` source the other services read. It runs standalone for now —
nothing else is wired to it yet (future consumers reach it at
`http://altered-uniques-api:8080` over the Aspire network).

It's the simplest service in the stack — no database, no Keycloak, no seed, nothing
in DbGate. Two things to know:

- **Build** — the repo's root Dockerfile is prod-only (a multi-stage Cloud Run build
  that bakes the binary), so the repo ships a separate dev image at
  `docker/dev/Dockerfile`: a thin `rust:1.86` image. The AppHost points the `uniques`
  resource at that Dockerfile, bind-mounts the repo source at `/app`, runs
  `cargo run -p uniques-http-api --release` directly (it bypasses the image's entrypoint,
  which only pre-downloads the old GCS index), and keeps the cargo build cache in the
  `altered-uniques-api-target` volume (first build is slow, like decks; later starts
  are fast).
- **Index** — fetched over HTTP with hot-reload via sibling `version.json` / `sha256`
  verification (`INDEX__SOURCE=http`, mirroring prod). Priority order:
  1. `Uniques:IndexPath` (in `appsettings.Local.json`) — a **local** `.tar.zst` archive or
     index directory (e.g. `build/full_index/ALL_SETS` from `cli-indexer`), absolute or
     relative to the uniques-search-api checkout; bind-mounted read-only and loaded from
     disk (`INDEX__SOURCE=disk`, hot-reload every 15 s).
  2. Local `CardApi` index (`search/full_index.tar.zst`), served from
     `http://altered-cardapi:8080/storage/public/search/full_index.tar.zst` (both full index
     and non-unique overlay hot-reloaded over HTTP every 15 s and via `/internal/reload`).
  3. `Uniques:IndexUrl` or the prod archive
     `https://altered-reunion-formats-prod.s3.fr-par.scw.cloud/search/full_index.tar.zst`
     (~77 MB, hot-reloaded every 300 s; local CardApi non-unique overlay stays enabled).

Config is driven by env + the app's own `default.toml` (`PORT` and `INDEX__*` overrides)
— its per-environment toml files are optional, so no config file is bind-mounted.

**Formats.** A "format" (e.g. `frontier`, `living-legend`) is a curated card subset — a
JSON allowlist (`included_refs`) or denylist (`excluded_sets` / `excluded_refs`) of card
references, loaded from a `formats/` dir (`manifest.json` + one file per format) and
compiled against the index. Two dev formats ship in the upstream repo's `formats/`:
**`frontier`** (50 random cards per faction, include) and **`living-legend`** (exclude the
CORE/COREKS sets + 10 random cards per faction). The dev-env enables them via a
bind-mounted [`uniques/local.toml`](uniques/local.toml) (`[formats]` source `/app/formats`)
with **hot-reload** polling (5 s). Query `?format=frontier` / `?format=living-legend`; an
unknown id → `400 unknown format`, a format that fails to load → `500` (check the logs).

**Private formats.** To use confidential format lists without committing them, set
`Uniques:FormatsDirectory` in the non-committed `appsettings.Local.json` to a directory
outside any repo containing `manifest.json` + the format files. The AppHost bind-mounts it
read-only over `/app/formats` in the container (the checkout's `formats/` is untouched).
It replaces the repo's formats entirely, so include every format you want (e.g.
`living-legend`). Unset = the repo's committed formats.

**Hot-reload note:** the poller compares the manifest's per-id `version`, so to pick up an
edit you must bump `version` in BOTH the format file and its `manifest.json` row.

To rebuild this service from scratch — **without touching any project DB** — wipe its
cargo build cache volume and restart (the index is re-fetched at every start anyway):

```sh
docker volume rm altered-uniques-api-target
```

The `altered-uniques-index` volume used by older versions (the GCS index downloaded to
disk) is no longer mounted; you can delete it: `docker volume rm altered-uniques-index`.

### uniques-ui (demo-ui)

`altered-uniques-ui` runs the repo's `demo-ui/` — a Vite + React SPA for the uniques API
— via the Vite **dev server** (HMR). The dev image lives in the upstream repo at
`demo-ui/docker/dev/Dockerfile` (`npm ci` baked at build time). The AppHost points the
`uniques-ui` resource at it, bind-mounts `demo-ui/` at `/app` for HMR, and keeps a
`node_modules` volume **seeded from the image** (the bind-mount would otherwise shadow the
baked deps) — no runtime install. The volume name is keyed to a hash of `package-lock.json`,
so a dependency change auto-uses a fresh (re-seeded) volume and the AppHost prunes the
stale ones. `npm run dev` serves it.

The SPA calls the API **straight from the browser** (the API sets `CorsLayer::permissive`),
so `VITE_API_BASE_URL` points at the browser-reachable API (`http://localhost:8005`) — no
Vite proxy, no CORS work. Vite's port is published directly (`-p`, like Keycloak) on the
same internal/external port (8004) so the HMR websocket lines up. **Open it at
http://localhost:8004** — Vite's host allowlist permits `localhost` but not the
`*.local.gd` host (that would need `server.allowedHosts`). Needs the `uniques` service
running to have an API to talk to. The API URL comes from the `VITE_API_BASE_URL` env
var — don't shadow it with a blank value in a `demo-ui/.env` / `.env.local`, which would
route calls through Vite's unused `:8234` proxy instead.

### dbgate

`altered-dbgate` (http://localhost:18182) is a single web DB client for **every**
database in the stack — the decks and collection Postgres instances and the website
MariaDB — so you don't need a separate tool per engine. Connections are pre-seeded
(read-only) from env in `apphost.cs` and reached over the Aspire network by each
DB's resource-name alias; only the **enabled** services' DBs appear. Dev credentials
are filled in already, so the connections are ready on open. (It replaces the
per-service phpMyAdmin.)

To keep the dashboard **Graph** tidy, `apphost.cs` hides the dev DB-password
parameters and the auto-created `database` nodes (only the Postgres/MariaDB
**instances** show — the databases are still created and fully functional, just
not drawn), and declares a relationship from DbGate to each DB instance so it
appears linked rather than as an island. Hiding is purely presentational
(`WithInitialState(... IsHidden = true)`).

## Configuration

- `appsettings.json` — committed defaults; toggle services under `Services:*:Enabled`.
- `appsettings.Local.json` — **not committed** (copy from `appsettings.Local.json.example`).
  This is the "`.env`" of the repo: override `ReposDirectory` (where the Altered
  repos live / get cloned, default: this repo's parent folder) and local secrets.

## How the auth wiring works

Keycloak uses one URL everywhere — `http://auth.altered.local.gd:18080` (set as
`KC_HOSTNAME` and as each API's `KEYCLOAK_BASE_URL`). It works from both the browser
and the API containers — with no hosts-file edit — which is what lets browser-driven
flows started *by* a container (the decks `/admin` login) work too:

- **Browser**: `*.local.gd` is public DNS resolving to `127.0.0.1` → the
  `0.0.0.0:18080` publish, on loopback.
- **Containers**: they'd resolve `auth.altered.local.gd` to `127.0.0.1` (themselves),
  so we override it with `--add-host auth.altered.local.gd:host-gateway` → host gateway → the same
  `0.0.0.0:18080` publish. Keycloak is published on `0.0.0.0` (not the `127.0.0.1`
  the Aspire proxy would use) via an explicit `-p` in `apphost.cs`.

A `*.localhost` host can't be used here: libc short-circuits `*.localhost` to
loopback *inside* containers (and `--add-host` wouldn't override that).

The `auth` image is built from `AlteredAuth/build/Dockerfile`, so it carries the
custom `unique-attribute` provider (pseudo uniqueness) + Altered themes. We build
its **`dev` stage** — the optimized prod build re-augmented for the embedded H2 DB —
and run `start --optimized` (not `start-dev`). That skips Keycloak's slow per-start
augmentation ("installing your custom providers…") while keeping the ephemeral H2 +
realm re-import from `clean.js` on every start. Theme/template **hot-reload** is kept
via runtime options (`KC_SPI_THEME_CACHE_THEMES/TEMPLATES=false`,
`KC_SPI_THEME_STATIC_MAX_AGE=-1`) plus a bind-mount of `build/themes`, so theme edits
show up without a restart or rebuild.

## Getting a token for manual API testing

`decks-api` uses the confidential client `toxicity-deckbuilder`, which requires
user consent — so the CLI password grant doesn't work for it. Get a token via the
browser authorization-code flow (login as `alice`, approve consent), or run the
client app locally and let it drive the login.

`decks-api` also supports `DEV_AUTH_ENABLED=true`: a token with `iss: "dev"` signed
(HS256) with `APP_SECRET` is accepted, bypassing Keycloak — handy for quick tests.

## Test data seeding

Once the Aspire stack is running, populate rich test data across all services
(calendar events, website CMS & features, decks, physical collection, digital
ownership + boosters) without deleting existing data:

```pwsh
./seed.ps1      # Windows / PowerShell
./seed.sh       # bash
```

Requires **Node.js 20+** (zero npm dependencies). Useful options:

- `--only=events,website,decks,collection,ownership` (or `--only events,decks`) — seed only specific modules. In PowerShell, quoting (`./seed.ps1 '--only=events,decks'`) is recommended; `seed.ps1` also re-joins unquoted comma arguments automatically.
- `--dry-run` — preview what would be inserted without mutating databases or files.
- `--help` / `-h` — print CLI usage and optional environment overrides (`DECKS_API_URL`, `COLLECTION_API_URL`, `ALTERED_CORE_URL`, `ALTERED_REPOS_DIR`, `WEBSITE_DB_PASSWORD`, `PG_PASSWORD`).

The `decks` module creates fixtures via the local `altered-decks-api` (`:8001`) and,
when `altered-deckapi` is running, runs `dotnet /app/DeckApi.dll import-legacy` to sync
decks, upvotes, and `view_count` into `DeckApi` (`:8006`, which `altered-website` reads).

The script is **idempotent**: re-running it skips already-seeded records and
refreshes dynamic date windows (Frontier seasons, upcoming BGA tournaments, Deck
Contest Vote window). Note that it merges seeded tournaments into the tracked file
`alteredcore-website/features/events/data/bga-tournaments.json` (preserving existing
non-seed entries; revert with `git checkout -- features/events/data/bga-tournaments.json`
when done testing) and copies brand logos into the git-ignored
`alteredcore-website/uploads/p_reunion-events/brands/` directory.

## Adding / removing a service

Set `Services:<name>:Enabled` to `false` in `appsettings.Local.json` to skip a
service, or add a new resource in `apphost.cs` (clone URL in `repoUrls`). Coming
next: local cards-api, deckbuilder.
