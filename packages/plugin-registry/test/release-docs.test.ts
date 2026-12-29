import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const repositoryRoot = join(import.meta.dir, "..", "..", "..");

describe("release documentation approval binding", () => {
  test("publishes approved tarballs only after immutable-tag verification", async () => {
    const docs = await readFile(join(repositoryRoot, "docs", "RELEASING.md"), "utf8");
    const ciWorkflow = await readFile(
      join(repositoryRoot, ".github", "workflows", "ci.yml"),
      "utf8",
    );
    const releaseWorkflow = await readFile(
      join(repositoryRoot, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const workflowDispatch = docs.indexOf("gh workflow run release.yml");
    const npmSection = docs.indexOf("## 6. Publish npm");

    expect(workflowDispatch).toBeGreaterThan(0);
    expect(workflowDispatch).toBeLessThan(npmSection);
    expect(docs).toContain("npm publish /absolute/path/to/reviewed/explodex-sdk-X.Y.Z.tgz");
    expect(docs).toContain("npm publish /absolute/path/to/reviewed/explodex-X.Y.Z.tgz");
    expect(docs).not.toContain("npm publish ./packages/sdk");
    expect(docs).not.toContain("npm publish ./packages/cli");
    expect(docs).toContain("git push origin <release-branch>");
    expect(docs).not.toContain("git push origin main");
    expect(ciWorkflow).toContain('- "codex/**"');
    expect(ciWorkflow).toContain("uses: jdx/mise-action@v4");
    expect(ciWorkflow).toContain('install_args: "node@22 node@24"');
    expect(releaseWorkflow).toContain("uses: jdx/mise-action@v4");
    expect(releaseWorkflow).toContain('install_args: "node@22 node@24"');
  });

  test("CI builds packages once before both type checks and the test suite", async () => {
    const ci = await readFile(join(repositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
    const manifest = await readFile(join(repositoryRoot, "package.json"), "utf8");
    const gate = await readFile(join(repositoryRoot, "scripts", "validate.sh"), "utf8");

    expect(ci.match(/run: bun run validate\s*$/gm)).toHaveLength(1);
    expect(ci).not.toContain("bun run build:npm");
    expect(ci).not.toContain("bun run checkTs");
    expect(ci).not.toContain("bun run --cwd packages/plugin-registry typecheck");
    expect(manifest).toContain('"validate": "./scripts/validate.sh"');

    const commands = gate.split("\n").filter((line) =>
      /^bun (run (build:npm|checkTs|--cwd packages\/plugin-registry typecheck)|test)\b/.test(line),
    );
    expect(commands).toEqual([
      "bun run build:npm",
      expect.stringMatching(/^bun run checkTs( --force)?$/),
      "bun run --cwd packages/plugin-registry typecheck",
      "bun test",
    ]);
  });
});
