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

async function discovery(h, s) {
  if (windows) verifyDoctor([h.profileId]);
  const page = await borrow(h, s);
  const { task, item } = page.lease;
  await page.act("click", { target: "#pay" });
  assert.deepEqual(await page.page.evaluate(() => [early, saved]), [[["pointerdown", "pay"], ["click", "pay"]], 1]);
  assert.ok((await h.getTabInfo(h.sw, h.deskTabId)).active);
  const release = await s.write("release", { task, item });
  assert.ok(release.report.pages.some(p => p.item === item && p.detached && p.retained));
  const row = (await h.findAll(s.client)).tabs.find(t => t.tabId === page.tabId);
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
      const row = (await s.ok("status", { task })).members.find(r => r.item === item);
      const review = failure.review ?? row.review;
      assert.ok(review);
      await s.error("review", { task, item, key: key(), review: key() });
      await s.ok("inspect", { page: row.page ?? failure.page ?? page });
      const result = await s.raw("review", { task, item, key: key(), review });
      if (result.ok) assert.notEqual(result.page, page);
      else assert.ok(["HUMAN_ACTIVE", "NOT_RETURNED", "UNRESOLVED"].includes(result.code));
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
  await p.page.evaluate(() => { window.open("/doc", "_blank"); });
  await h.waitUntil(async () => {
    const state = await s.ok("status", { task, from: action.key, opener: item });
    const candidate = state.members.find(m => m.access === "popup");
    if (!candidate) return false;
    assert.equal(candidate.reason, "ORIGIN_UNCONFIRMED");
    assert.ok(candidate.tab && !candidate.originKey && !candidate.page);
    return true;
  }, 5000, 100, "No unconfirmed popup candidate");
  await s.finish(task);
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

export const attachedCases = {
  "attached-complete-discovery": discovery,
  "attached-dynamic-occlusion": occlusion,
  "attached-edit-guards": edits,
  "attached-replace-and-focus": identity,
  "attached-same-document-close": drafts,
  "attached-beforeunload-late-close": lateClose,
  "attached-native-delivery": delivery,
  "attached-popup-origin": popup,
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
