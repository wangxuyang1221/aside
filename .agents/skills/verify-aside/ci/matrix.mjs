import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const matrix = JSON.parse(readFileSync(new URL("../features/windows-matrix.json", import.meta.url)));
const expected = ["P", "A", "R"].flatMap((prefix, i) =>
  Array.from({ length: [25, 22, 8][i] }, (_, n) => prefix + String(n + 1).padStart(i === 2 ? 1 : 2, "0")));

expected.push("G1", "G2", "G3", "G4", "G5", "S1", "S2", "S3", "S4", "S5", "S6", "S7", "C1", "C2", "C3", "V1");
export const contractVersion = "0.6.0-alpha";

export function validate(plan) {
  assert.deepEqual(plan.platforms, ["windows", "macos"]);
  assert.deepEqual(plan.rows.map(row => row.id), expected);
  assert.deepEqual(plan.suites.map(s => s.args.join(" ")),
    ["--doctor --all", "--all", "--parity", "--journeys", "--rollout", "--benchmark"]);
  assert.deepEqual(plan.suites.filter(s => s.candidate).map(s => [s.mode, s.candidate]),
    [["rollout", "macos"], ["benchmark", "macos"]]);
  const names = plan.suites.flatMap(s => s.cases);
  assert.equal(names.length, new Set(names).size);
  for (const row of plan.rows) {
    assert.ok(row.promise && row.verdict && row.observe && row.cases.length > 0, row.id);
    for (const name of row.cases) assert.ok(names.includes(name), row.id + " has an unknown case");
  }
  for (const name of names) assert.ok(plan.rows.some(row => row.cases.includes(name)), "Unmapped case " + name);
  const inventory = ["attached-complete-discovery", "attached-two-profiles-and-revoke"];
  const mandatory = {
    A02: inventory,
    A06: ["attached-complete-discovery", "attached-cross-connection-and-review"],
    A11: ["isolated-stop-fence", "attached-stop-in-flight"],
    R2: inventory,
    R3: ["attached-complete-discovery", "attached-edit-guards", "attached-replace-and-focus",
      "attached-popup-origin", "attached-cross-connection-and-review", "attached-sensitive-draft"],
    R5: ["isolated-race-replay", "isolated-intent-ownership", "isolated-stop-fence", "attached-stop-in-flight",
      "attached-cross-connection-and-review", "isolated-read-order", "attached-screenshot-recovery",
      "attached-append-interruption", "attached-two-profiles-and-revoke"],
    R7: ["isolated-policy-and-files", "attached-edit-guards", "optional-trace", "optional-video",
      "isolated-sensitive-input", "attached-sensitive-draft", "attached-two-profiles-and-revoke"],
    G4: ["attached-stop-in-flight", "attached-cross-connection-and-review"],
    V1: ["optional-trace", "optional-video"],
    C2: ["optional-network-scopes"],
  };
  const all = plan.suites.find(s => s.mode === "all").cases;
  for (const [id, cases] of Object.entries(mandatory)) {
    const row = plan.rows.find(r => r.id === id);
    for (const name of cases) assert.ok(all.includes(name) && row.cases.includes(name), id + " missing " + name);
  }
  const journeys = plan.suites.find(s => s.mode === "journeys").cases;
  for (const id of ["R3", "R7"]) {
    for (const name of ["journey-ssh", "journey-direct-login"])
      assert.ok(journeys.includes(name) && plan.rows.find(r => r.id === id).cases.includes(name), id + " missing " + name);
  }
  for (const group of plan.lab) {
    assert.ok(expected.includes(group.id) && plan.platforms.includes(group.platform));
    assert.ok(["stable", "cft"].includes(group.browser) && ["preview", "supported"].includes(group.tier));
    assert.ok(group.procedure && group.variants.length);
  }
}

validate(matrix);

export function suitesFor(platform, candidate) {
  return matrix.suites.filter(s => !s.candidate || (candidate && s.candidate === platform));
}

export function labRequirements(tier) {
  assert.ok(["preview", "supported"].includes(tier));
  return matrix.lab.filter(group => tier === "supported" || group.tier === "preview")
    .flatMap(({ variants, id, platform, browser }) => variants.map(variant => ({ platform, browser, id, variant })));
}

