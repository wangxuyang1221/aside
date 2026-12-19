import assert from "node:assert/strict";
import { foreground, verifyDoctor, windows } from "./windows.mjs";
import { spawnSync } from "node:child_process";

export const favoritesList = `
  <aside><a href="/video/ad">Sponsored</a></aside>
  <h2>Saved most recently first</h2>
  <ol id="saved">
    <li><a href="/video/alpha">Saved Item Alpha</a></li>
    <li><a href="/video/beta">Saved Item Beta</a></li>
  </ol>
  <button onclick="const [a,b] = document.querySelectorAll('#saved a'); [a.href,b.href]=[b.href,a.href]; [a.textContent,b.textContent]=[b.textContent,a.textContent]">Save Beta again</button>
  <aside><a href="/video/recommendation">Recommended</a></aside>
  <script>window.__docToken = crypto.randomUUID()</script>`;

// Use a local, silent MediaStream. A running clock requires actual frames, even offline.
export function videoFixture(name) {
  return `<!doctype html><title>Saved Item ${name}</title><h1>Saved Item ${name}</h1>
    <video muted playsinline width="160" height="90"></video>
    <button id="play">Play saved item</button>
    <button id="check">Record check</button>
    <script>
      window.__docToken = crypto.randomUUID();
      window.__clickCount = 0;
      const source = document.createElement("canvas");
      const ctx = source.getContext("2d");
      const video = document.querySelector("video");
      video.srcObject = source.captureStream(5);
      setInterval(() => {
        ctx.fillStyle = "#223355";
        ctx.fillRect(0,0,300,150);
        ctx.fillStyle = "#ffffff";
        ctx.fillText("Frame " + performance.now(),20,50);
      }, 200);
      document.querySelector("#play").onclick = () => video.play();
      document.querySelector("#check").onclick = () => window.__clickCount++;
    </script>`;
}

// Observe the extension's public Chrome API boundary. Playwright's own inspection
// sessions also make debugger.getTargets().attached true, so that flag cannot
// measure how many times Aside attached. A real claim calibrates the counter.
export async function installProbe(sw) {
  await sw.evaluate(() => {
    const probe = globalThis.__asideProbe = { events: [], gate: null, upstream: false, legacy: false };
    const record = (method, tabId, detail) => probe.events.push({ method, tabId, detail });
    // Playwright itself may set target.attached. Inject a consistent occupancy
    // observation alongside each failed attach, leaving real target IDs intact.
    const targets = chrome.debugger.getTargets.bind(chrome.debugger);
    chrome.debugger.getTargets = async () => (await targets()).map(target =>
      probe.failure && target.tabId === probe.failure.tabId ? { ...target, attached: probe.failure.busy } : target);
    chrome.tabs.onRemoved.addListener(id => record("removed", id));
    chrome.tabs.onCreated.addListener(tab => record("created", tab.id));
    chrome.tabs.onActivated.addListener(info => record("active", info.tabId));
    chrome.windows.onFocusChanged.addListener(id => record("focus", null, id));
    chrome.debugger.onDetach.addListener((source, reason) => record("detached", source.tabId, reason));
    for (const [api, method] of [
      [chrome.debugger, "attach"], [chrome.debugger, "detach"], [chrome.debugger, "sendCommand"],
      [chrome.tabs, "create"], [chrome.tabs, "update"], [chrome.tabs, "group"],
      [chrome.windows, "getAll"], [chrome.windows, "update"], [chrome.webNavigation, "getFrame"],
    ]) {
      const call = api[method].bind(api);
      api[method] = (...args) => {
        const [source, command] = args;
        const id = typeof source === "number" ? source : source?.tabId ?? source?.tabIds?.[0];
        // Hold the result's document check only, never the source link validation.
        if (method === "getFrame" && (probe.gate !== method ||
            !probe.events.some(e => e.method === "created" && e.tabId === id))) return call(...args);
        if (method === "sendCommand" && (!probe.upstream || command.startsWith("Input."))) {
          const stack = new Error().stack;
          probe.upstream ||= stack.includes("/playwright/ownedTab.js") && stack.includes("/playwright/clientSession.js");
          probe.legacy ||= stack.includes("/cdp.js");
        }
        record(method, id, method === "sendCommand" || method === "update" ? command : undefined);
        if (method === "attach" && probe.failure?.tabId === id) {
          const { busy } = probe.failure;
          probe.failure = null;
          record("injected", id, method);
          return Promise.reject(new Error(busy ? "Another debugger is already attached to the tab" : "Synthetic attach failure"));
        }
        const result = call(...args);
        if (method !== probe.gate) return result;
        probe.gate = null;
        // Delay only delivery of a completed Chrome operation to the worker.
        return result.then(value => new Promise(resolve => {
          probe.resume = () => resolve(value);
          record("held", id ?? value?.id, method);
        }));
      };
    }
  });
}

export function foregroundApp(pid, activate) {
  if (windows) return foreground().pid === pid;
  const script = `ObjC.import("AppKit");
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
    ${activate ? "app.activateWithOptions(2);" : ""}
    $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === ${pid}`;
  const res = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 3000 });
  return res.status === 0 && res.stdout.trim() === "true";
}

import { session, key } from "./session.mjs";
import { sameResponse } from "./oracle/lifecycle.mjs";
import { screenshotPreflight, smallBudget, frameBoard, parallelReads, inspectSeries } from "./reliability.mjs";

