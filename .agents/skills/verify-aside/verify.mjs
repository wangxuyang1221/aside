#!/usr/bin/env node

import assert from "node:assert/strict";
import { caseDiagnostic } from "./ci/matrix.mjs";
import { catalog, checkResponse, verifyResponseChecks, verifyStdio, rejectLegacy } from "./contract.mjs";
import { grantFixture, runReliability, sentinel } from "./reliability.mjs";
import { parityPage } from "./parity.mjs";
import { runScenarios, favoritesList, videoFixture } from "./attached.mjs";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { checkWire } from "./native-wire.mjs";
import { tmpdir } from "node:os";
import { aliveWindows, checkListeners, checkSetupRejection, checkNativeBuild, desktopEvents, compileObserver, installWindows, nativeHosts, observeChild, stateHome,
  processIdentities, terminateOwned, uninstallWindows, windows, windowsTree } from "./windows.mjs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const cliPath = join(repoRoot, "dist", "cli.js");
const extensionDir = join(repoRoot, "extension");
const extensionManifestPath = join(extensionDir, "manifest.json");
const chromiumExecutable = process.env.ASIDE_CHROMIUM_EXECUTABLE?.trim() || "";

let opCounter = 0;
function nextOp(prefix = "op") {
  opCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${opCounter}`;
}

class VerificationFailure extends Error {}

function verify(condition, message) {
  if (!condition) throw new VerificationFailure(message);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitUntil(check, timeoutMs, intervalMs, message) {
  const deadline = Date.now() + timeoutMs;
  const timeout = new VerificationFailure();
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
  throw Object.assign(timeout, { message: `${message}${suffix}`, kind: "condition-timeout", timeoutMs });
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

const tempBase = windows ? tmpdir() : (process.env.ASIDE_VERIFY_TEMP || "/tmp");

function isPidAlive(pid) {
  if (windows) return aliveWindows([pid]).length === 1;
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
  const childrenByParent = new Map();
  const rows = windows ? windowsTree() : macProcesses();
  for (const row of rows) {
    if (!childrenByParent.has(row.ppid)) childrenByParent.set(row.ppid, []);
    childrenByParent.get(row.ppid).push(row);
  }
  return descendants(rootPid, childrenByParent);
}

function macProcesses() {
  const res = spawnSync("ps", ["-ax", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  verify(res.status === 0, "Process observation failed: " + (res.error?.message || res.stderr));
  const rows = [];
  for (const rawLine of res.stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const comm = match[3].trim();
    if (pid !== res.pid) rows.push({ pid, ppid, comm });
  }
  verify(rows.some(row => row.pid === process.pid), "Process observer missed its own runner");
  return rows;
}

function descendants(rootPid, childrenByParent) {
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

async function waitForPidsExit(pids, timeoutMs = 6_000, identities) {
  return waitForExitBy(pids, Date.now() + timeoutMs, identities);
}

async function waitForExitBy(pids, deadline, identities, resources) {
  const targets = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (!targets.length && !resources) return true;
  if (windows) identities ??= processIdentities(targets);
  while (Date.now() < deadline) {
    const exited = windows ? !aliveWindows(targets, identities).length : targets.every(pid => !isPidAlive(pid));
    if (exited && !resources?.().length) return Date.now() <= deadline;
    await sleep(100);
  }
  return false;
}

function isPortReleased(port, host = "127.0.0.1") {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolvePromise(false);
    });
    socket.once("error", error => {
      socket.destroy();
      resolvePromise(error.code === "ECONNREFUSED");
    });
  });
}

function parseCookies(headerValue) {
  const cookies = new Map();
  if (!headerValue) return cookies;
  for (const part of headerValue.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    cookies.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return cookies;
}

function escapeHtml(value) {
  return String(value).replace(/[<>&"]/g, "");
}

function renderFixtureHtml(title, { initialDraft = "", link = null, iframe = null } = {}) {
  const safeTitle = escapeHtml(title);
  const safeDraft = escapeHtml(initialDraft);
  const linkMarkup = link
    ? `\n  <p><a id="next-link" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>`
    : "";
  const iframeMarkup = iframe
    ? `\n  <iframe id="${escapeHtml(iframe.id || "cross-site-frame")}" title="${escapeHtml(iframe.title || "Cross-site frame")}" src="${escapeHtml(iframe.src)}" width="360" height="140"></iframe>`
    : "";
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
  <label>Priority<select id="priority"><option>Low</option><option>High</option></select></label>
  <div id="status" role="status">count: 0 | draft: ${safeDraft}</div>${linkMarkup}${iframeMarkup}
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

function renderSpaHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Aside SPA Fixture</title>
</head>
<body>
  <h1>Aside SPA Fixture</h1>
  <div id="spa-state" role="status">SPA Step 1 Ready</div>
  <div id="spa-actions">
    <button id="to-step-2" type="button">Advance to Step 2</button>
    <button id="step1-counter" type="button">Step 1 Ping</button>
  </div>
  <div id="spa-step2" hidden>
    <p>SPA Step 2 Ready</p>
    <a id="go-redirect" href="/redirect-start">Continue to Redirect Target</a>
  </div>
  <script>
    window.__docToken = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
    window.__step1Pings = 0;
    const state = document.getElementById("spa-state");
    const step2 = document.getElementById("spa-step2");
    const actions = document.getElementById("spa-actions");
    document.getElementById("step1-counter").addEventListener("click", () => {
      window.__step1Pings += 1;
      state.textContent = "SPA Step 1 Pings: " + window.__step1Pings;
    });
    document.getElementById("to-step-2").addEventListener("click", () => {
      history.pushState({ step: 2 }, "", "/spa/step-2");
      state.textContent = "SPA Step 2 Ready";
      actions.hidden = true;
      step2.hidden = false;
    });
  </script>
</body>
</html>`;
}

function renderPortalHtml(user) {
  if (!user) {
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Demo Portal - Signed Out</title></head>
<body>
  <h1>Demo Portal</h1>
  <p role="status">Signed Out - Login Required</p>
  <a href="/login">Sign in</a>
</body>
</html>`;
  }
  const safeUser = escapeHtml(user);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Demo Portal Home</title></head>
<body>
  <h1>Demo Portal Home</h1>
  <p role="status">Signed in as ${safeUser}</p>
  <button id="account-menu" type="button" aria-expanded="false">Account menu</button>
  <nav id="menu-panel" hidden>
    <a id="favorites-link" href="/go-favorites">My Favorites</a>
  </nav>
  <script>
    window.__docToken = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
    const btn = document.getElementById("account-menu");
    const panel = document.getElementById("menu-panel");
    function reveal() {
      panel.hidden = false;
      btn.setAttribute("aria-expanded", "true");
    }
    btn.addEventListener("mouseenter", reveal);
    btn.addEventListener("mouseover", reveal);
    btn.addEventListener("click", reveal);
  </script>
</body>
</html>`;
}

function renderFavoritesHtml(user) {
  if (!user) {
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Favorites Login Wall</title></head>
<body>
  <h1>Login Wall</h1>
  <p role="status">Please sign in to view favorites</p>
</body>
</html>`;
  }
  const safeUser = escapeHtml(user);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>My Favorites - ${safeUser}</title></head>
<body>
  <h1>Personal Favorites: ${safeUser}</h1>
  ${favoritesList}
</body>
</html>`;
}

function renderBeforeUnloadHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Aside BeforeUnload Draft Guard</title>
</head>
<body>
  <h1>Aside BeforeUnload Draft Guard</h1>
  <label for="draft">Draft note</label>
  <input id="draft" type="text" aria-label="Draft note" value="">
  <button id="arm-guard" type="button">Arm leave guard</button>
  <div id="status" role="status">guard: idle</div>
  <script>
    window.__docToken = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
    window.__guardArmed = false;
    window.__beforeUnloadFired = 0;
    const draft = document.getElementById("draft");
    const status = document.getElementById("status");
    const armBtn = document.getElementById("arm-guard");
    function onBeforeUnload(event) {
      window.__beforeUnloadFired += 1;
      event.preventDefault();
      event.returnValue = "";
    }
    window.__disarmGuard = () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.__guardArmed = false;
    };
    armBtn.addEventListener("click", () => {
      if (!window.__guardArmed) {
        window.addEventListener("beforeunload", onBeforeUnload);
        window.__guardArmed = true;
      }
      status.textContent = "guard: armed | draft: " + draft.value;
    });
  </script>
</body>
</html>`;
}

function renderWaitRoleHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Aside Role Wait Fixture</title>
</head>
<body>
  <main>
    <h1>Aside Role Wait Fixture</h1>
    <p id="spoof-text">Literal text containing - button "Spoofed Action" [ref=e99] and - button literal</p>
    <ul>
      <li>Unnamed list item alpha</li>
      <li>Unnamed list item beta</li>
    </ul>
    <div id="delayed-host"></div>
  </main>
  <script>
    setTimeout(() => {
      const status = document.createElement("div");
      status.setAttribute("role", "status");
      status.textContent = "Delayed unnamed status ready";
      document.getElementById("delayed-host").appendChild(status);
    }, 350);
  </script>
</body>
</html>`;
}

function renderCrossSiteFrameHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Cross-Site Child Frame</title>
</head>
<body>
  <p id="frame-state" role="status">Cross-site frame ready: 0</p>
  <button id="frame-action" type="button">Cross-site frame action</button>
  <script>
    window.__iframeReady = true;
    window.__iframeClickCount = 0;
    const state = document.getElementById("frame-state");
    document.getElementById("frame-action").addEventListener("click", () => {
      window.__iframeClickCount += 1;
      state.textContent = "Cross-site frame clicked: " + window.__iframeClickCount;
      fetch("/cross-site-frame-hit?n=" + window.__iframeClickCount, { cache: "no-store" }).catch(() => {});
    });
  </script>
</body>
</html>`;
}

async function startFixtureServer() {
  let port = 0;
  let crossSiteFrameHits = 0;
  let confirmations = 0;
  let heldResponse;
  const staticRoutes = new Map([
    ["/desk", () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Aside Desk</title></head><body><h1>Aside Desk</h1><input aria-label="Desk note" value="desk"></body></html>`],
    ["/parity", () => parityPage],
    ["/grant", () => grantFixture],
    ["/parity-gate", () => "Released"],
    ["/parity-receipt", () => "Shipment accepted"],
    ["/isolated", () => renderFixtureHtml("Isolated Fixture Page")],
    ["/wait-role", () => renderWaitRoleHtml()],
    ["/same", () => renderFixtureHtml("Shared Project Board")],
    ["/long", () => `<!doctype html><title>Frozen reader</title>
      <main>start-${"abcd".repeat(9300)}-finish</main><canvas></canvas><video></video>`],
    ["/pinned", () => renderFixtureHtml("Pinned Reference Tab")],
    ["/grouped", () => renderFixtureHtml("Existing User Group Tab")],
    ["/win2", () => renderFixtureHtml("Second Window Tab")],
    ["/issue", () => renderFixtureHtml("Issue #108 Tracking")],
    ["/doc", () => renderFixtureHtml("Design Spec Notes")],
    ["/research-1", () => renderFixtureHtml("Research Note One")],
    ["/research-2", () => renderFixtureHtml("Research Note Two")],
    ["/work-borrow", () => renderFixtureHtml("Work Borrow Target")],
    ["/work-result", () => renderFixtureHtml("Work Result Page")],
    ["/temp-scratch", () => renderFixtureHtml("Temporary Scratch Page")],
    ["/temp-promoted", () => renderFixtureHtml("Promoted Result Page")],
    ["/layout-target", () => renderFixtureHtml("Layout Mutex Target")],
    ["/mutex-target", () => renderFixtureHtml("Control Mutex Target")],
    ["/peer-page", () => renderFixtureHtml("Peer Connection Page")],
    ["/home", () => renderFixtureHtml("Repository Home")],
    ["/video/alpha", () => videoFixture("Alpha")],
    ["/video/beta", () => videoFixture("Beta")],
    ["/spa", () => renderSpaHtml()],
    ["/redirect-target", () => renderFixtureHtml("Redirect Target Ready", { link: { href: "/click-redirect-start", label: "Click to Second Redirect Target" } })],
    [
      "/click-redirect-target",
      () => renderFixtureHtml("Click Redirect Target Ready", {
        iframe: {
          id: "cross-site-frame",
          title: "Cross-site widget",
          src: `http://localhost:${port}/cross-site-frame`,
        },
      }),
    ],
    ["/cross-site-frame", () => renderCrossSiteFrameHtml()],
    ["/beforeunload-guard", () => renderBeforeUnloadHtml()],
  ]);

  const handleRequest = async (req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const cookies = parseCookies(req.headers.cookie);
    const sessionUser = cookies.get("aside_session") || "";

    if (pathname === "/confirm" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (body === sentinel) confirmations++;
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname.startsWith("/journey/")) {
      const { journeyFixture } = await import("./journeys.mjs");
      const html = await journeyFixture(pathname, "http://127.0.0.1:" + port);
      res.writeHead(html == null ? 404 : 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html ?? "");
      return;
    }

    if (pathname === "/cross-site-frame-hit") {
      crossSiteFrameHits += 1;
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(String(crossSiteFrameHits));
      return;
    }

    if (pathname === "/login") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": "aside_session=user-42; Path=/; HttpOnly; SameSite=Lax",
      });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Logged In</title></head><body><h1>Session Ready</h1><p>user-42</p></body></html>`);
      return;
    }

    if (pathname === "/portal") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(renderPortalHtml(sessionUser));
      return;
    }

    if (pathname === "/go-favorites") {
      res.writeHead(302, { location: "/favorites", "cache-control": "no-store" });
      res.end();
      return;
    }

    if (pathname === "/favorites") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(renderFavoritesHtml(sessionUser));
      return;
    }

    if (pathname === "/redirect-start") {
      res.writeHead(302, { location: "/redirect-target", "cache-control": "no-store" });
      res.end();
      return;
    }

    if (pathname === "/click-redirect-start") {
      res.writeHead(302, { location: "/click-redirect-target", "cache-control": "no-store" });
      res.end();
      return;
    }

    const builder = staticRoutes.get(pathname);
    if (!builder) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (heldResponse?.path === pathname) {
      heldResponse.send = () => res.end(builder());
    } else res.end(builder());
  };

  let server = null;
  let server6 = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = http.createServer(handleRequest);
    await new Promise((resolvePromise, reject) => {
      candidate.once("error", reject);
      candidate.listen(0, "127.0.0.1", () => resolvePromise());
    });
    const address = candidate.address();
    verify(address && typeof address === "object", "Fixture server failed to bind a loopback port.");
    const candidatePort = address.port;

    const candidate6 = http.createServer(handleRequest);
    try {
      await new Promise((resolvePromise, reject) => {
        candidate6.once("error", reject);
        candidate6.listen(candidatePort, "::1", () => resolvePromise());
      });
      server = candidate;
      server6 = candidate6;
      port = candidatePort;
      break;
    } catch (error) {
      if (error?.code === "EADDRINUSE" && attempt < 4) {
        await new Promise((resolvePromise) => candidate.close(() => resolvePromise()));
        continue;
      }
      server = candidate;
      server6 = null;
      port = candidatePort;
      break;
    }
  }
  verify(server !== null && port > 0, "Fixture server failed to bind a loopback port.");
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    crossSiteBaseUrl: `http://localhost:${port}`,
    getCrossSiteFrameHits: () => crossSiteFrameHits,
    confirmations: () => confirmations,
    holdResponse(path) {
      const held = heldResponse = { path };
      return {
        pending: () => !!held.send,
        resume() {
          if (heldResponse !== held) return;
          heldResponse = undefined;
          held.send?.();
        },
      };
    },
    close: async () => {
      const closers = [new Promise((resolvePromise) => server.close(() => resolvePromise()))];
      if (server6) closers.push(new Promise((resolvePromise) => server6.close(() => resolvePromise())));
      await Promise.all(closers);
      await waitUntil(() => isPortReleased(port, "127.0.0.1"), 3_000, 50, `Loopback IPv4 port ${port} was not released.`);
      if (server6) {
        await waitUntil(() => isPortReleased(port, "::1"), 3_000, 50, `Loopback IPv6 port ${port} was not released.`);
      }
    },
  };
}

