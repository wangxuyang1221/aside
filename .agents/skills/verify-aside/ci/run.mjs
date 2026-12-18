import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { matrix, parseSuite, suitesFor } from "./matrix.mjs";
import { sha256 } from "./browser.mjs";

const windows = process.platform === "win32";
const env = process.env;
const runner = env.RUNNER_TEMP;
const skill = ".agents/skills/verify-aside";
const platform = windows ? "windows" : "macos";
const suites = suitesFor(platform, env.ASIDE_CANDIDATE === "true");
const proof = join(runner, "aside-proof.json");
const summary = {
  commit: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
  image: env.ImageVersion, os: release(), platform, arch: process.arch, node: process.versions.node,
  browser: env.CFT_VERSION, browserSha256: env.CFT_SHA256,
  core: JSON.parse(readFileSync("node_modules/playwright-core/package.json")).version,
  verifier: execFileSync("git", ["rev-parse", "HEAD:" + skill], { encoding: "utf8" }).trim(),
  expected: matrix.rows.map(row => row.id), suites: [], result: "fail", phase: "prepare",
};
const save = () => writeFileSync(proof, JSON.stringify(summary, null, 2) + "\n");
save();

async function fingerprint(paths) {
  const hash = createHash("sha256");
  for (const dir of paths) {
    for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()) {
      hash.update(file + "\0" + await sha256(file));
    }
  }
  return hash.digest("hex");
}

function emptyRegistry() {
  if (windows) execFileSync("pwsh", ["-NoProfile", "-File", join(skill, "ci/registration.ps1")]);
}

let cwd = process.cwd();
assert.equal(env.GITHUB_ACTIONS, "true");
assert.equal(env.ASIDE_RUNNER_TYPE, "github-hosted");
assert.equal(env.ASIDE_RACE_SEED, undefined);
if (windows) {
  assert.equal(env.ASIDE_DISPOSABLE_WINDOWS, "1");
  emptyRegistry();
  const zip = resolve("dist/aside-windows-x64.zip");
  summary.artifact = await sha256(zip);
  assert.equal(readFileSync(zip + ".sha256", "utf8").split(/\s+/)[0], summary.artifact);
  cwd = join(mkdtempSync(join(runner, "aside-ci-")), "Aside 测试");
  mkdirSync(cwd);
  execFileSync("tar.exe", ["-xf", zip, "-C", cwd]);
  assert.ok(!existsSync(join(cwd, ".agents")));
  cpSync(skill, join(cwd, skill), { recursive: true });
  summary.phase = "package";
  save();
  execFileSync(process.execPath, [join(skill, "ci/package.mjs")], { cwd, stdio: "inherit" });
} else {
  summary.artifact = await fingerprint(["dist", "extension"]);
}
console.log("Test artifact SHA-256", summary.artifact);
for (const suite of suites) {
  summary.phase = suite.mode;
  save();
  // Keep macOS socket paths short and never attribute another run's files to this suite.
  const temp = mkdtempSync(windows ? join(runner, "aside-run-") : "/tmp/a-");
  emptyRegistry();
  const started = Date.now();
  const child = spawnSync(process.execPath, [join(skill, "verify.mjs"), ...suite.args], {
    cwd, encoding: "utf8", timeout: 25 * 60_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...env, TEMP: temp, TMP: temp, TMPDIR: temp, ASIDE_VERIFY_TEMP: temp, NODE_PATH: "",
      ASIDE_REFERENCE_MCP: resolve("node_modules/@playwright/mcp/cli.js") },
  });
  const result = parseSuite(suite, child.stdout + "\n" + child.stderr, child.status);
  const port = child.stdout?.match(/^fixture pid=\d+ loopback port=(\d+)$/m)?.[1];
  console.log("Verifier PID", child.pid, "fixture port", port || "none");
  result.elapsedMs = Date.now() - started;
  result.privateState = readdirSync(temp).length;
  if (!result.privateState) rmdirSync(temp);
  summary.suites.push(result);
  save();
  emptyRegistry();
  result.registration = 0;
  if (result.privateState || child.error) result.result = "fail";
  save();
  console.log(suite.mode, result.result, result.elapsedMs, "ms", result.failures, result.errors);
  if (result.result !== "pass") process.exitCode = 1;
  if (!result.portsReleased || result.lingering !== 0 || result.privateState) break;
}
summary.phase = "complete";
if (!process.exitCode && summary.suites.length === suites.length) summary.result = "pass";
save();
