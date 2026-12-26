#!/bin/bash
# Runs ON the builder instance (fetched and started by the launch template's user-data stub).
# Publishes a new version to R2, checks the live API, reports via SNS, then powers off (the launch template makes
# shutdown terminate the instance). The instance tag Mode picks how the version is made:
#   full (default)  download the planet, build it, then apply the daily diffs published since (the planet file is
#                   days old, and publishing it as it is would undo the daily updates)
#   update          download the live version from R2 and apply the daily diffs since (update.ts)
# Env from the stub: BUCKET TOPIC REGION KEEP.
set -euo pipefail
export AWS_DEFAULT_REGION="$REGION"
API_URL="${API_URL:-https://osm-places.mapki.com}"
DATA=/mnt/data
LOG=/var/log/osm-places-build.log
RUN_ID=$(date -u +%Y%m%dT%H%M%SZ)
STATUS="failed"
VERSION=""
MODE=full
exec > >(tee -a "$LOG") 2>&1

shutdown -P +300 "osm-places watchdog" || true   # a hung run must not bill forever
upload_log() { aws s3 cp "$LOG" "s3://$BUCKET/logs/$RUN_ID.log" --quiet || true; }
( while sleep 60; do upload_log; done ) &

finish() {
  local code=$?
  [ "$code" -eq 0 ] || STATUS="failed (exit $code)"
  upload_log
  # A daily update that worked is not news.
  if [ "$code" -ne 0 ] || [ "$MODE" != "update" ]; then
    aws sns publish --topic-arn "$TOPIC" --subject "osm-places $MODE: ${STATUS%% *}" \
      --message "$STATUS ${VERSION:+version=$VERSION }run=$RUN_ID log=s3://$BUCKET/logs/$RUN_ID.log" >/dev/null || true
  fi
  shutdown -h now
}
trap finish EXIT

echo "== $(date -u +%T) setup"
imds() { curl -fsS -H "X-aws-ec2-metadata-token: $(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' http://169.254.169.254/latest/api/token)" "http://169.254.169.254/latest/meta-data/$1"; }
MODE=$(imds tags/instance/Mode 2>/dev/null || echo full)

export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq osmium-tool python3
D=$(lsblk -dpno NAME,MODEL | grep -i "instance storage" | head -1 | cut -d' ' -f1)
mkfs.ext4 -q "$D" && mkdir -p $DATA && mount "$D" $DATA
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1
apt-get install -y -qq nodejs
mkdir -p $DATA/app && aws s3 cp "s3://$BUCKET/builder/repo.tgz" - | tar -xz -C $DATA/app
cd $DATA/app && npm ci --silent

aws ssm get-parameter --name /osm-places/r2 --with-decryption --query Parameter.Value --output text > /root/r2.json
cat > /root/r2env.py <<'PY'
import json
d = json.load(open("/root/r2.json"))
print(f"export R2_ACCOUNT_ID={d['account_id']} R2_ACCESS_KEY_ID={d['access_key_id']} R2_SECRET_ACCESS_KEY={d['secret_access_key']}")
PY
eval "$(python3 /root/r2env.py)"
rm -f /root/r2.json /root/r2env.py
: "${R2_ACCOUNT_ID:?R2 credentials missing}" "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"

# Optional: without the token, node locations come from the (slower, shared) OSM API.
NODE_LOCATIONS_TOKEN=$(aws ssm get-parameter --name /osm-places/node-locations-token --with-decryption --query Parameter.Value --output text || true)
export NODE_LOCATIONS_TOKEN
# Versions are immutable (the Worker caches their bytes for days) and pruning keeps the last by name, so every run
# gets its own name in time order.
VERSION="planet-$(date -u +%Y-%m-%d-%H%M)"
export NODE_OPTIONS=--max-old-space-size=12000

# apply_diffs <base dir> [update.ts options]: writes $DATA/updated/$VERSION, or nothing when there are no newer diffs.
apply_diffs() {
  local base=$1; shift
  npm run update:places -- --base "$base" --version "$VERSION" --out $DATA/updated --work $DATA/work "$@"
}

