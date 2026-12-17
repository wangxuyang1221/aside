import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Rebuild just the baseline runtime in /tmp using already installed dependencies.
// A shallow source distribution can instead supply a separate built 0.2.0 tree.
function baseline(h) {
  if (process.env.ASIDE_V2_ROOT) {
    h.verify(isAbsolute(process.env.ASIDE_V2_ROOT), "ASIDE_V2_ROOT must be absolute.");
    return process.env.ASIDE_V2_ROOT;
  }
  const root = resolve(h.cliPath, "../..");
  const out = join(h.scratch, "v2");
  mkdirSync(out, { mode: 0o700 });
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { cwd: out, timeout: 30_000, ...options });
    h.verify(result.status === 0, "Cannot prepare f9ceaa20 with " + command +
      ". Check local git history and dependencies or supply ASIDE_V2_ROOT.");
    return result.stdout;
  };
  const archive = run("git", ["archive", "f9ceaa20c05e6d10dddf4c438db050ba3a91f437",
    "src", "extension", "scripts/build-extension.mjs", "package.json", "tsconfig.json"], { cwd: root });
  run("tar", ["-xf", "-"], { input: archive });
  symlinkSync(join(root, "node_modules"), join(out, "node_modules"), "dir");
  run(process.execPath, ["node_modules/typescript/bin/tsc"]);
  run(process.execPath, ["scripts/build-extension.mjs"]);
  return out;
}

