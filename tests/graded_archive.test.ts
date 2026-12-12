import { expect, test, afterEach } from "bun:test";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  symlinkSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  readGradedPair,
  archiveGradedPair,
  archiveClient,
} from "../lib/graded_archive.ts";
import { sha256Hex, type R2S3Client } from "../lib/r2_s3_client.ts";
const batch = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const raw =
  '[ {"TicketNumber":"T1","CustomerID":"TEST_PRIVATE","WagerNumber":"1","WagerStatus":"W","AmountWon":"500.0"} ]\r\n';
const scheduled = raw.replace("500.0", "700.0");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "graded-archive-"));
  dirs.push(root);
  const captures = join(root, "Scratch", "graded");
  mkdirSync(captures, { recursive: true });
  const today = join(captures, "graded-today.json");
  const later = join(captures, "graded-scheduled.json");
  writeFileSync(today, raw);
  writeFileSync(later, scheduled);
  return { root, today, later };
}
function mockStore() {
  const data = new Map<string, Uint8Array>();
  const writes: string[] = [];
  const store: Pick<R2S3Client, "getObject" | "writeWithMetadata" | "bucket"> =
    {
      bucket: "f402-backups",
      async getObject(key) {
        const body = data.get(key);
        return body
          ? { status: 200, body, etag: null }
          : { status: 404, body: null, etag: null };
      },
      async writeWithMetadata(key, value, opts) {
        expect(opts?.ifNoneMatch).toBe("*");
        expect(opts?.cacheControl).toBe("private, no-store");
        expect(opts?.metadata?.sha256).toBe(sha256Hex(value));
        if (data.has(key)) throw new Error("already exists");
        writes.push(key);
        const bytes = Buffer.from(value);
        data.set(key, bytes);
        return bytes.length;
      },
    };
  return { store, data, writes };
}

test("original bytes, hash and row count survive local replacement, with manifest last", async () => {
  const { root, today } = fixture();
  const pair = await readGradedPair(root);
  writeFileSync(today, "[]");
  const { store, data, writes } = mockStore();
  const receipt = await archiveGradedPair(pair, batch, "full", store);
  expect(writes).toEqual([
    pair.today.descriptor.key,
    pair.scheduled.descriptor.key,
    receipt.key,
  ]);
  expect(Buffer.from(data.get(writes[0]!)!).toString()).toBe(raw);
  expect(Buffer.from(data.get(writes[1]!)!).toString()).toBe(scheduled);
  const manifest = Buffer.from(data.get(receipt.key)!).toString();
  expect(sha256Hex(manifest)).toBe(receipt.sha256);
  expect(JSON.parse(manifest)).toMatchObject({
    batchId: batch,
    mode: "full",
    files: receipt.files,
  });
  expect(pair.today.descriptor.rowCount).toBe(1);
  expect(manifest).not.toContain("TEST_PRIVATE");
  await archiveGradedPair(pair, batch, "full", store);
  expect(writes.length).toBe(3);
  await archiveGradedPair(pair, crypto.randomUUID(), "wagers-only", store);
  expect(writes.length).toBe(4);
});

test("changed file creates a new object and a reused batch cannot switch inputs", async () => {
  const { root, today } = fixture();
  const { store, writes } = mockStore();
  await archiveGradedPair(await readGradedPair(root), batch, "full", store);
  writeFileSync(today, raw + " ");
  await expect(
    archiveGradedPair(await readGradedPair(root), batch, "full", store),
  ).rejects.toThrow("ERR_GRADED_ARCHIVE_VERIFY");
  expect(writes.length).toBe(4);
});

