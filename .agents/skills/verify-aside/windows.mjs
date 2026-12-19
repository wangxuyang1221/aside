import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const windows = process.platform === "win32";
const births = new Map();
let binary;

export function compileObserver(dir, { restrictedControl = false } = {}) {
  const compiler = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  binary = join(dir, "Observer.exe");
  const result = spawnSync(compiler, ["/nologo", "/platform:x64", "/out:" + binary,
    ...(restrictedControl ? ["/define:RESTRICTED_CONTROL"] : []),
    fileURLToPath(new URL("./Observer.cs", import.meta.url))], { windowsHide: true, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stdout || result.stderr);
  assert.deepEqual(observe("alive"), []);
}

export function observe(...args) {
  const result = spawnSync(binary, args.map(String), { windowsHide: true, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, "Windows observer failed: " + (result.error?.message || result.stderr));
  if (result.stderr) console.warn(result.stderr.trim());
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.pop(), "OK", "Truncated Windows observation");
  return lines;
}

export function windowsTree(inspectImage) {
  return recordTree(observe("tree", process.pid, ...(inspectImage ? [inspectImage] : [])), births, aliveWindows);
}

export function recordTree(lines, history, alive) {
  const sample = new Map();
  const rows = lines.map(line => {
    const [pid, ppid, birth, bytes, comm, image] = line.split("\t");
    assert.ok(+pid && +ppid && /^\d+$/.test(birth) && +bytes > 0 && comm, "Malformed process row");
    assert.ok(!sample.has(+pid), "Duplicate PID within sample");
    sample.set(+pid, birth);
    return { pid: +pid, ppid: +ppid, birth, bytes: +bytes, comm, image };
  });
  // A long suite may see Windows recycle a PID between snapshots. Retire the
  // earlier identity only after the observer confirms it is no longer live.
  const reused = rows.filter(({ pid, birth }) => history.has(pid) && history.get(pid) !== birth);
  if (reused.length) assert.deepEqual(alive(reused.map(row => row.pid), history), [], "Conflicting live process identities");
  for (const [pid, birth] of sample) history.set(pid, birth);
  return rows;
}

export function observeChild(pid) {
  assert.ok(windowsTree().some(p => p.pid === pid && p.ppid === process.pid), "Missing controlled child");
}

function identity(pid, history = births) {
  assert.ok(history.has(pid), "Unobserved process " + pid);
  return history.get(pid);
}

export function processIdentities(pids) {
  return new Map(pids.map(pid => [pid, identity(pid)]));
}

export function aliveWindows(pids, history = births) {
  const seen = [];
  for (let i = 0; i < pids.length; i += 500) {
    const batch = pids.slice(i, i + 500);
    seen.push(...observe("alive", ...batch.map(pid => pid + ":" + identity(pid, history))).map(Number));
  }
  return seen;
}

export function terminateOwned(pid, history = births) {
  observe("terminate", pid, identity(pid, history));
}

export async function whileLocked(file, tracker, waitUntil, test) {
  const child = spawn(binary, ["lock", file], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  tracker.trackPid(child.pid);
  const done = new Promise(resolve => child.once("close", resolve));
  let text = "";
  child.stdout.on("data", data => { text += data; });
  try {
    observeChild(child.pid);
    await waitUntil(() => text.includes("locked"), 5000, 25, "File was never locked");
    await test();
    assert.equal(child.exitCode, null, "File lock expired early");
  } finally {
    child.stdin.end();
    await waitUntil(() => child.exitCode !== null, 5000, 25, "File lock did not release");
    assert.equal(await done, 0);
  }
}

export async function desktopEvents(tracker, waitUntil) {
  const child = spawn(binary, ["events"], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  tracker.trackPid(child.pid);
  observeChild(child.pid);
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", text => { output += text; });
  const done = new Promise(resolve => child.once("close", resolve));
  tracker.finishDesktop = async () => {
    child.stdin.end();
    const exit = await Promise.race([done, new Promise(resolve => setTimeout(resolve, 3000))]);
    if (exit === undefined) child.kill("SIGKILL");
    assert.equal(exit, 0, "Desktop observation failed");
    const events = output.trim().split(/\r?\n/);
    assert.equal(events.shift(), "ready");
    assert.equal(events.pop(), "OK");
    assert.ok(events.some(e => /^event \d+ 3 /.test(e)), "No foreground events observed");
    console.log("  desktop events", JSON.stringify(events));
  };
  await waitUntil(() => output.includes("ready"), 5000, 50, "Desktop hooks not ready");
}

export function foreground() {
  const rows = observe("front");
  assert.equal(rows.length, 1);
  const [pid, hwnd, dpi, session, other] = rows[0].split(" ").map(Number);
  assert.ok(pid > 0 && hwnd && dpi && session > 0 && session === other, "Invalid interactive session");
  return { pid, hwnd, dpi, session };
}

export function registration(lines = observe("registration")) {
  assert.equal(lines.length, 4);
  const paths = new Set();
  for (const [index, line] of lines.entries()) {
    const [key, value] = line.split(" ");
    assert.equal(key, (index < 2 ? "CurrentUser" : "LocalMachine") + "/Registry" + (index % 2 ? 64 : 32));
    if (value === "-") continue;
    assert.ok(index < 2 && value, "Non-user or empty registration");
    paths.add(Buffer.from(value, "base64").toString("utf8"));
  }
  assert.ok(paths.size <= 1, "Conflicting host registrations");
  return [...paths][0];
}

export function requireDisposable(env = process.env) {
  assert.ok(env.ASIDE_DISPOSABLE_WINDOWS === "1", "Use a fresh disposable Windows account and set ASIDE_DISPOSABLE_WINDOWS=1");
}

export function within(root, path) {
  const part = relative(realpathSync(root), realpathSync(path));
  assert.ok(part && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part), "Path escapes fixture");
  return path;
}

export function stateHome(dir) {
  return windows ? join(dir, "Aside 私有") : dir;
}

const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
let installation;

function command(cli, args, home) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: dirname(cli), env: { ...process.env, ASIDE_HOME: home },
    windowsHide: true, timeout: 30000, encoding: "utf8",
  });
}

