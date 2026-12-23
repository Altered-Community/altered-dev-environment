// Aspire 17: the AppHost SDK is obsolete (ASPIRE012); a file-based AppHost references the hosting packages
// and gets the dashboard + orchestrator (DCP) from the Aspire CLI bundle, i.e. `aspire run`.
#:package Aspire.Hosting.AppHost@17.0.0
#:package Aspire.Hosting.Dotnet@17.0.0
#:package Aspire.Hosting.PostgreSQL@17.0.0
#:package Aspire.Hosting.MySql@17.0.0
#:package Aspire.Hosting.Redis@17.0.0
#:package Npgsql@10.0.3
#:package MySqlConnector@2.6.2

using System.Diagnostics;
using System.Net;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Microsoft.Extensions.Configuration;
using MySqlConnector;
using Npgsql;

var builder = DistributedApplication.CreateBuilder(args);

// ---------------------------------------------------------------------------
// Configuration
//   - appsettings.json        : committed defaults (which services are enabled)
//   - appsettings.Local.json  : NOT committed; overrides ReposDirectory + secrets
//     (plays the role of the non-committed .env). Resolved relative to this file
//     so it works regardless of the build output directory.
// ---------------------------------------------------------------------------
var appHostDir = AppHostDirectory();
builder.Configuration
    .AddJsonFile(Path.Combine(appHostDir, "appsettings.json"), optional: true, reloadOnChange: false)
    .AddJsonFile(Path.Combine(appHostDir, "appsettings.Local.json"), optional: true, reloadOnChange: false);

// Where the Altered repos live. Default: the parent of this repo (repos are
// siblings). Override via appsettings.Local.json ("ReposDirectory") or the
// ALTERED_REPOS_DIR environment variable.
var reposDir = builder.Configuration["ReposDirectory"]
    ?? Environment.GetEnvironmentVariable("ALTERED_REPOS_DIR")
    ?? Directory.GetParent(appHostDir)!.FullName;

bool Enabled(string service) => builder.Configuration.GetValue($"Services:{service}:Enabled", true);

// Production-parity toggles (set to false in appsettings.Local.json for direct HTTP / local disk fallback).
var tlsEnabled = builder.Configuration.GetValue("Tls:Enabled", true);
var s3Enabled = builder.Configuration.GetValue("S3:Enabled", true);
var mailpitEnabled = builder.Configuration.GetValue("Mailpit:Enabled", true);

// ---------------------------------------------------------------------------
// Repos: clone on demand, otherwise use the local checkout.
// ---------------------------------------------------------------------------
var repoUrls = new Dictionary<string, string>
{
    ["AlteredAuth"] = "https://github.com/Altered-Re-Union/AlteredAuth.git",
    ["altered-core-decks-api"] = "https://github.com/Altered-Community/altered-core-decks-api.git",
    ["DeckApi"] = "https://github.com/Altered-Re-Union/DeckApi.git",
    ["CardApi"] = "https://github.com/Altered-Re-Union/CardApi.git",
    ["altered-bga-api"] = "https://github.com/Altered-Re-Union/altered-bga-api.git",
    ["altered-core-cards-api"] = "https://github.com/Altered-Community/altered-core-cards-api.git",
    ["altered-core-collection-api"] = "https://github.com/Altered-Community/altered-core-collection-api.git",
    ["AlteredOwnership"] = "https://github.com/Altered-Re-Union/AlteredOwnership.git",
    ["alteredcore-website"] = "https://github.com/Altered-Community/alteredcore-website.git",
    ["altered-deckbuilder-poc-v2"] = "https://github.com/Altered-Community/altered-deckbuilder-poc-v2.git",
    ["SearchApi"] = "https://github.com/Altered-Re-Union/SearchApi.git",
    ["GameApi"] = "https://github.com/Altered-Re-Union/GameApi.git",
    ["altered-draft"] = "https://github.com/Altered-Re-Union/altered-draft.git",
    ["AlteredAccess"] = "https://github.com/Altered-Re-Union/AlteredAccess.git",
    ["TumultEngine"] = "https://github.com/Altered-Re-Union/TumultEngine.git",
    ["AlteredOps"] = "https://github.com/Altered-Re-Union/AlteredOps.git",
};

// Shared public/internal endpoints.
var AuthUrl = tlsEnabled ? "https://auth.altered.local.gd" : "http://auth.altered.local.gd:18080";
var AuthHostHeader = tlsEnabled ? "auth.altered.local.gd" : "auth.altered.local.gd:18080";
var websitePublicUrl = tlsEnabled ? "https://website.altered.local.gd" : "http://website.altered.local.gd:18181";
const string CardsProdUrl = "https://cards.alteredcore.org";

// SearchApi: container alias for the other services, public URL for the browser; production when `uniques` is off.
const string SearchProdUrl = "https://search.altered.re";
var searchUrl = Enabled("uniques") ? "http://altered-uniques-api:8080" : SearchProdUrl;
var searchPublicUrl = !Enabled("uniques") ? SearchProdUrl
    : tlsEnabled ? "https://search.altered.local.gd" : "http://localhost:8005";

// S3 (SeaweedFS) shared constants. Matches CardApi/tests/CardApi.Tests/Publishing/S3ObjectStoreTests.cs.
const string S3Image = "chrislusf/seaweedfs";
const string S3ImageTag = "latest";
const string S3AccessKey = "altereddev";
const string S3SecretKey = "altereddevsecret";
const string S3Region = "fr-par";
const string S3InternalUrl = "http://altered-s3:8333";
var S3PublicUrl = tlsEnabled ? "https://s3.altered.local.gd" : "http://localhost:8333";
const string FormatsBucket = "altered-reunion-formats";
const string CdnBackupBucket = "altered-cdn-backup";
const string ArchivesBucket = "altered-gameapi-archives";

// CardApi storage endpoints.
const string CardApiStorageUrl = "http://altered-cardapi:8080/storage/public";
var CardApiPublicStorageUrl = tlsEnabled ? "https://cardapi.altered.local.gd/storage/public" : "http://cardapi.altered.local.gd:8008/storage/public";
var CardApiCdnPublicUrl = tlsEnabled ? "https://cardapi.altered.local.gd/storage/cdn" : "http://localhost:8008/storage/cdn";
var formatsManifestUrl = s3Enabled
    ? $"{S3InternalUrl}/{FormatsBucket}/manifest.json"
    : Enabled("cardapi")
        ? $"{CardApiStorageUrl}/manifest.json"
        : "https://altered-reunion-formats-prod.s3.fr-par.scw.cloud/manifest.json";
var deckfmtManifestUrl = s3Enabled
    ? $"{S3InternalUrl}/{FormatsBucket}/deckfmt/manifest.json"
    : Enabled("cardapi")
        ? $"{CardApiStorageUrl}/deckfmt/manifest.json"
        : "https://altered-reunion-formats-prod.s3.fr-par.scw.cloud/deckfmt/manifest.json";

// altered-draft URL: automatic container alias when the local draft service is enabled;
// otherwise points at the host's `make dev` (or appsettings.Local.json "AlteredDraftUrl").
var alteredDraftUrl = Enabled("draft")
    ? "http://altered-draft:8080"
    : builder.Configuration["AlteredDraftUrl"] ?? "http://host.docker.internal:8080";

// Postgres major version of every project DB (except Keycloak, which uses 15, and newsletter, 17-alpine).
// Aspire 17 defaults to postgres 18, which refuses the postgres 17 data volumes created by earlier versions.
const string PostgresImageTag = "17.6";

// Shared directory for CardApi's local public bucket and SeaweedFS init seed source.
var cardApiPublicDir = Path.Combine(appHostDir, ".data", "cardapi", "public");
var cardApiCdnDir = Path.Combine(appHostDir, ".data", "cardapi", "cdn");
Directory.CreateDirectory(cardApiPublicDir);
Directory.CreateDirectory(cardApiCdnDir);

// ---------------------------------------------------------------------------
// Local TLS CA + wildcard certificate + full CA bundle (pure C# — no mkcert/openssl needed).
// Persisted under .data/tls/ so the user only needs to run trust-ca.ps1 / trust-ca.sh once.
// ---------------------------------------------------------------------------
var tlsDir = Path.Combine(appHostDir, ".data", "tls");
var tlsCaCertPath = Path.Combine(tlsDir, "ca.crt");
var tlsCaBundlePath = Path.Combine(tlsDir, "ca-bundle.crt");
if (tlsEnabled)
{
    EnsureLocalTlsAssets(tlsDir);
}

// Handles to cross-referenced resources, assigned as each service is mounted, so
// later services can WaitFor / add graph edges only when their dependency is enabled.
IResourceBuilder<ContainerResource>? authApp = null;
IResourceBuilder<ContainerResource>? decksApp = null;
IResourceBuilder<ContainerResource>? collectionApp = null;
IResourceBuilder<ContainerResource>? s3App = null;
IResourceBuilder<ContainerResource>? s3InitApp = null;
IResource? mailpitResource = null;
IResource? cardApiResource = null;
IResourceBuilder<ContainerResource>? cardApiApp = null;
IResourceBuilder<ContainerResource>? cardApiSeedApp = null;
IResource? deckApiResource = null;
IResourceBuilder<ContainerResource>? deckApiApp = null;
IResource? uniquesApiResource = null;
IResource? ownershipResource = null;
IResource? bgaResource = null;
IResource? gameApiResource = null;

// Injects the host-gateway override for auth.altered.local.gd (always, so containers reach
// Keycloak at the exact browser URL in both TLS and HTTP modes) and, when Tls:Enabled is true,
// mounts the combined system+local CA bundle so internal HTTPS calls trust Traefik while
// external HTTPS calls (GitHub, prod S3, cards.alteredcore.org) keep working.
IResourceBuilder<T> WithLocalTlsTrust<T>(
    IResourceBuilder<T> rb,
    bool addS3Host = false,
    bool addAuthHost = true) where T : ContainerResource
{
    if (addAuthHost)
    {
        rb.WithContainerRuntimeArgs("--add-host", "auth.altered.local.gd:host-gateway");
    }

    if (!tlsEnabled)
    {
        return rb;
    }

    if (addS3Host && s3Enabled)
    {
        rb.WithContainerRuntimeArgs("--add-host", "s3.altered.local.gd:host-gateway");
    }

    return rb
        .WithBindMount(tlsCaBundlePath, "/etc/ssl/certs/ca-certificates.crt", isReadOnly: true)
        .WithBindMount(tlsCaCertPath, "/etc/ssl/certs/altered-local-ca.crt", isReadOnly: true)
        .WithEnvironment("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt")
        .WithEnvironment("CURL_CA_BUNDLE", "/etc/ssl/certs/ca-certificates.crt")
        .WithEnvironment("NODE_EXTRA_CA_CERTS", "/etc/ssl/certs/altered-local-ca.crt");
}

// ===========================================================================
// traefik — Local HTTPS reverse proxy mirroring AlteredOps (Traefik v3.6).
// Routes https://*.altered.local.gd on :443 using our wildcard cert (.data/tls/)
// and redirects :80 -> :443. Reaches every service by its Aspire resource alias.
// ===========================================================================
if (tlsEnabled)
{
    builder.AddContainer("altered-traefik", "traefik", "v3.6")
        .WithEnvironment("DOCKER_API_VERSION", "1.43")
        .WithContainerRuntimeArgs("-p", "0.0.0.0:80:80", "-p", "0.0.0.0:443:443")
        .WithBindMount(Path.Combine(appHostDir, "traefik", "dynamic.yml"), "/etc/traefik/dynamic.yml", isReadOnly: true)
        .WithBindMount(tlsDir, "/certs", isReadOnly: true)
        .WithArgs(
            "--entrypoints.web.address=:80",
            "--entrypoints.web.http.redirections.entrypoint.to=websecure",
            "--entrypoints.web.http.redirections.entrypoint.scheme=https",
            "--entrypoints.websecure.address=:443",
            "--providers.file.filename=/etc/traefik/dynamic.yml",
            "--providers.file.watch=true",
            "--api.dashboard=true",
            "--api.insecure=true")
        .WithUrl("https://traefik.altered.local.gd/dashboard/", "traefik dashboard");
}

// ===========================================================================
// s3 — SeaweedFS local S3-compatible object storage mirroring Scaleway S3.
// Buckets created and seeded once by altered-s3-init (s3/init-buckets.sh):
//   - altered-reunion-formats (public read via s3/s3.json: manifest, pools, deck-formats, search index)
//   - altered-cdn-backup      (private)
//   - altered-gameapi-archives (private)
// ===========================================================================
if (s3Enabled)
{
    s3App = builder.AddContainer("altered-s3", S3Image, S3ImageTag)
        .WithArgs("server", "-s3", "-s3.config=/etc/s3.json", "-s3.port=8333", "-filer", "-filer.port=8888", "-dir=/data")
        .WithVolume("altered-s3-data", "/data")
        .WithBindMount(Path.Combine(appHostDir, "s3", "s3.json"), "/etc/s3.json", isReadOnly: true)
        .WithHttpEndpoint(port: 8333, targetPort: 8333, name: "s3")
        .WithHttpEndpoint(port: 8888, targetPort: 8888, name: "filer")
        .WithHttpHealthCheck("/healthz", endpointName: "s3")
        .WithUrl(tlsEnabled ? "https://s3-console.altered.local.gd/" : "http://localhost:8888/", "s3 filer");

    s3InitApp = builder.AddContainer("altered-s3-init", S3Image, S3ImageTag)
        .WithBindMount(Path.Combine(appHostDir, "s3", "init-buckets.sh"), "/init-buckets.sh", isReadOnly: true)
        .WithBindMount(cardApiPublicDir, "/seed-public", isReadOnly: true)
        .WithEntrypoint("/bin/sh")
        .WithArgs("/init-buckets.sh")
        .WithEnvironment("S3_URL", S3InternalUrl)
        .WithEnvironment("S3_ACCESS_KEY", S3AccessKey)
        .WithEnvironment("S3_SECRET_KEY", S3SecretKey)
        .WithEnvironment("S3_REGION", S3Region)
        .WithEnvironment("SEED_PUBLIC_DIR", "/seed-public")
        .WithEnvironment("CARDAPI_ENABLED", Enabled("cardapi") ? "true" : "false")
        .WaitFor(s3App);

    s3InitApp.WithParentRelationship(s3App.Resource);
}

