# Adds the wal2json logical-decoding output plugin to the stock Postgres image. Plain
# postgres:17 doesn't ship it, but the self-hosted `supabase/realtime` sidecar's
# postgres_changes feature (see docker-compose.yml's `realtime` service and
# altered-draft's ROADMAP.md "Realtime") requires it — without it, the CDC replication
# connection fails at startup with "could not access file \"wal2json\": No such file or
# directory" (verified empirically). wal_level=logical itself is set via the `postgres`
# service's `command` in docker-compose.yml, not here — that's a server flag, not
# something installable.
FROM postgres:17.6
RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-17-wal2json \
    && rm -rf /var/lib/apt/lists/*
