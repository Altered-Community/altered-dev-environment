#!/bin/sh
set -eu

# Idempotent SeaweedFS S3 IAM, bucket & seed initializer for altered-dev-environment.
# Designed for chrislusf/seaweedfs:latest (POSIX sh, curl with --aws-sigv4).
#
# Note (verified empirically on SeaweedFS 4.56): `weed server -s3.config=/etc/s3.json`
# does not load the static OS file into the S3 IAM store; S3 watches the filer's
# `/etc/iam/` tree instead. When IAM is not yet active, this script posts `s3.json`
# (from $S3_CONFIG_FILE / /etc/s3.json if mounted, else generated from the env vars
# below) to `${FILER_URL}/etc/iam/identity.json` and waits until IAM enforces auth
# (wrong key -> 403, valid key -> 200). SeaweedFS persists and migrates it into its
# multi-file `/etc/iam/identities` layout inside the `altered-s3-data` volume.

S3_URL="${S3_URL:-http://altered-s3:8333}"
FILER_URL="${FILER_URL:-http://altered-s3:8888}"
S3_ACCESS_KEY="${S3_ACCESS_KEY:-altereddev}"
S3_SECRET_KEY="${S3_SECRET_KEY:-altereddevsecret}"
S3_REGION="${S3_REGION:-fr-par}"
S3_CONFIG_FILE="${S3_CONFIG_FILE:-/etc/s3.json}"
SEED_DIR="${SEED_PUBLIC_DIR:-/seed-public}"
CARDAPI_ENABLED="${CARDAPI_ENABLED:-false}"

FORMATS_BUCKET="altered-reunion-formats"
CDN_BACKUP_BUCKET="altered-cdn-backup"
GAMEAPI_ARCHIVES_BUCKET="altered-gameapi-archives"

PROD_FORMATS_BASE="https://altered-reunion-formats-prod.s3.fr-par.scw.cloud"

s3_curl() {
  curl -sS --aws-sigv4 "aws:amz:${S3_REGION}:s3" --user "${S3_ACCESS_KEY}:${S3_SECRET_KEY}" "$@"
}

wrong_key_status() {
  curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 \
    --aws-sigv4 "aws:amz:${S3_REGION}:s3" --user "${S3_ACCESS_KEY}:__invalid_key_probe__" \
    "${S3_URL}/" 2>/dev/null || echo "000"
}

echo "[s3-init] Waiting for SeaweedFS filer (${FILER_URL}) and S3 (${S3_URL})..."
max_attempts=60
attempt=1
while :; do
  filer_code="$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 "${FILER_URL}/" 2>/dev/null || echo "000")"
  s3_code="$(s3_curl -o /dev/null -w '%{http_code}' --connect-timeout 2 "${S3_URL}/" 2>/dev/null || echo "000")"
  if [ "${filer_code}" = "200" ] && { [ "${s3_code}" = "200" ] || [ "${s3_code}" = "403" ]; }; then
    break
  fi
  if [ "${attempt}" -ge "${max_attempts}" ]; then
    echo "[s3-init] ERROR: SeaweedFS did not become ready after ${max_attempts} attempts (filer=${filer_code}, s3=${s3_code})." >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  sleep 2
done
echo "[s3-init] SeaweedFS filer and S3 are reachable."

# Ensure IAM identities are loaded in the filer and actively enforced by S3.
ensure_iam() {
  probe_bad="$(wrong_key_status)"
  probe_ok="$(s3_curl -o /dev/null -w '%{http_code}' --connect-timeout 2 "${S3_URL}/" 2>/dev/null || echo "000")"
  if [ "${probe_bad}" = "403" ] && [ "${probe_ok}" = "200" ]; then
    echo "[s3-init] SeaweedFS IAM is already active and enforcing auth."
    return 0
  fi

  tmp_iam=""
  iam_src="${S3_CONFIG_FILE}"
  if [ ! -f "${iam_src}" ]; then
    tmp_iam="$(mktemp /tmp/s3-iam.XXXXXX)"
    cat > "${tmp_iam}" <<EOF
{
  "identities": [
    {
      "name": "${S3_ACCESS_KEY}",
      "credentials": [
        {
          "accessKey": "${S3_ACCESS_KEY}",
          "secretKey": "${S3_SECRET_KEY}"
        }
      ],
      "actions": ["Admin", "Read", "Write", "List"]
    },
    {
      "name": "anonymous",
      "actions": [
        "Read:${FORMATS_BUCKET}",
        "List:${FORMATS_BUCKET}"
      ]
    }
  ]
}
EOF
    iam_src="${tmp_iam}"
  fi

  echo "[s3-init] Uploading IAM identity config to ${FILER_URL}/etc/iam/identity.json..."
  upload_code="$(curl -sS -o /dev/null -w '%{http_code}' -X POST -F "file=@${iam_src}" "${FILER_URL}/etc/iam/identity.json")"
  if [ -n "${tmp_iam}" ]; then
    rm -f "${tmp_iam}"
  fi
  case "${upload_code}" in
    200|201|204) ;;
    *)
      echo "[s3-init] ERROR: failed to upload IAM identity config (HTTP ${upload_code})." >&2
      exit 1
      ;;
  esac

  iam_attempt=1
  while [ "${iam_attempt}" -le 30 ]; do
    probe_bad="$(wrong_key_status)"
    probe_ok="$(s3_curl -o /dev/null -w '%{http_code}' --connect-timeout 2 "${S3_URL}/" 2>/dev/null || echo "000")"
    if [ "${probe_bad}" = "403" ] && [ "${probe_ok}" = "200" ]; then
      echo "[s3-init] SeaweedFS IAM is now active (invalid key -> 403, valid key -> 200)."
      return 0
    fi
    iam_attempt=$((iam_attempt + 1))
    sleep 1
  done

  echo "[s3-init] ERROR: SeaweedFS IAM did not activate (invalid=${probe_bad}, valid=${probe_ok})." >&2
  exit 1
}