if [ "$MODE" = "update" ]; then
  echo "== $(date -u +%T) download the live version"
  LIVE_VERSION=$(curl -fsS "$API_URL/v1/meta" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')
  ( export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
      AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
    aws s3 cp --recursive "s3://osm-places/places/$LIVE_VERSION/" "$DATA/base" --only-show-errors \
      --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com" --region auto )
  IMPORTANCE=""
  if aws s3 cp "s3://$BUCKET/data/importance.bin" $DATA/importance.bin --only-show-errors; then
    IMPORTANCE="--importance $DATA/importance.bin"
  else
    echo "WARNING: no importance table; new places get no importance"
  fi
  echo "== $(date -u +%T) apply diffs to $LIVE_VERSION"
  apply_diffs $DATA/base $IMPORTANCE
  if [ ! -d "$DATA/updated/$VERSION" ]; then
    STATUS="skipped: no new diffs"
    VERSION=""
    exit 0
  fi
  OUT=$DATA/updated/$VERSION
else
  echo "== $(date -u +%T) download planet"
  aws s3 cp s3://osm-pds/planet-latest.osm.pbf $DATA/planet.osm.pbf --no-sign-request --region us-east-1 --only-show-errors
  echo "planet timestamp $(osmium fileinfo -g header.option.osmosis_replication_timestamp $DATA/planet.osm.pbf)"

  echo "== $(date -u +%T) wikidata importance"
  # Optional: without the table the build still works, places just get no importance.
  IMPORTANCE=""
  if curl -fsS --retry 8 --retry-delay 5 --retry-all-errors -C - -o $DATA/sitelinks.sql.gz https://dumps.wikimedia.org/wikidatawiki/latest/wikidatawiki-latest-wb_items_per_site.sql.gz \
     && NODE_OPTIONS=--max-old-space-size=8000 npm run build:importance -- --dump $DATA/sitelinks.sql.gz --out $DATA/importance.bin; then
    IMPORTANCE="--importance $DATA/importance.bin"
  else
    echo "WARNING: could not build the importance table; building without importance"
  fi
  rm -f $DATA/sitelinks.sql.gz
  # The daily updates use the same table.
  [ -z "$IMPORTANCE" ] || aws s3 cp $DATA/importance.bin "s3://$BUCKET/data/importance.bin" --only-show-errors

  echo "== $(date -u +%T) build"
  NODE_OPTIONS=--max-old-space-size=20000 npm run build:places -- --input $DATA/planet.osm.pbf --version "$VERSION-full" --out $DATA/build --work $DATA/work --index-type sparse_file_array $IMPORTANCE
  rm -f $DATA/planet.osm.pbf

  echo "== $(date -u +%T) apply diffs published since the planet file"
  apply_diffs "$DATA/build/$VERSION-full" --max-diffs 30 $IMPORTANCE
  if [ -d "$DATA/updated/$VERSION" ]; then
    OUT=$DATA/updated/$VERSION
  else
    OUT=$DATA/build/$VERSION-full
    VERSION="$VERSION-full"
  fi
fi

echo "== $(date -u +%T) upload"
npm run upload -- --dir "$OUT" --prune-keep "${KEEP:-2}"

echo "== $(date -u +%T) verify"
for i in $(seq 1 12); do   # the Worker re-reads the version pointer every 60 s
  LIVE_VERSION=$(curl -fsS "$API_URL/v1/meta" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])' || true)
  [ "$LIVE_VERSION" = "$VERSION" ] && break
  sleep 15
done
[ "$LIVE_VERSION" = "$VERSION" ] || { echo "live version is $LIVE_VERSION, expected $VERSION"; exit 1; }
curl -fsS "$API_URL/v1/places/nearby?lat=43.7384&lon=7.4246&radius=500&limit=1" | grep -q '"features":\[{' || { echo "nearby smoke test failed"; exit 1; }
curl -fsS "$API_URL/v1/places/search?q=starbucks&lat=41.8827&lon=-87.6233&limit=1" | grep -q '"features":\[{' || { echo "search smoke test failed"; exit 1; }
STATUS="ok: published $VERSION"
echo "== $(date -u +%T) done"