// ===========================================================================
// mailpit — Local SMTP sink + web inbox for Keycloak verifyEmail and Listmonk.
// ===========================================================================
if (mailpitEnabled)
{
    var mailpit = builder.AddContainer("altered-mailpit", "axllent/mailpit", "latest")
        .WithEndpoint(port: 1025, targetPort: 1025, name: "smtp")
        .WithHttpEndpoint(port: 8025, targetPort: 8025, name: "http")
        .WithHttpHealthCheck("/livez", endpointName: "http")
        .WithUrl(tlsEnabled ? "https://mail.altered.local.gd/" : "http://localhost:8025/", "mailpit");

    mailpitResource = mailpit.Resource;
}

// ===========================================================================
// auth — Keycloak (local), built from AlteredAuth/build/Dockerfile (`final` stage:
// optimized Postgres 15 build + custom validators + Altered themes).
// Imports AlteredAuth/dev/realm-export.json on first boot into an empty Postgres DB.
// NOTE: after editing realm-export.json, remove volume `altered-auth-pg-data` to re-import.
//
// One URL for everyone — https://auth.altered.local.gd (or http://auth.altered.local.gd:18080
// when Tls:Enabled=false) — so browser login/consent, token "iss", server-side JWKS, and
// OAuth redirects all agree without editing the host's hosts file.
// ===========================================================================
if (Enabled("auth"))
{
    var authRepo = Repo("AlteredAuth");

    var authPgUser = builder.AddParameter("altered-auth-db-user", "keycloak")
        .WithInitialState(Hidden("Parameter"));
    var authPgPassword = builder.AddParameter("altered-auth-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var authPg = builder.AddPostgres("altered-auth-pg", userName: authPgUser, password: authPgPassword)
        .WithImageTag("15")
        .WithDataVolume("altered-auth-pg-data");
    var authDb = authPg.AddDatabase("altered-auth-db", "keycloak")
        .WithInitialState(Hidden("Database"));

    authApp = builder.AddDockerfile("altered-auth", Path.Combine(authRepo, "build"))
        .WithArgs("start", "--optimized", "--import-realm")
        // Keep direct publish on 0.0.0.0:18080 for Tls:Enabled=false fallback and host tools.
        .WithContainerRuntimeArgs("-p", "0.0.0.0:18080:8080")
        .WithEnvironment("KC_DB", "postgres")
        .WithEnvironment("KC_DB_URL_HOST", "altered-auth-pg")
        .WithEnvironment("KC_DB_URL_PORT", "5432")
        .WithEnvironment("KC_DB_URL_DATABASE", "keycloak")
        .WithEnvironment("KC_DB_USERNAME", "keycloak")
        .WithEnvironment("KC_DB_PASSWORD", "altereddev")
        .WithEnvironment("KC_BOOTSTRAP_ADMIN_USERNAME", "admin")
        .WithEnvironment("KC_BOOTSTRAP_ADMIN_PASSWORD", "admin")
        .WithEnvironment("KC_HTTP_ENABLED", "true")
        .WithEnvironment("KC_HEALTH_ENABLED", "true")
        .WithEnvironment("KC_HOSTNAME", AuthUrl)
        .WithEnvironment("KC_HOSTNAME_ADMIN", AuthUrl)
        .WithEnvironment("KC_HOSTNAME_BACKCHANNEL_DYNAMIC", "true")
        // Keep theme/template hot-reload under `start --optimized`.
        .WithEnvironment("KC_SPI_THEME_CACHE_THEMES", "false")
        .WithEnvironment("KC_SPI_THEME_CACHE_TEMPLATES", "false")
        .WithEnvironment("KC_SPI_THEME_STATIC_MAX_AGE", "-1")
        .WithHttpEndpoint(targetPort: 9000, name: "management")
        .WithHttpHealthCheck("/health/ready", endpointName: "management")
        .WithBindMount(
            Path.Combine(authRepo, "dev", "realm-export.json"),
            "/opt/keycloak/data/import/realm-export.json",
            isReadOnly: true)
        .WithBindMount(
            Path.Combine(authRepo, "build", "themes"),
            "/opt/keycloak/themes",
            isReadOnly: true)
        .WaitFor(authDb)
        .WithUrl($"{AuthUrl}/realms/players/account/", "edit profile")
        .WithUrl($"{AuthUrl}/admin/", "admin");

    if (tlsEnabled)
    {
        authApp.WithEnvironment("KC_PROXY_HEADERS", "xforwarded");
    }

    if (mailpitResource is not null)
    {
        // Edge only: SMTP is only used when sending mail, never at Keycloak startup.
        authApp.WithReferenceRelationship(mailpitResource);
    }

    authPg.WithParentRelationship(authApp.Resource);
}

// ===========================================================================
// decks-api — altered-core-decks-api (local). Symfony/FrankenPHP, own Postgres.
// Validates Keycloak JWTs (iss must match AuthUrl) and reads cards from prod.
// ===========================================================================
if (Enabled("decks"))
{
    var decksRepo = Repo("altered-core-decks-api");

    var decksPgPassword = builder.AddParameter("altered-decks-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var decksPg = builder.AddPostgres("altered-decks-pg", password: decksPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-decks-pg-data");
    var decksDb = decksPg.AddDatabase("altered-deck", "altered_deck")
        .WithInitialState(Hidden("Database"));

    const string decksDbUrl =
        "postgresql://postgres:altereddev@altered-decks-pg:5432/altered_deck?serverVersion=17&charset=utf8";

    var decksApi = builder.AddDockerfile("altered-decks-api", decksRepo, "Dockerfile", stage: "frankenphp_dev")
        .WithBindMount(decksRepo, "/app")
        .WithVolume("altered-decks-api-vendor", "/app/vendor")
        .WithHttpEndpoint(port: 8001, targetPort: 80, name: "http")
        .WithEnvironment("APP_ENV", "dev")
        .WithEnvironment("APP_SECRET", "c869928bd9fb7963519fc0d4bdb1501d80707aa1f4947d583e4e6d0cd06bbcb8")
        .WithEnvironment("SERVER_NAME", ":80")
        .WithEnvironment("DEFAULT_URI", tlsEnabled ? "https://decks.altered.local.gd" : "http://decks.dev.localhost:8001")
        .WithEnvironment("DATABASE_URL", decksDbUrl)
        .WithEnvironment("CORS_ALLOW_ORIGIN", "^https?://([a-z0-9-]+\\.)*(localhost|127\\.0\\.0\\.1|dev\\.localhost|altered\\.local\\.gd)(:[0-9]+)?$")
        .WithEnvironment("KEYCLOAK_BASE_URL", AuthUrl)
        .WithEnvironment("KEYCLOAK_REALM", "players")
        .WithEnvironment("KEYCLOAK_CLIENT_ID", "toxicity-deckbuilder")
        .WithEnvironment("KEYCLOAK_CLIENT_SECRET", "dev-toxicity-deckbuilder-secret")
        .WithEnvironment("DEV_AUTH_ENABLED", "true")
        .WithEnvironment("ALTERED_CORE_URL", CardsProdUrl)
        .WithContainerRuntimeArgs("--add-host", "host.docker.internal:host-gateway")
        .WithEnvironment("ALTERED_DRAFT_URL", alteredDraftUrl)
        .WithEnvironment("MERCURE_PUBLISHER_JWT_KEY", "!ChangeThisMercureHubJWTSecretKey!")
        .WithEnvironment("MERCURE_SUBSCRIBER_JWT_KEY", "!ChangeThisMercureHubJWTSecretKey!")
        .WithEnvironment("MERCURE_PUBLISHER_JWT_ALG", "HS256")
        .WithEnvironment("MERCURE_SUBSCRIBER_JWT_ALG", "HS256")
        .WithEnvironment("MERCURE_EXTRA_DIRECTIVES", "protocol_version_compatibility 8")
        .WithReference(decksDb)
        .WaitFor(decksDb)
        .WithUrl(tlsEnabled ? "https://decks.altered.local.gd/admin/login" : "http://decks.altered.local.gd:8001/admin/login", "admin");

    WithLocalTlsTrust(decksApi);
    decksApp = decksApi;
    decksPg.WithParentRelationship(decksApi.Resource);

    const string adminSeedSql =
        "INSERT INTO \"user\" (id, keycloak_id, email, username, created_at, is_admin) " +
        "VALUES (gen_random_uuid(), '11111111-1111-1111-1111-111111111111', 'alice@example.test', 'alice', now(), true) " +
        "ON CONFLICT (keycloak_id) DO UPDATE SET is_admin = true;";

    decksApi.OnResourceReady(async (_, _, ct) =>
    {
        var connectionString = await decksDb.Resource.ConnectionStringExpression.GetValueAsync(ct);

        const int maxAttempts = 10;
        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                await using var conn = new NpgsqlConnection(connectionString);
                await conn.OpenAsync(ct);
                await using var cmd = new NpgsqlCommand(adminSeedSql, conn);
                await cmd.ExecuteNonQueryAsync(ct);
                Console.WriteLine("[altered] decks admin seed applied.");
                return;
            }
            catch (Exception ex)
            {
                if (attempt == maxAttempts)
                {
                    Console.WriteLine($"[altered] decks admin seed FAILED after {maxAttempts} attempts ({ex.Message}).");
                    return;
                }
                Console.WriteLine($"[altered] decks admin seed attempt {attempt}/{maxAttempts} failed ({ex.Message}); retrying in 3s...");
                await Task.Delay(TimeSpan.FromSeconds(3), ct);
            }
        }
    });
}

