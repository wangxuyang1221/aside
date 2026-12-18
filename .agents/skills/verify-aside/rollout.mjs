import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { windows, windowsTree } from "./windows.mjs";
import { windowsRollout, previousBuild } from "./windows-rollout.mjs";
import { spawnSync } from "node:child_process";

// Rebuild just the baseline runtime in /tmp using already installed dependencies.
// A shallow source distribution can instead supply a separate built 0.4.0 tree.
function baseline(h) {
  if (process.env.ASIDE_V3_ROOT) {
    h.verify(isAbsolute(process.env.ASIDE_V3_ROOT), "ASIDE_V3_ROOT must be absolute.");
    return process.env.ASIDE_V3_ROOT;
  }
  const root = resolve(h.cliPath, "../..");
  const out = join(h.scratch, "v3");
  mkdirSync(out, { mode: 0o700 });
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { cwd: out, timeout: 30_000, ...options });
    h.verify(result.status === 0, "Cannot prepare bf8547d with " + command +
      ". Check local git history and dependencies or supply ASIDE_V3_ROOT.");
    return result.stdout;
  };
  const archive = run("git", ["archive", "bf8547d9a40807cc186c1205d856e1794c172d95",
    "src", "extension", "extension-src", "scripts", "package.json", "tsconfig.json", "tsconfig.extension.json"], { cwd: root });
  run("tar", ["-xf", "-"], { input: archive });
  symlinkSync(join(root, "node_modules"), join(out, "node_modules"), "dir");
  run(process.execPath, ["node_modules/typescript/bin/tsc"]);
  run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.extension.json"]);
  run(process.execPath, ["scripts/build-extension.mjs"]);
  run(process.execPath, ["scripts/build-tool-catalog.mjs"]);
  return out;
}