async function borrow(h, s, path = "/gates") {
  const target = await h.openTrackedTab(h.context, h.sw, h.fixture.baseUrl + path, { activateDeskId: h.deskTabId });
  const token = await target.page.evaluate(() => window.documentToken);
  const listing = await h.findAll(s.client, { limit: 1 });
  const row = listing.tabs.find(t => t.tabId === target.tabId && t.profile === h.profileId);
  assert.ok(row?.read && row.control && row.tab && !row.owner);
  const read = await s.ok("read", { tab: row.tab });
  assert.equal(read.tab, row.tab);
  assert.match(read.text, /Dispatch/);
  const lease = await s.write("attach", { tab: row.tab });
  assert.equal(lease.tabId, target.tabId);
  assert.equal(await target.page.evaluate(() => window.documentToken), token);
  return { ...target, lease, ...s.member(lease) };
}

async function checkInventory(listing, profiles) {
  const expected = [];
  for (const { sw, profileId } of profiles) {
    const ids = await sw.evaluate(async () => (await chrome.tabs.query({})).map(t => t.id));
    expected.push(...ids.map(id => [profileId, id]));
  }
  assert.deepEqual(listing.tabs.map(t => [t.profile, t.tabId]).sort(), expected.sort());
  assert.equal(listing.counts.tabs, expected.length);
  assert.equal(listing.counts.matched, expected.length);
  assert.deepEqual(listing.coverage.filter(p => p.online).map(p => p.profile).sort(),
    profiles.map(p => p.profileId).sort());
}

async function discovery(h, s) {
  if (windows) verifyDoctor([h.profileId]);
  const page = await borrow(h, s);
  const { task, item } = page.lease;
  await page.act("click", { target: "#pay" });
  assert.deepEqual(await page.page.evaluate(() => [early, saved]), [[["pointerdown", "pay"], ["click", "pay"]], 1]);
  assert.ok((await h.getTabInfo(h.sw, h.deskTabId)).active);
  const release = await s.write("release", { task, item });
  assert.ok(release.report.pages.some(p => p.item === item && p.detached && p.retained));
  const listing = await h.findAll(s.client, { limit: 1 });
  await checkInventory(listing, [h]);
  assert.ok(listing.pages.length > 1 && listing.pages.every(p => p.tabs.length <= 1));
  const desk = listing.tabs.find(t => t.tabId === h.deskTabId);
  assert.ok(desk.active && desk.tab && listing.current === desk.tab);
  const row = listing.tabs.find(t => t.tabId === page.tabId);
  assert.ok(!row.owner);
  const shown = await s.write("show", { tab: row.tab });
  assert.equal(shown.tabId, page.tabId);
  assert.ok(shown.active && (await h.getTabInfo(h.sw, page.tabId)).active);
  if (h.headed) assert.ok(foregroundApp(h.browser.pid, false));
  await s.finish(task);
}

async function occlusion(h, s) {
  const p = await borrow(h, s);
  const args = { page: p.current.page, key: key(), target: "#occlude", timeoutMs: 1200 };
  const result = await s.raw("click", args);
  assert.ok(await p.page.locator("#cover").count(), "No dynamic cover");
  const events = await p.page.evaluate(() => early);
  for (const type of ["pointerdown", "click"]) assert.ok(events.filter(e => e[0] === type).length <= 1);
  assert.notEqual(result.effect, "none", "The pointer move already reached the document");
  assert.ok(!result.ok && result.effect !== "done", "Claimed success despite occlusion");
  if (result.receipt) {
    const status = await s.ok("outcome", { receipt: result.receipt, expect: { tool: "click", args } });
    assert.equal(status.match, "same");
    assert.notEqual(status.operation.effect, "none");
  }
  await s.ok("stop", { task: p.lease.task });
}

async function edits(h, s) {
  for (const target of ["#draft", { css: "#draft" }, { role: "textbox", name: "Draft" }, { label: "Draft" },
    { testId: "draft" }, { text: "Message" }, "ref", "erased"]) {
    const p = await borrow(h, s);
    const { task, item, page } = p.lease;
    const tree = await p.read("inspect");
    const field = p.page.locator(target.text ? "#editable" : "#draft");
    if (target.text) {
      await field.fill("changed");
      await field.fill("Message");
    } else {
      await field.fill("human");
      if (target === "erased") await field.fill("");
    }
    assert.ok(await p.page.evaluate(() => early.some(e => e[0] === "input")));
    const value = () => target.text ? field.innerText() : field.inputValue();
    const before = await value();
    const aim = target === "ref" ? { ref: h.extractRef(tree, "textbox", "Draft") } : target === "erased" ? "#draft" : target;
    const failure = await s.error("fill", { page, key: key(), target: aim, value: "wrong" },
      ["HUMAN_ACTIVE", "USER_EDITED", "PROTECTED", "STALE_TARGET"]);
    assert.equal(failure.effect, "none");
    assert.equal(await value(), before);
    if (target === "erased") {
      // Keep the empty-field guard independent of the subsequent foreground takeover.
      await p.page.bringToFront();
      const row = (await s.ok("status", { task })).members.find(r => r.item === item);
      const review = failure.review ?? row.review;
      assert.ok(review);
      await s.error("review", { task, item, key: key(), review: key() }, "STALE_REF");
      await h.sw.evaluate(id => chrome.tabs.update(id, { active: true }), h.deskTabId);
      await s.ok("inspect", { page: row.page ?? failure.page ?? page });
      const result = await s.write("review", { task, item, review });
      assert.notEqual(result.page, page);
    }
    await s.ok("stop", { task });
    assert.equal(await value(), before);
    await p.page.close();
  }
}

