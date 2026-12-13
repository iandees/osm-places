/**
 * Publish a built dataset to R2, then point <prefix>/current.json at it.
 *
 *   # Real R2 (S3-compatible API; multipart, so multi-GB planet archives are fine):
 *   R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
 *     npx tsx src/builder/upload.ts --dir build/<version> --bucket osm-places
 *
 *   # Local R2 used by `wrangler dev` (small extracts only):
 *   npx tsx src/builder/upload.ts --dir build/<version> --bucket osm-places --target local
 *
 * Refuses to upload into a version that already exists in the bucket (unless --only or --overwrite).
 * --prune-keep N  (r2 only) delete all but the newest N versions after activating.
 *
 * Data files go first; current.json is written last so the Worker never sees a half-uploaded version.
 */
import { execFileSync } from "node:child_process";
import { createReadStream, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { CURRENT_FILE, FORMAT, META_FILE, type BuildMeta } from "../shared/layout";

const { values: args } = parseArgs({
  options: {
    dir: { type: "string" },
    bucket: { type: "string", default: "osm-places" },
    prefix: { type: "string", default: "places" },
    target: { type: "string", default: "r2" },
    "no-activate": { type: "boolean", default: false },
    only: { type: "string" },
    overwrite: { type: "boolean", default: false },
    "prune-keep": { type: "string" },
  },
});
if (!args.dir) {
  console.error("usage: upload.ts --dir build/<version> [--bucket osm-places] [--prefix places] [--target r2|local] [--no-activate] [--only names.idx,names.dict,names.post]");
  process.exit(2);
}

const dir = resolve(args.dir);
const meta = JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as BuildMeta;
if (meta.format !== FORMAT) throw new Error(`Unexpected format ${meta.format}`);
const version = meta.version;
const bucket = args.bucket!;
const prefix = args.prefix!.replace(/\/+$/, "");
// meta.json last among the data files: its presence marks a complete version.
// --only a,b uploads just those files (meta.json is always included), e.g. to add names.* to a live version.
const only = args.only ? new Set([...args.only.split(",").map((f) => f.trim()), META_FILE]) : null;
const files = readdirSync(dir)
  .filter((f) => statSync(join(dir, f)).isFile() && (!only || only.has(f)))
  .sort((a, b) => Number(a === META_FILE) - Number(b === META_FILE));

const contentType = (f: string) =>
  f.endsWith(".json") ? "application/json" : "application/octet-stream";
const log = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

async function uploadR2() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error("Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY (an R2 API token with write access)");
  }
  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  // Versions are immutable: the Worker caches byte ranges of them for days. Never write into one that exists
  // (--only adds files to a version on purpose, and meta.json is rewritten last, so that is allowed).
  if (!args.only && !args.overwrite) {
    const exists = await s3
      .send(new HeadObjectCommand({ Bucket: bucket, Key: `${prefix}/${version}/${META_FILE}` }))
      .then(() => true, (err) => (err?.$metadata?.httpStatusCode === 404 || err?.name === "NotFound" ? false : Promise.reject(err)));
    if (exists) throw new Error(`${prefix}/${version}/ already exists in ${bucket}; build under a new --version (or pass --overwrite)`);
  }

  for (const f of files) {
    const key = `${prefix}/${version}/${f}`;
    const size = statSync(join(dir, f)).size;
    log(`uploading ${key} (${(size / 1e6).toFixed(1)} MB)`);
    const upload = new Upload({
      client: s3,
      params: { Bucket: bucket, Key: key, Body: createReadStream(join(dir, f)), ContentType: contentType(f) },
      partSize: 64 * 1024 * 1024,
      queueSize: 4,
    });
    let lastPct = -1;
    upload.on("httpUploadProgress", (p) => {
      const pct = p.loaded && size ? Math.floor((p.loaded / size) * 100) : 0;
      if (pct >= lastPct + 10) {
        lastPct = pct;
        log(`  ${pct}%`);
      }
    });
    await upload.done();
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (head.ContentLength !== size) throw new Error(`Size mismatch for ${key}: ${head.ContentLength} != ${size}`);
  }

  if (!args["no-activate"]) {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `${prefix}/${CURRENT_FILE}`,
        Body: JSON.stringify({ version }),
        ContentType: "application/json",
        CacheControl: "no-cache",
      }),
    );
    log(`activated ${version}`);
  }

  if (args["prune-keep"]) await prune(s3, Number(args["prune-keep"]));
}

/** Delete all but the newest `keep` versions (never the one just uploaded). Version names sort by time. */
async function prune(s3: S3Client, keep: number) {
  if (!(keep >= 1)) throw new Error("--prune-keep must be >= 1");
  const versions: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}/`, Delimiter: "/", ContinuationToken: token }),
    );
    for (const cp of page.CommonPrefixes ?? []) versions.push(cp.Prefix!.slice(prefix.length + 1, -1));
    token = page.NextContinuationToken;
  } while (token);
  versions.sort();
  const doomed = versions.slice(0, Math.max(0, versions.length - keep)).filter((v) => v !== version);
  for (const v of doomed) {
    let t: string | undefined;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}/${v}/`, ContinuationToken: t }));
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys } }));
      t = page.NextContinuationToken;
    } while (t);
    log(`pruned ${prefix}/${v}/`);
  }
}

function uploadLocal() {
  const put = (key: string, file: string) => {
    log(`local put ${bucket}/${key}`);
    execFileSync("npx", ["wrangler", "r2", "object", "put", `${bucket}/${key}`, "--file", file, "--local"], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  };
  for (const f of files) put(`${prefix}/${version}/${f}`, join(dir, f));
  if (!args["no-activate"]) {
    const tmp = join(dir, "..", `.${basename(dir)}.current.json`);
    writeFileSync(tmp, JSON.stringify({ version }));
    put(`${prefix}/${CURRENT_FILE}`, tmp);
    unlinkSync(tmp);
    log(`activated ${version}`);
  }
}

(async () => {
  if (args.target === "local") uploadLocal();
  else if (args.target === "r2") await uploadR2();
  else throw new Error(`Unknown target ${args.target}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
