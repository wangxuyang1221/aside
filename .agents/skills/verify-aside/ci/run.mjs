import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { contractVersion, matrix, parseSuite, suitesFor } from "./matrix.mjs";
import { sha256 } from "./browser.mjs";
import { copyVerifier, extractCandidate, failureDetail, skill } from "./candidate.mjs";

const windows = process.platform === "win32";
const env = process.env;
const runner = env.RUNNER_TEMP;
const platform = windows ? "windows" : "macos";
const suites = suitesFor(platform, env.ASIDE_CANDIDATE === "true");
const proof = join(runner, "aside-proof.json");
const summary = {
  contractVersion, commit: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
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

function emptyRegistry(phase, result) {
  if (!windows) return;
  try {
    execFileSync("pwsh", ["-NoProfile", "-File", join(skill, "ci/registration.ps1")], { stdio: "pipe" });
  } catch (error) {
    summary.phase = phase;
    if (result) {
      result.result = "fail";
      result.errors.push("registration");
    }
    throw error;
  }
}

function windowsWorkspace() {
  // RUNNER_TEMP may be on ReFS. Check the actual user folder before creating any test data.
  execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = "Stop"
    $local = [Environment]::GetFolderPath("LocalApplicationData")
    if (!$local -or $local -ne $env:LOCALAPPDATA) { exit 1 }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($local))
    if ($drive.DriveType -ne "Fixed" -or $drive.DriveFormat -ne "NTFS") { exit 1 }
    for ($dir = [IO.DirectoryInfo]::new($local); $dir; $dir = $dir.Parent) {
      if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
    }
  `], { stdio: "pipe" });
  return mkdtempSync(join(env.LOCALAPPDATA, "aside-ci-"));
}

function tempEnv(temp) {
  return { ...env, TEMP: temp, TMP: temp, TMPDIR: temp, ASIDE_VERIFY_TEMP: temp };
}

let work;
try {
  let cwd = process.cwd();
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.equal(env.ASIDE_RUNNER_TYPE, "github-hosted");
  assert.equal(env.ASIDE_RACE_SEED, undefined);
  if (windows) {
    assert.equal(env.ASIDE_DISPOSABLE_WINDOWS, "1");
    emptyRegistry("registration-preflight");
    summary.phase = "artifact";
    const zip = resolve("dist/aside-windows-x64.zip");
    summary.artifact = await sha256(zip);
    assert.equal(readFileSync(zip + ".sha256", "utf8").split(/\s+/)[0], summary.artifact);
    summary.phase = "local-ntfs";
    work = windowsWorkspace();
    const options = { env: { ...tempEnv(work), NODE_PATH: "" }, stdio: "pipe" };
    summary.phase = "extract-mkdir";
    cwd = join(work, "Aside 测试");
    mkdirSync(cwd);
    summary.phase = "extract-zip";
    extractCandidate(zip, cwd, options.env);
    summary.phase = "extract-agents-guard";
    assert.equal(lstatSync(join(cwd, ".agents"), { throwIfNoEntry: false }), undefined);
    summary.phase = "extract-copy-skill";
    const siblings = readdirSync(work).sort();
    copyVerifier(process.cwd(), cwd);
    assert.deepEqual(readdirSync(work).sort(), siblings);
    summary.phase = "package-launch";
    save();
    execFileSync(process.execPath, [join(cwd, skill, "ci/package.mjs")], { ...options, cwd });
  } else {
    summary.artifact = await fingerprint(["dist", "extension"]);
  }
  console.log("Test artifact SHA-256", summary.artifact);
  for (const suite of suites) {
    emptyRegistry(suite.mode + "-registration-before");
    summary.phase = suite.mode;
    save();
    // Keep macOS socket paths short and never attribute another run's files to this suite.
    const temp = mkdtempSync(windows ? join(work, "s-") : "/tmp/a-");
    const started = Date.now();
    const child = spawnSync(process.execPath, [join(cwd, skill, "verify.mjs"), ...suite.args], {
      cwd, encoding: "utf8", timeout: 25 * 60_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...tempEnv(temp), NODE_PATH: "",
        ASIDE_REFERENCE_MCP: resolve("node_modules/@playwright/mcp/cli.js") },
    });
    const result = parseSuite(suite, child.stdout + "\n" + child.stderr, child.status);
    const port = child.stdout?.match(/^fixture pid=\d+ loopback port=(\d+)$/m)?.[1];
    console.log("Verifier PID", child.pid, "fixture port", port || "none");
    result.elapsedMs = Date.now() - started;
    result.privateState = readdirSync(temp).length;
    if (result.privateState) result.errors.push("private-state");
    if (child.error) result.errors.push(child.error.code === "ETIMEDOUT" ? "timeout" :
      child.error.code === "ENOBUFS" ? "output-limit" : "spawn");
    if (result.privateState || child.error) result.result = "fail";
    summary.suites.push(result);
    save();
    emptyRegistry(suite.mode + "-registration-after", result);
    result.registration = 0;
    if (!result.privateState) rmdirSync(temp);
    save();
    console.log(suite.mode, result.result, result.elapsedMs, "ms", result.failures, result.errors);
    for (const detail of result.diagnostics) console.log("Case failure", JSON.stringify(detail));
    if (result.result !== "pass") process.exitCode = 1;
    if (!result.portsReleased || result.lingering !== 0 || result.privateState) break;
  }
  summary.phase = "complete";
} catch (error) {
  // Child diagnostics can contain profile paths, invitations and raw MCP replies.
  Object.assign(summary, failureDetail(summary.phase, error));
  console.error("Verification failed during", summary.phase, summary.failure ?? "");
  process.exitCode = 1;
} finally {
  if (work) {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 4 });
    } catch {
      console.error("Verification workspace cleanup failed");
      summary.cleanup = "fail";
      process.exitCode = 1;
    }
  }
}
if (!process.exitCode && summary.suites.length === suites.length) summary.result = "pass";
save();