async function identity(h, s) {
  const q = await borrow(h, s);
  const initial = (await q.read("inspect", { values: true })).nodes.find(n => n.name === "Initial");
  assert.ok(initial && !initial.replaceRef, "Reading values granted replacement");
  await s.error("fill", { key: key(), page: q.current.page, target: "#initial", replaceRef: key(), value: "wrong" });
  assert.equal(await q.page.locator("#initial").inputValue(), "existing");
  await s.ok("stop", { task: q.lease.task });

  const policy = { replace: [{ profile: h.profileId, origin: h.fixture.baseUrl, selector: "#initial" }] };
  const client = new h.McpClient(h.asideHome, h.tracker, undefined, { policy });
  try {
    await client.initialize();
    const approved = session(client);
    const p = await borrow(h, approved);
    const tree = await p.read("inspect", { values: true });
    const field = tree.nodes.find(node => node.name === "Initial");
    assert.ok(field?.replaceRef);
    await p.act("fill", { target: "#initial", replaceRef: field.replaceRef, value: "approved" });
    assert.equal(await p.page.locator("#initial").inputValue(), "approved");
    await approved.error("fill", { key: key(), page: p.current.page, target: "#initial",
      replaceRef: field.replaceRef, value: "wrong" });
    assert.equal(await p.page.locator("#initial").inputValue(), "approved");
    await approved.ok("stop", { task: p.lease.task });
  } finally { await client.close(); }
  const focus = await borrow(h, s);
  await focus.act("click", { target: "#draft" });
  await focus.read("inspect");
  await focus.page.locator("#other").focus();
  await s.error("press", { page: focus.current.page, key: key(), text: "wrong" }, ["FOCUS_CHANGED", "HUMAN_ACTIVE"]);
  assert.equal(await focus.page.locator("#other").inputValue(), "");
  await s.ok("stop", { task: focus.lease.task });
}

async function temporary(h, s, path) {
  const url = h.fixture.baseUrl + path + "?" + key();
  const lease = await s.write("open", { url, keep: "temporary" });
  const page = await h.waitUntil(() => h.context.pages().find(p => p.url() === url), 5000, 50, "Missing temporary page");
  const proof = async () => {
    const state = await s.ok("status", { task: lease.task, proofFor: lease.item });
    const row = state.members.find(r => r.item === lease.item);
    assert.ok(row?.proof);
    return row.proof;
  };
  return { page, lease, proof };
}

async function drafts(h, s) {
  for (const tool of ["close", "finish", "release"]) {
    const p = await temporary(h, s, "/gates");
    const { task, item } = p.lease;
    const token = await p.page.evaluate(() => documentToken);
    const proof = await p.proof();
    const start = Date.now();
    await p.page.locator("#draft").fill("unsaved");
    assert.ok(await p.page.evaluate(() => early.some(e => e[0] === "input")));
    assert.ok(Date.now() - start < 30000);
    const args = { task, key: key(), ...tool === "finish" ? {} : { item }, ...tool === "close" ? { proof } : {} };
    const r = await s.raw(tool, args);
    if (tool === "close") assert.ok(!r.ok && r.effect !== "done");
    else assert.ok(r.ok && r.report.pages.some(row => row.item === item && row.retained));
    if (tool !== "finish") await s.finish(task);
    assert.equal(await p.page.evaluate(() => documentToken), token);
    assert.equal(await p.page.locator("#draft").inputValue(), "unsaved");
  }
}

async function lateClose(h, s) {
  const p = await temporary(h, s, "/beforeunload-guard");
  const { task, item, page } = p.lease;
  await s.write("click", { page, target: "#arm-guard" });
  const args = { task, item, key: key(), proof: await p.proof() };
  // The independent observer dismisses the actual dialog before closing the
  // test tab externally. Disappearance cannot prove the original operation.
  const dismissed = p.page.waitForEvent("dialog", { timeout: 6000 }).then(async dialog => {
    assert.equal(dialog.type(), "beforeunload");
    await dialog.dismiss();
    assert.ok(await p.page.evaluate(() => window.__beforeUnloadFired > 0));
    await p.page.close({ runBeforeUnload: false });
  });
  const [result] = await Promise.all([s.raw("close", args), dismissed]);
  assert.equal(result.effect, "unknown");
  const lookup = await s.ok("outcome", { key: args.key, expect: { tool: "close", args } });
  assert.equal(lookup.match, "same");
  assert.equal(lookup.operation.effect, "unknown");
}

