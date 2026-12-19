import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { contractVersion, labRequirements, matrix, suitesFor } from "./matrix.mjs";
import { locked, sha256 } from "./browser.mjs";

const digest = /^[a-f0-9]{64}$/;
const version = /^\d+\.\d+\.\d+\.\d+$/;
const ids = matrix.rows.map(row => row.id);

function passed(result) {
  assert.equal(result.result, "pass");
  assert.equal(result.exitCode, 0);
  assert.equal(result.portsReleased, true);
  for (const key of ["registration", "privateState", "lingering"]) assert.equal(result[key], 0, key);
  assert.ok(Number.isSafeInteger(result.elapsedMs) && result.elapsedMs > 0);
}

function measurements(row) {
  const positive = value => Number.isFinite(value) && value > 0;
  switch (row.variant) {
    case "alpha-upgrade-rollback":
      assert.match(row.baseline, digest);
      return assert.notEqual(row.baseline, row.artifact);
    case "second-account":
      return assert.ok(Number.isInteger(row.accounts) && row.accounts >= 2);
    case "same-account-other-logon":
      return assert.ok(row.accounts === 1 && Number.isInteger(row.logons) && row.logons >= 2);
    case "stop-latency":
      assert.ok(Number.isInteger(row.samples) && row.samples >= 60);
      return assert.ok(positive(row.p95ms) && row.p95ms <= 250);
    case "schedule-seeds":
      assert.ok(Number.isInteger(row.seeds) && row.seeds >= 100);
      return assert.equal(row.invalidWrites, 0);
    case "905s":
      return assert.ok(row.elapsedMs >= 905000 && row.heartbeats === 0);
    case "h5-positive":
      assert.ok(Number.isInteger(row.initial) && row.initial >= 95 && row.initial <= 100);
      return assert.ok(row.samples === 100 && row.final === 100);
    case "h5-negative":
      return assert.ok(row.samples === 100 && row.invalidWrites === 0);
    case "parallel-500ms":
      return assert.ok(positive(row.p95ms) && positive(row.serialP95ms) && row.p95ms <= 0.7 * row.serialP95ms);
    case "blocked-5s":
      return assert.ok(positive(row.p95ms) && row.p95ms < 1000);
  }
  if (/^(ab|ba)-(single|triple)$/.test(row.variant)) {
    assert.ok(row.samples === 30 && positive(row.p95ms) && positive(row.peakMiB));
    if (row.platform === "windows" && row.baseline === "first-release") return;
    assert.ok(positive(row.baselineP95ms) && row.p95ms <= 1.25 * row.baselineP95ms);
    assert.ok(positive(row.baselinePeakMiB) && row.peakMiB <= 1.25 * row.baselinePeakMiB);
  }
}