// Keep one Chrome process, profile, tab and group alive across both cutovers.
// Swap only temporary unpacked copies. Never touch an installed extension.
export async function runRollout(h) {
  const { scratch, asideHome, setupProfile, launchProfile, cliPath, extensionDir, fixture,
    tracker, McpClient, verify, waitUntil, nextOp } = h;
  const v2 = baseline(h);
  const oldCli = join(v2, "dist", "cli.js");
  const oldExt = join(v2, "extension");
  assert.equal(JSON.parse(readFileSync(join(oldExt, "manifest.json"))).version, "0.2.0");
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
  async function reload(source) {
    if (source) {
      rmSync(extension, { recursive: true, force: true });
      cpSync(source, extension, { recursive: true });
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
  const pair = (client, code) => h.pairViaPopup(context, extId, code, client, deskTabId, sw, 2);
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
  const find = (client, v) => client.callToolOk("aside_find", { v });
  const row = async (client, v) => (await find(client, v)).rows.find(r => r.tabId === tab.tabId && r.profile === profile);
  const bind = async (client, v) => {
    const candidate = (await row(client, v)).candidate;
    const { task } = await client.callToolOk("aside_begin", v === 2 ? {} : { v });
    const lease = await client.callToolOk("aside_claim", { task, candidate, op: nextOp() });
    assert.equal(lease.tabId, tab.tabId);
    const { page } = lease;
    const snapshot = await client.callToolOk("browser_snapshot", { page });
    const target = h.extractRef(snapshot.snapshot, "button", "Record check");
    const args = { page, revision: snapshot.revision, target, op: nextOp() };
    return { task, args };
  };

  const before = await bind(old, 2);
  await old.callToolOk("aside_finish", { task: before.task, op: nextOp() });
  const current = await connect(cliPath);
  const mismatch = await find(current, 3);
  verify(!mismatch.rows.length && mismatch.coverage.some(p => p.profile === profile && p.reason === "UPGRADE_REQUIRED"),
    "v3 CLI did not explicitly reject the old host.");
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
  await reload(extensionDir);
  const online = (client, v) => waitUntil(async () => {
    const candidate = await row(client, v);
    return candidate && !candidate.busy && candidate.groupId === gid;
  }, 15_000, 200, "Profile or original group did not come online after cutover.");
  await online(current, 3);
  verify(!(await find(old, 2)).rows.length, "Old MCP still sees tabs through the new host.");
  await current.callToolError("browser_click", before.args);
  await old.callToolError("browser_click", before.args);
  console.log("v2 to v3: mismatched host rejected, verified grant migrated, old handles rejected");

  const original = await bind(current, 3);
  const originalCandidate = (await row(current, 3)).candidate;
  await reload();
  const peer = await connect(cliPath);
  await online(peer, 3);
  await current.callToolError("browser_click", original.args);
  const task = (await current.callToolOk("aside_begin", { v: 3 })).task;
  await current.callToolError("aside_claim", { task, op: nextOp(), candidate: originalCandidate });
  await current.callToolOk("aside_finish", { task, op: nextOp() });
  const active = await bind(peer, 3);
  await peer.callToolOk("browser_click", active.args);
  await peer.callToolOk("browser_click", active.args);
  assert.equal((await h.readPageState(tab.page)).clickCount, 1);
  const stopped = await peer.callToolOk("aside_stop", { task: active.task, op: nextOp() });
  verify(stopped.stopped && stopped.pages.some(p => p.retained && p.tabId === tab.tabId), "Stop omitted retained page.");
  const revoke = spawnSync(process.execPath, [cliPath, "revoke"], {
    env: { ...process.env, ASIDE_HOME: asideHome }, timeout: 10_000,
  });
  assert.equal(revoke.status, 0);
  await waitUntil(async () => (await find(peer, 3)).rows.length === 0, 8000, 100, "Revocation left v3 access.");
  console.log("worker restart: old page and candidate denied, original rebound, replay clicks=1, access revoked");
  const rollback = setupProfile(userDataDir, asideHome, oldCli);
  assert.deepEqual(rollback.hostManifest, initial.hostManifest);
  await reload(oldExt);
  const restored = await connect(oldCli);
  verify(!(await find(restored, 2)).rows.length, "Rollback revived a revoked grant.");
  await pair(restored, rollback.pairingCode);
  await online(restored, 2);
  const status = await restored.callToolOk("aside_status");
  verify(status.protocol === 2 && status.tasks.length === 0 && status.profiles.filter(p => p.online).length === 1,
    "Unexpected status after rollback.");
  await peer.callToolError("browser_click", { ...active.args, op: nextOp() });
  await restored.callToolError("browser_click", active.args);
  const final = await h.readPageState(tab.page);
  assert.equal(final.docToken, state.docToken);
  assert.equal(final.draft, state.draft);
  assert.equal(final.clickCount, 1);
  assert.deepEqual(await h.getGroupInfo(sw, gid), group);
  assert.equal((await h.getTabInfo(sw, tab.tabId)).groupId, gid);
  console.log("rollback v2: single re-pair, no inherited tasks, original tab=" + tab.tabId + ", group=" + gid);

  // A missing registration cannot prove the legacy grant's scope. Remove the
  // disposable profile's registration only, leaving the paired extension intact.
  const registration = readdirSync(asideHome).find(f => f.startsWith("profile-") && f.endsWith("-" + profile)
    && !JSON.parse(readFileSync(join(asideHome, f))).protocol);
  verify(registration, "No v2 registration to exercise unverified migration.");
  renameSync(join(asideHome, registration), join(scratch, "retired-registration"));
  const retry = setupProfile(userDataDir, asideHome);
  await reload(extensionDir);
  const clean = await connect(cliPath);
  verify(!(await find(clean, 3)).rows.length, "Unregistered grant silently migrated.");
  await h.pairViaPopup(context, extId, retry.pairingCode, clean, deskTabId, sw);
  await online(clean, 3);
  await reload();
  await online(clean, 3);
  assert.equal((await h.readPageState(tab.page)).docToken, state.docToken);
  for (const c of [restored, old, current, peer, clean]) await c.close();
  await context.close();
  return "verified migration, rollback, unverified migration prompted exactly once";
}

// Sample the Chrome/Native Host and three stdio process trees at the same
// checkpoints as the baseline. Exclude this test runner and the ps process.
function residentMiB() {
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

export async function benchmark(h, smoke) {
  const old = baseline(h);
  const rounds = smoke ? 1 : 30;
  const rows = [];
  for (let batch = 1; batch <= (smoke ? 1 : 2); ++batch) {
    for (const v of [2, 3]) {
      const root = join(h.scratch, "batch-" + batch + "-" + v);
      const asideHome = join(root, "home");
      const userDataDir = join(root, "profile");
      const cli = v === 2 ? join(old, "dist", "cli.js") : h.cliPath;
      const extension = v === 2 ? join(old, "extension") : h.extensionDir;
      const { pairingCode } = h.setupProfile(userDataDir, asideHome, cli);
      const { sw, context, extId, deskTabId } = await h.launchProfile(h.tracker, h.fixture,
        { userDataDir, asideHome, headed: false, extension });
      const clients = [0, 1, 2].map(() => new h.McpClient(asideHome, h.tracker, cli));
      const all = fn => Promise.all(clients.map(fn));
      try {
        await all(c => c.initialize());
        await h.pairViaPopup(context, extId, pairingCode, clients[0], deskTabId, sw, v);
        const tabs = [];
        for (let i = 0; i < 3; i++) tabs.push(await h.openTrackedTab(context, sw,
          h.fixture.baseUrl + "/same?bench=" + i, { activateDeskId: deskTabId }));
        const jobs = await all(c => c.callToolOk("aside_begin", v === 2 ? {} : { v }));
        const idle = residentMiB(), durations = [], memoryMiB = [];
        for (let i = 0; i < rounds; ++i) {
          const lists = await all(c => c.callToolOk("aside_find", { v }));
          const refs = lists.map((r, j) => r.rows.find(t => t.tabId === tabs[j].tabId).candidate);
          const start = performance.now();
          const leases = await all(async (c, j) => {
            const lease = await c.callToolOk("aside_claim", {
              task: jobs[j].task, op: "claim-" + i, candidate: refs[j],
            });
            assert.equal(lease.tabId, tabs[j].tabId);
            await c.callToolOk("browser_snapshot", { page: lease.page });
            return lease;
          });
          durations.push(Math.round(performance.now() - start));
          memoryMiB.push(Math.round(residentMiB() - idle));
          await all((c, j) => c.callToolOk("aside_release",
            { task: jobs[j].task, member: leases[j].member, op: "release-" + i }));
        }
        await all((c, j) => c.callToolOk("aside_finish", { task: jobs[j].task, op: "done" }));
        const stats = { v, batch, durations, memoryMiB, peakMiB: Math.max(...memoryMiB),
          p95ms: [...durations].sort((a, b) => a - b)[Math.ceil(rounds * 0.95) - 1] };
        rows.push(stats);
        console.log("benchmark", JSON.stringify(stats));
      } finally {
        await all(c => c.close());
        await context.close();
      }
    }
  }
  if (smoke) return "smoke only, no budget decision";
  for (const key of ["p95ms", "peakMiB"]) {
    h.verify([0, 2].some(i => rows[i + 1][key] <= 1.5 * rows[i][key]),
      key + " exceeded 1.5× baseline in both batches.");
  }
  return "two batches of 30 rounds per version";
}