async function delivery(h, s) {
  const { task } = await s.write("begin", { group: { name: "Results", color: "green" } });
  const managed = [];
  for (const path of ["/doc", "/issue"]) managed.push(await s.write("open", { task, url: h.fixture.baseUrl + path }));
  await s.write("group", { task, change: { update: { name: "Review", color: "blue" } } });
  const group = (await h.getTabInfo(h.sw, managed[0].tabId)).groupId;
  assert.ok(group >= 0);
  const guest = await h.openTrackedTab(h.context, h.sw, h.fixture.baseUrl + "/same");
  await h.sw.evaluate(({ groupId, tabIds }) => chrome.tabs.group({ groupId, tabIds }), { groupId: group, tabIds: guest.tabId });
  const snapshot = async () => {
    const rows = await h.sw.evaluate(async groupId => {
      const tabs = await chrome.tabs.query({ groupId });
      return Promise.all(tabs.map(async t => ({
        tabId: t.id, window: t.windowId, group: t.groupId,
        detached: await chrome.debugger.sendCommand({ tabId: t.id }, "Target.getTargetInfo").then(() => false, () => true),
      })));
    }, group);
    assert.equal(rows.length, 3);
    const others = rows.filter(t => t.tabId === guest.tabId);
    assert.equal(others.length, 1);
    const expected = managed.map(({ item, tabId }) => {
      const actual = rows.find(r => r.tabId === tabId);
      assert.ok(actual && actual.window === h.deskWindowId && actual.group === group);
      return { ...actual, item };
    });
    return { managed: expected, others: others.map(({ tabId, window, group }) => ({ tabId, window, group })) };
  };
  const sealArgs = { task, key: key(), expected: managed.map(m => m.item) };
  const response = await s.ok("deliver", sealArgs);
  const seal = await snapshot();
  assert.deepEqual(response.groups, [group]);
  assert.deepEqual(response.unmanaged, seal.others);
  assert.ok(seal.managed.every(t => !t.detached));
  const finish = { task, key: key() };
  const result = await s.ok("finish", finish);
  const live = await snapshot();
  assert.equal(result.report.delivered, true);
  assert.ok(!result.report.pending?.length);
  assert.deepEqual(result.report.unmanaged, live.others);
  assert.deepEqual(seal.others, live.others);
  assert.equal(result.report.pages.length, managed.length);
  for (const row of live.managed) {
    const proof = result.report.pages.find(r => r.item === row.item);
    assert.ok(row.detached && proof?.detached && proof.retained);
    for (const field of ["window", "group", "tabId"]) assert.equal(proof[field], row[field]);
  }
  assert.ok(!guest.page.isClosed());
  const native = await h.sw.evaluate(groupId => chrome.tabGroups.get(groupId), group);
  assert.equal(native.title, "Review");
  assert.equal(native.color, "blue");
}

async function popup(h, s) {
  const p = await borrow(h, s);
  const { task, item } = p.lease;
  const action = await p.act("click", { target: "#pay" });
  const [child] = await Promise.all([p.page.waitForEvent("popup", { timeout: 5000 }),
    p.page.evaluate(() => { window.open("/doc", "_blank"); })]);
  const tab = await h.waitUntil(async () => {
    const state = await s.ok("status", { task, from: action.key, opener: item });
    const candidate = state.members.find(m => m.access === "popup");
    if (!candidate) return false;
    assert.equal(candidate.reason, "ORIGIN_UNCONFIRMED");
    assert.ok(candidate.tab && !candidate.originKey && !candidate.page);
    return candidate.tab;
  }, 5000, 100, "No unconfirmed popup candidate");
  const refused = await s.error("click", { key: key(), page: tab, target: "#action" }, "STALE_PAGE");
  assert.equal(refused.effect, "none");
  assert.equal(await child.evaluate(() => window.__clickCount), 0);
  await s.finish(task);
}

async function panelFor({ context, extId }) {
  const panel = await context.newPage();
  await panel.goto("chrome-extension://" + extId + "/popup.html");
  await panel.locator("#controls").waitFor({ timeout: 5000 });
  return panel;
}

async function stopInFlight(h, s) {
  for (const extension of [false, true]) {
    const p = await borrow(h, s);
    const { task, page } = p.lease;
    const original = await p.page.evaluate(() => documentToken);
    const sibling = extension && await s.write("open", { task, url: h.fixture.baseUrl + "/gates", keep: "temporary" });
    const panel = extension && await panelFor(h);
    const stop = panel && panel.getByRole("button", { name: "Stop Tab " + p.tabId, exact: true });
    if (stop) await stop.waitFor({ timeout: 5000 });
    // Hold only the reply to a real move. An independent stop must finish
    // while the writer is still waiting, before any press reaches Chrome.
    await h.sw.evaluate(id => {
      const api = chrome.debugger;
      const send = api.sendCommand;
      const events = [];
      globalThis.moveProbe = { events, restore() {
        api.sendCommand = send;
        this.resume?.();
        delete globalThis.moveProbe;
      } };
      api.sendCommand = function(source, method, ...params) {
        if (source.tabId !== id || !method.startsWith("Input.")) return send.call(api, source, method, ...params);
        const kind = method === "Input.dispatchMouseEvent" ? params[0].type : method;
        events.push(kind);
        const result = send.call(api, source, method, ...params);
        if (events.length !== 1 || kind !== "mouseMoved") return result;
        return result.then(value => new Promise(resolve => { moveProbe.resume = () => resolve(value); }));
      };
    }, p.tabId);
    const args = { key: key(), page, target: "#pay" };
    const pending = s.raw("click", args);
    pending.catch(() => {});
    try {
      await h.waitUntil(() => h.sw.evaluate(() => !!moveProbe.resume), 5000, 20, "No mouse move");
      if (panel) {
        await stop.click({ timeout: 3000 });
        await panel.getByText("Stopped Tab " + p.tabId, { exact: true }).waitFor({ timeout: 3000 });
      } else {
        const halted = await s.ok("stop", { task }, 3000);
        assert.ok(halted.report.pages.some(r => r.item === p.lease.item && r.retained && r.detached));
      }
      await h.sw.evaluate(() => moveProbe.resume());
      const result = await pending;
      assert.ok(!result.ok && result.effect === "unknown");
      const outcome = await s.ok("outcome", { key: args.key, expect: { tool: "click", args } });
      assert.equal(outcome.match, "same");
      assert.equal(outcome.operation.effect, "unknown");
      const refused = await s.error("click", { ...args, key: key() });
      assert.equal(refused.effect, "none");
      if (sibling) {
        await s.write("click", { page: sibling.page, target: "#pay" });
        await s.finish(task);
      }
      assert.deepEqual(await h.sw.evaluate(() => moveProbe.events), ["mouseMoved"]);
      assert.deepEqual(await p.page.evaluate(() => [documentToken, early, saved]), [original, [], 0]);
    } finally {
      await h.sw.evaluate(() => moveProbe.restore());
      if (panel) await panel.close();
    }
  }
}