export function checkRelease(candidate, reports, lab) {
  const required = labRequirements(candidate.tier);
  assert.match(candidate.commit, /^[a-f0-9]{40}$/);
  assert.match(candidate.verifier, /^[a-f0-9]{40}$/);
  assert.match(candidate.run, /^[1-9]\d*$/);
  assert.equal(reports.length, matrix.platforms.length);
  for (const platform of matrix.platforms) {
    const report = reports.find(r => r.platform === platform);
    assert.equal(report.run, candidate.run);
    assert.equal(report.attempt, "1");
    assert.equal(report.commit, candidate.commit);
    assert.equal(report.verifier, candidate.verifier);
    assert.equal(report.artifact, candidate[platform]);
    assert.match(report.artifact, digest);
    assert.equal(report.node, "22.22.2");
    assert.equal(report.browser, locked.version);
    assert.equal(report.browserSha256, locked[platform]);
    assert.equal(report.arch, platform === "windows" ? "x64" : "arm64");
    assert.equal(report.core, candidate.core);
    assert.ok(report.image && report.os);
    assert.equal(report.phase, "complete");
    assert.equal(report.contractVersion, contractVersion);
    assert.equal(report.result, "pass");
    assert.deepEqual(report.expected, ids);
    const suites = suitesFor(platform, true);
    assert.deepEqual(report.suites.map(s => s.mode), suites.map(s => s.mode));
    for (const suite of suites) {
      const actual = report.suites.find(s => s.mode === suite.mode);
      passed(actual);
      assert.deepEqual(actual.failures, []);
      assert.deepEqual([...actual.cases].sort(), [...suite.cases].sort());
      if (suite.mode === "all") assert.equal(actual.schedules, 100);
    }
  }

  assert.deepEqual(lab.blockers, []);
  assert.equal(lab.tier, candidate.tier);
  assert.equal(lab.commit, candidate.commit);
  assert.equal(lab.verifier, candidate.verifier);
  assert.equal(lab.run, candidate.run);
  assert.match(lab.stable, version);
  assert.equal(lab.records.length, required.length);
  const receipts = new Set();
  for (const key of required) {
    const matches = lab.records.filter(row => Object.entries(key).every(([k, v]) => row[k] === v));
    assert.equal(matches.length, 1, "Missing or duplicate " + JSON.stringify(key));
    const [row] = matches;
    passed(row);
    measurements(row);
    assert.equal(row.first, "pass");
    assert.match(row.receipt, digest);
    assert.ok(!receipts.has(row.receipt), "Reused observation");
    receipts.add(row.receipt);
    assert.equal(row.artifact, candidate[key.platform]);
    assert.match(row.version, version);
    assert.equal(row.version, key.browser === "cft" ? locked.version : lab.stable);
    assert.equal(row.account, "standard");
    assert.equal(row.session, "interactive");
    assert.equal(row.node, "22.22.2");
    assert.match(row.build, /^\d+(\.\d+){1,3}$/);
    if (key.platform === "windows") {
      assert.equal(row.arch, "x64");
      assert.ok(row.system === "windows-11" || (candidate.tier === "preview" && row.system === "server-2025"));
      if (key.browser === "stable") assert.equal(row.uninstrumented, true);
    } else {
      assert.equal(row.arch, "arm64");
      assert.equal(row.system, "macos");
    }
    const scale = key.variant.match(/^dpi-(\d+)-zoom-(\d+)$/);
    if (scale) {
      assert.equal(row.dpiPercent, Number(scale[1]));
      assert.equal(row.zoomPercent, Number(scale[2]));
      assert.equal(row.capture, key.platform === "windows" ? "WGC" : "ScreenCaptureKit");
      assert.equal(row.positiveControl, true);
      assert.equal(row.uninterrupted, true);
      assert.equal(row.flicker, 0);
      assert.ok(Number.isFinite(row.centerError) && row.centerError >= 0 && row.centerError <= 1);
    }
  }
  return { tier: candidate.tier, ids: ids.length, variants: required.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PROOF_DIR, GITHUB_SHA, SOURCE_RUN, TIER, MAC_BUILD, WINDOWS_SHA256, LAB_JSON } = process.env;
  const candidate = {
    run: SOURCE_RUN, tier: TIER, commit: GITHUB_SHA, macos: MAC_BUILD, windows: WINDOWS_SHA256,
    verifier: execFileSync("git", ["rev-parse", "HEAD:.agents/skills/verify-aside"], { encoding: "utf8" }).trim(),
    core: JSON.parse(readFileSync("package.json")).dependencies["playwright-core"],
  };
  assert.equal(await sha256(join(PROOF_DIR, "windows-candidate/aside-windows-x64.zip")), WINDOWS_SHA256);
  const reports = ["windows-2025", "macos-15"].map(os =>
    JSON.parse(readFileSync(join(PROOF_DIR, "proof-" + os + "-locked-locked/aside-proof.json"))));
  console.log("Evidence verified", checkRelease(candidate, reports, JSON.parse(LAB_JSON)));
}
