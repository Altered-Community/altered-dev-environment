<?php
// ─────────────────────────────────────────────────────────────────────────────
// AppHost-managed dev config for alteredcore-website.
//
// This file is bind-mounted (read-only) over /var/www/html/config.local.php by
// apphost.cs, so it overrides whatever config.local.php the user keeps in their
// website checkout. It is the single place the dev-environment wires the website
// to the other local services. URLs are read from AC_* env vars (injected by
// apphost.cs) with defaults targeting the Traefik HTTPS stack (*.altered.local.gd).
//
// NOTE: only non-prod dev secrets here (KC client secret, encryption key, local
// API keys) — safe to commit, same as the dev secrets already in apphost.cs.
// ─────────────────────────────────────────────────────────────────────────────

// ─── Database ─────────────────────────────────────────────────────────────────
// Host = the Aspire MySQL resource name (its network alias on the Aspire docker
// network). The mysql:8.0 entrypoint creates this user+db from MYSQL_*.
define('DB_HOST', 'altered-website-db');
define('DB_NAME', 'alteredcore');
define('DB_USER', 'alteredcore');
define('DB_PASS', 'alteredcore');
define('DB_PREFIX', 'dev_'); // must match the DB_PREFIX the init script ran with

// ─── Keycloak ─────────────────────────────────────────────────────────────────
// Wired to the local Keycloak (realm "players") via the "main-site" client. That
// client's dev secret + local redirect/logout URIs are seeded by
// AlteredAuth/dev/clean.js. KC_URL defaults to the Traefik HTTPS origin; from
// inside this container it resolves via --add-host to the host gateway (and trusts
// the local CA bundle), so server-side token exchange reaches Keycloak at the same
// URL the browser used. Scopes: openid (id_token for logout) + profile/email (pseudo +
// identity) + decks/collection scopes + bga-game-history (for GameApi tournament reads).
define('KC_URL',           getenv('AC_KC_URL') ?: 'https://auth.altered.local.gd');
define('KC_REALM',         'players');
define('KC_CLIENT_ID',     'main-site');
define('KC_CLIENT_SECRET', 'dev-main-site-secret');
define('KC_SCOPES',        'openid profile email read-decks write-deck read-collection bga-game-history');

// ─── KC token encryption ──────────────────────────────────────────────────────
// Fixed dev AES-256 key (64-char hex). Dev only — never reuse in production.
define('ENCRYPTION_KEY', '4f3c2a1b0d9e8f70615243342536271809a1b2c3d4e5f60718293a4b5c6d7e8f');

// ─── Features ─────────────────────────────────────────────────────────────────
define('SHOW_NEWSLETTER', getenv('AC_SHOW_NEWSLETTER') === '1');
define('COLLECTION_MODE', true);

// ─── Privacy ──────────────────────────────────────────────────────────────────
// Kept true in dev: seed/seed-test-data.mjs populates dev_users.email/username for
// alice and bob, and admin/user-edit.php keeps those fields editable when true.
define('STORE_KC_USER_DATA', true);

// ─── Local auth (ignored while KC_URL is set) ────────────────────────────────
define('LOCAL_ALLOW_REGISTER', true);

// ─── GitHub App (community feedback form — disabled in dev) ───────────────────
define('GITHUB_APP_ID',              '');
define('GITHUB_APP_INSTALLATION_ID', '');
define('GITHUB_APP_PRIVATE_KEY', '');
define('GITHUB_REPO', 'Altered-Community/community-feedback');