async function crossConnection(h, s) {
  const peer = new h.McpClient(h.asideHome, h.tracker);
  try {
    await peer.initialize();
    const target = await h.openTrackedTab(h.context, h.sw, h.fixture.baseUrl + "/gates", { activateDeskId: h.deskTabId });
    const original = await target.page.evaluate(() => documentToken);
    const clients = [s, session(peer)];
    const tabs = await Promise.all(clients.map(async c => (await h.findAll(c.client)).tabs
      .find(t => t.tabId === target.tabId && t.profile === h.profileId).tab));
    const claims = await Promise.all(clients.map((c, i) => c.raw("attach", { key: key(), tab: tabs[i] })));
    const win = claims.findIndex(r => r.ok);
    assert.ok(win >= 0);
    assert.equal(claims[1 - win].code, "BUSY");
    assert.equal(claims[1 - win].effect, "none");
    const owner = clients[win];
    const { task, item, page } = claims[win];
    assert.equal(claims[win].tabId, target.tabId);
    await target.page.bringToFront();
    await target.page.locator("#draft").fill("human");
    assert.ok(await target.page.evaluate(() => early.some(([type, id]) => type === "input" && id === "draft")));
    const state = await owner.ok("status", { task });
    const row = state.members.find(m => m.item === item);
    assert.ok(row.review);
    const blocked = await owner.error("click", { key: key(), page, target: "#pay" }, "HUMAN_ACTIVE");
    assert.equal(blocked.effect, "none");
    const review = () => ({ key: key(), task, item, review: row.review });
    await owner.error("review", review(), "NOT_RETURNED");
    // The human observer explicitly returns control by switching back to the desk.
    await h.sw.evaluate(id => chrome.tabs.update(id, { active: true }), h.deskTabId);
    assert.ok((await h.getTabInfo(h.sw, h.deskTabId)).active);
    assert.ok(!(await h.getTabInfo(h.sw, target.tabId)).active);
    await owner.error("review", review(), "NOT_RETURNED");
    await owner.ok("inspect", { page: row.page });
    const resumed = await owner.ok("review", review());
    assert.notEqual(resumed.page, page);
    const confirmed = await owner.write("click", { page: resumed.page, target: "#pay" });
    assert.deepEqual(await target.page.evaluate(() => [draft.value, saved]), ["human", 1]);
    const uncertain = await owner.error("click", { page: confirmed.page, key: key(), target: "#occlude" });
    assert.equal(uncertain.effect, "unknown");
    await owner.error("review", review(), "UNRESOLVED");
    await owner.ok("stop", { task });
    await owner.error("review", review(), "STOPPED");
    assert.equal(await target.page.evaluate(() => documentToken), original);
    assert.deepEqual(await target.page.evaluate(() => [draft.value, saved]), ["human", 1]);
  } finally { await peer.close(); }
}

async function profiles(h, s) {
  const userDataDir = h.secondProfileDir;
  const { pairingCode } = h.setupProfile(userDataDir, h.asideHome);
  const other = await h.launchProfile(h.tracker, h.fixture, { userDataDir, asideHome: h.asideHome, headed: false });
  try {
    const { deskRow } = await h.pairViaPopup(other.context, other.extId, pairingCode, s.client,
      other.deskTabId, other.sw, 6, h.profileId);
    const profileId = deskRow.profile;
    assert.notEqual(profileId, h.profileId);
    const inventory = await h.findAll(s.client);
    await checkInventory(inventory, [h, { ...other, profileId }]);
    if (windows) verifyDoctor([h.profileId, profileId]);
    const a = await borrow(h, s);
    const b = await borrow({ ...h, ...other, profileId }, s);
    const panel = await panelFor(other);
    // The access switch is per profile. Revoking the installation invalidates both pairings.
    await panel.locator("#access").click();
    await panel.locator("#pause").click({ timeout: 3000 });
    await h.waitUntil(async () => (await h.findAll(s.client)).coverage.some(p =>
      p.profile === profileId && p.reason === "PAUSED"), 6000, 100, "Profile access remained enabled");
    const denied = async p => {
      const fault = await s.error("click", { key: key(), page: p.current.page, target: "#pay" });
      assert.equal(fault.effect, "none");
    };
    await denied(b);
    await a.act("click", { target: "#pay" });
    assert.equal(await a.page.evaluate(() => saved), 1);
    assert.equal(await b.page.evaluate(() => saved), 0);
    await panel.locator("#profileTab").click();
    await panel.locator("#review").click();
    assert.ok(await panel.locator("#revoke").isDisabled());
    await panel.locator("#ack").check();
    await panel.locator("#revoke").click();
    await h.waitUntil(async () => !(await h.findAll(s.client)).tabs.length, 8000, 100, "Revoked inventory remained visible");
    await denied(a);
    assert.equal(await a.page.evaluate(() => saved), 1);
    assert.equal(await b.page.evaluate(() => saved), 0);
  } finally { await other.context.close(); }
}