// ===========================================================================
// cardapi — CardApi (local). C# (.NET 11) referential of every card, formats,
// ban lists, Frontier pools, Deckfmt tables, and search index builds.
// Migrations run via one-shot `altered-cardapi-migrations`; seed runs via
// `altered-cardapi-seed`. Uses SeaweedFS S3 when S3:Enabled=true (omitting
// Storage__Buckets__public__Directory so S3ObjectStore is selected); local
// disk directory fallback when S3:Enabled=false.
// ===========================================================================
if (Enabled("cardapi"))
{
    var cardApiRepo = Repo("CardApi");

    var cardApiPgPassword = builder.AddParameter("altered-cardapi-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var cardApiPg = builder.AddPostgres("altered-cardapi-pg", password: cardApiPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-cardapi-pg-data");
    var cardApiDb = cardApiPg.AddDatabase("altered-cardapi-db", "cardapi")
        .WithInitialState(Hidden("Database"));
    const string cardApiConnection = "Host=altered-cardapi-pg;Port=5432;Database=cardapi;Username=postgres;Password=altereddev";

    var cardApiMigrations = builder.AddDockerfile("altered-cardapi-migrations", cardApiRepo, "build/Dockerfile", stage: "migrations")
        .WithArgs("--connection", cardApiConnection)
        .WaitFor(cardApiDb);

    var seedArgs = new List<string> { "import-cardsdata", "--release" };
    if (builder.Configuration["CardApi:SeedTag"] is { Length: > 0 } seedTag) seedArgs.Add(seedTag);
    seedArgs.Add("--if-empty");
    var cardApiSeed = builder.AddDockerfile("altered-cardapi-seed", cardApiRepo, "build/Dockerfile", stage: "app")
        .WithArgs([.. seedArgs])
        .WithEnvironment("ConnectionStrings__cards", cardApiConnection)
        .WithEnvironment("CardsData__Directory", "/data/cardsdata")
        .WithVolume("altered-cardapi-cardsdata", "/data/cardsdata")
        .WaitFor(cardApiDb)
        .WaitForCompletion(cardApiMigrations);

    if (s3Enabled)
    {
        // Omit Storage__Buckets__public__Directory so ReleaseSeed selects S3ObjectStore (SeaweedFS).
        cardApiSeed
            .WithEnvironment("Storage__Endpoint", S3InternalUrl)
            .WithEnvironment("Storage__Region", S3Region)
            .WithEnvironment("Storage__Buckets__public__Name", FormatsBucket)
            .WithEnvironment("Storage__Buckets__public__PublicUrl", $"{S3PublicUrl}/{FormatsBucket}")
            .WithEnvironment("Storage__Buckets__public__AccessKey", S3AccessKey)
            .WithEnvironment("Storage__Buckets__public__SecretKey", S3SecretKey);

        if (s3InitApp is not null)
        {
            cardApiSeed.WaitForCompletion(s3InitApp);
        }
        if (s3App is not null)
        {
            cardApiSeed.WithReferenceRelationship(s3App.Resource);
        }
    }
    else
    {
        cardApiSeed
            .WithEnvironment("Storage__Buckets__public__Directory", "/data/public")
            .WithEnvironment("Storage__Buckets__public__PublicUrl", CardApiPublicStorageUrl)
            .WithBindMount(cardApiPublicDir, "/data/public");
    }

    WithLocalTlsTrust(cardApiSeed, addS3Host: true, addAuthHost: false);

    var cardApi = builder.AddDockerfile("altered-cardapi", cardApiRepo, "build/Dockerfile", stage: "app")
        .WithHttpEndpoint(port: 8008, targetPort: 8080, name: "http")
        .WithEnvironment("ConnectionStrings__cards", cardApiConnection)
        .WithEnvironment("Database__MigrateOnStartup", "false")
        .WithEnvironment("ApiKeys__Admin", "dev-admin-key")
        .WithEnvironment("CardsData__Directory", "/data/cardsdata")
        .WithVolume("altered-cardapi-cardsdata", "/data/cardsdata")
        .WithEnvironment("Storage__Buckets__cdn__Directory", "/data/cdn")
        .WithEnvironment("Storage__Buckets__cdn__PublicUrl", CardApiCdnPublicUrl)
        .WithEnvironment("Cdn__Directory", "/data/cdn")
        .WithEnvironment("Cdn__PublicUrl", CardApiCdnPublicUrl)
        .WithBindMount(cardApiCdnDir, "/data/cdn")
        .WithEnvironment("DeckApi__BaseUrl", Enabled("deckapi") ? "http://altered-deckapi:8080" : "")
        .WithEnvironment("DeckApi__MaintenanceKey", "dev-maintenance-key")
        .WithEnvironment("SearchApi__BaseUrl", Enabled("uniques") ? searchUrl : "")
        .WithEnvironment("SearchApi__ReloadKey", "dev-reload-key")
        .WaitFor(cardApiDb)
        .WaitForCompletion(cardApiMigrations)
        .WaitForCompletion(cardApiSeed)
        .WithHttpHealthCheck("/healthz")
        .WithUrl(tlsEnabled ? "https://cardapi.altered.local.gd/api/referentials" : "http://cardapi.altered.local.gd:8008/api/referentials", "referentials")
        .WithUrl(tlsEnabled ? "https://cardapi.altered.local.gd/api/formats" : "http://cardapi.altered.local.gd:8008/api/formats", "formats");

    if (s3Enabled)
    {
        // Omit Storage__Buckets__public__Directory so CardApi selects S3ObjectStore (SeaweedFS).
        cardApi
            .WithEnvironment("Storage__Endpoint", S3InternalUrl)
            .WithEnvironment("Storage__Region", S3Region)
            .WithEnvironment("Storage__Buckets__public__Name", FormatsBucket)
            .WithEnvironment("Storage__Buckets__public__PublicUrl", $"{S3PublicUrl}/{FormatsBucket}")
            .WithEnvironment("Storage__Buckets__public__AccessKey", S3AccessKey)
            .WithEnvironment("Storage__Buckets__public__SecretKey", S3SecretKey)
            .WithEnvironment("Storage__Buckets__cdn-backup__Name", CdnBackupBucket)
            .WithEnvironment("Storage__Buckets__cdn-backup__PublicUrl", $"{S3PublicUrl}/{CdnBackupBucket}")
            .WithEnvironment("Storage__Buckets__cdn-backup__AccessKey", S3AccessKey)
            .WithEnvironment("Storage__Buckets__cdn-backup__SecretKey", S3SecretKey);

        if (s3App is not null)
        {
            cardApi.WithReferenceRelationship(s3App.Resource);
        }
    }
    else
    {
        cardApi
            .WithEnvironment("Storage__Buckets__public__Directory", "/data/public")
            .WithEnvironment("Storage__Buckets__public__PublicUrl", CardApiPublicStorageUrl)
            .WithBindMount(cardApiPublicDir, "/data/public");
    }

    WithLocalTlsTrust(cardApi, addS3Host: true);

    var localIndexerBinDir = Path.Combine(appHostDir, ".data", "bin");
    if (File.Exists(Path.Combine(localIndexerBinDir, "cli-indexer")))
    {
        cardApi.WithBindMount(localIndexerBinDir, "/local-bin", isReadOnly: true)
            .WithEnvironment("SearchIndex__IndexerPath", "/local-bin/cli-indexer");
        Console.WriteLine($"[altered] cardapi: using local cli-indexer from {localIndexerBinDir}");
    }

    cardApiPg.WithParentRelationship(cardApi.Resource);
    cardApiMigrations.WithParentRelationship(cardApi.Resource);
    cardApiSeed.WithParentRelationship(cardApi.Resource);
    cardApiResource = cardApi.Resource;
    cardApiApp = cardApi;
    cardApiSeedApp = cardApiSeed;

    var publishedIndex = File.Exists(Path.Combine(cardApiPublicDir, "search", "full_index.tar.zst"));
    var publishedFormats = File.Exists(Path.Combine(cardApiPublicDir, "manifest.json"));
    Console.WriteLine($"[altered] cardapi: public directory {cardApiPublicDir} (index: {(publishedIndex ? "published" : "none yet")}, formats manifest: {(publishedFormats ? "published" : "none yet")}, storage: {(s3Enabled ? "seaweedfs" : "disk")}).");
}

// ===========================================================================
// deckapi — DeckApi (local). C# (.NET 10) replacement of the PHP decks-api.
// Runs EF migrations via one-shot `altered-deckapi-migrations` and uses
// ASPNETCORE_ENVIRONMENT=Production when Tls:Enabled=true.
// ===========================================================================
if (Enabled("deckapi"))
{
    var deckApiRepo = Repo("DeckApi");

    var deckApiPgPassword = builder.AddParameter("altered-deckapi-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var deckApiPg = builder.AddPostgres("altered-deckapi-pg", password: deckApiPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-deckapi-pg-data");
    var deckApiDb = deckApiPg.AddDatabase("altered-deckapi-db", "deckapi")
        .WithInitialState(Hidden("Database"));
    const string deckApiConnection = "Host=altered-deckapi-pg;Port=5432;Database=deckapi;Username=postgres;Password=altereddev";

    var deckApiMigrations = builder.AddDockerfile("altered-deckapi-migrations", deckApiRepo, "build/Dockerfile", stage: "migrations")
        .WithArgs("--connection", deckApiConnection)
        .WaitFor(deckApiDb);

    var deckApi = builder.AddDockerfile("altered-deckapi", deckApiRepo, "build/Dockerfile", stage: "app")
        .WithHttpEndpoint(port: 8006, targetPort: 8080, name: "http")
        .WithContainerRuntimeArgs("--add-host", "host.docker.internal:host-gateway")
        .WithEnvironment("ASPNETCORE_ENVIRONMENT", tlsEnabled ? "Production" : "Development")
        .WithEnvironment("ConnectionStrings__decks", deckApiDb)
        .WithEnvironment("Database__MigrateOnStartup", "false")
        .WithEnvironment("Keycloak__BaseUrl", AuthUrl)
        .WithEnvironment("Keycloak__Realm", "players")
        .WithEnvironment("Auth__RequireDeckScopes", "true")
        .WithEnvironment("UniquesSearch__BaseUrl", builder.Configuration["DeckApi:UniquesSearchUrl"] ?? searchUrl)
        .WithEnvironment("AlteredDraft__BaseUrl", alteredDraftUrl)
        .WithEnvironment("Legacy__BaseUrl", Enabled("decks") ? "http://altered-decks-api" : "")
        .WithEnvironment("Legacy__TimeoutMs", "5000")
        .WithEnvironment("GameApi__BaseUrl", Enabled("gameapi") ? "http://altered-gameapi:8080" : "")
        .WithEnvironment("GameApi__ApiKey", "dev-gameapi-deckapi-key")
        .WithEnvironment("ApiKeys__Maintenance", "dev-maintenance-key")
        .WithEnvironment("ApiKeys__Bga", "dev-bga-key")
        .WithEnvironment("Formats__ConfigUrl", s3Enabled ? $"{S3InternalUrl}/{FormatsBucket}/deck-formats.json" : (Enabled("cardapi") ? $"{CardApiStorageUrl}/deck-formats.json" : ""))
        .WithEnvironment("Formats__ManifestUrl", formatsManifestUrl)
        .WithEnvironment("Deckfmt__ManifestUrl", deckfmtManifestUrl)
        .WithEnvironment("Formats__ConfigRefreshSeconds", (s3Enabled || Enabled("cardapi")) ? "30" : "300")
        .WithReference(deckApiDb)
        .WaitFor(deckApiDb)
        .WaitForCompletion(deckApiMigrations)
        .WithHttpHealthCheck("/healthz")
        .WithUrl(tlsEnabled ? "https://deckapi.altered.local.gd/api/formats" : "http://deckapi.altered.local.gd:8006/api/formats", "formats");

    WithLocalTlsTrust(deckApi, addS3Host: true);

    if (authApp is not null) deckApi.WaitFor(authApp);
    if (s3InitApp is not null) deckApi.WaitForCompletion(s3InitApp);
    if (cardApiSeedApp is not null) deckApi.WaitForCompletion(cardApiSeedApp);
    if (!s3Enabled && cardApiApp is not null) deckApi.WaitFor(cardApiApp);
    if (decksApp is not null) deckApi.WithReferenceRelationship(decksApp.Resource);
    if (cardApiResource is not null) deckApi.WithReferenceRelationship(cardApiResource);
    if (s3App is not null) deckApi.WithReferenceRelationship(s3App.Resource);

    deckApiPg.WithParentRelationship(deckApi.Resource);
    deckApiMigrations.WithParentRelationship(deckApi.Resource);
    deckApiResource = deckApi.Resource;
    deckApiApp = deckApi;

    const string deckApiAdminSeedSql =
        "INSERT INTO users (id, keycloak_id, email, username, created_at, is_admin) " +
        "VALUES (gen_random_uuid(), '11111111-1111-1111-1111-111111111111', 'alice@example.test', 'alice', now(), true) " +
        "ON CONFLICT (keycloak_id) DO UPDATE SET is_admin = true;";

    deckApi.OnResourceReady(async (_, _, ct) =>
    {
        var connectionString = await deckApiDb.Resource.ConnectionStringExpression.GetValueAsync(ct);
        try
        {
            await using var conn = new NpgsqlConnection(connectionString);
            await conn.OpenAsync(ct);
            await using var cmd = new NpgsqlCommand(deckApiAdminSeedSql, conn);
            await cmd.ExecuteNonQueryAsync(ct);
            Console.WriteLine("[altered] deckapi admin seed applied.");
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[altered] deckapi admin seed FAILED ({ex.Message}).");
        }
    });
}

// ===========================================================================
// collection-api — altered-core-collection-api (local). Symfony/API Platform on
// FrankenPHP + Postgres.
// ===========================================================================
if (Enabled("collection"))
{
    var collectionRepo = Repo("altered-core-collection-api");

    var collectionPgPassword = builder.AddParameter("altered-collection-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var collectionPg = builder.AddPostgres("altered-collection-pg", password: collectionPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-collection-pg-data");
    var collectionDb = collectionPg.AddDatabase("altered-collection", "altered_collection")
        .WithInitialState(Hidden("Database"));

    const string collectionDbUrl =
        "postgresql://postgres:altereddev@altered-collection-pg:5432/altered_collection?serverVersion=17&charset=utf8";

    collectionApp = builder.AddDockerfile(
            "altered-collection-api", Path.Combine(appHostDir, "collection"), "Dockerfile", stage: "frankenphp_dev")
        .WithBindMount(collectionRepo, "/app")
        .WithVolume("altered-collection-api-vendor", "/app/vendor")
        .WithHttpEndpoint(port: 8002, targetPort: 80, name: "http")
        .WithEnvironment("APP_ENV", "dev")
        .WithEnvironment("APP_SECRET", "ead983759a87835cc8a76efda0a01149")
        .WithEnvironment("SERVER_NAME", ":80")
        .WithEnvironment("DEFAULT_URI", tlsEnabled ? "https://collection.altered.local.gd" : "http://collection.dev.localhost:8002")
        .WithEnvironment("DATABASE_URL", collectionDbUrl)
        .WithEnvironment("CORS_ALLOW_ORIGIN", "^https?://([a-z0-9-]+\\.)*(localhost|127\\.0\\.0\\.1|dev\\.localhost|altered\\.local\\.gd)(:[0-9]+)?$")
        .WithEnvironment("KEYCLOAK_BASE_URL", AuthUrl)
        .WithEnvironment("KEYCLOAK_REALM", "players")
        .WithEnvironment("KEYCLOAK_CLIENT_ID", "altered-collection")
        .WithEnvironment("KEYCLOAK_CLIENT_SECRET", "dev-altered-collection-secret")
        .WithEnvironment("DEV_AUTH_ENABLED", "true")
        .WithEnvironment("ALTERED_CORE_URL", CardsProdUrl)
        .WithEnvironment("MERCURE_PUBLISHER_JWT_KEY", "!ChangeThisMercureHubJWTSecretKey!")
        .WithEnvironment("MERCURE_SUBSCRIBER_JWT_KEY", "!ChangeThisMercureHubJWTSecretKey!")
        .WithEnvironment("MERCURE_PUBLISHER_JWT_ALG", "HS256")
        .WithEnvironment("MERCURE_SUBSCRIBER_JWT_ALG", "HS256")
        .WithEnvironment("MERCURE_EXTRA_DIRECTIVES", "protocol_version_compatibility 8")
        .WithReference(collectionDb)
        .WaitFor(collectionDb);

    WithLocalTlsTrust(collectionApp);
    collectionPg.WithParentRelationship(collectionApp.Resource);
}