class McpClient {
  constructor(asideHome, tracker, cli = cliPath, { cwd = repoRoot, args = ["mcp"], trace = false, root, policy, policyBytes, leaveOpen, env: overrides, markers = [] } = {}) {
    this.isV4 = cli === cliPath || (windows && args[0] === "mcp");
    this.trace = trace;
    this.root = root;
    this.rootRequests = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderrChunks = [];
    this.closed = false;
    this.exitInfo = "";

    const env = { ...process.env, ...overrides, ASIDE_HOME: stateHome(asideHome), TMPDIR: asideHome };
    if (windows) Object.assign(env, { TEMP: asideHome, TMP: asideHome });
    delete env.ASIDE_POLICY_FD;
    const wire = policyBytes ?? (policy && Buffer.from(JSON.stringify(policy)));
    if (wire) env.ASIDE_POLICY_FD = "3";
    if (chromiumExecutable) env.ASIDE_CHROMIUM_EXECUTABLE = chromiumExecutable;

    this.child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env,
      stdio: wire ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    });
    this.home = stateHome(asideHome);
    this.pid = this.child.pid;
    tracker.trackPid(this.pid);
    tracker.trackClient(this);
    if (windows) observeChild(this.pid);
    if (wire) {
      const fd = this.child.stdio[3];
      fd.on("error", error => { this.policyError = error; });
      for (let i = 0; i < wire.length; i += 32768) fd.write(wire.subarray(i, i + 32768));
      if (!leaveOpen) fd.end();
    }
    this.child.stdin.on("error", error => { this.inputError = error; });
    this.child.stdout.setEncoding("utf8");
    this.leaked = false;
    for (const stream of markers.length ? [this.child.stdout, this.child.stderr] : []) {
      const max = Math.max(...markers.map(value => value.length));
      let tail = "";
      stream.on("data", chunk => {
        const text = tail + chunk;
        if (markers.some(value => text.includes(value))) this.leaked = true;
        tail = text.slice(-max);
      });
    }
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
        if (this.root && message?.method === "roots/list") {
          this.rootRequests++;
          const result = { roots: this.rootUris ?? [{ uri: pathToFileURL(this.root).href, name: "Dispatch" }] };
          const response = this.failRoots ? { error: { code: -32603, message: "Fixture unavailable" } } : { result };
          this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...response }) + "\n");
          if (this.trace && this.rootRequests === 1) console.log(JSON.stringify({ name: "roots/list", pid: this.pid, result }));
        } else if (message && Object.prototype.hasOwnProperty.call(message, "id")) {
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
    // Capture the caller before the timer loses the async request chain.
    const timeout = new VerificationFailure();
    return new Promise((resolvePromise, reject) => {
      const label = method === "tools/call" && typeof params?.name === "string" ? `${method}(${params.name})` : method;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(timeout, { kind: "mcp-timeout", method, tool: params?.name, timeoutMs,
          message: `MCP request ${label} timed out after ${timeoutMs}ms. ${this.stderrSummary()}` }));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      this.child.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    if (this.closed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async initialize(protocolVersion = this.isV4 ? "2025-11-25" : "2024-11-05") {
    const res = await this.request("initialize", {
      protocolVersion,
      capabilities: this.root ? { roots: {} } : {},
      clientInfo: { name: "aside-verifier", version: "4.0.0" },
    });
    verify(!res.error, `MCP initialize returned JSON-RPC error: ${JSON.stringify(res.error)}`);
    this.version = res.result.protocolVersion;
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
    if (this.trace) console.log(JSON.stringify({ name, args, pid: this.pid, ...res }));
    verify(!res.error, `tools/call(${name}) returned JSON-RPC error: ${JSON.stringify(res.error)}`);
    const result = res.result;
    verify(result && Array.isArray(result.content) && result.content.length > 0, `tools/call(${name}) returned empty content.`);
    verify(result.content[0]?.type === "text" && typeof result.content[0]?.text === "string", `tools/call(${name}) did not return text content[0].`);
    if (this.isV4) checkResponse(name, JSON.parse(JSON.stringify(args)), result, this.version);
    return result;
  }

  async callToolOk(name, args = {}, timeoutMs = 30_000) {
    const result = await this.callToolRaw(name, args, timeoutMs);
    verify(result.isError !== true, `Expected ${name} to succeed, got error: ${result.content[0].text}`);
    let parsed;
    try {
      parsed = result.structuredContent ?? JSON.parse(result.content[0].text);
    } catch {
      throw new VerificationFailure(`${name} response content[0].text is not valid JSON.`);
    }
    verify(parsed && typeof parsed === "object", `${name} JSON payload is not an object.`);
    return parsed;
  }

  async callToolError(name, args = {}, expectedCode = null, timeoutMs = 30_000) {
    const result = await this.callToolRaw(name, args, timeoutMs);
    verify(result.isError === true, "Expected " + name + " to fail with " + (expectedCode || "isError") + ", but it succeeded.");
    let parsed;
    try {
      parsed = result.structuredContent ?? JSON.parse(result.content[0].text);
    } catch {
      throw new VerificationFailure(`${name} error content[0].text is not valid JSON: ${result.content[0].text.slice(0, 200)}`);
    }
    verify(parsed && typeof parsed === "object", `${name} error JSON payload is not an object.`);
    verify(typeof parsed.code === "string" && parsed.code.length > 0, `${name} error JSON is missing non-empty string code.`);
    if (expectedCode) {
      const allowed = Array.isArray(expectedCode) ? expectedCode : [expectedCode];
      verify(allowed.includes(parsed.code), `Expected ${name} error code in [${allowed.join(", ")}], got "${parsed.code}".`);
    }
    return parsed;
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
    this.forcedAfterEOF = true;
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
    for (const proc of listDescendantProcesses(process.pid)) this.trackPid(proc.pid);
  }

  trackServer(server) {
    this.servers.add(server);
    if (windows) checkListeners(server.port, true);
  }

  trackDir(dir) {
    this.dirs.add(dir);
  }

  cleanup() {
    return this.cleaning ??= this.dispose();
  }

  async closeWindowsContexts() {
    // Once Chrome exits, its native hosts may no longer be in our process tree.
    const hosts = nativeHosts(this.clients);
    for (const host of hosts) this.trackPid(host.pid);
    const identities = new Map(hosts.map(host => [host.pid, host.birth]));
    for (const context of this.contexts) await context.close();
    this.contexts.clear();
    assert.ok(await waitForPidsExit([...identities.keys()], 4_000, identities), "Native host remained after Chrome closed");
    uninstallWindows();
  }

  async dispose() {
    let observationError;
    try {
      for (const proc of listDescendantProcesses(process.pid)) this.trackPid(proc.pid);
    } catch (error) { observationError = error; }
    for (const client of this.clients) {
      try { await client.close(); } catch (error) { observationError ??= error; }
    }
    const clients = [...this.clients];
    this.clients.clear();

    for (const context of [...this.contexts]) {
      await Promise.race([context.close().catch(() => {}), sleep(5_000)]);
    }
    this.contexts.clear();

    for (const server of [...this.servers]) {
      try {
        await server.close();
        if (windows) checkListeners(server.port, false);
        console.log("fixture released port=" + server.port);
      } catch (error) {
        this.portError = error;
      }
    }
    this.servers.clear();

    if (windows) {
      let desktopError;
      try { await this.finishDesktop?.(); } catch (error) { desktopError = error; }
      const identities = processIdentities([...this.pids]);
      await waitForPidsExit([...this.pids], 4000, identities);
      const residual = aliveWindows([...this.pids], identities);
      let survivors = [];
      if (residual.length) {
        console.error("FAIL cleanup: Windows PIDs before fallback=" + residual.join(","));
        for (const pid of residual) terminateOwned(pid, identities);
        await waitForPidsExit(residual, 3000, identities);
        survivors = aliveWindows(residual, identities);
        console.error("  Windows PIDs after fallback=" + survivors.join(","));
      }
      const leaks = clients.filter(client => existsSync(client.home) &&
        readdirSync(client.home).some(name => name.startsWith("aside-v4-page-")));
      uninstallWindows();
      this.removeTemps();
      if (desktopError) throw desktopError;
      if (observationError) throw observationError;
      assert.equal(leaks.length, 0, "Executor directories remained before harness cleanup");
      assert.ok(!clients.some(client => client.forcedAfterEOF), "Verifier had to terminate a client after EOF");
      assert.deepEqual(survivors, [], "Verifier fallback failed");
      if (this.portError) throw this.portError;
      // Emergency cleanup cannot convert an earlier process leak into a pass.
      return { trackedPidCount: this.pids.size, lingeringPids: residual };
    }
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

    this.removeTemps();
    if (observationError) throw observationError;
    if (this.portError) throw this.portError;
    return { trackedPidCount: this.pids.size, lingeringPids: lingering };
  }

  removeTemps() {
    for (const dir of this.dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    this.dirs.clear();
  }
}

const ref = value => ({ by: "ref", value });

function hasText(snapshot, text) {
  return snapshot.nodes.some(node => [node.text, node.name, node.value].some(value => value?.includes(text)));
}

function assertSnapshotShape(snapshot) {
  assert.ok(snapshot.tab && snapshot.view && snapshot.url && snapshot.document);
  assert.ok(snapshot.nodes.length && snapshot.frames.length);
  for (const node of snapshot.nodes) assert.ok(snapshot.frames.some(frame => frame.id === node.frame));
}

function extractRef(snapshot, role, label) {
  if (snapshot?.nodes) {
    const matches = snapshot.nodes.filter(node => node.role === role && node.name === label && node.ref);
    verify(matches.length === 1, `Expected one ${role} named "${label}", got ${matches.length}.`);
    return matches[0].ref;
  }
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

async function findAll(client, extraArgs = {}) {
  const pages = [];
  let cursor;
  do {
    const page = await client.callToolOk("tabs", cursor ? { cursor } : extraArgs);
    if (pages.length) {
      assert.equal(page.scan, pages[0].scan);
      assert.deepEqual(page.counts, pages[0].counts);
    }
    pages.push(page);
    cursor = page.next;
    verify(!cursor || pages.length < 50, "Pagination did not terminate.");
  } while (cursor);
  const tabs = pages.flatMap(page => page.tabs);
  assert.equal(tabs.length, pages[0].counts.matched);
  const windows = pages.flatMap(page => page.windows);
  const groups = pages.flatMap(page => page.groups);
  const current = pages.filter(page => page.current);
  assert.ok(current.length <= 1);
  if (current.length) assert.ok(current[0].tabs.some(row => row.tab === current[0].current && row.active));
  return { ...pages[0], tabs, pages, windows, groups, current: current[0]?.current, next: null };
}

function extractPairingCode(stdout, stderr) {
  const combined = `${stdout || ""}\n${stderr || ""}`.trim();
  verify(combined.length > 0, "aside setup produced no output; expected a one-time pairing verification code.");

  for (const rawLine of [combined, ...combined.split("\n")]) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      for (const candidate of [
        parsed?.pairingCode,
        parsed?.verificationCode,
        parsed?.pairCode,
        parsed?.code,
        parsed?.pairing?.code,
      ]) {
        if (typeof candidate === "string" && candidate.trim().length >= 4) {
          return candidate.trim();
        }
      }
    } catch {
      // Not a JSON line.
    }
  }

  for (const rawLine of combined.split("\n")) {
    const match = /(?:pairing|verification|pair|check|confirm)[^\n:=]*code(?:\s*\([^)\n]*\))?\s*[:=]\s*([A-Za-z0-9][A-Za-z0-9-]{3,})/i.exec(rawLine)
      || /(?:核对码|配对码)(?:\s*[（(][^）)\n]*[）)])?\s*[:：=]\s*([A-Za-z0-9][A-Za-z0-9-]{3,})/.exec(rawLine)
      || /^\s*code\s*[:=]\s*([A-Za-z0-9][A-Za-z0-9-]{3,})\s*$/i.exec(rawLine);
    if (match) return match[1].replace(/[.,;)\]]+$/, "").trim();
  }

  throw new VerificationFailure("Could not find a one-time pairing verification code in aside setup output.");
}

function makeTempRoot(tracker) {
  const dir = mkdtempSync(join(tempBase, "aside-verify-"));
  tracker.trackDir(dir);
  return dir;
}

