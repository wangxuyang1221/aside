import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { locked, windowsTar } from "./browser.mjs";
import { copyVerifier, extractCandidate, failureDetail, skill } from "./candidate.mjs";
import { caseDiagnostic, contractVersion, labRequirements, matrix, parseSuite, suitesFor, validate } from "./matrix.mjs";
import { checkRelease } from "./release.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const pass = { result: "pass", exitCode: 0, portsReleased: true, lingering: 0, registration: 0,
  privateState: 0, elapsedMs: 1 };

function example(tier) {
  const source = { run: "123", commit: "a".repeat(40), verifier: "b".repeat(40) };
  const candidate = { ...source, tier, windows: digest("windows"), macos: digest("macos"), core: "1.66.0" };
  const reports = matrix.platforms.map(platform => ({
    ...source, contractVersion, attempt: "1", phase: "complete", platform, artifact: candidate[platform],
    core: candidate.core, browser: locked.version, browserSha256: locked[platform], node: "22.22.2",
    arch: platform === "windows" ? "x64" : "arm64", image: "image", os: "build", result: "pass",
    expected: matrix.rows.map(row => row.id),
    suites: suitesFor(platform, true).map(({ mode, cases }) => ({ ...pass, mode, cases: [...cases], failures: [], schedules: 100 })),
  }));
  const records = labRequirements(tier).map(key => {
    const windows = key.platform === "windows";
    const scale = key.variant.match(/^dpi-(\d+)-zoom-(\d+)$/);
    const metrics = {
      "alpha-upgrade-rollback": { baseline: digest("different alpha") },
      "second-account": { accounts: 2 },
      "same-account-other-logon": { accounts: 1, logons: 2 },
      "stop-latency": { samples: 60, p95ms: 250 },
      "schedule-seeds": { seeds: 100, invalidWrites: 0 },
      "905s": { elapsedMs: 905000, heartbeats: 0 },
      "h5-positive": { samples: 100, initial: 95, final: 100 },
      "h5-negative": { samples: 100, invalidWrites: 0 },
      "parallel-500ms": { p95ms: 700, serialP95ms: 1000 },
      "blocked-5s": { p95ms: 999 },
    };
    return { ...key, ...pass, first: "pass", receipt: digest(JSON.stringify(key)),
      artifact: candidate[key.platform], version: locked.version, account: "standard",
      session: "interactive", node: "22.22.2", build: windows ? "10.0.26100" : "15.5",
      arch: windows ? "x64" : "arm64", uninstrumented: true,
      system: windows ? (tier === "supported" ? "windows-11" : "server-2025") : "macos",
      ...metrics[key.variant],
      ...(/^(ab|ba)-/.test(key.variant) && {
        samples: 30, p95ms: 125, peakMiB: 125, baselineP95ms: 100, baselinePeakMiB: 100,
      }),
      ...(scale && { dpiPercent: +scale[1], zoomPercent: +scale[2], capture: windows ? "WGC" : "ScreenCaptureKit",
        positiveControl: true, uninterrupted: true, flicker: 0, centerError: 1 }),
    };
  });
  return { candidate, reports, lab: { ...source, tier, stable: locked.version, blockers: [], records } };
}

test("Windows browser extraction selects System32 tar independently of PATH", () => {
  assert.equal(windowsTar("D:\\系统 目录"), "D:\\系统 目录\\System32\\tar.exe");
  for (const root of ["", "Windows", "C:Windows", "\\Windows", "/usr/bin"]) {
    assert.throws(() => windowsTar(root), /SystemRoot/);
  }
});

test("candidate extraction rejects relative paths before starting PowerShell", () => {
  assert.throws(() => extractCandidate("archive.zip", resolve("out")), { code: "ERR_ASSERTION" });
  assert.throws(() => extractCandidate(resolve("archive.zip"), "out"), { code: "ERR_ASSERTION" });
});