ensure_iam

ensure_bucket() {
  bucket="$1"
  code="$(s3_curl -o /dev/null -w '%{http_code}' -I "${S3_URL}/${bucket}")"
  if [ "${code}" = "200" ]; then
    echo "[s3-init] Bucket '${bucket}' already exists."
    return 0
  fi
  echo "[s3-init] Creating bucket '${bucket}'..."
  create_code="$(s3_curl -o /dev/null -w '%{http_code}' -X PUT "${S3_URL}/${bucket}")"
  case "${create_code}" in
    200|204|409) ;;
    *)
      echo "[s3-init] ERROR: failed to create bucket '${bucket}' (HTTP ${create_code})." >&2
      exit 1
      ;;
  esac
}

object_exists() {
  rel_key="$1"
  code="$(s3_curl -o /dev/null -w '%{http_code}' -I "${S3_URL}/${FORMATS_BUCKET}/${rel_key}")"
  [ "${code}" = "200" ]
}

is_empty_manifest_in_s3() {
  body="$(s3_curl "${S3_URL}/${FORMATS_BUCKET}/manifest.json" 2>/dev/null | tr -d ' \t\r\n' || true)"
  [ "${body}" = "[]" ]
}

is_nonempty_local_manifest() {
  [ -f "$1" ] || return 1
  body="$(tr -d ' \t\r\n' < "$1")"
  [ -n "${body}" ] && [ "${body}" != "[]" ]
}

content_type_for() {
  case "$1" in
    *.json) echo "application/json" ;;
    *)      echo "application/octet-stream" ;;
  esac
}

upload_file() {
  src="$1"
  rel_key="$2"
  content_type="$3"
  code="$(s3_curl -o /dev/null -w '%{http_code}' -X PUT -H "Content-Type: ${content_type}" -T "${src}" "${S3_URL}/${FORMATS_BUCKET}/${rel_key}")"
  case "${code}" in
    200|201|204) ;;
    *)
      echo "[s3-init] ERROR: failed to upload '${rel_key}' (HTTP ${code})." >&2
      exit 1
      ;;
  esac
}

copy_if_missing() {
  src="$1"
  rel_key="$2"
  if object_exists "${rel_key}"; then
    return 0
  fi
  if [ -f "${src}" ]; then
    ct="$(content_type_for "${src}")"
    echo "[s3-init] Seeding ${FORMATS_BUCKET}/${rel_key} from ${src}..."
    upload_file "${src}" "${rel_key}" "${ct}"
  fi
}

seed_index_object() {
  rel_key="$1"
  content_type="$2"
  required="$3"
  local_src="${SEED_DIR}/${rel_key}"

  if object_exists "${rel_key}"; then
    echo "[s3-init] ${FORMATS_BUCKET}/${rel_key} already exists; skipping."
    return 0
  fi

  if [ -f "${local_src}" ]; then
    echo "[s3-init] Seeding ${FORMATS_BUCKET}/${rel_key} from ${local_src}..."
    upload_file "${local_src}" "${rel_key}" "${content_type}"
    return 0
  fi

  tmp_file="$(mktemp /tmp/s3-seed.XXXXXX)"
  remote_url="${PROD_FORMATS_BASE}/${rel_key}"
  echo "[s3-init] ${local_src} not found; downloading ${remote_url}..."
  if curl -fsSL -o "${tmp_file}" "${remote_url}" && [ -s "${tmp_file}" ]; then
    echo "[s3-init] Uploading ${FORMATS_BUCKET}/${rel_key}..."
    upload_file "${tmp_file}" "${rel_key}" "${content_type}"
    rm -f "${tmp_file}"
    return 0
  fi

  rm -f "${tmp_file}"
  if [ "${required}" = "true" ]; then
    echo "[s3-init] ERROR: failed to seed required object ${FORMATS_BUCKET}/${rel_key} from ${remote_url}." >&2
    exit 1
  fi
  echo "[s3-init] WARNING: optional object ${remote_url} could not be downloaded; skipping." >&2
}

