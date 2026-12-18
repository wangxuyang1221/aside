import assert from "node:assert/strict";
import { foreground, nativeHosts, observe, verifyDoctor, windows } from "./windows.mjs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { readdirSync, statSync } from "node:fs";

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

export async function runScenarios(h) {
  let client;
  const { sw, context, fixture, deskTabId, deskWindowId, profileId, asideHome, headed,
    runCase, tracker, verify, sleep, nextOp, findAll, waitUntil, getTabInfo, getWindowInfo,
    readPageState, getGroupInfo, extractRef, openTrackedTab, McpClient } = h;
  const { baseUrl } = fixture;
  const mac = headed && process.platform === "darwin";
  const { browser } = h;
  const front = () => !headed || (browser && foregroundApp(browser.pid, false));
  async function focus(id) {
    if (mac) {
      verify(browser, "Could not identify this run's Chrome for Testing PID.");
      foregroundApp(browser.pid, true);
    }
    await sw.evaluate(windowId => chrome.windows.update(windowId, { focused: true }), deskWindowId);
    await activate(id);
    await waitUntil(async () => front() && (await getWindowInfo(sw, deskWindowId)).focused &&
      (await getTabInfo(sw, id)).active, 6000, 200, "The test window did not gain actual foreground focus.");
  }
  const activate = id => sw.evaluate(tabId => chrome.tabs.update(tabId, { active: true }), id);
  const open = path => openTrackedTab(context, sw, baseUrl + path);
  const row = async (tabId, c = client, profile = profileId) => {
    const inventory = await findAll(c);
    const found = inventory.tabs.find(r => r.profile === profile && r.tabId === tabId);
    if (!found) {
      const coverage = inventory.coverage.find(p => p.profile === profile);
      const state = !coverage ? "absent" : coverage.online ? "online" : coverage.reason;
      verify(false, "Missing original tab (profile=" + state + ", tabs=" + inventory.tabs.length + ")");
    }
    return found;
  };
  const begin = async (args = {}, c = client) => (await c.callToolOk("begin", {
    profile: profileId, window: deskWindowId, ...args,
  })).task;
  const end = (task, action = { kind: "finish" }, c = client) =>
    c.callToolOk("end", { task, op: nextOp(), action });
  const group = (task, action, c = client) => c.callToolOk("group", { task, op: nextOp(), action });
  const bindArgs = (task, tab) => ({ source: { kind: "tab", task, tab }, op: nextOp() });
  const borrow = (task, tab, c = client) => c.callToolOk("bind", bindArgs(task, tab));
  const create = (task, url, keep = "result", c = client) =>
    c.callToolOk("bind", { source: { kind: "new", task, url, keep }, op: nextOp() });
  const claim = async (task, id, c = client) => {
    const result = await borrow(task, (await row(id, c)).tab, c);
    assert.equal(result.tabId, id, "Claim changed tab identity");
    return result;
  };
  const status = (task, popup) => client.callToolOk("status", { task, popup });
  const snap = (tab, args = {}) => client.callToolOk("snapshot", { tab, ...args });
  const waitText = (tab, value) => snap(tab, { wait: { kind: "all", conditions: [{ test: "text", value }], ms: 5000 } });
  const ref = (snapshot, role, label) => ({ by: "ref", value: extractRef(snapshot, role, label) });
  const target = (snapshot, role = "button", label = "Record check") => ({
    view: snapshot.view, at: ref(snapshot, role, label), op: nextOp(), gesture: { kind: "click" },
  });
  const follow = (snapshot, label) => ({
    view: snapshot.view, to: { kind: "link", target: ref(snapshot, "link", label), where: "new" }, op: nextOp(),
  });
  const click = async (tab, label) => client.callToolOk("pointer", target(await snap(tab), "button", label));
  const newMember = async (task, result) => {
    assert.ok(result.newTab, "Missing new tab after link follow");
    const member = (await status(task)).tabs.find(t => t.tab === result.newTab);
    assert.equal(member?.access, "control");
    return member;
  };
  const events = () => sw.evaluate(() => globalThis.__asideProbe.events);
  const reset = () => sw.evaluate(() => { globalThis.__asideProbe.events.length = 0; });
  const attached = id => sw.evaluate(async tabId => {
    return chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo").then(() => true, () => false);
  }, id);
  const connected = async id => {
    const actions = (await events()).filter(e => e.tabId === id && ["attach", "detach", "detached"].includes(e.method));
    return actions.at(-1)?.method === "attach";
  };
  const noFocusChange = async id => {
    assert.equal((await getTabInfo(sw, id)).active, true, "Chrome activated a different tab");
    assert.equal((await getWindowInfo(sw, deskWindowId)).focused, true, "Window lost focus");
    assert.ok(front(), "The desktop switched away from Chrome for Testing");
    assert.deepEqual((await events()).filter(e => e.method === "active" && e.tabId !== id ||
      e.method === "focus" && e.detail !== deskWindowId), [], "Unexpected Chrome activation");
  };
  let ok = true;
  async function scenario(name, fn) {
    ok = await runCase(name, async () => {
      const before = new Set(context.pages());
      client = new McpClient(asideHome, tracker);
      try {
        await client.initialize();
        await reset();
        return await fn();
      } finally {
        await sw.evaluate(() => {
          const probe = globalThis.__asideProbe;
          probe.gate = probe.failure = null;
          probe.resume?.();
          probe.resume = null;
        }).catch(() => {});
        await client.close();
        for (const page of context.pages()) if (!before.has(page)) await page.close().catch(() => {});
        await activate(deskTabId).catch(() => {});
      }
    }) && ok;
  }
  await installProbe(sw);

  async function playVideo(page, videoPage) {
    await click(page, "Play saved item");
    const state = () => videoPage.evaluate(() => {
      const video = document.querySelector("video");
      return { playing: !video.paused && !video.ended, time: video.currentTime, frames: video.getVideoPlaybackQuality().totalVideoFrames,
        focus: document.hasFocus(), visibility: document.visibilityState, doc: window.__docToken };
    });
    const start = await waitUntil(async () => {
      const s = await state();
      return s.playing && s.time > 0 && s;
    }, 5000, 100, "Video never started playing.");
    return { start, state };
  }

  if (h.watch) {
    await scenario("attached-headed-watch", async () => {
      const video = await open("/video/beta");
      await focus(video.tabId);
      await reset();
      const task = await begin();
      const { tab: page } = await claim(task, video.tabId);
      const { start, state } = await playVideo(page, video.page);
      const empty = await begin();
      const short = (await row(deskTabId)).tab;
      const scan = await client.callToolOk("tabs", { limit: 1 });
      assert.ok(short && scan.next && (await client.callToolOk("status")).tasks.includes(empty));
      await noFocusChange(video.tabId);
      const started = Date.now();
      console.log("watch started", JSON.stringify({ tab: video.tabId, windowFocused: true,
        frontmost: front(), documentFocused: start.focus, videoTime: start.time, idleSeconds: 905 }));
      let previous = start;
      for (let n = 1; n <= 15; ++n) {
        await sleep(60_000 + (n === 15 ? 5000 : 0));
        const s = await state();
        const focused = (await getWindowInfo(sw, deskWindowId)).focused;
        console.log("watch", JSON.stringify({ minute: n, time: s.time, frames: s.frames,
          documentFocused: s.focus, visible: s.visibility, focused, frontmost: front(),
          active: (await getTabInfo(sw, video.tabId)).active }));
        verify(s.doc === start.doc && s.playing && s.time > previous.time, "Video halted or original document changed.");
        previous = s;
      }
      verify(Date.now() - started > 900_000 && previous.time - start.time > 900, "Less than 15 minutes of playback.");
      const live = await client.callToolOk("status");
      assert.deepEqual(live.tasks, [task], "The idle empty task was not collected or a live task was lost");
      await client.callToolError("tabs", { cursor: scan.next }, "STALE_CURSOR");
      await client.callToolError("bind", bindArgs(task, short), "STALE_CANDIDATE");
      verify((await row(video.tabId)).owner?.own && await connected(video.tabId), "Idle session lost its owner or debugger.");
      await click(page);
      assert.equal((await readPageState(video.page)).clickCount, 1);
      await end(task);
      verify(!(await connected(video.tabId)) && !(await attached(video.tabId)) && (await state()).playing, "Finish did not detach cleanly and leave video playing.");
      return "seconds=" + Math.floor((Date.now() - started) / 1000);
    });
    return ok;
  }

  const add = (task, tab, c = client) => group(task, { kind: "add", tab }, c);
  const seal = (task, expected, c = client) =>
    group(task, { kind: "seal", includeBorrowed: true, expected }, c);
  const nativeGroup = async tabId => sw.evaluate(async id => {
    const groupId = await chrome.tabs.group({ tabIds: [id] });
    await chrome.tabGroups.update(groupId, { title: "Existing project", color: "red" });
    return groupId;
  }, tabId);
  const reference = (inventory, groupId) => {
    const ref = inventory.groups.find(g => g.id === groupId && g.profile === profileId)?.ref;
    verify(typeof ref === "string" && ref, "Missing groupRef for existing group.");
    return ref;
  };
  if (windows && headed) await scenario("attached-windows-minimized", async () => {
    const page = await open("/same");
    await focus(deskTabId);
    const { pid, hwnd } = foreground();
    assert.equal(pid, browser.pid);
    const set = state => sw.evaluate(([id, state]) => chrome.windows.update(id, { state }), [deskWindowId, state]);
    const original = await sw.evaluate(async id => (await chrome.windows.get(id)).state, deskWindowId);
    try {
      await set("minimized");
      observe("minimized", hwnd, pid);
      await reset();
      const task = await begin();
      const lease = await claim(task, page.tabId);
      await click(lease.tab);
      await end(task);
      assert.equal((await readPageState(page.page)).clickCount, 1);
      assert.equal((await getTabInfo(sw, deskTabId)).active, true);
      observe("minimized", hwnd, pid);
      assert.deepEqual((await events()).filter(e => e.method === "focus" && e.detail === deskWindowId), []);
    } finally { await set(original); }
  });

  await scenario("attached-direct-show", async () => {
    const original = await open("/home");
    const id = original.tabId;
    await original.page.locator("#draft").fill("preserve-during-show");
    const before = await readPageState(original.page);
    const gid = await nativeGroup(id);
    const layout = await getGroupInfo(sw, gid);
    await focus(deskTabId);
    const dimensions = () => sw.evaluate(async id => {
      const { top, left, width, height } = await chrome.windows.get(id);
      return { top, left, width, height };
    }, deskWindowId);
    const size = await dimensions();
    await reset();
    const { tab } = await row(id);
    const args = { tab, op: nextOp() };
    const start = Date.now();
    const shown = await client.callToolOk("show", args);
    assert.ok(shown.shown && shown.active && shown.focused && shown.at >= start && shown.at <= Date.now());
    assert.equal(shown.tabId, id);
    assert.equal(shown.window, deskWindowId);
    assert.equal((await getTabInfo(sw, id)).active, true);
    assert.ok(front() && (await getWindowInfo(sw, deskWindowId)).focused);
    assert.deepEqual((await events()).filter(e => e.method === "update").map(e => e.tabId), [id]);
    await activate(deskTabId);
    const offset = (await events()).length;
    assert.deepEqual(await client.callToolOk("show", args), shown);
    const receipt = await client.callToolOk("receipt", { scope: tab, op: args.op });
    assert.equal(receipt.state, "settled");
    assert.equal(receipt.effect, "done");
    await client.callToolError("show", { tab, op: nextOp() }, "STALE_CANDIDATE");
    assert.equal((await getTabInfo(sw, deskTabId)).active, true);
    assert.deepEqual((await events()).slice(offset).filter(e => e.method === "update"), []);
    assert.deepEqual((await events()).filter(e => ["group", "create", "created", "attach"].includes(e.method)), []);
    assert.deepEqual((await client.callToolOk("status")).tasks, []);
    assert.equal((await row(id)).owner, undefined);
    assert.deepEqual(await dimensions(), size);
    assert.deepEqual(await readPageState(original.page), before);
    assert.equal((await getTabInfo(sw, id)).groupId, gid);
    assert.deepEqual(await getGroupInfo(sw, gid), layout);
    return "direct show updates=1, replays=0, attaches=0, remaining tasks=0";
  });

  await scenario("attached-show-user-interruption", async () => {
    const original = await open("/issue");
    await focus(deskTabId);
    const { tab } = await row(original.tabId);
    await reset();
    await sw.evaluate(() => { globalThis.__asideProbe.gate = "update"; });
    const args = { tab, op: nextOp() };
    const pending = client.callToolOk("show", args);
    void pending.catch(() => {});
    await waitUntil(async () => (await events()).some(e => e.method === "held" && e.tabId === original.tabId),
      3000, 20, "Show did not activate the target.");
    await activate(deskTabId);
    await sw.evaluate(() => globalThis.__asideProbe.resume());
    const shown = await pending;
    assert.ok(!shown.shown && !shown.active && shown.reason);
    assert.equal((await client.callToolOk("receipt", { scope: tab, op: args.op })).effect, "partial");
    assert.deepEqual(await client.callToolOk("show", args), shown);
    assert.deepEqual((await events()).filter(e => e.method === "update").map(e => e.tabId), [original.tabId, deskTabId]);
    assert.equal((await getTabInfo(sw, deskTabId)).active, true);
    assert.deepEqual((await client.callToolOk("status")).tasks, []);
  });

  for (const busy of [false, true]) {
    await scenario(busy ? "attached-debugger-busy" : "attached-acquire-failure", async () => {
      const original = await open("/issue");
      const { tabId } = original;
      await original.page.locator("#draft").fill("preserve-across-attach-failure");
      const before = await readPageState(original.page);
      const task = await begin();
      const layout = await add(task, (await row(tabId)).tab);
      await sw.evaluate(failure => { globalThis.__asideProbe.failure = failure; }, { tabId, busy });
      const args = bindArgs(task, layout.tab);
      const failure = await client.callToolError("bind", args, busy ? "DEBUGGER_BUSY" : "ATTACH_FAILED");
      assert.match(failure.stage, /attach/i);
      assert.ok(failure.pages.some(p => p.tabId === tabId && p.retained), "Failed attach lost tab " + tabId + ": " + JSON.stringify(failure.pages));
      assert.deepEqual(await client.callToolError("bind", args), failure);
      assert.equal((await events()).filter(e => e.method === "attach").length, 1);
      const receipt = await client.callToolOk("receipt", { scope: task, op: args.op });
      assert.equal(receipt.cause, failure.code);
      assert.equal(receipt.stage, failure.stage);
      assert.equal(receipt.state, "settled");
      assert.ok(receipt.report.pages.some(p => p.tabId === tabId && p.retained));
      assert.equal(await attached(tabId), false);
      const remaining = (await status(task)).tabs.filter(t => t.tabId === tabId);
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].access, "layout");
      await client.callToolError("snapshot", { tab: remaining[0].tab });
      await client.callToolError("show", { tab: failure.pages[0].item, op: nextOp() });
      assert.equal((await getTabInfo(sw, tabId)).groupId, layout.group);
      const resumed = await borrow(task, remaining[0].tab);
      assert.equal(resumed.tabId, tabId);
      await end(task);
      assert.deepEqual(await readPageState(original.page), before);
      assert.equal(await attached(tabId), false);
    });
  }

  await scenario("attached-shared-foreground", async () => {
    const home = await open("/home");
    const id = home.tabId;
    await focus(id);
    const before = await readPageState(home.page);
    const initial = await row(id);
    verify(initial.active && initial.control && (await findAll(client)).windows.some(w =>
      w.profile === profileId && w.id === initial.window && w.focused), "Active inventory disagrees with Chrome.");
    const read = await client.callToolOk("read", { tab: initial.tab });
    verify(read.tab === initial.tab && read.text.includes("Repository Home"), "Read must not grant control.");
    await reset();
    const task = await begin();
    const { tab: page } = await claim(task, id);
    verify(await connected(id) && await attached(id), "No extension debugger attachment observed on the claimed tab.");
    const edit = home.page.locator("#draft");
    await edit.fill("human");
    const observed = await snap(page, { values: true });
    verify(observed.nodes.some(n => n.role === "textbox" && n.value === "human"), "Snapshot missed human input.");
    await client.callToolOk("fill", { view: observed.view, op: nextOp(), fields: [
      { target: ref(observed, "textbox", "Draft note"), value: { kind: "text", text: "agent" } },
    ] });
    assert.equal(await edit.inputValue(), "agent");
    const priority = await snap(page);
    await client.callToolOk("fill", { view: priority.view, op: nextOp(), fields: [
      { target: ref(priority, "combobox", "Priority"), value: { kind: "select", values: ["High"] } },
    ] });
    assert.equal(await home.page.locator("#priority").inputValue(), "High");
    await edit.fill("human-final");
    const selected = await home.page.evaluate(() => ({ focused: document.hasFocus(), input: document.activeElement.id }));
    verify(selected.focused && selected.input === "draft", "Draft did not retain input focus.");
    await noFocusChange(id);

    await activate(deskTabId);
    await reset();
    const background = await home.page.evaluate(() => ({ focused: document.hasFocus(), visibility: document.visibilityState }));
    const action = target(await snap(page));
    const performed = await client.callToolOk("pointer", action);
    assert.deepEqual(await client.callToolOk("pointer", action), performed);
    await client.callToolError("pointer", { ...action, at: { by: "ref", value: "different-node" } }, "OP_CONFLICT");
    const receipt = await client.callToolOk("receipt", { scope: task, op: action.op });
    assert.equal(receipt.state, "settled");
    assert.equal(receipt.effect, "done");
    await noFocusChange(deskTabId);
    const after = await readPageState(home.page);
    assert.equal(after.clickCount, 1);
    assert.equal(after.docToken, before.docToken);
    assert.equal(after.draft, "human-final");
    await activate(id);
    await home.page.locator("#action").click();
    await click(page);
    await home.page.evaluate(() => window.scrollTo(0, 322));
    await reset();
    await end(task);
    const final = await readPageState(home.page);
    verify(!(await attached(id)), "Debugger remained attached after finish.");
    verify(await sw.evaluate(() => globalThis.__asideProbe.upstream && !globalThis.__asideProbe.legacy &&
      !performance.getEntriesByType("resource").some(entry => entry.name.endsWith("/cdp.js"))),
      "Did not observe ClientSession → OwnedTab exclusively at Chrome dispatch.");
    verify(final.scrollY === 322 && final.clickCount === 3 && final.docToken === before.docToken &&
      final.draft === "human-final", "Finish lost human edits, scroll or document.");
    await noFocusChange(id);
    return JSON.stringify({ headed, tab: id, upstream: true, selected, background, clicks: final.clickCount, scrollY: final.scrollY });
  });

  await scenario("attached-existing-group-and-continuation", async () => {
    const issues = await open("/issue");
    const groupId = await nativeGroup(issues.tabId);
    const home = await open("/home");
    await focus(home.tabId);
    const original = await getGroupInfo(sw, groupId);
    const originals = [issues, home];
    const states = [];
    for (const tab of originals) {
      await tab.page.locator("#draft").fill("draft-" + tab.tabId);
      states.push(await readPageState(tab.page));
    }
    assert.equal((await getTabInfo(sw, home.tabId)).groupId, -1, "Home started grouped.");
    await reset();
    const inventory = await findAll(client);
    const groupRef = reference(inventory, groupId);
    const task = await begin({ group: { kind: "existing", ref: groupRef } });
    const expected = [];
    for (const { tabId } of originals) {
      const candidate = inventory.tabs.find(r => r.tabId === tabId).tab;
      const member = await add(task, candidate);
      assert.equal(member.tabId, tabId);
      assert.equal(member.group, groupId);
      const layout = (await status(task)).tabs.find(t => t.tab === member.tab);
      assert.equal(layout?.active, tabId === home.tabId, "Status must read back active state");
      if (tabId === issues.tabId) assert.equal(member.placement, "alreadyGrouped");
      assert.equal(layout.access, "layout");
      assert.equal(layout.item, member.item);
      expected.push(member.tab);
    }
    const kept = await seal(task, expected);
    const finished = await end(task);
    const delivered = await findAll(client);
    for (const [index, tab] of originals.entries()) {
      const id = tab.tabId;
      const entry = delivered.tabs.find(r => r.tabId === id);
      verify(entry && !entry.owner && entry.group === groupId, "Original missing or still held after delivery.");
      verify(kept.members.includes(expected[index]) &&
        finished.pages.some(m => m.tabId === id && m.retained && m.group === groupId), "Missing delivery receipt.");
      assert.deepEqual(await readPageState(tab.page), states[index]);
      const info = await getTabInfo(sw, id);
      assert.equal(info.groupId, groupId);
      assert.equal(info.active, id === home.tabId);
    }
    await noFocusChange(home.tabId);
    const unexpected = (await events()).filter(e => ["created", "create", "attach"].includes(e.method));
    assert.deepEqual(unexpected, [], "Pure grouping opened a page or attached a debugger");
    assert.equal(finished.delivered, true);
    for (const tab of originals) verify(!(await attached(tab.tabId)), "Layout-only member has a debugger.");
    assert.deepEqual(await getGroupInfo(sw, groupId), original);
    console.log("pure group", { groupId, tabIds: originals.map(t => t.tabId), created: 0, attached: 0 });

    // Another task already controls an unrelated member. It keeps control after delivery.
    const other = await open("/doc");
    await sw.evaluate(({ id, groupId }) => chrome.tabs.group({ tabIds: [id], groupId }), { id: other.tabId, groupId });
    const otherState = await readPageState(other.page);
    const owner = await begin({ group: { kind: "existing", ref: groupRef } });
    const otherClaim = await claim(owner, other.tabId);
    const peer = new McpClient(asideHome, tracker);
    try {
      await peer.initialize();
      await focus(home.tabId);
      await reset();
      const followup = await begin({ group: { kind: "existing", ref: reference(await findAll(peer), groupId) } }, peer);
      const result = await create(followup, baseUrl + "/research-1", "result", peer);
      const receipt = await seal(followup, [result.tab], peer);
      const done = await end(followup, undefined, peer);
      const ids = originals.map(t => t.tabId).concat(other.tabId);
      for (const report of [receipt, done]) {
        assert.deepEqual(report.unmanaged.map(m => m.tabId ?? m).sort(), [...ids].sort(), "Unmanaged group members omitted");
      }
      assert.equal(done.delivered, true);
      assert.equal((await events()).filter(e => e.method === "created").length, 1);
      assert.equal((await getTabInfo(sw, result.tabId)).groupId, groupId);
      assert.deepEqual(await getGroupInfo(sw, groupId), original);
      for (const [index, tab] of originals.entries()) {
        assert.deepEqual(await readPageState(tab.page), states[index]);
        assert.equal((await getTabInfo(sw, tab.tabId)).groupId, groupId);
      }
      assert.deepEqual(await readPageState(other.page), otherState);
      verify((await row(other.tabId, peer)).owner, "Another task lost its member.");
      await click(otherClaim.tab);
      assert.equal((await readPageState(other.page)).clickCount, 1);
      await noFocusChange(home.tabId);
      await end(owner);
      return "group=" + groupId + ", added=" + result.tabId + ", unmanaged=3";
    } finally {
      await peer.close();
    }
  });

  for (const phase of ["seal", "finish"]) {
    await scenario("attached-partial-" + phase, async () => {
      const first = await open("/home");
      const second = await open("/issue");
      const task = await begin();
      const a = await add(task, (await row(first.tabId)).tab);
      const b = await add(task, (await row(second.tabId)).tab);
      assert.equal(a.group, b.group);
      verify(a.group >= 0, "First add did not create a real group.");
      const expected = [a.tab, b.tab];
      if (phase === "finish") await seal(task, expected);
      await sw.evaluate(id => chrome.tabs.ungroup(id), second.tabId);
      if (phase === "seal") {
        const failure = await client.callToolError("group", {
          task, op: nextOp(), action: { kind: "seal", includeBorrowed: true, expected },
        }, "DELIVERY_MISMATCH");
        verify(failure.pages?.some(p => p.item === b.item && p.reason),
          "Missing promised member lacks a per-page explanation.");
        await end(task);
      } else {
        const op = nextOp();
        const failure = await client.callToolError("end", { task, op, action: { kind: "finish" } }, "DELIVERY_MISMATCH");
        assert.ok(failure.pages.some(p => p.item === b.item && p.reason));
        const { report } = await client.callToolOk("receipt", { scope: task, op });
        verify(report.delivered === false && report.pages.some(p => p.item === b.item &&
          p.group === -1 && p.disposition !== "kept-group"), "Missing promised member did not trigger partial delivery.");
      }
      assert.equal((await getTabInfo(sw, second.tabId)).groupId, -1, "User layout was overwritten");
    });
  }

  await scenario("attached-favorites-reorder-and-show-once", async () => {
    const login = await open("/login");
    await login.page.close();
    const origin = await open("/portal");
    await focus(origin.tabId);
    const task = await begin();
    const { tab: page } = await claim(task, origin.tabId);
    await click(page, "Account menu");
    await client.callToolOk("pointer", target(await snap(page), "link", "My Favorites"));
    await waitText(page, "Personal Favorites: user-42");
    const saved = await readPageState(origin.page);
    const reorder = origin.page.getByRole("button", { name: "Save Beta again" });
    await reset();
    function order(snapshot) {
      assert.ok(snapshot.nodes.some(n => (n.name ?? n.text)?.includes("Saved most recently first")));
      return snapshot.nodes.filter(n => n.role === "link" && n.name?.startsWith("Saved Item ")).map(n => n.name);
    }
    async function rejectStaleFirstItem(name) {
      const before = await snap(page);
      assert.deepEqual(order(before), ["Saved Item Alpha", "Saved Item Beta"]);
      const stale = name === "navigate" ? follow(before, "Saved Item Alpha") : target(before, "link", "Saved Item Alpha");
      await reorder.click();
      await client.callToolError(name, stale, "STALE_REF");
      const after = await readPageState(origin.page);
      assert.equal(after.href, saved.href, name + " navigated the favorites tab.");
      assert.equal(after.docToken, saved.docToken, name + " replaced the favorites document.");
      assert.equal((await events()).filter(e => e.method === "created").length, 0, name + " opened a tab.");
      const current = await snap(page);
      assert.deepEqual(order(current), ["Saved Item Beta", "Saved Item Alpha"]);
      return current;
    }
    const reordered = await rejectStaleFirstItem("navigate");
    // The fixture swaps both links in place. Restore Alpha before taking an independent click snapshot.
    await client.callToolOk("pointer", target(reordered, "button", "Save Beta again"));
    const current = await rejectStaleFirstItem("pointer");
    const result = await newMember(task, await client.callToolOk("navigate", follow(current, "Saved Item Beta")));
    await waitText(result.tab, "Saved Item Beta");
    const video = context.pages().find(p => p.url() === baseUrl + "/video/beta");
    verify(video && (await getTabInfo(sw, result.tabId)).url === video.url(), "Video ID and actual result disagree.");
    await noFocusChange(origin.tabId);
    assert.equal((await events()).filter(e => e.method === "created").length, 1);
    const show = { tab: result.tab, op: nextOp("show") };
    const receipt = await client.callToolOk("show", show);
    verify(receipt.shown && receipt.active && receipt.focused && receipt.tabId === result.tabId, "Show did not confirm selected tab and focused window.");
    verify((await getTabInfo(sw, result.tabId)).active && (await getWindowInfo(sw, deskWindowId)).focused &&
      front(), "Chrome did not show result.");
    const { state, start } = await playVideo(result.tab, video);
    await activate(origin.tabId);
    await reset();
    await client.callToolOk("show", show);
    await click(result.tab);
    await noFocusChange(origin.tabId);
    await end(task);
    assert.equal((await readPageState(origin.page)).docToken, saved.docToken);
    assert.equal((await readPageState(video)).clickCount, 1);
    // The fixture produces 5 fps. Finish can complete before the next frame.
    const final = await waitUntil(async () => {
      const s = await state();
      return (!s.playing || s.doc !== start.doc || s.time > start.time) && s;
    }, 2500, 50, "Playback did not advance after finish.");
    verify(final.playing && final.time > start.time && final.doc === start.doc, "Playback or document lost after finish.");
    assert.equal((await getTabInfo(sw, result.tabId)).active, false);
    await noFocusChange(origin.tabId);
    return "source=" + origin.tabId + ", result=" + result.tabId + ", video=beta, playing=" + final.playing;
  });

  const idle = id => waitUntil(async () => !(await row(id)).owner, 6000, 100, "Stopped tab remained occupied.");
  const rejected = ["USER_STOPPED", "TASK_ENDED", "STALE", "DETACHED", "OUTCOME_UNKNOWN"];
  const checkNoNewWrites = async offset => {
    const bad = (await events()).slice(offset).filter(e =>
      ["create", "group", "attach", "update"].includes(e.method) ||
      e.method === "sendCommand" && /^(Input\.|Page\.navigate|Page\.reload|Target\.createTarget|Runtime\.(evaluate|callFunctionOn))/.test(e.detail));
    assert.deepEqual(bad, [], "After stop, the extension dispatched a new write-capable command");
  };

  async function blockedClick(original, page) {
    // Force an actual actionability wait. A disabled button cannot receive a click.
    await original.page.evaluate(() => { document.querySelector("#action").disabled = true; });
    const args = target(await snap(page));
    const offset = (await events()).length;
    let settled = false;
    const pending = client.callToolRaw("pointer", args).finally(() => { settled = true; });
    await waitUntil(async () => (await events()).slice(offset).filter(e => e.tabId === original.tabId &&
      e.detail === "Runtime.callFunctionOn").length >= 2, 2500, 30, "No in-flight Playwright action observed.");
    verify(!settled, "Click settled before the simulated user action.");
    return { args, pending };
  }
  await scenario("attached-shared-pending-action", async () => {
    const original = await open("/home");
    const before = await readPageState(original.page);
    await focus(original.tabId);
    await reset();
    const task = await begin();
    const { tab: page } = await claim(task, original.tabId);
    const first = await blockedClick(original, page);
    await original.page.locator("#draft").fill("human-during-wait");
    assert.equal((await getTabInfo(sw, original.tabId)).active, true);
    // The observer selects an existing tab while the first button is still disabled.
    await activate(deskTabId);
    assert.equal((await getTabInfo(sw, deskTabId)).active, true);
    await original.page.evaluate(() => { document.querySelector("#action").disabled = false; });
    verify(!(await first.pending).isError, "User input canceled an in-flight action.");
    const firstClicks = (await readPageState(original.page)).clickCount;
    assert.equal(firstClicks, 1);
    const inputs = async () => (await events()).filter(e => e.method === "sendCommand" && e.detail.startsWith("Input."));
    const firstWrites = await inputs();
    assert.ok(firstWrites.length > 0, "No input reached the original tab");
    const stale = await blockedClick(original, page);
    await original.page.evaluate(() => {
      history.pushState({}, "", "/home?filter=another");
      document.querySelector("#action").disabled = false;
    });
    const outcome = await stale.pending;
    verify(outcome.isError && outcome.structuredContent.code === "STALE_REF",
      "An in-flight old route reference was not rejected as stale: " +
      (outcome.isError ? outcome.structuredContent.code : "success"));
    const afterStale = (await readPageState(original.page)).clickCount;
    assert.equal(afterStale, firstClicks);
    const afterStaleWrites = await inputs();
    assert.deepEqual(afterStaleWrites, firstWrites, "Stale click dispatched input");
    await click(page);
    await end(task);
    const final = await readPageState(original.page);
    assert.equal(final.docToken, before.docToken);
    assert.equal(final.href, baseUrl + "/home?filter=another");
    assert.equal(final.clickCount - afterStale, 1);
    assert.equal(final.draft, "human-during-wait");
    const writes = await inputs();
    assert.ok(writes.length > afterStaleWrites.length && writes.every(e => e.tabId === original.tabId),
      "Expected the fresh click and all input dispatches on the original tab");
    const selected = await getTabInfo(sw, deskTabId);
    assert.ok(selected.active && selected.windowId === deskWindowId);
    const trace = await events();
    assert.deepEqual(trace.filter(e => e.method === "active").map(e => e.tabId), [deskTabId]);
    assert.deepEqual(trace.filter(e => e.method === "update"),
      [{ method: "update", tabId: deskTabId, detail: { active: true } }], "Unexpected tab or window update");
    const focusEvents = trace.filter(e => e.method === "focus").map(e => e.detail);
    assert.ok(focusEvents.every(id => id === -1), "Chrome gained unexpected window focus");
    return JSON.stringify({ headed, original: original.tabId, selected: selected.id, focusEvents,
      draft: final.draft, clicks: final.clickCount, staleClicks: afterStale - firstClicks, freshClicks: final.clickCount - afterStale,
      inputCommands: [firstWrites.length, afterStaleWrites.length - firstWrites.length, writes.length - afterStaleWrites.length] });
  });

  await scenario("attached-unknown-navigation-finish", async () => {
    const task = await begin();
    const uncertain = await create(task, baseUrl + "/same", "temporary");
    const scratch = await create(task, baseUrl + "/temp-scratch", "temporary");
    const result = await create(task, baseUrl + "/work-result");
    const { tab, tabId } = uncertain;
    const args = { view: (await snap(tab)).view, op: nextOp(), to: { kind: "url", url: baseUrl + "/redirect-target" } };
    const held = fixture.holdResponse("/redirect-target");
    try {
      await reset();
      const error = await client.callToolError("navigate", args, "OUTCOME_UNKNOWN", 22_000);
      verify(held.pending(), "The browser never requested the delayed document.");
      assert.deepEqual(await client.callToolError("navigate", args, "OUTCOME_UNKNOWN", 2500), error);
      const receipt = await client.callToolOk("receipt", { scope: task, op: args.op });
      assert.equal(receipt.effect, "unknown");
      assert.equal(receipt.state, "settled");
      assert.equal(error.effect, "unknown");
      const { pages } = await end(task);
      const navigations = (await events()).filter(e => e.method === "update" && e.detail?.url || e.detail === "Page.navigate");
      assert.deepEqual(navigations.map(e => e.tabId), [tabId], "Expected exactly one navigation across retries");
      for (const [opened, disposition, retained] of [
        [uncertain, "handed-back", true],
        [scratch, "closed", false],
        [result, "kept", true],
      ]) {
        const row = pages.find(p => p.item === opened.item);
        assert.ok(row, "Missing finish receipt for tab " + opened.tabId);
        const { exists } = await getTabInfo(sw, opened.tabId);
        assert.deepEqual({ tabId: row.tabId, disposition: row.disposition, retained: row.retained,
          detached: row.detached, exists },
          { tabId: opened.tabId, disposition, retained, detached: true, exists: retained });
      }
      return JSON.stringify({ error: error.code, navigations: navigations.length, handedBack: tabId,
        effect: "unknown", closed: scratch.tabId, kept: result.tabId });
    } finally {
      held.resume();
    }
  });

  await scenario("attached-stop-inflight-retry", async () => {
    const original = await open("/home");
    const sibling = await open("/issue");
    const task = await begin();
    const a = await claim(task, original.tabId);
    const b = await claim(task, sibling.tabId);
    const { args, pending } = await blockedClick(original, a.tab);
    const stop = { task, op: nextOp("stop"), action: { kind: "stop", tab: a.tab } };
    const halted = await client.callToolOk("end", stop, 2500);
    verify(halted.pages.some(p => p.tabId === original.tabId && p.retained && p.detached), "Page stop did not report explicit cancellation.");
    const offset = (await events()).length;
    await original.page.evaluate(() => { document.querySelector("#action").disabled = false; });
    const outcome = await pending;
    verify(outcome.isError && rejected.includes(outcome.structuredContent.code), "In-flight write did not report interruption.");
    assert.deepEqual(await client.callToolOk("end", stop), halted);
    await idle(original.tabId);
    await client.callToolError("pointer", args, rejected);
    await client.callToolError("pointer", { ...args, op: nextOp() }, "USER_STOPPED");
    await client.callToolError("bind", bindArgs(task, (await row(original.tabId)).tab), "USER_STOPPED");
    await sleep(400);
    await checkNoNewWrites(offset);
    assert.equal((await readPageState(original.page)).clickCount, 0);
    await click(b.tab);
    assert.equal((await readPageState(sibling.page)).clickCount, 1);
    await end(task, { kind: "stop" });
    await idle(sibling.tabId);
    await client.callToolError("snapshot", { tab: b.tab }, "USER_STOPPED");
    return "post-stop writes=0, sibling clicks=1";
  });

  for (const [phase, gate] of [
    ["attach", "attach"], ["getAll", "getAll"], ["create", "create"],
    ["follow-ready", "getFrame"], ["follow-attach", "attach"],
  ]) {
    await scenario("attached-stop-during-" + phase, async () => {
      const origin = await open("/spa");
      const task = await begin(phase.startsWith("follow-") ? { group: { kind: "new", name: "Follow results" } } : {});
      let name = "bind";
      let args = bindArgs(task, (await row(origin.tabId)).tab);
      let member;
      if (phase !== "attach") {
        const source = await claim(task, origin.tabId);
        member = source.tab;
        await click(source.tab, "Advance to Step 2");
        name = "navigate";
        args = follow(await snap(source.tab), "Continue to Redirect Target");
      }
      await reset();
      await sw.evaluate(name => { globalThis.__asideProbe.gate = name; }, gate);
      const pending = client.callToolRaw(name, args);
      const held = await waitUntil(async () => (await events()).find(e => e.method === "held"), 4000, 30,
        "Did not observe the requested asynchronous Chrome operation.");
      const offset = (await events()).length;
      const stop = client.callToolOk("end", { task, action: { kind: "stop", tab: member }, op: nextOp() }, 2500);
      // Attach rejection handling immediately while the fixture is still held.
      void stop.catch(() => {});
      // Cleanup may legitimately await the delayed Chrome reply. Deliver it after
      // stop has arrived, then ensure the caller never obtains a live handle.
      if (member) {
        await waitUntil(async () => (await events()).some(e => e.method === "detach" && e.tabId === origin.tabId),
          2000, 20, "Source debugger did not detach while the result was pending.");
      } else await sleep(300);
      await sw.evaluate(() => globalThis.__asideProbe.resume());
      const halted = await stop;
      verify(halted.pages.some(p => p.tabId === origin.tabId && p.retained), "Stop did not retain the source.");
      const outcome = await pending;
      await checkNoNewWrites(offset);
      verify(outcome.isError, "A late operation delivered a live handle after stop.");
      const error = outcome.structuredContent;
      await idle(origin.tabId);
      assert.deepEqual(await client.callToolError(name, args), error);
      await sleep(300);
      await checkNoNewWrites(offset);
      if (gate === "getAll") {
        assert.equal((await events()).filter(e => e.method === "create").length, 0, "Page stop failed to block tabs.create.");
      } else {
        verify((await getTabInfo(sw, held.tabId)).exists, "Stop closed a tab already created or borrowed.");
        verify(!(await connected(held.tabId)) && !(await attached(held.tabId)), "Late debugger attach leaked.");
      }
      const created = (await events()).filter(e => e.method === "created").map(e => e.tabId);
      const hasResult = member && gate !== "getAll";
      assert.deepEqual(created, hasResult ? [held.tabId] : []);
      if (!hasResult) return;
      const retained = error.pages?.find(p => p.tabId === held.tabId);
      assert.equal(retained?.retained, true, "Missing retained result tab " + held.tabId + ": " + JSON.stringify(error.pages));
      const receipt = await client.callToolOk("receipt", { scope: task, op: args.op });
      assert.equal(receipt.state, "settled");
      assert.ok(receipt.report?.pages.some(p => p.item === retained.item && p.tabId === held.tabId && p.retained));
      await client.callToolError("snapshot", { tab: retained.item });
      await idle(held.tabId);
      if (phase === "follow-ready") assert.equal((await getTabInfo(sw, held.tabId)).groupId, -1);
      return "source=" + origin.tabId + ", retained=" + held.tabId + ", code=" + error.code + ", post-stop writes=0";
    });
  }

  await scenario("attached-stop-after-follow-delivery", async () => {
    const origin = await open("/spa");
    const task = await begin({ group: { kind: "new", name: "Follow results" } });
    const source = await claim(task, origin.tabId);
    await click(source.tab, "Advance to Step 2");
    const result = await newMember(task, await client.callToolOk("navigate",
      follow(await snap(source.tab), "Continue to Redirect Target")));
    assert.notEqual(result.tab, source.tab);
    const group = (await getTabInfo(sw, origin.tabId)).groupId;
    assert.ok(group >= 0 && (await getTabInfo(sw, result.tabId)).groupId === group);
    await end(task, { kind: "stop", tab: source.tab });
    await client.callToolError("snapshot", { tab: source.tab }, "USER_STOPPED");
    await click(result.tab);
    const page = context.pages().find(p => p.url() === baseUrl + "/redirect-target");
    assert.equal((await readPageState(page)).clickCount, 1);
    await end(task);
    return "source=" + origin.tabId + ", delivered=" + result.tabId + ", clicks=1";
  });

  await scenario("attached-concurrent-same-page", async () => {
    const tab = await open("/home");
    const peer = new McpClient(asideHome, tracker);
    try {
      await peer.initialize();
      const clients = [client, peer];
      const tasks = await Promise.all(clients.map(c => begin({}, c)));
      const candidates = await Promise.all(clients.map(async (c, i) => {
        try { return await row(tab.tabId, c); }
        catch (error) { throw new Error("Concurrent discovery " + (i + 1) + ": " + error.message); }
      }));
      await peer.callToolError("bind", bindArgs(tasks[1], candidates[0].tab));
      await reset();
      const results = await Promise.all(clients.map((c, i) => c.callToolRaw("bind",
        bindArgs(tasks[i], candidates[i].tab))));
      assert.equal(results.filter(r => !r.isError).length, 1);
      const loser = results.findIndex(r => r.isError);
      const winner = 1 - loser;
      assert.equal(results[loser].structuredContent.code, "BUSY");
      const owned = await row(tab.tabId, clients[loser]);
      verify(owned.owner?.own === false, "Contender cannot identify the current owner.");
      const win = results[winner].structuredContent;
      await clients[winner].callToolOk("snapshot", { tab: win.tab });
      assert.equal((await events()).filter(e => e.method === "attach").length, 1);
      await end(tasks[winner], undefined, clients[winner]);
      await claim(tasks[loser], tab.tabId, clients[loser]);
      await end(tasks[loser], undefined, clients[loser]);
      verify(!(await connected(tab.tabId)), "Debugger not detached after ownership transfer.");
    } finally {
      await peer.close();
    }
  });

  await scenario("attached-closed-and-stale-candidate", async () => {
    const a = await open("/home");
    const b = await open("/issue");
    const task = await begin();
    const expired = (await row(a.tabId)).tab;
    await a.page.reload({ waitUntil: "domcontentloaded", timeout: 8000 });
    await client.callToolError("bind", bindArgs(task, expired), ["STALE_CANDIDATE", "TARGET_CHANGED"]);
    const original = await claim(task, a.tabId);
    const other = await claim(task, b.tabId);
    const old = target(await snap(original.tab));
    await reset();
    await a.page.close();
    await waitUntil(async () => (await events()).some(e => e.method === "removed" && e.tabId === a.tabId),
      5000, 25, "Chrome has not delivered the original tab removal");
    await client.callToolError("pointer", old, "TARGET_CLOSED");
    assert.equal((await readPageState(b.page)).clickCount, 0);
    await click(other.tab);
    assert.equal((await readPageState(b.page)).clickCount, 1);
    assert.equal((await events()).filter(e => e.method === "created").length, 0);
    await end(task);
  });

  async function popup() {
    const panel = await context.newPage();
    await panel.goto("chrome-extension://" + h.extId + "/popup.html");
    return panel;
  }
  await scenario("attached-panel-page-task-and-pause", async () => {
    const a = await open("/home");
    const b = await open("/issue");
    const task = await begin();
    const original = await claim(task, a.tabId);
    const sibling = await claim(task, b.tabId);
    const old = target(await snap(original.tab));
    const panel = await popup();
    const press = async (name, parent = panel) => parent.getByRole("button", { name, exact: true }).click({ timeout: 6000 });
    const sizes = await panel.evaluate(async () => {
      const icons = chrome.runtime.getManifest().action?.default_icon;
      const dimensions = [];
      for (const [nominal, path] of Object.entries(icons ?? {})) {
        const image = new Image();
        image.src = chrome.runtime.getURL(path);
        await image.decode();
        dimensions.push([Number(nominal), image.naturalWidth, image.naturalHeight]);
      }
      return dimensions;
    });
    for (const size of [16, 32]) {
      assert.ok(sizes.some(([nominal, width, height]) => nominal === size && width === size && height === size),
        "Missing toolbar artwork at " + size + "px.");
    }
    const activity = panel.getByRole("tab", { name: /Activity/ });
    await activity.waitFor();
    assert.equal(await activity.getAttribute("aria-selected"), "true");
    await panel.getByRole("button", { name: "Stop Tab " + b.tabId, exact: true }).waitFor();
    await h.capturePanel(panel, "activity");
    await press("Stop Tab " + a.tabId);
    await idle(a.tabId);
    await client.callToolError("pointer", old, "USER_STOPPED");
    assert.equal((await readPageState(a.page)).clickCount, 0);
    await click(sibling.tab);
    const next = target(await snap(sibling.tab));
    await press("Stop task");
    await idle(b.tabId);
    await client.callToolError("pointer", next, "USER_STOPPED");
    assert.equal((await readPageState(b.page)).clickCount, 1);
    const task2 = await begin();
    const again = await claim(task2, a.tabId);
    const guarded = target(await snap(again.tab));
    try {
      const access = panel.getByRole("switch");
      await access.click();
      const confirmation = panel.getByRole("alertdialog");
      await confirmation.waitFor();
      assert.equal(await panel.getByText("Task stopped", { exact: true }).isVisible(), false);
      await h.capturePanel(panel, "confirm-pause");
      await press("Keep running", confirmation);
      await confirmation.waitFor({ state: "hidden" });
      await snap(again.tab);
      await access.click();
      await press("Pause", confirmation);
      await waitUntil(async () => (await findAll(client)).coverage.some(p => p.profile === profileId &&
        p.reason === "PAUSED"), 6000, 100, "Pause did not restrict this profile.");
      await client.callToolError("pointer", guarded);
    } finally {
      await panel.getByRole("switch", { checked: false }).waitFor();
      await h.capturePanel(panel, "paused");
      await panel.getByRole("switch", { checked: false }).click();
    }
    await panel.getByRole("switch", { checked: true }).waitFor();
    await panel.getByText("No active tasks", { exact: true }).waitFor();
    await h.capturePanel(panel, "empty");
    await panel.getByRole("switch").click();
    await panel.getByRole("switch", { checked: false }).waitFor();
    await panel.getByRole("switch").click();
    await idle(a.tabId);
    await client.callToolError("pointer", guarded);
    assert.equal((await readPageState(a.page)).clickCount, 0);
  });

  await scenario("attached-popup-and-native-click", async () => {
    const original = await open("/home");
    await original.page.evaluate(() => {
      const button = document.createElement("button");
      button.textContent = "Open linked view";
      button.onclick = event => {
        window.__trustedClick = event.isTrusted;
        window.open("/doc", "_blank");
      };
      document.body.prepend(button);
    });
    const task = await begin();
    const source = await claim(task, original.tabId);
    await reset();
    const receipt = await click(source.tab, "Open linked view");
    verify(await original.page.evaluate(() => window.__trustedClick), "Scripted entry received no trusted click.");
    const created = (await events()).filter(e => e.method === "created");
    assert.equal(created.length, 1);
    const id = created[0].tabId;
    assert.equal(receipt.popupTabs?.length, 1, "Site popup missing from click receipt");
    const popupRow = await waitUntil(async () => {
      const entry = await row(id);
      return entry.url === baseUrl + "/doc" && entry.status === "complete" && entry;
    }, 5000, 100, "Site popup not found.");
    verify(!popupRow.owner && !await attached(id), "Popup automatically inherited page authority.");
    const popups = (await status(task, { from: source.tab, op: receipt.op, ms: 3000 })).tabs.filter(t => t.access === "popup");
    assert.equal(popups.length, 1);
    const [popup] = popups;
    assert.equal(popup.tabId, id);
    assert.equal(popup.opener, source.tab);
    assert.equal(popup.originOp, receipt.op);
    assert.equal(popup.tab, receipt.popupTabs[0]);
    await client.callToolError("snapshot", { tab: popup.tab });
    const popupClaim = await borrow(task, popup.tab);
    assert.equal(popupClaim.tabId, id);
    await click(popupClaim.tab);
    const actual = context.pages().find(p => p.url() === baseUrl + "/doc");
    assert.equal((await readPageState(actual)).clickCount, 1);
    assert.equal((await readPageState(original.page)).clickCount, 0);
    await end(task);
    verify((await getTabInfo(sw, id)).exists, "Finish destroyed a site popup.");
  });

  await scenario("attached-existing-group-boundaries", async () => {
    const first = await open("/home");
    const another = await open("/issue");
    const gid = await nativeGroup(first.tabId);
    const sourceId = await nativeGroup(another.tabId);
    const groupRef = reference(await findAll(client), gid);
    const task = await begin({ group: { kind: "existing", ref: groupRef } });
    const source = await add(task, (await row(another.tabId)).tab);
    assert.equal(source.reason, "LAST_MEMBER", "Source group destruction was not prevented");
    assert.equal((await getTabInfo(sw, another.tabId)).groupId, sourceId);
    const extra = await sw.evaluate(async url => {
      const win = await chrome.windows.create({ url, focused: false });
      return { tabId: win.tabs[0].id, windowId: win.id };
    }, baseUrl + "/win2");
    await waitUntil(async () => (await getTabInfo(sw, extra.tabId)).url === baseUrl + "/win2",
      4000, 100, "Second window did not load.");
    const remote = await add(task, (await row(extra.tabId)).tab);
    assert.equal(remote.reason, "WINDOW_MISMATCH");
    assert.equal(remote.window, extra.windowId);
    const last = await group(task, { kind: "add", tab: remote.tab, moveWindow: true });
    assert.equal(last.reason, "LAST_WINDOW_TAB");
    assert.equal((await getTabInfo(sw, extra.tabId)).windowId, extra.windowId);
    await end(task);
    verify((await getWindowInfo(sw, extra.windowId)).exists, "The second window was closed.");
    await sw.evaluate(id => chrome.tabs.ungroup(id), first.tabId);
    await client.callToolError("begin", { profile: profileId, group: { kind: "existing", ref: groupRef } }, "STALE_GROUP");
  });

  await scenario("attached-manual-move-keeps-control", async () => {
    const a = await open("/home");
    const b = await open("/doc");
    const existing = await nativeGroup(b.tabId);
    const task = await begin({ group: { kind: "new", name: "Temporary group" } });
    const controlled = await claim(task, a.tabId);
    await sw.evaluate(({ id, groupId }) => chrome.tabs.group({ tabIds: [id], groupId }),
      { id: a.tabId, groupId: existing });
    await click(controlled.tab);
    assert.equal((await readPageState(a.page)).clickCount, 1);
    assert.equal((await readPageState(b.page)).clickCount, 0);
    await end(task);
    assert.equal((await getTabInfo(sw, a.tabId)).groupId, existing, "Finish undid a manual drag.");
    verify(!(await attached(a.tabId)), "Moved page retained a debugger after finish.");
  });

  await scenario("attached-two-profiles-and-revoke", async () => {
    const userDataDir = join(h.scratch, "second");
    const { pairingCode } = h.setupProfile(userDataDir, asideHome);
    const other = await h.launchProfile(tracker, fixture, { userDataDir, asideHome, headed: false });
    const peer = new McpClient(asideHome, tracker);
    try {
      await peer.initialize();
      const ready = await h.pairViaPopup(other.context, other.extId, pairingCode, peer, other.deskTabId, other.sw, 4, profileId);
      const second = ready.deskRow.profile;
      const a = await open("/same");
      const b = await openTrackedTab(other.context, other.sw, baseUrl + "/same");
      const all = await findAll(peer, { limit: 2 });
      assert.deepEqual(all.coverage.filter(p => p.online).map(p => p.profile).sort(), [profileId, second].sort());
      // Include a live executor so its cleanup helper is present in a standalone run too.
      const firstTask = await begin({}, peer);
      if (windows) {
        verifyDoctor([profileId, second]);
        const hosts = nativeHosts(tracker.clients);
        const pids = new Set(hosts.map(host => host.pid));
        verify(pids.size === 2, "Missing native host processes for two profiles");
        const pipes = readdirSync("\\\\.\\pipe\\").filter(name => /^aside-[a-f0-9]{64}$/i.test(name));
        assert.equal(pipes.length, 2, "Expected one opaque named pipe per profile");
        const pipeServers = observe("pipes", ...pipes).map(Number);
        assert.equal(new Set(pipeServers).size, 2, "Expected two private named pipe servers");
        for (const profile of [browser, other.browser]) {
          const tree = h.listDescendantProcesses(profile.pid);
          const launchers = tree.filter(row => hosts.some(host => row.pid === host.pid && row.birth === host.birth));
          const servers = tree.filter(row => pipeServers.includes(row.pid));
          assert.equal(launchers.length, 1, "Expected one host per Chrome instance");
          assert.equal(servers.length, 1, "Missing named pipe in Chrome tree");
          assert.equal(servers[0].ppid, launchers[0].pid, "Named pipe server is not a child of the registered host");
        }
      } else {
        const sockets = readdirSync(asideHome).filter(f => f.endsWith(".sock")).map(f => statSync(join(asideHome, f)));
        verify(sockets.length === 2 && sockets.every(s => s.isSocket() && !(s.mode & 0o077)), "Private per-profile socket missing.");
      }
      const secondTask = await begin({ profile: second, window: other.deskWindowId }, peer);
      const wrong = await row(b.tabId, peer, second);
      await peer.callToolError("bind", bindArgs(firstTask, wrong.tab), "WRONG_PROFILE");
      const firstClaim = await claim(firstTask, a.tabId, peer);
      const secondClaim = await borrow(secondTask, (await row(b.tabId, peer, second)).tab, peer);
      const button = async tab => target(await peer.callToolOk("snapshot", { tab }));
      const old = await button(firstClaim.tab);
      await peer.callToolOk("pointer", await button(secondClaim.tab));
      assert.equal((await readPageState(a.page)).clickCount, 0);
      assert.equal((await readPageState(b.page)).clickCount, 1);
      const otherOld = await button(secondClaim.tab);
      const panel = await popup();
      await panel.getByRole("tab", { name: "Profile" }).click();
      await panel.getByRole("button", { name: "Make default" }).click();
      const badge = panel.getByText("Default", { exact: true });
      await badge.waitFor();
      await panel.reload();
      await panel.getByRole("tab", { name: "Profile" }).click();
      await badge.waitFor();
      const implicit = await peer.callToolOk("begin", {});
      assert.equal(implicit.profile, profileId, "Default profile selection did not reach the native host.");
      await end(implicit.task, undefined, peer);
      await h.capturePanel(panel, "profile");
      const revoke = panel.getByRole("button", { name: /Revoke all profiles/ });
      const ack = panel.getByRole("checkbox", { name: /all profiles.*pair again/i });
      await revoke.click();
      assert.ok(await revoke.isDisabled());
      await ack.check();
      await panel.getByRole("button", { name: "Back" }).click();
      assert.equal((await findAll(peer)).coverage.filter(p => p.online).length, 2);
      await revoke.click();
      assert.ok(!await ack.isChecked() && await revoke.isDisabled());
      await ack.check();
      await h.capturePanel(panel, "revoke");
      await revoke.click();
      await waitUntil(async () => (await findAll(peer)).tabs.length === 0, 8000, 150, "Revoke left profile inventory accessible.");
      await panel.getByText("Not connected", { exact: true }).waitFor();
      await h.capturePanel(panel, "disconnected");
      for (const args of [old, otherOld]) await peer.callToolError("pointer", args);
      assert.equal((await readPageState(a.page)).clickCount, 0);
      assert.equal((await readPageState(b.page)).clickCount, 1);
      return "profiles=2, " + (windows ? "hosts=2" : "private sockets=2") + ", clicks=0/1, revoked=2";
    } finally {
      await peer.close();
      await other.context.close();
    }
  });

  return ok;
}