test("a same-length hash mismatch stops the archive without a manifest", async () => {
  const pair = await readGradedPair(fixture().root);
  const { store, data, writes } = mockStore();
  data.set(pair.scheduled.descriptor.key, Buffer.from(raw));
  await expect(archiveGradedPair(pair, batch, "full", store)).rejects.toThrow(
    "ERR_GRADED_ARCHIVE_VERIFY",
  );
  expect(writes).toEqual([pair.today.descriptor.key]);
});
for (const status of [409, 412, "timeout"]) {
  test("read-back proves an uncertain write after " + status, async () => {
    const pair = await readGradedPair(fixture().root);
    const { store, writes } = mockStore();
    const put = store.writeWithMetadata;
    store.writeWithMetadata = async (...args) => {
      await put(...args);
      throw new Error(String(status));
    };
    await archiveGradedPair(pair, batch, "full", store);
    expect(writes).toHaveLength(3);
  });
}
test("a missing object after an ambiguous failure is fatal", async () => {
  const pair = await readGradedPair(fixture().root);
  const { store } = mockStore();
  store.writeWithMetadata = async () => {
    throw new Error("timeout");
  };
  await expect(archiveGradedPair(pair, batch, "full", store)).rejects.toThrow(
    "ERR_GRADED_ARCHIVE_PUT",
  );
});
test("reject missing or malformed captures without leaking input", async () => {
  const { root, later } = fixture();
  for (const body of ["[TEST_PRIVATE", "{}", "[1]"]) {
    writeFileSync(later, body);
    await expect(readGradedPair(root)).rejects.toThrow(
      /ERR_GRADED_ARCHIVE_(JSON|ROWS) graded-scheduled.json$/,
    );
  }
  rmSync(later);
  await expect(readGradedPair(root)).rejects.toThrow("ENOENT");
});
test("fail closed without an account, credentials or expected destination", async () => {
  expect(() => archiveClient({})).toThrow("ERR_GRADED_ARCHIVE_ACCOUNT");
  expect(() =>
    archiveClient({ CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) }),
  ).toThrow("ERR_GRADED_ARCHIVE_CREDENTIALS");
  const { store } = mockStore();
  await expect(
    archiveGradedPair(await readGradedPair(fixture().root), batch, "full", {
      ...store,
      bucket: "wrong",
    }),
  ).rejects.toThrow("ERR_GRADED_ARCHIVE_BUCKET");
});

