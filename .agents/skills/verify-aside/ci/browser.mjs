import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { pathToFileURL } from "node:url";

export const locked = {
  version: "159.0.8154.112",
  windows: "15213afbf51b58d415731ad42d53fac7e2151b534c4325c2b14c5899e9ca9f31",
  macos: "5e17989f49537c43cc79c976d395f59fdae24d3e5c819922fd7ead662d9ad743",
};

export async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function windowsTar(systemRoot = process.env.SystemRoot) {
  // Git Bash can put GNU tar first on PATH. It treats drive letters as remote hosts.
  assert.match(systemRoot, /^[A-Za-z]:[\\/]/, "Expected an absolute Windows SystemRoot");
  return win32.join(systemRoot, "System32", "tar.exe");
}

async function install(channel) {
  const windows = process.platform === "win32";
  assert.equal(process.platform + "-" + process.arch, windows ? "win32-x64" : "darwin-arm64");
  assert.ok(["locked", "Stable", "Beta"].includes(channel));
  const platform = windows ? "win64" : "mac-arm64";
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "aside-cft-"));
  const zip = join(dir, "chrome.zip");
  const curl = (...args) => execFileSync(windows ? "curl.exe" : "curl",
    ["--fail", "--silent", "--show-error", "--location", "--retry", "2", "--max-time", "420", ...args]);
  const version = channel === "locked" ? locked.version : JSON.parse(curl(
    "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json"
  )).channels[channel].version;
  assert.match(version, /^\d+\.\d+\.\d+\.\d+$/);
  curl("-o", zip, "https://storage.googleapis.com/chrome-for-testing-public/" +
    version + "/" + platform + "/chrome-" + platform + ".zip");
  const digest = await sha256(zip);
  if (channel === "locked") assert.equal(digest, locked[windows ? "windows" : "macos"]);
  if (windows) execFileSync(windowsTar(), ["-xf", zip, "-C", dir]);
  else execFileSync("ditto", ["-x", "-k", zip, dir]);
  const executable = join(dir, "chrome-" + platform, windows ? "chrome.exe" :
    "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
  assert.ok(statSync(executable).isFile());
  const actual = windows ? execFileSync("pwsh", ["-NoProfile", "-Command",
    "(Get-Item -LiteralPath $env:CFT_EXE).VersionInfo.ProductVersion"],
    { env: { ...process.env, CFT_EXE: executable } }) : execFileSync(executable, ["--version"]);
  assert.equal(actual.toString().match(/\d+\.\d+\.\d+\.\d+/)?.[0], version);
  console.log("Chrome for Testing", version, platform, digest);
  appendFileSync(process.env.GITHUB_ENV, "ASIDE_CHROMIUM_EXECUTABLE=" + executable +
    "\nCFT_VERSION=" + version + "\nCFT_SHA256=" + digest + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await install(process.argv[2]);
