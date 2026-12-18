import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { copyTree } from "../copy-tree.mjs";

export const skill = ".agents/skills/verify-aside";

export function extractCandidate(zip, destination, env) {
  assert.equal(resolve(zip), zip);
  assert.equal(resolve(destination), destination);
  // Keep Unicode paths out of native tar arguments and PowerShell source.
  execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = "Stop"
    try {
      [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ASIDE_ZIP, $env:ASIDE_DESTINATION)
    } catch {
      if ($_.Exception.InnerException) { $_.Exception.InnerException.GetType().Name }
      exit 1
    }
  `], { env: { ...env, ASIDE_ZIP: zip, ASIDE_DESTINATION: destination }, stdio: "pipe" });
}

export function copyVerifier(checkout, candidate) {
  const contents = readdirSync(candidate);
  const agents = join(candidate, ".agents");
  const skills = join(agents, "skills");
  const target = resolve(candidate, skill);
  mkdirSync(agents);
  mkdirSync(skills);
  copyTree(resolve(checkout, skill), target);
  assert.deepEqual(readdirSync(candidate).sort(), [...contents, ".agents"].sort());
  assert.deepEqual(readdirSync(agents), ["skills"]);
  assert.deepEqual(readdirSync(skills), ["verify-aside"]);
  for (const entry of ["ci/package.mjs", "verify.mjs"]) {
    assert.ok(lstatSync(join(target, entry)).isFile());
  }
}

export function failureDetail(phase, error) {
  // Only accept exact markers from the relevant child. Never forward its diagnostics.
  const output = error.stdout?.toString().split(/\r?\n/) ?? [];
  if (phase === "package-launch") {
    const check = output.findLast(line => /^package-(platform|inventory|addon-pe|host-pe|addon|host|sharp|png|jpeg|webp)$/.test(line));
    if (check) phase = check;
    else {
      const code = error.stderr?.toString().match(/^  code: '(MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)',?$/m);
      if (code) return { phase, failure: code[1] };
    }
  }
  const codes = ["ENOENT", "EACCES", "EPERM", "EEXIST", "ENAMETOOLONG", "ENOSPC", "EBUSY", "ERR_ASSERTION"];
  const exceptions = ["InvalidDataException", "IOException", "PathTooLongException", "UnauthorizedAccessException",
    "DirectoryNotFoundException", "FileNotFoundException", "ArgumentException", "NotSupportedException"];
  let failure = phase === "extract-zip" ? output.find(line => exceptions.includes(line)) : undefined;
  if (!failure && codes.includes(error.code)) failure = error.code;
  if (!failure && Number.isInteger(error.status)) failure = error.status;
  return { phase, failure };
}