// Keep one Chrome process, profile, tab and group alive across both cutovers.
// Swap only temporary unpacked copies. Never touch an installed extension.
export async function runRollout(h) {
  if (windows) return windowsRollout(h);
  const { scratch, asideHome, setupProfile, launchProfile, cliPath, extensionDir, fixture,
    tracker, McpClient, verify, waitUntil, nextOp } = h;
  const v3 = baseline(h);
  const oldCli = join(v3, "dist", "cli.js");
  const oldExt = join(v3, "extension");
  assert.equal(JSON.parse(readFileSync(join(oldExt, "manifest.json"))).version, "0.4.0");
  const extension = join(scratch, "unpacked");
  const userDataDir = join(scratch, "profile");
  cpSync(oldExt, extension, { recursive: true });
  const initial = setupProfile(userDataDir, asideHome, oldCli);
  const instance = await launchProfile(tracker, fixture, { userDataDir, asideHome, extension, headed: h.headed });
  const { context, extId, deskTabId } = instance;
  let { sw } = instance;
  // Command-line unpacked extensions can start with developer mode off but
  // Chrome disables them at reload. Enable it in the disposable profile only.
  const settings = await context.newPage();
  await settings.goto("chrome://extensions/");
  const toggle = settings.locator("#devMode");
  if (await toggle.getAttribute("aria-pressed", { timeout: 5000 }) !== "true" &&
      await toggle.getAttribute("aria-checked") !== "true") await toggle.click({ timeout: 5000 });
  await settings.close();
  async function reload(source, hold) {
    if (source) {
      rmSync(extension, { recursive: true, force: true });
      cpSync(source, extension, { recursive: true });
      if (hold) {
        // Interrupt the real exchange at the Native Messaging boundary. Never
        // inspect or log the grant. A reload discards the withheld message.
        const worker = join(extension, "worker.js");
        const hook = `
          const connect = chrome.runtime.connectNative.bind(chrome.runtime);
          chrome.runtime.connectNative = (...args) => {
            const port = connect(...args);
            const hold = message => {
              if (message?.control !== ${JSON.stringify(hold)}) return false;
              globalThis.__exchangeHeld = message.control;
              return true;
            };
            const listen = port.onMessage.addListener.bind(port.onMessage);
            port.onMessage.addListener = callback => listen(message => {
              if (!hold(message)) callback(message);
            });
            const send = port.postMessage.bind(port);
            port.postMessage = message => { if (!hold(message)) send(message); };
            return port;
          };`;
        writeFileSync(join(extension, "exchange-probe.js"), hook);
        writeFileSync(worker, 'import "./exchange-probe.js";\n' + readFileSync(worker, "utf8"));
      }
    }
    // MV3 worker restarts can reuse the Playwright Worker. Check the actual
    // JavaScript realm and stable extension ID, not the number of events.
    await sw.evaluate(() => {
      globalThis.__retiredTestRealm = true;
      setTimeout(() => chrome.runtime.reload(), 10);
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    const popup = await context.newPage();
    await waitUntil(async () => {
      await popup.goto("chrome-extension://" + extId + "/popup.html", { timeout: 2000 });
      return true;
    }, 6_000, 200, "Reloaded extension panel unavailable.");
    sw = await waitUntil(async () => {
      const worker = context.serviceWorkers().find(w => w.url().startsWith("chrome-extension://" + extId + "/"));
      if (!worker) return;
      const fresh = await Promise.race([
        worker.evaluate(() => !globalThis.__retiredTestRealm),
        new Promise(resolve => setTimeout(() => resolve(false), 500)),
      ]);
      return fresh && worker;
    }, 15_000, 100, "No fresh service worker realm after reload.");
    await popup.close();
    assert.equal(await sw.evaluate(() => chrome.runtime.id), extId);
    console.log("worker restarted version=" + await sw.evaluate(() => chrome.runtime.getManifest().version));
  }

  const connect = async cli => {
    const client = new McpClient(asideHome, tracker, cli);
    await client.initialize();
    return client;
  };
  const pair = (client, code) => h.pairViaPopup(context, extId, code, client, deskTabId, sw, 3);
  const old = await connect(oldCli);
  const ready = await pair(old, initial.pairingCode);
  const profile = ready.deskRow.profile;
  const tab = await h.openTrackedTab(context, sw, fixture.baseUrl + "/issue", { activateDeskId: deskTabId });
  await tab.page.locator("#draft").fill("preserved-across-cutover");
  const state = await h.readPageState(tab.page);
  const gid = await sw.evaluate(async id => {
    const groupId = await chrome.tabs.group({ tabIds: [id] });
    await chrome.tabGroups.update(groupId, { title: "Cutover", color: "cyan" });
    return groupId;
  }, tab.tabId);
  const group = await h.getGroupInfo(sw, gid);
  const find = c => c.callToolOk("tabs");
  const legacy = c => c.callToolOk("aside_find", { v: 3 });
  const row = async c => (await find(c)).tabs.find(r => r.tabId === tab.tabId && r.profile === profile);
  const bind = async c => {
    const candidate = (await row(c)).tab;
    const lease = await c.callToolOk("bind", { source: { kind: "tab", tab: candidate }, op: nextOp() });
    assert.equal(lease.tabId, tab.tabId);
    const snapshot = await c.callToolOk("snapshot", { tab: lease.tab });
    const at = { by: "ref", value: h.extractRef(snapshot, "button", "Record check") };
    return { ...lease, args: { view: snapshot.view, at, gesture: { kind: "click" }, op: nextOp() } };
  };
  const bindLegacy = async c => {
    const candidate = (await legacy(c)).rows.find(r => r.tabId === tab.tabId && r.profile === profile).candidate;
    const { task } = await c.callToolOk("aside_begin", { v: 3 });
    const lease = await c.callToolOk("aside_claim", { task, candidate, op: nextOp() });
    assert.equal(lease.tabId, tab.tabId);
    const { page } = lease;
    const snapshot = await c.callToolOk("browser_snapshot", { page });
    const target = h.extractRef(snapshot.snapshot, "button", "Record check");
    return { task, args: { page, revision: snapshot.revision, target, op: nextOp() } };
  };
  const rejectLegacy = async (c, args) => {
    const response = await c.request("tools/call", { name: "browser_click", arguments: args });
    assert.ok(response.error || response.result?.isError && response.result.structuredContent?.code === "UPGRADE_REQUIRED",
      "Legacy client signature was not explicitly rejected");
  };
  assert.equal((await old.listTools()).length, 41);
  const before = await bindLegacy(old);
  await old.callToolOk("aside_finish", { task: before.task, op: nextOp() });
  const preference = spawnSync(process.execPath, [oldCli, "default", profile], {
    env: { ...process.env, ASIDE_HOME: asideHome }, timeout: 10_000,
  });
  assert.equal(preference.status, 0);
  const pause = await context.newPage();
  await pause.goto("chrome-extension://" + extId + "/popup.html");
  await pause.getByRole("switch", { checked: true }).click({ timeout: 5000 });
  await pause.getByRole("switch", { checked: false }).waitFor({ timeout: 5000 });
  await pause.close();
  const current = await connect(cliPath);
  assert.equal((await current.listTools()).length, 20);
  const mismatch = await find(current);
  verify(!mismatch.tabs.length && mismatch.coverage.some(p => p.profile === profile && p.reason === "UPGRADE_REQUIRED"),
    "v4 CLI did not explicitly reject the old host.");
  await reload(extensionDir);
  const upgradePanel = await context.newPage();
  await upgradePanel.goto("chrome-extension://" + extId + "/popup.html");
  await upgradePanel.getByText(/update the native host/i).first().waitFor({ timeout: 15000 });
  assert.equal(await upgradePanel.getByRole("switch").count(), 0);
  assert.equal(await upgradePanel.getByRole("button", { name: "Pair this Chrome profile" }).count(), 0);
  await h.capturePanel(upgradePanel, "upgrade-required");
  await upgradePanel.close();
  const replacement = setupProfile(userDataDir, asideHome);
  assert.deepEqual(replacement.hostManifest, initial.hostManifest);
  for (const hold of ["stage", "confirm"]) {
    await reload(extensionDir, hold);
    await waitUntil(() => sw.evaluate(control => globalThis.__exchangeHeld === control, hold),
      6000, 100, "Worker never reached the " + hold + " exchange boundary.");
    assert.deepEqual((await find(current)).tabs, [], "Unconfirmed migration exposed tabs");
    console.log("interrupted exchange at " + hold + ", visible tabs=0");
  }
  await reload(extensionDir);
  await waitUntil(async () => {
    const inventory = await find(current);
    return !inventory.tabs.length && inventory.coverage.some(p => p.profile === profile && p.reason === "PAUSED");
  }, 8000, 100, "Pause did not survive migration.");
  assert.equal((await current.callToolOk("status")).preferred, profile, "Default profile lost during migration");
  const resume = await context.newPage();
  await resume.goto("chrome-extension://" + extId + "/popup.html");
  await resume.getByRole("switch", { checked: false }).click({ timeout: 5000 });
  await resume.getByRole("switch", { checked: true }).waitFor({ timeout: 5000 });
  await resume.close();
  const online = client => waitUntil(async () => {
    const candidate = await row(client);
    return candidate && !candidate.owner && candidate.group === gid;
  }, 15_000, 200, "Profile or original group did not come online after cutover.");
  await online(current);
  verify(!(await legacy(old)).rows.length, "Old MCP still sees tabs through the new host.");
  await rejectLegacy(current, before.args);
  await old.callToolError("browser_click", before.args);
  console.log("v3 to v4: mismatched host rejected, verified grant migrated, old handles rejected");

  const original = await bind(current);
  const originalCandidate = (await row(current)).tab;
  await reload();
  const peer = await connect(cliPath);
  await online(peer);
  await current.callToolError("pointer", original.args);
  const task = (await current.callToolOk("begin")).task;
  await current.callToolError("bind", { op: nextOp(), source: { kind: "tab", task, tab: originalCandidate } });
  await current.callToolOk("end", { task, op: nextOp(), action: { kind: "finish" } });
  const active = await bind(peer);
  const result = await peer.callToolOk("pointer", active.args);
  assert.deepEqual(await peer.callToolOk("pointer", active.args), result);
  assert.equal((await h.readPageState(tab.page)).clickCount, 1);
  const stopped = await peer.callToolOk("end", { task: active.task, op: nextOp(), action: { kind: "stop" } });
  verify(stopped.pages.some(p => p.retained && p.detached && p.tabId === tab.tabId), "Stop omitted retained page.");
  const revoke = spawnSync(process.execPath, [cliPath, "revoke"], {
    env: { ...process.env, ASIDE_HOME: asideHome }, timeout: 10_000,
  });
  assert.equal(revoke.status, 0);
  await waitUntil(async () => (await find(peer)).tabs.length === 0, 8000, 100, "Revocation left v4 access.");
  console.log("worker restart: old page and candidate denied, original rebound, replay clicks=1, access revoked");
  const rollback = setupProfile(userDataDir, asideHome, oldCli);
  assert.deepEqual(rollback.hostManifest, initial.hostManifest);
  await reload(oldExt);
  const restored = await connect(oldCli);
  verify(!(await legacy(restored)).rows.length, "Rollback revived a revoked grant.");
  await pair(restored, rollback.pairingCode);
  assert.equal((await restored.listTools()).length, 41);
  assert.ok((await legacy(restored)).rows.some(r => r.tabId === tab.tabId && r.groupId === gid && !r.busy));
  const status = await restored.callToolOk("aside_status");
  verify(status.protocol === 3 && status.tasks.length === 0 && status.profiles.filter(p => p.online).length === 1,
    "Unexpected status after rollback.");
  await peer.callToolError("pointer", { ...active.args, op: nextOp() });
  const reverse = await restored.request("tools/call", { name: "pointer", arguments: active.args });
  assert.ok(reverse.error || reverse.result?.isError, "Legacy server accepted a v4 command");
  const final = await h.readPageState(tab.page);
  assert.equal(final.docToken, state.docToken);
  assert.equal(final.draft, state.draft);
  assert.equal(final.clickCount, 1);
  assert.deepEqual(await h.getGroupInfo(sw, gid), group);
  assert.equal((await h.getTabInfo(sw, tab.tabId)).groupId, gid);
  console.log("rollback v3: single re-pair, no inherited tasks, original tab=" + tab.tabId + ", group=" + gid);

  // A missing registration cannot prove the legacy grant's scope. Remove the
  // disposable profile's registration only, leaving the paired extension intact.
  const registration = readdirSync(asideHome).find(f => f.startsWith("profile-") && f.endsWith("-" + profile)
    && JSON.parse(readFileSync(join(asideHome, f))).protocol === 3);
  verify(registration, "No v3 registration to exercise unverified migration.");
  renameSync(join(asideHome, registration), join(scratch, "retired-registration"));
  const retry = setupProfile(userDataDir, asideHome);
  await reload(extensionDir);
  const clean = await connect(cliPath);
  verify(!(await find(clean)).tabs.length, "Unregistered grant silently migrated.");
  await h.pairViaPopup(context, extId, retry.pairingCode, clean, deskTabId, sw);
  await online(clean);
  await reload();
  await online(clean);
  assert.equal((await h.readPageState(tab.page)).docToken, state.docToken);
  for (const c of [restored, old, current, peer, clean]) await c.close();
  await context.close();
  return "verified migration, rollback, unverified migration prompted exactly once";
}

// Sample the Chrome/Native Host and stdio process trees at the same
// checkpoints as the baseline. Exclude this test runner and the ps process.
function residentMiB() {
  if (windows) {
    const rows = windowsTree();
    assert.ok(rows.some(row => /chrome\.exe$/i.test(row.comm)), "Missing browser working set");
    return rows.reduce((sum, row) => sum + row.bytes, 0) / 1048576;
  }
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" });
  assert.equal(ps.status, 0);
  const rows = ps.stdout.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
  const ids = new Set([process.pid]);
  let size;
  do {
    size = ids.size;
    for (const [pid, parent] of rows) if (ids.has(parent)) ids.add(pid);
  } while (size !== ids.size);
  return rows.reduce((sum, [pid, , rss]) =>
    pid !== process.pid && pid !== ps.pid && ids.has(pid) ? sum + rss / 1024 : sum, 0);
}

async function measure(h, old, { arm, batch, rounds, connections }) {
  const v = arm === "baseline" && !windows ? 3 : 4;
  const root = join(h.scratch, "batch-" + batch + "-" + arm + "-" + connections);
  const asideHome = join(root, "home");
  const userDataDir = join(root, "profile");
  const cli = arm === "baseline" ? join(old, "dist", "cli.js") : h.cliPath;
  const extension = arm === "baseline" ? join(old, "extension") : h.extensionDir;
  if (windows) mkdirSync(asideHome, { recursive: true });
  const { pairingCode } = h.setupProfile(userDataDir, asideHome, cli);
  const { sw, context, extId, deskTabId } = await h.launchProfile(h.tracker, h.fixture,
    { userDataDir, asideHome, headed: false, extension });
  const clients = Array.from({ length: connections }, () => new h.McpClient(asideHome, h.tracker, cli));
  const all = fn => Promise.all(clients.map(fn));
  const parallel = fn => Promise.all([0, 1, 2].map(j => fn(clients[j % connections], j)));
  try {
    await all(c => c.initialize());
    await h.pairViaPopup(context, extId, pairingCode, clients[0], deskTabId, sw, v);
    const tabs = [];
    for (let i = 0; i < 3; i++) tabs.push(await h.openTrackedTab(context, sw,
      h.fixture.baseUrl + "/same?bench=" + i, { activateDeskId: deskTabId }));
    const jobs = await parallel(c => v === 3 ? c.callToolOk("aside_begin", { v }) : c.callToolOk("begin"));
    const idle = residentMiB(), durations = [], memoryMiB = [];
    for (let i = 0; i < rounds; ++i) {
      const lists = await all(c => v === 3 ? c.callToolOk("aside_find", { v }) : c.callToolOk("tabs"));
      const refs = tabs.map(({ tabId }, j) => {
        const inventory = lists[j % connections];
        const row = (v === 3 ? inventory.rows : inventory.tabs).find(t => t.tabId === tabId);
        assert.ok(row && !(v === 3 ? row.busy : row.owner), "Unreleased lease during benchmark");
        return v === 3 ? row.candidate : row.tab;
      });
      const start = performance.now();
      const leases = await parallel(async (c, j) => {
        const op = "claim-" + i + "-" + j;
        const task = jobs[j].task;
        const lease = v === 3
          ? await c.callToolOk("aside_claim", { task, op, candidate: refs[j] })
          : await c.callToolOk("bind", { op, source: { kind: "tab", task, tab: refs[j] } });
        assert.equal(lease.tabId, tabs[j].tabId);
        if (v === 3) {
          const snapshot = await c.callToolOk("browser_snapshot", { page: lease.page });
          assert.match(snapshot.snapshot, /Shared Project Board/);
        } else {
          const snapshot = await c.callToolOk("snapshot", { tab: lease.tab });
          assert.equal(snapshot.tab, lease.tab);
          assert.ok(snapshot.nodes.some(n => n.name === "Shared Project Board"));
        }
        return lease;
      });
      durations.push(Math.round(performance.now() - start));
      memoryMiB.push(Math.round(residentMiB() - idle));
      await parallel((c, j) => {
        const op = "release-" + i + "-" + j;
        const task = jobs[j].task;
        return v === 3 ? c.callToolOk("aside_release", { task, member: leases[j].member, op })
          : c.callToolOk("end", { task, op, action: { kind: "release", tab: leases[j].tab } });
      });
    }
    await parallel((c, j) => v === 3
      ? c.callToolOk("aside_finish", { task: jobs[j].task, op: "done-" + j })
      : c.callToolOk("end", { task: jobs[j].task, op: "done-" + j, action: { kind: "finish" } }));
    const stats = { v, arm, batch, connections, durations, memoryMiB, peakMiB: Math.max(...memoryMiB),
      p95ms: [...durations].sort((a, b) => a - b)[Math.ceil(rounds * 0.95) - 1] };
    console.log("benchmark", JSON.stringify(stats));
    return stats;
  } finally {
    await all(c => c.close());
    if (windows) await h.tracker.closeWindowsContexts();
    else await context.close();
  }
}

export async function benchmark(h, smoke) {
  const old = windows ? previousBuild(h, true) : baseline(h);
  const rounds = smoke ? 1 : 30;
  const failures = [];
  for (let batch = 1; batch <= (smoke ? 1 : 2); ++batch) {
    for (const connections of [3, 1]) {
      const stats = {};
      const order = old ? ["baseline", "candidate"] : ["candidate"];
      for (const arm of batch === 1 ? order : order.reverse()) {
        stats[arm] = await measure(h, old, { batch, arm, rounds, connections });
      }
      if (smoke) continue;
      for (const key of ["p95ms", "peakMiB"]) {
        if (!(stats.candidate[key] > 0) || (old && (!(stats.baseline[key] > 0) ||
          stats.candidate[key] > 1.25 * stats.baseline[key]))) {
          failures.push(`batch=${batch} connections=${connections} ${key} candidate=${stats.candidate[key]} baseline=${stats.baseline?.[key]}`);
        }
      }
    }
  }
  if (smoke) return "smoke only, no budget decision";
  assert.equal(failures.length, 0, "Invalid baseline or exceeded 1.25× budget: " + failures.join(", "));
  assert.ok(old, "Absolute measurements only. Set ASIDE_WINDOWS_BASELINE for the 1.25x decision.");
  return "two batches of 30 rounds per version with one and three connections";
}
