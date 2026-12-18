import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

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

export function failureDetail(phase, error) {
  // Only accept exact markers from the relevant child. Never forward its diagnostics.
  const output = error.stdout?.toString().split(/\r?\n/) ?? [];
  if (phase === "package-launch") {
    const check = output.findLast(line => /^package-(platform|inventory|addon-pe|host-pe|addon|host|sharp|png|jpeg|webp)$/.test(line));
    if (check) phase = check;
  }
  const codes = ["ENOENT", "EACCES", "EPERM", "EEXIST", "ENAMETOOLONG", "ENOSPC", "EBUSY", "ERR_ASSERTION"];
  const exceptions = ["InvalidDataException", "IOException", "PathTooLongException", "UnauthorizedAccessException",
    "DirectoryNotFoundException", "FileNotFoundException", "ArgumentException", "NotSupportedException"];
  let failure = phase === "extract-zip" ? output.find(line => exceptions.includes(line)) : undefined;
  if (!failure && codes.includes(error.code)) failure = error.code;
  if (!failure && Number.isInteger(error.status)) failure = error.status;
  return { phase, failure };
}
