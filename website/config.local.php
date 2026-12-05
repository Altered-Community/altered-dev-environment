<?php
// ─────────────────────────────────────────────────────────────────────────────
// AppHost-managed dev config for alteredcore-website.
//
// This file is bind-mounted (read-only) over /var/www/html/config.local.php by
// apphost.cs, so it overrides whatever config.local.php the user keeps in their
// website checkout. It is the single place the dev-environment wires the website
// to the other local services. The website reads plain define() constants (no
// env support), which is why the wiring lives in a PHP file rather than env vars.
//
// NOTE: only non-prod dev secrets here (KC client secret, encryption key) — safe
// to commit, same as the dev secrets already in apphost.cs.
// ─────────────────────────────────────────────────────────────────────────────

// ─── Database ─────────────────────────────────────────────────────────────────
// Host = the Aspire MySQL/MariaDB resource name (its network alias on the Aspire
// docker network). The mariadb entrypoint creates this user+db from MARIADB_*.
define('DB_HOST', 'altered-website-db');
define('DB_NAME', 'alteredcore');
define('DB_USER', 'alteredcore');
define('DB_PASS', 'alteredcore');
define('DB_PREFIX', 'dev_'); // must match the DB_PREFIX the init script ran with

// ─── Keycloak ─────────────────────────────────────────────────────────────────
// Wired to the local Keycloak (realm "players") via the "main-site" client. That
// client's dev secret + local redirect/logout URIs are seeded by
// AlteredAuth/dev/clean.js. KC_URL is the one URL used everywhere; from inside
// this container it resolves to the host gateway (apphost adds --add-host), so the
// server-side auth-code/token exchange reaches Keycloak at the same URL the
// browser used. Scopes: openid (id_token for logout) + profile/email (pseudo +
// identity) + the decks read/write scopes so the access token works against the
// local DeckApi.
define('KC_URL',           'http://auth.altered.local.gd:18080');
define('KC_REALM',         'players');
define('KC_CLIENT_ID',     'main-site');
define('KC_CLIENT_SECRET', 'dev-main-site-secret');
define('KC_SCOPES',        'openid profile email read-decks write-deck read-collection');

// ─── KC token encryption ──────────────────────────────────────────────────────
// Fixed dev AES-256 key (64-char hex). Dev only — never reuse in production.
define('ENCRYPTION_KEY', '4f3c2a1b0d9e8f70615243342536271809a1b2c3d4e5f60718293a4b5c6d7e8f');

// ─── Features ─────────────────────────────────────────────────────────────────
define('SHOW_NEWSLETTER', false);
define('COLLECTION_MODE', true);

// ─── Debug ────────────────────────────────────────────────────────────────────
define('API_RESPONSE_DEBUG', true); // local dev: log external API responses

// ─── Privacy ──────────────────────────────────────────────────────────────────
define('STORE_KC_USER_DATA', true);

// ─── Local auth (ignored while KC_URL is set) ────────────────────────────────
define('LOCAL_ALLOW_REGISTER', true);

// ─── TinyMCE ─────────────────────────────────────────────────────────────────
define('TINYMCE_API_KEY', '');

// ─── GitHub App (community feedback form — disabled in dev) ───────────────────
define('GITHUB_APP_ID',              '');
define('GITHUB_APP_INSTALLATION_ID', '');
define('GITHUB_APP_PRIVATE_KEY', '');
define('GITHUB_REPO', 'Altered-Community/community-feedback');

// ─── External APIs ────────────────────────────────────────────────────────────
// decks (DeckApi) + collection → LOCAL apis, reached over the Aspire network by resource
// name (server-side PHP calls only; the browser never hits them directly).
// Assumes the "deckapi" and "collection" services are enabled. The local collection
// DB starts empty, so collection pages show no data until some is added.
// cards/cdn stay on prod (cards reads the same prod API decks-api itself uses).
define('CARDS_API_URL',     'https://cards.alteredcore.org');
// Uniques search API (uniques-search-api):
//   UNIQUES_API_URL:        server-side container alias used by PHP batch hydration (POST /api/v2/search).
//   UNIQUES_API_PUBLIC_URL: browser-direct URL emitted into SPA bootstrap (published at :8005, permissive CORS).
// Requires the "uniques" service enabled. Defined once only: PHP 8 warns on a redefined
// constant, and on screen that warning is sent before the headers, breaking session_*() calls.
define('UNIQUES_API_URL',        'http://altered-uniques-api:8080');
define('UNIQUES_API_PUBLIC_URL', 'http://localhost:8005');
// Decks: DeckApi (the decks API prod uses), container port 8080. It syncs with the local PHP
// decks-api (altered-decks-api:80), so the decks created there still show up. Assumes the
// "deckapi" service is enabled.
define('DECKS_API_URL',     'http://altered-deckapi:8080');
// DeckApi's ApiKeys:Maintenance (set by the AppHost): the admin "Uniques format" page notifies
// DeckApi of the Frontier season picked there.
define('DECKS_API_MAINTENANCE_KEY', 'dev-maintenance-key');
define('CDN_URL',           'https://cdn.alteredcore.org');
// Server-side proxy target: reach the ownership container by its Aspire network
// alias (host 8003 -> container 8080), same pattern as decks/collection above.
// The browser-facing URL (ownership.altered.local.gd:8003) can't be used here —
// inside the website container it resolves to the container itself.
define('OWNERSHIP_API_URL', 'http://altered-ownership:8080');
// Browser-facing ownership app root (the "Digital ownership" redirect link points here).
define('OWNERSHIP_WEB_URL', 'http://ownership.altered.local.gd:8003');
define('COLLECTION_API_URL', 'http://altered-collection-api:80');
define('COLLECTION_USE_API', true);

// CardApi (local card referential): Admin > Referential · Ban lists / Formats / Cards / Lore /
// Rulings / Releases / Search index. Assumes the "cardapi" service is enabled (container port 8080,
// dev admin key set by apphost.cs).
//   CARDAPI_URL:        server-side container alias (never resolvable from the host browser).
//   CARDAPI_PUBLIC_URL: browser-facing base emitted into SPA bootstrap (`spaPublicServiceUrl('CARDAPI')`).
//                       Kept on prod because apphost.cs configures no CORS on altered-cardapi:8008
//                       (matching CARDS_API_URL / CDN_URL); override to 'http://localhost:8008' if
//                       testing browser reads against a local CardApi that sends CORS headers.
define('CARDAPI_URL',        'http://altered-cardapi:8080');
define('CARDAPI_PUBLIC_URL', 'https://cardapi.altered.re');
define('CARDAPI_ADMIN_KEY',  'dev-admin-key');
// Optional: point Admin > Uniques format at CardApi's local manifest (mirrors DeckApi in apphost.cs)
// once altered-cardapi has published .data/cardapi/public/manifest.json. Left commented so the prod
// S3 fallback remains functional before the first publication (and with cardapi-mock).
// define('FORMATS_MANIFEST_URL', 'http://altered-cardapi:8080/storage/public/manifest.json');

// ─── Logging ──────────────────────────────────────────────────────────────────
// Send PHP error_log() output to container stderr so it appears in Aspire / `docker logs`.
define('ERROR_LOG_TARGET', 'php://stderr');

// ─── Deployment ───────────────────────────────────────────────────────────────
define('BASE_URL', '');
define('SITE_NAME', 'AlteredCore');