const { aside, playwright } = JSON.parse(readFileSync(new URL("../contracts.json", import.meta.url)));
assert.equal(aside.version, contractVersion);
const tools = new Set([...Object.values(aside.packages).flat(), ...Object.keys(playwright)]);
const faults = new Set(`
CRASHED CONFIDENTIAL KEY_CONFLICT STALE_PAGE STALE_TAB IMAGE_CHANGED STALE_TARGET STALE_PROOF PROTECTED HUMAN_ACTIVE
NOT_RETURNED UNRESOLVED PROMPT STALE_PROMPT STOPPED INVALID_EXPECT UNBALANCED SCRIPT_ERROR ENCODE_FAILED
ORIGIN_UNCONFIRMED UNSUPPORTED NO_PROFILE OFFLINE TIMEOUT SCOPE_UNAVAILABLE REVOKED DOCUMENT_CHANGED
ATTACH_FAILED BRIDGE_BUSY BRIDGE_ERROR BROWSER_UNAVAILABLE BUSY CANCELLED CAPACITY COLLAPSED
CONNECTION_LOST DEBUGGER_BUSY DELIVERY_MISMATCH DENIED DETACHED DETACH_FAILED DIALOG_PENDING
FILE_EXISTS FOCUS_CHANGED FRAME_UNAVAILABLE GRANT_REQUIRED GROUP_BUSY GROUP_UNAVAILABLE INCOMPLETE_VIEW
INIT_FAILED INVALID_ARGUMENT INVALID_FRAME INVALID_POLICY ISOLATED_ONLY LAST_MEMBER LAST_WINDOW_TAB
MISSING_MEMBER NOT_A_LINK NOT_GROUPED NOT_READY NO_PAGE NO_WINDOW OP_CONFLICT OUTCOME_UNKNOWN
PAGE_INIT_FAILED PAIRING_REVOKED PATH_OUTSIDE_ROOTS PAUSED PAYLOAD_TOO_LARGE PINNED PRIVATE_READ_ONLY
PROFILE_OFFLINE PROFILE_REQUIRED RESTRICTED_TARGET ROOT_MISMATCH SCENE_CHANGED SHOW_PARTIAL
STALE STALE_CANDIDATE STALE_CURSOR STALE_GROUP STALE_IMAGE STALE_REF TAB_PROTECTED TAB_SUSPENDED
TARGET_CHANGED TARGET_CLOSED TARGET_REPLACED TASK_ENDED TOOL_FAILED UNEXPECTED_MEMBER UNSUPPORTED_GEOMETRY
UPGRADE_REQUIRED USER_EDITED USER_STOPPED VIEW_CHANGED WAIT_TIMEOUT WINDOW_MINIMIZED WINDOW_MISMATCH WRONG_PROFILE
`.trim().split(/\s+/));
const frame = /^(?:verify|optional|session|parity|journeys|journey-fixtures|attached|contract|reliability|native-wire|rollout|windows-rollout|windows|screenshots)\.mjs:[1-9]\d{0,4}$/;

// Apply the same projection before logging and after reading untrusted child output.
function diagnostic(data, allowDrag) {
  const { kind, method, tool, timeoutMs, code, frames } = data ?? {};
  const result = { kind: ["mcp-timeout", "condition-timeout", "playwright-timeout", "assertion"].includes(kind)
    ? kind : "other" };
  if (kind === "mcp-timeout" && ["initialize", "tools/list", "tools/call"].includes(method)) {
    result.method = method;
    if (method === "tools/call" && tools.has(tool)) result.tool = tool;
  }
  if (result.kind.endsWith("-timeout") && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1_500_000)
    result.timeoutMs = timeoutMs;
  if (faults.has(code)) {
    result.code = code;
    if (result.kind === "other") result.kind = "product-error";
  }
  if (Array.isArray(frames))
    result.frames = frames.filter(value => typeof value === "string" && frame.test(value)).slice(0, 10);
  const { phase, confirmed, cdp, input, dom, pending } = data?.drag ?? {};
  if (allowDrag && typeof confirmed === "boolean" && [
    "idle", "started", "delivered", "untrusted", "wrong-source", "wrong-target",
    "wrong-payload", "unexpected-start", "unexpected-drop", "unavailable",
  ].includes(phase)) {
    result.drag = { phase, confirmed };
    const names = ["Input.setInterceptDrags", "Input.dragIntercepted", "Input.dispatchDragEvent"];
    if (Array.isArray(cdp) && cdp.length <= names.length && cdp.every(name => names.includes(name)))
      result.drag.cdp = [...cdp];
    if (Array.isArray(input) && input.length <= 7 && input.every((step, index) => index === 6 ?
      step === "more" : typeof step === "string" && /^(hover|down|move|up|cancel|other)\.(sent|ok|error|throw)$/.test(step)))
      result.drag.input = [...input];
    if (Array.isArray(dom) && dom.length <= 8 && dom.every(step =>
      typeof step === "string" && /^(hover|down|move|up|start|over|drop|end)\.(from|to|other)$/.test(step)))
      result.drag.dom = [...dom];
    if (["stable", "setup", "stop", "runtime"].includes(pending)) result.drag.pending = pending;
    // Keep the stage evidence inside the existing child diagnostic limit.
    while (result.frames?.length && JSON.stringify(result).length + 5 > 512) result.frames.pop();
  }
  return result;
}

