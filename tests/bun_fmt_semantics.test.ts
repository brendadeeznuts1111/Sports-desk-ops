import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function formatInTemp(ext: string, source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bun-fmt-semantics-"));
  try {
    const path = join(dir, `fixture.${ext}`);
    writeFileSync(path, source);
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "fmt", path],
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    return readFileSync(path, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("bun fmt semantic preservation", () => {
  test("keeps the CSS escaped space", () => {
    const out = formatInTemp(
      "css",
      ".a { font-family: Font\\ Awesome, serif; }\n",
    );
    expect(out).toContain("Font\\ Awesome");
    expect(out).not.toContain("Font\\Awesome");
  });

  test("keeps descendant and namespace-qualified selectors distinct", () => {
    const source = readFileSync(
      join(import.meta.dir, "fixtures/fmt/combinator-vs-namespace.css"),
      "utf8",
    );
    const out = formatInTemp("css", source);
    // x |b is a descendant combinator; x|b is a namespace qualifier. Both stay.
    expect(out).toMatch(/x\s+\|b\s*\{/);
    expect(out).toMatch(/x\|b\s*\{/);
    expect(out.match(/\|b/g)?.length).toBe(2);
    expect(out).toContain("@namespace x url");
  });

  test("fmt --debug-check accepts the selector fixture", () => {
    const fixture = join(
      import.meta.dir,
      "fixtures/fmt/combinator-vs-namespace.css",
    );
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "fmt", "--debug-check", fixture],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  });

  test("leaves spec-invalid selector spacing untouched", () => {
    // Measured on 1.4.4: neither `x| b` nor `x |b` is normalized into a valid form.
    const out = formatInTemp(
      "css",
      "x| b { color: red; }\nx |b { color: blue; }\n",
    );
    expect(out).toContain("x| b");
    expect(out).toContain("x |b");
  });

  test("keeps Handlebars doctype and script comment lines", () => {
    const out = formatInTemp(
      "hbs",
      "<!DOCTYPE html>\n<div>{{value}}</div>\n<script>\n// keep this comment\nconst x = 1;\n</script>\n",
    );
    expect(out).toContain("<!DOCTYPE html>");
    expect(out).toMatch(/\/\/ keep this comment\s*\n\s*const x = 1;/);
    expect(out).not.toContain("// keep this comment const x = 1;");
  });

  test("sorts package.json with prettier-plugin-packagejson config and leaves it untouched without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-fmt-pkgjson-"));
    try {
      const pkg = join(dir, "package.json");
      const input = '{"version":"1.0.0","name":"x","scripts":{"a":"b"}}\n';
      writeFileSync(pkg, input);
      const bare = Bun.spawnSync({
        cmd: [process.execPath, "fmt", pkg],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(bare.exitCode).toBe(0);
      expect(Object.keys(JSON.parse(readFileSync(pkg, "utf8")))).toEqual([
        "version",
        "name",
        "scripts",
      ]);

      writeFileSync(
        join(dir, ".prettierrc.json"),
        '{"plugins":["prettier-plugin-packagejson"]}\n',
      );
      writeFileSync(pkg, input);
      const sorted = Bun.spawnSync({
        cmd: [process.execPath, "fmt", pkg],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(sorted.exitCode).toBe(0);
      expect(Object.keys(JSON.parse(readFileSync(pkg, "utf8")))).toEqual([
        "name",
        "version",
        "scripts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps leading space in JSX className template literals", () => {
    const out = formatInTemp(
      "tsx",
      'export const C = ({ open }: { open: boolean }) => <div className={`header${open ? " active" : ""}`} />;\n',
    );
    expect(out).toContain('" active"');
  });

  test("exits 2 and skips files when Prettier config lists an unsupported plugin", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-fmt-plugin-"));
    try {
      writeFileSync(
        join(dir, ".prettierrc.json"),
        '{"plugins":["prettier-plugin-jsdoc"]}\n',
      );
      const file = join(dir, "a.ts");
      writeFileSync(file, "const x=1\n");
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", "a.ts"],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(2);
      expect(proc.stderr.toString()).toContain("prettier-plugin-jsdoc");
      expect(readFileSync(file, "utf8")).toBe("const x=1\n");

      const allowed = Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--allow-unsupported", "a.ts"],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stderr.toString()).toContain("prettier-plugin-jsdoc");
      expect(readFileSync(file, "utf8")).toBe("const x = 1;\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves YAML |+ trailing blank lines and skips explicit .svelte under --no-svelte", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-fmt-yaml-svelte-"));
    try {
      const yaml = join(dir, "keep.yaml");
      writeFileSync(yaml, "k: |+\n  line1\n\n\nother: 1\n");
      const before = Bun.YAML.parse(readFileSync(yaml, "utf8"));
      const yProc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", yaml],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(yProc.exitCode).toBe(0);
      expect(Bun.YAML.parse(readFileSync(yaml, "utf8"))).toEqual(before);

      const svelte = join(dir, "c.svelte");
      writeFileSync(svelte, "<script>let a=1</script><div>{a}</div>\n");
      const sProc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--no-svelte", "c.svelte"],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(sProc.exitCode).toBe(2);
      expect(readFileSync(svelte, "utf8")).toBe(
        "<script>let a=1</script><div>{a}</div>\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("covers Tailwind fallback, --sort-package-json, bunfig svelte=false, CLI plugins, .oxfmtrc.json, --sort-imports/--jsdoc, and --migrate refusal", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-fmt-v144-gaps-"));
    try {
      // Without tailwindcss installed, --sort-tailwindcss leaves classes as-is.
      const tw = join(dir, "tw.tsx");
      writeFileSync(
        tw,
        'export const B = () => <button className="text-white px-4 sm:px-8 py-2 bg-sky-700 hover:bg-sky-800" />;\n',
      );
      const twProc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--no-config", "--sort-tailwindcss", tw],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(twProc.exitCode, twProc.stderr.toString()).toBe(0);
      expect(readFileSync(tw, "utf8")).toContain(
        "text-white px-4 sm:px-8 py-2 bg-sky-700 hover:bg-sky-800",
      );

      // --sort-package-json sorts top-level keys without a Prettier config and preserves scripts order.
      const pkg = join(dir, "package.json");
      writeFileSync(
        pkg,
        '{"version":"1.0.0","name":"z","scripts":{"z":"1","a":"2"}}\n',
      );
      const pkgProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          "fmt",
          "--no-config",
          "--sort-package-json",
          pkg,
        ],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pkgProc.exitCode, pkgProc.stderr.toString()).toBe(0);
      const parsedPkg = JSON.parse(readFileSync(pkg, "utf8")) as {
        scripts: Record<string, string>;
      };
      expect(Object.keys(parsedPkg)).toEqual(["name", "version", "scripts"]);
      expect(Object.keys(parsedPkg.scripts)).toEqual(["z", "a"]);

      // [fmt] svelte = false skips explicit .svelte files with exit 2.
      writeFileSync(join(dir, "bunfig.toml"), "[fmt]\nsvelte = false\n");
      const svelte = join(dir, "c.svelte");
      writeFileSync(svelte, "<script>let a=1</script><div>{a}</div>\n");
      const svProc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", svelte],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(svProc.exitCode).toBe(2);
      expect(svProc.stderr.toString()).toContain("No parser could be inferred");

      // --sort-imports + --jsdoc sort builtins before relative imports and format JSDoc.
      const mod = join(dir, "b.ts");
      writeFileSync(
        mod,
        'import z from "./z";\nimport a from "node:path";\n/** hello   world */\nexport const f = () => [z, a];\n',
      );
      const sortProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          "fmt",
          "--no-config",
          "--sort-imports",
          "--jsdoc",
          mod,
        ],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(sortProc.exitCode, sortProc.stderr.toString()).toBe(0);
      expect(readFileSync(mod, "utf8")).toBe(
        'import a from "node:path";\n\nimport z from "./z";\n/** Hello world */\nexport const f = () => [z, a];\n',
      );

      // CLI --plugin mirrors config handling: jsdoc exits 2, packagejson exits 0.
      const badPlugin = Bun.spawnSync({
        cmd: [
          process.execPath,
          "fmt",
          "--no-config",
          "--plugin=prettier-plugin-jsdoc",
          mod,
        ],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(badPlugin.exitCode).toBe(2);
      expect(badPlugin.stderr.toString()).toContain("prettier-plugin-jsdoc");

      const okPlugin = Bun.spawnSync({
        cmd: [
          process.execPath,
          "fmt",
          "--no-config",
          "--plugin=prettier-plugin-packagejson",
          pkg,
        ],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(okPlugin.exitCode, okPlugin.stderr.toString()).toBe(0);

      // --migrate is explicitly unsupported with exit 2.
      const migrate = Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--migrate=prettier"],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(migrate.exitCode).toBe(2);
      expect(migrate.stderr.toString()).toContain("does not support --migrate");

      // .oxfmtrc.json is honored and reported by --doctor --format=json.
      writeFileSync(
        join(dir, ".oxfmtrc.json"),
        JSON.stringify({ singleQuote: true, semi: false }) + "\n",
      );
      const ox = join(dir, "ox.ts");
      writeFileSync(ox, 'export const s: string = "hi";\n');
      const oxProc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", ox],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(oxProc.exitCode, oxProc.stderr.toString()).toBe(0);
      expect(readFileSync(ox, "utf8")).toBe("export const s: string = 'hi'\n");

      const docProc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--doctor", "--format=json"],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(docProc.exitCode, docProc.stderr.toString()).toBe(0);
      const doctor = JSON.parse(docProc.stdout.toString()) as {
        config: { path: string; kind: string };
      };
      expect(doctor.config.path).toBe(".oxfmtrc.json");
      expect(doctor.config.kind).toBe("oxfmt");

      // Under Prettier config, .svelte requires prettier-plugin-svelte to be listed.
      // Use a separate temp dir so the parent bunfig.toml [fmt] svelte = false does not override it.
      const svDir = mkdtempSync(join(tmpdir(), "bun-fmt-sv-prettier-"));
      try {
        const svFile = join(svDir, "a.svelte");
        writeFileSync(svFile, "<script>let a=1</script><div>{a}</div>\n");
        writeFileSync(join(svDir, ".prettierrc.json"), "{}\n");
        const svOff = Bun.spawnSync({
          cmd: [process.execPath, "fmt", svFile],
          cwd: svDir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(svOff.exitCode).toBe(2);
        writeFileSync(
          join(svDir, ".prettierrc.json"),
          JSON.stringify({ plugins: ["prettier-plugin-svelte"] }) + "\n",
        );
        const svOn = Bun.spawnSync({
          cmd: [process.execPath, "fmt", svFile],
          cwd: svDir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(svOn.exitCode, svOn.stderr.toString()).toBe(0);
        expect(readFileSync(svFile, "utf8")).toBe(
          "<script>\n  let a = 1;\n</script>\n\n<div>{a}</div>\n",
        );
      } finally {
        rmSync(svDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("covers nested .oxfmtrc.json vs --disable-nested-config, mixed unsupported plugins, pragmas, and ranges", () => {
    const dir = mkdtempSync(join(tmpdir(), "bun-fmt-deep-"));
    try {
      // Nested .oxfmtrc.json overrides root unless --disable-nested-config is passed.
      const sub = join(dir, "sub");
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(dir, ".oxfmtrc.json"),
        JSON.stringify({ singleQuote: false, semi: true }) + "\n",
      );
      writeFileSync(
        join(sub, ".oxfmtrc.json"),
        JSON.stringify({ singleQuote: true, semi: false }) + "\n",
      );
      const nf = join(sub, "a.ts");
      writeFileSync(nf, 'export const s = "hi";\n');
      expect(
        Bun.spawnSync({
          cmd: [process.execPath, "fmt", "--no-script", nf],
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        }).exitCode,
      ).toBe(0);
      expect(readFileSync(nf, "utf8")).toBe("export const s = 'hi'\n");

      writeFileSync(nf, 'export const s = "hi";\n');
      expect(
        Bun.spawnSync({
          cmd: [
            process.execPath,
            "fmt",
            "--no-script",
            "--disable-nested-config",
            nf,
          ],
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        }).exitCode,
      ).toBe(0);
      expect(readFileSync(nf, "utf8")).toBe('export const s = "hi";\n');

      // Mixed built-in + unsupported plugin skips ALL matched files (including package.json).
      const mix = join(dir, "mix");
      mkdirSync(mix, { recursive: true });
      writeFileSync(
        join(mix, ".prettierrc.json"),
        JSON.stringify({
          plugins: ["prettier-plugin-packagejson", "prettier-plugin-jsdoc"],
        }),
      );
      const pkg = join(mix, "package.json");
      const js = join(mix, "x.ts");
      writeFileSync(pkg, '{"version":"1.0.0","name":"a"}\n');
      writeFileSync(js, "const a=1\n");
      const mixProc = Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--no-script", pkg, js],
        cwd: mix,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(mixProc.exitCode).toBe(2);
      expect(mixProc.stderr.toString()).toContain("prettier-plugin-jsdoc");
      expect(readFileSync(pkg, "utf8")).toBe(
        '{"version":"1.0.0","name":"a"}\n',
      );
      expect(readFileSync(js, "utf8")).toBe("const a=1\n");

      // --require-pragma, --insert-pragma, --check-ignore-pragma, and --range-start/--range-end.
      const pr = join(dir, "pragma");
      mkdirSync(pr, { recursive: true });
      const pf = join(pr, "p.ts");
      writeFileSync(pf, "const x=1\n");
      Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--no-script", "--require-pragma", pf],
        cwd: pr,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(readFileSync(pf, "utf8")).toBe("const x=1\n");
      Bun.spawnSync({
        cmd: [process.execPath, "fmt", "--no-script", "--insert-pragma", pf],
        cwd: pr,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(readFileSync(pf, "utf8")).toBe("/** @format */\n\nconst x = 1;\n");

      const ig = join(pr, "ig.ts");
      writeFileSync(ig, "/** @noprettier */\nconst y=2\n");
      Bun.spawnSync({
        cmd: [
          process.execPath,
          "fmt",
          "--no-script",
          "--check-ignore-pragma",
          ig,
        ],
        cwd: pr,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(readFileSync(ig, "utf8")).toBe("/** @noprettier */\nconst y=2\n");

      const rf = join(pr, "r.ts");
      writeFileSync(rf, "const a=1\nconst b=2\n");
      Bun.spawnSync({
        cmd: [
          process.execPath,
          "fmt",
          "--no-script",
          "--range-start=10",
          "--range-end=20",
          rf,
        ],
        cwd: pr,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(readFileSync(rf, "utf8")).toBe("const a=1\nconst b = 2;\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
