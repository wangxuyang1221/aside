import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { crc32, deflateRawSync } from "node:zlib";
import { aliveWindows, compileObserver, recordTree, registration, requireDisposable, windows, within } from "./windows.mjs";
import { checkResponse, verifyResponseChecks } from "./contract.mjs";
import { startFixtureServer, diagnosticText } from "./verify.mjs";
import { observeDragCommands, observeDragEvents, parcelPhase } from "./parity.mjs";

test("diagnostics mask local profile directories with either separator", () => {
  for (const [drive, slash] of [["", "/"], ["C:", "/"], ["d:", "\\"], ["C:", "\\\\"]]) {
    const home = [drive, "Users", "Test Account"].join(slash);
    assert.equal(diagnosticText(Error(home + slash + "file")), "<home>" + slash + "file");
  }
});

test("the fixture releases every held response and counts duplicate requests", async t => {
  const fixture = await startFixtureServer();
  t.diagnostic("fixture pid=" + process.pid + " port=" + fixture.port);
  const gate = fixture.holdResponse("/parity-gate");
  try {
    const replies = Promise.all([1, 2].map(async () => {
      const response = await fetch(fixture.baseUrl + "/parity-gate", { signal: AbortSignal.timeout(5000) });
      return response.text();
    }));
    const deadline = Date.now() + 3000;
    while (fixture.gateHits() < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(gate.pending());
    assert.equal(fixture.gateHits(), 2);
    gate.resume();
    gate.resume();
    assert.deepEqual(await replies, ["Released", "Released"]);
    assert.ok(!gate.pending());
  } finally {
    gate.resume();
    await fixture.close();
  }
});

test("P21 requires one trusted pickup and one correctly addressed, trusted parcel drop", () => {
  const start = { type: "dragstart", target: { id: "from" }, isTrusted: true };
  const drop = { type: "drop", target: { id: "to" }, isTrusted: true,
    dataTransfer: { getData: type => type === "text/plain" ? "parcel" : "" } };
  const phase = (...events) => events.reduce(parcelPhase, "idle");
  assert.equal(phase(start), "started");
  assert.equal(phase(start, drop), "delivered");
  for (const sequence of [
    [drop], [drop, start, drop], [start, start, drop], [start, drop, drop], [start, drop, start, drop],
    [{ ...start, isTrusted: false }, drop], [start, { ...drop, isTrusted: false }],
    [{ ...start, target: drop.target }, drop], [start, { ...drop, target: start.target }],
    [start, { ...drop, dataTransfer: { getData: () => "other" } }],
  ]) assert.notEqual(phase(...sequence), "delivered");
});

test("P21 tracks same-tab sends and independent replies without replacing or retrying commands", async () => {
  const probe = {};
  const listeners = new Set();
  const replies = [];
  function sendCommand() {
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  }
  const api = { sendCommand, onEvent: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } };
  runInNewContext(`(${observeDragCommands})(7)`, { chrome: { debugger: api }, __asideProbe: probe });
  function mouse(type, buttons, tabId = 7) {
    const params = Object.freeze({ type, button: "left", buttons, x: 12345, y: 56789, detail: "secret" });
    const result = api.sendCommand({ tabId }, "Input.dispatchMouseEvent", params);
    assert.equal(result, replies.at(-1).promise);
  }
  mouse("mousePressed", 1, 8);
  for (const fn of listeners) fn({ tabId: 8 }, "Input.dragIntercepted");
  mouse("mouseMoved", 0);
  mouse("mousePressed", 1);
  mouse("mouseMoved", 1);
  mouse("mouseReleased", 0);
  api.sendCommand({ tabId: 7 }, "Runtime.callFunctionOn", { awaitPromise: true, functionDeclaration: "h.stop() /* secret */" });
  api.sendCommand({ tabId: 7 }, "Input.cancelDragging");
  replies[2].resolve("secret");
  replies[1].resolve();
  replies[4].reject(Error("secret"));
  replies[6].resolve();
  await Promise.resolve();
  const snapshot = structuredClone(probe.finishDrag());
  assert.deepEqual(snapshot, { cdp: [], input: ["hover.ok", "down.ok", "move.sent", "up.error", "cancel.ok"], pending: "stop" });
  assert.equal(api.sendCommand, sendCommand);
  assert.equal(listeners.size, 0);
  assert.equal(replies.length, 7);
});

