#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const cliPath = join(repoRoot, "dist", "cli.js");
const extensionDir = join(repoRoot, "extension");
const extensionManifestPath = join(extensionDir, "manifest.json");
const chromiumExecutable = process.env.ASIDE_CHROMIUM_EXECUTABLE?.trim() || "";

const REQUIRED_TOOLS = [
  "aside_find",
  "aside_claim",
  "aside_open",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "aside_release",
  "aside_finish",
];

class VerificationFailure extends Error {}

function verify(condition, message) {
  if (!condition) throw new VerificationFailure(message);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitUntil(check, timeoutMs, intervalMs, message) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError instanceof Error ? ` (${lastError.message})` : "";
  throw new VerificationFailure(`${message}${suffix}`);
}

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePlaywright() {
  const pkgJson = join(repoRoot, "package.json");
  if (!existsSync(pkgJson)) return null;
  const req = createRequire(pkgJson);
  for (const pkg of ["playwright-core", "playwright"]) {
    try {
      const mod = req(pkg);
      if (mod?.chromium) return { name: pkg, chromium: mod.chromium };
    } catch {
      // Try next candidate package.
    }
  }
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function listDescendantProcesses(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const res = spawnSync("ps", ["-ax", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  if (res.status !== 0) return [];
  const childrenByParent = new Map();
  for (const rawLine of res.stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const comm = match[3].trim();
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push({ pid, ppid, comm });
  }
  const found = [];
  const queue = [rootPid];
  const seen = new Set([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of childrenByParent.get(current) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

function isBrowserProcess(proc) {
  return /chrom|headless_shell/i.test(proc.comm);
}

async function waitForPidsExit(pids, timeoutMs = 6_000) {
  const targets = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (targets.length === 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (targets.every((pid) => !isPidAlive(pid))) return true;
    await sleep(100);
  }
  return targets.every((pid) => !isPidAlive(pid));
}

function isPortReleased(port) {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolvePromise(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolvePromise(true);
    });
  });
}

function renderFixtureHtml(title, { initialDraft = "" } = {}) {
  const safeTitle = title.replace(/[<>&"]/g, "");
  const safeDraft = initialDraft.replace(/[<>&"]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${safeTitle}</title>
  <style>
    body { font-family: sans-serif; margin: 24px; }
    .spacer { height: 1200px; }
    .tail { height: 800px; }
  </style>
</head>
<body>
  <h1>${safeTitle}</h1>
  <label for="draft">Draft note</label>
  <input id="draft" type="text" aria-label="Draft note" value="${safeDraft}">
  <div id="status" role="status">count: 0 | draft: ${safeDraft}</div>
  <div class="spacer" aria-hidden="true"></div>
  <button id="action" type="button">Record check</button>
  <div class="tail" aria-hidden="true"></div>
  <script>
    window.__docToken = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
    window.__clickCount = 0;
    const draft = document.getElementById("draft");
    const status = document.getElementById("status");
    const action = document.getElementById("action");
    function render() {
      status.textContent = "count: " + window.__clickCount + " | draft: " + draft.value;
    }
    draft.addEventListener("input", render);
    action.addEventListener("click", () => {
      window.__clickCount += 1;
      render();
    });
  </script>
</body>
</html>`;
}

async function startFixtureServer() {
  const routes = new Map([
    ["/desk", () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Aside Desk</title></head><body><h1>Aside Desk</h1><input aria-label="Desk note" value="desk"></body></html>`],
    ["/isolated", () => renderFixtureHtml("Isolated Fixture Page")],
    ["/unshared", () => renderFixtureHtml("Unshared Secret Page")],
    ["/same", () => renderFixtureHtml("Shared Project Board")],
    ["/takeover", () => renderFixtureHtml("Takeover Target Page")],
    ["/revoke", () => renderFixtureHtml("Revoke Target Page")],
    ["/disconnect", () => renderFixtureHtml("Disconnect Target Page")],
  ]);

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const builder = routes.get(pathname);
    if (!builder) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(builder());
  });

  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  verify(address && typeof address === "object", "Fixture server failed to bind a loopback port.");
  const port = address.port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise((resolvePromise) => server.close(() => resolvePromise()));
      await waitUntil(() => isPortReleased(port), 3_000, 50, `Loopback port ${port} was not released.`);
    },
  };
}

