import { describe, expect, test } from "bun:test";
import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CLI_PACKAGE_ROOT, buildPackage } from "./helpers.ts";

const BUILD_HOOKS = [
  "after-staging-ready",
  "after-prior-moved",
  "after-new-published",
  "after-backup-removed",
] as const;

// Exercise the real staging, locking, rollback and signal handling on each
// run. Only compilation is invariant across these publication failures.
async function prepareFixture(root: string, cli: string): Promise<void> {
  await buildPackage(CLI_PACKAGE_ROOT);
  const bin = join(root, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  await cp(join(CLI_PACKAGE_ROOT, "scripts"), join(cli, "scripts"), { recursive: true });
  await cp(join(CLI_PACKAGE_ROOT, "src", "runtime", "bin"), join(cli, "src", "runtime", "bin"), {
    recursive: true,
  });
  await cp(join(CLI_PACKAGE_ROOT, "dist"), join(root, "compiled"), { recursive: true });
  // The build resolves tsc relative to its own checkout. Keep this shim
  // confined to the fixture and copy fresh files for every transaction.
  const copier = [
    "#!/usr/bin/env bun",
    'import { cpSync } from "node:fs";',
    'cpSync("../../compiled", "dist-build", { recursive: true });',
    "",
  ].join("\n");
  await writeFile(join(bin, "tsc"), copier, {
    mode: 0o755,
  });
}

describe("CLI dist publication", () => {
  test("every injected publication failure or interruption keeps one complete canonical dist", async () => {
    const root = await mkdtemp(join(tmpdir(), "explodex-publication-"));
    const cli = join(root, "packages", "cli");
    try {
      await prepareFixture(root, cli);
      await runBuild(cli, { generation: "old" });
      expect(await generation(cli)).toBe("old");
      const original = await distInventory(cli);
      let current: "old" | "new" = "old";

      for (const hook of BUILD_HOOKS) {
        for (const mode of ["failure", "SIGINT", "SIGTERM"] as const) {
          const next: "old" | "new" = current === "old" ? "new" : "old";
          const result = await runBuild(cli, {
            generation: next,
            hook,
            mode,
            allowFailure: true,
          });
          expect(result.exitCode).not.toBe(0);
          expect(result.stderr).toContain(mode === "failure"
            ? `Injected CLI dist publication failure at ${hook}`
            : `CLI dist publication interrupted by ${mode}`);

          if (hook === "after-new-published" || hook === "after-backup-removed") {
            current = next;
          }
          expect(await generation(cli)).toBe(current);
          await assertCompleteDist(cli);
          // Check every emitted byte after commit as well as after rollback.
          expect(await distInventory(cli)).toEqual(original.map((entry) =>
            entry.path === "build-generation.txt"
              ? { ...entry, bytes: Buffer.from(current + "\n").toString("base64") }
              : entry
          ));
        }
      }

      const final = current === "old" ? "new" : "old";
      await runBuild(cli, { generation: final });
      expect(await generation(cli)).toBe(final);
      await assertCompleteDist(cli);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});

async function runBuild(cli: string, options: {
  generation: "old" | "new";
  hook?: typeof BUILD_HOOKS[number];
  mode?: "failure" | "SIGINT" | "SIGTERM";
  allowFailure?: boolean;
}): Promise<{ exitCode: number; stderr: string }> {
  const proc = Bun.spawn(["bash", "./scripts/run-build.sh"], {
    cwd: cli,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      EXPLODEX_CLI_BUILD_TEST_GENERATION: options.generation,
      ...(options.hook === undefined
        ? {}
        : {
            EXPLODEX_CLI_BUILD_TEST_HOOK: options.hook,
            EXPLODEX_CLI_BUILD_TEST_MODE: options.mode ?? "failure",
          }),
    },
  });
  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  if (!options.allowFailure && exitCode !== 0) {
    throw new Error(`CLI build failed (${exitCode}): ${stderr}`);
  }
  return { exitCode, stderr };
}

async function generation(cli: string): Promise<string> {
  return (await readFile(
    join(cli, "dist", "build-generation.txt"),
    "utf8",
  )).trim();
}

async function assertCompleteDist(cli: string): Promise<void> {
  await access(join(cli, "dist", "bin", "explodex.js"));
  await access(join(
    cli,
    "dist",
    "runtime",
    "bin",
    "explodex-runtime-helper",
  ));
  await access(join(cli, "dist", "cli", "index.js"));
  await access(join(cli, "dist", "cli", "index.d.ts"));
}

async function distInventory(cli: string): Promise<Array<{ path: string; bytes: string }>> {
  const root = join(cli, "dist");
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  await walk(root);
  files.sort();
  return Promise.all(files.map(async (path) => ({
    path: relative(root, path),
    bytes: Buffer.from(await readFile(path)).toString("base64"),
  })));
}