function makeAsideHome(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const selectedCase = process.argv.slice(2).find(arg => arg.startsWith("--case="))?.slice(7);
let matched = false;
async function runCase(name, fn) {
  if (selectedCase && name !== selectedCase) return true;
  matched = true;
  const startedAt = Date.now();
  try {
    const detail = await fn();
    const elapsed = Date.now() - startedAt;
    console.log(typeof detail === "string" && detail.length > 0 ? `ok ${name} (${elapsed}ms) [${detail}]` : `ok ${name} (${elapsed}ms)`);
    return true;
  } catch (error) {
    const elapsed = Date.now() - startedAt;
    const detail = name === "parity-attached" && error?.drag ?
      (error.kind === "mcp-timeout" ? "P21 drag timed out" : "P21 drag failed") :
      String(error?.message ?? error).replaceAll(repoRoot, "<repo>").replace(/\/Users\/[^/]+\//g, "<home>/");
    console.error(`DIAG ${JSON.stringify(caseDiagnostic(error))}\nFAIL ${name} (${elapsed}ms): ${detail}`);
    return false;
  }
}

async function runDefaultSuite(tracker, fixture) {
  const scratch = makeTempRoot(tracker);
  let passed = true;

  if (windows && selectedCase === "windows-setup-guard")
    return runCase(selectedCase, () => checkSetupRejection(cliPath, scratch));

  passed = (await runCase("stdio-tools-and-legacy-reject", () => verifyStdio({
    McpClient, tracker, fixture, home: makeAsideHome(scratch, "lazy-home"), listDescendantProcesses, isBrowserProcess,
  }))) && passed;

  passed = (await runReliability({
    tracker, fixture, scratch, makeAsideHome, runCase, McpClient, cliPath, nextOp, extractRef, hasText, waitUntil, sleep,
  })) && passed;

  passed = (await runCase("isolated-lifecycle-and-ref-guards", async () => {
    const asideHome = makeAsideHome(scratch, "isolated-home");
    const client = new McpClient(asideHome, tracker);
    try {
      await client.initialize();
      const begun = await client.callToolOk("begin", { mode: "isolated" });
      verify(typeof begun.task === "string" && begun.task.length > 0, "begin({mode:'isolated'}) did not return a task handle.");
      const { task } = begun;

      const openAOp = nextOp("iso-open-a");
      const a = await client.callToolOk("bind", { op: openAOp, source: { kind: "new", task, url: `${fixture.baseUrl}/same` } });
      const b = await client.callToolOk("bind", { op: nextOp("iso-open-b"), source: { kind: "new", task, url: `${fixture.baseUrl}/same` } });
      verify(typeof a.tab === "string" && a.tab.length > 0 && typeof a.item === "string" && a.item.length > 0, "bind did not return page and member.");
      verify(typeof b.tab === "string" && b.tab.length > 0 && a.tab !== b.tab && a.item !== b.item, "Two isolated pages did not receive distinct handles.");

      const browserPids = listDescendantProcesses(client.pid).filter(isBrowserProcess).map((proc) => proc.pid);
      for (const pid of browserPids) tracker.trackPid(pid);

      // Isolated tasks reject daily-Chrome-only operations.
      await client.callToolError("bind", { op: nextOp("iso-bad-disp"), source: { kind: "new", task, url: `${fixture.baseUrl}/isolated`, keep: "result" } });
      await client.callToolError("show", { op: nextOp("iso-bad-show"), tab: a.tab }, "ISOLATED_ONLY");
      await client.callToolError("group", { task, op: nextOp("iso-bad-keep"), action: { kind: "keep", tab: a.tab } });
      await client.callToolError("group", { task, op: nextOp("iso-bad-group"), action: { kind: "update", name: "Disallowed", color: "green" } });

      const taskStatus = await client.callToolOk("status", { task });
      assert.deepEqual(taskStatus.tabs.map(row => row.tab).sort(), [a.tab, b.tab].sort());

      // Receipt query returns recorded op without re-executing.
      const receipt = await client.callToolOk("receipt", { scope: task, op: openAOp });
      assert.deepEqual([receipt.op, receipt.state, receipt.effect], [openAOp, "settled", "done"]);

      const snapA = await client.callToolOk("snapshot", { tab: a.tab });
      const snapB = await client.callToolOk("snapshot", { tab: b.tab });
      assertSnapshotShape(snapA);
      assertSnapshotShape(snapB);
      verify(snapA.view !== snapB.view, "Two pages produced the same view token.");

      const btnB = extractRef(snapB, "button", "Record check");

      // Cross-page view, cross-page ref, and fabricated selector must fail with zero clicks.
      await client.callToolError("pointer", { op: nextOp("xpage-rev"), view: snapB.view, at: ref(extractRef(snapA, "button", "Record check")), gesture: { kind: "click" } });
      await client.callToolError("pointer", { op: nextOp("xpage-ref"), view: snapA.view, at: ref(btnB), gesture: { kind: "click" } });
      await client.callToolError("pointer", { op: nextOp("fake-ref"), view: (await client.callToolOk("snapshot", { tab: a.tab })).view, at: ref("#action"), gesture: { kind: "click" } });

      const snapACheck = await client.callToolOk("snapshot", { tab: a.tab });
      const snapBCheck = await client.callToolOk("snapshot", { tab: b.tab });
      verify(hasText(snapACheck, "count: 0"), "Rejected cross-page click mutated page A.");
      verify(hasText(snapBCheck, "count: 0"), "Rejected cross-page click mutated page B.");

      // Type and click on page A using view with no task argument.
      const draftA = extractRef(snapACheck, "textbox", "Draft note");
      await client.callToolOk("fill", { op: nextOp("iso-type"), view: snapACheck.view, fields: [{ target: ref(draftA), value: { kind: "text", text: "typed-in-isolated" } }] });

      const snapA2 = await client.callToolOk("snapshot", { tab: a.tab });
      assertSnapshotShape(snapA2);
      verify(snapA2.view !== snapACheck.view, "snapshot view did not advance after fill.");
      const btnA = extractRef(snapA2, "button", "Record check");
      await client.callToolOk("pointer", { op: nextOp("iso-click"), view: snapA2.view, at: ref(btnA), gesture: { kind: "click" } });

      // Reusing a consumed view with a fresh op must fail with STALE_REF and not click twice.
      await client.callToolError("pointer", { op: nextOp("iso-stale"), view: snapA2.view, at: ref(btnA), gesture: { kind: "click" } }, "STALE_REF");

      const snapAFinal = await client.callToolOk("snapshot", { tab: a.tab });
      const snapBFinal = await client.callToolOk("snapshot", { tab: b.tab });
      verify(hasText(snapAFinal, "count: 1"), "Page A did not record exactly one click.");
      verify(hasText(snapAFinal, "typed-in-isolated"), "Page A draft text was not preserved.");
      verify(hasText(snapBFinal, "count: 0"), "Page B was affected by page A actions.");

      await client.callToolOk("end", { task, op: nextOp("iso-rel-a"), action: { kind: "release", tab: a.tab } });
      await client.callToolError("snapshot", { tab: a.tab });

      const finished = await client.callToolOk("end", { task, op: nextOp("iso-finish"), action: { kind: "finish" } });
      verify(Array.isArray(finished.pages), "end did not return {pages: [...]}.");
      await client.callToolError("snapshot", { tab: b.tab });

      if (browserPids.length > 0) {
        verify(await waitForPidsExit(browserPids, 6_000), "Isolated Chromium process did not exit after end.");
      }
    } finally {
      await client.close();
    }
  })) && passed;

  passed = (await runCase("isolated-stop-during-follow", async () => {
    const client = new McpClient(makeAsideHome(scratch, "follow-stop-home"), tracker);
    const held = fixture.holdResponse("/click-redirect-target");
    try {
      await client.initialize();
      const { task } = await client.callToolOk("begin", { mode: "isolated" });
      const { tab, item } = await client.callToolOk("bind", { op: nextOp(), source: { kind: "new", task, url: fixture.baseUrl + "/redirect-target" } });
      const snapshot = await client.callToolOk("snapshot", { tab });
      const target = extractRef(snapshot, "link", "Click to Second Redirect Target");
      const args = { view: snapshot.view, to: { kind: "link", target: ref(target), where: "new" }, op: nextOp() };
      const pending = client.callToolRaw("navigate", args);
      await waitUntil(held.pending, 10000, 25, "The isolated result did not start loading.");
      const pids = listDescendantProcesses(client.pid).filter(isBrowserProcess).map(p => p.pid);
      for (const pid of pids) tracker.trackPid(pid);
      const stop = client.callToolOk("end", { task, op: nextOp(), action: { kind: "stop", tab } }, 10000);
      void stop.catch(() => {});
      await client.callToolError("snapshot", { tab }, "USER_STOPPED", 2500);
      held.resume();
      verify((await stop).pages.some(page => page.item === item && !page.retained), "Stop did not confirm cancellation.");
      verify((await pending).isError, "The interrupted isolated follow delivered a page.");
      const error = await client.callToolError("navigate", args, "USER_STOPPED");
      verify(pids.length && await waitForPidsExit(pids), "An isolated browser remained alive after source stop.");
      await client.callToolOk("end", { task, op: nextOp(), action: { kind: "finish" } });
      return "code=" + error.code + ", isolated browser pids=" + pids.join(",");
    } finally {
      held.resume();
      await client.close();
    }
  })) && passed;

  passed = (await runCase("isolated-redirect-and-spa", async () => {
    const asideHome = makeAsideHome(scratch, "redirect-spa-home");
    const client = new McpClient(asideHome, tracker);
    try {
      await client.initialize();
      const { task } = await client.callToolOk("begin", { mode: "isolated" });
      const opened = await client.callToolOk("bind", { op: nextOp("spa-open"), source: { kind: "new", task, url: `${fixture.baseUrl}/spa` } });
      for (const proc of listDescendantProcesses(client.pid).filter(isBrowserProcess)) tracker.trackPid(proc.pid);

      const snap1 = await client.callToolOk("snapshot", { tab: opened.tab });
      assertSnapshotShape(snap1);
      const step2Btn = extractRef(snap1, "button", "Advance to Step 2");
      const pingBtn = extractRef(snap1, "button", "Step 1 Ping");

      await client.callToolOk("pointer", { op: nextOp("spa-step2"), view: snap1.view, at: ref(step2Btn), gesture: { kind: "click" } });
      await client.callToolOk("snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "text", value: "SPA Step 2 Ready" }], ms: 5_000 } });

      // Pre-SPA view/ref must be invalidated with STALE_REF.
      await client.callToolError("pointer", { op: nextOp("spa-stale"), view: snap1.view, at: ref(pingBtn), gesture: { kind: "click" } }, "STALE_REF");

      const snap2 = await client.callToolOk("snapshot", { tab: opened.tab });
      assertSnapshotShape(snap2);
      verify(snap2.url.includes("/spa/step-2"), `SPA snapshot location did not update to /spa/step-2: ${snap2.url}`);

      // Follow link through 302 redirect (/redirect-start -> /redirect-target).
      const redirectLink = extractRef(snap2, "link", "Continue to Redirect Target");
      await client.callToolOk("navigate", { op: nextOp("spa-follow"), view: snap2.view, to: { kind: "link", target: ref(redirectLink), where: "current" } });
      await client.callToolOk("snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "text", value: "Redirect Target Ready" }], ms: 5_000 } });

      // Old pre-redirect view must be rejected.
      await client.callToolError("navigate", { op: nextOp("redir-stale"), view: snap2.view, to: { kind: "link", target: ref(redirectLink), where: "current" } }, "STALE_REF");

      const snap3 = await client.callToolOk("snapshot", { tab: opened.tab });
      assertSnapshotShape(snap3);
      verify(snap3.url.includes("/redirect-target"), `Post-redirect location missing /redirect-target: ${snap3.url}`);
      const targetBtn = extractRef(snap3, "button", "Record check");
      await client.callToolOk("pointer", { op: nextOp("redir-click"), view: snap3.view, at: ref(targetBtn), gesture: { kind: "click" } });

      const snap4 = await client.callToolOk("snapshot", { tab: opened.tab });
      verify(hasText(snap4, "count: 1"), "Click after redirect did not update count to 1.");

      // Also verify navigate across a redirect.
      await client.callToolOk("navigate", { op: nextOp("nav-redir"), view: snap4.view, to: { kind: "url", url: `${fixture.baseUrl}/redirect-start` } });
      await client.callToolOk("snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "text", value: "Redirect Target Ready" }], ms: 5_000 } });

      const finished = await client.callToolOk("end", { task, op: nextOp("spa-finish"), action: { kind: "finish" } });
      verify(Array.isArray(finished.pages), "end did not return pages array.");
    } finally {
      await client.close();
    }
  })) && passed;

  passed = (await runCase("isolated-wait-structured-role", async () => {
    const asideHome = makeAsideHome(scratch, "wait-role-home");
    const client = new McpClient(asideHome, tracker);
    try {
      await client.initialize();
      const { task } = await client.callToolOk("begin", { mode: "isolated" });
      const opened = await client.callToolOk("bind", { op: nextOp("wait-role-open"), source: { kind: "new", task, url: `${fixture.baseUrl}/wait-role` } });
      const browserPids = listDescendantProcesses(client.pid).filter(isBrowserProcess).map((proc) => proc.pid);
      for (const pid of browserPids) tracker.trackPid(pid);

      // Unnamed structured nodes (delayed status, plus main and list) must match browser_wait({ expect: { role } }).
      await client.callToolOk("snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "role", value: "status" }], ms: 3_000 } });
      await client.callToolOk("snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "role", value: "main" }], ms: 2_000 } });
      await client.callToolOk("snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "role", value: "list" }], ms: 2_000 } });

      const snap = await client.callToolOk("snapshot", { tab: opened.tab });
      assertSnapshotShape(snap);
      verify(hasText(snap, "- button "), "Role wait fixture snapshot did not include literal '- button ' text.");
      verify(hasText(snap, "Delayed unnamed status ready"), "Role wait fixture snapshot did not capture delayed unnamed status node.");

      // Literal '- button ' text without a real button node must NOT satisfy expect.role = "button".
      await client.callToolError(
        "snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "role", value: "button" }], ms: 500 } },
        "WAIT_TIMEOUT",
      );

      const finished = await client.callToolOk("end", { task, op: nextOp("wait-role-finish"), action: { kind: "finish" } });
      verify(Array.isArray(finished.pages), "end did not return pages array.");
      if (browserPids.length > 0) {
        verify(await waitForPidsExit(browserPids, 6_000), "Isolated Chromium process did not exit after wait-role end.");
      }
    } finally {
      await client.close();
    }
  })) && passed;

  const modes = windows && selectedCase === "isolated-helper-first-during-sync-code" ? ["helper-first"] : ["stop", "sigkill"];
  for (const mode of modes) {
    passed = (await runCase(`isolated-${mode}-during-sync-code`, async () => {
      const home = makeAsideHome(scratch, mode + "-target");
      const client = new McpClient(home, tracker, cliPath, { policy: { runLocal: true } });
      const peer = new McpClient(makeAsideHome(scratch, mode + "-peer"), tracker);
      async function open(session, path) {
        await session.initialize();
        const { task } = await session.callToolOk("begin", { mode: "isolated" });
        const lease = await session.callToolOk("bind", { op: nextOp(), source: { kind: "new", task, url: fixture.baseUrl + path } });
        return { task, ...lease };
      }
      try {
        const other = await open(peer, "/isolated");
        const before = await peer.callToolOk("snapshot", { tab: other.tab });
        const { task, tab, item, view } = await open(client, "/cross-site-frame");
        const hits = fixture.getCrossSiteFrameHits();
        const code = `async page => {
          await page.getByRole("button", { name: "Cross-site frame action" }).click();
          return Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
        }`;
        let settled = false;
        const helperFirst = mode === "helper-first";
        const pending = client.callToolError("run_local", { op: nextOp(), view, source: { kind: "code", code } },
          helperFirst ? "OUTCOME_UNKNOWN" : "USER_STOPPED", 10_000)
          .finally(() => { settled = true; });
        void pending.catch(() => {}); // Killing stdio rejects the outstanding RPC.
        await waitUntil(() => fixture.getCrossSiteFrameHits() > hits, 5_000, 25, "Missing script click.");
        await sleep(200);
        const owned = listDescendantProcesses(client.pid);
        for (const proc of owned) tracker.trackPid(proc.pid);
        const chrome = owned.filter(isBrowserProcess).map(p => p.pid);
        verify(chrome.length > 1 && !settled, "Expected live Chromium descendants and an in-flight script.");
        const abrupt = mode === "sigkill";
        const targets = abrupt ? [client.pid, ...owned.map(p => p.pid)] : windows ? owned.map(p => p.pid) : chrome;
        const resources = () => readdirSync(stateHome(home)).filter(name => name.startsWith("aside-v4-page-"));
        if (windows) {
          checkListeners(fixture.port, true);
          const dirs = resources();
          assert.equal(dirs.length, 1);
          const worker = owned.find(p => dirs[0].startsWith("aside-v4-page-" + p.pid + "-"));
          assert.ok(worker && /node\.exe$/i.test(worker.comm), "No live executor owns this directory");
          assert.equal(owned.filter(p => /^aside-host\.exe$/i.test(p.comm)).length, 1, "Missing cleanup helper");
        }
        const start = Date.now();
        const stop = helperFirst ? terminateOwned(owned.find(p => /^aside-host\.exe$/i.test(p.comm)).pid)
          : abrupt ? client.close({ force: true }) : client.callToolOk("end", { task, op: nextOp(), action: { kind: "stop", tab } }, 4_000);
        // On helper loss the parent recovers the directory after the executor exits.
        const identities = windows ? processIdentities(targets) : undefined;
        const [exited, result] = await Promise.all([
          waitForExitBy(targets, start + 4_000, identities, helperFirst ? resources : undefined), stop,
        ]);
        const elapsedMs = Date.now() - start;
        const alive = windows ? aliveWindows(targets, identities) : targets.filter(isPidAlive);
        const residualDirs = windows ? resources() : [];
        const states = alive.length && !windows ? spawnSync("ps", ["-p", alive.join(","), "-o", "pid=,ppid=,stat="],
          { encoding: "utf8" }).stdout.trim() : "";
        console.log(JSON.stringify({ mode, elapsedMs, parent: client.pid, targets, chrome, alive, states, residualDirs, exited }));
        if (helperFirst) {
          await pending;
          await client.callToolError("snapshot", { tab });
          await client.close();
          assert.match(client.stderrSummary(), /cleanup/i, "Missing cleanup failure diagnostic");
        } else if (abrupt) {
          if (windows) await waitUntil(() => client.closed, 1000, 10, "Missing stdio exit event");
          verify(windows ? client.child.killed : client.child.signalCode === "SIGKILL", "Expected abrupt stdio exit.");
        }
        else {
          verify(result.pages.some(page => page.item === item && !page.retained), "Stop did not confirm cancellation.");
          await client.callToolError("snapshot", { tab }, "USER_STOPPED");
          await pending;
        }
        await peer.callToolOk("pointer", { op: nextOp(), view: before.view, at: ref(extractRef(before, "button", "Record check")), gesture: { kind: "click" } });
        const after = await peer.callToolOk("snapshot", { tab: other.tab });
        verify(hasText(after, "count: 1"), "Independent session lost its live page.");
        console.log("  verified independent session click");
        verify(exited, "Cleanup not confirmed within 4s: " + [...alive, ...residualDirs].join(","));
        assert.deepEqual(residualDirs, [], "Executor directory remained after stop");
      } finally {
        for (const proc of listDescendantProcesses(peer.pid)) tracker.trackPid(proc.pid);
        await Promise.all([client.close(), peer.close()]);
      }
    })) && passed;
  }

  passed = (await runCase("isolated-disconnect-cleanup", async () => {
    const scenarios = [
      { label: "stdin EOF", homeName: "disconnect-iso-eof-home", force: false },
      { label: "SIGKILL", homeName: "disconnect-iso-sigkill-home", force: true },
    ];

    for (const { label, homeName, force } of scenarios) {
      const asideHome = makeAsideHome(scratch, homeName);
      const client = new McpClient(asideHome, tracker);
      let descendantPids = [];
      let browserPids = [];
      try {
        await client.initialize();
        const { task } = await client.callToolOk("begin", { mode: "isolated" });
        const opened = await client.callToolOk("bind", { op: nextOp(force ? "kill-open" : "eof-open"), source: { kind: "new", task, url: `${fixture.baseUrl}/isolated` } });
        await client.callToolOk("snapshot", { tab: opened.tab });

        const descendants = listDescendantProcesses(client.pid);
        descendantPids = descendants.map((proc) => proc.pid);
        browserPids = descendants.filter(isBrowserProcess).map((proc) => proc.pid);
        for (const pid of descendantPids) tracker.trackPid(pid);

        verify(browserPids.length > 0, `No isolated Chromium process was observed under MCP before ${label}.`);
        verify(browserPids.some(isPidAlive), `Isolated Chromium process was not alive before MCP ${label}.`);
      } finally {
        for (const proc of listDescendantProcesses(client.pid)) tracker.trackPid(proc.pid);
        await client.close({ force });
      }

      verify(!client.forcedAfterEOF, "MCP needed forced termination after EOF.");
      verify(!isPidAlive(client.pid), `MCP process did not exit after ${label}.`);
      if (!(await waitForPidsExit(descendantPids, 8_000))) {
        const lingeringBrowsers = browserPids.filter(isPidAlive);
        const lingeringOthers = descendantPids.filter((pid) => !browserPids.includes(pid) && isPidAlive(pid));
        throw new VerificationFailure(
          `Isolated process(es) lingered after MCP ${label} (chromium=[${lingeringBrowsers.join(", ")}], other=[${lingeringOthers.join(", ")}]).`,
        );
      }
    }
  })) && passed;

  return passed;
}

async function getExtensionIdentity(context) {
  const existing = context.serviceWorkers().find((worker) => worker.url().startsWith("chrome-extension://"));
  const sw = existing ?? await waitUntil(async () => {
    const found = context.serviceWorkers().find((item) => item.url().startsWith("chrome-extension://"));
    if (found) return found;
    try {
      const created = await context.waitForEvent("serviceworker", { timeout: 2_000 });
      return created.url().startsWith("chrome-extension://") ? created : null;
    } catch {
      return null;
    }
  }, 15_000, 200, "Extension service worker did not start.");

  const extId = new URL(sw.url()).hostname;
  verify(extId.length > 0, "Could not resolve extension ID from service worker URL.");
  return { sw, extId };
}

async function openTrackedTab(context, sw, url, { activateDeskId = null } = {}) {
  const beforeIds = await sw.evaluate(async () => (await chrome.tabs.query({})).map(tab => tab.id));
  const beforeSet = new Set(beforeIds);

  const page = await context.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });

  const tabId = await waitUntil(async () => {
    const tabs = await sw.evaluate(async (targetUrl) => {
      // Match the actual URL, including its fragment, rather than a Chrome match pattern.
      const list = await chrome.tabs.query({});
      return list.filter(tab => tab.url === targetUrl).map(tab => tab.id);
    }, page.url());
    return tabs.find((id) => !beforeSet.has(id)) ?? null;
  }, 8_000, 100, `Could not resolve Chrome tabId for ${url}.`);

  if (typeof activateDeskId === "number") {
    await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), activateDeskId);
  }
  return { page, tabId };
}

async function readPageState(page) {
  return page.evaluate(() => ({
    docToken: window.__docToken ?? "",
    clickCount: window.__clickCount ?? 0,
    draft: document.getElementById("draft")?.value ?? "",
    scrollY: window.scrollY,
    href: window.location.href,
  }));
}

async function getTabInfo(sw, tabId) {
  return sw.evaluate(async (targetId) => {
    try {
      const tab = await chrome.tabs.get(targetId);
      return {
        exists: true,
        id: tab.id,
        index: tab.index,
        windowId: tab.windowId,
        active: tab.active,
        pinned: tab.pinned,
        groupId: tab.groupId,
        url: tab.url ?? "",
        title: tab.title ?? "",
      };
    } catch {
      return { exists: false, id: targetId };
    }
  }, tabId);
}

async function getWindowInfo(sw, windowId) {
  return sw.evaluate(async (wid) => {
    try {
      const win = await chrome.windows.get(wid);
      return {
        exists: true,
        id: win.id,
        focused: Boolean(win.focused),
        state: win.state ?? "",
        type: win.type ?? "",
      };
    } catch {
      return { exists: false, id: wid, focused: false, state: "", type: "" };
    }
  }, windowId);
}

async function getGroupInfo(sw, groupId) {
  return sw.evaluate(async (gid) => {
    try {
      const group = await chrome.tabGroups.get(gid);
      return { exists: true, id: group.id, title: group.title, color: group.color, collapsed: group.collapsed, windowId: group.windowId };
    } catch {
      return { exists: false, id: gid };
    }
  }, groupId);
}

async function capturePanel(page, name) {
  const directory = process.env.ASIDE_PANEL_EVIDENCE;
  if (!directory) return;
  const body = page.locator("body");
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.bringToFront();
  const bounds = await body.boundingBox();
  const size = { width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) };
  const logo = await page.locator("header img").boundingBox();
  const { PNG } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
  const path = join(directory, name + ".png");
  const png = await waitUntil(async () => {
    await page.setViewportSize(size);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const bytes = await page.screenshot({ animations: "disabled", scale: "device" });
    const { width, height, data } = PNG.sync.read(bytes);
    verify(width === size.width * 2 && height === size.height * 2, "Panel evidence must use 2× device pixels.");
    // Some headless Chrome frames repeat the first tile at the bottom after a panel resizes.
    const y = Math.floor((logo.y + logo.height / 2) * 2);
    const start = (width * y + Math.floor(logo.x * 2)) * 4;
    const signature = data.subarray(start, start + Math.floor(logo.width * 2) * 4);
    const belowLogo = Math.ceil((logo.y + logo.height) * 2) * width * 4;
    if (data.indexOf(signature, belowLogo) === -1) return bytes;
    await page.setViewportSize({ ...size, height: size.height + 1 });
  }, 4000, 100, "Could not capture an intact popup frame for " + name);
  writeFileSync(path, png);
  console.log("panel evidence=" + path);
}

async function verifyPairingNotice(page) {
  const { text, fits } = await page.locator("body").evaluate(body => ({
    text: body.innerText,
    fits: body.scrollHeight <= body.clientHeight && body.scrollWidth <= body.clientWidth,
  }));
  verify(fits, "The initial pairing panel should fit without scrolling.");
  verify(/\bagents?\b/i.test(text) && /local|this (device|computer)/i.test(text),
    "The pairing panel must identify local agents before confirmation.");
  verify(/\b(use|act|control|access)\b/i.test(text) && /(signed|logged)[ -]in/i.test(text),
    "The pairing panel must disclose actions with signed-in accounts before confirmation.");
  verify(/page (details|content|data)/i.test(text) && /send|sent|share|receive/i.test(text) && /provider/i.test(text),
    "The pairing panel must disclose possible sharing of page content with the agent provider before confirmation.");
}

async function pairViaPopup(context, extId, expectedCode, client, deskTabId, sw, v = 4, excludeProfile) {
  const popupPage = await context.newPage();
  try {
    const popupUrl = `chrome-extension://${extId}/popup.html`;
    await popupPage.goto(popupUrl, { waitUntil: "domcontentloaded" });
    const pairButton = popupPage.getByRole("button", { name: "Pair this Chrome profile" });

    let attempts = 0;
    await waitUntil(async () => {
      attempts += 1;
      const visible = await pairButton.isVisible().catch(() => false);
      const text = await popupPage.locator("body").innerText().catch(() => "");
      if (visible && text.replace(/\s/g, "").includes(expectedCode)) return true;
      if (attempts % 5 === 0) {
        await popupPage.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      }
      return false;
    }, 15_000, 300, "Extension popup.html did not show 'Pair this Chrome profile' with the matching pairing verification code from aside setup.");

    if (v >= 3) {
      const matches = popupPage.getByRole("checkbox", { name: /terminal.*same code/i });
      await capturePanel(popupPage, "pairing-review");
      await verifyPairingNotice(popupPage);
      verify(!await matches.isChecked() && await pairButton.isDisabled(), "Pairing must require code confirmation.");
      await matches.check();
      await popupPage.getByRole("button", { name: /codes don.t match/i }).click();
      verify(!await matches.isChecked() && await pairButton.isDisabled(), "A mismatch did not clear pairing consent.");
      await popupPage.getByText(/don.t pair.*aside setup.*again/i).waitFor({ timeout: 5000 });
      await matches.check();
      await capturePanel(popupPage, "pairing");
      const rows = v === 4 ? (await findAll(client)).tabs : (await client.callToolOk("aside_find", { v })).rows;
      verify(rows.every(row => row.profile === excludeProfile), "Confirming the code exposed tabs before the Pair button was clicked.");
      // Record the visible pending state before the real native host can complete the handshake.
      await popupPage.evaluate(() => {
        document.addEventListener("click", () => {
          window.__pairingPending = [...document.querySelectorAll('[role="status"]')]
            .some(status => status.checkVisibility() && /pairing/i.test(status.textContent));
        }, { once: true });
      });
    }
    await pairButton.click();
    if (v >= 3) verify(await popupPage.evaluate(() => window.__pairingPending), "No visible pairing progress after confirmation.");

    // Keep the popup open until the newly paired profile is online.
    const ready = await waitUntil(async () => {
      if (client.closed) {
        throw new VerificationFailure(`MCP exited while waiting for paired profile (${client.exitInfo}). ${client.stderrSummary()}`);
      }
      const raw = v === 4 ? await client.callToolRaw("tabs") : await client.callToolRaw("aside_find", { v });
      if (raw.isError) return null;
      const data = JSON.parse(raw.content[0].text);
      const rows = v === 4 ? data.tabs : data.rows;
      if (!Array.isArray(rows)) return null;
      const deskRow = rows.find((row) => row.tabId === deskTabId && row.profile !== excludeProfile);
      return deskRow ? { data, deskRow } : null;
    }, 15_000, 250, "Paired Chrome profile did not appear in inventory after clicking 'Pair this Chrome profile'.");

    return ready;
  } finally {
    await popupPage.close().catch(() => {});
    if (typeof deskTabId === "number") {
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
    }
  }
}

function setupProfile(userDataDir, asideHome, cli = cliPath) {
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  if (windows) return installWindows(cli, asideHome, extractPairingCode);
  const setupRes = spawnSync(process.execPath, [cli, "setup", "--user-data-dir", userDataDir], {
    cwd: repoRoot,
    env: { ...process.env, ASIDE_HOME: asideHome, ASIDE_CHROMIUM_EXECUTABLE: chromiumExecutable },
    encoding: "utf8",
    timeout: 30_000,
  });
  verify(setupRes.status === 0, `aside setup failed (exit ${setupRes.status}): ${(setupRes.stderr || setupRes.stdout).trim().slice(-300)}`);

  const pairingCode = extractPairingCode(setupRes.stdout, setupRes.stderr);

  const hostsDir = join(userDataDir, "NativeMessagingHosts");
  verify(existsSync(hostsDir), "aside setup did not create NativeMessagingHosts under the temporary user-data-dir.");
  const manifests = readdirSync(hostsDir).filter((file) => file.endsWith(".json"));
  verify(manifests.length > 0, "aside setup did not write a Native Messaging host manifest JSON.");
  const hostManifest = JSON.parse(readFileSync(join(hostsDir, manifests[0]), "utf8"));
  verify(
    typeof hostManifest.path === "string" && Array.isArray(hostManifest.allowed_origins) && hostManifest.allowed_origins.length > 0,
    "Native Messaging host manifest is missing path or allowed_origins.",
  );

  return { pairingCode, hostManifest };
}

async function launchProfile(tracker, fixture, { userDataDir, asideHome, headed, viewport, extension = extensionDir }) {
  const pw = resolvePlaywright();
  const chromeArgs = [
    "--use-mock-keychain",
    "--password-store=basic",
    "--no-first-run",
    "--no-default-browser-check",
    "--site-per-process",
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
  ];
  if (!headed) chromeArgs.unshift("--headless=new");

  const previous = new Set(listDescendantProcesses(process.pid).map(p => p.pid));
  const context = await pw.chromium.launchPersistentContext(userDataDir, {
    executablePath: chromiumExecutable,
    viewport,
    deviceScaleFactor: process.env.ASIDE_PANEL_EVIDENCE && viewport !== null ? 2 : undefined,
    headless: false,
    ...(windows && { chromiumSandbox: true }),
    ignoreDefaultArgs: ["--disable-extensions"],
    args: chromeArgs,
    env: { ...process.env, ASIDE_HOME: stateHome(asideHome), ASIDE_CHROMIUM_EXECUTABLE: chromiumExecutable },
  });
  tracker.trackContext(context);
  const browser = listDescendantProcesses(process.pid).find(p =>
    p.ppid === process.pid && !previous.has(p.pid) && isBrowserProcess(p));

  const { sw, extId } = await getExtensionIdentity(context);

  const deskPage = context.pages()[0] ?? await context.newPage();
  await deskPage.goto(`${fixture.baseUrl}/desk`, { waitUntil: "domcontentloaded" });
  const deskInfo = await waitUntil(async () => {
    const tabs = await sw.evaluate(async (url) => chrome.tabs.query({ url }), `${fixture.baseUrl}/desk`);
    return tabs[0] ? { id: tabs[0].id, windowId: tabs[0].windowId } : null;
  }, 8_000, 100, "Could not resolve foreground desk tab.");
  const deskTabId = deskInfo.id;
  const deskWindowId = deskInfo.windowId;

  return { sw, extId, context, browser, deskTabId, deskWindowId };
}

async function runAttachedSuite(tracker, fixture, { headed, watch, core, extra }) {
  verify(isExecutable(chromiumExecutable), "ASIDE_CHROMIUM_EXECUTABLE must point to an executable Chromium binary for --attached.");
  verify(resolvePlaywright() !== null, "Playwright (playwright-core or playwright) is not installed in repository node_modules.");
  verify(existsSync(extensionManifestPath), "Unpacked extension/manifest.json was not found.");

  const scratch = makeTempRoot(tracker);
  const asideHome = makeAsideHome(scratch, "aside-home");
  const userDataDir = join(scratch, "chrome-profile");
  const { pairingCode, hostManifest } = setupProfile(userDataDir, asideHome);
  if (!selectedCase || selectedCase === "attached-complete-discovery")
    await checkWire(hostManifest, pairingCode, tracker, waitUntil);
  const profile = await launchProfile(tracker, fixture, { userDataDir, asideHome, headed });
  const { sw, extId, context, deskTabId, deskWindowId } = profile;
  verify(hostManifest.allowed_origins.length === 1 && hostManifest.allowed_origins[0] === "chrome-extension://" + extId + "/",
    "Host registration is not restricted to this extension.");
  const client = new McpClient(asideHome, tracker);
  await client.initialize();

  // Before one-time pairing, unpaired Chrome tabs must not be exposed.
  const prePairRaw = await client.callToolRaw("tabs");
  if (!prePairRaw.isError) assert.deepEqual(prePairRaw.structuredContent.tabs, []);

  // One-time pairing via popup.html, comparing verification code and clicking 'Pair this Chrome profile'.
  const initialReady = await pairViaPopup(context, extId, pairingCode, client, deskTabId, sw);

  const profileId = initialReady.deskRow.profile;
  verify(typeof profileId === "string" && profileId.length > 0, "Paired profile row did not report a profile ID.");

  // Legacy taskless open must be rejected with UPGRADE_REQUIRED and never touch attached Chrome.
  const tabsBeforeLegacy = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
  await rejectLegacy(client, "aside_open", { url: fixture.baseUrl + "/isolated" });
  const tabsAfterLegacy = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
  verify(tabsAfterLegacy === tabsBeforeLegacy, "Rejected legacy aside_open opened a tab in attached Chrome.");

  const scenarios = {
    ...profile, headed, profileId, listDescendantProcesses, fixture, tracker, asideHome, scratch, watch,
    launchProfile, setupProfile, pairViaPopup, capturePanel, McpClient,
    runCase, verify, sleep, waitUntil, findAll, nextOp, extractRef, getTabInfo, getGroupInfo,
    getWindowInfo, openTrackedTab, readPageState,
  };
  if (watch || extra) return runScenarios(scenarios);
  let passed = true;

  passed = (await runCase("attached-complete-discovery", async () => {
    const dupA = await openTrackedTab(context, sw, `${fixture.baseUrl}/same`, { activateDeskId: deskTabId });
    const dupB = await openTrackedTab(context, sw, `${fixture.baseUrl}/same`, { activateDeskId: deskTabId });
    const pinned = await openTrackedTab(context, sw, `${fixture.baseUrl}/pinned`, { activateDeskId: deskTabId });
    const grouped = await openTrackedTab(context, sw, `${fixture.baseUrl}/grouped`, { activateDeskId: deskTabId });
    let restrictedTabId = null;
    let win2Id = null;
    let win2TabId = null;
    try {
      await sw.evaluate((id) => chrome.tabs.update(id, { pinned: true }), pinned.tabId);
      const userGroupId = await sw.evaluate(async ({ tabId, windowId }) => {
        const gid = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
        await chrome.tabGroups.update(gid, { title: "User Group", color: "grey", collapsed: true });
        return gid;
      }, { tabId: grouped.tabId, windowId: deskWindowId });

      restrictedTabId = await sw.evaluate(async (windowId) => {
        const tab = await chrome.tabs.create({ windowId, url: "chrome://version", active: false });
        return tab.id;
      }, deskWindowId);

      const win2 = await sw.evaluate(async (url) => {
        const w = await chrome.windows.create({ url, focused: false });
        return { windowId: w.id, tabId: w.tabs?.[0]?.id ?? null };
      }, `${fixture.baseUrl}/win2`);
      win2Id = win2.windowId;
      win2TabId = win2.tabId;

      await waitUntil(async () => {
        const info = await getTabInfo(sw, win2TabId);
        return info.exists && info.url.includes("/win2");
      }, 8_000, 150, "Second window tab did not finish navigating.");
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId);

      const realTabs = await sw.evaluate(async () => chrome.tabs.query({}));
      const realTabIds = new Set(realTabs.map((tab) => tab.id));

      const discovery = await findAll(client, { limit: 2 });
      assert.deepEqual(discovery.counts, {
        tabs: realTabIds.size, windows: new Set(realTabs.map(tab => tab.windowId)).size,
        groups: new Set(realTabs.map(tab => tab.groupId).filter(id => id >= 0)).size, matched: realTabIds.size,
      });
      assert.ok(discovery.coverage.some(item => item.online && item.profile === profileId));
      const focused = discovery.windows.find(window => window.type === "normal" && window.focused);
      if (focused) assert.equal(discovery.current, discovery.tabs.find(tab => tab.window === focused.id && tab.active)?.tab);
      verify(
        discovery.pages.length >= 3,
        `Expected paginated tabs({limit:2}) to span >= 3 pages, got ${discovery.pages.length}.`,
      );
      verify(
        typeof discovery.pages[0].next === "string" && discovery.pages[0].next.length > 0,
        "Expected first page of paginated tabs({limit:2}) to return a non-empty next cursor.",
      );
      verify(
        discovery.pages.at(-1).next === null,
        "Expected final page of paginated tabs({limit:2}) to return next: null.",
      );
      for (let i = 0; i < discovery.pages.length; i += 1) {
        verify(
          discovery.pages[i].tabs.length <= 2,
          `Expected page ${i} of tabs({limit:2}) to contain <= 2 rows, got ${discovery.pages[i].tabs.length}.`,
        );
        if (i < discovery.pages.length - 1) {
          verify(
            typeof discovery.pages[i].next === "string" && discovery.pages[i].next.length > 0,
            `Expected non-final page ${i} of paginated tabs to have a non-empty next cursor.`,
          );
        }
      }

      const seenIds = new Set();
      for (const row of discovery.tabs) {
        if (Number.isInteger(row.tabId)) {
          verify(!seenIds.has(row.tabId), `tabs({limit:2}) returned duplicate tabId ${row.tabId}.`);
          seenIds.add(row.tabId);
        }
      }

      for (const expectedId of realTabIds) {
        verify(seenIds.has(expectedId), `tabs({limit:2}) missed real Chrome tabId ${expectedId}.`);
      }
      verify(
        seenIds.size === realTabIds.size,
        `Paginated tabs({limit:2}) unique tabId count (${seenIds.size}) disagreed with real Chrome tab count (${realTabIds.size}).`,
      );

      const rowDupA = discovery.tabs.find((row) => row.tabId === dupA.tabId);
      const rowDupB = discovery.tabs.find((row) => row.tabId === dupB.tabId);
      const rowGrouped = discovery.tabs.find((row) => row.tabId === grouped.tabId);
      const rowWin2 = discovery.tabs.find((row) => row.tabId === win2TabId);
      verify(rowDupA && rowDupB && typeof rowDupA.tab === "string" && typeof rowDupB.tab === "string" && rowDupA.tab !== rowDupB.tab, "Duplicate tabs did not receive distinct candidates.");
      verify(rowGrouped && rowGrouped.group === userGroupId, `Grouped tab reported wrong groupId (${rowGrouped?.group} vs ${userGroupId}).`);
      verify(rowWin2 && rowWin2.window === win2Id, "Second window tab reported wrong windowId.");

      const restricted = discovery.tabs.find(row => row.tabId === restrictedTabId);
      const pin = discovery.tabs.find(row => row.tabId === pinned.tabId);
      verify(restricted?.control === false && restricted.reason === "RESTRICTED_TARGET",
        "Restricted chrome:// page advertised web control.");
      verify(pin?.pinned && pin.layout === false, "Pinned tab advertised layout changes.");
      verify(discovery.pages[0].groups.some(g => g.id === userGroupId && g.collapsed && g.ref),
        "Missing native collapsed group metadata.");
      // Shift page boundaries to distinguish a frozen cursor from a new scan.
      const added = await sw.evaluate(async windowId =>
        (await chrome.tabs.create({ windowId, active: false, index: 1, url: "about:blank" })).id, deskWindowId);
      const repeat = await client.callToolOk("tabs", { cursor: discovery.pages[0].next });
      assert.deepEqual(repeat, discovery.pages[1]);
      await client.callToolError("tabs", { cursor: discovery.pages[0].next, query: "other" }, "INVALID_ARGUMENT");

      await sw.evaluate(id => chrome.tabs.remove(id), added);
      // Query filter narrows rows while counts keeps unfiltered totals.
      const filtered = await findAll(client, { query: "Shared Project Board" });
      verify(filtered.tabs.length === 2, `Expected 2 rows for duplicate title query, got ${filtered.tabs.length}.`);
      const totalCount = filtered.counts.tabs;
      verify(totalCount === realTabIds.size, "Filter lost the unfiltered inventory count.");
      return `pages=${discovery.pages.length}, tabs=${realTabIds.size}`;
    } finally {
      if (typeof win2Id === "number") await sw.evaluate((id) => chrome.windows.remove(id), win2Id).catch(() => {});
      if (typeof restrictedTabId === "number") await sw.evaluate((id) => chrome.tabs.remove(id), restrictedTabId).catch(() => {});
      await dupA.page.close().catch(() => {});
      await dupB.page.close().catch(() => {});
      await pinned.page.close().catch(() => {});
      await grouped.page.close().catch(() => {});
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-read-frozen-pages", async () => {
    const marker = "filter-" + crypto.randomUUID();
    const original = await openTrackedTab(context, sw, fixture.baseUrl + "/long?token=" + marker + "#" + marker, { activateDeskId: deskTabId });
    await sw.evaluate(() => {
      const attach = chrome.debugger.attach;
      globalThis.__asideRead = { count: 0, restore: () => { chrome.debugger.attach = attach; delete globalThis.__asideRead; } };
      chrome.debugger.attach = (...args) => {
        globalThis.__asideRead.count++;
        return attach.apply(chrome.debugger, args);
      };
    });
    try {
      const inventory = await findAll(client);
      assert.ok(!JSON.stringify(inventory.pages).includes(marker), "Inventory exposed a URL parameter");
      const { tab } = inventory.tabs.find(row => row.tabId === original.tabId);
      const desk = inventory.tabs.find(row => row.tabId === deskTabId);
      const text = (await original.page.locator("body").innerText()).trim();
      const first = await client.callToolOk("read", { tab });
      assert.ok(first.next && first.signals.includes("canvas") && first.signals.includes("video"));
      await client.callToolError("read", { tab: desk.tab, cursor: first.next }, "STALE_CURSOR");
      await original.page.locator("main").evaluate(el => { el.textContent = "manually changed"; });
      let combined = first.text, cursor = first.next, pages = 1;
      while (cursor) {
        const part = await client.callToolOk("read", { tab, cursor });
        assert.equal(part.document, first.document);
        combined += part.text;
        cursor = part.next;
        assert.ok(++pages < 10);
      }
      assert.ok(pages >= 3 && combined.trim() === text, "Reading changed between pages");
      assert.equal((await client.callToolOk("read", { tab })).text.trim(), "manually changed");
      assert.deepEqual((await client.callToolOk("status")).tasks, []);
      assert.equal(await sw.evaluate(() => globalThis.__asideRead.count), 0);
      assert.ok((await getTabInfo(sw, deskTabId)).active);
      return `pages=${pages} length=${text.length} attaches=0`;
    } finally {
      await sw.evaluate(() => globalThis.__asideRead.restore());
      await original.page.close();
    }
  })) && passed;

  passed = (await runCase("attached-open-logged-in-result", async () => {
    // Seed profile login cookie and keep two existing portal tabs open (never shared).
    const loginTab = await openTrackedTab(context, sw, `${fixture.baseUrl}/login`, { activateDeskId: deskTabId });
    await loginTab.page.close().catch(() => {});
    const existingPortal1 = await openTrackedTab(context, sw, `${fixture.baseUrl}/portal`, { activateDeskId: deskTabId });
    const existingPortal2 = await openTrackedTab(context, sw, `${fixture.baseUrl}/portal`, { activateDeskId: deskTabId });
    const before1 = await readPageState(existingPortal1.page);
    const before2 = await readPageState(existingPortal2.page);
    let openedTabId = null;
    let promotedTabId = null;
    try {
      const { task } = await client.callToolOk("begin", {});
      const opened = await client.callToolOk("bind", { op: nextOp("open-portal"), source: { kind: "new", task, url: `${fixture.baseUrl}/portal` } });
      verify(typeof opened.tab === "string" && typeof opened.item === "string", "bind did not return page and member.");

      // Also open a temporary tab and a temporary tab later promoted with group keep.
      const tempDrop = await client.callToolOk("bind", { op: nextOp("open-temp-drop"), source: { kind: "new", task, url: `${fixture.baseUrl}/temp-scratch`, keep: "temporary" } });
      const tempKeep = await client.callToolOk("bind", { op: nextOp("open-temp-keep"), source: { kind: "new", task, url: `${fixture.baseUrl}/temp-promoted`, keep: "temporary" } });
      await client.callToolOk("group", { task, op: nextOp("keep-promoted"), action: { kind: "keep", tab: tempKeep.tab } });

      const deskMid = await getTabInfo(sw, deskTabId);
      verify(deskMid.active === true, "bind stole foreground focus from desk tab.");

      const snap1 = await client.callToolOk("snapshot", { tab: opened.tab });
      assertSnapshotShape(snap1);
      verify(hasText(snap1, "Signed in as user-42"), "Attached bind did not reuse Chrome profile login session.");

      const menuBtn = extractRef(snap1, "button", "Account menu");
      await client.callToolOk("pointer", { op: nextOp("hover-menu"), view: snap1.view, at: ref(menuBtn), gesture: { kind: "hover" } });

      const snap2 = await client.callToolOk("snapshot", { tab: opened.tab });
      assertSnapshotShape(snap2);
      const favLink = extractRef(snap2, "link", "My Favorites");
      await client.callToolOk("navigate", { op: nextOp("follow-fav"), view: snap2.view, to: { kind: "link", target: ref(favLink), where: "current" } });

      await client.callToolOk("snapshot", { tab: opened.tab, wait: { kind: "all", conditions: [{ test: "text", value: "Personal Favorites: user-42" }], ms: 5_000 } });
      const snap3 = await client.callToolOk("snapshot", { tab: opened.tab });
      assertSnapshotShape(snap3);
      verify(snap3.url.includes("/favorites"), `Favorites final location mismatch: ${snap3.url}`);

      // Locate Chrome tabIds for verification after finish.
      const duringTabs = await sw.evaluate(async () => chrome.tabs.query({}));
      const favTab = duringTabs.find((tab) => (tab.url || "").includes("/favorites"));
      const tempDropTab = duringTabs.find((tab) => (tab.url || "").includes("/temp-scratch"));
      const tempKeepTab = duringTabs.find((tab) => (tab.url || "").includes("/temp-promoted"));
      verify(favTab && tempDropTab && tempKeepTab, "Could not locate opened attached tabs in Chrome.");
      openedTabId = favTab.id;
      promotedTabId = tempKeepTab.id;

      const finished = await client.callToolOk("end", { task, op: nextOp("finish-fav"), action: { kind: "finish" } });
      verify(Array.isArray(finished.pages), "end did not return {pages: [...]}.");

      // Default result page and promoted page must remain open; temporary page must be closed.
      const favAfter = await getTabInfo(sw, openedTabId);
      const promotedAfter = await getTabInfo(sw, promotedTabId);
      const dropAfter = await waitUntil(async () => {
        const info = await getTabInfo(sw, tempDropTab.id);
        return !info.exists ? info : null;
      }, 6_000, 150, "Explicit temporary tab was not closed on normal end.");

      verify(favAfter.exists && favAfter.active === false, "Delivered favorites result page did not remain open in background.");
      verify(promotedAfter.exists && promotedAfter.active === false, "group keep promoted page did not remain open.");
      verify(!dropAfter.exists, "Temporary tab still exists after end.");

      const postFind = await findAll(client);
      const favRow = postFind.tabs.find((row) => row.tabId === openedTabId);
      verify(favRow && favRow.owner === undefined, "Delivered favorites page remained busy after end.");

      // Existing portal tabs must remain completely untouched.
      const after1 = await readPageState(existingPortal1.page);
      const after2 = await readPageState(existingPortal2.page);
      verify(after1.docToken === before1.docToken && after2.docToken === before2.docToken, "Existing same-site tabs were disturbed by bind.");
      verify((await getTabInfo(sw, deskTabId)).active === true, "Desk tab lost focus during open-favorites journey.");
    } finally {
      if (typeof openedTabId === "number") await sw.evaluate((id) => chrome.tabs.remove(id), openedTabId).catch(() => {});
      if (typeof promotedTabId === "number") await sw.evaluate((id) => chrome.tabs.remove(id), promotedTabId).catch(() => {});
      await existingPortal1.page.close().catch(() => {});
      await existingPortal2.page.close().catch(() => {});
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-mixed-group-and-layout", async () => {
    const issue = await openTrackedTab(context, sw, `${fixture.baseUrl}/issue`, { activateDeskId: deskTabId });
    const doc = await openTrackedTab(context, sw, `${fixture.baseUrl}/doc`, { activateDeskId: deskTabId });
    const pinned = await openTrackedTab(context, sw, `${fixture.baseUrl}/pinned`, { activateDeskId: deskTabId });
    const workBorrow = await openTrackedTab(context, sw, `${fixture.baseUrl}/work-borrow`, { activateDeskId: deskTabId });
    const createdTabIds = [];
    try {
      await sw.evaluate((id) => chrome.tabs.update(id, { pinned: true }), pinned.tabId);

      const inv = await findAll(client);
      const issueRow = inv.tabs.find((row) => row.tabId === issue.tabId);
      const docRow = inv.tabs.find((row) => row.tabId === doc.tabId);
      const pinnedRow = inv.tabs.find((row) => row.tabId === pinned.tabId);
      verify(issueRow && docRow && pinnedRow, "Could not find fixture tabs for research group scenario.");

      const { task } = await client.callToolOk("begin", { group: { kind: "new", name: "Research", color: "green" }, profile: profileId, window: deskWindowId });

      // Pure-layout occupancy: add Issue and Doc without attaching debugger.
      const addedIssue = await client.callToolOk("group", { task, op: nextOp("grp-add-issue"), action: { kind: "add", tab: issueRow.tab } });
      const addedDoc = await client.callToolOk("group", { task, op: nextOp("grp-add-doc"), action: { kind: "add", tab: docRow.tab } });
      verify(typeof addedIssue.tab === "string" && typeof addedDoc.tab === "string", "group add did not return member handles.");

      // Pinned tab must stay in place (not unpinned or forced into the group).
      const addedPinned = await client.callToolOk("group", { task, op: nextOp("grp-add-pinned"), action: { kind: "add", tab: pinnedRow.tab } });
      const pinnedInfo = await getTabInfo(sw, pinned.tabId);
      verify(pinnedInfo.pinned === true && pinnedInfo.groupId === -1, "Pinned tab was forcibly unpinned or moved into a group.");
      if (addedPinned.tab) {
        await client.callToolOk("end", { task, op: nextOp("grp-rel-pinned"), action: { kind: "release", tab: addedPinned.tab } });
      }

      // Upgrade pure-layout Issue member to controlled lease and interact.
      const claimedIssue = await client.callToolOk("bind", { op: nextOp("grp-claim-issue"), source: { kind: "tab", task, tab: addedIssue.tab } });
      const issueSnap = await client.callToolOk("snapshot", { tab: claimedIssue.tab });
      assertSnapshotShape(issueSnap);
      const issueBtn = extractRef(issueSnap, "button", "Record check");
      await client.callToolOk("pointer", { op: nextOp("grp-click-issue"), view: issueSnap.view, at: ref(issueBtn), gesture: { kind: "click" } });
      verify((await readPageState(issue.page)).clickCount === 1, "Upgraded group member click did not apply to Issue tab.");

      // Parallel open of two new research pages into the same native group.
      const [note1, note2] = await Promise.all([
        client.callToolOk("bind", { op: nextOp("grp-open-1"), source: { kind: "new", task, url: `${fixture.baseUrl}/research-1` } }),
        client.callToolOk("bind", { op: nextOp("grp-open-2"), source: { kind: "new", task, url: `${fixture.baseUrl}/research-2` } }),
      ]);
      verify(note1.tab && note2.tab && note1.tab !== note2.tab, "Parallel bind did not create two distinct pages.");

      const allTabs = await sw.evaluate(async () => chrome.tabs.query({}));
      const n1Tab = allTabs.find((tab) => (tab.url || "").includes("/research-1"));
      const n2Tab = allTabs.find((tab) => (tab.url || "").includes("/research-2"));
      verify(n1Tab && n2Tab, "Opened research pages not found in Chrome.");
      createdTabIds.push(n1Tab.id, n2Tab.id);

      const [tIssue, tDoc, tN1, tN2] = await Promise.all([
        getTabInfo(sw, issue.tabId),
        getTabInfo(sw, doc.tabId),
        getTabInfo(sw, n1Tab.id),
        getTabInfo(sw, n2Tab.id),
      ]);
      const gid = tIssue.groupId;
      verify(Number.isInteger(gid) && gid > -1, `Expected real Chrome groupId > -1, got ${gid}.`);
      verify(tDoc.groupId === gid && tN1.groupId === gid && tN2.groupId === gid, `4 mixed tabs did not share one native groupId (${tIssue.groupId}, ${tDoc.groupId}, ${tN1.groupId}, ${tN2.groupId}).`);

      const groupMeta = await getGroupInfo(sw, gid);
      verify(groupMeta.exists && groupMeta.title === "Research" && groupMeta.color === "green", `Native group metadata mismatch: ${JSON.stringify(groupMeta)}`);

      // Update group title/color and remove/re-add Doc without closing it.
      await client.callToolOk("group", { task, op: nextOp("grp-update"), action: { kind: "update", name: "Research v2", color: "blue" } });
      const updatedMeta = await getGroupInfo(sw, gid);
      verify(updatedMeta.title === "Research v2" && updatedMeta.color === "blue", `Group update did not reflect in Chrome: ${JSON.stringify(updatedMeta)}`);

      await client.callToolOk("group", { task, op: nextOp("grp-remove-doc"), action: { kind: "remove", tab: addedDoc.tab } });
      const docAfterRemove = await getTabInfo(sw, doc.tabId);
      verify(docAfterRemove.exists && docAfterRemove.groupId === -1, "Removed doc tab was closed or remained in group.");

      const invReadd = await findAll(client);
      const docFresh = invReadd.tabs.find((row) => row.tabId === doc.tabId);
      verify(docFresh && docFresh.owner === undefined, "Removed pure-layout doc tab did not return to busy: false.");
      const readdedDoc = await client.callToolOk("group", { task, op: nextOp("grp-readd-doc"), action: { kind: "add", tab: docFresh.tab } });
      verify((await getTabInfo(sw, doc.tabId)).groupId === gid, "Re-added doc tab did not rejoin the task's native group.");

      // Whole-group delivery with includeBorrowed: true keeps all 4 tabs in the native group.
      await client.callToolOk("group", { task, op: nextOp("grp-keep"), action: { kind: "seal", includeBorrowed: true, expected: [claimedIssue.tab, readdedDoc.tab, note1.tab, note2.tab] } });
      const finished = await client.callToolOk("end", { task, op: nextOp("grp-finish"), action: { kind: "finish" } });
      verify(Array.isArray(finished.pages), "end did not return pages array.");

      for (const tabId of [issue.tabId, doc.tabId, n1Tab.id, n2Tab.id]) {
        const info = await getTabInfo(sw, tabId);
        verify(info.exists && info.groupId === gid, `Delivered group member ${tabId} did not remain in group ${gid}.`);
      }

      // Work-only group (no group keep): borrowed tab leaves group and returns; new result page stays open.
      const invWork = await findAll(client);
      const workBorrowRow = invWork.tabs.find((row) => row.tabId === workBorrow.tabId);
      verify(workBorrowRow, "Work-borrow tab missing from tabs.");
      const { task: workTask } = await client.callToolOk("begin", { group: { kind: "new", name: "ScratchWork", color: "orange" }, profile: profileId, window: deskWindowId });
      await client.callToolOk("group", { task: workTask, op: nextOp("work-add"), action: { kind: "add", tab: workBorrowRow.tab } });
      await client.callToolOk("bind", { op: nextOp("work-open"), source: { kind: "new", task: workTask, url: `${fixture.baseUrl}/work-result` } });
      const workResultTab = (await sw.evaluate(async () => chrome.tabs.query({}))).find((tab) => (tab.url || "").includes("/work-result"));
      verify(workResultTab, "Work result page not found in Chrome.");
      createdTabIds.push(workResultTab.id);

      await client.callToolOk("end", { task: workTask, op: nextOp("work-finish"), action: { kind: "finish" } });
      const workBorrowAfter = await getTabInfo(sw, workBorrow.tabId);
      const workResultAfter = await getTabInfo(sw, workResultTab.id);
      verify(workBorrowAfter.exists && workBorrowAfter.groupId === -1, "Borrowed tab in non-kept work group did not return out of work group.");
      verify(workResultAfter.exists && workResultAfter.groupId === -1, "New result page from non-kept work group did not remain ungrouped in window.");
    } finally {
      for (const id of createdTabIds) await sw.evaluate((tabId) => chrome.tabs.remove(tabId), id).catch(() => {});
      await issue.page.close().catch(() => {});
      await doc.page.close().catch(() => {});
      await pinned.page.close().catch(() => {});
      await workBorrow.page.close().catch(() => {});
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-cross-connection-mutex-and-return", async () => {
    const layoutTab = await openTrackedTab(context, sw, `${fixture.baseUrl}/layout-target`, { activateDeskId: deskTabId });
    const mutexTab = await openTrackedTab(context, sw, `${fixture.baseUrl}/mutex-target`, { activateDeskId: deskTabId });
    const clientB = new McpClient(asideHome, tracker);
    let peerTabId = null;
    try {
      await mutexTab.page.locator("#draft").fill("unsaved-mutex-draft");
      await mutexTab.page.evaluate(() => window.scrollTo(0, 420));
      const beforeMutex = await readPageState(mutexTab.page);
      const infoMutexBefore = await getTabInfo(sw, mutexTab.tabId);
      verify(beforeMutex.scrollY >= 300, "Pre-borrow scroll offset did not apply on mutex target.");

      await clientB.initialize();
      const invA = await findAll(client);
      const layoutRow = invA.tabs.find((row) => row.tabId === layoutTab.tabId);
      const mutexRow = invA.tabs.find((row) => row.tabId === mutexTab.tabId);
      verify(layoutRow && mutexRow, "Could not locate mutex fixture tabs.");

      const { task: taskA } = await client.callToolOk("begin", { group: { kind: "new", name: "MutexA", color: "yellow" }, profile: profileId, window: deskWindowId });
      const layoutMem = await client.callToolOk("group", { task: taskA, op: nextOp("mx-layout-add"), action: { kind: "add", tab: layoutRow.tab } });
      const mutexClaim = await client.callToolOk("bind", { op: nextOp("mx-claim"), source: { kind: "tab", task: taskA, tab: mutexRow.tab } });

      // Perform a click (which scrolls down to the button) so release must restore scrollY.
      const snapM = await client.callToolOk("snapshot", { tab: mutexClaim.tab });
      assertSnapshotShape(snapM);
      const btnM = extractRef(snapM, "button", "Record check");
      await client.callToolOk("pointer", { op: nextOp("mx-click"), view: snapM.view, at: ref(btnM), gesture: { kind: "click" } });

      // Client B sees both tabs as busy and gets BUSY when trying to steal pure-layout or control leases.
      const invB = await findAll(clientB);
      const bLayout = invB.tabs.find((row) => row.tabId === layoutTab.tabId);
      const bMutex = invB.tabs.find((row) => row.tabId === mutexTab.tabId);
      verify(bLayout?.owner?.own === false && bMutex?.owner?.own === false, "Second connection did not observe busy: true on occupied tabs.");

      const { task: taskB } = await clientB.callToolOk("begin", { group: { kind: "new", name: "MutexB", color: "purple" }, profile: profileId, window: deskWindowId });
      await clientB.callToolError("bind", { op: nextOp("b-steal-layout-claim"), source: { kind: "tab", task: taskB, tab: bLayout.tab } }, "BUSY");
      await clientB.callToolError("group", { task: taskB, op: nextOp("b-steal-layout-grp"), action: { kind: "add", tab: bLayout.tab } }, "BUSY");
      await clientB.callToolError("bind", { op: nextOp("b-steal-ctrl"), source: { kind: "tab", task: taskB, tab: bMutex.tab } }, "BUSY");

      // Client B can still open its own tab in its own group in the same window concurrently.
      await clientB.callToolOk("bind", { op: nextOp("b-own-open"), source: { kind: "new", task: taskB, url: `${fixture.baseUrl}/peer-page` } });
      const peerTab = (await sw.evaluate(async () => chrome.tabs.query({}))).find((tab) => (tab.url || "").includes("/peer-page"));
      const layoutGroupId = (await getTabInfo(sw, layoutTab.tabId)).groupId;
      verify(peerTab && peerTab.groupId > -1 && peerTab.groupId !== layoutGroupId, "Peer connection did not keep its own isolated group in the same window.");
      peerTabId = peerTab.id;

      // Client A releases and finishes; mutex tab must restore document, draft, scrollY, and index.
      await client.callToolOk("end", { task: taskA, op: nextOp("a-rel-mutex"), action: { kind: "release", tab: mutexClaim.tab } });
      await client.callToolOk("end", { task: taskA, op: nextOp("a-rel-layout"), action: { kind: "release", tab: layoutMem.tab } });
      await client.callToolOk("end", { task: taskA, op: nextOp("a-finish"), action: { kind: "finish" } });

      const afterMutex = await readPageState(mutexTab.page);
      const infoMutexAfter = await getTabInfo(sw, mutexTab.tabId);
      verify(afterMutex.docToken === beforeMutex.docToken, "Mutex tab reloaded during borrow/release.");
      verify(afterMutex.draft === "unsaved-mutex-draft", `Unsaved draft changed: ${afterMutex.draft}`);
      verify(afterMutex.clickCount === 1, `Expected clickCount 1, got ${afterMutex.clickCount}.`);
      verify(Math.abs(afterMutex.scrollY - beforeMutex.scrollY) <= 5, `Scroll position was not restored (${beforeMutex.scrollY} -> ${afterMutex.scrollY}).`);
      verify(infoMutexAfter.index === infoMutexBefore.index && infoMutexAfter.groupId === -1, `Tab position/group not restored (${infoMutexBefore.index} -> ${infoMutexAfter.index}, group=${infoMutexAfter.groupId}).`);
      verify((await getTabInfo(sw, deskTabId)).active === true, "Desk tab lost focus during cross-connection test.");

      // Client B can now claim mutexTab after A released it.
      const invB2 = await waitUntil(async () => {
        const res = await findAll(clientB);
        const row = res.tabs.find((item) => item.tabId === mutexTab.tabId);
        return row && row.owner === undefined ? row : null;
      }, 6_000, 150, "Released tab did not become busy: false for second connection.");

      const bClaim = await clientB.callToolOk("bind", { op: nextOp("b-claim-after-rel"), source: { kind: "tab", task: taskB, tab: invB2.tab } });
      const observed = await clientB.callToolOk("snapshot", { tab: bClaim.tab });
      const input = {
        op: nextOp("b-before-disconnect"), view: observed.view,
        at: ref(extractRef(observed, "button", "Record check")), gesture: { kind: "click" },
      };
      await clientB.callToolOk("pointer", input);
      assert.equal((await readPageState(mutexTab.page)).clickCount, 2);

      // Abruptly kill Client B; lease must be released and Client A can reclaim cleanly.
      await clientB.close({ force: true });

      const invAfterKill = await waitUntil(async () => {
        const res = await findAll(client);
        const row = res.tabs.find((item) => item.tabId === mutexTab.tabId);
        return row && row.owner === undefined ? row : null;
      }, 8_000, 200, "Forced disconnect of Client B did not release its lease.");

      const history = await client.callToolOk("receipt", { scope: taskB, op: input.op });
      assert.deepEqual([history.state, history.effect], ["settled", "done"]);
      await client.callToolError("pointer", input);
      await client.callToolError("snapshot", { tab: bClaim.tab });
      assert.equal((await readPageState(mutexTab.page)).clickCount, 2, "Historical receipt revived a write");
      const { task: taskA2 } = await client.callToolOk("begin", {});
      const reclaim = await client.callToolOk("bind", { op: nextOp("a-reclaim"), source: { kind: "tab", task: taskA2, tab: invAfterKill.tab } });
      await client.callToolOk("end", { task: taskA2, op: nextOp("a-reclaim-rel"), action: { kind: "release", tab: reclaim.tab } });
      await client.callToolOk("end", { task: taskA2, op: nextOp("a-reclaim-fin"), action: { kind: "finish" } });

      const afterKill = await readPageState(mutexTab.page);
      verify(afterKill.docToken === beforeMutex.docToken && afterKill.draft === "unsaved-mutex-draft", "Document or draft was corrupted after peer disconnect.");
    } finally {
      await clientB.close().catch(() => {});
      if (typeof peerTabId === "number") await sw.evaluate((id) => chrome.tabs.remove(id), peerTabId).catch(() => {});
      await layoutTab.page.close().catch(() => {});
      await mutexTab.page.close().catch(() => {});
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-redirect-spa-and-ref-guards", async () => {
    const dupA = await openTrackedTab(context, sw, `${fixture.baseUrl}/same`, { activateDeskId: deskTabId });
    const dupB = await openTrackedTab(context, sw, `${fixture.baseUrl}/same`, { activateDeskId: deskTabId });
    const spa = await openTrackedTab(context, sw, `${fixture.baseUrl}/spa`, { activateDeskId: deskTabId });
    try {
      const inv = await findAll(client);
      const rowA = inv.tabs.find((row) => row.tabId === dupA.tabId);
      const rowB = inv.tabs.find((row) => row.tabId === dupB.tabId);
      const rowSpa = inv.tabs.find((row) => row.tabId === spa.tabId);
      verify(rowA && rowB && rowSpa, "Missing redirect/SPA/ref fixture tabs in tabs.");

      const { task } = await client.callToolOk("begin", {});
      const claimA = await client.callToolOk("bind", { op: nextOp("att-claim-a"), source: { kind: "tab", task, tab: rowA.tab } });
      const claimB = await client.callToolOk("bind", { op: nextOp("att-claim-b"), source: { kind: "tab", task, tab: rowB.tab } });
      const claimSpa = await client.callToolOk("bind", { op: nextOp("att-claim-spa"), source: { kind: "tab", task, tab: rowSpa.tab } });

      const snapA = await client.callToolOk("snapshot", { tab: claimA.tab });
      const snapB = await client.callToolOk("snapshot", { tab: claimB.tab });
      assertSnapshotShape(snapA);
      assertSnapshotShape(snapB);
      const btnB = extractRef(snapB, "button", "Record check");

      await client.callToolError("pointer", { op: nextOp("att-xrev"), view: snapB.view, at: ref(extractRef(snapA, "button", "Record check")), gesture: { kind: "click" } });
      await client.callToolError("pointer", { op: nextOp("att-xref"), view: snapA.view, at: ref(btnB), gesture: { kind: "click" } });
      verify((await readPageState(dupA.page)).clickCount === 0 && (await readPageState(dupB.page)).clickCount === 0, "Cross-page rejected click mutated attached tab.");

      const fresh = await client.callToolOk("snapshot", { tab: claimA.tab });
      const btnA = extractRef(fresh, "button", "Record check");
      await client.callToolOk("pointer", { op: nextOp("att-click-a"), view: fresh.view, at: ref(btnA), gesture: { kind: "click" } });
      await client.callToolError("pointer", { op: nextOp("att-stale-a"), view: fresh.view, at: ref(btnA), gesture: { kind: "click" } }, "STALE_REF");
      verify((await readPageState(dupA.page)).clickCount === 1 && (await readPageState(dupB.page)).clickCount === 0, "Duplicate attached tab click count mismatch.");

      // SPA pushState + 302 redirect in attached tab must preserve task/page binding and invalidate old refs.
      const spaSnap1 = await client.callToolOk("snapshot", { tab: claimSpa.tab });
      assertSnapshotShape(spaSnap1);
      const step2Btn = extractRef(spaSnap1, "button", "Advance to Step 2");
      const pingBtn = extractRef(spaSnap1, "button", "Step 1 Ping");

      await client.callToolOk("pointer", { op: nextOp("att-spa-2"), view: spaSnap1.view, at: ref(step2Btn), gesture: { kind: "click" } });
      await client.callToolOk("snapshot", { tab: claimSpa.tab, wait: { kind: "all", conditions: [{ test: "text", value: "SPA Step 2 Ready" }], ms: 5_000 } });
      await client.callToolError("pointer", { op: nextOp("att-spa-stale"), view: spaSnap1.view, at: ref(pingBtn), gesture: { kind: "click" } }, "STALE_REF");

      const spaSnap2 = await client.callToolOk("snapshot", { tab: claimSpa.tab });
      assertSnapshotShape(spaSnap2);
      const redirLink = extractRef(spaSnap2, "link", "Continue to Redirect Target");
      await client.callToolOk("navigate", { op: nextOp("att-follow-redir"), view: spaSnap2.view, to: { kind: "link", target: ref(redirLink), where: "current" } });
      await client.callToolOk("snapshot", { tab: claimSpa.tab, wait: { kind: "all", conditions: [{ test: "text", value: "Redirect Target Ready" }], ms: 5_000 } });

      const spaSnap3 = await client.callToolOk("snapshot", { tab: claimSpa.tab });
      assertSnapshotShape(spaSnap3);
      verify(spaSnap3.url.includes("/redirect-target"), `Attached redirect location mismatch: ${spaSnap3.url}`);
      const finalBtn = extractRef(spaSnap3, "button", "Record check");
      await client.callToolOk("pointer", { op: nextOp("att-redir-click"), view: spaSnap3.view, at: ref(finalBtn), gesture: { kind: "click" } });
      verify((await readPageState(spa.page)).clickCount === 1, "Click on attached tab after redirect failed.");

      // Real pointer click on a normal cross-document link through a 302 redirect to a new document with a cross-site child iframe.
      const beforeClickRedirect = await readPageState(spa.page);
      const hitsBeforeIframe = fixture.getCrossSiteFrameHits();
      const spaSnap4 = await client.callToolOk("snapshot", { tab: claimSpa.tab });
      assertSnapshotShape(spaSnap4);
      const clickRedirLink = extractRef(spaSnap4, "link", "Click to Second Redirect Target");
      await client.callToolOk("pointer", { op: nextOp("att-click-redir"), view: spaSnap4.view, at: ref(clickRedirLink), gesture: { kind: "click" } });
      await client.callToolOk("snapshot", { tab: claimSpa.tab, wait: { kind: "all", conditions: [{ test: "text", value: "Click Redirect Target Ready" }], ms: 5_000 } });
      await client.callToolError(
        "pointer", { op: nextOp("att-click-redir-stale"), view: spaSnap4.view, at: ref(clickRedirLink), gesture: { kind: "click" } },
        "STALE_REF",
      );

      const childFrame = await waitUntil(async () => {
        const frame = spa.page.frames().find((f) => f.url().startsWith(`${fixture.crossSiteBaseUrl}/cross-site-frame`));
        if (!frame) return null;
        const ready = await frame.evaluate(() => Boolean(window.__iframeReady)).catch(() => false);
        return ready ? frame : null;
      }, 8_000, 100, "Cross-site child iframe did not finish loading after pointer click navigation.");
      verify(
        new URL(spa.page.url()).origin !== new URL(childFrame.url()).origin,
        `Expected cross-site child iframe origin to differ from parent (${spa.page.url()} vs ${childFrame.url()}).`,
      );

      const spaSnap5 = await client.callToolOk("snapshot", { tab: claimSpa.tab });
      assertSnapshotShape(spaSnap5);
      verify(
        spaSnap5.url.includes("/click-redirect-target"),
        `Attached click-redirect location mismatch: ${spaSnap5.url}`,
      );
      const afterClickNav = await readPageState(spa.page);
      verify(
        afterClickNav.docToken.length > 0 && afterClickNav.docToken !== beforeClickRedirect.docToken,
        "pointer click on normal cross-document link did not commit a new document.",
      );
      const clickRedirBtn = extractRef(spaSnap5, "button", "Record check");
      await client.callToolOk("pointer", { op: nextOp("att-click-redir-btn"), view: spaSnap5.view, at: ref(clickRedirBtn), gesture: { kind: "click" } });
      const afterClickSideEffect = await readPageState(spa.page);
      verify(
        afterClickSideEffect.clickCount === 1,
        `Click on new document after pointer click 302 redirect did not apply (count=${afterClickSideEffect.clickCount}).`,
      );

      // Re-snapshot after entering the new document and click the unique button inside the cross-site child iframe.
      const spaSnap6 = await client.callToolOk("snapshot", { tab: claimSpa.tab });
      assertSnapshotShape(spaSnap6);
      const iframeBtn = extractRef(spaSnap6, "button", "Cross-site frame action");
      await client.callToolOk("pointer", { op: nextOp("att-cross-site-iframe-click"), view: spaSnap6.view, at: ref(iframeBtn), gesture: { kind: "click" } });

      const iframeState = await childFrame.evaluate(() => ({
        clickCount: window.__iframeClickCount ?? 0,
        status: document.getElementById("frame-state")?.textContent ?? "",
      }));
      verify(
        iframeState.clickCount === 1 && iframeState.status.includes("Cross-site frame clicked: 1"),
        `Click inside cross-site child iframe did not apply (state=${JSON.stringify(iframeState)}).`,
      );
      await waitUntil(
        () => fixture.getCrossSiteFrameHits() === hitsBeforeIframe + 1,
        3_000,
        50,
        `Cross-site child iframe click did not reach fixture server (hits=${fixture.getCrossSiteFrameHits()}, expected=${hitsBeforeIframe + 1}).`,
      );
      const afterIframeParent = await readPageState(spa.page);
      verify(
        afterIframeParent.docToken === afterClickNav.docToken && afterIframeParent.clickCount === 1,
        "Cross-site iframe click disturbed parent document state.",
      );

      await client.callToolOk("end", { task, op: nextOp("att-nav-finish"), action: { kind: "finish" } });
    } finally {
      await dupA.page.close().catch(() => {});
      await dupB.page.close().catch(() => {});
      await spa.page.close().catch(() => {});
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-beforeunload-draft-protection", async () => {
    const guardTab = await openTrackedTab(context, sw, `${fixture.baseUrl}/beforeunload-guard`);
    let pendingDialog = null;
    let onDialog = null;
    try {
      // Establish real sticky user activation via genuine input + click, then register beforeunload.
      await guardTab.page.locator("#draft").fill("unsaved-beforeunload-draft");
      await guardTab.page.locator("#arm-guard").click();
      const armed = await guardTab.page.evaluate(() => ({
        hasBeenActive: Boolean(navigator.userActivation?.hasBeenActive),
        guardArmed: Boolean(window.__guardArmed),
        docToken: window.__docToken ?? "",
        draft: document.getElementById("draft")?.value ?? "",
        href: window.location.href,
      }));
      verify(armed.hasBeenActive, "BeforeUnload test page did not gain user activation after real click.");
      verify(armed.guardArmed, "BeforeUnload listener was not registered after clicking Arm leave guard.");
      verify(armed.draft === "unsaved-beforeunload-draft", `Unexpected draft before navigation: ${armed.draft}`);

      // Move guard tab to background so Aside can claim it without disturbing desk foreground control.
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId);
      const guardRow = await waitUntil(async () => {
        const res = await findAll(client);
        const row = res.tabs.find((item) => item.tabId === guardTab.tabId);
        return row && row.active === false && row.owner === undefined ? row : null;
      }, 6_000, 150, "BeforeUnload guard tab did not become a claimable background tab.");

      let resolveDialogObserved;
      const dialogObserved = new Promise((resolvePromise) => {
        resolveDialogObserved = resolvePromise;
      });
      onDialog = (dialog) => {
        if (!pendingDialog) {
          pendingDialog = dialog;
          resolveDialogObserved(dialog);
        } else {
          void dialog.dismiss().catch(() => {});
        }
      };
      guardTab.page.on("dialog", onDialog);

      const { task } = await client.callToolOk("begin", {});
      const claimed = await client.callToolOk("bind", { op: nextOp("bu-claim"), source: { kind: "tab", task, tab: guardRow.tab } });
      const sibling = await client.callToolOk("bind", { op: nextOp("bu-sibling"), source: { kind: "new", task, url: `${fixture.baseUrl}/temp-scratch`, keep: "temporary" } });
      const snap = await client.callToolOk("snapshot", { tab: claimed.tab });
      assertSnapshotShape(snap);
      verify(hasText(snap, "Aside BeforeUnload Draft Guard"), "Snapshot did not capture beforeunload guard page.");

      // Dispatch the real navigation, but keep its reply behind the user's decision.
      const url = `${fixture.baseUrl}/redirect-target`;
      await sw.evaluate(({ tabId, url }) => {
        const update = chrome.tabs.update;
        const gate = globalThis.__asideLeaveGate = { dispatched: 0, opened: false, closed: false };
        const decision = new Promise(resolve => { gate.release = resolve; });
        const observe = (source, method, params) => {
          if (source.tabId !== tabId) return;
          if (method === "Page.javascriptDialogOpening" && params.type === "beforeunload") gate.opened = true;
          if (method === "Page.javascriptDialogClosed") gate.closed = true;
        };
        chrome.debugger.onEvent.addListener(observe);
        chrome.tabs.update = (...args) => {
          const reply = update.apply(chrome.tabs, args);
          if (args[0] !== tabId || args[1]?.url !== url) return reply;
          gate.dispatched++;
          return reply.finally(() => decision);
        };
        gate.restore = () => {
          gate.release();
          chrome.tabs.update = update;
          chrome.debugger.onEvent.removeListener(observe);
          delete globalThis.__asideLeaveGate;
        };
      }, { tabId: guardTab.tabId, url });

      const started = Date.now();
      await client.callToolError(
        "navigate", { op: nextOp("bu-nav"), view: snap.view, to: { kind: "url", url: url } },
        "DIALOG_PENDING",
        5_000,
      );
      const elapsed = Date.now() - started;

      const observedDialog = await Promise.race([
        dialogObserved,
        sleep(3_000).then(() => null),
      ]);
      verify(observedDialog !== null, "Expected a real browser beforeunload dialog when navigate returned DIALOG_PENDING.");
      verify(
        observedDialog.type() === "beforeunload",
        `Expected real browser dialog type "beforeunload", got "${observedDialog.type()}".`,
      );

      const other = await client.callToolOk("snapshot", { tab: sibling.tab }, 5_000);
      verify(hasText(other, "Temporary Scratch Page"), "Sibling page unavailable while the dialog was pending.");
      verify(await sw.evaluate(() => {
        const gate = globalThis.__asideLeaveGate;
        return gate.dispatched === 1 && gate.opened && !gate.closed;
      }), "Expected one real navigation with the dialog still awaiting the user's decision.");

      // Only the independent observer chooses Stay on page.
      await observedDialog.dismiss();
      pendingDialog = null;
      await sw.evaluate(() => globalThis.__asideLeaveGate.release());

      await waitUntil(() => sw.evaluate(() => globalThis.__asideLeaveGate.closed),
        3_000, 50, "Chrome did not report the observer's dismissal.");
      const afterDismiss = await guardTab.page.evaluate(() => ({
        docToken: window.__docToken ?? "",
        draft: document.getElementById("draft")?.value ?? "",
        href: window.location.href,
        beforeUnloadFired: window.__beforeUnloadFired ?? 0,
      }));
      verify(afterDismiss.beforeUnloadFired === 1, "Expected exactly one beforeunload event during navigate.");
      verify(afterDismiss.docToken === armed.docToken, "Page navigated or reloaded despite beforeunload protection.");
      verify(
        afterDismiss.href === armed.href,
        `Page URL changed after dismissing beforeunload dialog: ${afterDismiss.href}`,
      );
      verify(
        afterDismiss.draft === "unsaved-beforeunload-draft",
        `Unsaved draft was lost after dismissing beforeunload dialog: ${afterDismiss.draft}`,
      );

      const finished = await client.callToolOk("end", { task, op: nextOp("bu-finish"), action: { kind: "finish" } });
      verify(Array.isArray(finished.pages), "end after beforeunload protection did not return pages array.");
      verify(finished.pages.some(p => p.item === claimed.item && p.retained && p.detached),
        "end did not return the original page with control released.");
      verify(finished.pages.some(p => p.item === sibling.item && p.detached && !p.retained),
        "end did not close the temporary sibling.");

      const afterFinishInfo = await getTabInfo(sw, guardTab.tabId);
      verify(afterFinishInfo.exists, "BeforeUnload guard tab was closed during end.");
      const afterFinish = await readPageState(guardTab.page);
      verify(
        afterFinish.href === armed.href && afterFinish.docToken === armed.docToken && afterFinish.draft === armed.draft,
        "BeforeUnload guard page or draft changed during end.",
      );
      return `DIALOG_PENDING in ${elapsed}ms, sibling readable before Stay, original draft retained, both detached`;
    } finally {
      if (pendingDialog) {
        const dispatched = await sw.evaluate(() => globalThis.__asideLeaveGate?.dispatched).catch(() => null);
        console.log(`Pending at cleanup: dialog=${pendingDialog.type()}, real tabs.update calls=${dispatched}`);
        await pendingDialog.dismiss().catch(() => {});
        pendingDialog = null;
      }
      if (onDialog) {
        guardTab.page.off("dialog", onDialog);
      }
      await sw.evaluate(() => globalThis.__asideLeaveGate?.restore()).catch(() => {});
      await guardTab.page.evaluate(() => window.__disarmGuard?.()).catch(() => {});
      await guardTab.page.close().catch(() => {});
      await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), deskTabId).catch(() => {});
    }
  })) && passed;

  passed = (await runCase("attached-explicit-isolation", async () => {
    const signedIn = await openTrackedTab(context, sw, fixture.baseUrl + "/login", { activateDeskId: deskTabId });
    await signedIn.page.close();
    const tabsBefore = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
    const { task } = await client.callToolOk("begin", { mode: "isolated" });
    const opened = await client.callToolOk("bind", { op: nextOp("att-iso-open"), source: { kind: "new", task, url: `${fixture.baseUrl}/portal` } });
    const browserPids = listDescendantProcesses(client.pid).filter(isBrowserProcess).map((proc) => proc.pid);
    for (const pid of browserPids) tracker.trackPid(pid);

    const tabsDuring = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
    verify(tabsDuring === tabsBefore, `Explicit isolated mode opened a tab in attached Chrome (${tabsBefore} -> ${tabsDuring}).`);

    const snap = await client.callToolOk("snapshot", { tab: opened.tab });
    assertSnapshotShape(snap);
    verify(hasText(snap, "Signed Out - Login Required"), "Isolated mode unexpectedly inherited attached Chrome login cookies.");

    await client.callToolOk("end", { task, op: nextOp("att-iso-finish"), action: { kind: "finish" } });
    if (browserPids.length > 0) {
      verify(await waitForPidsExit(browserPids, 6_000), "Isolated Chromium lingered after end while attached.");
    }
    verify((await getTabInfo(sw, deskTabId)).active === true, "Attached desk tab was disturbed by explicit isolated task.");
  })) && passed;

  if (!core) passed = (await runScenarios(scenarios)) && passed;
  await client.close();
  return passed;
}

async function runDoctor({ attached, all }) {
  const requireAttached = attached || all;
  const pw = resolvePlaywright();
  let descriptor;
  try { descriptor = catalog().tools.length + " verified definitions"; } catch (error) { console.error(error.message); }
  const checks = [
    ["v4-catalog", Boolean(descriptor), descriptor ?? "missing or incompatible dist/tools.json"],
    ["node", true, process.version],
    ["cli-build", existsSync(cliPath), existsSync(cliPath) ? "dist/cli.js" : "missing dist/cli.js (run pnpm build)"],
    ["extension", existsSync(extensionManifestPath), existsSync(extensionManifestPath) ? "extension/manifest.json" : "missing extension/manifest.json"],
    ["playwright", pw !== null, pw ? pw.name : "not installed in repository node_modules"],
    ["extension-runtime", ["clientSession.js", "ownedTab.js", "tabRegistry.js"].every(name =>
      existsSync(join(extensionDir, "playwright", name))), "generated extension/playwright modules"],
    [
      "chromium-env",
      isExecutable(chromiumExecutable),
      chromiumExecutable
        ? (isExecutable(chromiumExecutable) ? "executable via ASIDE_CHROMIUM_EXECUTABLE" : "ASIDE_CHROMIUM_EXECUTABLE is not executable")
        : "unset ASIDE_CHROMIUM_EXECUTABLE",
    ],
  ];

  let ok = true;
  for (const [label, ready, detail] of checks) {
    const required = label === "v4-catalog" || label === "node" || label === "cli-build" || (requireAttached && (label === "extension" || label === "extension-runtime" || label === "playwright" || label === "chromium-env"));
    const status = ready ? "ok" : (required ? "MISSING" : "optional");
    console.log(`${status} ${label}: ${detail}`);
    if (required && !ready) ok = false;
  }
  if (!ok) return false;
  const tracker = new CleanupTracker();
  try {
    if (windows) checkNativeBuild(cliPath, chromiumExecutable);
    verifyResponseChecks();
    const client = new McpClient(makeTempRoot(tracker), tracker);
    const init = await client.initialize();
    assert.equal(init.instructions, catalog().instructions);
    assert.deepEqual(await client.listTools(), catalog().tools);
    verify(listDescendantProcesses(process.pid).some(p => p.pid === client.pid), "Observer missed stdio child");
    assert.deepEqual(listDescendantProcesses(client.pid).filter(isBrowserProcess), []);
    console.log("ok stdio: v4 discovery pid=" + client.pid);
  } catch (error) {
    console.error("FAIL stdio: " + error.message);
    ok = false;
  } finally {
    const { lingeringPids } = await tracker.cleanup();
    console.log("doctor cleanup lingering=" + lingeringPids.length);
    if (lingeringPids.length) ok = false;
  }
  return ok;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const doctor = args.has("--doctor");
  const watch = args.has("--watch");
  const rollout = args.has("--rollout");
  const benchmark = args.has("--benchmark") || args.has("--benchmark-smoke");
  const core = args.has("--attached-core");
  const extra = args.has("--attached-extra");
  const journeys = args.has("--journeys") || selectedCase?.startsWith("journey-");
  const attached = core || extra || args.has("--attached") || watch || selectedCase?.startsWith("attached-");
  const all = args.has("--all");
  const parity = args.has("--parity") || selectedCase?.startsWith("parity-");
  const screenshots = args.has("--screenshots") || selectedCase === "screenshots-attached";
  const headed = args.has("--headed") || watch;
  const runDefault = all || (!attached && !rollout && !benchmark && !parity && !journeys && !screenshots);
  const runAttached = all || attached;

  if (doctor) {
    process.exit(await runDoctor({ attached: attached || rollout || benchmark || parity || journeys || screenshots, all }) ? 0 : 1);
  }

  if (!existsSync(cliPath)) {
    console.error("Aside build output dist/cli.js is missing. Run pnpm build first, or run with --doctor.");
    process.exit(1);
  }

  const tracker = new CleanupTracker();
  process.env.TMPDIR = makeTempRoot(tracker);
  if (windows) process.env.TMP = process.env.TEMP = process.env.TMPDIR;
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
    if (windows && (headed || screenshots)) await desktopEvents(tracker, waitUntil);
    console.log(`fixture pid=${process.pid} loopback port=${fixture.port}`);

    const harness = () => ({
      McpClient, tracker, scratch: makeTempRoot(tracker), fixture, extractRef,
      chromiumExecutable, repoRoot, cliPath, setupProfile, launchProfile,
      pairViaPopup, openTrackedTab, findAll, nextOp, headed, listDescendantProcesses,
      isBrowserProcess, waitForPidsExit, waitUntil, sleep,
    });
    async function standalone(fn) {
      try { return await fn(); }
      finally {
        if (windows) {
          for (const client of tracker.clients) await client.close();
          await tracker.closeWindowsContexts();
        }
      }
    }
    if (parity) {
      const { runParity } = await import("./parity.mjs");
      for (const mode of ["catalog", "upstream", "isolated", "attached", "popup", "context-stop", "indexed-close"]) {
        ok = (await runCase("parity-" + mode, () => standalone(() => runParity(harness(), mode)))) && ok;
      }
    }
    if (journeys) {
      const { runJourney } = await import("./journeys.mjs");
      for (const mode of ["ssh", "h5", "h5-samples"]) {
        ok = (await runCase("journey-" + mode, () => standalone(() => runJourney(harness(), mode)))) && ok;
      }
    }
    if (benchmark) {
      const perf = await import("./rollout.mjs");
      ok = (await runCase("benchmark-three-pages", () => perf.benchmark({
        fixture, tracker, scratch: makeTempRoot(tracker), cliPath, extensionDir, McpClient, verify,
        setupProfile, launchProfile, pairViaPopup, openTrackedTab,
      }, args.has("--benchmark-smoke")))) && ok;
    }
    if (rollout) {
      const { runRollout } = await import("./rollout.mjs");
      const scratch = makeTempRoot(tracker);
      const asideHome = makeAsideHome(scratch, "home");
      ok = await runCase("generation-upgrade-worker-restart-and-rollback", () => runRollout({
        fixture, tracker, scratch, asideHome, cliPath, extensionDir, McpClient,
        setupProfile, launchProfile, pairViaPopup, capturePanel, openTrackedTab, readPageState, getTabInfo,
        getGroupInfo, nextOp, verify, waitUntil, extractRef, headed,
      })) && ok;
    }
    if (screenshots) {
      const { runScreenshots } = await import("./screenshots.mjs");
      ok = (await runCase("screenshots-attached", () => runScreenshots({
        fixture, tracker, scratch: makeTempRoot(tracker), McpClient,
        setupProfile, launchProfile, pairViaPopup, waitUntil, sleep,
      }))) && ok;
    }
    if (runDefault) {
      ok = (await runDefaultSuite(tracker, fixture)) && ok;
    }
    if (runAttached) {
      ok = (await standalone(() => runAttachedSuite(tracker, fixture, { headed, watch: watch && !all, core, extra }))) && ok;
    }
    if (watch && all) {
      ok = (await runAttachedSuite(tracker, fixture, { headed, watch })) && ok;
    }
  } catch (error) {
    const detail = String(error?.message ?? error).replaceAll(repoRoot, "<repo>").replace(/\/Users\/[^/]+\//g, "<home>/");
    console.error(`FAIL setup: ${detail}`);
    ok = false;
  } finally {
    const { trackedPidCount, lingeringPids } = await tracker.cleanup();
    if (lingeringPids.length > 0) {
      console.error(`FAIL cleanup: lingering PIDs ${lingeringPids.join(", ")}`);
      ok = false;
    } else {
      console.log(`cleanup ok (tracked_pids=${trackedPidCount}, lingering=0) pids=${[...tracker.pids].join(",")}`);
    }
  }

  if (!matched) {
    console.error("FAIL no matching scenario was executed");
    ok = false;
  }
  process.exit(ok ? 0 : 1);
}

if (windows) {
  const observerDir = mkdtempSync(join(tempBase, "aside-observer-"));
  process.once("exit", () => rmSync(observerDir, { recursive: true, force: true, maxRetries: 4 }));
  compileObserver(observerDir);
}
await main();