// ===========================================================================
// ownership — AlteredOwnership (local). ASP.NET Core (.NET 10) SPA + minimal API,
// own Postgres + Redis 7. Runs migrations via one-shot `altered-ownership-migrations`.
// NOTE: /health is only mapped in Development (AlteredOwnership.Server/Extensions.cs:113),
// so Production health-checks `/` instead.
// ===========================================================================
if (Enabled("ownership"))
{
    var ownershipRepo = Repo("AlteredOwnership");

    var ownershipPgPassword = builder.AddParameter("altered-ownership-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var ownershipPg = builder.AddPostgres("altered-ownership-pg", password: ownershipPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-ownership-pg-data");
    var ownershipDb = ownershipPg.AddDatabase("altered-ownership-db", "ownershipdb")
        .WithInitialState(Hidden("Database"));
    const string ownershipConnection = "Host=altered-ownership-pg;Port=5432;Database=ownershipdb;Username=postgres;Password=altereddev";

    var ownershipMigrations = builder.AddDockerfile("altered-ownership-migrations", ownershipRepo, "build/Dockerfile", stage: "migrations")
        .WithArgs("--connection", ownershipConnection)
        .WithEnvironment("InitialAdmins__KeycloakIds", "11111111-1111-1111-1111-111111111111")
        .WaitFor(ownershipDb);

    var ownershipRedis = builder.AddRedis("altered-ownership-redis")
        .WithImageTag("7");

    var ownership = builder.AddDockerfile("altered-ownership", ownershipRepo, "build/Dockerfile", stage: "app")
        .WithHttpEndpoint(port: 8003, targetPort: 8080, name: "http")
        .WithEnvironment("ASPNETCORE_ENVIRONMENT", tlsEnabled ? "Production" : "Development")
        .WithEnvironment("ConnectionStrings__ownershipdb", ownershipDb)
        .WithEnvironment("ConnectionStrings__cache", ownershipRedis)
        .WithEnvironment("Keycloak__Authority", $"{AuthUrl}/realms/players")
        .WithEnvironment("Keycloak__ClientId", "ownership-frontend")
        .WithEnvironment("Keycloak__ClientSecret", "preprod-ownership-frontend-secret")
        .WithEnvironment("KeycloakAdmin__ClientId", "players-readonly-svc")
        .WithEnvironment("KeycloakAdmin__ClientSecret", "dev-players-readonly-svc-secret")
        .WithEnvironment("KeycloakAdmin__Realm", "players")
        .WithEnvironment("ExternalHosts__AuthBase", AuthUrl)
        .WithEnvironment("ExternalHosts__ReunionWebBase", websitePublicUrl)
        .WithEnvironment("ExternalHosts__ReunionCspSource", websitePublicUrl)
        .WithEnvironment("ExternalHosts__CardsApiBase", CardsProdUrl)
        // Program.cs:98 calls `new Uri(externalHosts.BgaApiBase)` unconditionally — never pass empty string.
        .WithEnvironment("ExternalHosts__BgaApiBase", Enabled("bga") ? "http://altered-bga-api:8080" : "http://localhost:8007")
        .WithEnvironment("BgaApi__ApiKey", "dev-ownership-key")
        .WithEnvironment("InitialAdmins__KeycloakIds", "11111111-1111-1111-1111-111111111111")
        .WaitFor(ownershipDb)
        .WaitFor(ownershipRedis)
        .WaitForCompletion(ownershipMigrations)
        .WithHttpHealthCheck(tlsEnabled ? "/" : "/health")
        .WithUrl(tlsEnabled ? "https://ownership.altered.local.gd/" : "http://ownership.altered.local.gd:8003/", "ownership");

    WithLocalTlsTrust(ownership);
    if (authApp is not null) ownership.WaitFor(authApp);
    ownershipResource = ownership.Resource;

    ownershipPg.WithParentRelationship(ownership.Resource);
    ownershipMigrations.WithParentRelationship(ownership.Resource);
    ownershipRedis.WithParentRelationship(ownership.Resource);
}

// ===========================================================================
// uniques — SearchApi (local). Rust/Axum search over every card, kept in memory.
//
// Dev Dockerfile contract (SearchApi/docker/dev/Dockerfile): the checkout is bind-mounted
// at /app and `cargo run -p uniques-http-api --release` builds it into the target volume.
// Listens on PORT=8080 (`GET /healthz`, `/api/v2/*`, `POST /internal/reload`); the port only
// opens once the index is loaded.
//
// CardApi publishes three things to its public bucket, all picked up without a restart: the
// format files, the full index and, between two full indexes, the overlay (`nonunique.tar.zst`).
// ===========================================================================
if (Enabled("uniques"))
{
    var searchApiRepo = SearchApiRepo();

    // CardApi's public bucket: SeaweedFS, or the /storage/public that CardApi serves itself without S3.
    var publicBucketUrl = s3Enabled ? $"{S3InternalUrl}/{FormatsBucket}" : CardApiStorageUrl;
    const string indexObject = "search/full_index.tar.zst";

    var uniquesApi = builder.AddDockerfile("altered-uniques-api", Path.Combine(searchApiRepo, "docker", "dev"))
        .WithBindMount(searchApiRepo, "/app")
        .WithVolume("altered-uniques-api-target", "/app/target")
        .WithVolume("altered-uniques-api-cache", "/var/cache/uniques-http-api")
        .WithHttpEndpoint(port: 8005, targetPort: 8080, name: "http")
        .WithHttpHealthCheck("/healthz", endpointName: "http")
        // Everything is set here: an APP_ENV without a config file ignores the checkout's own config/local.toml.
        .WithEnvironment("APP_ENV", "aspire")
        .WithEnvironment("PORT", "8080")
        .WithEnvironment("INDEX__HTTP__CACHE_DIR", "/var/cache/uniques-http-api")
        .WithEnvironment("INDEX__RELOAD__ENABLED", "true")
        .WithEnvironment("INDEX__RELOAD__API_KEY", "dev-reload-key")
        .WithUrl($"{searchPublicUrl}/api/v2/cards?limit=1", "cards (sample)");

    // Index: Uniques:IndexPath, else the one of the local CardApi, else Uniques:IndexUrl (default: production).
    string? hostIndexPath = null;
    if (builder.Configuration["Uniques:IndexPath"] is { Length: > 0 } configuredIndexPath)
    {
        hostIndexPath = Path.GetFullPath(Path.Combine(searchApiRepo, configuredIndexPath));
        if (!Path.Exists(hostIndexPath))
        {
            Console.WriteLine($"[altered] uniques: Uniques:IndexPath '{hostIndexPath}' not found; falling back to the next available index source.");
            hostIndexPath = null;
        }
    }

    var hasPublishedIndex = s3Enabled
        || (cardApiApp is not null && File.Exists(Path.Combine(cardApiPublicDir, "search", "full_index.tar.zst")));
    var reloadIntervalSecs = "15";
    if (hostIndexPath is not null)
    {
        var isDirectory = Directory.Exists(hostIndexPath);
        uniquesApi
            .WithBindMount(isDirectory ? hostIndexPath : Path.GetDirectoryName(hostIndexPath)!, "/index", isReadOnly: true)
            .WithEnvironment("INDEX__SOURCE", "disk")
            .WithEnvironment("INDEX__PATH", isDirectory ? "/index" : $"/index/{Path.GetFileName(hostIndexPath)}");
        Console.WriteLine($"[altered] uniques: using local index {hostIndexPath}");
    }
    else
    {
        var indexUrl = $"{publicBucketUrl}/{indexObject}";
        if (!hasPublishedIndex)
        {
            indexUrl = builder.Configuration["Uniques:IndexUrl"] is { Length: > 0 } customIndexUrl
                ? customIndexUrl
                : $"https://altered-reunion-formats-prod.s3.fr-par.scw.cloud/{indexObject}";
            reloadIntervalSecs = cardApiApp is null ? "300" : "15";
        }

        uniquesApi
            .WithEnvironment("INDEX__SOURCE", "http")
            .WithEnvironment("INDEX__HTTP__URL", indexUrl);
        Console.WriteLine($"[altered] uniques: using index over HTTP ({indexUrl})");
    }

    uniquesApi.WithEnvironment("INDEX__RELOAD__INTERVAL_SECS", reloadIntervalSecs);
    if (cardApiApp is not null && (hostIndexPath is not null || !hasPublishedIndex))
    {
        // SearchApi looks for the overlay next to its index; this index is not in CardApi's bucket.
        uniquesApi.WithEnvironment("INDEX__OVERLAY__URL", $"{publicBucketUrl}/search/nonunique.tar.zst");
    }

    // Formats: Uniques:FormatsDirectory, else the ones of the local CardApi, else SearchApi/formats.
    string? diskFormatsDir = null;
    if (builder.Configuration["Uniques:FormatsDirectory"] is { Length: > 0 } privateFormatsDir)
    {
        if (File.Exists(Path.Combine(privateFormatsDir, "manifest.json")))
        {
            diskFormatsDir = privateFormatsDir;
        }
        else
        {
            Console.WriteLine($"[altered] uniques: Uniques:FormatsDirectory '{privateFormatsDir}' has no manifest.json; falling back to the next available formats.");
        }
    }

    if (diskFormatsDir is null && !s3Enabled)
    {
        diskFormatsDir = File.Exists(Path.Combine(cardApiPublicDir, "manifest.json"))
            ? cardApiPublicDir
            : Path.Combine(searchApiRepo, "formats");
    }

    if (diskFormatsDir is not null)
    {
        uniquesApi
            .WithBindMount(diskFormatsDir, "/formats", isReadOnly: true)
            .WithEnvironment("FORMATS__SOURCE__TYPE", "disk")
            .WithEnvironment("FORMATS__SOURCE__PATH", "/formats")
            .WithEnvironment("FORMATS__RELOAD_INTERVAL_SECS", "5");
        Console.WriteLine($"[altered] uniques: using formats from {diskFormatsDir}");
    }
    else
    {
        uniquesApi
            .WithEnvironment("FORMATS__SOURCE__TYPE", "http")
            .WithEnvironment("FORMATS__SOURCE__MANIFEST_URL", $"{publicBucketUrl}/manifest.json")
            .WithEnvironment("FORMATS__RELOAD_INTERVAL_SECS", "15");
        Console.WriteLine($"[altered] uniques: using formats over HTTP ({publicBucketUrl}/manifest.json)");
    }

    WithLocalTlsTrust(uniquesApi, addS3Host: true, addAuthHost: false);

    if (s3InitApp is not null)
    {
        uniquesApi.WaitForCompletion(s3InitApp).WithReferenceRelationship(s3App!.Resource);
    }
    if (cardApiSeedApp is not null)
    {
        uniquesApi.WaitForCompletion(cardApiSeedApp);
    }
    if (!s3Enabled && cardApiApp is not null && hostIndexPath is null && hasPublishedIndex)
    {
        uniquesApi.WaitFor(cardApiApp);
    }

    uniquesApiResource = uniquesApi.Resource;
    decksApp?.WithEnvironment("UNIQUES_SEARCH_API_URL", searchUrl);
    cardApiApp?.WithReferenceRelationship(uniquesApiResource);
    deckApiApp?.WithReferenceRelationship(uniquesApiResource);
}

// ===========================================================================
// uniques-ui — SearchApi/demo-ui (local). Vite 6 + React 19 HMR dev server.
// Published directly on 0.0.0.0:8004 so HMR WebSockets line up; Traefik also
// exposes https://uniques-ui.altered.local.gd (rewriting Host: localhost).
// ===========================================================================
if (Enabled("uniques-ui"))
{
    var uniquesUiRepo = SearchApiRepo();

    var nmLock = Path.Combine(uniquesUiRepo, "demo-ui", "package-lock.json");
    var nmTag = File.Exists(nmLock)
        ? Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(nmLock)))[..8].ToLowerInvariant()
        : "default";
    var nmVolume = $"altered-uniques-ui-node-modules-{nmTag}";
    PruneStaleVolumes("altered-uniques-ui-node-modules-", keep: nmVolume);

    var uniquesUi = builder.AddDockerfile("altered-uniques-ui", Path.Combine(uniquesUiRepo, "demo-ui"), "docker/dev/Dockerfile")
        .WithBindMount(Path.Combine(uniquesUiRepo, "demo-ui"), "/app")
        .WithVolume(nmVolume, "/app/node_modules")
        .WithContainerRuntimeArgs("-p", "0.0.0.0:8004:8004")
        .WithEnvironment("VITE_API_BASE_URL", searchPublicUrl)
        .WithUrl("http://localhost:8004/", "demo-ui");

    if (uniquesApiResource is not null) uniquesUi.WithReferenceRelationship(uniquesApiResource);
}

