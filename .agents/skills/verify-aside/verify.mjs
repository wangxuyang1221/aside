#!/usr/bin/env node

import assert from "node:assert/strict";
import { caseDiagnostic } from "./ci/matrix.mjs";
import { catalog, checkDiscovery, checkResponse, verifyResponseChecks, verifyStdio, rejectLegacy } from "./contract.mjs";
import { grantFixture, runReliability, sentinel, gatePage } from "./reliability.mjs";
import { parityPage } from "./parity.mjs";
import { runScenarios, favoritesList, videoFixture } from "./attached.mjs";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

export async function startFixtureServer() {
  let port = 0;
  let crossSiteFrameHits = 0;
  let confirmations = 0;
  let heldResponse, video, gateHits = 0;
  const gestures = [];
  const staticRoutes = new Map([
    ["/desk", () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Aside Desk</title></head><body><h1>Aside Desk</h1><input aria-label="Desk note" value="desk"></body></html>`],
    ["/parity", () => parityPage],
    ["/grant", () => grantFixture],
    ["/gates", () => gatePage],
    ["/append", () => '<!doctype html><title>Append</title><script>document.title += location.search.slice(1)</script>'],
    ["/direct", () => `<!doctype html><title>Direct input</title>
      <style>input{display:block;width:240px;height:40px;background:white}</style>
      <form><input id="password" type="password" aria-label="Password">
        <input id="otp" autocomplete="one-time-code" aria-label="Code">
        <input id="card" autocomplete="cc-number" aria-label="Payment">
        <button>Continue</button></form><output>Waiting</output>
      <script>
        window.submissions = 0;
        document.querySelector("form").onsubmit = event => {
          event.preventDefault();
          document.querySelector("output").textContent = "Accepted " + ++submissions;
        };
      </script>`],
    ["/direct-portal", () => `<!doctype html><h1>Dispatch</h1>
      <script>window.documentToken=crypto.randomUUID()</script>
      <iframe src="/direct-outer" width="600" height="450"></iframe><iframe></iframe>`],
    ["/direct-outer", () => '<iframe src="/direct" width="500" height="380"></iframe>'],
    ["/pointermove", () => "ok"],
    ["/pointerdown", () => "ok"],
    ["/click", () => "ok"],
    ["/frame-board", () => `<!doctype html><title>Frame board</title>
      <h1>Dispatch</h1><script>window.documentToken=crypto.randomUUID()</script>
      ${Array.from({ length: 250 }, (_, i) => "<button>Action " + i + "</button>").join("")}
      <p>${"界🌿".repeat(350)}</p>
      ${"<iframe></iframe>".repeat(8)}
      <iframe src="/frame-outer"></iframe>
      <iframe src="http://localhost:${port}/unavailable"></iframe>`],
    ["/frame-outer", () => '<iframe src="/frame-inner"></iframe>'],
    ["/frame-inner", () => '<button>Nested action</button>'],
    ["/unavailable", () => `<!doctype html><body><script>
      // Cross-origin alone need not defeat a debugger. Make this DOM probe fail deterministically.
      Object.defineProperty(document.body, "textContent", { get() { throw Error("Unavailable"); } });
    </script>`],
    ["/late-frames", () => '<!doctype html><h1>Dispatch</h1>' +
      Array.from({ length: 10 }, (_, i) => '<iframe src="/late-child#' + i + '"></iframe>').join("")],
    ["/late-child", () => `<!doctype html><body><script>
      // Mount after the initial accessibility snapshot, as the frame content probe runs.
      Object.defineProperty(document.body, "textContent", { configurable: true, get() {
        delete document.body.textContent;
        const button = document.createElement("button");
        button.textContent = "Late action " + location.hash.slice(1);
        document.body.append(button);
        return button.textContent;
      } });
    </script>`],
    ["/pages", () => "<title>Pagination</title>" + Array.from({ length: 1800 }, (_, n) => "<button>Row " + n + "</button>").join("")],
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

    if (video && pathname === "/recording.webm") {
      res.writeHead(200, { "Content-Type": "video/webm", "Content-Length": video.length, "Cache-Control": "no-store" });
      res.end(video);
      return;
    }
    if (pathname === "/sample.txt") {
      res.writeHead(200, { "Content-Disposition": "attachment; filename=sample.txt", "Content-Type": "text/plain" });
      res.end("Aside synthetic file");
      return;
    }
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
    if (pathname === "/parity-gate") gateHits++;
    if (["/pointermove", "/pointerdown", "/click"].includes(pathname)) gestures.push(pathname);
    if (heldResponse?.path === pathname) {
      heldResponse.queue.push(() => res.end(builder()));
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
    setRecording(bytes) { video = bytes; },
    gateHits: () => gateHits,
    gestures: () => gestures.slice(),
    holdResponse(path) {
      assert.ok(!heldResponse, "A response gate is already active");
      const held = heldResponse = { path, queue: [] };
      return {
        pending: () => held.queue.length > 0,
        resume() {
          if (heldResponse !== held) return;
          heldResponse = undefined;
          for (const send of held.queue.splice(0)) send();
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

function cleanEnvironment() {
  const env = { ...process.env };
  for (const name of ["ASIDE_ENABLE", "ASIDE_PRESET", "ASIDE_SETTINGS", "ASIDE_TRUSTED_HOST", "ASIDE_POLICY_FD"])
    delete env[name];
  return env;
}

class McpClient {
  constructor(asideHome, tracker, cli = cliPath, { cwd = repoRoot, args = ["mcp"], trace = false, root, policy, policyBytes, leaveOpen, env: overrides, markers = [] } = {}) {
    this.isAside = cli === cliPath || (windows && args[0] === "mcp");
    this.trace = trace;
    this.root = root;
    this.rootRequests = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderrChunks = [];
    this.closed = false;
    this.exitInfo = "";

    const env = { ...cleanEnvironment(), ...overrides, ASIDE_HOME: stateHome(asideHome), TMPDIR: asideHome };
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

  async initialize(protocolVersion = this.isAside ? "2025-11-25" : "2024-11-05") {
    const res = await this.request("initialize", {
      protocolVersion,
      capabilities: this.root ? { roots: {} } : {},
      clientInfo: { name: "aside-verifier", version: "0.6.0-alpha" },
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
    if (this.isAside) checkResponse(name, JSON.parse(JSON.stringify(args)), result, this.version);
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
        readdirSync(client.home).some(name => /^aside-v\d+-(page|task)-/.test(name)));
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
    cursor = page.more;
    verify(!cursor || pages.length < 50, "Pagination did not terminate.");
  } while (cursor);
  const tabs = pages.flatMap(page => page.tabs);
  assert.equal(tabs.length, pages[0].counts.matched);
  const windows = pages.flatMap(page => page.windows);
  const groups = pages.flatMap(page => page.groups);
  const current = pages.filter(page => page.current);
  assert.ok(current.length <= 1);
  if (current.length) assert.ok(current[0].tabs.some(row => row.tab === current[0].current && row.active));
  return { ...pages[0], tabs, pages, windows, groups, current: current[0]?.current, more: undefined };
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
export function diagnosticText(error) {
  return String(error?.message ?? error).replaceAll(repoRoot, "<repo>")
    .replace(/(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/)[^\\/\r\n"']+/gi, "<home>");
}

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
      diagnosticText(error);
    console.error(`DIAG ${JSON.stringify(caseDiagnostic(error))}\nFAIL ${name} (${elapsed}ms): ${detail}`);
    return false;
  }
}

async function runDefaultSuite(tracker, fixture) {
  const scratch = makeTempRoot(tracker);
  const home = makeAsideHome(scratch, "stdio");
  const h = { tracker, fixture, home, scratch, makeAsideHome, extractRef, nextOp, waitUntil, sleep, McpClient, cliPath,
    runCase, listDescendantProcesses, isBrowserProcess, waitForPidsExit, resolvePlaywright, chromiumExecutable };
  let passed = await runCase("stdio-tools-and-legacy-reject", () => verifyStdio(h));
  if (windows && (process.argv.includes("--all") || selectedCase === "windows-setup-guard")) {
    if (selectedCase) return runCase(selectedCase, () => checkSetupRejection(cliPath, scratch));
    checkSetupRejection(cliPath, scratch);
  }
  return (await runReliability(h)) && passed;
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

async function pairViaPopup(context, extId, expectedCode, client, deskTabId, sw, v = 6, excludeProfile) {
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
      const rows = v !== 3 ? (await findAll(client)).tabs : (await client.callToolOk("aside_find", { v })).rows;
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
      const raw = v !== 3 ? await client.callToolRaw("tabs") : await client.callToolRaw("aside_find", { v });
      if (raw.isError) return null;
      const data = JSON.parse(raw.content[0].text);
      const rows = v !== 3 ? data.tabs : data.rows;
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
  const client = new McpClient(asideHome, tracker);
  await checkDiscovery(client, await client.initialize());
  if (!selectedCase || selectedCase === "attached-complete-discovery") {
    const { protocol } = await client.callToolOk("status");
    await checkWire(hostManifest, pairingCode, tracker, waitUntil, protocol);
  }
  const profile = await launchProfile(tracker, fixture, { userDataDir, asideHome, headed });
  const { sw, extId, context, deskTabId, deskWindowId } = profile;
  verify(hostManifest.allowed_origins.length === 1 && hostManifest.allowed_origins[0] === "chrome-extension://" + extId + "/",
    "Host registration is not restricted to this extension.");
  // Before one-time pairing, unpaired Chrome tabs must not be exposed.
  const prePairRaw = await client.callToolRaw("tabs");
  if (!prePairRaw.isError) assert.deepEqual(prePairRaw.structuredContent.tabs, []);

  // One-time pairing via popup.html, comparing verification code and clicking 'Pair this Chrome profile'.
  const initialReady = await pairViaPopup(context, extId, pairingCode, client, deskTabId, sw);

  const profileId = initialReady.deskRow.profile;
  verify(typeof profileId === "string" && profileId.length > 0, "Paired profile row did not report a profile ID.");

  // Rejected legacy calls must not touch attached Chrome.
  const tabsBeforeLegacy = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
  await rejectLegacy(client, "aside_open", { url: fixture.baseUrl + "/isolated" });
  const tabsAfterLegacy = await sw.evaluate(async () => (await chrome.tabs.query({})).length);
  verify(tabsAfterLegacy === tabsBeforeLegacy, "Rejected legacy aside_open opened a tab in attached Chrome.");

  const scenarios = {
    ...profile, headed, profileId, listDescendantProcesses, fixture, tracker, asideHome, scratch, watch,
    launchProfile, setupProfile, pairViaPopup, capturePanel, McpClient, secondProfileDir: join(scratch, "chrome-peer"),
    runCase, verify, sleep, waitUntil, findAll, nextOp, extractRef, getTabInfo, getGroupInfo,
    getWindowInfo, openTrackedTab, readPageState,
  };
  try { return await runScenarios({ ...scenarios, client, core, extra }); }
  finally { await client.close(); }
}

async function runDoctor({ attached, all }) {
  const requireAttached = attached || all;
  const pw = resolvePlaywright();
  let descriptor;
  try { descriptor = catalog().tools.length + " verified definitions"; } catch (error) { console.error(error.message); }
  const checks = [
    ["aside-catalog", Boolean(descriptor), descriptor ?? "invalid verifier definitions"],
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
    const required = label === "aside-catalog" || label === "node" || label === "cli-build" || (requireAttached && (label === "extension" || label === "extension-runtime" || label === "playwright" || label === "chromium-env"));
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
    await checkDiscovery(client, init);
    verify(listDescendantProcesses(process.pid).some(p => p.pid === client.pid), "Observer missed stdio child");
    assert.deepEqual(listDescendantProcesses(client.pid).filter(isBrowserProcess), []);
    console.log("ok stdio: 0.6.0-alpha discovery pid=" + client.pid);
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
      McpClient, tracker, scratch: makeTempRoot(tracker), fixture, extractRef, makeAsideHome,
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
      const { runParity, parityModes } = await import("./parity.mjs");
      for (const mode of parityModes) {
        ok = (await runCase("parity-" + mode, () => standalone(() => runParity(harness(), mode)))) && ok;
      }
    }
    if (journeys) {
      const { runJourney, journeyModes } = await import("./journeys.mjs");
      for (const mode of journeyModes) {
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
    const detail = diagnosticText(error);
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

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (windows) {
    const observerDir = mkdtempSync(join(tempBase, "aside-observer-"));
    process.once("exit", () => rmSync(observerDir, { recursive: true, force: true, maxRetries: 4 }));
    compileObserver(observerDir);
  }
  await main();
}
