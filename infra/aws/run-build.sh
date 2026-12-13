#!/bin/bash
# Runs ON the builder instance (fetched and started by the launch template's user-data stub).
# Downloads the planet, builds, uploads to R2, checks the live API, reports via SNS, then powers off
# (the launch template makes shutdown terminate the instance).
# Env from the stub: BUCKET TOPIC REGION KEEP.   Optional instance tag Force=1 builds even if the planet is unchanged.
set -euo pipefail
export AWS_DEFAULT_REGION="$REGION"
API_URL="${API_URL:-https://osm-places.mapki.com}"
DATA=/mnt/data
LOG=/var/log/osm-places-build.log
RUN_ID=$(date -u +%Y%m%dT%H%M%SZ)
STATUS="failed"
VERSION=""
exec > >(tee -a "$LOG") 2>&1

shutdown -P +300 "osm-places watchdog" || true   # a hung run must not bill forever
upload_log() { aws s3 cp "$LOG" "s3://$BUCKET/logs/$RUN_ID.log" --quiet || true; }
( while sleep 60; do upload_log; done ) &

finish() {
  local code=$?
  [ "$code" -eq 0 ] || STATUS="failed (exit $code)"
  upload_log
  aws sns publish --topic-arn "$TOPIC" --subject "osm-places update: ${STATUS%% *}" \
    --message "$STATUS ${VERSION:+version=$VERSION }run=$RUN_ID log=s3://$BUCKET/logs/$RUN_ID.log" >/dev/null || true
  shutdown -h now
}
trap finish EXIT

echo "== $(date -u +%T) setup"
imds() { curl -fsS -H "X-aws-ec2-metadata-token: $(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' http://169.254.169.254/latest/api/token)" "http://169.254.169.254/latest/meta-data/$1"; }
FORCE=$(imds tags/instance/Force 2>/dev/null || echo 0)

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

echo "== $(date -u +%T) download planet"
aws s3 cp s3://osm-pds/planet-latest.osm.pbf $DATA/planet.osm.pbf --no-sign-request --region us-east-1 --only-show-errors
TS=$(osmium fileinfo -g header.option.osmosis_replication_timestamp $DATA/planet.osm.pbf)
VERSION="planet-$(date -u -d "$TS" +%Y-%m-%d)"
LIVE=$(curl -fsS "$API_URL/v1/meta" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("source_timestamp",""))' || true)
# Versions are immutable (the Worker caches their bytes for days): a rebuild of the planet that is already live
# (a forced run, or new code on the same data) gets a time suffix instead of overwriting it.
LIVE_VERSION=$(curl -fsS "$API_URL/v1/meta" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("version",""))' || true)
if [ "$LIVE_VERSION" = "$VERSION" ] || [[ "$LIVE_VERSION" == "$VERSION-"* ]]; then VERSION="$VERSION-$(date -u +%H%M)"; fi
echo "planet timestamp $TS; live dataset source_timestamp ${LIVE:-unknown}; version $VERSION; force=$FORCE"
if [ "$LIVE" = "$TS" ] && [ "$FORCE" != "1" ]; then
  STATUS="skipped: planet unchanged ($TS)"
  exit 0
fi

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

echo "== $(date -u +%T) build"
export NODE_OPTIONS=--max-old-space-size=20000
npm run build:places -- --input $DATA/planet.osm.pbf --version "$VERSION" --out $DATA/build --work $DATA/work --index-type sparse_file_array $IMPORTANCE

echo "== $(date -u +%T) upload"
npm run upload -- --dir "$DATA/build/$VERSION" --prune-keep "${KEEP:-2}"

echo "== $(date -u +%T) verify"
for i in $(seq 1 12); do   # the Worker re-reads the version pointer every 60 s
  LIVE_VERSION=$(curl -fsS "$API_URL/v1/meta" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])' || true)
  [ "$LIVE_VERSION" = "$VERSION" ] && break
  sleep 15
done
[ "$LIVE_VERSION" = "$VERSION" ] || { echo "live version is $LIVE_VERSION, expected $VERSION"; exit 1; }
curl -fsS "$API_URL/v1/places/nearby?lat=43.7384&lon=7.4246&radius=500&limit=1&format=json" | grep -q '"places":\[{' || { echo "nearby smoke test failed"; exit 1; }
curl -fsS "$API_URL/v1/places/search?q=starbucks&lat=41.8827&lon=-87.6233&limit=1&format=json" | grep -q '"places":\[{' || { echo "search smoke test failed"; exit 1; }
STATUS="ok: published $VERSION"
echo "== $(date -u +%T) done"