// ===========================================================================
// bga — altered-bga-api (local). Board Game Arena gateway.
// ===========================================================================
if (Enabled("bga"))
{
    var bgaRepo = Repo("altered-bga-api");

    var bgaPgPassword = builder.AddParameter("altered-bga-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var bgaPg = builder.AddPostgres("altered-bga-pg", password: bgaPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-bga-pg-data");
    var bgaDb = bgaPg.AddDatabase("altered-bga-db", "bgadb")
        .WithInitialState(Hidden("Database"));
    const string bgaConnection = "Host=altered-bga-pg;Port=5432;Database=bgadb;Username=postgres;Password=altereddev";

    var bgaMigrations = builder.AddDockerfile("altered-bga-migrations", bgaRepo, "build/Dockerfile", stage: "migrations")
        .WithArgs("--connection", bgaConnection)
        .WaitFor(bgaDb);

    var bga = builder.AddDockerfile("altered-bga-api", bgaRepo, "build/Dockerfile", stage: "app")
        .WithHttpEndpoint(port: 8007, targetPort: 8080, name: "http")
        .WithContainerRuntimeArgs("--add-host", "host.docker.internal:host-gateway")
        .WithEnvironment("ASPNETCORE_ENVIRONMENT", tlsEnabled ? "Production" : "Development")
        .WithEnvironment("ConnectionStrings__bgadb", bgaConnection)
        .WithEnvironment("Upstream__BaseUrl", Enabled("deckapi") ? "http://altered-deckapi:8080"
            : Enabled("decks") ? "http://altered-decks-api:80" : "https://decks.alteredcore.org")
        .WithEnvironment("DeckApi__BaseUrl", Enabled("deckapi") ? "http://altered-deckapi:8080" : "")
        .WithEnvironment("DeckApi__ApiKey", "dev-bga-key")
        .WithEnvironment("UniquesSearch__BaseUrl",
            !Enabled("uniques") && builder.Configuration["Bga:UniquesSearchUrl"] is { Length: > 0 } bgaSearchUrl
                ? bgaSearchUrl
                : searchUrl)
        .WithEnvironment("Ownership__BaseUrl", Enabled("ownership") ? "http://altered-ownership:8080" : "")
        .WithEnvironment("AlteredDraft__BaseUrl", alteredDraftUrl)
        .WithEnvironment("KeycloakAdmin__BaseUrl", AuthUrl)
        .WithEnvironment("KeycloakAdmin__Realm", "players")
        .WithEnvironment("KeycloakAdmin__ClientId", "players-readonly-svc")
        .WithEnvironment("KeycloakAdmin__ClientSecret", "dev-players-readonly-svc-secret")
        .WithEnvironment("Deckfmt__ManifestUrl", deckfmtManifestUrl)
        .WithEnvironment("ApiKeys__EndGame", "dev-endgame-key")
        .WithEnvironment("ApiKeys__Ownership", "dev-ownership-key")
        .WithEnvironment("ApiKeys__GameSync", "dev-gamesync-key")
        .WaitFor(bgaDb)
        .WaitForCompletion(bgaMigrations)
        .WithHttpHealthCheck("/healthz")
        .WithUrl(tlsEnabled ? "https://bga-api.altered.local.gd/healthz" : "http://localhost:8007/healthz", "health");

    WithLocalTlsTrust(bga);

    if (s3InitApp is not null) bga.WaitForCompletion(s3InitApp);
    if (cardApiSeedApp is not null) bga.WaitForCompletion(cardApiSeedApp);
    if (!s3Enabled && cardApiApp is not null) bga.WaitFor(cardApiApp);
    if (s3App is not null) bga.WithReferenceRelationship(s3App.Resource);
    if (cardApiResource is not null) bga.WithReferenceRelationship(cardApiResource);
    if (authApp is not null) bga.WithReferenceRelationship(authApp.Resource);
    if (deckApiResource is not null) bga.WithReferenceRelationship(deckApiResource);
    if (decksApp is not null) bga.WithReferenceRelationship(decksApp.Resource);
    if (ownershipResource is not null) bga.WithReferenceRelationship(ownershipResource);
    if (uniquesApiResource is not null) bga.WithReferenceRelationship(uniquesApiResource);
    bgaPg.WithParentRelationship(bga.Resource);
    bgaMigrations.WithParentRelationship(bga.Resource);
    bgaResource = bga.Resource;
}

// ===========================================================================
// gameapi — GameApi (local). Consolidates BGA games + serves tournament stats
// and Altered Arena game archives (stored in SeaweedFS `altered-gameapi-archives`).
// ===========================================================================
if (Enabled("gameapi"))
{
    var gameApiRepo = Repo("GameApi");

    var gameApiPgUser = builder.AddParameter("altered-gameapi-db-user", "gameapi")
        .WithInitialState(Hidden("Parameter"));
    var gameApiPgPassword = builder.AddParameter("altered-gameapi-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var gameApiPg = builder.AddPostgres("altered-gameapi-pg", userName: gameApiPgUser, password: gameApiPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-gameapi-pg-data");
    var gameApiDb = gameApiPg.AddDatabase("altered-gameapi-db", "gameapi")
        .WithInitialState(Hidden("Database"));
    const string gameApiConnection = "Host=altered-gameapi-pg;Port=5432;Database=gameapi;Username=gameapi;Password=altereddev";

    var gameApiMigrations = builder.AddDockerfile("altered-gameapi-migrations", gameApiRepo, "build/Dockerfile", stage: "migrations")
        .WithArgs("--connection", gameApiConnection)
        .WaitFor(gameApiDb);

    if (!Enabled("bga"))
    {
        Console.WriteLine("[altered] WARNING: gameapi is enabled while bga is disabled; setting AlteredBgaApi__BaseUrl=http://localhost:8007 (GameApi/Program.cs:25 requires a non-empty value).");
    }

    var gameApi = builder.AddDockerfile("altered-gameapi", gameApiRepo, "build/Dockerfile", stage: "app")
        .WithHttpEndpoint(port: 8009, targetPort: 8080, name: "http")
        .WithEnvironment("ASPNETCORE_ENVIRONMENT", tlsEnabled ? "Production" : "Development")
        .WithEnvironment("ConnectionStrings__gameapidb", gameApiConnection)
        .WithEnvironment("AlteredBgaApi__BaseUrl", Enabled("bga") ? "http://altered-bga-api:8080" : "http://localhost:8007")
        .WithEnvironment("AlteredBgaApi__ApiKey", "dev-gamesync-key")
        .WithEnvironment("Keycloak__Authority", $"{AuthUrl}/realms/players")
        .WithEnvironment("ApiKeys__Adjustment", "dev-adjustment-key")
        .WithEnvironment("ApiKeys__DeckApi", "dev-gameapi-deckapi-key")
        .WithEnvironment("ApiKeys__GameServer", "dev-gameserver-key")
        .WithEnvironment("ApiKeys__Lobby", "dev-lobby-key")
        .WithEnvironment("Deckfmt__ManifestUrl", deckfmtManifestUrl)
        .WaitFor(gameApiDb)
        .WaitForCompletion(gameApiMigrations)
        .WithHttpHealthCheck("/healthz")
        .WithUrl(tlsEnabled ? "https://gameapi.altered.local.gd/healthz" : "http://localhost:8009/healthz", "health");

    if (s3Enabled)
    {
        gameApi
            .WithEnvironment("Archives__Storage", "s3")
            .WithEnvironment("Archives__S3__ServiceUrl", S3InternalUrl)
            .WithEnvironment("Archives__S3__Region", S3Region)
            .WithEnvironment("Archives__S3__Bucket", ArchivesBucket)
            .WithEnvironment("Archives__S3__AccessKey", S3AccessKey)
            .WithEnvironment("Archives__S3__SecretKey", S3SecretKey);

        if (s3InitApp is not null) gameApi.WaitForCompletion(s3InitApp);
        if (s3App is not null) gameApi.WithReferenceRelationship(s3App.Resource);
    }

    if (cardApiSeedApp is not null) gameApi.WaitForCompletion(cardApiSeedApp);
    if (!s3Enabled && cardApiApp is not null) gameApi.WaitFor(cardApiApp);

    WithLocalTlsTrust(gameApi);

    if (authApp is not null) gameApi.WaitFor(authApp);
    if (bgaResource is not null) gameApi.WithReferenceRelationship(bgaResource);
    if (cardApiResource is not null) gameApi.WithReferenceRelationship(cardApiResource);

    gameApiPg.WithParentRelationship(gameApi.Resource);
    gameApiMigrations.WithParentRelationship(gameApi.Resource);
    gameApiResource = gameApi.Resource;
}

// ===========================================================================
// website — alteredcore-website (Rust/Axum + Angular 22), backed by MySQL 8.0 (matching prod
// AlteredOps). Calls SearchApi over HTTP (UNIQUES_API_URL) for the Unique cards.
//
// Dev Dockerfile contract (alteredcore-website/docker/dev/Dockerfile):
//   - Build context: `alteredcore-website/docker/dev`
//   - Bind mount at runtime: /workspace/alteredcore-website (read-write checkout)
//   - Persistent volumes:
//       altered-website-cargo-target                      -> /workspace/alteredcore-website/backend/server/target
//       altered-website-frontend-node-modules-<tag>       -> /workspace/alteredcore-website/frontend/node_modules
//       altered-website-card-renderer-node-modules-<tag>  -> /workspace/alteredcore-website/shared/card-renderer/node_modules
//   - Listens on PORT=8080 (`GET /healthz/live`, `GET /healthz/ready`, `/`, `/api/v1/*`, `/api/*`).
// ===========================================================================
if (Enabled("website"))
{
    var websiteRepo = Repo("alteredcore-website");

    var websiteDbPassword = builder.AddParameter("altered-website-db-password", "root", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var websiteDb = builder.AddMySql("altered-website-db", websiteDbPassword)
        .WithImage("mysql", "8.0")
        .WithEnvironment("MYSQL_DATABASE", "alteredcore")
        .WithEnvironment("MYSQL_USER", "alteredcore")
        .WithEnvironment("MYSQL_PASSWORD", "alteredcore")
        .WithEnvironment("DB_PREFIX", "dev_")
        .WithBindMount(Path.Combine(websiteRepo, "sql"), "/tmp/sql", isReadOnly: true)
        .WithBindMount(
            Path.Combine(websiteRepo, "docker", "init-db.sh"),
            "/docker-entrypoint-initdb.d/01-schema.sh",
            isReadOnly: true)
        .WithDataVolume("altered-website-mysql-data");

    var frontendLock = Path.Combine(websiteRepo, "frontend", "package-lock.json");
    var frontendNmTag = File.Exists(frontendLock)
        ? Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(frontendLock)))[..8].ToLowerInvariant()
        : "default";
    var frontendNmVolume = $"altered-website-frontend-node-modules-{frontendNmTag}";
    PruneStaleVolumes("altered-website-frontend-node-modules-", keep: frontendNmVolume);

    var cardRendererLock = Path.Combine(websiteRepo, "shared", "card-renderer", "package-lock.json");
    var cardRendererNmTag = File.Exists(cardRendererLock)
        ? Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(cardRendererLock)))[..8].ToLowerInvariant()
        : "default";
    var cardRendererNmVolume = $"altered-website-card-renderer-node-modules-{cardRendererNmTag}";
    PruneStaleVolumes("altered-website-card-renderer-node-modules-", keep: cardRendererNmVolume);

    var websiteEncryptionKey = builder.Configuration["Website:EncryptionKey"]
        ?? Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("altered-local-dev-encryption-key"))).ToLowerInvariant();
    var website = builder.AddDockerfile("altered-website", Path.Combine(websiteRepo, "docker", "dev"))
        .WithBindMount(websiteRepo, "/workspace/alteredcore-website")
        .WithVolume("altered-website-cargo-target", "/workspace/alteredcore-website/backend/server/target")
        .WithVolume(frontendNmVolume, "/workspace/alteredcore-website/frontend/node_modules")
        .WithVolume(cardRendererNmVolume, "/workspace/alteredcore-website/shared/card-renderer/node_modules")
        .WithHttpEndpoint(port: 18181, targetPort: 8080, name: "http")
        .WithHttpHealthCheck("/healthz/ready", endpointName: "http")
        .WithEnvironment("BIND_ADDR", "0.0.0.0")
        .WithEnvironment("PORT", "8080")
        .WithEnvironment("AC_SITE_ROOT", "/workspace/alteredcore-website")
        .WithEnvironment("AC_STATIC_DIR", "/workspace/alteredcore-website")
        .WithEnvironment("UPLOADS_DIR", "/workspace/alteredcore-website/uploads")
        .WithEnvironment("SQL_DIR", "/workspace/alteredcore-website/sql")
        .WithEnvironment("DATA_DIR", "/workspace/alteredcore-website/data")
        .WithEnvironment("AC_FEATURES_MANIFEST", "/workspace/alteredcore-website/includes/features-manifest.json")
        // Keycloak OIDC & token encryption (dev-only secrets matching AlteredAuth/dev/realm-export.json)
        .WithEnvironment("KC_URL", AuthUrl)
        .WithEnvironment("KC_REALM", "players")
        .WithEnvironment("KC_CLIENT_ID", "main-site")
        .WithEnvironment("KC_CLIENT_SECRET", "dev-main-site-secret")
        .WithEnvironment("KC_SCOPES", "openid profile email read-decks write-deck read-collection bga-game-history")
        .WithEnvironment("ENCRYPTION_KEY", websiteEncryptionKey)
        .WithEnvironment("STORE_KC_USER_DATA", "true")
        .WithEnvironment("LOCAL_ALLOW_REGISTER", "true")
        .WithEnvironment("COLLECTION_MODE", "true")
        .WithEnvironment("SHOW_NEWSLETTER", "false")
        // Site & proxy metadata
        .WithEnvironment("BASE_URL", "")
        .WithEnvironment("SITE_NAME", "AlteredCore")
        .WithEnvironment("SITE_URL", websitePublicUrl)
        .WithEnvironment("FORCE_HTTPS", tlsEnabled ? "true" : "false")
        .WithEnvironment("TRUSTED_PROXIES", "127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16")
        // Internal & public upstream service URLs (strict internal-alias vs browser-public split)
        .WithEnvironment("CARDS_API_URL", CardsProdUrl)
        .WithEnvironment("CDN_URL", "https://cdn.alteredcore.org")
        .WithEnvironment("UNIQUES_API_URL", searchUrl)
        .WithEnvironment("UNIQUES_API_PUBLIC_URL", searchPublicUrl)
        .WithEnvironment("DECKS_API_URL", "http://altered-deckapi:8080")
        .WithEnvironment("DECKS_API_MAINTENANCE_KEY", "dev-maintenance-key")
        .WithEnvironment("COMMUNITY_CDN_URL", "http://altered-cardapi:8080/storage/cdn")
        .WithEnvironment("COMMUNITY_CDN_PUBLIC_URL", CardApiCdnPublicUrl)
        .WithEnvironment("OWNERSHIP_API_URL", "http://altered-ownership:8080")
        .WithEnvironment("OWNERSHIP_WEB_URL", tlsEnabled ? "https://ownership.altered.local.gd" : "http://ownership.altered.local.gd:8003")
        .WithEnvironment("COLLECTION_API_URL", "http://altered-collection-api:80")
        .WithEnvironment("CARDAPI_URL", "http://altered-cardapi:8080")
        .WithEnvironment("CARDAPI_PUBLIC_URL", tlsEnabled ? "https://cardapi.altered.local.gd" : "http://localhost:8008")
        .WithEnvironment("CARDAPI_ADMIN_KEY", "dev-admin-key")
        .WithEnvironment("FORMATS_MANIFEST_URL", formatsManifestUrl)
        .WithEnvironment("TOURNAMENTS_API_URL", Enabled("gameapi") ? "http://altered-gameapi:8080" : "")
        .WithEnvironment("TOURNAMENTS_API_KEY", "dev-adjustment-key")
        .WithEnvironment("GITHUB_REPO", "Altered-Community/community-feedback")
        .WithUrlForEndpoint("http", url =>
        {
            url.DisplayText = "website";
            url.Url = "/";
        });

    website
        .WithEnvironment("DB_HOST", "altered-website-db")
        .WithEnvironment("DB_PORT", "3306")
        .WithEnvironment("DB_NAME", "alteredcore")
        .WithEnvironment("DB_USER", "alteredcore")
        .WithEnvironment("DB_PASS", "alteredcore")
        .WithEnvironment("DB_PREFIX", "dev_")
        .WithEnvironment("AC_INIT_ADMIN_PASSWORD", "admin")
        .WithEnvironment("AC_STACK_SEED", "1")
        .WithEnvironment("AC_STACK_MIRROR", "1")
        .WaitFor(websiteDb);

    if (tlsEnabled)
    {
        website
            .WithUrl(websitePublicUrl, "website (https)");
    }

    if (Enabled("newsletter"))
    {
        website
            .WithEnvironment("SHOW_NEWSLETTER", "true")
            .WithEnvironment("LISTMONK_URL", "http://altered-newsletter:9000")
            .WithEnvironment("LISTMONK_API_USER", "kc-sync")
            .WithEnvironment("LISTMONK_API_TOKEN", builder.Configuration["Newsletter:ListmonkApiToken"] ?? "");
    }

    WithLocalTlsTrust(website, addS3Host: true);

    if (gameApiResource is not null) website.WithReferenceRelationship(gameApiResource);
    if (cardApiResource is not null) website.WithReferenceRelationship(cardApiResource);
    if (uniquesApiResource is not null) website.WithReferenceRelationship(uniquesApiResource);

    websiteDb.WithParentRelationship(website.Resource);

    const string websiteAdminSeedSql =
        "INSERT INTO dev_users (kc_sub, is_admin, group_id) " +
        "VALUES ('11111111-1111-1111-1111-111111111111', 1, 1) " +
        "ON DUPLICATE KEY UPDATE is_admin = 1, group_id = 1;";

    websiteDb.OnResourceReady(async (_, _, ct) =>
    {
        var connectionString = await websiteDb.Resource.ConnectionStringExpression.GetValueAsync(ct)
            + ";Database=alteredcore";

        const int maxAttempts = 10;
        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                await using var conn = new MySqlConnection(connectionString);
                await conn.OpenAsync(ct);
                await using var cmd = new MySqlCommand(websiteAdminSeedSql, conn);
                await cmd.ExecuteNonQueryAsync(ct);
                Console.WriteLine("[altered] website admin seed applied.");
                return;
            }
            catch (Exception ex)
            {
                if (attempt == maxAttempts)
                {
                    Console.WriteLine($"[altered] website admin seed FAILED after {maxAttempts} attempts ({ex.Message}).");
                    return;
                }
                Console.WriteLine($"[altered] website admin seed attempt {attempt}/{maxAttempts} failed ({ex.Message}); retrying in 3s...");
                await Task.Delay(TimeSpan.FromSeconds(3), ct);
            }
        }
    });
}

