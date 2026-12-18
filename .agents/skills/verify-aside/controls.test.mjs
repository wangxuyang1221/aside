import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { aliveWindows, compileObserver, recordTree, registration, requireDisposable, windows, within } from "./windows.mjs";
import { verifyResponseChecks } from "./contract.mjs";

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

test("an inaccessible PID requires a verified later creation time", { skip: !windows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "aside-identity-"));
  try {
    compileObserver(dir);
    // Deny only this disposable child's process handle. Its stdin remains open
    // until all probes finish, so even a 100 ns mismatch is deterministic.
    writeFileSync(join(dir, "Restricted.cs"), `
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
class Restricted {
    [DllImport("advapi32", SetLastError = true)]
    static extern bool SetKernelObjectSecurity(IntPtr handle, int info, byte[] descriptor);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    static void Main() {
        var birth = Process.GetCurrentProcess().StartTime.ToFileTimeUtc();
        var sd = new RawSecurityDescriptor("D:(D;;0x00101001;;;WD)(A;;GA;;;OW)");
        var bytes = new byte[sd.BinaryLength];
        sd.GetBinaryForm(bytes, 0);
        if (!SetKernelObjectSecurity(GetCurrentProcess(), 4, bytes)) throw new System.ComponentModel.Win32Exception();
        Console.WriteLine(birth);
        System.Threading.Tasks.Task.Factory.StartNew(() => Console.ReadLine()).Wait(20000);
    }
}`);
    const compiler = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
    const build = spawnSync(compiler, ["/nologo", "/platform:x64", "Restricted.cs"],
      { cwd: dir, windowsHide: true, encoding: "utf8", timeout: 30000 });
    assert.equal(build.status, 0, build.error?.message || build.stdout || build.stderr);
    const child = spawn(join(dir, "Restricted.exe"), [], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
    const done = once(child, "close");
    try {
      const lines = createInterface({ input: child.stdout });
      const { value: line } = await lines[Symbol.asyncIterator]().next();
      assert.match(line, /^\d+$/);
      const birth = BigInt(line);
      const probe = time => aliveWindows([child.pid], new Map([[child.pid, String(time)]]));
      assert.throws(() => probe(birth), /cannot confirm PID reuse/);
      assert.throws(() => probe(birth + 1n), /cannot confirm PID reuse/);
      assert.deepEqual(probe(birth - 1n), []);
      assert.throws(() => probe(birth), /cannot confirm PID reuse/);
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

test("the pinned v4 oracle rejects malformed successes and errors", verifyResponseChecks);