async function watch(h, s) {
  const target = await h.openTrackedTab(h.context, h.sw, h.fixture.baseUrl + "/video/beta");
  const tab = (await h.findAll(s.client)).tabs.find(t => t.tabId === target.tabId).tab;
  const lease = await s.write("attach", { tab });
  const p = s.member(lease);
  await p.act("click", { target: "#play" });
  const start = Date.now();
  let previous = 0;
  while (Date.now() - start < 905000) {
    await h.sleep(Math.min(60000, 905000 - (Date.now() - start)));
    const time = await target.page.evaluate(() => document.querySelector("video").currentTime);
    assert.ok(time > previous);
    previous = time;
    console.log("  playback", time);
  }
  await p.act("click", { target: "#check" });
  assert.equal(await target.page.evaluate(() => window.__clickCount), 1);
  await s.finish(lease.task);
}

async function sensitiveDraft(h, s) {
  const p = await borrow(h, s, "/direct-portal");
  const field = p.page.frameLocator("iframe").first().frameLocator("iframe").locator("#password");
  const human = key(), agent = key();
  await field.fill(human);
  await field.selectText();
  for (const [name, args] of [
    ["fill", { value: agent }], ["press", { text: agent }], ["press", { chord: "Backspace" }],
    ["press", { chord: "Delete" }], ["press", { chord: "Enter" }],
  ]) {
    const tree = await p.read("inspect", { values: true });
    const password = tree.nodes.find(n => n.name === "Password");
    assert.ok(password?.ref && password.frame && !password.value);
    if (name === "fill") args.target = { ref: password.ref };
    const error = await s.error(name, { page: p.current.page, key: key(), ...args }, "USER_EDITED");
    assert.equal(error.effect, "none");
    for (const value of [human, agent]) assert.ok(!JSON.stringify([tree, error]).includes(value));
    assert.ok(await field.inputValue() === human);
  }
  await s.ok("stop", { task: p.lease.task });
  await p.page.close();
}

// A dedicated connection makes the zero-task check independent of other scenarios.
function dedicated(test, settings) {
  return async h => {
    const client = new h.McpClient(h.asideHome, h.tracker, undefined, { env: settings?.(h) });
    try {
      await client.initialize();
      await test(h, session(client));
    } finally { await client.close(); }
  };
}

async function screenshotRecovery(h, s) {
  const capture = await borrow(h, s);
  await screenshotPreflight(s, capture);
  await s.finish(capture.lease.task);
  await capture.page.close();
  for (const end of ["stop", "navigate"]) {
    const p = await borrow(h, s);
    const { task, item } = p.lease;
    await p.act("click", { target: "#other" });
    const args = { page: p.current.page, key: key(),
      fn: "() => { document.querySelector('output').textContent='Committed'; throw Error('Interrupted') }" };
    const error = await s.error("evaluate", args, "SCRIPT_ERROR");
    assert.equal(error.effect, "unknown");
    assert.ok(!error.page && error.receipt);
    assert.equal(await p.page.locator("output").innerText(), "Committed");
    const result = await s.ok("outcome", { receipt: error.receipt, expect: { tool: "evaluate", args } });
    const op = result.operation;
    assert.deepEqual([result.match, op.state, op.effect, op.next], ["same", "settled", "unknown", "reconcile"]);
    assert.ok(!op.page);
    const status = await s.ok("status", { task });
    assert.ok(Buffer.byteLength(JSON.stringify(status)) <= 1024);
    const row = status.members.find(r => r.item === item);
    assert.ok(row.inspectPage && row.inspectPage !== args.page && !row.page && !row.review && !row.proof);
    const page = row.inspectPage;
    assert.match((await s.ok("inspect", { page, kind: "text" })).text, /Committed/);
    assert.ok((await s.ok("inspect", { page, kind: "exists", target: "#pay" })).exists);
    const tree = await inspectSeries(s.member({ page }), {}, 1024);
    assert.ok(tree.pages > 1 && tree.nodes.some(n => n.role === "link"));
    assert.ok(tree.nodes.every(n => !n.link && !n.replaceRef));
    for (const options of [{ kind: "links" }, { kind: "diff", base: tree.version }, { cache: true }])
      await s.error("inspect", { page, ...options }, "STALE_PAGE");
    await s.error("click", { key: key(), page, target: "#pay" }, "STALE_PAGE");
    await s.error("logs", { page, kind: "console" }, "STALE_PAGE");
    await s.error("review", { task, item, key: key(), review: page }, "UNRESOLVED");
    assert.equal(await p.page.evaluate(() => saved), 0);
    if (end === "navigate") {
      await p.page.goto(h.fixture.baseUrl + "/same");
      await s.error("inspect", { page }, "STALE_PAGE");
    }
    await s.ok("stop", { task });
    await s.error("inspect", { page }, ["STALE_PAGE", "STOPPED"]);
    await p.page.close();
  }
}