// ===========================================================================
// draft — altered-draft (optional). Postgres with wal2json + logical WAL,
// one-shot migrations, Node/Express app, and self-hosted supabase/realtime.
// ===========================================================================
if (Enabled("draft"))
{
    var draftRepo = Repo("altered-draft");
    const string draftDbUrl = "postgres://altered_draft:altereddev@altered-draft-pg:5432/altered_draft";
    const string draftRealtimeJwtSecret = "dev-realtime-jwt-secret-at-least-32-chars!!";
    var draftPublicUrl = tlsEnabled ? "https://draft.altered.local.gd" : "http://localhost:8010";

    var draftPg = builder.AddDockerfile("altered-draft-pg", Path.Combine(appHostDir, "draft-pg"))
        .WithArgs("postgres", "-c", "wal_level=logical")
        .WithEnvironment("POSTGRES_DB", "altered_draft")
        .WithEnvironment("POSTGRES_USER", "altered_draft")
        .WithEnvironment("POSTGRES_PASSWORD", "altereddev")
        .WithVolume("altered-draft-pg-data", "/var/lib/postgresql/data");

    var draftMigrations = builder.AddDockerfile("altered-draft-migrations", draftRepo, "build/Dockerfile", stage: "migrations")
        .WithEntrypoint("sh")
        .WithArgs("-c", "set -e; for i in $(seq 1 30); do pg_isready -d \"$DATABASE_URL\" >/dev/null 2>&1 && break; sleep 1; done; for f in *.sql; do psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 -f \"$f\"; done")
        .WithEnvironment("DATABASE_URL", draftDbUrl)
        .WaitFor(draftPg);

    var draft = builder.AddDockerfile("altered-draft", draftRepo, "build/Dockerfile", stage: "app")
        .WithHttpEndpoint(port: 8010, targetPort: 8080, name: "http")
        .WithEnvironment("DATABASE_URL", draftDbUrl)
        .WithEnvironment("DATABASE_SSL", "false")
        .WithEnvironment("DECKS_API_URL", Enabled("deckapi") ? "http://altered-deckapi:8080" : "")
        .WithEnvironment("KEYCLOAK_ISSUER", $"{AuthUrl}/realms/players")
        .WithEnvironment("KEYCLOAK_CLIENT_ID", "altered-draft")
        .WithEnvironment("KEYCLOAK_CLIENT_SECRET", "dev-altered-draft-secret")
        .WithEnvironment("SEALED_ATTESTATION_SECRET", "dev-sealed-attestation-secret")
        .WithEnvironment("REALTIME_URL", draftPublicUrl)
        .WithEnvironment("REALTIME_API_JWT_SECRET", draftRealtimeJwtSecret)
        .WaitFor(draftPg)
        .WaitForCompletion(draftMigrations)
        .WithUrl(draftPublicUrl, "draft");

    var draftRealtime = builder.AddContainer("altered-draft-realtime", "supabase/realtime", "v2.102.3")
        .WithEndpoint(targetPort: 4000, name: "http")
        .WithEnvironment("PORT", "4000")
        .WithEnvironment("DB_HOST", "altered-draft-pg")
        .WithEnvironment("DB_PORT", "5432")
        .WithEnvironment("DB_USER", "altered_draft")
        .WithEnvironment("DB_PASSWORD", "altereddev")
        .WithEnvironment("DB_NAME", "altered_draft")
        .WithEnvironment("DB_AFTER_CONNECT_QUERY", "SET search_path TO _realtime")
        // AES-128 key — must be exactly 16 bytes.
        .WithEnvironment("DB_ENC_KEY", "1234567890123456")
        .WithEnvironment("SECRET_KEY_BASE", "dev-realtime-secret-key-base-at-least-64-chars-long-0123456789ab")
        .WithEnvironment("API_JWT_SECRET", draftRealtimeJwtSecret)
        .WithEnvironment("METRICS_JWT_SECRET", draftRealtimeJwtSecret)
        .WithEnvironment("ERL_AFLAGS", "-proto_dist inet_tcp")
        .WithEnvironment("DNS_NODES", "''")
        .WithEnvironment("RLIMIT_NOFILE", "10000")
        .WithEnvironment("APP_NAME", "realtime")
        .WithEnvironment("SEED_SELF_HOST", "true")
        .WithEnvironment("SELF_HOST_TENANT_NAME", "altered-draft")
        .WithEnvironment("RUN_JANITOR", "true")
        .WaitFor(draftPg)
        .WaitForCompletion(draftMigrations);

    WithLocalTlsTrust(draft);

    if (authApp is not null) draft.WaitFor(authApp);
    if (deckApiResource is not null) draft.WithReferenceRelationship(deckApiResource);
    draftPg.WithParentRelationship(draft.Resource);
    draftMigrations.WithParentRelationship(draft.Resource);
    draftRealtime.WithParentRelationship(draft.Resource);
}

// ===========================================================================
// access — AlteredAccess (optional). Chiseled read-only container with
// dropped capabilities + Postgres audit log (created automatically on startup).
// ===========================================================================
if (Enabled("access"))
{
    var accessRepo = Repo("AlteredAccess");
    var accessPublicUrl = tlsEnabled ? "https://access.altered.local.gd" : "http://localhost:8011";

    var accessPgUser = builder.AddParameter("altered-access-db-user", "access")
        .WithInitialState(Hidden("Parameter"));
    var accessPgPassword = builder.AddParameter("altered-access-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var accessPg = builder.AddPostgres("altered-access-pg", userName: accessPgUser, password: accessPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-access-pg-data");
    var accessDb = accessPg.AddDatabase("altered-access-db", "access")
        .WithInitialState(Hidden("Database"));
    const string accessConnection = "Host=altered-access-pg;Port=5432;Database=access;Username=access;Password=altereddev";

    var access = builder.AddDockerfile("altered-access", accessRepo, "Dockerfile")
        .WithHttpEndpoint(port: 8011, targetPort: 8080, name: "http")
        .WithContainerRuntimeArgs("--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true")
        .WithEnvironment("ASPNETCORE_ENVIRONMENT", tlsEnabled ? "Production" : "Development")
        .WithEnvironment("App__PublicOrigin", accessPublicUrl)
        .WithEnvironment("Keycloak__Origin", AuthUrl)
        .WithEnvironment("Keycloak__ClientSecret", "dev-altered-access-web-secret")
        .WithEnvironment("Keycloak__AdminClientSecret", "dev-altered-access-svc-secret")
        .WithEnvironment("ConnectionStrings__audit", accessConnection)
        .WaitFor(accessDb)
        .WithHttpHealthCheck("/healthz")
        .WithUrl(accessPublicUrl, "access");

    WithLocalTlsTrust(access);
    if (authApp is not null) access.WaitFor(authApp);
    accessPg.WithParentRelationship(access.Resource);
}