export function caseDiagnostic(error, root = new URL("../", import.meta.url)) {
  const message = String(error?.message ?? "");
  // Skip multiline assertion text, including any frame-like page content.
  const stack = String(error?.stack ?? "").replace(message, "");
  const paths = [root.href, decodeURIComponent(root.pathname).replace(/^\/(?=[A-Za-z]:)/, "")];
  const frames = new Set();
  for (const line of stack.split(/\r?\n/)) {
    const location = /^\s+at (?:async )?(?:.* \()?(.+):\d+\)?$/.exec(line)?.[1]?.replaceAll("\\", "/");
    const path = paths.find(prefix => location?.startsWith(prefix));
    if (path) frames.add(location.slice(path.length));
  }
  // The compact fault is also used as the message of raw-result assertions.
  const code = /^(?:Expected \w+ to succeed, got error: |\w+ failed: )?\{(?:"ok":false,)?"code":"([A-Z_]+)","stage":/.exec(message)?.[1];
  const kind = error?.code === "ERR_ASSERTION" ? "assertion" :
    error?.name === "TimeoutError" ? "playwright-timeout" : error?.kind;
  return diagnostic({ kind, code, frames: [...frames], method: error?.method, tool: error?.tool,
    timeoutMs: error?.timeoutMs, drag: error?.drag }, true);
}

export function parseSuite(suite, output, exitCode) {
  const doctor = suite.mode === "doctor";
  const lines = output.split(/\r?\n/);
  const cases = [];
  const failures = [];
  const errors = [];
  const diagnostics = [];
  // Never include free-form stderr, paths, arguments, page content or MCP replies.
  const categories = [
    ["candidate", /Missing control candidate/],
    ["timeout", /timed? ?out/i],
    ["state-permissions", /private user-owned|private state|state permissions|parent ACL|untrusted parent|replace the state directory/i],
    ["filesystem", /\b(?:NTFS|ReFS|EACCES|EPERM|ENAMETOOLONG|ENOSPC)\b/i],
    ["registration", /registration|uninstall|setup failed/i],
    ["observer", /observer|observation/i],
    ["discovery", /discovery|catalog/i],
    ["pairing", /pairing|native host/i],
    ["target-closed", /TARGET_CLOSED/],
  ];
  const category = text => categories.find(([, regex]) => regex.test(text))?.[0];
  for (const [index, line] of lines.entries()) {
    const success = line.match(doctor ? /^ok (stdio): 0\.6\.0-alpha discovery pid=\d+$/ : /^ok ([\w-]+) \((\d+)ms\)/);
    if (success) {
      if (suite.cases.includes(success[1])) cases.push(success[1]);
      else failures.push("unexpected-case");
    }
    const failure = line.match(/^FAIL ([\w-]+)/);
    if (failure) {
      const previous = lines[index - 1];
      const elapsed = /^FAIL [\w-]+ \((\d{1,7})ms\):/.exec(line)?.[1];
      if (elapsed && suite.cases.includes(failure[1]) && previous?.startsWith("DIAG ") && previous.length <= 512) {
        try {
          diagnostics.push({ case: failure[1], elapsedMs: Number(elapsed),
            ...diagnostic(JSON.parse(previous.slice(5)), failure[1] === "parity-attached") });
        } catch {
          // A malformed diagnostic must never suppress a failure.
        }
      }
      failures.push(suite.cases.includes(failure[1]) ? failure[1] : "harness");
      errors.push(category(line.slice(failure[0].length)) || "assertion");
    }
  }
  const port = output.match(/^fixture pid=\d+ loopback port=(\d+)$/m)?.[1];
  const portsReleased = doctor || Boolean(port && lines.includes("fixture released port=" + port));
  const clean = doctor ? lines.includes("doctor cleanup lingering=0") :
    lines.some(line => /^cleanup ok \(tracked_pids=\d+, lingering=0\)/.test(line));
  const race = suite.mode !== "all" || lines.some(line =>
    /^ok isolated-race-replay \(\d+ms\) \[schedules=100 observed_clicks=100 interrupted=20\]$/.test(line));
  const complete = cases.length === suite.cases.length && suite.cases.every(name => cases.includes(name));
  const passed = exitCode === 0 && clean && complete && portsReleased && race && !failures.length;
  if (!passed && !errors.length) {
    errors.push(category(lines.filter(line => !line.startsWith("ok ")).join("\n")) ||
      (!complete ? "incomplete" : !clean || !portsReleased ? "cleanup" : !race ? "schedules" : "exit"));
  }
  return { mode: suite.mode, exitCode, cases, failures, errors, diagnostics, portsReleased, lingering: clean ? 0 : null,
    failedSeed: Number(output.match(/ASIDE_RACE_SEED=(\d{1,3})\b/)?.[1]) || null,
    schedules: suite.mode === "all" && race ? 100 : null, result: passed ? "pass" : "fail" };
}
