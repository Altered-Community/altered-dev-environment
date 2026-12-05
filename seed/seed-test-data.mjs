#!/usr/bin/env node
/**
 * Idempotent dev-stack test data seeder for altered-dev-environment.
 *
 * Populates test data across all 5 modules without deleting existing rows:
 *   - events     : Frontier seasons, event brands + logos, upcoming BGA tournaments JSON
 *   - website    : MariaDB CMS/feature tables (announcements, projects, builders, RSS,
 *                  newsletter, news draft/pinned, deck-contest votes, hidden creatures, favorites)
 *   - decks      : Legal/draft/private/invalid decks across all formats & factions + upvotes/views
 *                  (synced into DeckApi via `import-legacy` when altered-deckapi is running)
 *   - collection : Physical collection & playsets for alice & bob via collection-api batch
 *   - ownership  : Event-sourced boosters, opened uniques, alt-arts, preferences & Cards backfill
 *
 * Usage:
 *   node seed/seed-test-data.mjs
 *   node seed/seed-test-data.mjs --only=events,decks
 *   node seed/seed-test-data.mjs --only events,decks
 *   node seed/seed-test-data.mjs --dry-run
 *   node seed/seed-test-data.mjs --help
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEV_ENV_DIR = path.resolve(__dirname, '..');

const ALL_MODULES = ['events', 'website', 'decks', 'collection', 'ownership'];

const TEST_USERS = {
  alice: {
    sub: '11111111-1111-1111-1111-111111111111',
    username: 'alice',
    email: 'alice@example.test',
  },
  bob: {
    sub: '22222222-2222-2222-2222-222222222222',
    username: 'bob',
    email: 'bob@example.test',
  },
};

const MIN_NODE_MAJOR = 20;
const HTTP_TIMEOUT_MS = 15_000;
const stripTrailingSlashes = (url) => String(url).replace(/\/+$/, '');

const DECKS_API_URL = stripTrailingSlashes(process.env.DECKS_API_URL || 'http://localhost:8001');
const COLLECTION_API_URL = stripTrailingSlashes(
  process.env.COLLECTION_API_URL || 'http://localhost:8002',
);
const CARDS_PROD_URL = stripTrailingSlashes(
  process.env.ALTERED_CORE_URL || 'https://cards.alteredcore.org',
);
const WEBSITE_DB_PASSWORD = process.env.WEBSITE_DB_PASSWORD ?? 'root';
const PG_PASSWORD = process.env.PG_PASSWORD ?? 'altereddev';

// ---------------------------------------------------------------------------
// CLI & Environment Helpers
// ---------------------------------------------------------------------------

function assertSupportedNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    throw new Error(
      `Node.js v${MIN_NODE_MAJOR}+ is required (detected v${process.versions.node}).`,
    );
  }
}

function printHelp() {
  console.log(
    [
      `Usage: node seed/seed-test-data.mjs [--only=${ALL_MODULES.join(',')}] [--dry-run] [--help]`,
      '',
      'Options:',
      `  --only=<list>, --only <list>  Comma-separated subset of: ${ALL_MODULES.join(', ')}`,
      '  --dry-run                     Preview planned changes without mutating databases or files',
      '  -h, --help                    Show this help text and exit',
      '',
      'Optional environment variables:',
      '  DECKS_API_URL         Legacy PHP decks API base (default: http://localhost:8001)',
      '  COLLECTION_API_URL    Collection API base (default: http://localhost:8002)',
      '  ALTERED_CORE_URL      Cards catalog API base (default: https://cards.alteredcore.org)',
      '  ALTERED_REPOS_DIR     Parent directory containing sibling repos',
      '  WEBSITE_DB_PASSWORD   MariaDB root password (default: root)',
      '  PG_PASSWORD           PostgreSQL postgres password (default: altereddev)',
    ].join('\n'),
  );
}

function parseModuleList(raw) {
  const requested = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (requested.length === 0) {
    throw new Error(`--only requires at least one module. Valid: ${ALL_MODULES.join(', ')}`);
  }
  const invalid = requested.filter((m) => !ALL_MODULES.includes(m));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown module(s): ${invalid.join(', ')}. Valid: ${ALL_MODULES.join(', ')}`,
    );
  }
  return requested;
}

function parseArgs(argv) {
  let only = [...ALL_MODULES];
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--only=')) {
      only = parseModuleList(arg.slice('--only='.length));
    } else if (arg === '--only') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error(`--only requires a module list. Valid: ${ALL_MODULES.join(', ')}`);
      }
      only = parseModuleList(next);
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { only: new Set(only), dryRun };
}

function readLocalAppSettings() {
  const localCfgPath = path.join(DEV_ENV_DIR, 'appsettings.Local.json');
  if (!fs.existsSync(localCfgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(localCfgPath, 'utf8'));
  } catch (err) {
    console.warn(
      `[warn] Could not parse appsettings.Local.json (${err.message}); falling back to env/default repo paths.`,
    );
    return null;
  }
}

function resolveRepoPath(repoName) {
  const cfg = readLocalAppSettings();
  const custom = cfg?.RepoPaths?.[repoName];
  if (typeof custom === 'string' && custom.trim() !== '') {
    return path.resolve(DEV_ENV_DIR, custom.trim());
  }
  if (typeof cfg?.ReposDirectory === 'string' && cfg.ReposDirectory.trim() !== '') {
    return path.join(path.resolve(DEV_ENV_DIR, cfg.ReposDirectory.trim()), repoName);
  }
  if (process.env.ALTERED_REPOS_DIR) {
    return path.join(path.resolve(process.env.ALTERED_REPOS_DIR), repoName);
  }
  return path.join(path.resolve(DEV_ENV_DIR, '..'), repoName);
}

function listRunningContainers() {
  const res = spawnSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`docker ps failed: ${res.stderr || res.error?.message}`);
  }
  return res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function findContainer(containers, baseName, { excludePrefixes = [] } = {}) {
  const matches = containers.filter((name) => {
    if (name !== baseName && !name.startsWith(`${baseName}-`)) return false;
    return !excludePrefixes.some((ex) => name === ex || name.startsWith(`${ex}-`));
  });
  if (matches.length > 1) {
    console.warn(
      `[warn] Multiple running containers match '${baseName}' (${matches.join(', ')}); using '${matches[0]}'.`,
    );
  }
  return matches[0] || null;
}

// ---------------------------------------------------------------------------
// Date Helpers (Europe/Paris, DST-safe calendar arithmetic)
// ---------------------------------------------------------------------------

function parisYmdParts(date) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const map = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
  };
}

function formatParisYmd(baseDate, offsetDays) {
  const { year, month, day } = parisYmdParts(baseDate);
  return new Date(Date.UTC(year, month - 1, day + offsetDays)).toISOString().slice(0, 10);
}

function formatParisDatetime(baseDate, offsetDays, timeHm = '20:00') {
  return `${formatParisYmd(baseDate, offsetDays)}T${timeHm}`;
}

// ---------------------------------------------------------------------------
// DB & HTTP Helpers
// ---------------------------------------------------------------------------

function sqlStr(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "''")
    .replace(/\0/g, '\\0')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\x1a/g, '\\Z')}'`;
}

function pgStr(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value).replace(/'/g, "''")}'`;
}

function npgsqlConnValue(value) {
  const s = String(value);
  return /[;'"\s]/.test(s) ? `'${s.replace(/'/g, "''")}'` : s;
}

function unescapeMariaDbField(raw) {
  if (raw === undefined) return '';
  if (raw === 'NULL' || raw === '\\N') return null;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[++i];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === '0') out += '\0';
      else if (next === '\\') out += '\\';
      else out += `\\${next}`;
    } else {
      out += raw[i];
    }
  }
  return out;
}

function execMariaDb(container, sql) {
  const res = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      '-e',
      `MYSQL_PWD=${WEBSITE_DB_PASSWORD}`,
      container,
      'mariadb',
      '--default-character-set=utf8mb4',
      '--batch',
      '-u',
      'root',
      'alteredcore',
    ],
    { input: sql, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    const detail = res.stderr || res.error?.message || `exit code ${res.status}`;
    throw new Error(`MariaDB error:\n${detail}\nSQL preview:\n${sql.slice(0, 500)}`);
  }
  return res.stdout;
}

function queryMariaDbRows(container, sql) {
  const out = execMariaDb(container, sql).replace(/(?:\r?\n)+$/, '');
  if (!out) return [];
  const lines = out.split(/\r?\n/);
  const headers = lines[0].split('\t').map(unescapeMariaDbField);
  return lines.slice(1).map((line) => {
    const cols = line.split('\t');
    const row = {};
    headers.forEach((h, i) => {
      row[h] = unescapeMariaDbField(cols[i]);
    });
    return row;
  });
}

function execPostgres(container, dbName, sql) {
  const res = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      '-e',
      `PGPASSWORD=${PG_PASSWORD}`,
      container,
      'psql',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      dbName,
    ],
    { input: sql, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    const detail = res.stderr || res.error?.message || `exit code ${res.status}`;
    throw new Error(`PostgreSQL (${dbName}) error:\n${detail}\nSQL preview:\n${sql.slice(0, 500)}`);
  }
  return res.stdout;
}

function queryPostgresRows(container, dbName, sql) {
  const res = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      '-e',
      `PGPASSWORD=${PG_PASSWORD}`,
      container,
      'psql',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      dbName,
      '-t',
      '-A',
      '-F',
      '\t',
    ],
    { input: sql, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    const detail = res.stderr || res.error?.message || `exit code ${res.status}`;
    throw new Error(`PostgreSQL (${dbName}) query error:\n${detail}\nSQL:\n${sql}`);
  }
  return res.stdout
    .replace(/(?:\r?\n)+$/, '')
    .split(/\r?\n/)
    .filter((l) => l.length > 0)
    .map((l) => l.split('\t'));
}

function parseJsonArraySetting(settingName, raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `Refusing to overwrite dev_site_settings.${settingName}: existing value is invalid JSON (${err.message}).`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Refusing to overwrite dev_site_settings.${settingName}: expected a JSON array.`,
    );
  }
  return parsed;
}

async function httpJson(url, options = {}) {
  const signal = options.signal ?? AbortSignal.timeout(HTTP_TIMEOUT_MS);
  const res = await fetch(url, { ...options, signal });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-json response
  }
  return { status: res.status, ok: res.ok, json, text };
}

async function getDevToken(apiBase, user) {
  const res = await httpJson(`${apiBase}/api/dev/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      sub: user.sub,
      username: user.username,
      email: user.email,
    }),
  });
  if (!res.ok || !res.json?.token) {
    throw new Error(`Dev auth failed on ${apiBase} for ${user.username}: HTTP ${res.status} ${res.text}`);
  }
  if (res.json.payload?.sub !== user.sub) {
    throw new Error(
      `Dev auth sub mismatch on ${apiBase}: expected ${user.sub}, got ${res.json.payload?.sub}`,
    );
  }
  return res.json.token;
}

// ---------------------------------------------------------------------------
// Module 1: Calendar Events (alteredcore-website/features/events)
// ---------------------------------------------------------------------------

async function seedEvents({ websiteDb, websiteRepo, dryRun }) {
  console.log('\n[events] Seeding Frontier seasons, event brands, logos & BGA tournaments...');
  if (!websiteDb) {
    console.log('  [skip] altered-website-db container not running.');
    return;
  }
  if (!fs.existsSync(websiteRepo)) {
    console.log(`  [skip] website repo not found at ${websiteRepo}`);
    return;
  }

  const now = new Date();
  const seedSeasons = [
    {
      id: 'seed-frontier-prev',
      name: 'Frontier — Saison précédente',
      start_date: formatParisYmd(now, -75),
      end_date: formatParisYmd(now, -16),
      color: '#6b7280',
    },
    {
      id: 'seed-frontier-current',
      name: 'Frontier — Saison en cours',
      start_date: formatParisYmd(now, -15),
      end_date: formatParisYmd(now, 45),
      color: '#2f6fed',
    },
    {
      id: 'seed-frontier-next',
      name: 'Frontier — Prochaine saison',
      start_date: formatParisYmd(now, 46),
      end_date: formatParisYmd(now, 105),
      color: '#10b981',
    },
  ];

  // Read existing settings
  const settingRows = queryMariaDbRows(
    websiteDb,
    "SELECT `key`, `value` FROM dev_site_settings WHERE `key` IN ('re_frontier_seasons', 're_event_brands', 're_frontier_logo_file');",
  );
  const settingsMap = Object.fromEntries(settingRows.map((r) => [r.key, r.value ?? '']));

  const existingSeasons = parseJsonArraySetting(
    're_frontier_seasons',
    settingsMap.re_frontier_seasons,
  );
  const seedSeasonIds = new Set(seedSeasons.map((s) => s.id));
  const mergedSeasons = [
    ...existingSeasons.filter((s) => s && !seedSeasonIds.has(s.id)),
    ...seedSeasons,
  ];

  // Brand logos (preserve source file extension so filename matches image bytes/MIME)
  const brandsUploadDir = path.join(websiteRepo, 'uploads', 'p_reunion-events', 'brands');
  const sourceLogoCandidates = [path.join(websiteRepo, 'docker', 'stack', 'reunion-logo.png')];
  const logoDir = path.join(websiteRepo, 'uploads', 'logo');
  if (fs.existsSync(logoDir)) {
    for (const f of fs.readdirSync(logoDir).sort()) {
      if (/\.(png|webp|jpg|jpeg)$/i.test(f)) {
        sourceLogoCandidates.push(path.join(logoDir, f));
      }
    }
  }
  const sourceLogo = sourceLogoCandidates.find((p) => fs.existsSync(p));
  if (!sourceLogo) {
    throw new Error('No source logo image found in alteredcore-website to create event brand logos.');
  }

  const logoExt = path.extname(sourceLogo).toLowerCase() || '.png';
  const nucLogoFile = `brand_seed_nuc${logoExt}`;
  const sduLogoFile = `brand_seed_sdu${logoExt}`;
  const weeklyLogoFile = `brand_seed_weekly${logoExt}`;
  const defaultFrontierLogoFile = `frontier_seed${logoExt}`;
  const brandFiles = [nucLogoFile, sduLogoFile, weeklyLogoFile, defaultFrontierLogoFile];
  if (!dryRun) {
    fs.mkdirSync(brandsUploadDir, { recursive: true });
    for (const filename of brandFiles) {
      const dest = path.join(brandsUploadDir, filename);
      if (!fs.existsSync(dest)) {
        fs.copyFileSync(sourceLogo, dest);
      }
    }
  }

  const seedBrands = [
    {
      id: 'seed_nuc',
      name: 'NUC League',
      match_name: '',
      match_series: 'NUC',
      source: 'bga',
      show_every_weekday: 0,
      logo_file: nucLogoFile,
    },
    {
      id: 'seed_sdu',
      name: 'SDU Rapid-Fire',
      match_name: '',
      match_series: 'SDU',
      source: 'bga',
      show_every_weekday: 0,
      logo_file: sduLogoFile,
    },
    {
      id: 'seed_weekly',
      name: 'Re:Union Weekly',
      match_name: 'Weekly',
      match_series: '',
      source: 'all',
      show_every_weekday: 1,
      logo_file: weeklyLogoFile,
    },
  ];
  const existingBrands = parseJsonArraySetting('re_event_brands', settingsMap.re_event_brands);
  const seedBrandIds = new Set(seedBrands.map((b) => b.id));
  const mergedBrands = [
    ...existingBrands.filter((b) => b && !seedBrandIds.has(b.id)),
    ...seedBrands,
  ];

  const frontierLogo = (settingsMap.re_frontier_logo_file || '').trim() || defaultFrontierLogoFile;

  // BGA tournaments JSON (preserve all existing non-seed rows without deleting baseline entries)
  const bgaJsonPath = path.join(websiteRepo, 'features', 'events', 'data', 'bga-tournaments.json');
  let existingBga = [];
  let existingSourceTz = null;
  if (fs.existsSync(bgaJsonPath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(bgaJsonPath, 'utf8'));
    } catch (err) {
      throw new Error(
        `Refusing to overwrite ${bgaJsonPath}: existing file is invalid JSON (${err.message}).`,
      );
    }
    if (Array.isArray(parsed?.tournaments)) existingBga = parsed.tournaments;
    const rawTz = parsed?.datetime_timezone || parsed?.timezone;
    if (typeof rawTz === 'string' && rawTz.trim() !== '') existingSourceTz = rawTz.trim();
  }

  const todayYmd = formatParisYmd(now, 0);
  const seedTournaments = [
    {
      id: '990001',
      name: 'Frontier Open — Saison en cours #1',
      series: 'SDU Frontier Open',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 1, '20:30'),
      tournament_format: 'Swiss System',
      deck_format: 'Frontier',
      deck_format_detail: '40-60 cards, Frontier allowlist',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Real-Time',
      game_duration: '30 minutes (15m per player)',
      allow_undo: false,
      players_registered: 18,
      players_max: 64,
      players_min_required: 8,
      status: 'Open to registrations',
      xp_reward: 300,
      karma_required: '≥ 50%',
      level_required: '≥ Average',
      url: 'https://boardgamearena.com/tournament?id=990001',
    },
    {
      id: '990002',
      name: 'NUC Turn Based — Semaine Test',
      series: 'NUC Turn Based S5',
      category: 'Recommended for you',
      start_datetime: formatParisDatetime(now, 2, '21:00'),
      tournament_format: 'Swiss System',
      deck_format: 'Standard No Unique',
      deck_format_detail: '40-60 cards, standard rules without unique',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Turn-Based',
      game_duration: '3 days / table, 24h / day',
      allow_undo: 'player preference',
      players_registered: 42,
      players_max: 256,
      players_min_required: 8,
      status: 'Open to registrations',
      xp_reward: 300,
      karma_required: '≥ 50%',
      level_required: '≥ Average',
      url: 'https://boardgamearena.com/tournament?id=990002',
    },
    {
      id: '990003',
      name: 'SDU Rapid-Fire — Élimination Directe',
      series: 'SDU Rapid-Fire',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 3, '20:00'),
      tournament_format: 'Single Elimination',
      deck_format: 'Standard All Uniques',
      deck_format_detail: '40-60 cards, standard rules, all uniques unlocked',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Real-Time',
      game_duration: '20 minutes (10m per player)',
      allow_undo: false,
      players_registered: 14,
      players_max: 32,
      players_min_required: 4,
      status: 'Open to registrations',
      xp_reward: 150,
      karma_required: '≥ 50%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990003',
    },
    {
      id: '990004',
      name: 'Re:Union Weekly — Frontier Swiss',
      series: 'Re:Union Community Cup',
      category: 'Recommended for you',
      start_datetime: formatParisDatetime(now, 5, '19:30'),
      tournament_format: 'Swiss System',
      deck_format: 'Frontier',
      deck_format_detail: '40-60 cards, Frontier allowlist',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Real-Time',
      game_duration: '25 minutes (12m per player)',
      allow_undo: true,
      players_registered: 27,
      players_max: 64,
      players_min_required: 8,
      status: 'Open to registrations',
      xp_reward: 300,
      karma_required: '≥ 50%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990004',
    },
    {
      id: '990005',
      name: 'IGC Singleton Championship',
      series: 'InvictaGC Championships',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 7, '18:00'),
      tournament_format: 'Groups Stage (Swiss → Single Elimination)',
      deck_format: 'Singleton No Unique',
      deck_format_detail: '60-80 cards, Singleton rules without unique',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Turn-Based',
      game_duration: '1 week 3 days (5d per player)',
      allow_undo: false,
      players_registered: 36,
      players_max: 80,
      players_min_required: 8,
      status: 'Open to registrations',
      xp_reward: 500,
      karma_required: '≥ 75%',
      level_required: '≥ Average',
      url: 'https://boardgamearena.com/tournament?id=990005',
    },
    {
      id: '990006',
      name: 'Sandbox Chaos — Full Table',
      series: 'Playground Championship',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 9, '20:00'),
      tournament_format: 'Round Robin',
      deck_format: 'Sandbox',
      deck_format_detail: '4-100 cards, all cards available, no faction or rarity restrictions',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Turn-Based',
      game_duration: '1 week (3d 12h per player)',
      allow_undo: 'player preference',
      players_registered: 16,
      players_max: 16,
      players_min_required: 4,
      status: 'Full',
      xp_reward: 100,
      karma_required: '≥ 50%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990006',
    },
    {
      id: '990007',
      name: 'Frontier Cup — En cours (Round 2)',
      series: 'SDU Frontier Open',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 0, '18:00'),
      tournament_format: 'Swiss System',
      deck_format: 'Frontier',
      deck_format_detail: '40-60 cards, Frontier allowlist',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Turn-Based',
      game_duration: '5 days (2d per player)',
      allow_undo: false,
      players_registered: 48,
      players_max: 64,
      players_min_required: 8,
      status: 'In progress',
      xp_reward: 300,
      karma_required: '≥ 50%',
      level_required: '≥ Average',
      url: 'https://boardgamearena.com/tournament?id=990007',
    },
    {
      id: '990008',
      name: 'NUC Starter Decks Evening',
      series: 'NUC Turn Based S5',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 14, '19:00'),
      tournament_format: 'Round Robin',
      deck_format: 'Standard No Unique',
      deck_format_detail: '40-60 cards, standard rules without unique',
      game_mode: 'Beginner - Starter Decks only',
      game_pace: 'Real-Time',
      game_duration: '30 minutes (15m per player)',
      allow_undo: true,
      players_registered: 12,
      players_max: 32,
      players_min_required: 4,
      status: 'Open to registrations',
      xp_reward: 150,
      karma_required: '≥ 50%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990008',
    },
    {
      id: '990009',
      name: 'Grand Prix d’Asgartha — All Uniques',
      series: 'Re:Union Community Cup',
      category: 'Recommended for you',
      start_datetime: formatParisDatetime(now, 18, '14:00'),
      tournament_format: 'Groups Stage (Swiss → Single Elimination)',
      deck_format: 'Standard All Uniques',
      deck_format_detail: '40-60 cards, standard rules, all uniques unlocked',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Real-Time',
      game_duration: '40 minutes (20m per player)',
      allow_undo: false,
      players_registered: 55,
      players_max: 128,
      players_min_required: 16,
      status: 'Open to registrations',
      xp_reward: 600,
      karma_required: '≥ 75%',
      level_required: '≥ Average',
      url: 'https://boardgamearena.com/tournament?id=990009',
    },
    {
      id: '990010',
      name: 'SDU Frontier Qualifier — Fin de saison',
      series: 'SDU Frontier Open',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 24, '20:30'),
      tournament_format: 'Single Elimination',
      deck_format: 'Frontier',
      deck_format_detail: '40-60 cards, Frontier allowlist',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Real-Time',
      game_duration: '25 minutes (12m per player)',
      allow_undo: false,
      players_registered: 22,
      players_max: 64,
      players_min_required: 8,
      status: 'Open to registrations',
      xp_reward: 350,
      karma_required: '≥ 50%',
      level_required: '≥ Average',
      url: 'https://boardgamearena.com/tournament?id=990010',
    },
    {
      id: '990011',
      name: 'InvictaGC Monthly NUC',
      series: 'InvictaGC Championships',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 30, '21:00'),
      tournament_format: 'Swiss System',
      deck_format: 'Standard No Unique',
      deck_format_detail: '40-60 cards, standard rules without unique',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Turn-Based',
      game_duration: '1 week (3d per player)',
      allow_undo: 'player preference',
      players_registered: 19,
      players_max: 80,
      players_min_required: 8,
      status: 'Planned',
      xp_reward: 300,
      karma_required: '≥ 75%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990011',
    },
    {
      id: '990012',
      name: 'Frontier Weekly — Clôture Saison en cours',
      series: 'Re:Union Community Cup',
      category: 'Recommended for you',
      start_datetime: formatParisDatetime(now, 39, '20:00'),
      tournament_format: 'Swiss System',
      deck_format: 'Frontier',
      deck_format_detail: '40-60 cards, Frontier allowlist',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Real-Time',
      game_duration: '25 minutes (12m per player)',
      allow_undo: false,
      players_registered: 10,
      players_max: 64,
      players_min_required: 8,
      status: 'Planned',
      xp_reward: 300,
      karma_required: '≥ 50%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990012',
    },
    {
      id: '990013',
      name: 'Frontier Kickoff — Prochaine Saison',
      series: 'SDU Frontier Open',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 48, '20:00'),
      tournament_format: 'Swiss System',
      deck_format: 'Frontier',
      deck_format_detail: '40-60 cards, Frontier allowlist',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Real-Time',
      game_duration: '30 minutes (15m per player)',
      allow_undo: false,
      players_registered: 8,
      players_max: 128,
      players_min_required: 8,
      status: 'Planned',
      xp_reward: 400,
      karma_required: '≥ 50%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990013',
    },
    {
      id: '990014',
      name: 'Frontier Masters — Prochaine Saison #2',
      series: 'NUC Frontier League',
      category: 'Filtered',
      start_datetime: formatParisDatetime(now, 55, '21:00'),
      tournament_format: 'Groups Stage (Swiss → Single Elimination)',
      deck_format: 'Frontier',
      deck_format_detail: '40-60 cards, Frontier allowlist',
      game_mode: 'Normal - Custom Decks & Starter Decks',
      game_pace: 'Turn-Based',
      game_duration: '5 days (2d per player)',
      allow_undo: 'player preference',
      players_registered: 6,
      players_max: 64,
      players_min_required: 8,
      status: 'Planned',
      xp_reward: 500,
      karma_required: '≥ 50%',
      level_required: null,
      url: 'https://boardgamearena.com/tournament?id=990014',
    },
  ];

  const seedIds = new Set(seedTournaments.map((t) => String(t.id)));
  const keptExisting = existingBga
    .filter((t) => t && !seedIds.has(String(t.id)))
    .map((t) =>
      existingSourceTz && existingSourceTz !== 'Europe/Paris' && !t.start_timezone
        ? { ...t, start_timezone: existingSourceTz }
        : t,
    );
  const mergedBga = [...keptExisting, ...seedTournaments];
  const payload = {
    scraped_at: todayYmd,
    datetime_timezone: 'Europe/Paris',
    source: 'https://boardgamearena.com/tournamentlist?status=future&game=1909',
    game: 'Altered',
    total: mergedBga.length,
    tournaments: mergedBga,
  };

  if (!dryRun) {
    fs.mkdirSync(path.dirname(bgaJsonPath), { recursive: true });
    const tmpPath = `${bgaJsonPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, bgaJsonPath);

    const nowUtc = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const sql = `
      INSERT INTO dev_site_settings (\`key\`, \`value\`) VALUES
        ('re_frontier_seasons', ${sqlStr(JSON.stringify(mergedSeasons))}),
        ('re_event_brands', ${sqlStr(JSON.stringify(mergedBrands))}),
        ('re_frontier_logo_file', ${sqlStr(frontierLogo)}),
        ('re_bga_json_uploaded_at', ${sqlStr(nowUtc)})
      ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`);
    `;
    execMariaDb(websiteDb, sql);
  }

  console.log(
    `  -> Frontier seasons: ${mergedSeasons.length}, Event brands: ${mergedBrands.length}, BGA tournaments: ${mergedBga.length} (${seedTournaments.length} seeded)`,
  );
}

// ---------------------------------------------------------------------------
// Module 2: Website MariaDB CMS + Features
// ---------------------------------------------------------------------------

async function seedWebsite({ websiteDb, dryRun }) {
  console.log('\n[website] Seeding MariaDB CMS, features, votes, creatures & favorites...');
  if (!websiteDb) {
    console.log('  [skip] altered-website-db container not running.');
    return;
  }

  const now = new Date();
  const opensAt = `${formatParisYmd(now, -7)} 12:00:00`;
  const closesAt = `${formatParisYmd(now, 30)} 23:59:59`;

  if (!dryRun) {
    // 1. Ensure alice (Admin group 1) & bob (Users group 3) exist in dev_users
    execMariaDb(
      websiteDb,
      `
      INSERT INTO dev_users (kc_sub, email, username, is_admin, group_id)
      VALUES (${sqlStr(TEST_USERS.alice.sub)}, ${sqlStr(TEST_USERS.alice.email)}, 'alice', 1, 1)
      ON DUPLICATE KEY UPDATE
        email = COALESCE(email, VALUES(email)),
        username = COALESCE(username, VALUES(username)),
        is_admin = 1,
        group_id = 1;

      INSERT INTO dev_users (kc_sub, email, username, is_admin, group_id)
      VALUES (${sqlStr(TEST_USERS.bob.sub)}, ${sqlStr(TEST_USERS.bob.email)}, 'bob', 0, 3)
      ON DUPLICATE KEY UPDATE
        email = COALESCE(email, VALUES(email)),
        username = COALESCE(username, VALUES(username)),
        group_id = COALESCE(group_id, 3);
      `,
    );
  }

  const users = queryMariaDbRows(
    websiteDb,
    `SELECT id, kc_sub FROM dev_users WHERE kc_sub IN (${sqlStr(TEST_USERS.alice.sub)}, ${sqlStr(TEST_USERS.bob.sub)});`,
  );
  const userIdsBySub = Object.fromEntries(users.map((u) => [u.kc_sub, Number(u.id)]));
  const aliceId = userIdsBySub[TEST_USERS.alice.sub];
  const bobId = userIdsBySub[TEST_USERS.bob.sub];

  // 2. Deck Contest Vote window (dev_site_settings; legacy plugin_dcv_settings retired by migration_012) + sample votes
  const dcvDecks = queryMariaDbRows(
    websiteDb,
    'SELECT id FROM dev_plugin_dcv_decks WHERE active = 1 ORDER BY position ASC, id ASC;',
  );
  const plannedBobVotes = dcvDecks.slice(0, 12);
  const plannedAliceVotes = dcvDecks.slice(0, 6);
  let dcvVoteInserts = 0;
  if (dryRun) {
    dcvVoteInserts = plannedBobVotes.length + plannedAliceVotes.length;
  } else {
    execMariaDb(
      websiteDb,
      `
      INSERT INTO dev_site_settings (\`key\`, \`value\`) VALUES
        ('dcv_opens_at', ${sqlStr(opensAt)}),
        ('dcv_closes_at', ${sqlStr(closesAt)})
      ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`);
      `,
    );

    if (dcvDecks.length > 0 && bobId && aliceId) {
      const tiersPattern = [5, 4, 4, 3, 3, 3, 2, 2, 1, 5, 4, 2];
      const voteValues = [];
      plannedBobVotes.forEach((d, idx) => {
        const tier = tiersPattern[idx % tiersPattern.length];
        const frustrating = idx === 1 || idx === 4 || idx === 8 ? 1 : 0;
        voteValues.push(`(${bobId}, ${sqlStr(d.id)}, ${tier}, ${frustrating})`);
      });
      plannedAliceVotes.forEach((d, idx) => {
        const tier = [5, 4, 3, 3, 2, 4][idx];
        const frustrating = idx === 2 ? 1 : 0;
        voteValues.push(`(${aliceId}, ${sqlStr(d.id)}, ${tier}, ${frustrating})`);
      });
      if (voteValues.length > 0) {
        const resRows = queryMariaDbRows(
          websiteDb,
          `INSERT IGNORE INTO dev_plugin_dcv_votes (user_id, deck_id, tier, frustrating) VALUES ${voteValues.join(', ')};
           SELECT ROW_COUNT() AS inserted;`,
        );
        dcvVoteInserts = Number(resRows[0]?.inserted || 0);
      }
    }
  }

  // 3. Hidden Creatures (in addition to e2e)
  if (!dryRun) {
    execMariaDb(
      websiteDb,
      `
      INSERT INTO dev_plugin_hc_creatures (id, name_fr, name_en, image_normal, image_click) VALUES
        ('seed-marmo', 'Marmo Curieux', 'Curious Marmo', '', ''),
        ('seed-oddie', 'Oddball Malicieux', 'Mischievous Oddball', '', '')
      ON DUPLICATE KEY UPDATE name_fr = VALUES(name_fr), name_en = VALUES(name_en);

      INSERT INTO dev_plugin_hc_spots (id, creature_id, pages, rule, code) VALUES
        ('seed-home-load', 'seed-marmo', 'index home', 'load', 'DEV-MARMO-2026'),
        ('seed-news-scroll', 'seed-oddie', 'news', 'scroll-end', 'DEV-SCROLL-2026'),
        ('seed-projects-load', 'seed-marmo', 'projects', 'load', '')
      ON DUPLICATE KEY UPDATE creature_id = VALUES(creature_id), pages = VALUES(pages), rule = VALUES(rule), code = VALUES(code);
      `,
    );
    if (bobId) {
      execMariaDb(
        websiteDb,
        `INSERT IGNORE INTO dev_plugin_hc_finds (user_id, spot) VALUES (${bobId}, 'seed-home-load');`,
      );
    }
  }

  // 4. Announcements
  const existingAnnouncements = new Set(
    queryMariaDbRows(websiteDb, 'SELECT title_en FROM dev_announcements WHERE title_en IS NOT NULL;').map(
      (r) => r.title_en,
    ),
  );
  const announcements = [
    {
      title_en: '[Dev] Upcoming BGA & Frontier Tournaments',
      title_fr: '[Dev] Prochains tournois BGA & Saison Frontier',
      text_en: 'Test calendar data is loaded! Browse upcoming BGA events and Frontier seasons on the Events page.',
      text_fr: 'Les données de calendrier de test sont chargées ! Consultez les tournois BGA et saisons Frontier.',
      color: 'info',
      icon: 'calendar',
      link_url: '/pages/events',
      link_target: '_self',
      link_label_en: 'View Events',
      link_label_fr: 'Voir les évènements',
      is_active: 1,
      sort_order: 10,
    },
    {
      title_en: '[Dev] Community Deck Contest Vote Open',
      title_fr: '[Dev] Vote du Concours de Decks ouvert',
      text_en: 'Rank community starter decks in tiers S to D and flag frustrating matchups.',
      text_fr: 'Classez les decks de la communauté de S à D et signalez les decks frustrants.',
      color: 'warning',
      icon: 'trophy',
      link_url: '/pages/vote',
      link_target: '_self',
      link_label_en: 'Vote now',
      link_label_fr: 'Voter',
      is_active: 1,
      sort_order: 20,
    },
    {
      title_en: '[Dev] Inactive Maintenance Preview Banner',
      title_fr: '[Dev] Bannière de test désactivée',
      text_en: 'Disabled sample announcement to test toggling active state from the Admin panel.',
      text_fr: 'Annonce de test désactivée pour tester l’activation depuis l’administration.',
      color: 'success',
      icon: 'wrench',
      link_url: '/pages/news',
      link_target: '_self',
      link_label_en: 'News',
      link_label_fr: 'Actualités',
      is_active: 0,
      sort_order: 30,
    },
  ].filter((a) => !existingAnnouncements.has(a.title_en));

  if (!dryRun && announcements.length > 0) {
    const vals = announcements
      .map(
        (a) =>
          `(${sqlStr(a.title_en)}, ${sqlStr(a.title_fr)}, ${sqlStr(a.text_en)}, ${sqlStr(a.text_fr)}, ${sqlStr(a.color)}, ${sqlStr(a.icon)}, ${sqlStr(a.link_url)}, ${sqlStr(a.link_target)}, ${sqlStr(a.link_label_en)}, ${sqlStr(a.link_label_fr)}, ${a.is_active}, ${a.sort_order})`,
      )
      .join(', ');
    execMariaDb(
      websiteDb,
      `INSERT INTO dev_announcements (title_en, title_fr, text_en, text_fr, color, icon, link_url, link_target, link_label_en, link_label_fr, is_active, sort_order) VALUES ${vals};`,
    );
  }

  // 5. Project Categories + Projects
  if (!dryRun) {
    execMariaDb(
      websiteDb,
      `
      INSERT INTO dev_project_categories (name_en, name_fr, slug, is_hidden, sort_order) VALUES
        ('Tools & Utilities', 'Outils & Utilitaires', 'seed-tools', 0, 10),
        ('Content & Guides', 'Contenus & Guides', 'seed-content', 0, 20),
        ('Community Events', 'Évènements Communauté', 'seed-community', 0, 30)
      ON DUPLICATE KEY UPDATE name_en = VALUES(name_en), name_fr = VALUES(name_fr), sort_order = VALUES(sort_order);
      `,
    );
  }
  const catRows = queryMariaDbRows(
    websiteDb,
    "SELECT id, slug FROM dev_project_categories WHERE slug IN ('seed-tools','seed-content','seed-community');",
  );
  const catBySlug = Object.fromEntries(catRows.map((r) => [r.slug, Number(r.id)]));

  const existingProjects = new Set(
    queryMariaDbRows(websiteDb, 'SELECT title FROM dev_projects;').map((r) => r.title),
  );
  const seedProjects = [
    {
      cat: 'seed-tools',
      title: 'Altered Deckstats Analyzer',
      description: 'Statistiques de courbe de mana, probabilités de main de départ et export TTS.',
      url: 'https://altered.re/pages/decks',
      submitted_by: 'alice',
      source: 'admin',
      is_approved: 1,
      is_visible: 1,
      sort_order: 10,
    },
    {
      cat: 'seed-tools',
      title: 'Asgartha Uniques Explorer',
      description: 'Moteur de recherche rapide pour explorer les effets des cartes Uniques.',
      url: 'http://localhost:8004',
      submitted_by: 'alice',
      source: 'admin',
      is_approved: 1,
      is_visible: 1,
      sort_order: 20,
    },
    {
      cat: 'seed-content',
      title: 'Guide du format Frontier (FR/EN)',
      description: 'Présentation complète du format Frontier, rotation et archétypes populaires.',
      url: 'https://altered.re/pages/formats',
      submitted_by: 'bob',
      source: 'user',
      is_approved: 1,
      is_visible: 1,
      sort_order: 30,
    },
    {
      cat: 'seed-community',
      title: 'Tournoi Hebdo Lyon — En attente de validation',
      description: 'Soumission utilisateur de test pour vérifier la file de modération dans /admin/projects.',
      url: 'https://altered-tournament-tools.com',
      submitted_by: 'bob',
      source: 'user',
      is_approved: 0,
      is_visible: 1,
      sort_order: 40,
    },
    {
      cat: 'seed-tools',
      title: '[Archivé] Ancien calculateur masqué',
      description: 'Projet masqué (is_visible = 0) pour tester les filtres admin.',
      url: 'https://altered.re',
      submitted_by: 'alice',
      source: 'admin',
      is_approved: 1,
      is_visible: 0,
      sort_order: 50,
    },
  ].filter((p) => !existingProjects.has(p.title));

  if (!dryRun && seedProjects.length > 0) {
    const vals = seedProjects
      .map(
        (p) =>
          `(${catBySlug[p.cat] ?? 'NULL'}, ${sqlStr(p.title)}, ${sqlStr(p.description)}, ${sqlStr(p.url)}, NULL, ${sqlStr(p.submitted_by)}, ${sqlStr(p.source)}, ${p.is_approved}, ${p.is_visible}, ${p.sort_order})`,
      )
      .join(', ');
    execMariaDb(
      websiteDb,
      `INSERT INTO dev_projects (category_id, title, description, url, image, submitted_by, source, is_approved, is_visible, sort_order) VALUES ${vals};`,
    );
  }

  // 6. Community Builders
  const existingBuilders = new Set(
    queryMariaDbRows(websiteDb, 'SELECT title FROM dev_community_builders;').map((r) => r.title),
  );
  const seedBuilders = [
    {
      title: 'Altered Re:Builder',
      desc_en: 'Integrated community deckbuilder with alt-art & ownership support.',
      desc_fr: 'Deckbuilder communautaire intégré avec gestion des alt-arts et de la collection.',
      url: '/pages/decks/new',
      deckbuilder_url: '/pages/decks/new',
      deckbuilder_enabled: 1,
      sort_order: 10,
    },
    {
      title: 'ExAltered Deck Studio',
      desc_en: 'Fast web deckbuilding companion and probability calculator.',
      desc_fr: 'Outil web rapide de construction de decks et calcul de probabilités.',
      url: 'https://exaltered.example.test',
      deckbuilder_url: 'https://exaltered.example.test/builder',
      deckbuilder_enabled: 1,
      sort_order: 20,
    },
    {
      title: 'Asgartha Compendium',
      desc_en: 'Lore encyclopedia, card gallery and tournament archive.',
      desc_fr: 'Encyclopédie du lore, galerie de cartes et archives de tournois.',
      url: 'https://compendium.example.test',
      deckbuilder_url: null,
      deckbuilder_enabled: 0,
      sort_order: 30,
    },
  ].filter((b) => !existingBuilders.has(b.title));

  if (!dryRun && seedBuilders.length > 0) {
    const vals = seedBuilders
      .map(
        (b) =>
          `(${sqlStr(b.title)}, ${sqlStr(b.desc_en)}, ${sqlStr(b.desc_fr)}, NULL, ${sqlStr(b.url)}, ${sqlStr(b.deckbuilder_url)}, NULL, ${b.deckbuilder_enabled}, 1, ${b.sort_order})`,
      )
      .join(', ');
    execMariaDb(
      websiteDb,
      `INSERT INTO dev_community_builders (title, desc_en, desc_fr, image, url, deckbuilder_url, deckbuilder_logo, deckbuilder_enabled, is_visible, sort_order) VALUES ${vals};`,
    );
  }

  // 7. RSS Feeds & Cache
  const newsCatRows = queryMariaDbRows(websiteDb, 'SELECT id, slug FROM dev_news_categories ORDER BY id ASC;');
  const firstCatId = newsCatRows[0] ? Number(newsCatRows[0].id) : null;
  const secondCatRow =
    newsCatRows.find((r) => r.slug === 'lore') ?? newsCatRows[1] ?? newsCatRows[0] ?? null;
  const secondCatId = secondCatRow ? Number(secondCatRow.id) : firstCatId;

  const existingFeeds = new Set(
    queryMariaDbRows(websiteDb, 'SELECT name FROM dev_rss_feeds;').map((r) => r.name),
  );
  const allSeedFeeds = [
    {
      name: 'Altered Re:Union Dev Feed',
      url: 'https://altered.re/pages/rss?lang=en',
      url_fr: 'https://altered.re/pages/rss?lang=fr',
      category_id: firstCatId,
      refresh_minutes: 60,
      sort_order: 10,
    },
    {
      // Synthetic unresolvable .example.test domain: use max SMALLINT UNSIGNED refresh interval
      // (~45 days) so spaReplyAndRefreshRss() never loops on repeated 10s DNS timeouts after 1 h.
      name: 'Competitive Meta Digest',
      url: 'https://meta.altered.example.test/feed.xml',
      url_fr: 'https://meta.altered.example.test/feed-fr.xml',
      category_id: secondCatId,
      refresh_minutes: 65535,
      sort_order: 20,
    },
  ];
  const seedFeeds = allSeedFeeds.filter((f) => !existingFeeds.has(f.name));

  if (!dryRun) {
    if (seedFeeds.length > 0) {
      const vals = seedFeeds
        .map(
          (f) =>
            `(${sqlStr(f.name)}, ${sqlStr(f.url)}, ${sqlStr(f.url_fr)}, ${f.category_id ?? 'NULL'}, ${f.refresh_minutes}, 1, ${f.sort_order}, NOW())`,
        )
        .join(', ');
      execMariaDb(
        websiteDb,
        `INSERT INTO dev_rss_feeds (name, url, url_fr, category_id, refresh_minutes, is_visible, sort_order, last_fetched_at) VALUES ${vals};`,
      );
    }
    // Keep already-seeded feeds repaired (migrate old /rss.php URL & bump dummy refresh interval) and fresh.
    execMariaDb(
      websiteDb,
      `
      UPDATE dev_rss_feeds
      SET url = 'https://altered.re/pages/rss?lang=en',
          url_fr = 'https://altered.re/pages/rss?lang=fr',
          last_fetched_at = NOW()
      WHERE name = 'Altered Re:Union Dev Feed'
        AND url IN ('https://altered.re/rss.php?lang=en', 'https://altered.re/pages/rss?lang=en');

      UPDATE dev_rss_feeds
      SET refresh_minutes = 65535,
          last_fetched_at = NOW()
      WHERE name = 'Competitive Meta Digest'
        AND url = 'https://meta.altered.example.test/feed.xml';
      `,
    );
  }

  const allFeedRows = queryMariaDbRows(websiteDb, 'SELECT id, name FROM dev_rss_feeds;');
  const feedIdByName = Object.fromEntries(allFeedRows.map((r) => [r.name, Number(r.id)]));
  const feed1Id = feedIdByName['Altered Re:Union Dev Feed'];
  const feed2Id = feedIdByName['Competitive Meta Digest'];

  if (!dryRun && (feed1Id || feed2Id)) {
    const rssItems = [
      ...(feed1Id
        ? [
            {
              feed_id: feed1Id,
              lang: 'fr',
              guid: 'seed-rss-1-fr',
              title: 'Mise à jour de l’environnement de test Altered Re:Union',
              link: 'https://altered.re/pages/news',
              description: 'Article RSS de test en français pour vérifier l’affichage des flux externes.',
              daysAgo: -1,
            },
            {
              feed_id: feed1Id,
              lang: 'en',
              guid: 'seed-rss-1-en',
              title: 'Altered Re:Union Dev Environment Update',
              link: 'https://altered.re/pages/news',
              description: 'Sample English RSS item to verify external feed caching and rendering.',
              daysAgo: -1,
            },
          ]
        : []),
      ...(feed2Id
        ? [
            {
              feed_id: feed2Id,
              lang: 'fr',
              guid: 'seed-rss-2-fr',
              title: 'Analyse Meta Frontier — Top 8 de la semaine',
              link: 'https://altered.re/pages/decks',
              description: 'Récapitulatif des meilleurs decks Axiom, Lyra et Bravos du moment.',
              daysAgo: -3,
            },
            {
              feed_id: feed2Id,
              lang: 'en',
              guid: 'seed-rss-2-en',
              title: 'Frontier Meta Breakdown — Weekly Top 8',
              link: 'https://altered.re/pages/decks',
              description: 'Weekly snapshot of top Axiom, Lyra and Bravos decks in Frontier.',
              daysAgo: -3,
            },
          ]
        : []),
    ];
    const rssVals = rssItems
      .map((item) => {
        const hash = createHash('md5').update(item.guid).digest('hex');
        const pubAt = `${formatParisYmd(now, item.daysAgo)} 10:00:00`;
        return `(${item.feed_id}, ${sqlStr(item.lang)}, ${sqlStr(item.guid)}, ${sqlStr(hash)}, ${sqlStr(item.title)}, ${sqlStr(item.link)}, ${sqlStr(item.description)}, NULL, ${sqlStr(pubAt)})`;
      })
      .join(', ');
    execMariaDb(
      websiteDb,
      `INSERT IGNORE INTO dev_rss_cache (feed_id, lang, guid, guid_hash, title, link, description, image, published_at) VALUES ${rssVals};`,
    );
  }

  // 8. Newsletter subscribers
  if (!dryRun) {
    execMariaDb(
      websiteDb,
      `INSERT IGNORE INTO dev_newsletter_sub (email) VALUES
        ('alice@example.test'),
        ('bob@example.test'),
        ('fan.axiom@example.test'),
        ('fan.lyra@example.test');`,
    );
  }

  // 9. News: 1 pinned published + 1 draft
  const existingNewsSlugs = new Set(
    queryMariaDbRows(websiteDb, 'SELECT slug FROM dev_news WHERE slug IS NOT NULL;').map((r) => r.slug),
  );
  const seedNews = [
    {
      slug: 'dev-seed-pinned-news',
      category_id: firstCatId,
      title_en: '[Dev Seed] Welcome to the Local Altered Stack',
      title_fr: '[Dev Seed] Bienvenue sur l’environnement de test Altered',
      excerpt_en: 'Pinned test article covering local decks, collection, ownership, events and votes.',
      excerpt_fr: 'Article épinglé de test pour vérifier les decks, la collection, l’ownership, les évènements et les votes.',
      content_en: '<p>This pinned article was created by <code>seed-test-data.mjs</code> so you can test pinned news display, bilingual switching and article details.</p>',
      content_fr: '<p>Cet article épinglé a été créé par <code>seed-test-data.mjs</code> pour tester l’affichage des actualités épinglées et le mode bilingue.</p>',
      authors: 'Alice Tester',
      translators: 'Bob Tester',
      published_at: `${formatParisYmd(now, -1)} 09:00:00`,
      is_published: 1,
      is_pinned: 1,
    },
    {
      slug: 'dev-seed-draft-news',
      category_id: secondCatId,
      title_en: '[Dev Seed] Unpublished Draft Article',
      title_fr: '[Dev Seed] Brouillon d’article non publié',
      excerpt_en: 'Draft article visible in /admin/news for preview and publish testing.',
      excerpt_fr: 'Brouillon visible dans /admin/news pour tester la prévisualisation et la publication.',
      content_en: '<p>Draft content ready for editorial review.</p>',
      content_fr: '<p>Contenu brouillon prêt pour relecture dans l’interface admin.</p>',
      authors: 'Alice Tester',
      translators: '',
      published_at: null,
      is_published: 0,
      is_pinned: 0,
    },
  ].filter((n) => !existingNewsSlugs.has(n.slug));

  if (!dryRun && seedNews.length > 0) {
    const vals = seedNews
      .map(
        (n) =>
          `(${n.category_id ?? 'NULL'}, ${sqlStr(n.slug)}, ${sqlStr(n.title_en)}, ${sqlStr(n.title_fr)}, ${sqlStr(n.content_en)}, ${sqlStr(n.content_fr)}, ${sqlStr(n.excerpt_en)}, ${sqlStr(n.excerpt_fr)}, NULL, NULL, ${sqlStr(n.authors)}, ${sqlStr(n.translators)}, ${sqlStr(n.published_at)}, ${n.is_published}, ${n.is_pinned})`,
      )
      .join(', ');
    execMariaDb(
      websiteDb,
      `INSERT INTO dev_news (category_id, slug, title_en, title_fr, content_en, content_fr, excerpt_en, excerpt_fr, image, youtube_url, authors, translators, published_at, is_published, is_pinned) VALUES ${vals};`,
    );
  }

  // 10. Card Favorites (dev_plugin_cac_favorites)
  // Store full rarity.reference strings ('COMMON'/'RARE'/'EXALTED'/'UNIQUE') and actual card
  // faction codes (R2 cards are out-of-faction rares) so SQL filtering matches the SPA & search API.
  if (!dryRun && aliceId && bobId) {
    const favCards = [
      ['ALT_CORE_B_AX_01_C', 'AX', 'COMMON', 'CORE'],
      ['ALT_CORE_B_AX_09_C', 'AX', 'COMMON', 'CORE'],
      ['ALT_ALIZE_B_AX_35_C', 'AX', 'COMMON', 'ALIZE'],
      ['ALT_BISE_B_AX_56_C', 'AX', 'COMMON', 'BISE'],
      ['ALT_CORE_B_BR_01_C', 'BR', 'COMMON', 'CORE'],
      ['ALT_CORE_B_BR_07_R1', 'BR', 'RARE', 'CORE'],
      ['ALT_CORE_B_LY_03_C', 'LY', 'COMMON', 'CORE'],
      ['ALT_EOLE_B_LY_113_R1', 'LY', 'RARE', 'EOLE'],
      ['ALT_CORE_B_MU_01_C', 'MU', 'COMMON', 'CORE'],
      ['ALT_CORE_B_MU_16_R2', 'LY', 'RARE', 'CORE'], // out-of-faction Lyra rare
      ['ALT_CORE_B_OR_01_C', 'OR', 'COMMON', 'CORE'],
      ['ALT_CORE_B_YZ_01_C', 'YZ', 'COMMON', 'CORE'],
    ];
    const favValues = [];
    for (const [ref, faction, rarity, set] of favCards) {
      favValues.push(`(${bobId}, ${sqlStr(ref)}, ${sqlStr(faction)}, ${sqlStr(rarity)}, ${sqlStr(set)})`);
    }
    for (const [ref, faction, rarity, set] of favCards.slice(0, 6)) {
      favValues.push(`(${aliceId}, ${sqlStr(ref)}, ${sqlStr(faction)}, ${sqlStr(rarity)}, ${sqlStr(set)})`);
    }
    execMariaDb(
      websiteDb,
      `INSERT INTO dev_plugin_cac_favorites (user_id, card_ref, faction, rarity, card_set)
       VALUES ${favValues.join(', ')}
       ON DUPLICATE KEY UPDATE
         faction = VALUES(faction),
         rarity = VALUES(rarity),
         card_set = VALUES(card_set);`,
    );
  }

  const dcvVoteLabel = dryRun ? `up to ${dcvVoteInserts} (dry-run)` : `${dcvVoteInserts}`;
  console.log(
    `  -> Users(alice=${aliceId ?? '(new)'}, bob=${bobId ?? '(new)'}), DCV votes seeded=${dcvVoteLabel}, Announcements+${announcements.length}, Projects+${seedProjects.length}, Builders+${seedBuilders.length}, Feeds+${seedFeeds.length}, News+${seedNews.length}`,
  );
}

// ---------------------------------------------------------------------------
// Module 3: Decks API (http://localhost:8001 + altered_deck -> DeckApi sync)
// ---------------------------------------------------------------------------

function buildDeckFixtures(websiteRepo) {
  const communityDecksPath = path.join(websiteRepo, 'docker', 'stack', 'community-decks.json');
  let communityDecks = [];
  if (fs.existsSync(communityDecksPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(communityDecksPath, 'utf8'));
      if (Array.isArray(parsed)) {
        communityDecks = parsed;
      } else {
        console.warn(`  [warn] ${communityDecksPath} is not a JSON array; skipping community deck fixtures.`);
      }
    } catch (err) {
      console.warn(`  [warn] Could not parse ${communityDecksPath} (${err.message}); skipping community deck fixtures.`);
    }
  } else {
    console.warn(`  [warn] ${communityDecksPath} not found; skipping 8 community deck fixtures.`);
  }

  const pickCommunity = (namePrefix) =>
    communityDecks.find((d) => typeof d?.name === 'string' && d.name.startsWith(namePrefix));

  // Build 40-card Axiom Standard deck featuring cards alice owns alt-arts for
  const standardAxiomCards = [
    { cardReference: 'ALT_CORE_B_AX_01_C', quantity: 1 }, // Sierra & Oddball
    { cardReference: 'ALT_ALIZE_B_AX_35_C', quantity: 3 }, // Vaike (alice has 2 alt arts)
    { cardReference: 'ALT_BISE_B_AX_56_C', quantity: 3 }, // Icare (alice has 3 alt arts)
    { cardReference: 'ALT_CORE_B_AX_09_C', quantity: 3 }, // Fée Clochette
    { cardReference: 'ALT_EOLE_B_AX_106_C', quantity: 3 }, // Salamandre Furtive
    { cardReference: 'ALT_CORE_B_AX_04_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_05_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_06_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_07_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_08_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_10_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_11_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_12_C', quantity: 3 },
    { cardReference: 'ALT_CORE_B_AX_13_C', quantity: 3 },
  ]; // 1 hero + 39 cards = 40 total

  // Build 61-card Singleton NUC Axiom deck (52 CORE C/R1 skipping suspended #17 + 8 AX-faction CORE R2 = 60 non-hero)
  const singletonNucAxCards = [{ cardReference: 'ALT_CORE_B_AX_01_C', quantity: 1 }];
  for (let n = 4; n <= 30; n++) {
    if (n === 17) continue; // Dr Frankenstein is suspended
    const num = String(n).padStart(2, '0');
    singletonNucAxCards.push({ cardReference: `ALT_CORE_B_AX_${num}_C`, quantity: 1 });
    singletonNucAxCards.push({ cardReference: `ALT_CORE_B_AX_${num}_R1`, quantity: 1 });
  }
  for (const r2 of [
    'ALT_CORE_B_BR_07_R2',
    'ALT_CORE_B_BR_14_R2',
    'ALT_CORE_B_BR_15_R2',
    'ALT_CORE_B_LY_04_R2',
    'ALT_CORE_B_LY_10_R2',
    'ALT_CORE_B_MU_07_R2',
    'ALT_CORE_B_MU_11_R2',
    'ALT_CORE_B_MU_12_R2',
  ]) {
    singletonNucAxCards.push({ cardReference: r2, quantity: 1 });
  }

  // Singleton Lyra (1 hero + 50 CORE LY C/R1 skipping suspended #29 + 10 LY-faction CORE R2 = 60 non-hero)
  const singletonLyCards = [{ cardReference: 'ALT_CORE_B_LY_01_C', quantity: 1 }];
  for (let n = 4; n <= 28; n++) {
    const num = String(n).padStart(2, '0');
    singletonLyCards.push({ cardReference: `ALT_CORE_B_LY_${num}_C`, quantity: 1 });
    singletonLyCards.push({ cardReference: `ALT_CORE_B_LY_${num}_R1`, quantity: 1 });
  }
  for (const r2 of [
    'ALT_CORE_B_AX_09_R2',
    'ALT_CORE_B_AX_20_R2',
    'ALT_CORE_B_BR_08_R2',
    'ALT_CORE_B_BR_13_R2',
    'ALT_CORE_B_BR_19_R2',
    'ALT_CORE_B_BR_22_R2',
    'ALT_CORE_B_BR_23_R2',
    'ALT_CORE_B_MU_09_R2',
    'ALT_CORE_B_MU_10_R2',
    'ALT_CORE_B_OR_04_R2',
  ]) {
    singletonLyCards.push({ cardReference: r2, quantity: 1 });
  }

  // Standard Bravos commons + rares (39 non-hero cards, distinct names, skipping suspended #06)
  const standardBrCards = [{ cardReference: 'ALT_CORE_B_BR_01_C', quantity: 1 }];
  for (const n of [4, 5, 7, 8, 9, 10, 11, 12]) {
    standardBrCards.push({ cardReference: `ALT_CORE_B_BR_${String(n).padStart(2, '0')}_C`, quantity: 3 });
  }
  for (const n of [13, 14, 15, 16, 17]) {
    standardBrCards.push({ cardReference: `ALT_CORE_B_BR_${String(n).padStart(2, '0')}_R1`, quantity: 3 });
  }

  // Sandbox Ordis (61 cards)
  const sandboxOrCards = [{ cardReference: 'ALT_CORE_B_OR_01_C', quantity: 1 }];
  for (let n = 4; n <= 13; n++) {
    sandboxOrCards.push({ cardReference: `ALT_CORE_B_OR_${String(n).padStart(2, '0')}_C`, quantity: 3 });
  }
  for (let n = 4; n <= 8; n++) {
    sandboxOrCards.push({ cardReference: `ALT_CORE_B_OR_${String(n).padStart(2, '0')}_R1`, quantity: 3 });
    sandboxOrCards.push({ cardReference: `ALT_CORE_B_OR_${String(n).padStart(2, '0')}_R2`, quantity: 3 });
  }

  const defs = [];
  const addCommunity = (alteredId, prefix, owner, description, viewCount) => {
    const c = pickCommunity(prefix);
    if (!c) {
      if (communityDecks.length > 0) {
        console.warn(`  [warn] Community deck fixture '${prefix}' not found in community-decks.json; skipping ${alteredId}.`);
      }
      return;
    }
    defs.push({
      alteredId,
      owner,
      name: `[Dev] ${c.name}`,
      format: c.format,
      isPublic: true,
      isDraft: false,
      description,
      deckCards: c.deckCards,
      viewCount,
    });
  };

  addCommunity(
    'dev-seed-frontier-ly',
    'Fen & Crowbar',
    'bob',
    '## Fen & Crowbar Frontier\nDeck tempo Lyra avec 3 Uniques légales en format **Frontier**.',
    142,
  );
  addCommunity(
    'dev-seed-frontier-yz',
    'Akesha & Taru',
    'alice',
    '## Akesha & Taru Frontier\nContrôle Yzmir orienté sorts et synergie mana.',
    187,
  );
  addCommunity(
    'dev-seed-nuc-ly',
    'Auraq & Kibble',
    'bob',
    '## Auraq & Kibble NUC\nListe **Standard No Unique** agressive.',
    95,
  );
  addCommunity(
    'dev-seed-frontier-br',
    'Sol & Halua',
    'bob',
    '## Sol & Halua Frontier\nListe agressive Bravos prête pour la communauté.',
    118,
  );
  addCommunity(
    'dev-seed-frontier-mu',
    'Turuun & Benih',
    'alice',
    '## Turuun & Benih Frontier\nBuild Muna mid-range orienté boosts.',
    76,
  );
  addCommunity(
    'dev-seed-frontier-or',
    'Sigismar & Wingspan',
    'bob',
    '## Sigismar & Wingspan Frontier\nGénération de jetons Ordis en format Frontier.',
    164,
  );
  addCommunity(
    'dev-seed-nuc-ax',
    'Isaree & Pebble',
    'alice',
    '## Isaree & Pebble NUC\nListe Axiom sans uniques orientée repères.',
    61,
  );
  addCommunity(
    'dev-seed-nuc-mu',
    'Kauri & Puff',
    'bob',
    '## Kauri & Puff NUC\nListe Muna No-Unique équilibrée.',
    53,
  );

  defs.push(
    {
      alteredId: 'dev-seed-std-ax-altart',
      owner: 'alice',
      name: '[Dev] Sierra & Oddball — Standard Alt-Art Showcase',
      format: 'standard',
      isPublic: true,
      isDraft: false,
      description:
        'Deck Standard Axiom contenant Vaike, Icare, Fée Clochette et Salamandre Furtive pour tester le sélecteur **Alt-Art** dans Re:Builder.',
      deckCards: standardAxiomCards,
      viewCount: 129,
    },
    {
      alteredId: 'dev-seed-std-br',
      owner: 'bob',
      name: '[Dev] Standard Bravos — Commons & Rares',
      format: 'standard',
      isPublic: true,
      isDraft: false,
      description: 'Deck Standard Bravos classique pour tester le filtre Standard.',
      deckCards: standardBrCards,
      viewCount: 84,
    },
    {
      alteredId: 'dev-seed-singleton-ly',
      owner: 'bob',
      name: '[Dev] Singleton Lyra — 1 par rareté',
      format: 'singleton',
      isPublic: true,
      isDraft: false,
      description: 'Deck légal en format **Singleton** (61 cartes, 1 exemplaire par rareté).',
      deckCards: singletonLyCards,
      viewCount: 47,
    },
    {
      alteredId: 'dev-seed-singleton-nuc-ax',
      owner: 'alice',
      name: '[Dev] Singleton NUC Axiom',
      format: 'singleton_nuc',
      isPublic: true,
      isDraft: false,
      description: 'Deck légal en format **Singleton No Unique** (61 cartes Axiom).',
      deckCards: singletonNucAxCards,
      viewCount: 38,
    },
    {
      alteredId: 'dev-seed-sandbox-or',
      owner: 'bob',
      name: '[Dev] Sandbox Ordis — Libre',
      format: 'sandbox',
      isPublic: true,
      isDraft: false,
      description: 'Deck **Sandbox** sans restriction pour tester les variantes libres.',
      deckCards: sandboxOrCards,
      viewCount: 29,
    },
    {
      alteredId: 'dev-seed-test-private',
      owner: 'alice',
      name: '[Dev] Deck de test privé (format Test)',
      format: 'test',
      isPublic: false,
      isDraft: false,
      description: 'Deck privé au format Test pour expérimentation.',
      deckCards: standardAxiomCards.slice(0, 6),
      viewCount: 0,
    },
    {
      alteredId: 'dev-seed-private-legal',
      owner: 'alice',
      name: '[Dev] Axiom Privé Légal',
      format: 'standard',
      isPublic: false,
      isDraft: false,
      description: 'Deck Standard privé et légal appartenant à alice.',
      deckCards: standardAxiomCards,
      viewCount: 0,
    },
    {
      alteredId: 'dev-seed-draft-wip',
      owner: 'alice',
      name: '[Dev] Brouillon en cours',
      format: 'standard',
      isPublic: false,
      isDraft: true,
      description: 'Brouillon incomplet (`isDraft: true`) en cours de construction.',
      deckCards: standardAxiomCards.slice(0, 5),
      viewCount: 0,
    },
    {
      alteredId: 'dev-seed-invalid-standard',
      owner: 'alice',
      name: '[Dev] Deck Invalide (test erreurs)',
      format: 'standard',
      isPublic: false,
      isDraft: false,
      description: 'Deck volontairement invalide (trop court + faction mixte) pour tester l’affichage des erreurs.',
      deckCards: [
        { cardReference: 'ALT_CORE_B_AX_01_C', quantity: 1 },
        { cardReference: 'ALT_CORE_B_AX_04_C', quantity: 3 },
        { cardReference: 'ALT_CORE_B_BR_04_C', quantity: 3 },
      ],
      viewCount: 0,
    },
  );

  return defs;
}

function syncLegacyDecksToDeckApi({ deckApi, dryRun }) {
  if (!deckApi) {
    console.log('  [info] altered-deckapi container not running; skipping DeckApi import-legacy sync.');
    return;
  }
  if (dryRun) {
    console.log('  -> [dry-run] Would run DeckApi import-legacy to sync decks, upvotes & views into DeckApi.');
    return;
  }
  console.log('  -> Syncing decks from altered-decks-pg into DeckApi (import-legacy)...');
  const sourceConn = `Host=altered-decks-pg;Database=altered_deck;Username=postgres;Password=${npgsqlConnValue(PG_PASSWORD)}`;
  const res = spawnSync(
    'docker',
    ['exec', deckApi, 'dotnet', '/app/DeckApi.dll', 'import-legacy', '--source', sourceConn],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) {
    const detail = res.stderr || res.error?.message || '';
    throw new Error(`DeckApi import-legacy failed (exit ${res.status}):\n${detail}\n${res.stdout || ''}`);
  }
  const summaryLine = (res.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(-1)[0];
  if (summaryLine) console.log(`  -> DeckApi sync: ${summaryLine}`);
}

async function seedDecks({ decksPg, deckApi, websiteRepo, dryRun }) {
  console.log('\n[decks] Seeding community & personal decks across all formats...');
  if (!decksPg) {
    const hint = deckApi
      ? ' (enable Services:decks:Enabled to seed via altered-decks-api and sync into DeckApi)'
      : '';
    console.log(`  [skip] altered-decks-pg container not running${hint}.`);
    return;
  }

  let aliceToken;
  let bobToken;
  try {
    aliceToken = await getDevToken(DECKS_API_URL, TEST_USERS.alice);
    bobToken = await getDevToken(DECKS_API_URL, TEST_USERS.bob);
  } catch (err) {
    console.log(`  [skip] altered-decks-api unreachable (${err.message})`);
    return;
  }
  const tokens = { alice: aliceToken, bob: bobToken };

  const existingRows = queryPostgresRows(
    decksPg,
    'altered_deck',
    "SELECT altered_id, id::text FROM deck WHERE altered_id LIKE 'dev-seed-%';",
  );
  const deckIdByAlteredId = Object.fromEntries(existingRows.map(([aid, id]) => [aid, id]));

  const defs = buildDeckFixtures(websiteRepo);
  const defAlteredIds = new Set(defs.map((d) => d.alteredId));
  let created = 0;

  for (const def of defs) {
    if (deckIdByAlteredId[def.alteredId]) continue;
    if (dryRun) {
      created++;
      continue;
    }

    const res = await httpJson(`${DECKS_API_URL}/api/decks?locale=fr`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens[def.owner]}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        name: def.name,
        description: def.description,
        format: def.format,
        isPublic: def.isPublic,
        isDraft: def.isDraft,
        alteredId: def.alteredId,
        deckCards: def.deckCards,
      }),
    });

    if (!res.ok || !res.json?.id) {
      throw new Error(`POST /api/decks failed for ${def.alteredId}: HTTP ${res.status} ${res.text}`);
    }
    deckIdByAlteredId[def.alteredId] = res.json.id;
    created++;
    if (def.alteredId !== 'dev-seed-invalid-standard' && !def.isDraft && def.format !== 'test' && !res.json.legal) {
      console.warn(`  [warn] ${def.alteredId} created but legal=false:`, res.json.formatErrors);
    }
  }

  // Upvotes (idempotent: check deck_upvote before toggling)
  const upvotePairs = [
    ['alice', 'dev-seed-frontier-ly'],
    ['alice', 'dev-seed-nuc-ly'],
    ['alice', 'dev-seed-frontier-br'],
    ['alice', 'dev-seed-frontier-or'],
    ['bob', 'dev-seed-frontier-yz'],
    ['bob', 'dev-seed-frontier-mu'],
    ['bob', 'dev-seed-std-ax-altart'],
    ['bob', 'dev-seed-singleton-nuc-ax'],
  ];

  const existingUpvotesRows = queryPostgresRows(
    decksPg,
    'altered_deck',
    `SELECT d.altered_id || ':' || u.keycloak_id
     FROM deck_upvote du
     JOIN deck d ON d.id = du.deck_id
     JOIN "user" u ON u.id = du.user_id
     WHERE d.altered_id LIKE 'dev-seed-%';`,
  );
  const existingUpvotes = new Set(existingUpvotesRows.map((r) => r[0]));

  let upvotesAdded = 0;
  for (const [voter, alteredId] of upvotePairs) {
    const deckId = deckIdByAlteredId[alteredId];
    if (!deckId && !(dryRun && defAlteredIds.has(alteredId))) continue;
    const key = `${alteredId}:${TEST_USERS[voter].sub}`;
    if (existingUpvotes.has(key)) continue;
    if (!dryRun) {
      const res = await httpJson(`${DECKS_API_URL}/api/decks/${encodeURIComponent(deckId)}/upvote`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokens[voter]}`,
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        throw new Error(`Upvote failed for ${alteredId} by ${voter}: HTTP ${res.status} ${res.text}`);
      }
    }
    upvotesAdded++;
  }

  // View counts (only set when view_count = 0 so real increments aren't overwritten; bump
  // updated_at so DeckApi's import-legacy picks up the change on previously imported decks).
  if (!dryRun) {
    const viewUpdates = defs
      .filter((d) => d.viewCount > 0 && deckIdByAlteredId[d.alteredId])
      .map(
        (d) =>
          `UPDATE deck SET view_count = ${d.viewCount}, updated_at = NOW() AT TIME ZONE 'UTC' WHERE altered_id = ${pgStr(d.alteredId)} AND view_count = 0;`,
      );
    if (viewUpdates.length > 0) {
      execPostgres(decksPg, 'altered_deck', viewUpdates.join('\n'));
    }
  }

  syncLegacyDecksToDeckApi({ deckApi, dryRun });

  console.log(
    `  -> Decks created: ${created}${dryRun ? ' (dry-run)' : ''} (existing tracked: ${Object.keys(deckIdByAlteredId).length}), Upvotes added: ${upvotesAdded}`,
  );
}

// ---------------------------------------------------------------------------
// Module 4: Collection API (http://localhost:8002)
// ---------------------------------------------------------------------------

async function seedCollection({ dryRun }) {
  console.log('\n[collection] Seeding physical collection & playsets for alice & bob...');

  let aliceToken;
  let bobToken;
  try {
    aliceToken = await getDevToken(COLLECTION_API_URL, TEST_USERS.alice);
    bobToken = await getDevToken(COLLECTION_API_URL, TEST_USERS.bob);
  } catch (err) {
    console.log(`  [skip] altered-collection-api unreachable (${err.message})`);
    return;
  }

  const aliceCards = [
    // AX
    { cardReference: 'ALT_CORE_B_AX_01_C', quantity: 1, isFoil: true },
    { cardReference: 'ALT_CORE_B_AX_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_AX_05_C', quantity: 4, isFoil: true },
    { cardReference: 'ALT_CORE_B_AX_06_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_AX_07_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_AX_09_C', quantity: 3, isFoil: true },
    { cardReference: 'ALT_CORE_B_AX_04_R1', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_AX_05_R1', quantity: 1, isFoil: true },
    { cardReference: 'ALT_ALIZE_B_AX_35_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_ALIZE_A_AX_35_C', quantity: 2, isFoil: true },
    { cardReference: 'ALT_BISE_B_AX_56_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_BISE_A_AX_56_C', quantity: 3, isFoil: true },
    { cardReference: 'ALT_CYCLONE_B_AX_74_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_DUSTER_B_AX_95_E', quantity: 1, isFoil: true },
    { cardReference: 'ALT_FUGUE_B_AX_139_C', quantity: 3, isFoil: false },
    // BR
    { cardReference: 'ALT_CORE_B_BR_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_BR_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_BR_05_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_BR_06_R1', quantity: 3, isFoil: true },
    { cardReference: 'ALT_CORE_B_BR_07_R1', quantity: 1, isFoil: false },
    { cardReference: 'ALT_ALIZE_B_BR_39_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_EOLE_B_BR_120_R2', quantity: 2, isFoil: false },
    { cardReference: 'ALT_EOLE_B_BR_105_C', quantity: 1, isFoil: true },
    // LY
    { cardReference: 'ALT_CORE_B_LY_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_03_C', quantity: 1, isFoil: true },
    { cardReference: 'ALT_CORE_B_LY_04_C', quantity: 5, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_13_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_18_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_04_R1', quantity: 2, isFoil: false },
    { cardReference: 'ALT_EOLE_B_LY_113_R1', quantity: 3, isFoil: true },
    { cardReference: 'ALT_DUSTER_B_LY_98_E', quantity: 1, isFoil: true },
    // MU
    { cardReference: 'ALT_CORE_B_MU_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_MU_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_MU_09_R2', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_MU_16_R2', quantity: 3, isFoil: true },
    { cardReference: 'ALT_DUSTER_B_MU_98_R2', quantity: 1, isFoil: false },
    { cardReference: 'ALT_FUGUE_B_MU_132_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_FUGUE_A_MU_138_E', quantity: 1, isFoil: true },
    // OR
    { cardReference: 'ALT_CORE_B_OR_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_OR_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_OR_05_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_OR_06_R1', quantity: 2, isFoil: true },
    { cardReference: 'ALT_BISE_B_OR_55_C', quantity: 4, isFoil: false },
    { cardReference: 'ALT_CYCLONE_B_OR_75_C', quantity: 2, isFoil: false },
    // YZ
    { cardReference: 'ALT_CORE_B_YZ_01_C', quantity: 1, isFoil: true },
    { cardReference: 'ALT_CORE_B_YZ_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_YZ_09_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_YZ_05_R2', quantity: 2, isFoil: false },
    { cardReference: 'ALT_ALIZE_B_YZ_37_R2', quantity: 1, isFoil: false },
    { cardReference: 'ALT_EOLE_B_YZ_110_C', quantity: 3, isFoil: false },
  ];

  const bobCards = [
    // AX
    { cardReference: 'ALT_CORE_B_AX_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_AX_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_AX_09_C', quantity: 2, isFoil: true },
    { cardReference: 'ALT_EOLE_B_AX_106_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_BISE_B_AX_56_C', quantity: 3, isFoil: false },
    // BR
    { cardReference: 'ALT_CORE_B_BR_01_C', quantity: 1, isFoil: true },
    { cardReference: 'ALT_CORE_B_BR_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_BR_05_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_BR_06_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_BR_07_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_BR_04_R1', quantity: 3, isFoil: true },
    { cardReference: 'ALT_CORE_B_BR_05_R1', quantity: 2, isFoil: false },
    { cardReference: 'ALT_EOLE_B_BR_105_C', quantity: 1, isFoil: false },
    // LY
    { cardReference: 'ALT_CORE_B_LY_03_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_13_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_18_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_22_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_LY_23_C', quantity: 4, isFoil: true },
    { cardReference: 'ALT_EOLE_B_LY_111_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_EOLE_B_LY_113_R1', quantity: 2, isFoil: false },
    { cardReference: 'ALT_ALIZE_B_LY_35_C', quantity: 2, isFoil: false },
    // MU
    { cardReference: 'ALT_CORE_B_MU_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_MU_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_MU_05_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_MU_09_R2', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_MU_16_R2', quantity: 3, isFoil: false },
    // OR
    { cardReference: 'ALT_CORE_B_OR_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_OR_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_OR_05_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_OR_06_R1', quantity: 1, isFoil: true },
    // YZ
    { cardReference: 'ALT_CORE_B_YZ_01_C', quantity: 1, isFoil: false },
    { cardReference: 'ALT_CORE_B_YZ_04_C', quantity: 3, isFoil: false },
    { cardReference: 'ALT_CORE_B_YZ_08_C', quantity: 2, isFoil: false },
    { cardReference: 'ALT_CORE_B_YZ_10_R2', quantity: 2, isFoil: true },
  ];

  async function sendBatch(label, token, cards) {
    if (dryRun) return { created: cards.length, skipped: 0 };
    const res = await httpJson(`${COLLECTION_API_URL}/api/collection/batch?locale=fr`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ cards }),
    });
    if (!res.ok) {
      throw new Error(`POST /api/collection/batch failed for ${label}: HTTP ${res.status} ${res.text}`);
    }
    return {
      created: Array.isArray(res.json?.created) ? res.json.created.length : 0,
      skipped: Array.isArray(res.json?.skipped) ? res.json.skipped.length : 0,
    };
  }

  const rAlice = await sendBatch('alice', aliceToken, aliceCards);
  const rBob = await sendBatch('bob', bobToken, bobCards);
  if (dryRun) {
    console.log(
      `  -> [dry-run] Would submit batch up to alice=${aliceCards.length} cards, bob=${bobCards.length} cards (existing skipped server-side)`,
    );
  } else {
    console.log(
      `  -> alice: created=${rAlice.created}, skipped=${rAlice.skipped} | bob: created=${rBob.created}, skipped=${rBob.skipped}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Module 5: AlteredOwnership (PostgreSQL ownershipdb, Event-Sourced)
// ---------------------------------------------------------------------------

const DEDICATED_ALT_SETS = new Set([
  'DUSTERTOP', 'DUSTERCB', 'DUSTEROP',
  'EOLETOP', 'EOLECB', 'EOLEOP',
  'TCS3', 'WCS25', 'WCQ25', 'MUSUBI',
  'JUDGE', 'WCF25', 'WCS26',
]);

// Matches AlteredOwnership.Server.Domain.CardReferenceParser.CoreKsAltArts
const COREKS_ALT_ARTS = new Set([
  'ALT_COREKS_B_AX_07', 'ALT_COREKS_B_AX_18',
  'ALT_COREKS_B_BR_07', 'ALT_COREKS_B_BR_22',
  'ALT_COREKS_B_LY_09', 'ALT_COREKS_B_LY_21',
  'ALT_COREKS_B_MU_08', 'ALT_COREKS_B_MU_09',
  'ALT_COREKS_B_OR_20', 'ALT_COREKS_B_OR_21',
  'ALT_COREKS_B_YZ_11', 'ALT_COREKS_B_YZ_17',
]);

function computeEquinoxImportHash(cards) {
  const canonical = [...cards]
    .sort((a, b) => (a.Reference < b.Reference ? -1 : a.Reference > b.Reference ? 1 : 0))
    .map((c) => `${c.Reference}:${c.Quantity}`)
    .join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex').toUpperCase();
}

function isUniqueRef(ref) {
  const parts = String(ref).split('_');
  if (parts.length >= 7 && parts[5] === 'U') return true;
  if (parts.length === 6 && /^\d+$/.test(parts[5])) return true;
  return false;
}

function isTrackedAltOrUnique(ref) {
  if (!ref || typeof ref !== 'string') return false;
  if (isUniqueRef(ref)) return true;
  const parts = ref.split('_');
  if (parts.length < 3) return false;
  const set = parts[1];
  const cat = parts[2];
  if (cat === 'A' || cat === 'P') return true;
  if (DEDICATED_ALT_SETS.has(set)) return true;
  if (set === 'COREKS' && parts.length >= 5) {
    return COREKS_ALT_ARTS.has(parts.slice(0, 5).join('_'));
  }
  return false;
}

async function seedOwnership({ ownershipPg, dryRun }) {
  console.log('\n[ownership] Seeding event-sourced cards, boosters, alt-art prefs & metadata...');
  if (!ownershipPg) {
    console.log('  [skip] altered-ownership-pg container not running.');
    return;
  }

  // 1. Ensure Users exist and resolve their UUIDs
  if (!dryRun) {
    execPostgres(
      ownershipPg,
      'ownershipdb',
      `
      INSERT INTO "Users" ("Id", "KeycloakId", "CreatedAt", "Role", "AltArtPreferenceMode")
      VALUES
        ('37e4d49b-1976-4c90-b4f8-0b17357d47b6', ${pgStr(TEST_USERS.alice.sub)}, now(), 'Admin', 'Global'),
        ('c1786191-b2ea-409e-8416-128f8864bb84', ${pgStr(TEST_USERS.bob.sub)}, now(), 'Player', 'PerDeck')
      ON CONFLICT ("KeycloakId") DO NOTHING;
      `,
    );
  }

  const userRows = queryPostgresRows(
    ownershipPg,
    'ownershipdb',
    `SELECT "KeycloakId", "Id"::text FROM "Users" WHERE "KeycloakId" IN (${pgStr(TEST_USERS.alice.sub)}, ${pgStr(TEST_USERS.bob.sub)});`,
  );
  const userIdBySub = Object.fromEntries(userRows.map(([k, id]) => [k, id]));
  const aliceUid = userIdBySub[TEST_USERS.alice.sub] || null;
  const bobUid = userIdBySub[TEST_USERS.bob.sub] || null;
  if (!dryRun && (!aliceUid || !bobUid)) {
    throw new Error('Could not resolve alice/bob User IDs in ownershipdb.');
  }

  // 2. Discover real alt-art catalog rows balanced across ALL factions (per-faction window,
  //    not a global LIMIT 120 which truncates inside BR and starves LY/MU/OR/YZ).
  const parseCatalogRow = ([Reference, FamilyId, Faction, Rarity, Set]) => ({
    Reference,
    FamilyId: Number(FamilyId),
    Faction,
    Rarity,
    Set,
  });

  const catalogRows = queryPostgresRows(
    ownershipPg,
    'ownershipdb',
    `WITH ranked AS (
       SELECT "Reference", "FamilyId", "Faction", "Rarity", "Set",
              ROW_NUMBER() OVER (PARTITION BY "Faction" ORDER BY "FamilyId", "SortOrder") AS rn
       FROM "CardArtCatalog"
       WHERE "IsBaseSet" = false
         AND "Set" IN ('ALIZE','BISE','CORE','CYCLONE','DUSTER','EOLE','EOLECB','WCS25','WCS26','MUSUBI','FUGUE')
     )
     SELECT "Reference", "FamilyId"::text, "Faction", "Rarity", "Set"
     FROM ranked
     WHERE rn <= 20
     ORDER BY "Faction", rn;`,
  );
  const trackedCatalog = catalogRows
    .map(parseCatalogRow)
    .filter((c) => isTrackedAltOrUnique(c.Reference));

  // Resolve authoritative (FamilyId, Faction, Rarity, Set) from CardArtCatalog for pinned refs.
  const pinnedFallbacks = [
    { Reference: 'ALT_ALIZE_A_AX_35_C', FamilyId: 64, Faction: 'AX', Rarity: 'C', Set: 'ALIZE' },
    { Reference: 'ALT_BISE_A_AX_56_C', FamilyId: 165, Faction: 'AX', Rarity: 'C', Set: 'BISE' },
    { Reference: 'ALT_MUSUBI_B_AX_09_C', FamilyId: 304, Faction: 'AX', Rarity: 'C', Set: 'MUSUBI' },
    { Reference: 'ALT_EOLECB_A_AX_106_C', FamilyId: 653, Faction: 'AX', Rarity: 'C', Set: 'EOLECB' },
    { Reference: 'ALT_CORE_P_AX_01_C', FamilyId: 69, Faction: 'AX', Rarity: 'C', Set: 'CORE' },
    { Reference: 'ALT_EOLECB_A_BR_107_C', FamilyId: 606, Faction: 'BR', Rarity: 'C', Set: 'EOLECB' },
    { Reference: 'ALT_EOLECB_A_LY_107_R1', FamilyId: 588, Faction: 'LY', Rarity: 'R', Set: 'EOLECB' },
  ];
  const pinnedRows = queryPostgresRows(
    ownershipPg,
    'ownershipdb',
    `SELECT "Reference", "FamilyId"::text, "Faction", "Rarity", "Set"
     FROM "CardArtCatalog"
     WHERE "Reference" IN (${pinnedFallbacks.map((p) => pgStr(p.Reference)).join(',')});`,
  );
  const catalogByRef = new Map();
  for (const item of trackedCatalog) catalogByRef.set(item.Reference, item);
  for (const row of pinnedRows) {
    const item = parseCatalogRow(row);
    catalogByRef.set(item.Reference, item);
  }
  const resolvePinned = (ref) =>
    catalogByRef.get(ref) || pinnedFallbacks.find((p) => p.Reference === ref);

  const byFaction = {};
  for (const c of trackedCatalog) {
    if (!byFaction[c.Faction]) byFaction[c.Faction] = [];
    byFaction[c.Faction].push(c);
  }

  // Deterministic selection across available factions
  const pickRefs = (factions, countPerFaction) => {
    const picked = [];
    for (const f of factions) {
      for (const item of (byFaction[f] || []).slice(0, countPerFaction)) {
        picked.push(item);
      }
    }
    return picked;
  };

  // Deduplicate by Reference
  const dedup = (arr) => {
    const seen = new Set();
    return arr.filter((x) => {
      if (!x || seen.has(x.Reference)) return false;
      seen.add(x.Reference);
      return true;
    });
  };

  const aliceRewardCards = [
    { Reference: 'ALT_CORE_P_AX_01_C', Quantity: 1 },
    { Reference: 'ALT_WCS25_P_AX_01_C', Quantity: 1 },
    { Reference: 'ALT_ALIZE_A_AX_35_C', Quantity: 2 },
    { Reference: 'ALT_BISE_A_AX_56_C', Quantity: 3 },
    { Reference: 'ALT_MUSUBI_B_AX_09_C', Quantity: 2 },
    { Reference: 'ALT_EOLECB_A_AX_106_C', Quantity: 1 },
  ];
  const aliceRewardRefSet = new Set(aliceRewardCards.map((c) => c.Reference));
  const aliceCatalogUnique = dedup(pickRefs(['AX', 'LY', 'MU', 'BR', 'OR', 'YZ'], 2)).filter(
    (c) => !aliceRewardRefSet.has(c.Reference),
  );
  const bobCatalogUnique = dedup([
    ...pickRefs(['BR', 'LY', 'OR', 'YZ', 'AX', 'MU'], 2),
    resolvePinned('ALT_EOLECB_A_BR_107_C'),
    resolvePinned('ALT_EOLECB_A_LY_107_R1'),
  ]);

  // 3. Seed events + projections per user (skipped if '[Dev Seed]%' RewardEvent already exists)
  async function seedUserEvents(label, uid, altMode, config) {
    const alreadySeeded = uid
      ? Number(
          queryPostgresRows(
            ownershipPg,
            'ownershipdb',
            `SELECT COUNT(*) FROM "OwnershipEvents" WHERE "UserId" = ${pgStr(uid)} AND "Payload"->>'AcquiredFrom' LIKE '[Dev Seed]%';`,
          )[0]?.[0] || 0,
        )
      : 0;
    if (alreadySeeded > 0) {
      return { seeded: false, uniquesDrawn: 0 };
    }

    const maxEvtId = uid
      ? Number(
          queryPostgresRows(
            ownershipPg,
            'ownershipdb',
            `SELECT COALESCE(MAX("UserEventId"), 0) FROM "OwnershipEvents" WHERE "UserId" = ${pgStr(uid)};`,
          )[0]?.[0] || 0,
        )
      : 0;

    // Pick undistributed uniques from UniqueCardStock that aren't already owned
    const drawnUniques = [];
    for (const faction of config.uniqueFactions) {
      const excludeClause =
        drawnUniques.length > 0
          ? `AND "CardReference" NOT IN (${drawnUniques.map(pgStr).join(',')})`
          : '';
      const rows = queryPostgresRows(
        ownershipPg,
        'ownershipdb',
        `SELECT s."CardReference" FROM "UniqueCardStock" s
         WHERE s."IsDistributed" = false
           AND s."Faction" = ${pgStr(faction)}
           AND NOT EXISTS (SELECT 1 FROM "CardOwnerships" co WHERE co."CardReference" = s."CardReference")
           ${excludeClause}
         ORDER BY s."RandomKey"
         LIMIT 1;`,
      );
      if (rows[0]?.[0]) drawnUniques.push(rows[0][0]);
    }

    if (dryRun) {
      return { seeded: true, uniquesDrawn: drawnUniques.length, label, newUser: !uid };
    }

    const importPayload = {
      Version: 1,
      Cards: config.importCards,
      TermsAccepted: true,
      TermsVersion: 1,
    };
    const importHash = computeEquinoxImportHash(config.importCards);

    const rewardPayload = {
      Version: 1,
      Cards: config.rewardCards,
      Boosters: config.rewardBoosters,
      AcquiredFrom: config.acquiredFrom,
    };

    const sqlStatements = ['BEGIN;'];
    sqlStatements.push(
      `UPDATE "Users" SET "AltArtPreferenceMode" = ${pgStr(altMode)} WHERE "Id" = ${pgStr(uid)};`,
    );

    let evtId = maxEvtId + 1;
    // Event 1: EquinoxImport (only when importCards is non-empty so hash is meaningful)
    if (config.importCards.length > 0) {
      sqlStatements.push(`
        INSERT INTO "OwnershipEvents" ("UserId", "UserEventId", "Kind", "Payload", "CreatedAt", "PayloadHash", "ExportedAt")
        VALUES (
          ${pgStr(uid)},
          ${evtId++},
          'EquinoxImport',
          ${pgStr(JSON.stringify(importPayload))}::jsonb,
          now() - interval '10 days',
          ${pgStr(importHash)},
          now() - interval '10 days'
        );
      `);
    }

    // Event 2: RewardEvent
    sqlStatements.push(`
      INSERT INTO "OwnershipEvents" ("UserId", "UserEventId", "Kind", "Payload", "CreatedAt", "PayloadHash", "ExportedAt")
      VALUES (
        ${pgStr(uid)},
        ${evtId++},
        'RewardEvent',
        ${pgStr(JSON.stringify(rewardPayload))}::jsonb,
        now() - interval '4 days',
        NULL,
        now() - interval '4 days'
      );
    `);

    // Event 3: BoosterOpened (only if we actually drew uniques)
    if (drawnUniques.length > 0) {
      const openedPayload = {
        Version: 1,
        BoosterTypeKey: 'UNIQUE_RANDOM',
        BoostersOpened: drawnUniques.length,
        CardReferences: drawnUniques,
      };
      sqlStatements.push(`
        UPDATE "UniqueCardStock" SET "IsDistributed" = true
        WHERE "CardReference" IN (${drawnUniques.map(pgStr).join(',')});
      `);
      sqlStatements.push(`
        INSERT INTO "OwnershipEvents" ("UserId", "UserEventId", "Kind", "Payload", "CreatedAt", "PayloadHash", "ExportedAt")
        VALUES (
          ${pgStr(uid)},
          ${evtId++},
          'BoosterOpened',
          ${pgStr(JSON.stringify(openedPayload))}::jsonb,
          now() - interval '1 day',
          NULL,
          now() - interval '1 day'
        );
      `);
    }

    // Reconcile CardOwnerships deltas (sum of importCards + rewardCards + drawnUniques)
    const cardDeltas = new Map();
    for (const c of config.importCards) {
      if (!isTrackedAltOrUnique(c.Reference)) continue;
      cardDeltas.set(c.Reference, (cardDeltas.get(c.Reference) || 0) + c.Quantity);
    }
    for (const c of config.rewardCards) {
      cardDeltas.set(c.Reference, (cardDeltas.get(c.Reference) || 0) + c.Quantity);
    }
    for (const ref of drawnUniques) {
      cardDeltas.set(ref, (cardDeltas.get(ref) || 0) + 1);
    }

    for (const [ref, qty] of cardDeltas.entries()) {
      const isUnique = drawnUniques.includes(ref) || isUniqueRef(ref);
      const conflictAction = isUnique
        ? 'DO NOTHING'
        : 'DO UPDATE SET "Quantity" = "CardOwnerships"."Quantity" + EXCLUDED."Quantity"';
      sqlStatements.push(`
        INSERT INTO "CardOwnerships" ("UserId", "CardReference", "Quantity", "IsUnique")
        VALUES (${pgStr(uid)}, ${pgStr(ref)}, ${isUnique ? 1 : qty}, ${isUnique ? 'true' : 'false'})
        ON CONFLICT ("UserId", "CardReference") ${conflictAction};
      `);
    }

    // Reconcile BoosterInventories deltas
    const boosterDeltas = new Map();
    for (const b of config.rewardBoosters) {
      boosterDeltas.set(b.BoosterTypeKey, (boosterDeltas.get(b.BoosterTypeKey) || 0) + b.Quantity);
    }
    if (drawnUniques.length > 0) {
      boosterDeltas.set('UNIQUE_RANDOM', (boosterDeltas.get('UNIQUE_RANDOM') || 0) - drawnUniques.length);
    }
    for (const [key, qty] of boosterDeltas.entries()) {
      if (qty <= 0) continue;
      sqlStatements.push(`
        INSERT INTO "BoosterInventories" ("UserId", "BoosterTypeKey", "Quantity")
        VALUES (${pgStr(uid)}, ${pgStr(key)}, ${qty})
        ON CONFLICT ("UserId", "BoosterTypeKey") DO UPDATE
          SET "Quantity" = "BoosterInventories"."Quantity" + EXCLUDED."Quantity";
      `);
    }

    sqlStatements.push('COMMIT;');
    execPostgres(ownershipPg, 'ownershipdb', sqlStatements.join('\n'));
    return { seeded: true, uniquesDrawn: drawnUniques.length, label, newUser: false };
  }

  const aliceImportCards = aliceCatalogUnique.slice(0, 10).map((c, idx) => ({
    Reference: c.Reference,
    Quantity: (idx % 3) + 1,
  }));
  const aliceRewardBoosters = [
    { BoosterTypeKey: 'UNIQUE_RANDOM', Quantity: 5 }, // 2 opened -> 3 left
    { BoosterTypeKey: 'UNIQUE_RANDOM_EOLE', Quantity: 2 },
    { BoosterTypeKey: 'UNIQUE_RANDOM_AXIOM', Quantity: 2 },
    { BoosterTypeKey: 'UNIQUE_RANDOM_LYRA', Quantity: 1 },
    { BoosterTypeKey: 'UNIQUE_RANDOM_CORE', Quantity: 1 },
    { BoosterTypeKey: 'ALT_RANDOM_EOLECB', Quantity: 3 },
  ];

  const bobImportCards = bobCatalogUnique.slice(0, 8).map((c, idx) => ({
    Reference: c.Reference,
    Quantity: (idx % 2) + 1,
  }));
  const bobRewardCards = [
    { Reference: 'ALT_WCS25_P_AX_03_C', Quantity: 1 },
    { Reference: 'ALT_EOLECB_A_BR_107_C', Quantity: 2 },
    { Reference: 'ALT_EOLECB_A_LY_107_R1', Quantity: 1 },
  ];
  const bobRewardBoosters = [
    { BoosterTypeKey: 'UNIQUE_RANDOM', Quantity: 3 }, // 1 opened -> 2 left
    { BoosterTypeKey: 'UNIQUE_RANDOM_BRAVOS', Quantity: 2 },
    { BoosterTypeKey: 'ALT_RANDOM_EOLECB', Quantity: 2 },
  ];

  const resAlice = await seedUserEvents('alice', aliceUid, 'Global', {
    importCards: aliceImportCards,
    rewardCards: aliceRewardCards,
    rewardBoosters: aliceRewardBoosters,
    acquiredFrom: '[Dev Seed] Pack de démarrage & Tournoi de test (alice)',
    uniqueFactions: ['AX', 'LY'],
  });
  const resBob = await seedUserEvents('bob', bobUid, 'PerDeck', {
    importCards: bobImportCards,
    rewardCards: bobRewardCards,
    rewardBoosters: bobRewardBoosters,
    acquiredFrom: '[Dev Seed] Récompense ligue communautaire (bob)',
    uniqueFactions: ['BR'],
  });

  // 4. Alt-Art Preferences (UserCardArtPreferences) — seeded only on initial user seed so
  //    preferences a developer clears in the UI are not re-inserted on subsequent runs.
  if (!dryRun && (resAlice.seeded || resBob.seeded)) {
    const prefRows = [];
    const addPrefsFromCatalog = (uid, ref, slots) => {
      const entry = catalogByRef.get(ref);
      if (!entry || !entry.FamilyId || !entry.Faction || !entry.Rarity) {
        console.warn(`  [warn] Skipping alt-art preference for ${ref}: not found in CardArtCatalog.`);
        return;
      }
      for (const slot of slots) {
        prefRows.push(
          `(${pgStr(uid)}, ${entry.FamilyId}, ${pgStr(entry.Faction)}, ${pgStr(entry.Rarity)}, ${slot}, ${pgStr(entry.Reference)})`,
        );
      }
    };

    if (resAlice.seeded && aliceUid) {
      addPrefsFromCatalog(aliceUid, 'ALT_ALIZE_A_AX_35_C', [1, 2]);
      addPrefsFromCatalog(aliceUid, 'ALT_BISE_A_AX_56_C', [1, 2, 3]);
      addPrefsFromCatalog(aliceUid, 'ALT_MUSUBI_B_AX_09_C', [1, 2]);
      addPrefsFromCatalog(aliceUid, 'ALT_CORE_P_AX_01_C', [1]);
    }

    // Seed up to 3 slot-1 preferences for bob from references actually included in bobImportCards.
    if (resBob.seeded && bobUid) {
      for (const c of bobImportCards.slice(0, 3)) {
        addPrefsFromCatalog(bobUid, c.Reference, [1]);
      }
    }

    if (prefRows.length > 0) {
      execPostgres(
        ownershipPg,
        'ownershipdb',
        `INSERT INTO "UserCardArtPreferences" ("UserId", "FamilyId", "Faction", "Rarity", "SlotIndex", "PreferredReference")
         VALUES ${prefRows.join(',\n')}
         ON CONFLICT ("UserId", "FamilyId", "Faction", "Rarity", "SlotIndex") DO NOTHING;`,
      );
    }
  }

  // 5. Backfill Cards metadata from https://cards.alteredcore.org/api/cards/batch
  const missingRefs = queryPostgresRows(
    ownershipPg,
    'ownershipdb',
    `SELECT DISTINCT co."CardReference"
     FROM "CardOwnerships" co
     WHERE NOT EXISTS (SELECT 1 FROM "Cards" c WHERE c."Reference" = co."CardReference");`,
  ).map((r) => r[0]);

  let backfilled = 0;
  if (!dryRun && missingRefs.length > 0) {
    for (let i = 0; i < missingRefs.length; i += 100) {
      const chunk = missingRefs.slice(i, i + 100);
      let res;
      try {
        res = await httpJson(`${CARDS_PROD_URL}/api/cards/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ references: chunk }),
        });
      } catch (err) {
        console.warn(`  [warn] Cards metadata backfill failed (${err.message}); skipping remaining.`);
        break;
      }
      if (!res.ok || !Array.isArray(res.json)) {
        console.warn(`  [warn] Cards metadata backfill failed (HTTP ${res.status}); skipping remaining.`);
        break;
      }
      const insertVals = res.json
        .filter((dto) => dto && typeof dto.reference === 'string' && dto.reference.trim() !== '')
        .map((dto) => {
          const ref = dto.reference.trim();
          const setCode = dto.set?.reference || ref.split('_')[1] || '';
          const faction = dto.faction?.code || '';
          const rarity = dto.rarity?.reference || '';
          const cardType = dto.cardType?.reference || '';
          const variation = dto.variation || '';
          const subTypes = (dto.cardSubTypes || []).map((s) => s?.reference).filter(Boolean);
          const subTypesSql =
            subTypes.length > 0 ? `ARRAY[${subTypes.map(pgStr).join(',')}]::text[]` : 'ARRAY[]::text[]';
          const intOrNull = (v) => (Number.isInteger(v) ? String(v) : 'NULL');
          const nameObj = dto.name && typeof dto.name === 'object' ? dto.name : {};
          const imageObj = dto.imagePath && typeof dto.imagePath === 'object' ? dto.imagePath : {};
          return `(
            ${pgStr(ref)},
            ${pgStr(JSON.stringify(nameObj))}::jsonb,
            ${pgStr(JSON.stringify(imageObj))}::jsonb,
            ${pgStr(setCode)},
            ${pgStr(faction)},
            ${pgStr(rarity)},
            ${pgStr(cardType)},
            ${pgStr(variation)},
            ${subTypesSql},
            ${dto.isBanned ? 'true' : 'false'},
            ${dto.isSuspended ? 'true' : 'false'},
            ${intOrNull(dto.mainCost)},
            ${intOrNull(dto.recallCost)},
            ${intOrNull(dto.forestPower)},
            ${intOrNull(dto.mountainPower)},
            ${intOrNull(dto.oceanPower)}
          )`;
        });
      if (insertVals.length > 0) {
        execPostgres(
          ownershipPg,
          'ownershipdb',
          `INSERT INTO "Cards" ("Reference","Name","ImagePath","Set","Faction","Rarity","CardType","Variation","SubTypes","IsBanned","IsSuspended","MainCost","RecallCost","Forest","Mountain","Ocean")
           VALUES ${insertVals.join(',\n')}
           ON CONFLICT ("Reference") DO NOTHING;`,
        );
        backfilled += insertVals.length;
      }
    }
  }

  const aliceSuffix = resAlice.newUser ? ', user=new' : '';
  const bobSuffix = resBob.newUser ? ', user=new' : '';
  const backfillLabel = dryRun ? `${missingRefs.length} pending (dry-run)` : `${backfilled}`;
  console.log(
    `  -> alice seeded=${resAlice.seeded} (uniques=${resAlice.uniquesDrawn}${aliceSuffix}), bob seeded=${resBob.seeded} (uniques=${resBob.uniquesDrawn}${bobSuffix}), Cards backfilled=${backfillLabel}`,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  assertSupportedNodeVersion();
  const { only, dryRun } = parseArgs(process.argv.slice(2));
  const websiteRepo = resolveRepoPath('alteredcore-website');

  console.log(`Altered Dev Seeder (dryRun=${dryRun}, modules=${[...only].join(',')})`);

  const containers = listRunningContainers();
  const ctx = {
    websiteDb: findContainer(containers, 'altered-website-db'),
    decksPg: findContainer(containers, 'altered-decks-pg'),
    deckApi: findContainer(containers, 'altered-deckapi', {
      excludePrefixes: ['altered-deckapi-pg', 'altered-deckapi-db'],
    }),
    ownershipPg: findContainer(containers, 'altered-ownership-pg'),
    websiteRepo,
    dryRun,
  };

  const runners = [
    ['events', seedEvents],
    ['website', seedWebsite],
    ['decks', seedDecks],
    ['collection', seedCollection],
    ['ownership', seedOwnership],
  ];

  const failures = [];
  for (const [name, fn] of runners) {
    if (!only.has(name)) continue;
    try {
      await fn(ctx);
    } catch (err) {
      failures.push(name);
      console.error(`\n[error:${name}]`, err instanceof Error ? err.message : err);
    }
  }

  if (failures.length > 0) {
    console.error(`\n[failed] Seed finished with errors in module(s): ${failures.join(', ')}`);
    process.exit(1);
  }

  console.log('\n[done] Seed complete.');
}

main().catch((err) => {
  console.error('\n[error]', err);
  process.exit(1);
});