// ===========================================================================
// tumult — TumultEngine (optional). Mirrors AlteredOps services/tumult:
// client (Caddy gateway), lobby (MatchMaking), engine (nextgen-rust), Postgres.
// ===========================================================================
if (Enabled("tumult"))
{
    var tumultRepo = Repo("TumultEngine");
    var tumultPublicUrl = tlsEnabled ? "https://tumult.altered.local.gd" : "http://localhost:8012";
    const string tumultReplayListKey = "dev-tumult-replay-list-key";
    const string tumultLobbyKey = "dev-tumult-lobby-key";

    var tumultPgUser = builder.AddParameter("altered-tumult-db-user", "tumult")
        .WithInitialState(Hidden("Parameter"));
    var tumultPgPassword = builder.AddParameter("altered-tumult-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var tumultPg = builder.AddPostgres("altered-tumult-pg", userName: tumultPgUser, password: tumultPgPassword)
        .WithImageTag(PostgresImageTag)
        .WithDataVolume("altered-tumult-pg-data");
    var tumultDb = tumultPg.AddDatabase("altered-tumult-db", "tumult")
        .WithInitialState(Hidden("Database"));

    var tumultEngine = builder.AddDockerfile(
            "altered-tumult-engine", Path.Combine(tumultRepo, "GameEngine"), "nextgen-rust/Dockerfile")
        .WithContainerRuntimeArgs("--stop-signal", "SIGINT")
        .WithArgs(
            "/app/altered-server",
            "--config", "/app/config/production.toml",
            "--host", "0.0.0.0",
            "--journals", "/data/journals",
            "--archives", "/data/archives",
            "--game-api-url", Enabled("gameapi") ? "http://altered-gameapi:8080" : "")
        .WithVolume("altered-tumult-engine-data", "/data")
        .WithEnvironment("ALTERED_REPLAY_LIST_KEY", tumultReplayListKey)
        .WithEnvironment("ALTERED_LOBBY_KEY", tumultLobbyKey)
        .WithEnvironment("ALTERED_LOBBY_WEBHOOK", "http://altered-tumult-lobby:5300/api/internal/engine-events")
        .WithEnvironment("ALTERED_GAME_API_KEY", "dev-gameserver-key");

    var tumultLobby = builder.AddDockerfile(
            "altered-tumult-lobby", Path.Combine(tumultRepo, "MatchMaking"), "Dockerfile")
        .WithEndpoint(targetPort: 5300, name: "http")
        .WithEnvironment("ASPNETCORE_URLS", "http://0.0.0.0:5300")
        .WithEnvironment("ENGINES", "[{\"id\":\"nextgen-rust\",\"label\":\"Moteur Rust\",\"url\":\"http://altered-tumult-engine:8789\",\"publicUrl\":\"/engine-rs\",\"undo\":false,\"bots\":\"server\",\"uniques\":true}]")
        .WithEnvironment("BETA_ROLE", builder.Configuration["Tumult:BetaRole"] ?? "tumult-beta")
        .WithEnvironment("AUTH_ISSUER", $"{AuthUrl}/realms/players")
        .WithEnvironment("AUTH_CLIENT", "altered-reunion-client")
        .WithEnvironment("LOBBY_POSTGRES", "Host=altered-tumult-pg;Port=5432;Database=tumult;Username=tumult;Password=\"altereddev\";GSS Encryption Mode=Disable")
        .WithEnvironment("REPLAY_LIST_KEY", tumultReplayListKey)
        .WithEnvironment("ENGINE_LOBBY_KEY", tumultLobbyKey)
        .WithEnvironment("GAME_API_URL", Enabled("gameapi") ? "http://altered-gameapi:8080" : "")
        .WithEnvironment("GAME_API_KEY", "dev-lobby-key")
        .WithEnvironment("APP_URL", tumultPublicUrl)
        .WithEnvironment("Logging__LogLevel__Microsoft.EntityFrameworkCore.Database.Command", "Warning")
        .WaitFor(tumultDb);

    var tumultClient = builder.AddDockerfile(
            "altered-tumult-client", tumultRepo, "AlteredClient/Dockerfile")
        .WithHttpEndpoint(port: 8012, targetPort: 8080, name: "http")
        .WithEnvironment("MATCHMAKING", "altered-tumult-lobby:5300")
        .WithEnvironment("ENGINE_RS", "altered-tumult-engine:8789")
        .WithEnvironment("KC_CLIENT_ID", "altered-reunion-client")
        .WithEnvironment("KC_CLIENT_SECRET", "dev-tumult-client-secret")
        .WithEnvironment("KC_UPSTREAM", AuthUrl)
        .WithEnvironment("KC_HOST", AuthHostHeader)
        .WaitFor(tumultLobby)
        .WithUrl(tumultPublicUrl, "tumult");

    WithLocalTlsTrust(tumultEngine, addAuthHost: false);
    WithLocalTlsTrust(tumultLobby);
    WithLocalTlsTrust(tumultClient);

    if (authApp is not null)
    {
        tumultLobby.WaitFor(authApp);
        tumultClient.WithReferenceRelationship(authApp.Resource);
    }
    if (gameApiResource is not null)
    {
        tumultEngine.WithReferenceRelationship(gameApiResource);
        tumultLobby.WithReferenceRelationship(gameApiResource);
    }

    tumultPg.WithParentRelationship(tumultLobby.Resource);
    tumultEngine.WithParentRelationship(tumultClient.Resource);
    tumultLobby.WithParentRelationship(tumultClient.Resource);
}

// ===========================================================================
// newsletter — Listmonk v6.2.0 (optional). Mirrors AlteredOps services/newsletter:
// Postgres 17-alpine, Listmonk (using AlteredOps i18n/static overlays), db-setup,
// and optional kc-sync (requires Newsletter:ListmonkApiToken from the UI).
// Configure Listmonk SMTP in its admin UI as altered-mailpit:1025 (no auth/TLS).
// ===========================================================================
if (Enabled("newsletter"))
{
    var alteredOpsRepo = Repo("AlteredOps");
    var newsletterOpsDir = Path.Combine(alteredOpsRepo, "sync-with-servers", "services", "newsletter");
    var newsletterPublicUrl = tlsEnabled ? "https://newsletter.altered.local.gd" : "http://localhost:8013";

    var newsletterPgUser = builder.AddParameter("altered-newsletter-db-user", "listmonk")
        .WithInitialState(Hidden("Parameter"));
    var newsletterPgPassword = builder.AddParameter("altered-newsletter-db-password", "altereddev", secret: true)
        .WithInitialState(Hidden("Parameter"));
    var newsletterPg = builder.AddPostgres("altered-newsletter-pg", userName: newsletterPgUser, password: newsletterPgPassword)
        .WithImageTag("17-alpine")
        .WithDataVolume("altered-newsletter-pg-data");
    var newsletterDb = newsletterPg.AddDatabase("altered-newsletter-db", "listmonk")
        .WithInitialState(Hidden("Database"));

    var newsletter = builder.AddContainer("altered-newsletter", "listmonk/listmonk", "v6.2.0")
        .WithEntrypoint("sh")
        .WithArgs("-c", "./listmonk --install --idempotent --yes --config '' && ./listmonk --upgrade --yes --config '' && ./listmonk --config '' --i18n-dir /listmonk/custom-i18n --static-dir /listmonk/custom-static")
        .WithHttpEndpoint(port: 8013, targetPort: 9000, name: "http")
        .WithEnvironment("LISTMONK_app__address", "0.0.0.0:9000")
        .WithEnvironment("TZ", "Europe/Paris")
        .WithEnvironment("LISTMONK_db__host", "altered-newsletter-pg")
        .WithEnvironment("LISTMONK_db__port", "5432")
        .WithEnvironment("LISTMONK_db__user", "listmonk")
        .WithEnvironment("LISTMONK_db__password", "altereddev")
        .WithEnvironment("LISTMONK_db__database", "listmonk")
        .WithEnvironment("LISTMONK_db__ssl_mode", "disable")
        .WithEnvironment("LISTMONK_db__max_open", "25")
        .WithEnvironment("LISTMONK_db__max_idle", "25")
        .WithEnvironment("LISTMONK_db__max_lifetime", "300s")
        .WithEnvironment("LISTMONK_ADMIN_USER", "admin")
        .WithEnvironment("LISTMONK_ADMIN_PASSWORD", "altereddev")
        .WithVolume("altered-newsletter-uploads", "/listmonk/uploads")
        .WithBindMount(Path.Combine(newsletterOpsDir, "i18n"), "/listmonk/custom-i18n", isReadOnly: true)
        .WithBindMount(Path.Combine(newsletterOpsDir, "static"), "/listmonk/custom-static", isReadOnly: true)
        .WaitFor(newsletterDb)
        .WithUrl(newsletterPublicUrl, "newsletter");

    var newsletterDbSetup = builder.AddContainer("altered-newsletter-db-setup", "postgres", "17-alpine")
        .WithEntrypoint("sh")
        .WithArgs("-c", "for i in $(seq 1 90); do psql -qAtc 'SELECT 1 FROM subscriber_lists LIMIT 1' >/dev/null 2>&1 && break; sleep 2; done; psql -v ON_ERROR_STOP=1 -q -f /sql/public-signup-attribs.sql -f /sql/kc-sync.sql")
        .WithEnvironment("PGHOST", "altered-newsletter-pg")
        .WithEnvironment("PGUSER", "listmonk")
        .WithEnvironment("PGPASSWORD", "altereddev")
        .WithEnvironment("PGDATABASE", "listmonk")
        .WithBindMount(Path.Combine(newsletterOpsDir, "sql"), "/sql", isReadOnly: true)
        .WaitFor(newsletterDb)
        .WaitFor(newsletter);

    if (builder.Configuration["Newsletter:ListmonkApiToken"] is { Length: > 0 } listmonkApiToken)
    {
        var newsletterKcSync = builder.AddDockerfile("altered-newsletter-kc-sync", Path.Combine(newsletterOpsDir, "kc-sync"))
            .WithEnvironment("PGHOST", "altered-newsletter-pg")
            .WithEnvironment("PGUSER", "listmonk")
            .WithEnvironment("PGPASSWORD", "altereddev")
            .WithEnvironment("PGDATABASE", "listmonk")
            .WithEnvironment("KEYCLOAK_URL", AuthUrl)
            .WithEnvironment("KEYCLOAK_REALM", "players")
            .WithEnvironment("KC_SYNC_CLIENT_ID", "players-readonly-svc")
            .WithEnvironment("KC_SYNC_CLIENT_SECRET", "dev-players-readonly-svc-secret")
            .WithEnvironment("LISTMONK_URL", "http://altered-newsletter:9000")
            .WithEnvironment("LISTMONK_API_USER", "kc-sync")
            .WithEnvironment("LISTMONK_API_TOKEN", listmonkApiToken)
            .WithEnvironment("KC_SYNC_LIST_EN", "Newsletter EN")
            .WithEnvironment("KC_SYNC_LIST_FR", "Newsletter FR")
            .WithEnvironment("KC_SYNC_INTERVAL", "900")
            .WithEnvironment("KC_SYNC_MAX_UNSUBSCRIBE", "20")
            .WithEnvironment("KC_SYNC_DRY_RUN", "true")
            .WaitFor(newsletterDb)
            .WaitForCompletion(newsletterDbSetup)
            .WaitFor(newsletter);

        WithLocalTlsTrust(newsletterKcSync);
        newsletterKcSync.WithParentRelationship(newsletter.Resource);
    }
    else
    {
        Console.WriteLine("[altered] newsletter: kc-sync skipped (set Newsletter:ListmonkApiToken in appsettings.Local.json after creating the kc-sync API user in Listmonk).");
    }

    if (mailpitResource is not null) newsletter.WithReferenceRelationship(mailpitResource);
    newsletterPg.WithParentRelationship(newsletter.Resource);
    newsletterDbSetup.WithParentRelationship(newsletter.Resource);
}

// ===========================================================================
// dbgate — unified web DB client for all enabled project databases.
// ===========================================================================
if (Enabled("auth") || Enabled("decks") || Enabled("deckapi") || Enabled("cardapi") || Enabled("collection")
    || Enabled("ownership") || Enabled("website") || Enabled("bga") || Enabled("gameapi")
    || Enabled("draft") || Enabled("access") || Enabled("tumult") || Enabled("newsletter"))
{
    var dbgateConnections = new List<string>();
    var dbgate = builder.AddContainer("altered-dbgate", "dbgate/dbgate")
        .WithHttpEndpoint(port: 18182, targetPort: 3000, name: "http")
        .WithVolume("altered-dbgate-data", "/root/.dbgate")
        .WithUrl(tlsEnabled ? "https://dbgate.altered.local.gd/" : "http://localhost:18182/", "dbgate");

    void AddPgConnection(string key, string label, string server, string user, string database)
    {
        dbgateConnections.Add(key);
        dbgate
            .WithEnvironment($"LABEL_{key}", label)
            .WithEnvironment($"SERVER_{key}", server)
            .WithEnvironment($"PORT_{key}", "5432")
            .WithEnvironment($"USER_{key}", user)
            .WithEnvironment($"PASSWORD_{key}", "altereddev")
            .WithEnvironment($"DATABASE_{key}", database)
            .WithEnvironment($"ENGINE_{key}", "postgres@dbgate-plugin-postgres");
    }

    if (Enabled("auth")) AddPgConnection("auth", "auth / keycloak (postgres 15)", "altered-auth-pg", "keycloak", "keycloak");
    if (Enabled("decks")) AddPgConnection("decks", "decks (postgres)", "altered-decks-pg", "postgres", "altered_deck");
    if (Enabled("deckapi")) AddPgConnection("deckapi", "deckapi (postgres)", "altered-deckapi-pg", "postgres", "deckapi");
    if (Enabled("cardapi")) AddPgConnection("cardapi", "cardapi (postgres)", "altered-cardapi-pg", "postgres", "cardapi");
    if (Enabled("bga")) AddPgConnection("bga", "bga-api (postgres)", "altered-bga-pg", "postgres", "bgadb");
    if (Enabled("gameapi")) AddPgConnection("gameapi", "gameapi (postgres)", "altered-gameapi-pg", "gameapi", "gameapi");
    if (Enabled("collection")) AddPgConnection("collection", "collection (postgres)", "altered-collection-pg", "postgres", "altered_collection");
    if (Enabled("ownership")) AddPgConnection("ownership", "ownership (postgres)", "altered-ownership-pg", "postgres", "ownershipdb");
    if (Enabled("draft")) AddPgConnection("draft", "draft (postgres)", "altered-draft-pg", "altered_draft", "altered_draft");
    if (Enabled("access")) AddPgConnection("access", "access (postgres)", "altered-access-pg", "access", "access");
    if (Enabled("tumult")) AddPgConnection("tumult", "tumult (postgres)", "altered-tumult-pg", "tumult", "tumult");
    if (Enabled("newsletter")) AddPgConnection("newsletter", "newsletter (postgres)", "altered-newsletter-pg", "listmonk", "listmonk");

    if (Enabled("website"))
    {
        dbgateConnections.Add("website");
        dbgate
            .WithEnvironment("LABEL_website", "website (mysql 8.0)")
            .WithEnvironment("SERVER_website", "altered-website-db")
            .WithEnvironment("PORT_website", "3306")
            .WithEnvironment("USER_website", "root")
            .WithEnvironment("PASSWORD_website", "root")
            .WithEnvironment("DATABASE_website", "alteredcore")
            .WithEnvironment("ENGINE_website", "mysql@dbgate-plugin-mysql");
    }

    dbgate.WithEnvironment("CONNECTIONS", string.Join(",", dbgateConnections));
}

builder.Build().Run();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Absolute directory containing this apphost.cs file (compile-time path).
static string AppHostDirectory([CallerFilePath] string path = "") => Path.GetDirectoryName(path)!;

// Generates/renews the local dev Root CA, wildcard leaf certificate (*.altered.local.gd),
// and a combined system + local CA bundle (ca-bundle.crt) using pure .NET crypto (no mkcert/openssl).
static void EnsureLocalTlsAssets(string tlsDir)
{
    Directory.CreateDirectory(tlsDir);
    var utf8NoBom = new UTF8Encoding(false);
    var caCertPath = Path.Combine(tlsDir, "ca.crt");
    var caKeyPath = Path.Combine(tlsDir, "ca.key");
    var leafCertPath = Path.Combine(tlsDir, "wildcard.crt");
    var leafKeyPath = Path.Combine(tlsDir, "wildcard.key");
    var bundlePath = Path.Combine(tlsDir, "ca-bundle.crt");

    var now = DateTimeOffset.UtcNow;
    var minValidUntil = now.AddDays(30);
    var regeneratedCa = false;

    X509Certificate2? caCert = null;
    try
    {
        if (File.Exists(caCertPath) && File.Exists(caKeyPath))
        {
            var existingCa = X509Certificate2.CreateFromPemFile(caCertPath, caKeyPath);
            if (existingCa.NotAfter.ToUniversalTime() > minValidUntil.UtcDateTime)
            {
                caCert = existingCa;
            }
            else
            {
                existingCa.Dispose();
            }
        }
    }
    catch
    {
        caCert?.Dispose();
        caCert = null;
    }

    if (caCert is null)
    {
        using var caKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var caReq = new CertificateRequest("CN=Altered Local Dev CA", caKey, HashAlgorithmName.SHA256);
        caReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
        caReq.CertificateExtensions.Add(new X509KeyUsageExtension(
            X509KeyUsageFlags.KeyCertSign | X509KeyUsageFlags.CrlSign | X509KeyUsageFlags.DigitalSignature, true));
        caReq.CertificateExtensions.Add(new X509SubjectKeyIdentifierExtension(caReq.PublicKey, false));

        using var createdCa = caReq.CreateSelfSigned(now.AddDays(-1), now.AddYears(10));
        File.WriteAllText(caCertPath, createdCa.ExportCertificatePem().Replace("\r\n", "\n") + "\n", utf8NoBom);
        File.WriteAllText(caKeyPath, caKey.ExportPkcs8PrivateKeyPem().Replace("\r\n", "\n") + "\n", utf8NoBom);
        caCert = X509Certificate2.CreateFromPemFile(caCertPath, caKeyPath);
        regeneratedCa = true;
        Console.WriteLine($"[altered] tls: generated local Root CA at {caCertPath}");
    }

    using var _caScope = caCert;
    var needLeaf = regeneratedCa || !File.Exists(leafCertPath) || !File.Exists(leafKeyPath);
    if (!needLeaf)
    {
        try
        {
            using var existingLeaf = X509Certificate2.CreateFromPemFile(leafCertPath, leafKeyPath);
            if (existingLeaf.NotAfter.ToUniversalTime() <= minValidUntil.UtcDateTime)
            {
                needLeaf = true;
            }
        }
        catch
        {
            needLeaf = true;
        }
    }

    if (needLeaf)
    {
        using var leafKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var leafReq = new CertificateRequest("CN=*.altered.local.gd", leafKey, HashAlgorithmName.SHA256);
        leafReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        leafReq.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, true));
        leafReq.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new("1.3.6.1.5.5.7.3.1") }, false));
        leafReq.CertificateExtensions.Add(new X509SubjectKeyIdentifierExtension(leafReq.PublicKey, false));
        leafReq.CertificateExtensions.Add(
            X509AuthorityKeyIdentifierExtension.CreateFromCertificate(caCert, includeKeyIdentifier: true, includeIssuerAndSerial: false));

        var san = new SubjectAlternativeNameBuilder();
        san.AddDnsName("*.altered.local.gd");
        san.AddDnsName("altered.local.gd");
        san.AddDnsName("localhost");
        san.AddDnsName("*.dev.localhost");
        san.AddIpAddress(IPAddress.Loopback);
        leafReq.CertificateExtensions.Add(san.Build());

        var serial = RandomNumberGenerator.GetBytes(16);
        serial[0] = (byte)((serial[0] & 0x7F) | 0x01);
        var leafNotAfter = now.AddDays(825);
        if (leafNotAfter > caCert.NotAfter.ToUniversalTime())
        {
            leafNotAfter = caCert.NotAfter.ToUniversalTime();
        }

        using var leafCert = leafReq.Create(caCert, now.AddDays(-1), leafNotAfter, serial);
        File.WriteAllText(leafCertPath, leafCert.ExportCertificatePem().Replace("\r\n", "\n") + "\n", utf8NoBom);
        File.WriteAllText(leafKeyPath, leafKey.ExportPkcs8PrivateKeyPem().Replace("\r\n", "\n") + "\n", utf8NoBom);
        Console.WriteLine($"[altered] tls: generated wildcard cert at {leafCertPath}");
    }

    var caPem = File.ReadAllText(caCertPath).Replace("\r\n", "\n").Trim();
    var needBundle = regeneratedCa || !File.Exists(bundlePath);
    if (!needBundle)
    {
        var existingBundle = File.ReadAllText(bundlePath);
        needBundle = existingBundle.Length < 10_000 || !existingBundle.Contains(caPem, StringComparison.Ordinal);
    }

    if (needBundle)
    {
        var systemRoots = ExtractSystemCaBundle();
        var combined = systemRoots.Replace("\r\n", "\n").TrimEnd() + "\n\n" + caPem + "\n";
        File.WriteAllText(bundlePath, combined, utf8NoBom);
        Console.WriteLine($"[altered] tls: wrote combined CA bundle at {bundlePath} ({combined.Length} bytes)");
    }
}

