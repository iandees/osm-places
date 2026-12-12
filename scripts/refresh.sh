#!/usr/bin/env bash
# Weekly refresh: download the latest planet (or any extract), build, publish, prune.
# Run from cron on a build machine, e.g.:  17 3 * * 1  cd /srv/osm-places && scripts/refresh.sh >> refresh.log 2>&1
# Needs: osmium-tool, node 20+, npm ci done, and R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY in the env.
set -euo pipefail

SOURCE_URL="${SOURCE_URL:-https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf}"
DATA_DIR="${DATA_DIR:-data}"
BUCKET="${BUCKET:-osm-places}"
KEEP="${KEEP:-2}"
INDEX_TYPE="${INDEX_TYPE:-flex_mem}"   # for a planet on a box with < 64 GB RAM, try sparse_file_array

mkdir -p "$DATA_DIR"
PBF="$DATA_DIR/$(basename "$SOURCE_URL")"

echo "== downloading $SOURCE_URL"
rm -f "$PBF.part"
curl -fL --retry 5 -o "$PBF.part" "$SOURCE_URL"
mv "$PBF.part" "$PBF"

echo "== building"
OUT_DIR=$(npx tsx src/builder/build.ts --input "$PBF" --out build --work "$DATA_DIR/work" --index-type "$INDEX_TYPE" | tail -1)

echo "== uploading $OUT_DIR"
npx tsx src/builder/upload.ts --dir "$OUT_DIR" --bucket "$BUCKET" --prune-keep "$KEEP"

rm -rf "$OUT_DIR"
echo "== done"