// ─── External APIs ────────────────────────────────────────────────────────────
// decks (DeckApi) + collection + gameapi → LOCAL APIs, reached over the Aspire network
// by resource name (server-side PHP calls only; the browser never hits them directly).
// cards/cdn stay on prod (cards reads the same prod API decks-api itself uses).
define('CARDS_API_URL',     'https://cards.alteredcore.org');
// Uniques search API (SearchApi / uniques-search-api):
//   UNIQUES_API_URL:        server-side container alias used by PHP batch hydration (POST /api/v2/search).
//   UNIQUES_API_PUBLIC_URL: browser-direct URL emitted into SPA bootstrap (Traefik HTTPS by default).
// Defined once only: PHP 8 warns on a redefined constant, breaking session_*() headers.
define('UNIQUES_API_URL',        'http://altered-uniques-api:8080');
define('UNIQUES_API_PUBLIC_URL', getenv('AC_UNIQUES_PUBLIC_URL') ?: 'https://search.altered.local.gd');
// Decks: DeckApi (the decks API prod uses), container port 8080. It syncs with the local PHP
// decks-api (altered-decks-api:80), so decks created there still show up.
define('DECKS_API_URL',     'http://altered-deckapi:8080');
// DeckApi's ApiKeys:Maintenance (set by the AppHost): the admin "Uniques format" page notifies
// DeckApi of the Frontier season picked there.
define('DECKS_API_MAINTENANCE_KEY', 'dev-maintenance-key');
define('CDN_URL',           'https://cdn.alteredcore.org');
// Local CardApi community CDN mirror (card forge uploads + set logos):
//   COMMUNITY_CDN_URL:        server-side container alias (fixes localhost:8008 inside container).
//   COMMUNITY_CDN_PUBLIC_URL: browser-facing URL emitted into SPA bootstrap.
define('COMMUNITY_CDN_URL',        'http://altered-cardapi:8080/storage/cdn');
define('COMMUNITY_CDN_PUBLIC_URL', getenv('AC_COMMUNITY_CDN_PUBLIC_URL') ?: 'https://cardapi.altered.local.gd/storage/cdn');
// Server-side proxy target: reach the ownership container by its Aspire network alias.
define('OWNERSHIP_API_URL', 'http://altered-ownership:8080');
// Browser-facing ownership app root (the "Digital ownership" redirect link points here).
define('OWNERSHIP_WEB_URL', getenv('AC_OWNERSHIP_WEB_URL') ?: 'https://ownership.altered.local.gd');
define('COLLECTION_API_URL', 'http://altered-collection-api:80');

// CardApi (local card referential): Admin > Referential · Ban lists / Formats / Cards / Lore /
// Rulings / Releases / Search index.
define('CARDAPI_URL',        'http://altered-cardapi:8080');
define('CARDAPI_PUBLIC_URL', getenv('AC_CARDAPI_PUBLIC_URL') ?: 'https://cardapi.altered.local.gd');
define('CARDAPI_ADMIN_KEY',  'dev-admin-key');

// Formats manifest (default: local SeaweedFS S3 bucket seeded by altered-s3-init).
define('FORMATS_MANIFEST_URL', getenv('AC_FORMATS_MANIFEST_URL') ?: 'http://altered-s3:8333/altered-reunion-formats/manifest.json');

// Tournament Reports (GameApi): internal container alias + dev adjustment key.
define('TOURNAMENTS_API_URL', getenv('AC_TOURNAMENTS_API_URL') ?: 'http://altered-gameapi:8080');
define('TOURNAMENTS_API_KEY', getenv('AC_TOURNAMENTS_API_KEY') ?: 'dev-adjustment-key');

// ─── Newsletter (Listmonk — optional; empty disables integration) ─────────────
define('LISTMONK_URL',       getenv('AC_LISTMONK_URL') ?: '');
define('LISTMONK_API_USER',  getenv('AC_LISTMONK_API_USER') ?: '');
define('LISTMONK_API_TOKEN', getenv('AC_LISTMONK_API_TOKEN') ?: '');

// ─── Logging ──────────────────────────────────────────────────────────────────
// Send PHP error_log() output to container stderr so it appears in Aspire / `docker logs`.
define('ERROR_LOG_TARGET', 'php://stderr');

// ─── Deployment ───────────────────────────────────────────────────────────────
// TRUSTED_PROXIES is intentionally left unset: includes/functions.php trusts
// X-Forwarded-Proto from Traefik on the Docker bridge network when unset/empty.
define('BASE_URL',  '');
define('SITE_NAME', 'AlteredCore');
define('SITE_URL',  getenv('AC_SITE_URL') ?: 'https://website.altered.local.gd');