// Extracts system root CAs from an already-pulled image (note: postgres:17.6 and node:22-slim do not ship
// /etc/ssl/certs/ca-certificates.crt). Falls back to pulling alpine:latest on a clean host.
static string ExtractSystemCaBundle()
{
    string[] localCandidates =
    [
        "dunglas/frankenphp:1-php8.5",
        "php:8.4-cli",
        "rust:1.100-bookworm",
        "mcr.microsoft.com/dotnet/aspnet:11.0",
        "alpine:latest",
    ];

    foreach (var image in localCandidates)
    {
        var (inspectCode, _) = RunCommand("docker", "image", "inspect", image);
        if (inspectCode != 0) continue;

        var (catCode, bundle) = RunCommand("docker", "run", "--rm", "--entrypoint", "cat", image, "/etc/ssl/certs/ca-certificates.crt");
        if (catCode == 0 && bundle.Length > 10_000 && bundle.Contains("BEGIN CERTIFICATE", StringComparison.Ordinal))
        {
            Console.WriteLine($"[altered] tls: extracted system CA roots from local image {image}");
            return bundle;
        }
    }

    var (fallbackCode, fallbackBundle) = RunCommand("docker", "run", "--rm", "--entrypoint", "cat", "alpine:latest", "/etc/ssl/certs/ca-certificates.crt");
    if (fallbackCode == 0 && fallbackBundle.Length > 10_000 && fallbackBundle.Contains("BEGIN CERTIFICATE", StringComparison.Ordinal))
    {
        Console.WriteLine("[altered] tls: extracted system CA roots from alpine:latest");
        return fallbackBundle;
    }

    throw new InvalidOperationException(
        "Failed to extract system CA bundle via Docker (needed so containers trust both public HTTPS and the local CA). Ensure Docker is running, or set Tls:Enabled=false.");
}

static (int ExitCode, string StdOut) RunCommand(string fileName, params string[] args)
{
    var psi = new ProcessStartInfo(fileName)
    {
        UseShellExecute = false,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
    };
    foreach (var arg in args) psi.ArgumentList.Add(arg);
    using var proc = Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start {fileName}.");
    var stdout = proc.StandardOutput.ReadToEnd();
    _ = proc.StandardError.ReadToEnd();
    proc.WaitForExit();
    return (proc.ExitCode, stdout);
}

// Resolves SearchApi with legacy uniques-search-api fallback so existing checkouts/configs keep working.
string SearchApiRepo()
{
    if (builder.Configuration["RepoPaths:SearchApi"] is { Length: > 0 } searchPath)
    {
        if (!Directory.Exists(searchPath)) throw new InvalidOperationException($"RepoPaths:SearchApi '{searchPath}' does not exist.");
        return searchPath;
    }

    if (builder.Configuration["RepoPaths:uniques-search-api"] is { Length: > 0 } legacyPath)
    {
        if (!Directory.Exists(legacyPath)) throw new InvalidOperationException($"RepoPaths:uniques-search-api '{legacyPath}' does not exist.");
        return legacyPath;
    }

    var searchDir = Path.Combine(reposDir, "SearchApi");
    if (Directory.Exists(searchDir))
    {
        UnshallowIfNeeded("SearchApi", searchDir);
        return searchDir;
    }

    var legacyDir = Path.Combine(reposDir, "uniques-search-api");
    if (Directory.Exists(legacyDir))
    {
        UnshallowIfNeeded("uniques-search-api", legacyDir);
        return legacyDir;
    }

    return Repo("SearchApi");
}

// Best-effort cleanup: remove docker volumes whose name starts with `prefix` except `keep`.
static void PruneStaleVolumes(string prefix, string keep)
{
    try
    {
        using var list = Process.Start(new ProcessStartInfo("docker", $"volume ls -q --filter name={prefix}")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        });
        if (list is null) return;
        var names = list.StandardOutput.ReadToEnd();
        list.WaitForExit();
        foreach (var name in names.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            if (name == keep || !name.StartsWith(prefix)) continue;
            try
            {
                using var rm = Process.Start(new ProcessStartInfo("docker", $"volume rm {name}")
                {
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                });
                rm?.WaitForExit();
                if (rm?.ExitCode == 0) Console.WriteLine($"[altered] pruned stale node_modules volume {name}");
            }
            catch { /* in use or already gone — ignore */ }
        }
    }
    catch { /* docker unavailable — ignore */ }
}

// Presentational-only snapshot that hides internal parameters/DB nodes from the Aspire dashboard graph.
static CustomResourceSnapshot Hidden(string resourceType) =>
    new() { ResourceType = resourceType, Properties = [], IsHidden = true };

// Resolve a repo path (RepoPaths:<name> first), cloning it from GitHub if the local checkout is missing.
string Repo(string name)
{
    if (builder.Configuration[$"RepoPaths:{name}"] is { Length: > 0 } custom)
    {
        if (!Directory.Exists(custom)) throw new InvalidOperationException($"RepoPaths:{name} '{custom}' does not exist.");
        return custom;
    }

    var path = Path.Combine(reposDir, name);
    if (Directory.Exists(path))
    {
        UnshallowIfNeeded(name, path);
        return path;
    }

    if (!repoUrls.TryGetValue(name, out var url))
    {
        throw new InvalidOperationException($"Unknown repo '{name}' and no local checkout at {path}.");
    }

    Console.WriteLine($"[altered] cloning {name} -> {path}");
    Directory.CreateDirectory(reposDir);
    var (exitCode, _) = Git(reposDir, "clone", url, path);
    if (exitCode != 0)
    {
        throw new InvalidOperationException($"git clone failed for {name} (exit {exitCode}).");
    }

    return path;
}

void UnshallowIfNeeded(string name, string path)
{
    var (code, output) = Git(path, "rev-parse", "--is-shallow-repository");
    if (code != 0 || output.Trim() != "true")
    {
        return;
    }

    Console.WriteLine($"[altered] {name}: shallow single-branch clone detected, fetching all branches + full history (one-time)...");
    var steps = new[]
    {
        new[] { "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*" },
        new[] { "fetch", "--unshallow", "origin" },
    };
    foreach (var step in steps)
    {
        var (stepCode, _) = Git(path, step);
        if (stepCode != 0)
        {
            Console.WriteLine($"[altered] {name}: `git {string.Join(' ', step)}` failed (exit {stepCode}); keeping the shallow clone. Retry by hand from {path}.");
            return;
        }
    }
}

static (int ExitCode, string StdOut) Git(string workingDirectory, params string[] args)
{
    var psi = new ProcessStartInfo("git")
    {
        UseShellExecute = false,
        WorkingDirectory = workingDirectory,
        RedirectStandardOutput = true,
    };
    foreach (var arg in args) psi.ArgumentList.Add(arg);
    using var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start git.");
    var stdout = proc.StandardOutput.ReadToEnd();
    proc.WaitForExit();
    return (proc.ExitCode, stdout);
}