class McpClient {
  constructor(asideHome, tracker) {
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderrChunks = [];
    this.closed = false;
    this.exitInfo = "";

    const env = { ...process.env, ASIDE_HOME: asideHome };
    if (chromiumExecutable) env.ASIDE_CHROMIUM_EXECUTABLE = chromiumExecutable;

    this.child = spawn(process.execPath, [cliPath, "mcp"], {
      cwd: repoRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pid = this.child.pid;
    tracker.trackPid(this.pid);
    tracker.trackClient(this);

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.#onStdout(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderrChunks.push(chunk);
      if (this.stderrChunks.length > 20) this.stderrChunks.shift();
    });
    this.child.on("exit", (code, signal) => {
      this.closed = true;
      this.exitInfo = `code=${code}, signal=${signal}`;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new VerificationFailure(`MCP process exited early (${this.exitInfo}). ${this.stderrSummary()}`));
      }
      this.pending.clear();
    });
  }

  stderrSummary() {
    const text = this.stderrChunks.join("").trim();
    return text ? `stderr: ${text.slice(-400)}` : "";
  }

  #onStdout(chunk) {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          newlineIndex = this.buffer.indexOf("\n");
          continue;
        }
        if (message && Object.prototype.hasOwnProperty.call(message, "id")) {
          const entry = this.pending.get(message.id);
          if (entry) {
            this.pending.delete(message.id);
            clearTimeout(entry.timer);
            entry.resolve(message);
          }
        }
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  request(method, params = {}, timeoutMs = 30_000) {
    verify(!this.closed, `Cannot send ${method}: MCP process already exited (${this.exitInfo || "unknown"}). ${this.stderrSummary()}`);
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new VerificationFailure(`MCP request ${method} timed out after ${timeoutMs}ms. ${this.stderrSummary()}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      this.child.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    if (this.closed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async initialize() {
    const res = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "aside-verifier", version: "1.0.0" },
    });
    verify(!res.error, `MCP initialize returned JSON-RPC error: ${JSON.stringify(res.error)}`);
    this.notify("notifications/initialized", {});
    return res.result;
  }

  async listTools() {
    const res = await this.request("tools/list", {});
    verify(!res.error, `tools/list returned JSON-RPC error: ${JSON.stringify(res.error)}`);
    verify(Array.isArray(res.result?.tools), "tools/list did not return a tools array.");
    return res.result.tools;
  }

  async callToolRaw(name, args = {}, timeoutMs = 30_000) {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    verify(!res.error, `tools/call(${name}) returned JSON-RPC error: ${JSON.stringify(res.error)}`);
    const result = res.result;
    verify(result && Array.isArray(result.content) && result.content.length > 0, `tools/call(${name}) returned empty content.`);
    verify(result.content[0]?.type === "text" && typeof result.content[0]?.text === "string", `tools/call(${name}) did not return text content[0].`);
    return result;
  }

  async callToolOk(name, args = {}, timeoutMs = 30_000) {
    const result = await this.callToolRaw(name, args, timeoutMs);
    verify(result.isError !== true, `Expected ${name} to succeed, got error: ${result.content[0].text}`);
    let parsed;
    try {
      parsed = JSON.parse(result.content[0].text);
    } catch {
      throw new VerificationFailure(`${name} response content[0].text is not valid JSON.`);
    }
    verify(parsed && typeof parsed === "object", `${name} JSON payload is not an object.`);
    return parsed;
  }

  async callToolError(name, args = {}, timeoutMs = 30_000) {
    const result = await this.callToolRaw(name, args, timeoutMs);
    verify(result.isError === true, `Expected ${name} to fail with isError: true, but it succeeded.`);
    const text = result.content[0].text.trim();
    verify(text.length > 0, `Expected ${name} error text to contain an error code.`);
    return text;
  }

  async close({ force = false } = {}) {
    if (this.closed) return;
    if (force) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
      await waitForPidsExit([this.pid], 5_000);
      return;
    }
    try {
      this.child.stdin.end();
    } catch {
      // Ignore broken pipe.
    }
    if (await waitForPidsExit([this.pid], 3_000)) return;
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Ignore already exited child.
    }
    if (await waitForPidsExit([this.pid], 3_000)) return;
    try {
      this.child.kill("SIGKILL");
    } catch {
      // Ignore already exited child.
    }
    await waitForPidsExit([this.pid], 2_000);
  }
}

class CleanupTracker {
  constructor() {
    this.pids = new Set();
    this.clients = new Set();
    this.contexts = new Set();
    this.servers = new Set();
    this.dirs = new Set();
  }

  trackPid(pid) {
    if (Number.isInteger(pid) && pid > 0) this.pids.add(pid);
  }

  trackClient(client) {
    this.clients.add(client);
  }

  trackContext(context) {
    this.contexts.add(context);
    const browserPid = context.browser?.()?.process?.()?.pid;
    if (browserPid) this.trackPid(browserPid);
  }

  trackServer(server) {
    this.servers.add(server);
  }

  trackDir(dir) {
    this.dirs.add(dir);
  }

  async cleanup() {
    for (const client of [...this.clients]) {
      for (const proc of listDescendantProcesses(client.pid)) this.trackPid(proc.pid);
      await client.close().catch(() => {});
    }
    this.clients.clear();

    for (const context of [...this.contexts]) {
      await Promise.race([context.close().catch(() => {}), sleep(5_000)]);
    }
    this.contexts.clear();

    for (const server of [...this.servers]) {
      await server.close().catch(() => {});
    }
    this.servers.clear();

    for (const pid of [...this.pids]) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Ignore exit race.
        }
      }
    }
    await waitForPidsExit([...this.pids], 3_000);
    for (const pid of [...this.pids]) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Ignore exit race.
        }
      }
    }
    await waitForPidsExit([...this.pids], 2_000);
    const lingering = [...this.pids].filter((pid) => isPidAlive(pid));

    for (const dir of [...this.dirs]) {
      rmSync(dir, { recursive: true, force: true });
    }
    this.dirs.clear();

    return { trackedPidCount: this.pids.size, lingeringPids: lingering };
  }
}

function extractRef(snapshot, role, label) {
  verify(typeof snapshot === "string" && snapshot.length > 0, "Snapshot text is empty.");
  const rolePattern = new RegExp(`\\b${role}\\b`, "i");
  for (const line of snapshot.split("\n")) {
    if (!rolePattern.test(line)) continue;
    if (!line.includes(`"${label}"`) && !line.includes(label)) continue;
    const match = /\[ref=([^\]\s]+)\]/.exec(line);
    if (match) return match[1];
  }
  throw new VerificationFailure(`Could not find ${role} "${label}" ref in snapshot.`);
}

function assertSnapshotShape(data) {
  verify(typeof data.revision === "string" && data.revision.length > 0, "browser_snapshot did not return a non-empty revision.");
  verify(typeof data.snapshot === "string" && data.snapshot.length > 0, "browser_snapshot did not return a non-empty snapshot.");
}

function assertFindTabShape(tab) {
  verify(typeof tab.title === "string", "aside_find tab is missing string title.");
  verify(typeof tab.candidate === "string" && tab.candidate.length > 0, "aside_find tab is missing candidate handle.");
  verify(Number.isInteger(tab.index), "aside_find tab is missing integer index.");
  verify(Number.isInteger(tab.windowId), "aside_find tab is missing integer windowId.");
  verify(typeof tab.busy === "boolean", "aside_find tab is missing boolean busy flag.");
  verify(typeof tab.active === "boolean", "aside_find tab is missing boolean active flag.");
}

function makeTempRoot(tracker) {
  const dir = mkdtempSync("/tmp/aside-verify-");
  tracker.trackDir(dir);
  return dir;
}

function makeAsideHome(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function runCase(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    const elapsed = Date.now() - startedAt;
    console.log(`ok ${name} (${elapsed}ms)`);
    return true;
  } catch (error) {
    const elapsed = Date.now() - startedAt;
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`FAIL ${name} (${elapsed}ms): ${detail}`);
    return false;
  }
}

async function runDefaultSuite(tracker, fixture) {
  const scratch = makeTempRoot(tracker);
  let passed = true;

  passed = (await runCase("stdio-tools-list-lazy", async () => {
    const asideHome = makeAsideHome(scratch, "lazy-home");
    const client = new McpClient(asideHome, tracker);
    try {
      await client.initialize();
      const tools = await client.listTools();
      const names = new Set(tools.map((tool) => tool.name));
      for (const required of REQUIRED_TOOLS) {
        verify(names.has(required), `tools/list is missing required tool "${required}".`);
      }
      const browsersAfterList = listDescendantProcesses(client.pid).filter(isBrowserProcess);
      verify(browsersAfterList.length === 0, `tools/list unexpectedly launched ${browsersAfterList.length} browser process(es).`);

      const findRaw = await client.callToolRaw("aside_find", {});
      if (findRaw.isError) {
        verify(findRaw.content[0].text.trim().length > 0, "aside_find offline error had empty error code.");
      } else {
        const parsed = JSON.parse(findRaw.content[0].text);
        verify(Array.isArray(parsed.tabs) && parsed.tabs.length === 0, "aside_find without paired Chrome returned non-empty tabs.");
      }
      const browsersAfterFind = listDescendantProcesses(client.pid).filter(isBrowserProcess);
      verify(browsersAfterFind.length === 0, "aside_find without Chrome unexpectedly launched a browser process.");

      await client.callToolOk("aside_finish", {});
    } finally {
      await client.close();
    }
  })) && passed;

  passed = (await runCase("isolated-lifecycle", async () => {
    const asideHome = makeAsideHome(scratch, "isolated-home");
    const client = new McpClient(asideHome, tracker);
    try {
      await client.initialize();
      const opened = await client.callToolOk("aside_open", { url: `${fixture.baseUrl}/isolated`, mode: "isolated" });
      verify(typeof opened.page === "string" && opened.page.length > 0, "aside_open did not return a page handle.");
      const { page } = opened;

      const browserPids = listDescendantProcesses(client.pid).filter(isBrowserProcess).map((proc) => proc.pid);
      for (const pid of browserPids) tracker.trackPid(pid);

      const snap1 = await client.callToolOk("browser_snapshot", { page });
      assertSnapshotShape(snap1);
      const draftRef = extractRef(snap1.snapshot, "textbox", "Draft note");
      await client.callToolOk("browser_type", { page, revision: snap1.revision, target: draftRef, text: "typed-in-isolated" });

      const snap2 = await client.callToolOk("browser_snapshot", { page });
      assertSnapshotShape(snap2);
      verify(snap2.revision !== snap1.revision, "browser_snapshot revision did not advance after browser_type.");
      const buttonRef = extractRef(snap2.snapshot, "button", "Record check");
      await client.callToolOk("browser_click", { page, revision: snap2.revision, target: buttonRef });

      const snap3 = await client.callToolOk("browser_snapshot", { page });
      assertSnapshotShape(snap3);
      verify(snap3.snapshot.includes("count: 1"), "Isolated click did not update count to 1.");
      verify(snap3.snapshot.includes("typed-in-isolated"), "Isolated draft text was not preserved in snapshot.");

      await client.callToolOk("aside_release", { page });
      await client.callToolError("browser_snapshot", { page });
      await client.callToolOk("aside_finish", {});

      if (browserPids.length > 0) {
        verify(await waitForPidsExit(browserPids, 6_000), "Isolated Chromium process did not exit after aside_finish.");
      }
    } finally {
      await client.close();
    }
  })) && passed;

  passed = (await runCase("isolated-ref-guards", async () => {
    const asideHome = makeAsideHome(scratch, "ref-guards-home");
    const client = new McpClient(asideHome, tracker);
    try {
      await client.initialize();
      const a = await client.callToolOk("aside_open", { url: `${fixture.baseUrl}/same`, mode: "isolated" });
      const b = await client.callToolOk("aside_open", { url: `${fixture.baseUrl}/same`, mode: "isolated" });
      verify(a.page && b.page && a.page !== b.page, "Two isolated pages did not receive distinct page handles.");

      for (const proc of listDescendantProcesses(client.pid).filter(isBrowserProcess)) tracker.trackPid(proc.pid);

      const snapA = await client.callToolOk("browser_snapshot", { page: a.page });
      const snapB = await client.callToolOk("browser_snapshot", { page: b.page });
      assertSnapshotShape(snapA);
      assertSnapshotShape(snapB);
      verify(snapA.revision !== snapB.revision, "Two pages produced the same revision token.");

      const btnB = extractRef(snapB.snapshot, "button", "Record check");

      // Reject cross-page revision and cross-page target.
      await client.callToolError("browser_click", { page: a.page, revision: snapB.revision, target: btnB });
      await client.callToolError("browser_click", { page: a.page, revision: snapA.revision, target: btnB });

      const snapACheck = await client.callToolOk("browser_snapshot", { page: a.page });
      const snapBCheck = await client.callToolOk("browser_snapshot", { page: b.page });
      verify(snapACheck.snapshot.includes("count: 0"), "Rejected cross-page click mutated page A.");
      verify(snapBCheck.snapshot.includes("count: 0"), "Rejected cross-page click mutated page B.");

      const btnA = extractRef(snapACheck.snapshot, "button", "Record check");
      await client.callToolOk("browser_click", { page: a.page, revision: snapACheck.revision, target: btnA });

      // Reusing a consumed revision must fail without triggering a second click.
      await client.callToolError("browser_click", { page: a.page, revision: snapACheck.revision, target: btnA });

      const snapAFinal = await client.callToolOk("browser_snapshot", { page: a.page });
      const snapBFinal = await client.callToolOk("browser_snapshot", { page: b.page });
      verify(snapAFinal.snapshot.includes("count: 1"), "Page A did not record exactly one click.");
      verify(snapBFinal.snapshot.includes("count: 0"), "Page B was affected by clicking page A.");

      await client.callToolOk("aside_finish", {});
      await client.callToolError("browser_snapshot", { page: a.page });
      await client.callToolError("browser_snapshot", { page: b.page });
    } finally {
      await client.close();
    }
  })) && passed;

  passed = (await runCase("isolated-disconnect-cleanup", async () => {
    const asideHome = makeAsideHome(scratch, "disconnect-iso-home");
    const client = new McpClient(asideHome, tracker);
    let browserPids = [];
    try {
      await client.initialize();
      const opened = await client.callToolOk("aside_open", { url: `${fixture.baseUrl}/isolated`, mode: "isolated" });
      await client.callToolOk("browser_snapshot", { page: opened.page });
      browserPids = listDescendantProcesses(client.pid).filter(isBrowserProcess).map((proc) => proc.pid);
      for (const pid of browserPids) tracker.trackPid(pid);
    } finally {
      await client.close();
    }
    if (browserPids.length > 0) {
      verify(await waitForPidsExit(browserPids, 6_000), "Isolated Chromium process lingered after MCP disconnect.");
    }
  })) && passed;

  return passed;
}

async function getExtensionWorker(context) {
  const existing = context.serviceWorkers().find((worker) => worker.url().startsWith("chrome-extension://"));
  const worker = existing ?? await waitUntil(async () => {
    const found = context.serviceWorkers().find((item) => item.url().startsWith("chrome-extension://"));
    if (found) return found;
    try {
      const created = await context.waitForEvent("serviceworker", { timeout: 2_000 });
      return created.url().startsWith("chrome-extension://") ? created : null;
    } catch {
      return null;
    }
  }, 15_000, 200, "Extension service worker did not start.");

  const hasToggleShare = await worker.evaluate(() => typeof toggleShare === "function");
  verify(hasToggleShare, "Extension service worker does not expose top-level toggleShare(tab).");
  return worker;
}

async function openTrackedTab(context, sw, url) {
  const beforeIds = await sw.evaluate(async (targetUrl) => {
    const tabs = await chrome.tabs.query({ url: targetUrl });
    return tabs.map((tab) => tab.id);
  }, url);
  const beforeSet = new Set(beforeIds);

  const page = await context.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });

  const tabId = await waitUntil(async () => {
    const tabs = await sw.evaluate(async (targetUrl) => {
      const list = await chrome.tabs.query({ url: targetUrl });
      return list.map((tab) => tab.id);
    }, url);
    return tabs.find((id) => !beforeSet.has(id)) ?? null;
  }, 8_000, 100, `Could not resolve Chrome tabId for ${url}.`);

  return { page, tabId };
}

async function shareTabAsUser(sw, tabId, deskTabId) {
  await sw.evaluate(async ({ targetId, returnId }) => {
    await chrome.tabs.update(targetId, { active: true });
    const tab = await chrome.tabs.get(targetId);
    await toggleShare(tab);
    if (typeof returnId === "number") {
      await chrome.tabs.update(returnId, { active: true });
    }
  }, { targetId: tabId, returnId: deskTabId });
}

async function toggleShareDirect(sw, tabId) {
  await sw.evaluate(async (targetId) => {
    const tab = await chrome.tabs.get(targetId);
    await toggleShare(tab);
  }, tabId);
}

async function readPageState(page) {
  return page.evaluate(() => ({
    docToken: window.__docToken,
    clickCount: window.__clickCount,
    draft: document.getElementById("draft")?.value ?? "",
    scrollY: window.scrollY,
  }));
}

async function getTabInfo(sw, tabId) {
  return sw.evaluate(async (targetId) => {
    const tab = await chrome.tabs.get(targetId);
    return { id: tab.id, index: tab.index, windowId: tab.windowId, active: tab.active, groupId: tab.groupId };
  }, tabId);
}

async function runAttachedSuite(tracker, fixture, { headed }) {
  verify(isExecutable(chromiumExecutable), "ASIDE_CHROMIUM_EXECUTABLE must point to an executable Chromium binary for --attached.");
  const pw = resolvePlaywright();
  verify(pw !== null, "Playwright (playwright-core or playwright) is not installed in repository node_modules.");
  verify(existsSync(extensionManifestPath), "Unpacked extension/manifest.json was not found.");

  const scratch = makeTempRoot(tracker);
  const asideHome = makeAsideHome(scratch, "aside-home");
  const userDataDir = join(scratch, "chrome-profile");
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });

  const setupRes = spawnSync(process.execPath, [cliPath, "setup", "--user-data-dir", userDataDir], {
    cwd: repoRoot,
    env: { ...process.env, ASIDE_HOME: asideHome, ASIDE_CHROMIUM_EXECUTABLE: chromiumExecutable },
    encoding: "utf8",
    timeout: 30_000,
  });
  verify(setupRes.status === 0, `aside setup failed (exit ${setupRes.status}): ${(setupRes.stderr || setupRes.stdout).trim().slice(-300)}`);

  const hostsDir = join(userDataDir, "NativeMessagingHosts");
  verify(existsSync(hostsDir), "aside setup did not create NativeMessagingHosts under the temporary user-data-dir.");
  const manifests = readdirSync(hostsDir).filter((file) => file.endsWith(".json"));
  verify(manifests.length > 0, "aside setup did not write a Native Messaging host manifest JSON.");
  const hostManifest = JSON.parse(readFileSync(join(hostsDir, manifests[0]), "utf8"));
  verify(typeof hostManifest.path === "string" && Array.isArray(hostManifest.allowed_origins) && hostManifest.allowed_origins.length > 0, "Native Messaging host manifest is missing path or allowed_origins.");

  const chromeArgs = [
    "--use-mock-keychain",
    "--password-store=basic",
    "--no-first-run",
    "--no-default-browser-check",
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
  ];
  if (!headed) chromeArgs.unshift("--headless=new");

  const context = await pw.chromium.launchPersistentContext(userDataDir, {
    executablePath: chromiumExecutable,
    headless: false,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: chromeArgs,
    env: { ...process.env, ASIDE_HOME: asideHome, ASIDE_CHROMIUM_EXECUTABLE: chromiumExecutable },
  });
  tracker.trackContext(context);

  const sw = await getExtensionWorker(context);

  // Use the initial page as the user's foreground desk tab.
  const deskPage = context.pages()[0] ?? await context.newPage();
  await deskPage.goto(`${fixture.baseUrl}/desk`, { waitUntil: "domcontentloaded" });
  const deskTabId = await waitUntil(async () => {
    const tabs = await sw.evaluate(async (url) => chrome.tabs.query({ url }), `${fixture.baseUrl}/desk`);
    return tabs[0]?.id ?? null;
  }, 8_000, 100, "Could not resolve foreground desk tab.");

  const client = new McpClient(asideHome, tracker);
  await client.initialize();

  // Wait until Chrome's Native Messaging host accepts MCP connections.
  await waitUntil(async () => {
    if (client.closed) {
      throw new VerificationFailure(`MCP process exited while waiting for Native Messaging (${client.exitInfo}). ${client.stderrSummary()}`);
    }
    const raw = await client.callToolRaw("aside_find", {});
    if (raw.isError) return false;
    const data = JSON.parse(raw.content[0].text);
    return Array.isArray(data.tabs);
  }, 15_000, 250, "Attached Chrome Native Messaging bridge did not become ready.");

  let passed = true;

  passed = (await runCase("attached-unshared-invisible", async () => {
    const { page, tabId } = await openTrackedTab(context, sw, `${fixture.baseUrl}/unshared`);
    try {
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId);

      const initialFind = await client.callToolOk("aside_find", {});
      verify(Array.isArray(initialFind.tabs), "aside_find did not return tabs array.");
      verify(!initialFind.tabs.some((tab) => tab.title.includes("Unshared Secret Page")), "Unshared tab was visible in aside_find.");

      await shareTabAsUser(sw, tabId, deskTabId);
      const sharedFind = await waitUntil(async () => {
        const res = await client.callToolOk("aside_find", { query: "Unshared Secret Page" });
        return res.tabs.length === 1 ? res : null;
      }, 6_000, 150, "Shared tab did not appear in aside_find.");

      const found = sharedFind.tabs[0];
      assertFindTabShape(found);
      verify(found.busy === false && found.active === false, "Shared background tab reported unexpected busy/active flags.");

      // Toggle share off and verify visibility and candidate invalidation.
      await shareTabAsUser(sw, tabId, deskTabId);
      await waitUntil(async () => {
        const res = await client.callToolOk("aside_find", { query: "Unshared Secret Page" });
        return res.tabs.length === 0;
      }, 6_000, 150, "Unshared tab remained visible after toggling share off.");

      await client.callToolError("aside_claim", { candidate: found.candidate });
    } finally {
      await page.close().catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-duplicate-and-restore", async () => {
    const sameUrl = `${fixture.baseUrl}/same`;
    const tabA = await openTrackedTab(context, sw, sameUrl);
    const tabB = await openTrackedTab(context, sw, sameUrl);
    try {
      await tabA.page.locator("#draft").fill("unsaved-draft-A");
      await tabA.page.evaluate(() => window.scrollTo(0, 420));
      await tabB.page.locator("#draft").fill("");
      await tabB.page.evaluate(() => window.scrollTo(0, 360));

      const beforeA = await readPageState(tabA.page);
      const beforeB = await readPageState(tabB.page);
      verify(beforeA.docToken !== beforeB.docToken, "Duplicate fixture pages did not get distinct document tokens.");
      verify(beforeA.scrollY >= 300 && beforeB.scrollY >= 300, "Pre-borrow scroll position was not applied.");

      const infoABefore = await getTabInfo(sw, tabA.tabId);
      const infoBBefore = await getTabInfo(sw, tabB.tabId);
      verify(infoABefore.index !== infoBBefore.index, "Duplicate tabs did not have distinct indices.");

      await shareTabAsUser(sw, tabA.tabId, deskTabId);
      await shareTabAsUser(sw, tabB.tabId);

      // Claiming while the newly shared tab is still in the foreground must fail with USER_ACTIVE without consuming the share.
      const fgTabB = await waitUntil(async () => {
        const res = await client.callToolOk("aside_find", { query: "Shared Project Board" });
        const b = res.tabs.find((tab) => tab.index === infoBBefore.index);
        return res.tabs.length === 2 && b?.active === true ? b : null;
      }, 6_000, 150, "Foreground shared tab B did not appear active in aside_find.");
      assertFindTabShape(fgTabB);
      verify(fgTabB.busy === false, "Foreground shared tab B reported busy before claim.");
      const fgErr = await client.callToolError("aside_claim", { candidate: fgTabB.candidate });
      verify(/\bUSER_ACTIVE\b/.test(fgErr), `Expected USER_ACTIVE when claiming foreground tab, got: ${fgErr}`);

      // Switching away without clicking the icon again must keep tab B shared, not busy, and claimable with a fresh candidate.
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId);

      const found = await waitUntil(async () => {
        const res = await client.callToolOk("aside_find", { query: "Shared Project Board" });
        return res.tabs.length === 2 && res.tabs.every((tab) => !tab.active) ? res : null;
      }, 6_000, 150, "Two duplicate shared tabs did not remain visible in background after USER_ACTIVE.");

      for (const tab of found.tabs) assertFindTabShape(tab);
      const candA = found.tabs.find((tab) => tab.index === infoABefore.index);
      const candB = found.tabs.find((tab) => tab.index === infoBBefore.index);
      verify(candA && candB && candA.candidate !== candB.candidate, "Duplicate tabs could not be distinguished by index and candidate.");
      verify(candA.busy === false && candB.busy === false, "Shared background tabs reported busy after switching away.");

      const claimA = await client.callToolOk("aside_claim", { candidate: candA.candidate });
      const claimB = await client.callToolOk("aside_claim", { candidate: candB.candidate });
      verify(typeof claimA.page === "string" && typeof claimB.page === "string" && claimA.page !== claimB.page, "Claimed duplicate tabs did not get distinct page handles.");

      // Re-claiming a consumed/busy candidate must fail.
      await client.callToolError("aside_claim", { candidate: candA.candidate });

      const snapA = await client.callToolOk("browser_snapshot", { page: claimA.page });
      const snapB = await client.callToolOk("browser_snapshot", { page: claimB.page });
      assertSnapshotShape(snapA);
      assertSnapshotShape(snapB);

      const btnB = extractRef(snapB.snapshot, "button", "Record check");
      // Cross-page revision/target must be rejected with zero clicks.
      await client.callToolError("browser_click", { page: claimA.page, revision: snapB.revision, target: btnB });
      await client.callToolError("browser_click", { page: claimA.page, revision: snapA.revision, target: btnB });
      verify((await readPageState(tabA.page)).clickCount === 0, "Cross-page rejected click mutated tab A.");
      verify((await readPageState(tabB.page)).clickCount === 0, "Cross-page rejected click mutated tab B.");

      // Edit and click ONLY tab B.
      const snapB2 = await client.callToolOk("browser_snapshot", { page: claimB.page });
      const draftB = extractRef(snapB2.snapshot, "textbox", "Draft note");
      await client.callToolOk("browser_type", { page: claimB.page, revision: snapB2.revision, target: draftB, text: "updated-draft-B" });

      const snapB3 = await client.callToolOk("browser_snapshot", { page: claimB.page });
      const btnB3 = extractRef(snapB3.snapshot, "button", "Record check");
      await client.callToolOk("browser_click", { page: claimB.page, revision: snapB3.revision, target: btnB3 });

      // Stale revision must be rejected and not click a second time.
      await client.callToolError("browser_click", { page: claimB.page, revision: snapB3.revision, target: btnB3 });

      await client.callToolOk("aside_release", { page: claimA.page });
      await client.callToolOk("aside_release", { page: claimB.page });
      await client.callToolError("browser_snapshot", { page: claimB.page });

      const afterA = await readPageState(tabA.page);
      const afterB = await readPageState(tabB.page);
      const infoAAfter = await getTabInfo(sw, tabA.tabId);
      const infoBAfter = await getTabInfo(sw, tabB.tabId);
      const deskAfter = await getTabInfo(sw, deskTabId);

      verify(afterA.docToken === beforeA.docToken && afterB.docToken === beforeB.docToken, "Document instance was reloaded during borrow/release.");
      verify(afterA.clickCount === 0 && afterB.clickCount === 1, `Duplicate-tab click mismatch (A=${afterA.clickCount}, B=${afterB.clickCount}).`);
      verify(afterA.draft === "unsaved-draft-A", `Untouched tab A draft changed: ${afterA.draft}`);
      verify(afterB.draft.includes("updated-draft-B"), `Targeted tab B draft missing typed value: ${afterB.draft}`);
      verify(Math.abs(afterA.scrollY - beforeA.scrollY) <= 2, `Tab A scroll was not restored (${beforeA.scrollY} -> ${afterA.scrollY}).`);
      verify(Math.abs(afterB.scrollY - beforeB.scrollY) <= 2, `Tab B scroll was not restored (${beforeB.scrollY} -> ${afterB.scrollY}).`);
      verify(infoAAfter.index === infoABefore.index && infoBAfter.index === infoBBefore.index, `Tab indices were not restored (A ${infoABefore.index}->${infoAAfter.index}, B ${infoBBefore.index}->${infoBAfter.index}).`);
      verify(deskAfter.active === true, "Foreground desk tab lost active state during background borrow.");
    } finally {
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
      await tabA.page.close().catch(() => {});
      await tabB.page.close().catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-takeover-and-revoke", async () => {
    // Part 1: User takeover by activating the borrowed tab.
    const takeover = await openTrackedTab(context, sw, `${fixture.baseUrl}/takeover`);
    try {
      const before = await readPageState(takeover.page);
      await shareTabAsUser(sw, takeover.tabId, deskTabId);
      const found = await waitUntil(async () => {
        const res = await client.callToolOk("aside_find", { query: "Takeover Target Page" });
        return res.tabs[0] ?? null;
      }, 6_000, 150, "Takeover tab did not appear in aside_find.");

      const claimed = await client.callToolOk("aside_claim", { candidate: found.candidate });
      const snap = await client.callToolOk("browser_snapshot", { page: claimed.page });
      const btn = extractRef(snap.snapshot, "button", "Record check");

      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), takeover.tabId);
      await sleep(300);

      await client.callToolError("browser_click", { page: claimed.page, revision: snap.revision, target: btn });
      const after = await readPageState(takeover.page);
      verify(after.clickCount === 0 && after.docToken === before.docToken, "Borrowed tab was mutated or reloaded after user takeover.");
    } finally {
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
      await takeover.page.close().catch(() => {});
    }

    // Part 2: User revokes sharing via extension action while tab is borrowed.
    const revoke = await openTrackedTab(context, sw, `${fixture.baseUrl}/revoke`);
    try {
      const before = await readPageState(revoke.page);
      await shareTabAsUser(sw, revoke.tabId, deskTabId);
      const found = await waitUntil(async () => {
        const res = await client.callToolOk("aside_find", { query: "Revoke Target Page" });
        return res.tabs[0] ?? null;
      }, 6_000, 150, "Revoke tab did not appear in aside_find.");

      const claimed = await client.callToolOk("aside_claim", { candidate: found.candidate });
      const snap = await client.callToolOk("browser_snapshot", { page: claimed.page });
      const btn = extractRef(snap.snapshot, "button", "Record check");

      await toggleShareDirect(sw, revoke.tabId);
      await sleep(300);

      await client.callToolError("browser_click", { page: claimed.page, revision: snap.revision, target: btn });
      const afterFind = await client.callToolOk("aside_find", { query: "Revoke Target Page" });
      verify(afterFind.tabs.length === 0, "Revoked tab still appeared in aside_find.");
      const after = await readPageState(revoke.page);
      verify(after.clickCount === 0 && after.docToken === before.docToken, "Revoked tab was mutated or reloaded.");
    } finally {
      await revoke.page.close().catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-disconnect-revoke", async () => {
    const disc = await openTrackedTab(context, sw, `${fixture.baseUrl}/disconnect`);
    try {
      await disc.page.locator("#draft").fill("before-disconnect");
      const before = await readPageState(disc.page);
      const infoBefore = await getTabInfo(sw, disc.tabId);

      await shareTabAsUser(sw, disc.tabId, deskTabId);

      const ephemeral = new McpClient(asideHome, tracker);
      await ephemeral.initialize();
      const found = await waitUntil(async () => {
        const res = await ephemeral.callToolOk("aside_find", { query: "Disconnect Target Page" });
        return res.tabs[0] ?? null;
      }, 6_000, 150, "Disconnect test tab did not appear for ephemeral client.");

      const claimed = await ephemeral.callToolOk("aside_claim", { candidate: found.candidate });
      await ephemeral.callToolOk("browser_snapshot", { page: claimed.page });

      // Abruptly kill the holding MCP client.
      await ephemeral.close({ force: true });

      // Lease must be released: tab restored and no longer stuck busy.
      await waitUntil(async () => {
        const res = await client.callToolOk("aside_find", { query: "Disconnect Target Page" });
        const info = await getTabInfo(sw, disc.tabId);
        const busyStill = res.tabs.some((tab) => tab.busy === true);
        return !busyStill && info.index === infoBefore.index;
      }, 8_000, 200, "Disconnected client's lease was not revoked and restored.");

      // Verify a new session can cleanly re-claim (directly if still shared, or after re-sharing if revoked).
      let currentFind = await client.callToolOk("aside_find", { query: "Disconnect Target Page" });
      if (currentFind.tabs.length === 0) {
        await shareTabAsUser(sw, disc.tabId, deskTabId);
        currentFind = await waitUntil(async () => {
          const res = await client.callToolOk("aside_find", { query: "Disconnect Target Page" });
          return res.tabs.length === 1 ? res : null;
        }, 6_000, 150, "Tab could not be re-shared after disconnect cleanup.");
      }
      const reclaim = await client.callToolOk("aside_claim", { candidate: currentFind.tabs[0].candidate });
      await client.callToolOk("aside_release", { page: reclaim.page });

      const after = await readPageState(disc.page);
      verify(after.docToken === before.docToken && after.draft === "before-disconnect", "Document or draft was corrupted after client disconnect.");
    } finally {
      await disc.page.close().catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-isolated-independence", async () => {
    const tabsBefore = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
    const opened = await client.callToolOk("aside_open", { url: `${fixture.baseUrl}/isolated`, mode: "isolated" });
    verify(typeof opened.page === "string" && opened.page.length > 0, "Isolated open failed while attached Chrome was running.");
    for (const proc of listDescendantProcesses(client.pid).filter(isBrowserProcess)) tracker.trackPid(proc.pid);

    const tabsDuring = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
    verify(tabsDuring === tabsBefore, `Isolated mode opened a tab in attached Chrome (${tabsBefore} -> ${tabsDuring}).`);

    const snap = await client.callToolOk("browser_snapshot", { page: opened.page });
    const btn = extractRef(snap.snapshot, "button", "Record check");
    await client.callToolOk("browser_click", { page: opened.page, revision: snap.revision, target: btn });
    const snap2 = await client.callToolOk("browser_snapshot", { page: opened.page });
    verify(snap2.snapshot.includes("count: 1"), "Isolated page click did not take effect while attached Chrome was active.");

    await client.callToolOk("aside_release", { page: opened.page });
    await client.callToolOk("aside_finish", {});

    const deskAfter = await getTabInfo(sw, deskTabId);
    verify(deskAfter.id === deskTabId, "Attached Chrome desk tab was disturbed by isolated release/finish.");
  })) && passed;

  await client.close();
  return passed;
}

function runDoctor({ attached, all }) {
  const requireAttached = attached || all;
  const pw = resolvePlaywright();
  const checks = [
    ["node", true, process.version],
    ["cli-build", existsSync(cliPath), existsSync(cliPath) ? "dist/cli.js" : "missing dist/cli.js (run pnpm build)"],
    ["extension", existsSync(extensionManifestPath), existsSync(extensionManifestPath) ? "extension/manifest.json" : "missing extension/manifest.json"],
    ["playwright", pw !== null, pw ? pw.name : "not installed in repository node_modules"],
    ["chromium-env", isExecutable(chromiumExecutable), chromiumExecutable ? (isExecutable(chromiumExecutable) ? "executable via ASIDE_CHROMIUM_EXECUTABLE" : "ASIDE_CHROMIUM_EXECUTABLE is not executable") : "unset ASIDE_CHROMIUM_EXECUTABLE"],
  ];

  let ok = true;
  for (const [label, ready, detail] of checks) {
    const required = label === "node" || label === "cli-build" || (requireAttached && (label === "extension" || label === "playwright" || label === "chromium-env"));
    const status = ready ? "ok" : (required ? "MISSING" : "optional");
    console.log(`${status} ${label}: ${detail}`);
    if (required && !ready) ok = false;
  }
  return ok;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const doctor = args.has("--doctor");
  const attached = args.has("--attached");
  const all = args.has("--all");
  const headed = args.has("--headed");
  const runDefault = all || !attached;
  const runAttached = all || attached;

  if (doctor) {
    process.exit(runDoctor({ attached, all }) ? 0 : 1);
  }

  if (!existsSync(cliPath)) {
    console.error("Aside build output dist/cli.js is missing. Run pnpm build first, or run with --doctor.");
    process.exit(1);
  }

  const tracker = new CleanupTracker();
  const onSignal = async (signal) => {
    await tracker.cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", () => void onSignal("SIGINT"));
  process.once("SIGTERM", () => void onSignal("SIGTERM"));

  let ok = true;
  try {
    const fixture = await startFixtureServer();
    tracker.trackServer(fixture);

    if (runDefault) {
      ok = (await runDefaultSuite(tracker, fixture)) && ok;
    }
    if (runAttached) {
      ok = (await runAttachedSuite(tracker, fixture, { headed })) && ok;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`FAIL setup: ${detail}`);
    ok = false;
  } finally {
    const { trackedPidCount, lingeringPids } = await tracker.cleanup();
    if (lingeringPids.length > 0) {
      console.error(`FAIL cleanup: lingering PIDs ${lingeringPids.join(", ")}`);
      ok = false;
    } else {
      console.log(`cleanup ok (tracked_pids=${trackedPidCount}, lingering=0)`);
    }
  }

  process.exit(ok ? 0 : 1);
}

await main();