export function checkSetupRejection(cli, dir) {
  requireDisposable();
  assert.equal(registration(), undefined, "Host registration must be absent before guard test");
  const home = stateHome(dir);
  installation = { home, cli };
  const rejected = command(cli, ["setup", "--user-data-dir", dir], home);
  assert.ok(!rejected.error && rejected.status > 0, "Windows accepted a fake private host registry");
  assert.equal(registration(), undefined, "Rejected setup mutated registration");
  assert.ok(!existsSync(home), "Rejected setup created state");
  installation = undefined;
}

export function installWindows(cli, dir, extractCode) {
  requireDisposable();
  const home = stateHome(dir);
  if (!installation) {
    assert.equal(registration(), undefined, "Host registration must be absent before setup");
    installation = { home, cli };
  } else {
    assert.equal(home, installation.home, "Finish the previous installation before switching homes");
    assert.ok(installation.manifest && registration() === installation.manifest, "Host registration changed");
  }
  const result = command(cli, ["setup"], home);
  assert.equal(result.status, 0, "Windows setup failed: " + (result.error?.message || result.stderr));
  const manifest = registration();
  assert.ok(isAbsolute(manifest), "Expected an absolute manifest path");
  within(home, manifest);
  if (installation.manifest) assert.equal(manifest, installation.manifest);
  const fresh = !installation.manifest;
  installation = { home, cli, manifest };
  const hostManifest = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(hostManifest.name, "dev.aside.bridge");
  assert.equal(hostManifest.type, "stdio");
  assert.deepEqual(hostManifest.allowed_origins, ["chrome-extension://ofgppodddkhehjfakbaiabincnbcldbi/"]);
  assert.ok(isAbsolute(hostManifest.path) && /\.exe$/i.test(hostManifest.path));
  within(home, hostManifest.path);
  installation.host = hostManifest.path;
  assert.equal(hash(hostManifest.path), hash(join(dirname(cli), "aside-host.exe")));
  observe("private", home);
  observe("private", manifest);
  observe("private", hostManifest.path);
  const pairingCode = extractCode(result.stdout, result.stderr);
  assert.ok(/^\d{6}$/.test(pairingCode), "Expected a six-digit invitation");
  assert.ok(result.stdout.includes("15 minutes"), "Missing invitation lifetime");
  const client = JSON.parse(result.stdout.slice(result.stdout.search(/^\{/m)));
  assert.equal(client.command, process.execPath);
  assert.deepEqual(client.args, [cli, "mcp"]);
  assert.equal(client.env.ASIDE_HOME, home);
  for (const variable of ["ASIDE_TRUSTED_HOST", "ASIDE_ENABLE", "ASIDE_SETTINGS", "ASIDE_POLICY_FD"])
    assert.ok(!Object.hasOwn(client.env, variable), "Unexpected privileged startup setting " + variable);
  assert.ok(result.stdout.includes(join(dirname(dirname(cli)), "extension")), "Missing extension path");
  if (fresh) verifyDoctor();
  return { pairingCode, hostManifest };
}

export function nativeHosts(clients) {
  if (!installation?.host) return [];
  // Chrome runs the registered copy. The MCP process also starts a cleanup
  // helper from the package, using the same executable name and file contents.
  const name = basename(installation.host).toLowerCase();
  const rows = windowsTree(name).filter(row => row.comm.toLowerCase() === name);
  const launchers = rows.filter(row => row.image && !relative(installation.host, row.image));
  const helper = join(dirname(installation.cli), name);
  const parents = new Set([...clients].filter(client => !client.closed).map(client => client.pid));
  const helpers = rows.filter(row => parents.has(row.ppid) && row.image && !relative(helper, row.image));
  assert.equal(launchers.length + helpers.length, rows.length, "Unidentified native executable");
  console.log("  Windows registered hosts=" + launchers.length + " cleanup helpers=" + helpers.length);
  return launchers;
}

export function verifyDoctor(profiles) {
  const { home, cli, manifest } = installation;
  const before = () => readdirSync(home, { withFileTypes: true }).filter(e => e.isFile())
    .map(e => [e.name, hash(join(home, e.name)), statSync(join(home, e.name)).mtimeMs]).sort();
  const files = before();
  const result = command(cli, ["doctor"], home);
  assert.equal(result.status, 0, "Product doctor failed");
  assert.deepEqual(before(), files, "Product doctor modified private state");
  assert.equal(registration(), manifest);
  const report = JSON.parse(result.stdout);
  assert.equal(report.registration, "registered");
  assert.equal(report.session, "identified");
  assert.equal(report.policy, "allowed");
  assert.equal(report.state, "private");
  assert.equal(report.binary.launcher, true);
  if (profiles) {
    assert.equal(report.paired, profiles.length);
    assert.deepEqual(report.connections.filter(c => c.connected).map(c => c.profile).sort(), [...profiles].sort());
  }
}

export function uninstallWindows() {
  if (!installation) return;
  requireDisposable();
  const { home, cli, manifest } = installation;
  const path = registration();
  if (path !== undefined) {
    within(home, path);
    if (manifest) assert.equal(path, manifest, "Registration changed before teardown");
    const result = command(cli, ["uninstall"], home);
    assert.equal(result.status, 0, "Windows uninstall failed: " + (result.error?.message || result.stderr));
  } else assert.ok(!manifest, "Owned registration disappeared before uninstall");
  assert.equal(registration(), undefined, "Host registration left after uninstall");
  if (existsSync(home)) assert.deepEqual(readdirSync(home), [], "Private state left after uninstall");
  installation = undefined;
  console.log("  Windows uninstall verified, registration=0 private=0");
}

export function checkListeners(port, live) {
  const rows = observe("listeners").map(line => line.split(" ").map(Number));
  const fixture = rows.filter(([, pid, number]) => pid === process.pid && number === port);
  if (live) assert.ok(fixture.some(([family]) => family === 2), "TCP observer missed fixture");
  else assert.equal(fixture.length, 0, "Fixture listener still open");
  const owned = new Set(windowsTree().map(row => row.pid));
  assert.ok(!rows.some(([, pid]) => owned.has(pid)), "Unexpected TCP listener in the tested process tree");
}

export function checkNativeBuild(cli, chrome) {
  assert.equal(process.arch, "x64");
  const [major, minor] = process.versions.node.split(".").map(Number);
  assert.ok(major > 22 || major === 22 && minor >= 13);
  for (const file of [cli, ...["aside-host.exe", "aside-win.node"].map(name => join(dirname(cli), name)), ...(chrome ? [chrome] : [])]) {
    assert.ok(isAbsolute(file) && statSync(file).isFile());
    if (file !== cli) {
      const bytes = readFileSync(file);
      assert.equal(bytes.readUInt16LE(0), 0x5a4d);
      const start = bytes.readUInt32LE(60);
      assert.equal(bytes.readUInt32LE(start), 0x4550);
      assert.equal(bytes.readUInt16LE(start + 4), 0x8664);
    }
    console.log("  sha256", basename(file), hash(file));
  }
}