test("P21 observes only trusted DOM stages, including off-target presses and held moves", () => {
  const handlers = {};
  const window = { parcel: "idle", addEventListener(type, fn, options) {
    assert.ok(options.capture && options.passive);
    handlers[type] = fn;
    options.signal.addEventListener("abort", () => delete handlers[type]);
  } };
  runInNewContext(`(${observeDragEvents})()`, { window, AbortController });
  const emit = (type, id, buttons = 0, isTrusted = true) =>
    handlers[type]({ type, target: { id }, buttons, isTrusted, button: 0 });
  emit("mousedown", "from", 1, false);
  emit("mousedown", "secret", 1);
  emit("mousemove", "to");
  emit("mousemove", "to", 1);
  emit("dragstart", "from", 1);
  emit("drop", "to", 0, false);
  emit("mouseup", "to");
  assert.deepEqual(structuredClone(window.__finishDrag()), ["down.other", "hover.to", "move.to", "start.from", "up.to"]);
  assert.equal(window.parcel, "idle");
  assert.deepEqual(handlers, {});
});

test("the disposable-account declaration is explicit", () => {
  for (const value of [undefined, "", "true", "0", "1 "])
    assert.throws(() => requireDisposable({ ASIDE_DISPOSABLE_WINDOWS: value }));
  requireDisposable({ ASIDE_DISPOSABLE_WINDOWS: "1" });
});

test("a recycled PID must belong to separate samples and the previous process must have exited", () => {
  const history = new Map();
  const row = birth => [42, 1, birth, 1024, "chrome.exe"].join("\t");
  const first = "134100000000000001", second = "134100000000000002";
  recordTree([row(first)], history);
  assert.throws(() => recordTree([row(first), row(second)], history), /Duplicate PID/);
  assert.throws(() => recordTree([row(second)], history, () => [42]), /Conflicting live/);
  assert.equal(history.get(42), first);
  recordTree([row(second)], history, (pids, prior) => {
    assert.deepEqual(pids, [42]);
    assert.equal(prior.get(42), first);
    return [];
  });
  assert.equal(history.get(42), second);
});