async function frameInspection(h, s) {
  const board = await borrow(h, s, "/frame-board");
  await board.page.waitForLoadState("load");
  await frameBoard(board, h, 16384);
  await parallelReads(board);
  await s.finish(board.lease.task);
  await board.page.close();

  const late = await borrow(h, s, "/late-frames");
  await late.page.waitForLoadState("load");
  const tree = await inspectSeries(late, { when: { conditions: [{ text: "Late action 3" }], timeoutMs: 1 },
    find: { query: "Late action" } }, 16384);
  const matches = tree.nodes.filter(n => n.match);
  assert.deepEqual(matches.map(n => n.name), Array.from({ length: 8 }, (_, i) => "Late action " + i));
  assert.equal(tree.frameGaps.length, 2);
  for (const gap of tree.frameGaps) {
    assert.equal(gap.reason, "subframe_omitted");
    assert.ok(gap.frame && gap.parent && gap.ref);
  }
  const target = { ref: matches[3].ref };
  assert.ok((await late.read("inspect", { kind: "exists", target })).exists);
  await late.act("click", { target });
  assert.equal(await late.page.frame({ url: h.fixture.baseUrl + "/late-child#3" })
    .evaluate(() => document.activeElement.textContent), "Late action 3");
  await s.finish(late.lease.task);
  await late.page.close();
}

// Create the layout outside MCP. Every label has a unique loopback URL and a live tab ID.
async function withLayout(h, s, layout, verify) {
  const query = key();
  const setup = await h.sw.evaluate(async ({ layout, base, query }) => {
    const windows = [], ids = {};
    for (const order of layout.split("/")) {
      const win = await chrome.windows.create({ focused: false,
        url: [...order].map(label => base + "/append?" + query + "#" + label) });
      windows.push(win.id);
      for (const [i, tab] of win.tabs.entries()) ids[order[i]] = tab.id;
    }
    const groupId = await chrome.tabs.group({ tabIds: [ids.U], createProperties: { windowId: windows[0] } });
    await chrome.tabGroups.update(groupId, { title: "Original", color: "cyan" });
    return { windows, ids, groupId };
  }, { layout, base: h.fixture.baseUrl, query });
  const { ids, groupId, windows } = setup;
  const live = () => h.sw.evaluate(async ({ windows, groupId }) => {
    const group = await chrome.tabGroups.get(groupId);
    const tabs = (await chrome.tabs.query({})).filter(t => windows.includes(t.windowId))
      .sort((a, b) => a.windowId - b.windowId || a.index - b.index)
      .map(({ id, groupId, windowId, url, pinned, status }) => ({ id, groupId, windowId, url, pinned, status }));
    return { group, tabs, members: tabs.filter(t => t.groupId === groupId).map(t => t.id) };
  }, setup);
  try {
    await h.waitUntil(async () => {
      const { tabs } = await live();
      assert.equal(tabs.length, Object.keys(ids).length);
      assert.ok(tabs.every(t => t.status === "complete" && t.url.includes(query)), JSON.stringify(tabs));
      return true;
    }, 8000, 40, "Append fixture incomplete");
    const tickets = async () => {
      const scan = await s.ok("tabs", { query });
      assert.ok(!scan.more);
      const existing = scan.groups.find(g => g.id === groupId && g.profile === h.profileId)?.ref;
      const append = [..."ABCD"].map(label => scan.tabs.find(t => t.tabId === ids[label])?.tab);
      assert.ok(existing, "Missing native group reference");
      assert.equal(scan.tabs.length, Object.keys(ids).length);
      assert.ok(append.every(Boolean), "Missing candidate ticket");
      return { key: key(), existing, append };
    };
    const before = await live();
    assert.deepEqual(before.members, [ids.U]);
    assert.deepEqual(before.tabs.map(t => t.id), [...layout.replace("/", "")].map(label => ids[label]));
    await verify({ ids, groupId, tickets, live, before });
    const after = await live();
    assert.deepEqual(after.group, before.group);
    assert.deepEqual(after.tabs.find(t => t.id === ids.U), before.tabs.find(t => t.id === ids.U));
    assert.deepEqual((await s.ok("status")).tasks, []);
  } finally {
    await h.sw.evaluate(async ids => {
      for (const id of ids) await chrome.windows.remove(id).catch(() => {});
    }, windows);
  }
}

async function receiptBatch(s, args, reply) {
  const expect = { tool: "group", args };
  const lookup = await s.ok("outcome", { receipt: reply.receipt, expect });
  assert.equal(lookup.match, "same");
  assert.equal(lookup.operation.state, "settled");
  assert.equal(lookup.operation.effect, reply.effect);
  assert.deepEqual(lookup.operation.batch, reply.batch);
  const history = await s.ok("status", { key: args.key });
  assert.deepEqual(history.history.find(r => r.receipt === reply.receipt)?.batch, reply.batch);
  const changed = { ...args, append: args.append.toReversed() };
  const conflict = await s.ok("outcome", { receipt: reply.receipt, expect: { tool: "group", args: changed } });
  assert.equal(conflict.match, "different");
  assert.ok(!conflict.operation.batch);
  sameResponse(reply, await s.raw("group", args));
  await s.error("group", changed, "KEY_CONFLICT");
}