# Create buckets idempotently (public read on altered-reunion-formats is enforced via IAM above).
ensure_bucket "${FORMATS_BUCKET}"
ensure_bucket "${CDN_BACKUP_BUCKET}"
ensure_bucket "${GAMEAPI_ARCHIVES_BUCKET}"

# Seed search index (local CardApi output preferred; prod S3 fallback once).
# Copy any versioned full_index-*.tar.zst archives before version.json so archive_object never 404s.
seed_index_object "search/full_index.tar.zst" "application/octet-stream" "true"
for f in "${SEED_DIR}"/search/full_index-*.tar.zst; do
  [ -f "${f}" ] || continue
  copy_if_missing "${f}" "search/$(basename "${f}")"
done
seed_index_object "search/version.json" "application/json" "false"

# Seed non-unique overlay (versioned archives + alias before sidecar) if CardApi already produced it locally.
copy_if_missing "${SEED_DIR}/search/nonunique.tar.zst" "search/nonunique.tar.zst"
for f in "${SEED_DIR}"/search/nonunique-*.tar.zst; do
  [ -f "${f}" ] || continue
  copy_if_missing "${f}" "search/$(basename "${f}")"
done
copy_if_missing "${SEED_DIR}/search/nonunique_version.json" "search/nonunique_version.json"

# Seed pool files and deckfmt/ before manifest.json (matches ReleaseSeed publish ordering).
if [ -d "${SEED_DIR}" ]; then
  for f in "${SEED_DIR}"/*.json; do
    [ -f "${f}" ] || continue
    name="$(basename "${f}")"
    case "${name}" in
      manifest.json|deck-formats.json) continue ;;
    esac
    copy_if_missing "${f}" "${name}"
  done

  if [ -d "${SEED_DIR}/deckfmt" ]; then
    find "${SEED_DIR}/deckfmt" -type f | while IFS= read -r f; do
      rel="${f#"${SEED_DIR}/"}"
      copy_if_missing "${f}" "${rel}"
    done
  fi
fi

# Seed manifest.json:
# - Never shadow manifest.json with an empty [] placeholder when CardApi is enabled,
#   because CardApi's ReleaseSeed returns early if manifest.json already exists.
# - If S3 only holds a legacy empty [] placeholder and a real local manifest.json exists,
#   replace it with the real file.
# - Only write an empty [] fallback when CardApi is disabled and no local manifest exists.
if object_exists "manifest.json"; then
  if is_empty_manifest_in_s3 && is_nonempty_local_manifest "${SEED_DIR}/manifest.json"; then
    echo "[s3-init] Replacing empty ${FORMATS_BUCKET}/manifest.json ([]) with ${SEED_DIR}/manifest.json..."
    upload_file "${SEED_DIR}/manifest.json" "manifest.json" "application/json"
  else
    echo "[s3-init] ${FORMATS_BUCKET}/manifest.json already exists; skipping."
  fi
elif is_nonempty_local_manifest "${SEED_DIR}/manifest.json"; then
  echo "[s3-init] Seeding ${FORMATS_BUCKET}/manifest.json from ${SEED_DIR}/manifest.json..."
  upload_file "${SEED_DIR}/manifest.json" "manifest.json" "application/json"
elif [ "${CARDAPI_ENABLED}" = "true" ]; then
  echo "[s3-init] Leaving ${FORMATS_BUCKET}/manifest.json absent so altered-cardapi-seed publishes real formats."
else
  echo "[s3-init] Seeding empty ${FORMATS_BUCKET}/manifest.json ([])."
  tmp_manifest="$(mktemp /tmp/s3-manifest.XXXXXX)"
  printf '[]\n' > "${tmp_manifest}"
  upload_file "${tmp_manifest}" "manifest.json" "application/json"
  rm -f "${tmp_manifest}"
fi

# Seed deck-formats.json last (after pools and manifest.json).
if [ -d "${SEED_DIR}" ]; then
  copy_if_missing "${SEED_DIR}/deck-formats.json" "deck-formats.json"
fi

# Sanity check anonymous read/private bucket boundaries.
# Probe search/full_index.tar.zst via HEAD (always present, even when manifest.json is deferred to altered-cardapi-seed).
anon_fmt="$(curl -sS -o /dev/null -w '%{http_code}' -I "${S3_URL}/${FORMATS_BUCKET}/search/full_index.tar.zst")"
anon_cdn="$(curl -sS -o /dev/null -w '%{http_code}' "${S3_URL}/${CDN_BACKUP_BUCKET}/")"
if [ "${anon_fmt}" != "200" ] || [ "${anon_cdn}" != "403" ]; then
  echo "[s3-init] ERROR: unexpected anonymous ACL check (formats full_index=${anon_fmt}, cdn-backup=${anon_cdn})." >&2
  exit 1
fi

echo "[s3-init] Initialization complete (anon formats=${anon_fmt}, anon cdn-backup=${anon_cdn})."