// Run the real CLI in an isolated root with the signed R2 adapter and an
// in-memory fetch implementation. Neither raw captures nor live credentials
// are available to the child process.
function cli(flags: string[], fault = "") {
  const { root } = fixture();
  const scripts = join(root, "scripts");
  mkdirSync(scripts);
  mkdirSync(join(root, "Scratch/agent-feed"));
  writeFileSync(
    join(root, "Scratch/agent-feed/roster.projected.json"),
    JSON.stringify({ players: [{ customerId: "TEST_PRIVATE", agent: "A" }] }),
  );
  const stream = join(root, "stream.jsonl");
  writeFileSync(
    stream,
    JSON.stringify({
      WagerNumber: 123,
      CustomerID: "A",
      InsertDateTime: "2026-12-11 12:00:00",
    }),
  );
  symlinkSync(resolve(import.meta.dir, "../lib"), join(root, "lib"), "dir");
  writeFileSync(join(root, "enriched_customers_full.json"), "[]");
  copyFileSync(
    resolve(import.meta.dir, "../scripts/publish_customer_patterns.ts"),
    join(scripts, "publish_customer_patterns.ts"),
  );
  const entry = join(scripts, "publish_book_ledger.ts");
  copyFileSync(
    resolve(import.meta.dir, "../scripts/publish_book_ledger.ts"),
    entry,
  );
  const preload = join(root, "intercept.js");
  writeFileSync(
    preload,
    `
 const objects=new Map();
 globalThis.fetch=async (url,opts)=>{
   const u=new URL(url);
   const path=u.pathname;
   if(u.host==="ledger.invalid"){
     console.error("MOCK_POST",path);
     if(path==="/upsert"){
       const b=JSON.parse(opts.body);
       if(!objects.has("/f402-backups/graded/v1/batches/"+b.batchId+".json"))throw Error("missing manifest");
       if(b.gradedWagers?.length&&b.gradedWagers[0].netUsd!==7)throw Error("input drift");
     }
     return Response.json({ok:true});
   }
   if(u.host!=="a".repeat(32)+".r2.cloudflarestorage.com"||!path.startsWith("/f402-backups/graded/v1/"))throw Error("wrong destination");
   console.error("MOCK_R2",opts.method,path);
   if(opts.method==="PUT"){
     const h=new Headers(opts.headers);
     if(h.get("if-none-match")!=="*"||!h.get("authorization")?.includes("if-none-match")||opts.redirect!=="error"||!opts.signal) throw Error("unsafe PUT");
     if(process.env.FAULT==="second"&&path.endsWith("scheduled.json"))return new Response(null,{status:403});
     objects.set(path,opts.body);
     return new Response(null,{status:200});
   }
   if(!objects.has(path))return new Response(null,{status:404});
   if(process.env.FAULT==="manifest"&&path.includes("/batches/"))return new Response("bad");
   return new Response(objects.get(path));
 };`,
  );
  return spawnSync(
    process.execPath,
    ["--no-env-file", "--preload", preload, entry, ...flags],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 10000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        F402_BETS_JSONL: stream,
        LEDGER_WRITE_TOKEN: "mock",
        BOOK_LEDGER_URL: "https://ledger.invalid/upsert",
        R2_ACCESS_KEY_ID: "fixture",
        R2_SECRET_ACCESS_KEY: "fixture",
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        BLOB_API_TOKEN: "mock",
        BLOB_TICKET_SECRET: "mock",
        CLOUDFLARE_R2_TOKEN_ID: "mock",
        CLOUDFLARE_R2_API_TOKEN: "mock",
        R2_BUCKET_NAME: "other",
        S3_ENDPOINT: "https://wrong.invalid",
        FAULT: fault,
      },
    },
  );
}
for (const mode of ["--graded-only", "--wagers-only", "--full"]) {
  test(mode + " verifies the manifest before the first POST", () => {
    const r = cli([mode]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr.match(/MOCK_R2 PUT/g)).toHaveLength(3);
    expect(r.stderr).toContain("MOCK_POST /upsert");
    if (mode !== "--full") expect(r.stderr).not.toContain("MOCK_POST /prune");
    expect(r.stderr.indexOf("graded_archive_verified")).toBeGreaterThan(0);
    expect(r.stderr.indexOf("graded_archive_verified")).toBeLessThan(
      r.stderr.indexOf("MOCK_POST"),
    );
    expect(JSON.parse(r.stdout).archive.files).toHaveLength(2);
    expect(r.stdout + r.stderr).not.toContain("TEST_PRIVATE");
  });
}
for (const fault of ["second", "manifest"]) {
  test(fault + " failure blocks ledger upsert and pruning", () => {
    const r = cli(["--graded-only"], fault);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("ERR_GRADED_ARCHIVE_");
    expect(r.stderr).not.toContain("MOCK_POST");
  });
}
test("dry run and prune-only do not write the archive", () => {
  const dry = cli(["--dry-run", "--graded-only"]);
  expect(dry.status, dry.stderr).toBe(0);
  expect(JSON.parse(dry.stdout).archivePreview).toHaveLength(2);
  expect(dry.stderr).not.toContain("MOCK_");
  const prune = cli(["--prune-only"]);
  expect(prune.status, prune.stderr).toBe(0);
  expect(prune.stderr).toContain("MOCK_POST /prune");
  expect(prune.stderr).not.toContain("MOCK_R2");
});

test("a legitimate empty day is archived, and missing data never becomes an empty day", async () => {
  const { root, today } = fixture();
  writeFileSync(today, "[]");
  const pair = await readGradedPair(root);
  expect(pair.today.descriptor.rowCount).toBe(0);
  const { store, data } = mockStore();
  await archiveGradedPair(pair, batch, "wagers-only", store);
  expect(data.get(pair.today.descriptor.key)?.length).toBe(2);
  rmSync(today);
  await expect(readGradedPair(root)).rejects.toThrow("ENOENT");
});
test("raw reports cannot fall back to credentials for an unrelated AWS workload", () => {
  expect(() =>
    archiveClient({
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      AWS_ACCESS_KEY_ID: "fake",
      AWS_SECRET_ACCESS_KEY: "fake",
    }),
  ).toThrow("ERR_GRADED_ARCHIVE_CREDENTIALS");
});