async function orderedAppend(h, s) {
  for (const layout of ["UDCBA", "DCBAU", "DAUCB", "CU/DBAX"]) {
    await withLayout(h, s, layout, async ({ ids, groupId, tickets, live, before }) => {
      const args = await tickets();
      if (layout.includes("/")) args.moveWindow = true;
      const result = await s.ok("group", args);
      const expected = [ids.A, ids.B, ids.C, ids.D];
      assert.deepEqual(result.batch, { verified: true, window: before.group.windowId, groupId, unmanagedCount: 1,
        results: expected.map(tabId => ({ state: "completed", tabId })) });
      assert.deepEqual((await live()).members, [ids.U, ...expected]);
      await receiptBatch(s, args, result);
      assert.deepEqual((await live()).members, [ids.U, ...expected]);
    });
  }

  for (const [layout, code, index] of [
    ["AUC/DBX", "WINDOW_MISMATCH", 1], ["UBADC", "LAST_MEMBER", 1], ["UCD/BA", "LAST_WINDOW_TAB", 1],
  ]) {
    await withLayout(h, s, layout, async ({ ids, tickets, live }) => {
      if (code === "LAST_MEMBER")
        await h.sw.evaluate(async tabIds => chrome.tabs.group({ tabIds,
          createProperties: { windowId: (await chrome.tabs.get(tabIds[0])).windowId } }), [ids.A, ids.B]);
      const original = await live();
      const args = await tickets();
      if (code === "LAST_WINDOW_TAB") args.moveWindow = true;
      const error = await s.error("group", args, code);
      assert.deepEqual([error.stage, error.effect, error.next], ["validate", "none", "fix"]);
      assert.ok(error.reason.includes("append[" + index + "]") && error.reason.includes("No tabs moved"));
      assert.match(error.reason, code === "WINDOW_MISMATCH" ? /moveWindow: true/ : /permanent: true/);
      assert.equal(error.batch.verified, false);
      assert.deepEqual(error.batch.results.map(r => r.code), args.append.map((_, i) => i === index ? code : "NOT_ATTEMPTED"));
      await receiptBatch(s, args, error);
      assert.deepEqual(await live(), original);
      if (code === "WINDOW_MISMATCH") {
        const fixed = await s.ok("group", { ...args, key: key(), moveWindow: true });
        assert.ok(fixed.batch.verified);
        assert.deepEqual((await live()).members, [ids.U, ids.A, ids.B, ids.C, ids.D]);
      }
    });
  }
}

async function appendInterruption(h, s) {
  for (const index of [1, 0]) {
    await withLayout(h, s, "DCBAU", async ({ ids, groupId, tickets, live }) => {
      const args = await tickets();
      const selected = [ids.A, ids.B, ids.C, ids.D];
      // Lose exactly one acknowledgment after Chrome has committed the real group change.
      await h.sw.evaluate(({ groupId, interrupt }) => {
        const original = chrome.tabs.group;
        const calls = [];
        globalThis.appendProbe = { calls, restore: () => { chrome.tabs.group = original; delete globalThis.appendProbe; } };
        chrome.tabs.group = async options => {
          const result = await original.call(chrome.tabs, options);
          if (options.groupId === groupId) {
            calls.push(...options.tabIds);
            if (options.tabIds.includes(interrupt)) throw Error("Synthetic lost acknowledgment");
          }
          return result;
        };
      }, { groupId, interrupt: selected[index] });
      try {
        const error = await s.error("group", args);
        assert.equal(error.effect, index ? "partial" : "unknown");
        assert.equal(error.next, "reconcile");
        assert.equal(error.batch.verified, false);
        assert.deepEqual(error.batch.results, selected.map((tabId, i) => i < index ? { tabId, state: "completed" } :
          i === index ? { tabId, state: "unknown", code: "OUTCOME_UNKNOWN" } :
            { tabId, state: "failed", code: "NOT_ATTEMPTED" }));
        const committed = selected.slice(0, index + 1);
        const actual = await live();
        assert.deepEqual(actual.members, [ids.U, ...committed]);
        assert.deepEqual(actual.tabs.map(t => t.id), [...selected.slice(index + 1).reverse(), ids.U, ...committed]);
        await receiptBatch(s, args, error);
        assert.deepEqual(await live(), actual);
        assert.deepEqual(await h.sw.evaluate(() => appendProbe.calls), committed);
      } finally { await h.sw.evaluate(() => appendProbe.restore()); }
    });
  }
}

export const attachedCases = {
  "attached-complete-discovery": discovery,
  "attached-dynamic-occlusion": occlusion,
  "attached-edit-guards": edits,
  "attached-replace-and-focus": identity,
  "attached-same-document-close": drafts,
  "attached-beforeunload-late-close": lateClose,
  "attached-native-delivery": delivery,
  "attached-popup-origin": popup,
  "attached-stop-in-flight": stopInFlight,
  "attached-cross-connection-and-review": crossConnection,
  "attached-sensitive-draft": sensitiveDraft,
  "attached-screenshot-recovery": dedicated(screenshotRecovery, smallBudget),
  "attached-frame-inspection": frameInspection,
  "attached-ordered-append": dedicated(orderedAppend),
  "attached-append-interruption": dedicated(appendInterruption),
  "attached-two-profiles-and-revoke": profiles,
};
export async function runScenarios(h) {
  const s = session(h.client);
  if (h.watch) return h.runCase("attached-headed-watch", () => watch(h, s));
  let passed = true;
  for (const [i, [name, test]] of Object.entries(attachedCases).entries()) {
    if ((h.core && i >= 4) || (h.extra && i < 4)) continue;
    passed = await h.runCase(name, () => test(h, s)) && passed;
  }
  return passed;
}
