/**
 * @file tests/bun_file_io_contract.test.ts
 * @description Measured runtime contracts for `Bun.file`, `Bun.write`, `Bun.stdin/stdout/stderr`,
 * `BunFile`, and `FileSink` on Bun `1.4.5+a7733435c` (verified identically on `1.4.6-canary.1`).
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  closeSync,
  linkSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSameFileInode } from "../scripts/stage_dist.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mkDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-file-io-"));
  tempDirs.push(dir);
  return dir;
}

describe("BunFile, FileSink, and Bun.write contracts", () => {
  test("prototype surface and stdio descriptors", async () => {
    const dir = mkDir();
    const path = join(dir, "proto.txt");
    const bf = Bun.file(path);
    const sink = bf.writer({ highWaterMark: 16 });
    try {
      expect(
        Object.getOwnPropertyNames(Object.getPrototypeOf(bf)).sort(),
      ).toEqual([
        "arrayBuffer",
        "bytes",
        "constructor",
        "delete",
        "exists",
        "formData",
        "image",
        "json",
        "lastModified",
        "name",
        "size",
        "slice",
        "stat",
        "stream",
        "text",
        "type",
        "unlink",
        "write",
        "writer",
      ]);
      expect(
        Object.getOwnPropertyNames(Object.getPrototypeOf(sink)).sort(),
      ).toEqual([
        "_getFd",
        "close",
        "constructor",
        "end",
        "flush",
        "ref",
        "sinkId",
        "start",
        "unref",
        "write",
      ]);
      for (const streamFile of [Bun.stdin, Bun.stdout, Bun.stderr]) {
        expect(streamFile.size).toBe(Infinity);
        expect(streamFile.type).toBe("application/octet-stream");
        expect(streamFile.name).toBeUndefined();
      }
    } finally {
      await sink.end();
    }
  });

  test("missing files, directories, and Bun.write overloads", async () => {
    const dir = mkDir();
    const missing = Bun.file(join(dir, "missing.json"));
    expect(await missing.exists()).toBe(false);
    expect(missing.size).toBe(0);
    expect(missing.type).toBe("application/json;charset=utf-8");
    await expect(missing.delete()).rejects.toMatchObject({ code: "ENOENT" });

    expect((await Bun.file(dir).stat()).isDirectory()).toBe(true);
    await expect(Bun.file(dir).text()).rejects.toMatchObject({
      code: "EISDIR",
    });
    await expect(Bun.write(dir, "nope")).rejects.toMatchObject({
      code: "EISDIR",
    });

    await expect(
      Bun.write(join(dir, "absent", "x.txt"), "nope", { createPath: false }),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const sab = new SharedArrayBuffer(4);
    new Uint8Array(sab).set([1, 2, 3, 4]);
    const nested = join(dir, "sub", "deep", "out.bin");
    expect(await Bun.write(nested, sab)).toBe(4);
    expect(Array.from(await Bun.file(nested).bytes())).toEqual([1, 2, 3, 4]);

    const urlTarget = join(dir, "url.txt");
    expect(await Bun.write(new URL(`file://${urlTarget}`), "hello-url")).toBe(
      9,
    );
    const copied = join(dir, "copy.txt");
    expect(await Bun.write(Bun.file(copied), Bun.file(urlTarget))).toBe(9);
    expect(await Bun.file(copied).text()).toBe("hello-url");

    const respTarget = join(dir, "resp.json");
    expect(await Bun.write(respTarget, Response.json({ ok: true }))).toBe(11);
    expect(await Bun.file(respTarget).json()).toEqual({ ok: true });

    // Overwrite truncates; empty write produces 0 bytes.
    const trunc = join(dir, "trunc.txt");
    await Bun.write(trunc, "hello world!");
    await Bun.write(trunc, "hi");
    expect(await Bun.file(trunc).text()).toBe("hi");
    expect(await Bun.write(trunc, "")).toBe(0);
    expect(Bun.file(trunc).size).toBe(0);

    // Bun.file().write(), .stat(), .unlink(), and independent .bytes() copies.
    const direct = Bun.file(join(dir, "direct.txt"));
    expect(await direct.write("first")).toBe(5);
    expect(await direct.write("ok")).toBe(2);
    expect((await direct.stat()).size).toBe(2);
    expect(direct.lastModified).toBeGreaterThan(0);
    const b1 = await direct.bytes();
    const b2 = await direct.bytes();
    b1[0] = 0x58;
    expect(b2[0]).not.toBe(0x58);
    await direct.unlink();
    // Runtime trap (1.4.5 & 1.4.6-canary.1): reading .lastModified or .exists() before .unlink()
    // leaves .exists() returning stale `true` on the same BunFile handle even after deletion.
    expect(await Bun.file(join(dir, "direct.txt")).exists()).toBe(false);
    expect(await direct.exists()).toBe(true);
    const cleanUnlink = Bun.file(join(dir, "clean-unlink.txt"));
    await cleanUnlink.write("ok");
    await cleanUnlink.unlink();
    expect(await cleanUnlink.exists()).toBe(false);
  });

  test("BunFile.slice(-3), fd offset, and formData() traps", async () => {
    const dir = mkDir();
    const slicePath = join(dir, "s.json");
    await Bun.write(slicePath, "0123456789");
    const sf = Bun.file(slicePath);
    expect(await sf.slice(2, 5).text()).toBe("234");
    const expectedSliceType =
      Bun.semver.order(Bun.version, "1.4.6-0") >= 0
        ? "text/plain"
        : "text/plain;charset=utf-8";
    expect(sf.slice(0, 2, "text/plain").type).toBe(expectedSliceType);
    expect(sf.slice(0, 2).type).toBe("application/json;charset=utf-8");
    // Known divergence from Blob.prototype.slice: negative start yields empty bytes on BunFile
    // on macOS; the Linux 1.4.5 build returns the first three bytes instead ("012"). Same
    // revision, platform split.
    expect(await new Blob(["0123456789"]).slice(-3).text()).toBe("789");
    expect(await sf.slice(-3).text()).toBe(
      process.platform === "linux" ? "012" : "",
    );

    // Shared kernel offset: Bun.write(fd) leaves fd at EOF for immediate Bun.file(fd) reads.
    const rwPath = join(dir, "rw.txt");
    const fd = openSync(rwPath, "w+");
    const fdFresh = openSync(rwPath, "r");
    try {
      // @ts-expect-error bun-types@1.4.5 omits `number` fd even though Bun.write(fd, ...) works at runtime.
      expect(await Bun.write(fd, "hello-fd")).toBe(8);
      expect(await Bun.file(fd).text()).toBe("");
      expect(await Bun.file(fdFresh).text()).toBe("hello-fd");
      expect(Bun.file(fdFresh).size).toBe(8);
    } finally {
      closeSync(fd);
      closeSync(fdFresh);
    }

    // BunFile.formData() requires a multipart boundary on the MIME type.
    const formPath = join(dir, "form.txt");
    await Bun.write(
      formPath,
      '--b\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n--b--\r\n',
    );
    await expect(Bun.file(formPath).formData()).rejects.toThrow(
      "Invalid encoding",
    );
    const parsedForm = await Bun.file(formPath, {
      type: "multipart/form-data; boundary=b",
    }).formData();
    expect(parsedForm.get("k")).toBe("v");
  });

  test("FileSink flush, end(error), double end, and post-end write contracts", async () => {
    const dir = mkDir();
    const logPath = join(dir, "buffered.log");
    const sink = Bun.file(logPath).writer({ highWaterMark: 1024 });
    const sinkId: unknown = Reflect.get(sink, "sinkId");
    const getFd: unknown = Reflect.get(sink, "_getFd");
    expect(typeof sinkId).toBe("number");
    expect(typeof getFd).toBe("function");
    expect(typeof Reflect.apply(getFd as () => unknown, sink, [])).toBe(
      "number",
    );
    expect(sink.write("buffered")).toBe(8);
    expect(Bun.file(logPath).size).toBe(0);
    expect(sink.flush()).toBe(8);
    expect(Bun.file(logPath).size).toBe(8);
    // end() returns bytes flushed by end() itself (0 when flush() already drained the buffer).
    expect(await sink.end()).toBe(0);
    expect(await sink.end()).toBe(0);
    // Runtime trap: write() after end() returns boolean `true` and drops bytes instead of throwing.
    const afterEnd: unknown = sink.write("dropped");
    expect(afterEnd).toBe(true);
    expect(await Bun.file(logPath).text()).toBe("buffered");

    // Runtime trap: end(new Error(...)) does not abort or reject; buffered bytes still flush to disk.
    const abortPath = join(dir, "abort.log");
    const abortSink = Bun.file(abortPath).writer({ highWaterMark: 1024 });
    void abortSink.write("partial");
    expect(await abortSink.end(new Error("abort"))).toBe(7);
    expect(await Bun.file(abortPath).exists()).toBe(true);
    expect(Bun.file(abortPath).size).toBe(7);
  });

  test("self-copy truncation, MIME defaults, consumed Response, HWM, unref, and stdout piping", async () => {
    const dir = mkDir();

    // Docs say default MIME is text/plain; actual default for unknown/noext is application/octet-stream.
    expect(Bun.file(join(dir, "a.txt")).type).toBe("text/plain;charset=utf-8");
    expect(Bun.file(join(dir, "noext")).type).toBe("application/octet-stream");
    expect(Bun.file(join(dir, "a.weirdext")).type).toBe(
      "application/octet-stream",
    );
    expect(Bun.file(join(dir, "a.json")).type).toBe(
      "application/json;charset=utf-8",
    );
    expect(Bun.file(join(dir, "a.png"), { type: "image/png" }).type).toBe(
      "image/png",
    );

    // Data-loss trap (1.4.5 & 1.4.6-canary.1 on macOS): Bun.write(same, same) returns 14 and
    // truncates to "". On Linux the same 1.4.5 build returns 0 — record what the file holds so
    // the platform expectation can be pinned exactly.
    const selfPath = join(dir, "self.txt");
    await Bun.write(selfPath, "keep-me-intact");
    const selfBytes = await Bun.write(Bun.file(selfPath), Bun.file(selfPath));
    const selfText = await Bun.file(selfPath).text();
    console.log(
      "SELFCOPY-DIAG",
      JSON.stringify({ platform: process.platform, selfBytes, selfText }),
    );
    if (process.platform === "linux") {
      expect(selfBytes).toBe(0);
    } else {
      expect(selfBytes).toBe(14);
      expect(selfText).toBe("");
    }

    // Already-consumed Response rejects; empty 204 writes 0 bytes.
    const consumed = new Response("once");
    await consumed.text();
    await expect(Bun.write(join(dir, "c.txt"), consumed)).rejects.toThrow(
      "Body already used",
    );
    expect(
      await Bun.write(
        join(dir, "empty204.txt"),
        new Response(null, { status: 204 }),
      ),
    ).toBe(0);

    // highWaterMark does not synchronously flush on write("123456789"); data lands on end().
    const hwmPath = join(dir, "hwm.log");
    const hwm = Bun.file(hwmPath).writer({ highWaterMark: 8 });
    void hwm.write("1234567");
    expect(Bun.file(hwmPath).size).toBe(0);
    void hwm.write("89");
    expect(Bun.file(hwmPath).size).toBe(0);
    await hwm.end();
    expect(await Bun.file(hwmPath).text()).toBe("123456789");

    // unref() allows process exit 0 and still flushes buffered bytes.
    const unrefPath = join(dir, "unref.log");
    const unrefProc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `const w = Bun.file(${JSON.stringify(unrefPath)}).writer({ highWaterMark: 1024 }); w.write("hi"); w.unref();`,
      ],
      stdout: "pipe",
      stderr: "pipe",
      timeout: 2_000,
    });
    expect(unrefProc.exitCode).toBe(0);
    expect(await Bun.file(unrefPath).text()).toBe("hi");

    // Bun.write(Bun.stdout, Bun.file(src)) streams exact bytes.
    const src = join(dir, "cat.txt");
    await Bun.write(src, "cat-payload\n");
    const catProc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `await Bun.write(Bun.stdout, Bun.file(${JSON.stringify(src)}));`,
      ],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(catProc.exitCode).toBe(0);
    expect(catProc.stdout.toString()).toBe("cat-payload\n");

    // Bun.file(new URL(...)).stream() delivers full content.
    const reader = Bun.file(new URL(`file://${src}`))
      .stream()
      .getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(Buffer.concat(chunks).toString("utf8")).toBe("cat-payload\n");

    // Overwrite-without-truncate trap: Bun.file(p).writer() leaves trailing bytes of longer files.
    const reusePath = join(dir, "reuse.log");
    await Bun.write(reusePath, "ABCDEFGHIJKLMNOP\n");
    const reuseWriter = Bun.file(reusePath).writer();
    void reuseWriter.write("123\n");
    await reuseWriter.end();
    expect(await Bun.file(reusePath).text()).toBe("123\nEFGHIJKLMNOP\n");

    // Hardlinks and symlinks also wipe both paths under Bun.write(dest, src); isSameFileInode catches them.
    const orig = join(dir, "Orig.txt");
    const hard = join(dir, "hard.txt");
    const sym = join(dir, "sym.txt");
    await Bun.write(orig, "KEEP-HARDLINK-CONTENT");
    linkSync(orig, hard);
    symlinkSync(orig, sym);
    expect(isSameFileInode(orig, hard)).toBe(true);
    expect(isSameFileInode(orig, sym)).toBe(true);
    expect(isSameFileInode(orig, join(dir, "missing.txt"))).toBe(false);
    expect(await Bun.write(Bun.file(hard), Bun.file(orig))).toBe(21);
    expect(await Bun.file(orig).text()).toBe("");
    expect(await Bun.file(hard).text()).toBe("");
  });
});
