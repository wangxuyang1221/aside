import assert from "node:assert/strict";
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
  const front = () => !mac || (browser && foregroundApp(browser.pid, false));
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
    const found = (await findAll(c)).rows.find(r => r.profile === profile && r.tabId === tabId);
    verify(found, "Missing original tab " + tabId);
    return found;
  };
  const begin = async (args = {}, c = client) => (await c.callToolOk("aside_begin", {
    v: 3, profile: profileId, window: deskWindowId, ...args,
  })).task;
  const write = (name, task, args = {}, c = client) => c.callToolOk(name, { task, op: nextOp(name), ...args });
  const claim = async (task, id, c = client) => {
    const result = await write("aside_claim", task, { candidate: (await row(id, c)).candidate }, c);
    assert.equal(result.tabId, id, "Claim changed tab identity");
    return result;
  };
  const snap = page => client.callToolOk("browser_snapshot", { page });
  const target = (page, snapshot, role = "button", label = "Record check") => ({
    page, revision: snapshot.revision, target: extractRef(snapshot.snapshot, role, label), op: nextOp(),
  });
  const click = async (page, label) => client.callToolOk("browser_click", target(page, await snap(page), "button", label));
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
    assert.ok(front(), "macOS switched away from Chrome for Testing");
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
          probe.gate = null;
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
      const { page } = await claim(task, video.tabId);
      const { start, state } = await playVideo(page, video.page);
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
      verify((await row(video.tabId)).busy && await connected(video.tabId), "Idle session lost its owner or debugger.");
      await click(page);
      assert.equal((await readPageState(video.page)).clickCount, 1);
      await write("aside_finish", task);
      verify(!(await connected(video.tabId)) && !(await attached(video.tabId)) && (await state()).playing, "Finish did not detach cleanly and leave video playing.");
      return "seconds=" + Math.floor((Date.now() - started) / 1000);
    });
    return ok;
  }

  await scenario("attached-shared-foreground", async () => {
    const home = await open("/home");
    const id = home.tabId;
    await focus(id);
    const before = await readPageState(home.page);
    const initial = await row(id);
    verify(initial.active && initial.focused && initial.control !== "unavailable", "Active inventory disagrees with Chrome.");
    const read = await client.callToolOk("aside_read", { candidate: initial.candidate });
    verify(!read.page && JSON.stringify(read).includes("Repository Home"), "Read must not grant control.");
    await reset();
    const task = await begin();
    const { page } = await claim(task, id);
    verify(await connected(id) && await attached(id), "No extension debugger attachment observed on the claimed tab.");
    const edit = home.page.locator("#draft");
    await edit.fill("human");
    const observed = await snap(page);
    verify(observed.snapshot.includes("human"), "Snapshot missed human input.");
    await client.callToolOk("browser_type", { ...target(page, observed, "textbox", "Draft note"), text: "agent" });
    assert.equal(await edit.inputValue(), "agent");
    await client.callToolOk("browser_select_option", {
      ...target(page, await snap(page), "combobox", "Priority"), values: ["High"],
    });
    assert.equal(await home.page.locator("#priority").inputValue(), "High");
    await edit.fill("human-final");
    const selected = await home.page.evaluate(() => ({ focused: document.hasFocus(), input: document.activeElement.id }));
    verify(selected.focused && selected.input === "draft", "Draft did not retain input focus.");
    await noFocusChange(id);

    await activate(deskTabId);
    await reset();
    const background = await home.page.evaluate(() => ({ focused: document.hasFocus(), visibility: document.visibilityState }));
    const action = target(page, await snap(page));
    const performed = await client.callToolOk("browser_click", action);
    assert.deepEqual(await client.callToolOk("browser_click", action), performed);
    await client.callToolError("browser_click", { ...action, target: "different-node" }, "OP_CONFLICT");
    const receipt = await client.callToolOk("aside_receipt", { task, op: action.op });
    assert.equal(receipt.state, "observed");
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
    await write("aside_finish", task);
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

  const add = (task, candidate, c = client) => write("aside_group", task, { action: "add", candidate }, c);
  const seal = (task, expected, c = client) =>
    write("aside_keep", task, { scope: "group", includeBorrowed: true, expected }, c);
  const nativeGroup = async tabId => sw.evaluate(async id => {
    const groupId = await chrome.tabs.group({ tabIds: [id] });
    await chrome.tabGroups.update(groupId, { title: "Existing project", color: "red" });
    return groupId;
  }, tabId);
  const reference = (inventory, groupId) => {
    const ref = inventory.first.groups.find(g => g.id === groupId && g.profile === profileId)?.groupRef;
    verify(typeof ref === "string" && ref, "Missing groupRef for existing group.");
    return ref;
  };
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
    const task = await begin({ groupRef });
    const expected = [];
    for (const { tabId } of originals) {
      const candidate = inventory.rows.find(r => r.tabId === tabId).candidate;
      const member = await add(task, candidate);
      assert.equal(member.tabId, tabId);
      assert.equal(member.groupId, groupId);
      assert.equal(member.active, tabId === home.tabId, "Group receipt must read back active state");
      if (tabId === issues.tabId) assert.equal(member.placement, "alreadyGrouped");
      verify(!member.page && member.member, "Layout add must grant a member only.");
      expected.push(member.member);
    }
    const kept = await seal(task, expected);
    const finished = await write("aside_finish", task);
    const delivered = await findAll(client);
    for (const [index, tab] of originals.entries()) {
      const id = tab.tabId;
      const entry = delivered.rows.find(r => r.tabId === id);
      verify(entry && !entry.busy && entry.groupId === groupId, "Original missing or still held after delivery.");
      verify(kept.members.some(m => m.tabId === id && m.groupId === groupId) &&
        finished.pages.some(m => m.tabId === id && m.retained && m.groupId === groupId), "Missing delivery receipt.");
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
    const owner = await begin({ groupRef });
    const otherClaim = await claim(owner, other.tabId);
    const peer = new McpClient(asideHome, tracker);
    try {
      await peer.initialize();
      await focus(home.tabId);
      await reset();
      const followup = await begin({ groupRef: reference(await findAll(peer), groupId) }, peer);
      const result = await write("aside_open", followup, { url: baseUrl + "/research-1" }, peer);
      const receipt = await seal(followup, [result.member], peer);
      const done = await write("aside_finish", followup, {}, peer);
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
      verify((await row(other.tabId, peer)).busy, "Another task lost its member.");
      await click(otherClaim.page);
      assert.equal((await readPageState(other.page)).clickCount, 1);
      await noFocusChange(home.tabId);
      await write("aside_finish", owner);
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
      const a = await add(task, (await row(first.tabId)).candidate);
      const b = await add(task, (await row(second.tabId)).candidate);
      assert.equal(a.groupId, b.groupId);
      verify(a.groupId >= 0, "First add did not create a real group.");
      const expected = [a.member, b.member];
      if (phase === "finish") await seal(task, expected);
      await sw.evaluate(id => chrome.tabs.ungroup(id), second.tabId);
      if (phase === "seal") {
        const failure = await client.callToolError("aside_keep", {
          task, op: nextOp(), scope: "group", includeBorrowed: true, expected,
        }, "DELIVERY_MISMATCH");
        verify(failure.retained?.pages?.some(p => p.member === b.member && p.reason),
          "Missing promised member lacks a per-page explanation.");
        await write("aside_finish", task);
      } else {
        const report = await write("aside_finish", task);
        verify(report.delivered === false && report.pages.some(p => p.member === b.member &&
          p.groupId === -1 && p.disposition !== "kept-group"), "Missing promised member did not trigger partial delivery.");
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
    const { page } = await claim(task, origin.tabId);
    await click(page, "Account menu");
    await client.callToolOk("browser_click", target(page, await snap(page), "link", "My Favorites"));
    await client.callToolOk("browser_wait", { page, expect: { text: "Personal Favorites: user-42" }, timeout: 5000 });
    const saved = await readPageState(origin.page);
    const reorder = origin.page.getByRole("button", { name: "Save Beta again" });
    await reset();
    async function rejectStaleFirstItem(name, options = {}) {
      const before = await snap(page);
      verify(before.snapshot.includes("Saved most recently first") &&
        before.snapshot.indexOf("Saved Item Alpha") < before.snapshot.indexOf("Saved Item Beta"), "Incorrect favorites order.");
      const stale = target(page, before, "link", "Saved Item Alpha");
      await reorder.click();
      await client.callToolError(name, { ...stale, ...options }, "STALE_REF");
      const after = await readPageState(origin.page);
      assert.equal(after.href, saved.href, name + " navigated the favorites tab.");
      assert.equal(after.docToken, saved.docToken, name + " replaced the favorites document.");
      assert.equal((await events()).filter(e => e.method === "created").length, 0, name + " opened a tab.");
      const current = await snap(page);
      verify(current.snapshot.indexOf("Saved Item Beta") < current.snapshot.indexOf("Saved Item Alpha"),
        "Snapshot did not reflect reordering.");
      return current;
    }
    const reordered = await rejectStaleFirstItem("browser_follow", { where: "new" });
    // The fixture swaps both links in place. Restore Alpha before taking an independent click snapshot.
    await client.callToolOk("browser_click", target(page, reordered, "button", "Save Beta again"));
    const current = await rejectStaleFirstItem("browser_click");
    const follow = { ...target(page, current, "link", "Saved Item Beta"), where: "new" };
    const result = await client.callToolOk("browser_follow", follow);
    await client.callToolOk("browser_wait", { page: result.page, expect: { text: "Saved Item Beta" }, timeout: 5000 });
    const video = context.pages().find(p => p.url() === baseUrl + "/video/beta");
    verify(video && (await getTabInfo(sw, result.tabId)).url === video.url(), "Video ID and actual result disagree.");
    await noFocusChange(origin.tabId);
    assert.equal((await events()).filter(e => e.method === "created").length, 1);
    const show = { task, member: result.member, op: nextOp("show") };
    const receipt = await client.callToolOk("aside_show", show);
    verify(receipt.active && receipt.focused && receipt.tabId === result.tabId, "Show did not confirm selected tab and focused window.");
    verify((await getTabInfo(sw, result.tabId)).active && (await getWindowInfo(sw, deskWindowId)).focused &&
      front(), "Chrome did not show result.");
    const { state, start } = await playVideo(result.page, video);
    await activate(origin.tabId);
    await reset();
    await client.callToolOk("aside_show", show);
    await click(result.page);
    await noFocusChange(origin.tabId);
    await write("aside_finish", task);
    assert.equal((await readPageState(origin.page)).docToken, saved.docToken);
    assert.equal((await readPageState(video)).clickCount, 1);
    const final = await state();
    verify(final.playing && final.time > start.time && final.doc === start.doc, "Playback or document lost after finish.");
    assert.equal((await getTabInfo(sw, result.tabId)).active, false);
    await noFocusChange(origin.tabId);
    return "source=" + origin.tabId + ", result=" + result.tabId + ", video=beta, playing=" + final.playing;
  });

  const idle = id => waitUntil(async () => !(await row(id)).busy, 6000, 100, "Stopped tab remained occupied.");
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
    const args = target(page, await snap(page));
    const offset = (await events()).length;
    let settled = false;
    const pending = client.callToolRaw("browser_click", args).finally(() => { settled = true; });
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
    const { page } = await claim(task, original.tabId);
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
    verify(outcome.isError && JSON.parse(outcome.content[0].text).code === "STALE_REF",
      "An in-flight old route reference was not rejected as stale: " +
      (outcome.isError ? JSON.parse(outcome.content[0].text).code : "success"));
    const afterStale = (await readPageState(original.page)).clickCount;
    assert.equal(afterStale, firstClicks);
    const afterStaleWrites = await inputs();
    assert.deepEqual(afterStaleWrites, firstWrites, "Stale click dispatched input");
    await click(page);
    await write("aside_finish", task);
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
    const uncertain = await write("aside_open", task, { url: baseUrl + "/same", disposition: "temporary" });
    const scratch = await write("aside_open", task, { url: baseUrl + "/temp-scratch", disposition: "temporary" });
    const result = await write("aside_open", task, { url: baseUrl + "/work-result" });
    const { page, tabId } = uncertain;
    const args = { page, revision: (await snap(page)).revision, op: nextOp(), url: baseUrl + "/redirect-target" };
    const held = fixture.holdResponse("/redirect-target");
    try {
      await reset();
      const error = await client.callToolError("browser_navigate", args, "OUTCOME_UNKNOWN", 22_000);
      verify(held.pending(), "The browser never requested the delayed document.");
      assert.deepEqual(await client.callToolError("browser_navigate", args, "OUTCOME_UNKNOWN", 2500), error);
      const { pages } = await write("aside_finish", task);
      const navigations = (await events()).filter(e => e.method === "update" && e.detail?.url || e.detail === "Page.navigate");
      assert.deepEqual(navigations.map(e => e.tabId), [tabId], "Expected exactly one navigation across retries");
      for (const [opened, disposition, retained, effect] of [
        [uncertain, "handed-back", true, "unknown"],
        [scratch, "closed", false, undefined],
        [result, "kept", true, undefined],
      ]) {
        const row = pages.find(p => p.member === opened.member);
        assert.ok(row, "Missing finish receipt for tab " + opened.tabId);
        const { exists } = await getTabInfo(sw, opened.tabId);
        assert.deepEqual({ tabId: row.tabId, disposition: row.disposition, retained: row.retained,
          effect: row.effect, detached: row.detached, exists },
          { tabId: opened.tabId, disposition, retained, effect, detached: true, exists: retained });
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
    const { args, pending } = await blockedClick(original, a.page);
    const stop = { task, op: nextOp("stop"), member: a.member };
    const halted = await client.callToolOk("aside_stop", stop, 2500);
    verify(halted.stopped && halted.reason === "USER_STOPPED", "Page stop did not report explicit cancellation.");
    const offset = (await events()).length;
    await original.page.evaluate(() => { document.querySelector("#action").disabled = false; });
    const outcome = await pending;
    verify(outcome.isError && rejected.includes(JSON.parse(outcome.content[0].text).code), "In-flight write did not report interruption.");
    assert.deepEqual(await client.callToolOk("aside_stop", stop), halted);
    await idle(original.tabId);
    await client.callToolError("browser_click", args, rejected);
    await client.callToolError("browser_click", { ...args, op: nextOp() }, "USER_STOPPED");
    await client.callToolError("aside_claim", { task, candidate: (await row(original.tabId)).candidate, op: nextOp() }, "USER_STOPPED");
    await sleep(400);
    await checkNoNewWrites(offset);
    assert.equal((await readPageState(original.page)).clickCount, 0);
    await click(b.page);
    assert.equal((await readPageState(sibling.page)).clickCount, 1);
    await write("aside_stop", task);
    await idle(sibling.tabId);
    await client.callToolError("browser_snapshot", { page: b.page }, "USER_STOPPED");
    return "post-stop writes=0, sibling clicks=1";
  });

  for (const [phase, gate] of [
    ["attach", "attach"], ["getAll", "getAll"], ["create", "create"],
    ["follow-ready", "getFrame"], ["follow-attach", "attach"],
  ]) {
    await scenario("attached-stop-during-" + phase, async () => {
      const origin = await open("/spa");
      const task = await begin(phase.startsWith("follow-") ? { name: "Follow results" } : {});
      let name = "aside_claim";
      let args = { task, op: nextOp(), candidate: (await row(origin.tabId)).candidate };
      let member;
      if (phase !== "attach") {
        const source = await claim(task, origin.tabId);
        member = source.member;
        await click(source.page, "Advance to Step 2");
        name = "browser_follow";
        args = { ...target(source.page, await snap(source.page), "link", "Continue to Redirect Target"), where: "new" };
      }
      await reset();
      await sw.evaluate(name => { globalThis.__asideProbe.gate = name; }, gate);
      const pending = client.callToolRaw(name, args);
      const held = await waitUntil(async () => (await events()).find(e => e.method === "held"), 4000, 30,
        "Did not observe the requested asynchronous Chrome operation.");
      const offset = (await events()).length;
      const stop = client.callToolOk("aside_stop", { task, member, op: nextOp() }, 2500);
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
      verify(halted.stopped && halted.reason === "USER_STOPPED", "Stop did not confirm cancellation.");
      const outcome = await pending;
      await checkNoNewWrites(offset);
      verify(outcome.isError, "A late operation delivered a live handle after stop.");
      const error = JSON.parse(outcome.content[0].text);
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
      assert.equal(error.retained?.tabId, held.tabId, "Error receipt omitted or misidentified the retained result tab");
      assert.equal(error.retained.retained, true);
      const receipt = await client.callToolOk("aside_receipt", { task, op: args.op });
      assert.equal(receipt.retained?.tabId, held.tabId);
      if (error.retained.page) await client.callToolError("browser_snapshot", { page: error.retained.page }, rejected);
      await idle(held.tabId);
      if (phase === "follow-ready") assert.equal((await getTabInfo(sw, held.tabId)).groupId, -1);
      return "source=" + origin.tabId + ", retained=" + held.tabId + ", code=" + error.code + ", post-stop writes=0";
    });
  }

  await scenario("attached-stop-after-follow-delivery", async () => {
    const origin = await open("/spa");
    const task = await begin({ name: "Follow results" });
    const source = await claim(task, origin.tabId);
    await click(source.page, "Advance to Step 2");
    const result = await client.callToolOk("browser_follow", {
      ...target(source.page, await snap(source.page), "link", "Continue to Redirect Target"), where: "new",
    });
    assert.notEqual(result.member, source.member);
    const group = (await getTabInfo(sw, origin.tabId)).groupId;
    assert.ok(group >= 0 && (await getTabInfo(sw, result.tabId)).groupId === group);
    await write("aside_stop", task, { member: source.member });
    await client.callToolError("browser_snapshot", { page: source.page }, "USER_STOPPED");
    await click(result.page);
    const page = context.pages().find(p => p.url() === baseUrl + "/redirect-target");
    assert.equal((await readPageState(page)).clickCount, 1);
    await write("aside_finish", task);
    return "source=" + origin.tabId + ", delivered=" + result.tabId + ", clicks=1";
  });

  await scenario("attached-concurrent-same-page", async () => {
    const tab = await open("/home");
    const peer = new McpClient(asideHome, tracker);
    try {
      await peer.initialize();
      const clients = [client, peer];
      const tasks = await Promise.all(clients.map(c => begin({}, c)));
      const candidates = await Promise.all(clients.map(c => row(tab.tabId, c)));
      await peer.callToolError("aside_claim", { task: tasks[1], candidate: candidates[0].candidate, op: nextOp() });
      await reset();
      const results = await Promise.all(clients.map((c, i) => c.callToolRaw("aside_claim",
        { task: tasks[i], candidate: candidates[i].candidate, op: nextOp() })));
      assert.equal(results.filter(r => !r.isError).length, 1);
      const loser = results.findIndex(r => r.isError);
      const winner = 1 - loser;
      assert.equal(JSON.parse(results[loser].content[0].text).code, "BUSY");
      const owned = await row(tab.tabId, clients[loser]);
      verify(owned.busy && owned.owner?.ownConnection === false, "Contender cannot identify the current owner.");
      const win = JSON.parse(results[winner].content[0].text);
      await clients[winner].callToolOk("browser_snapshot", { page: win.page });
      assert.equal((await events()).filter(e => e.method === "attach").length, 1);
      await write("aside_finish", tasks[winner], {}, clients[winner]);
      await claim(tasks[loser], tab.tabId, clients[loser]);
      await write("aside_finish", tasks[loser], {}, clients[loser]);
      verify(!(await connected(tab.tabId)), "Debugger not detached after ownership transfer.");
    } finally {
      await peer.close();
    }
  });

  await scenario("attached-closed-and-stale-candidate", async () => {
    const a = await open("/home");
    const b = await open("/issue");
    const task = await begin();
    const expired = (await row(a.tabId)).candidate;
    await a.page.reload({ waitUntil: "domcontentloaded", timeout: 8000 });
    await client.callToolError("aside_claim", { task, candidate: expired, op: nextOp() }, ["STALE_CANDIDATE", "STALE"]);
    const original = await claim(task, a.tabId);
    const other = await claim(task, b.tabId);
    const old = target(original.page, await snap(original.page));
    await reset();
    await a.page.close();
    await client.callToolError("browser_click", old, "TARGET_CLOSED");
    assert.equal((await readPageState(b.page)).clickCount, 0);
    await click(other.page);
    assert.equal((await readPageState(b.page)).clickCount, 1);
    assert.equal((await events()).filter(e => e.method === "created").length, 0);
    await write("aside_finish", task);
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
    const old = target(original.page, await snap(original.page));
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
    await client.callToolError("browser_click", old, "USER_STOPPED");
    assert.equal((await readPageState(a.page)).clickCount, 0);
    await click(sibling.page);
    const next = target(sibling.page, await snap(sibling.page));
    await press("Stop task");
    await idle(b.tabId);
    await client.callToolError("browser_click", next, "USER_STOPPED");
    assert.equal((await readPageState(b.page)).clickCount, 1);
    const task2 = await begin();
    const again = await claim(task2, a.tabId);
    const guarded = target(again.page, await snap(again.page));
    try {
      const access = panel.getByRole("switch");
      await access.click();
      const confirmation = panel.getByRole("alertdialog");
      await confirmation.waitFor();
      assert.equal(await panel.getByText("Task stopped", { exact: true }).isVisible(), false);
      await h.capturePanel(panel, "confirm-pause");
      await press("Keep running", confirmation);
      await confirmation.waitFor({ state: "hidden" });
      await snap(again.page);
      await access.click();
      await press("Pause", confirmation);
      await waitUntil(async () => (await findAll(client)).first.coverage.some(p => p.profile === profileId &&
        p.reason === "PAUSED"), 6000, 100, "Pause did not restrict this profile.");
      await client.callToolError("browser_click", guarded);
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
    await client.callToolError("browser_click", guarded);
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
    const receipt = await click(source.page, "Open linked view");
    verify(await original.page.evaluate(() => window.__trustedClick), "Scripted entry received no trusted click.");
    const created = (await events()).filter(e => e.method === "created");
    assert.equal(created.length, 1);
    const id = created[0].tabId;
    assert.deepEqual(receipt.popups, [id], "Site popup ID absent from click receipt");
    const popupRow = await waitUntil(async () => {
      const entry = await row(id);
      return entry.url === baseUrl + "/doc" && entry.status === "complete" && entry;
    }, 5000, 100, "Site popup not found.");
    verify(!popupRow.busy && !await attached(id), "Popup automatically inherited page authority.");
    const popupClaim = await claim(task, id);
    await click(popupClaim.page);
    const actual = context.pages().find(p => p.url() === baseUrl + "/doc");
    assert.equal((await readPageState(actual)).clickCount, 1);
    assert.equal((await readPageState(original.page)).clickCount, 0);
    await write("aside_finish", task);
    verify((await getTabInfo(sw, id)).exists, "Finish destroyed a site popup.");
  });

  await scenario("attached-existing-group-boundaries", async () => {
    const first = await open("/home");
    const another = await open("/issue");
    const gid = await nativeGroup(first.tabId);
    const sourceId = await nativeGroup(another.tabId);
    const groupRef = reference(await findAll(client), gid);
    const task = await begin({ groupRef });
    const source = await add(task, (await row(another.tabId)).candidate);
    assert.equal(source.reason, "LAST_MEMBER", "Source group destruction was not prevented");
    assert.equal((await getTabInfo(sw, another.tabId)).groupId, sourceId);
    const extra = await sw.evaluate(async url => {
      const win = await chrome.windows.create({ url, focused: false });
      return { tabId: win.tabs[0].id, windowId: win.id };
    }, baseUrl + "/win2");
    await waitUntil(async () => (await getTabInfo(sw, extra.tabId)).url === baseUrl + "/win2",
      4000, 100, "Second window did not load.");
    const remote = await add(task, (await row(extra.tabId)).candidate);
    assert.equal(remote.reason, "WINDOW_MISMATCH");
    assert.equal(remote.windowId, extra.windowId);
    const last = await write("aside_group", task, { action: "add", member: remote.member, moveWindow: true });
    assert.equal(last.reason, "LAST_WINDOW_TAB");
    assert.equal((await getTabInfo(sw, extra.tabId)).windowId, extra.windowId);
    await write("aside_finish", task);
    verify((await getWindowInfo(sw, extra.windowId)).exists, "The second window was closed.");
    await sw.evaluate(id => chrome.tabs.ungroup(id), first.tabId);
    await client.callToolError("aside_begin", { v: 3, profile: profileId, groupRef }, "STALE_GROUP");
  });

  await scenario("attached-manual-move-keeps-control", async () => {
    const a = await open("/home");
    const b = await open("/doc");
    const existing = await nativeGroup(b.tabId);
    const task = await begin({ name: "Temporary group" });
    const controlled = await claim(task, a.tabId);
    await sw.evaluate(({ id, groupId }) => chrome.tabs.group({ tabIds: [id], groupId }),
      { id: a.tabId, groupId: existing });
    await click(controlled.page);
    assert.equal((await readPageState(a.page)).clickCount, 1);
    assert.equal((await readPageState(b.page)).clickCount, 0);
    await write("aside_finish", task);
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
      const ready = await h.pairViaPopup(other.context, other.extId, pairingCode, peer, other.deskTabId, other.sw, 3, profileId);
      const second = ready.deskRow.profile;
      const a = await open("/same");
      const b = await openTrackedTab(other.context, other.sw, baseUrl + "/same");
      const all = await findAll(peer, { limit: 2 });
      assert.deepEqual(all.first.coverage.filter(p => p.online).map(p => p.profile).sort(), [profileId, second].sort());
      const sockets = readdirSync(asideHome).filter(f => f.endsWith(".sock")).map(f => statSync(join(asideHome, f)));
      verify(sockets.length === 2 && sockets.every(s => s.isSocket() && !(s.mode & 0o077)), "Private per-profile socket missing.");
      const firstTask = await begin({}, peer);
      const secondTask = await begin({ profile: second, window: other.deskWindowId }, peer);
      const wrong = await row(b.tabId, peer, second);
      await peer.callToolError("aside_claim", { task: firstTask, op: nextOp(), candidate: wrong.candidate }, "WRONG_PROFILE");
      const firstClaim = await claim(firstTask, a.tabId, peer);
      const secondClaim = await write("aside_claim", secondTask, { candidate: (await row(b.tabId, peer, second)).candidate }, peer);
      const button = async page => target(page, await peer.callToolOk("browser_snapshot", { page }));
      const old = await button(firstClaim.page);
      await peer.callToolOk("browser_click", await button(secondClaim.page));
      assert.equal((await readPageState(a.page)).clickCount, 0);
      assert.equal((await readPageState(b.page)).clickCount, 1);
      const otherOld = await button(secondClaim.page);
      const panel = await popup();
      await panel.getByRole("tab", { name: "Profile" }).click();
      await panel.getByRole("button", { name: "Make default" }).click();
      const badge = panel.getByText("Default", { exact: true });
      await badge.waitFor();
      await panel.reload();
      await panel.getByRole("tab", { name: "Profile" }).click();
      await badge.waitFor();
      const implicit = await peer.callToolOk("aside_begin", { v: 3 });
      assert.equal(implicit.profile, profileId, "Default profile selection did not reach the native host.");
      await write("aside_finish", implicit.task, {}, peer);
      await h.capturePanel(panel, "profile");
      const revoke = panel.getByRole("button", { name: /Revoke all profiles/ });
      const ack = panel.getByRole("checkbox", { name: /all profiles.*pair again/i });
      await revoke.click();
      assert.ok(await revoke.isDisabled());
      await ack.check();
      await panel.getByRole("button", { name: "Back" }).click();
      assert.equal((await findAll(peer)).first.coverage.filter(p => p.online).length, 2);
      await revoke.click();
      assert.ok(!await ack.isChecked() && await revoke.isDisabled());
      await ack.check();
      await h.capturePanel(panel, "revoke");
      await revoke.click();
      await waitUntil(async () => (await findAll(peer)).rows.length === 0, 8000, 150, "Revoke left profile inventory accessible.");
      await panel.getByText("Not connected", { exact: true }).waitFor();
      await h.capturePanel(panel, "disconnected");
      for (const args of [old, otherOld]) await peer.callToolError("browser_click", args);
      assert.equal((await readPageState(a.page)).clickCount, 0);
      assert.equal((await readPageState(b.page)).clickCount, 1);
      return "profiles=2, private sockets=2, clicks=0/1, revoked=2";
    } finally {
      await peer.close();
      await other.context.close();
    }
  });

  return ok;
}