test("an inaccessible PID requires a verified later creation time", { skip: !windows }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "aside-identity-"));
  try {
    compileObserver(dir, { restrictedControl: true });
    // Keep one live process across both the readable and denied probes.
    writeFileSync(join(dir, "Restricted.cs"), `
using System;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
class Restricted {
    [DllImport("advapi32", SetLastError = true)]
    static extern bool SetKernelObjectSecurity(IntPtr handle, int info, byte[] descriptor);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr handle, out long created, out long end, out long kernel, out long user);
    static string ReadCommand() {
        var command = System.Threading.Tasks.Task.Factory.StartNew(() => Console.ReadLine());
        if (!command.Wait(30000)) throw new TimeoutException();
        return command.Result;
    }
    static void Main() {
        long birth, end, kernel, user;
        if (!GetProcessTimes(GetCurrentProcess(), out birth, out end, out kernel, out user))
            throw new System.ComponentModel.Win32Exception();
        Console.WriteLine(birth);
        if (ReadCommand() != "restrict") return;
        var sd = new RawSecurityDescriptor("D:(D;;0x00101001;;;WD)(A;;GA;;;OW)");
        var bytes = new byte[sd.BinaryLength];
        sd.GetBinaryForm(bytes, 0);
        if (!SetKernelObjectSecurity(GetCurrentProcess(), 4, bytes)) throw new System.ComponentModel.Win32Exception();
        Console.WriteLine("restricted");
        ReadCommand();
    }
}`);
    const compiler = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
    const build = spawnSync(compiler, ["/nologo", "/platform:x64", "Restricted.cs"],
      { cwd: dir, windowsHide: true, encoding: "utf8", timeout: 30000 });
    assert.equal(build.status, 0, build.error?.message || build.stdout || build.stderr);
    const child = spawn(join(dir, "Restricted.exe"), [], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
    const done = once(child, "close");
    try {
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const { value: line } = await lines.next();
      assert.match(line, /^\d+$/);
      const birth = BigInt(line);
      const probe = time => aliveWindows([child.pid], new Map([[child.pid, String(time)]]));
      assert.deepEqual(probe(birth), [child.pid]);
      child.stdin.write("restrict\n");
      assert.equal((await lines.next()).value, "restricted");
      const denied = time => assert.throws(() => probe(time),
        new RegExp(`cannot confirm PID reuse: ${child.pid}:${time} observed=${birth}\\b`));
      denied(birth);
      denied(birth + 1n);
      const warning = t.mock.method(console, "warn");
      assert.deepEqual(probe(birth - 1n), []);
      assert.deepEqual(warning.mock.calls.map(call => call.arguments), [
        [`Confirmed PID reuse after access denial: ${child.pid}:${birth - 1n} -> ${birth}`],
      ]);
      denied(birth);
    } finally {
      child.stdin.end();
      assert.equal((await done)[0], 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("registry observations require four views and one consistent user path", () => {
  const entries = (...values) => ["CurrentUser/Registry32", "CurrentUser/Registry64",
    "LocalMachine/Registry32", "LocalMachine/Registry64"].map((name, i) =>
      name + " " + (values[i] === undefined ? "-" : Buffer.from(values[i]).toString("base64")));
  assert.equal(registration(entries()), undefined);
  assert.equal(registration(entries("owned", "owned")), "owned");
  assert.equal(registration(entries(undefined, "owned")), "owned");
  assert.throws(() => registration(entries().slice(1)));
  assert.throws(() => registration(entries("owned", "other")));
  assert.throws(() => registration(entries("")));
  assert.throws(() => registration(entries(undefined, undefined, "foreign")));
});

test("exports must resolve inside the actual root", () => {
  const dir = mkdtempSync(join(windows ? tmpdir() : "/tmp", "aside-control-"));
  try {
    const root = join(dir, "root"), sibling = root + "-other";
    for (const d of [root, sibling]) {
      mkdirSync(d);
      writeFileSync(join(d, "字.txt"), "fixture");
    }
    symlinkSync(sibling, join(root, "link"), windows ? "junction" : "dir");
    within(root, join(root, "字.txt"));
    assert.throws(() => within(root, join(sibling, "字.txt")));
    assert.throws(() => within(root, join(root, "link", "字.txt")));
    assert.throws(() => within(root, root));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the pinned 0.6.0-alpha oracle rejects malformed successes and errors", verifyResponseChecks);

import { check } from "./oracle/check.mjs";
import { lifecycleCheck } from "./oracle/lifecycle-check.mjs";
import { closureCheck } from "./oracle/closure-check.mjs";
import { deliveryCheck } from "./oracle/delivery-check.mjs";
import { initial, step } from "./oracle/gesture.mjs";
import { checkDefaultTrace, checkRecording } from "./optional.mjs";

test("strict and wire schemas cover every registered union and reject invalid combinations", () => {
  assert.ok(check().violations > 0);
});
test("lifecycle includes reordered, conflicting and interrupted operations", () => {
  const { report } = lifecycleCheck();
  assert.equal(report.pairs, 264);
  assert.equal(report.ordered, 82);
});
test("dismissal and intervention prevent successful closure even after disappearance", () => {
  assert.deepEqual(closureCheck(), { decisions: 101, request: 4, retain: 97, closure: 27, done: 1, none: 1, unknown: 25 });
});
test("native layout is rechecked against all managed and unmanaged members", () => {
  assert.deepEqual(deliveryCheck().report, { pairs: 59, accepted: 7, ordinary: 1, seal: 19, finish: 32 });
});
test("a sent click can neither become none nor dispatch a second press", () => {
  for (const fault of ["timeout", "stop", "revoke", "crash", "mismatch"]) {
    let state = initial(1);
    const events = [];
    for (const input of ["arm", "move", "down1", fault, "reconnect", "repeat", "arm", "move", "down1", "up1"]) {
      const [next, action] = step(state, input);
      state = next;
      if (action) events.push(action);
    }
    assert.deepEqual(events, ["move", "down1"]);
    assert.equal(state.effect, "unknown");
  }
});
test("successful modern file publications require exactly one matching resource link", () => {
  const artifact = { artifact: "A", mime: "text/plain", bytes: 7, uri: "file:///sample.txt" };
  const link = { type: "resource_link", uri: artifact.uri, name: "sample.txt" };
  const data = { ok: true, key: "op", receipt: "R", effect: "done", artifact };
  const wire = (body, blocks, version) => ({
    content: [{ type: "text", text: JSON.stringify(body) }, ...blocks],
    isError: !body.ok, structuredContent: version === "2024-11-05" ? undefined : body,
  });
  for (const [name, args] of [["download", { key: "op", task: "T", download: "D" }],
    ["export_file", { key: "op", artifact: "A" }]]) {
    for (const version of ["2025-06-18", "2025-11-25", "2024-11-05"]) {
      const check = (blocks, body = data) => checkResponse(name, args, wire(body, blocks, version), version);
      if (version === "2024-11-05") {
        check([]);
        assert.throws(() => check([link]));
      } else {
        assert.throws(() => check([]));
        check([link]);
        check([{ ...link, mimeType: artifact.mime, title: "Sample", description: "Text file" }]);
        for (const field of ["mimeType", "description", "title"])
          for (const value of [1, "", "   ", null]) assert.throws(() => check([{ ...link, [field]: value }]));
      }
      for (const bad of [[link, link], [{ ...link, type: "text" }], [{ ...link, uri: link.uri + "x" }],
        [{ ...link, name: "" }], [{ ...link, name: "   " }], [{ ...link, name: 7 }],
        [{ ...link, unknown: "extra" }]]) assert.throws(() => check(bad));
      const { uri, ...cached } = artifact;
      check([], { ...data, artifact: cached });
      assert.throws(() => check([link], { ...data, artifact: cached }));
      const failure = { ok: false, code: "DENIED", stage: "authorize", effect: "none", next: "allow", artifact };
      check([], failure);
      assert.throws(() => check([link], failure));
    }
  }
  const pdf = { ...data, page: "next" };
  const check = blocks => checkResponse("pdf", { key: "op", page: "P" }, wire(pdf, blocks), "2025-11-25");
  check([]);
  assert.throws(() => check([link]));
});

test("a file signature alone cannot establish a playable recording or trace", () => {
  assert.throws(() => checkRecording("trace", Buffer.from("504b0506", "hex")));
  assert.throws(() => checkRecording("video", Buffer.from("1a45dfa37765626d", "hex")));
});

function traceZip(event, resource) {
  const files = [["trace.trace", JSON.stringify(event) + '\n{"type":"after"}\n']];
  if (resource) files.push([resource, "synthetic content"]);
  const entries = [], directory = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text);
    const packed = deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    entries.push(header, Buffer.from(name), packed);
    directory.push(central, Buffer.from(name));
    offset += header.length + name.length + packed.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, index, end]);
}

test("default trace ZIPs exclude screenshots, snapshots, sources and attachments", () => {
  const event = { type: "context-options", options: { sources: false, screenshots: false, snapshots: false } };
  checkDefaultTrace(traceZip(event));
  for (const field of ["sources", "screenshots", "snapshots"])
    assert.throws(() => checkRecording("trace", traceZip({ ...event, options: { [field]: true } })), /Unsafe default trace options/);
  for (const name of ["resources/src@abc.txt", "sources/file", "src/hash.ts", "file.js", "attachments/opaque",
    "resources/hash.png", "snapshots/frame"])
    assert.throws(() => checkDefaultTrace(traceZip(event, name)), /Unexpected default trace resource/);
  assert.throws(() => checkDefaultTrace(traceZip({ type: "after", attachments: [{ name: "code.ts" }] })),
    /Unexpected default trace capture/);
});

test("a video block must carry frame data for the declared video track", () => {
  const element = (id, ...parts) => {
    const body = Buffer.concat(parts);
    assert.ok(body.length < 127);
    return Buffer.concat([Buffer.from(id, "hex"), Buffer.from([128 + body.length]), body]);
  };
  const header = element("1a45dfa3", element("4282", Buffer.from("webm")));
  const one = Buffer.from([1]);
  const track = element("ae", element("83", one), element("d7", one), element("86", Buffer.from("V_VP8")));
  const tracks = element("1654ae6b", track);
  const cluster = (...data) => element("1f43b675", element("a3", Buffer.from(data)));
  const frame = cluster(129, 0, 0, 128, 42);
  const check = (...parts) => checkRecording("video", Buffer.concat([header, element("18538067", ...parts)]));
  check(tracks, frame);
  assert.throws(() => check(tracks, cluster(130, 0, 0, 128, 42)));
  assert.throws(() => check(tracks, cluster(129, 0, 0, 128)));
  assert.throws(() => check(tracks, element("ec", frame)));
  assert.throws(() => check(element("ec", tracks), frame));
});

import { journeyModes } from "./journeys.mjs";
import { attachedCases } from "./attached.mjs";
import { reliabilityCases, schedule } from "./reliability.mjs";
import { optionalCases } from "./optional.mjs";
import { parityModes } from "./parity.mjs";
import { matrix } from "./ci/matrix.mjs";

test("race seeds select distinct contenders, commit boundaries and stop phases", () => {
  const plans = Array.from({ length: 100 }, (_, i) => schedule(i + 1));
  assert.equal(new Set(plans.map(p => JSON.stringify([p.order, p.split]))).size, 100);
  for (const plan of plans) {
    assert.deepEqual([...plan.order].sort(), ["conflict", "fill", "replay", "rival"]);
    assert.ok(plan.split >= 0 && plan.split <= 4);
  }
  for (const phase of ["/pointermove", "/pointerdown"])
    assert.equal(plans.filter(p => p.phase === phase).length, 10);
});

test("the executable case registries agree with the reviewed CI matrix", () => {
  const cases = mode => matrix.suites.find(s => s.mode === mode).cases;
  assert.deepEqual(cases("all"), ["stdio-tools-and-legacy-reject", "isolated-policy-and-files",
    ...Object.keys(reliabilityCases), ...Object.keys(optionalCases), ...Object.keys(attachedCases)]);
  assert.deepEqual(cases("parity"), parityModes.map(name => "parity-" + name));
  assert.deepEqual(cases("journeys"), journeyModes.map(name => "journey-" + name));
});

function checkModern(name, args, data) {
  checkResponse(name, args, {
    content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: !data.ok,
  }, "2025-11-25");
}

test("ordered group evidence belongs only to the original append and its settled root receipt", () => {
  const args = { key: "K", existing: "G", append: ["A", "B"] };
  const legacy = { key: "K", task: "T", change: { keep: "A" } };
  const batch = { verified: true, results: [1, 2].map(tabId => ({ state: "completed", tabId })) };
  const done = { ok: true, effect: "done", key: "K", receipt: "R", task: "T", batch };
  const failure = { ...done, ok: false, code: "LAYOUT_CHANGED", stage: "dispatch", effect: "partial",
    next: "reconcile", batch: { verified: false, results: [batch.results[0], { state: "unknown", code: "OUTCOME_UNKNOWN" }] } };
  const lookup = { key: "K", expect: { tool: "group", args } };
  for (const { ok, stage, ...entry } of [done, failure]) {
    const result = ok ? done : failure;
    checkModern("group", args, result);
    const operation = { ...entry, tool: "group", scope: "root", state: "settled" };
    const reply = { ok: true, match: "same", operation };
    checkModern("outcome", lookup, reply);
    assert.throws(() => checkModern("group", legacy, result), /FOREIGN_BATCH/);
    assert.throws(() => checkModern("outcome", { ...lookup, expect: { tool: "group", args: legacy } }, reply), /FOREIGN_BATCH/);
    assert.throws(() => checkModern("outcome", lookup, { ...reply, match: "different" }), /FOREIGN_BATCH/);
    for (const change of [{ tool: "open" }, { scope: "task" }, { state: "expired", effect: "unknown" }])
      assert.throws(() => checkModern("outcome", { key: "K" },
        { ...reply, match: "unchecked", operation: { ...operation, ...change } }), /FOREIGN_BATCH/);
  }
  assert.throws(() => checkModern("open", { key: "K" }, failure), /FOREIGN_BATCH/);
  for (const bad of [{ ...batch, verified: false }, { ...batch, results: batch.results.slice(1) },
    { ...batch, results: [batch.results[0], batch.results[0]] }, { ...batch, results: failure.batch.results }])
    assert.throws(() => checkModern("group", args, { ...done, batch: bad }), /APPEND_/);
  for (const code of ["ARBITRARY", "NOT_ATTEMPTED"])
    assert.throws(() => checkModern("group", args, { ...failure, batch: {
      verified: false, results: [batch.results[0], { state: "unknown", code }],
    } }), /APPEND_/);
});

test("unresolved members expose only an inspection token and uncertain prefixes require reconciliation", () => {
  const member = { item: "I", access: "control", reason: "UNRESOLVED", inspectPage: "P" };
  const status = row => checkModern("status", { task: "T" }, { ok: true, kind: "task", task: "T", protocol: 6,
    coverage: [], tasks: ["T"], recovery: "connection", phase: "ready", members: [row] });
  status(member);
  for (const field of ["page", "proof", "review", "reason", "access"])
    assert.throws(() => status({ ...member, [field]: field === "access" ? "popup" : "X" }), /UNSAFE_INSPECT_PAGE/);
  const outcome = next => checkModern("outcome", { key: "K" }, { ok: true, match: "unchecked", operation: {
    key: "K", tool: "fill", receipt: "R", state: "settled", effect: "partial", completed: 1, total: 2, uncertainIndex: 1, next,
  } });
  for (const next of ["reconcile", "stop", "handoff"]) outcome(next);
  for (const next of ["outcome", "wait", "inspect"]) assert.throws(() => outcome(next), /UNSAFE_NEXT/);
  assert.throws(() => outcome("answer"), /MISSING_PROMPT/);
});
