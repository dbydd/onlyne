/**
 * Prepares this checkout for local development.
 *
 *   bun run devinstall
 *
 * It installs workspace dependencies, registers every package with `bun link` so another project
 * can consume the working tree, builds the workspace and exposes the gateway and MCP CLIs on PATH.
 * Runtime MCP registration is left to the operator.
 */
import { homedir } from "node:os";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PACKAGES = join(ROOT, "packages");
const BIN_DIR = join(homedir(), ".bun", "bin");
const BINS = ["onlyne-im-gateway", "onlyne-im-migrate", "onlyne-mcp-gateway", "onlyne-grok-bot", "onlyne-mcp-server", "onlyne-compute-broker"];

function run(cmd: string[], cwd: string): boolean {
  const result = Bun.spawnSync({ cmd, cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode === 0) return true;
  console.error(`\nfailed: ${cmd.join(" ")}  (in ${cwd})`);
  const detail = result.stderr.toString().trim() || result.stdout.toString().trim();
  if (detail.length > 0) console.error(detail);
  return false;
}

console.log("== bun install");
if (!run(["bun", "install"], ROOT)) process.exit(1);

console.log("== bun run build");
if (!run(["bun", "run", "build"], ROOT)) process.exit(1);

const entries = await readdir(PACKAGES, { withFileTypes: true });
const directories: string[] = [];
for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const directory = join(PACKAGES, entry.name);
  if (!(await Bun.file(join(directory, "package.json")).exists())) continue;
  directories.push(directory);
}
directories.sort();

console.log(`\n== bun link (${directories.length} packages)`);
for (const directory of directories) {
  const manifest = (await Bun.file(join(directory, "package.json")).json()) as { name: string };
  if (!run(["bun", "link"], directory)) process.exit(1);
  console.log(`   ${manifest.name}`);
}

console.log("\n== gateway binaries");
for (const name of BINS) {
  const path = join(BIN_DIR, name);
  console.log(`   ${(await Bun.file(path).exists()) ? "ok  " : "MISS"} ${path}`);
}

console.log("Done. Rebuild after changing TypeScript sources.");