test("candidate extraction preserves literal Unicode paths and refuses overwrites", t => {
  const root = mkdtempSync(join(tmpdir(), "aside-zip-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "源 [文件]");
  const zip = join(root, "包 $变量.zip");
  const dest = join(root, "Aside 测试 '1'");
  mkdirSync(source);
  mkdirSync(dest);
  writeFileSync(join(source, "文件.txt"), "original");
  try {
    execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
      "[System.IO.Compression.ZipFile]::CreateFromDirectory($env:SOURCE_DIR, $env:ZIP_FILE)"],
    { env: { ...process.env, SOURCE_DIR: source, ZIP_FILE: zip }, stdio: "pipe" });
  } catch (error) {
    if (process.platform !== "win32" && error.code === "ENOENT") return t.skip("PowerShell unavailable");
    throw new Error("Could not create ZIP fixture");
  }
  try {
    extractCandidate(zip, dest, process.env);
  } catch (error) {
    assert.fail("ZIP fixture extraction failed: " + failureDetail("extract-zip", error).failure);
  }
  const file = join(dest, "文件.txt");
  assert.equal(readFileSync(file, "utf8"), "original");
  writeFileSync(file, "keep");
  assert.throws(() => extractCandidate(zip, dest, process.env), error =>
    failureDetail("extract-zip", error).failure === "IOException");
  assert.equal(readFileSync(file, "utf8"), "keep");
});

