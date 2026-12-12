/** Private, create-only source archive. A verified manifest precedes any ledger write. */
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { R2S3Client, type R2S3Env } from "./r2_s3_client.ts";
import { sha256Hex, isRecord } from "./shared_primitives.ts";

const BUCKET = "f402-backups";
const PREFIX = "graded/v1/";
const names = ["graded-today.json", "graded-scheduled.json"] as const;
type FileName = (typeof names)[number];
type ArchiveStore = Pick<
  R2S3Client,
  "bucket" | "getObject" | "writeWithMetadata"
>;

export function archiveClient(env: R2S3Env = process.env) {
  // Always build the Cloudflare endpoint from the account. Never inherit the
  // reports bucket, a public gateway or an unrelated S3 endpoint.
  const account = env.CLOUDFLARE_ACCOUNT_ID ?? env.R2_ACCOUNT_ID;
  if (!account || !/^[a-f0-9]{32}$/i.test(account))
    throw new Error("ERR_GRADED_ARCHIVE_ACCOUNT");
  // Avoid silently borrowing ambient AWS credentials from another workload.
  const hasPair =
    (env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) ||
    (env.CLOUDFLARE_R2_TOKEN_ID && env.CLOUDFLARE_R2_API_TOKEN);
  if (!hasPair) throw new Error("ERR_GRADED_ARCHIVE_CREDENTIALS");
  const client = R2S3Client.fromEnv({
    ...env,
    R2_BUCKET_NAME: BUCKET,
    S3_ENDPOINT: "https://" + account + ".r2.cloudflarestorage.com",
  });
  if (!client) throw new Error("ERR_GRADED_ARCHIVE_CREDENTIALS");
  return client;
}

async function fingerprint(path: string) {
  const s = await stat(path, { bigint: true });
  if (!s.isFile()) throw new Error("ERR_GRADED_ARCHIVE_INPUT");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}

async function capture(path: string, name: FileName) {
  return describeGradedCapture(await readFile(path), name);
}

export function describeGradedCapture(bytes: Uint8Array, name: FileName) {
  let rows: unknown;
  try {
    rows = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("ERR_GRADED_ARCHIVE_JSON " + name);
  }
  if (!Array.isArray(rows) || !rows.every(isRecord)) {
    throw new Error("ERR_GRADED_ARCHIVE_ROWS " + name);
  }
  const sha256 = sha256Hex(bytes);
  return {
    bytes,
    rows: rows as readonly unknown[],
    descriptor: {
      name,
      sha256,
      byteLength: bytes.byteLength,
      rowCount: rows.length,
      key: PREFIX + "sha256/" + sha256 + "/" + name,
    },
  };
}

/** Detect capture rewrites during either read. Payload and archive share these bytes. */
export async function readGradedPair(
  root: string,
  directory = "Scratch/graded",
) {
  const paths = names.map((name) => resolve(root, directory, name));
  const stamps = () => Promise.all(paths.map(fingerprint));
  const before = await stamps();
  const [today, scheduled] = await Promise.all([
    capture(paths[0]!, names[0]),
    capture(paths[1]!, names[1]),
  ]);
  const after = await stamps();
  if (before.some((s, i) => s !== after[i]))
    throw new Error("ERR_GRADED_ARCHIVE_SOURCE_CHANGED");
  return { today, scheduled, capturedAt: new Date().toISOString() };
}
export type GradedPair = Awaited<ReturnType<typeof readGradedPair>>;

const boundedFetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    }),
  { preconnect: fetch.preconnect },
);

async function ensureObject(
  store: ArchiveStore,
  key: string,
  bytes: Uint8Array,
  hash: string,
) {
  const get = () => store.getObject(key, { fetchImpl: boundedFetch });
  let remote = await get();
  if (remote.status === 404) {
    try {
      await store.writeWithMetadata(key, bytes, {
        ifNoneMatch: "*",
        type: "application/json",
        cacheControl: "private, no-store",
        metadata: { sha256: hash },
        retry: 2,
        fetchImpl: boundedFetch,
      });
    } catch (error) {
      // A concurrent writer, lock (409), 412 or lost response may mean the
      // object already exists. Only a matching read-back can prove success.
      remote = await get();
      if (remote.status !== 200)
        throw new Error("ERR_GRADED_ARCHIVE_PUT " + key, { cause: error });
    }
    if (remote.status === 404) remote = await get();
  }
  if (
    remote.status !== 200 ||
    remote.body.byteLength !== bytes.byteLength ||
    sha256Hex(remote.body) !== hash
  ) {
    throw new Error("ERR_GRADED_ARCHIVE_VERIFY " + key);
  }
}

export async function archiveGradedPair(
  pair: GradedPair,
  batchId: string,
  mode: "full" | "graded-only" | "wagers-only",
  store: ArchiveStore = archiveClient(),
) {
  if (store.bucket !== BUCKET) throw new Error("ERR_GRADED_ARCHIVE_BUCKET");
  if (!/^[a-f0-9-]{36}$/i.test(batchId))
    throw new Error("ERR_GRADED_ARCHIVE_BATCH");
  const files = [pair.today.descriptor, pair.scheduled.descriptor];
  for (const { bytes, descriptor } of [pair.today, pair.scheduled]) {
    await ensureObject(store, descriptor.key, bytes, descriptor.sha256);
  }
  const manifest = {
    schemaVersion: 1,
    batchId,
    mode,
    capturedAt: pair.capturedAt,
    files,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  const sha256 = sha256Hex(bytes);
  const key = PREFIX + "batches/" + batchId + ".json";
  await ensureObject(store, key, bytes, sha256);
  return { bucket: BUCKET, key, sha256, files };
}
