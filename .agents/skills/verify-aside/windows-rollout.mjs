import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { stateHome, registration, verifyDoctor } from "./windows.mjs";

function buildId(root) {
  const digest = createHash("sha256");
  for (const dir of ["dist", "extension"]) {
    const path = join(root, dir);
    const files = readdirSync(path, { recursive: true, withFileTypes: true })
      .filter(e => e.isFile() && !/\.zip(\.sha256)?$/.test(e.name))
      .map(e => join(e.parentPath, e.name)).sort();
    assert.ok(files.length);
    for (const file of files) digest.update(file.slice(path.length)).update(readFileSync(file));
  }
  return digest.digest("hex");
}

export function previousBuild(h, optional = false) {
  const old = process.env.ASIDE_WINDOWS_BASELINE;
  if (optional && !old) return;
  assert.ok(old && isAbsolute(old), "Provide a distinct verified v4 build in ASIDE_WINDOWS_BASELINE");
  const before = buildId(old), after = buildId(resolve(h.cliPath, "../.."));
  assert.notEqual(before, after, "Windows baseline and candidate builds are indistinguishable");
  console.log("  runtime hashes", before, after);
  return old;
}

export async function windowsRollout(h) {
  const { tracker, asideHome, scratch, fixture, waitUntil, nextOp } = h;
  const old = previousBuild(h);
  const cli = join(old, "dist", "cli.js");
  const ext = join(old, "extension");
  const extension = join(scratch, "fixed");
  const userDataDir = join(scratch, "chrome");
  const env = { ...process.env, ASIDE_HOME: stateHome(asideHome) };
  const command = (tool, ...args) => {
    const res = spawnSync(process.execPath, [tool, ...args], { env, windowsHide: true, timeout: 15000 });
    assert.equal(res.status, 0, "Failed rollout command " + args[0]);
  };
  const start = async tool => {
    const chrome = await h.launchProfile(tracker, fixture, { asideHome, userDataDir, extension, headed: h.headed });
    const client = new h.McpClient(asideHome, tracker, tool);
    await client.initialize();
    assert.equal((await client.listTools()).length, 20);
    return { ...chrome, client };
  };
  const pair = async (p, code) => (await h.pairViaPopup(p.context, p.extId, code, p.client,
    p.deskTabId, p.sw)).deskRow.profile;
  const close = async p => {
    await p.client.close();
    await p.context.close();
  };
  const toggle = async (p, checked) => {
    const panel = await p.context.newPage();
    await panel.goto("chrome-extension://" + p.extId + "/popup.html");
    await panel.getByRole("switch", { checked }).click({ timeout: 8000 });
    await panel.getByRole("switch", { checked: !checked }).waitFor({ timeout: 8000 });
    await panel.close();
  };
  const paused = async (p, profile) => {
    const result = await p.client.callToolOk("tabs");
    return result.tabs.length === 0 && result.coverage.some(c => c.profile === profile && c.reason === "PAUSED");
  };
  cpSync(ext, extension, { recursive: true });
  const initial = h.setupProfile(userDataDir, asideHome, cli);
  const manifest = registration();
  const first = await start(cli);
  const profile = await pair(first, initial.pairingCode);
  command(cli, "default", profile);
  const ticket = (await first.client.callToolOk("tabs")).tabs.find(t => t.tabId === first.deskTabId).tab;
  await toggle(first, true);
  await waitUntil(() => paused(first, profile), 10000, 100, "Pause did not reach the first build");
  await close(first);

  // Interrupt staging before publication. Only the old, complete build can serve.
  const stage = join(scratch, "stage");
  cpSync(h.extensionDir, stage, { recursive: true });
  rmSync(join(stage, "worker.js"));
  const interrupted = await start(cli);
  assert.equal(interrupted.extId, first.extId);
  await waitUntil(() => paused(interrupted, profile), 10000, 100, "Interrupted staging changed the running profile");
  await close(interrupted);
  rmSync(stage, { recursive: true });

  const backup = join(scratch, "previous");
  cpSync(h.extensionDir, stage, { recursive: true });
  renameSync(extension, backup);
  renameSync(stage, extension);
  h.setupProfile(userDataDir, asideHome);
  assert.equal(registration(), manifest);
  const current = await start(h.cliPath);
  assert.equal(current.extId, first.extId);
  await waitUntil(() => paused(current, profile), 10000, 100, "Upgrade lost pause state");
  assert.equal((await current.client.callToolOk("status")).preferred, profile);
  await toggle(current, false);
  const row = await waitUntil(async () => (await current.client.callToolOk("tabs")).tabs.find(t =>
    t.profile === profile && t.tabId === current.deskTabId && t.control), 10000, 100, "Compatible upgrade lost pairing");
  verifyDoctor([profile]);
  const bind = tab => ({ source: { kind: "tab", tab }, op: nextOp() });
  await current.client.callToolError("bind", bind(ticket));
  const lease = await current.client.callToolOk("bind", bind(row.tab));
  const snapshot = await current.client.callToolOk("snapshot", { tab: lease.tab });
  assert.equal(snapshot.title, "Aside Desk");
  await current.client.callToolOk("end", { task: lease.task, op: nextOp(), action: { kind: "finish" } });
  await close(current);

  command(h.cliPath, "revoke");
  renameSync(extension, stage);
  renameSync(backup, extension);
  const rollback = h.setupProfile(userDataDir, asideHome, cli);
  assert.equal(registration(), manifest);
  const restored = await start(cli);
  assert.equal(restored.extId, first.extId);
  assert.deepEqual((await restored.client.callToolOk("tabs")).tabs, []);
  await restored.client.callToolError("bind", bind(ticket));
  await pair(restored, rollback.pairingCode);
  await close(restored);
  return "v4 staged interruption, compatible upgrade, pause, default, offline revoke, rollback and fresh consent";
}