test("candidate runs an independent verifier copied between literal Unicode paths", t => {
  const root = mkdtempSync(join(tmpdir(), "aside-copy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "源 [文件]");
  const candidate = join(root, "Aside 测试 '1'");
  const source = join(checkout, skill);
  const target = join(candidate, skill);
  mkdirSync(join(source, "ci"), { recursive: true });
  mkdirSync(candidate);
  writeFileSync(join(source, "ci/package.mjs"), 'console.log("package-platform")');
  writeFileSync(join(source, "verify.mjs"), 'console.log("suite")');
  writeFileSync(join(source, "文件.bin"), Buffer.from([0, 255]));
  copyVerifier(checkout, candidate);
  assert.deepEqual(readdirSync(root).sort(), ["Aside 测试 '1'", "源 [文件]"]);
  assert.deepEqual(readdirSync(candidate), [".agents"]);
  assert.throws(() => copyVerifier(checkout, candidate), { code: "EEXIST" });
  rmSync(checkout, { recursive: true });
  assert.deepEqual(readFileSync(join(target, "文件.bin")), Buffer.from([0, 255]));
  const run = entry => execFileSync(process.execPath, [join(target, entry)],
    { cwd: candidate, encoding: "utf8", stdio: "pipe" }).trim();
  assert.equal(run("ci/package.mjs"), "package-platform");
  assert.equal(run("verify.mjs"), "suite");
  assert.throws(() => run("secret.mjs"), error =>
    failureDetail("package-launch", error).failure === "MODULE_NOT_FOUND");
});

test("verifier staging rejects missing entry points and linked directories", t => {
  const root = mkdtempSync(join(tmpdir(), "aside-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, skill);
  mkdirSync(join(source, "ci"), { recursive: true });
  const stage = () => copyVerifier(root, mkdtempSync(join(root, "candidate-")));
  assert.throws(stage, { code: "ENOENT" });
  writeFileSync(join(source, "ci/package.mjs"), "");
  assert.throws(stage, { code: "ENOENT" });
  writeFileSync(join(source, "verify.mjs"), "");
  symlinkSync(join(source, "ci"), join(source, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(stage, { code: "ERR_ASSERTION" });
});

test("preparation failures expose only exact phase markers and safe codes", () => {
  const error = { code: "secret", status: 1, stderr: "secret", message: "secret",
    stdout: Buffer.from("package-inventory\r\npackage-addon\r\npackage-host secret\r\nInvalidDataException\r\nsecret") };
  assert.deepEqual(failureDetail("package-launch", error), { phase: "package-addon", failure: 1 });
  assert.deepEqual(failureDetail("extract-zip", error), { phase: "extract-zip", failure: "InvalidDataException" });
  assert.deepEqual(failureDetail("extract-copy-skill", { ...error, code: "EPERM" }),
    { phase: "extract-copy-skill", failure: "EPERM" });
  assert.deepEqual(failureDetail("package-launch", { stdout: "package-sharp secret", code: "secret" }),
    { phase: "package-launch", failure: undefined });
  const stderr = Buffer.from("secret\r\n  code: 'ERR_MODULE_NOT_FOUND',\r\nsecret");
  assert.deepEqual(failureDetail("package-launch", { ...error, stderr }), { phase: "package-addon", failure: 1 });
  assert.deepEqual(failureDetail("package-launch", { stderr, status: 1 }),
    { phase: "package-launch", failure: "ERR_MODULE_NOT_FOUND" });
  for (const invalid of ["MODULE_NOT_FOUND", "  code: 'MODULE_NOT_FOUND', secret", "  code: 'secret',"]) {
    assert.deepEqual(failureDetail("package-launch", { stderr: invalid, status: 1 }),
      { phase: "package-launch", failure: 1 });
  }
});

test("the reviewed ledger binds all 71 promises to known cases", () => {
  validate(matrix);
  const changed = structuredClone(matrix);
  changed.rows.pop();
  assert.throws(() => validate(changed));
  assert.equal(matrix.rows.length, 71);
  for (const id of ["A02", "A06", "A11", "R2", "R3", "R5", "R7"]) {
    for (const name of matrix.rows.find(r => r.id === id).cases) {
      const incomplete = structuredClone(matrix);
      const row = incomplete.rows.find(r => r.id === id);
      row.cases = row.cases.filter(c => c !== name);
      assert.throws(() => validate(incomplete), new RegExp(id + " missing " + name));
    }
  }
  const supported = labRequirements("supported");
  assert.equal(supported.filter(row => row.platform === "windows" && row.variant.startsWith("dpi-")).length, 8);
});

test("only known case names and numeric cleanup facts survive the log filter", () => {
  const suite = matrix.suites.find(s => s.mode === "journeys");
  const log = ["fixture pid=123 loopback port=31337",
    ...suite.cases.map(name => "ok " + name + " (34ms) [synthetic-secret]"),
    "fixture released port=31337", "cleanup ok (tracked_pids=8, lingering=0) pids=123", ""].join("\r\n");
  const report = parseSuite(suite, log, 0);
  assert.equal(report.result, "pass");
  assert.doesNotMatch(JSON.stringify(report), /synthetic-secret/);
  assert.equal(parseSuite(suite, log, null).result, "fail");
  for (const invalid of [log.replace("lingering=0", "lingering=1"), log.replace("released port=31337", "released port=1"),
    log.replace(suite.cases[0], "unknown"), log + "FAIL setup: synthetic-secret"]) {
    const bad = parseSuite(suite, invalid, 0);
    assert.equal(bad.result, "fail");
    assert.doesNotMatch(JSON.stringify(bad), /synthetic-secret/);
  }
});

test("only verifier frames survive multiline assertions and Windows async stacks", () => {
  const root = new URL("file:///D:/Aside 测试/.agents/skills/verify-aside/");
  const message = "synthetic-secret\r\n    at fake (" + root.href + "parity.mjs:11:2)";
  const stack = ["AssertionError: " + message, "    at verifyPixels (" + root.href + "journeys.mjs:44:5)",
    "    at async desktop (" + root.href + "journeys.mjs:129:3)",
    "    at async D:\\Aside 测试\\.agents\\skills\\verify-aside\\verify.mjs:1096:6",
    "    at async " + root.href + "secret.mjs:33:4", "    at async file:///D:/other/parity.mjs:88:2",
    "    at listOnTimeout (node:internal/timers:588:17)"].join("\r\n");
  assert.deepEqual(caseDiagnostic({ code: "ERR_ASSERTION", message, stack }, root), {
    kind: "assertion", frames: ["journeys.mjs:44", "journeys.mjs:129", "verify.mjs:1096"],
  });
});

test("timeout sources and compact product faults remain distinct", () => {
  const suite = matrix.suites.find(s => s.mode === "parity");
  const error = { kind: "mcp-timeout", method: "tools/call", tool: "inspect", timeoutMs: 30000,
    stack: "Error\n    at async runParity (" + new URL("../parity.mjs", import.meta.url).href + ":1056:9)" };
  const log = "DIAG " + JSON.stringify(caseDiagnostic(error)) + "\r\nFAIL parity-attached (34567ms): timed out synthetic-secret";
  const report = parseSuite(suite, log, 1);
  assert.deepEqual(report.errors, ["timeout"]);
  assert.deepEqual(report.diagnostics, [{ case: "parity-attached", elapsedMs: 34567, kind: "mcp-timeout",
    method: "tools/call", tool: "inspect", timeoutMs: 30000, frames: ["parity.mjs:1056"] }]);
  assert.deepEqual(caseDiagnostic({ ...error, method: "initialize", stack: "" }),
    { kind: "mcp-timeout", method: "initialize", timeoutMs: 30000, frames: [] });
  assert.deepEqual(caseDiagnostic({ ...error, kind: "condition-timeout", stack: "" }),
    { kind: "condition-timeout", timeoutMs: 30000, frames: [] });
  assert.equal(caseDiagnostic({ name: "TimeoutError", message: "secret" }).kind, "playwright-timeout");
  const reply = '{"ok":false,"code":"WAIT_TIMEOUT","stage":"secret","effect":"none"}';
  assert.deepEqual(caseDiagnostic({ message: "Expected inspect to succeed, got error: " + reply }),
    { kind: "product-error", code: "WAIT_TIMEOUT", frames: [] });
  assert.deepEqual(caseDiagnostic({ code: "ERR_ASSERTION", message: "Screenshot failed: " + reply }),
    { kind: "assertion", code: "WAIT_TIMEOUT", frames: [] });
});

test("P21 evidence is bounded, attached-only and never turns an unconfirmed delivery into success", () => {
  const suite = matrix.suites.find(s => s.mode === "parity");
  const report = (data, arm = "attached") => parseSuite(suite,
    "DIAG " + JSON.stringify(data) + "\nFAIL parity-" + arm + " (5000ms): P21 drag failed", 1);
  const cdp = ["Input.setInterceptDrags", "Input.dragIntercepted", "Input.dispatchDragEvent"];
  for (const phase of ["idle", "started", "delivered", "unavailable"]) {
    const drag = { phase, confirmed: false, cdp, input: ["hover.ok", "down.ok", "move.sent", "cancel.error"],
      dom: ["hover.from", "down.from", "move.to"], pending: "stable" };
    const data = caseDiagnostic({ drag: { ...drag, args: "secret" },
      message: 'Expected pointer to succeed, got error: {"code":"WAIT_TIMEOUT","stage":"secret","effect":"unknown"}' });
    assert.deepEqual(data, { kind: "product-error", code: "WAIT_TIMEOUT", frames: [], drag });
    assert.deepEqual(report(data).diagnostics[0].drag, drag);
    assert.equal(report(data).result, "fail");
    assert.equal(report(data, "isolated").diagnostics[0].drag, undefined);
  }
  const drag = { phase: "unexpected-start", confirmed: false, cdp, pending: "runtime",
    input: [...Array(6).fill("cancel.throw"), "more"], dom: Array(8).fill("hover.other") };
  const stack = Array.from({ length: 10 }, (_, i) =>
    "    at " + new URL("../parity.mjs", import.meta.url).href + ":1000" + i + ":1").join("\n");
  const longest = caseDiagnostic({ kind: "mcp-timeout", method: "tools/call", tool: "pointer", timeoutMs: 30000, stack, drag });
  assert.ok(("DIAG " + JSON.stringify(longest)).length <= 512);
  assert.deepEqual(report(longest).diagnostics[0].drag, drag);
  for (const invalid of [{ phase: "secret" }, { confirmed: "secret" }, { cdp: ["secret"] },
    { cdp: [cdp, "secret"] }, { cdp: [...cdp, "secret"] }, { args: "secret" },
    { input: ["hover.secret"] }, { input: ["move.ok\nsecret"] }, { input: [["down.ok"]] },
    { input: Array(7).fill("up.ok") }, { input: ["more"] }, { pending: "secret" },
    { dom: ["down.secret"] }, { dom: [{ target: "secret" }] }, { dom: Array(9).fill("move.to") }]) {
    const data = { drag: { phase: "started", confirmed: false, ...invalid } };
    for (const result of [caseDiagnostic(data), report(data).diagnostics[0]]) {
      assert.doesNotMatch(JSON.stringify(result), /secret/);
      assert.deepEqual(result.drag, invalid.phase || invalid.confirmed ? undefined : { phase: "started", confirmed: false });
    }
  }
});

test("malformed and untrusted diagnostics cannot leak data or suppress failures", () => {
  const suite = matrix.suites.find(s => s.mode === "journeys");
  const injected = { kind: "mcp-timeout", method: "tools/call", tool: "browser_secret", timeoutMs: 99999999,
    code: "PRIVATE_SECRET", frames: ["secret/parity.mjs:1", "verify.mjs:0", "journeys.mjs:999999", ["parity.mjs:4"]],
    case: "secret", args: "secret", message: "secret" };
  const log = "DIAG " + JSON.stringify(injected) + "\nFAIL journey-h5 (1ms): secret";
  assert.deepEqual(parseSuite(suite, log, 1).diagnostics, [{ case: "journey-h5", elapsedMs: 1,
    kind: "mcp-timeout", method: "tools/call", frames: [] }]);
  for (const invalid of [log.replace("journey-h5", "secret"), log.replace("1ms", "999999999ms"),
    log.replace("DIAG ", "DIAG {"), log.replace("DIAG ", "DIAG " + "x".repeat(513))]) {
    const report = parseSuite(suite, invalid, 0);
    assert.equal(report.result, "fail");
    assert.deepEqual(report.diagnostics, []);
    assert.doesNotMatch(JSON.stringify(report), /secret/i);
  }
});

test("Windows startup and state failures retain only a diagnostic category", () => {
  const suite = matrix.suites.find(s => s.mode === "all");
  for (const [message, category] of [
    ["FAIL attached-complete-discovery (1ms): Windows setup failed: Aside requires NTFS", "filesystem"],
    ["FAIL setup: Windows setup failed: Aside requires a private user-owned NTFS directory", "state-permissions"],
    ["FAIL setup: Host registration changed", "registration"],
    ["Error: Windows observer failed", "observer"],
    ["", "incomplete"],
  ]) {
    const result = parseSuite(suite, message + " synthetic-secret", 1);
    assert.equal(result.result, "fail");
    assert.deepEqual(result.errors, [category]);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
  }
});

for (const tier of ["preview", "supported"]) {
  test("accept a complete " + tier + " evidence set", () => {
    const { candidate, reports, lab } = example(tier);
    assert.equal(checkRelease(candidate, reports, lab).tier, tier);
    assert.ok(Buffer.byteLength(JSON.stringify(lab)) < 64000);
  });
}

for (const [reason, mutate] of Object.entries({
  "unknown release tier": ({ candidate }) => candidate.tier = "development",
  "wrong candidate": ({ reports }) => reports[0].artifact = digest("rebuilt"),
  "wrong contract": ({ reports }) => reports[1].contractVersion = "0.5.0-alpha",
  "wrong commit": ({ reports }) => reports[1].commit = "c".repeat(40),
  "floating browser": ({ reports }) => reports[0].browserSha256 = digest("floating"),
  "replaced first attempt": ({ reports }) => reports[0].attempt = "2",
  "missing auto case": ({ reports }) => reports[1].suites[1].cases.pop(),
  "skipped parity": ({ reports }) => reports[0].suites[2].result = "skipped",
  "single seed": ({ reports }) => reports[1].suites[1].schedules = 1,
  "missing evidence": ({ lab }) => lab.records.pop(),
  "duplicate variant": ({ lab }) => lab.records[0] = lab.records[1],
  "duplicate receipt": ({ lab }) => lab.records[0].receipt = lab.records[1].receipt,
  "other package": ({ lab }) => lab.records[0].artifact = digest("rebuilt"),
  "same build as baseline": ({ candidate, lab }) =>
    lab.records.find(row => row.variant === "alpha-upgrade-rollback").baseline = candidate.windows,
  "missing DPI": ({ lab }) => lab.records.find(row => row.variant === "dpi-125-zoom-110").dpiPercent = 150,
  "missing login": ({ lab }) => lab.records.find(row => row.variant === "second-account").variant = "same-account-other-logon",
  "insufficient accounts": ({ lab }) => lab.records.find(row => row.variant === "second-account").accounts = 1,
  "wrong stable version": ({ lab }) => lab.stable = "100.0.0.1",
  "short watch": ({ lab }) => lab.records.find(row => row.variant === "905s").elapsedMs = 1,
  "stop delay": ({ lab }) => lab.records.find(row => row.variant === "stop-latency").p95ms = 251,
  "smoke benchmark": ({ lab }) => lab.records.find(row => row.variant === "ba-triple").samples = 1,
  "invalid memory baseline": ({ lab }) => lab.records.find(row => row.variant === "ab-single").baselinePeakMiB = 0,
  "wrong visual dispatch": ({ lab }) => lab.records.find(row => row.variant === "h5-negative").invalidWrites = 1,
  "admin runner": ({ lab }) => lab.records[0].account = "admin",
  "server as Win11": ({ lab }) => lab.records[0].system = "server-2025",
  "first failure": ({ lab }) => lab.records[0].first = "fail",
  "known blocker": ({ lab }) => lab.blockers.push("wrong-page"),
  "residual registration": ({ lab }) => lab.records[0].registration = 1,
  "unverified cleanup": ({ reports }) => delete reports[0].suites[0].privateState,
  "lost observer": ({ lab }) => lab.records.find(row => row.capture).positiveControl = false,
})) {
  test("reject " + reason, () => {
    const item = example("supported");
    mutate(item);
    assert.throws(() => checkRelease(item.candidate, item.reports, item.lab));
  });
}

test("all CI modes require exactly their own case set and cleanup evidence", () => {
  for (const suite of matrix.suites) {
    const doctor = suite.mode === "doctor";
    const lines = doctor ? ["ok stdio: 0.6.0-alpha discovery pid=42", "doctor cleanup lingering=0"] : [
      ...suite.cases.map(name => "ok " + name + " (1ms)" +
        (name === "isolated-race-replay" ? " [schedules=100 observed_clicks=100 interrupted=20]" : "")),
      "fixture pid=42 loopback port=2222", "fixture released port=2222", "cleanup ok (tracked_pids=8, lingering=0)",
    ];
    const log = lines.join("\r\n");
    assert.equal(parseSuite(suite, log, 0).result, "pass", suite.mode);
    for (const broken of [lines.slice(1), lines.slice(0, -1), [...lines, lines[0]]])
      assert.equal(parseSuite(suite, broken.join("\n"), 0).result, "fail");
    if (!doctor) assert.equal(parseSuite(suite, log + "\nok extra (1ms)", 0).result, "fail");
    if (suite.mode === "all") {
      assert.equal(parseSuite(suite, log.replace("observed_clicks=100", "observed_clicks=99"), 0).result, "fail");
      assert.equal(parseSuite(suite, log.replace(" interrupted=20", ""), 0).result, "fail");
    }
  }
});
