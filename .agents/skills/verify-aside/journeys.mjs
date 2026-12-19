import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { installProbe } from "./attached.mjs";
export const journeyModes = ["ssh", "h5", "h5-samples", "direct-login"];
export { journeyFixture } from "./journey-fixtures.mjs";

function one(items, name) {
  assert.equal(items?.length, 1, "Expected one " + name);
  return items[0];
}

// Match complete strings against independent glyph masks rendered on the
// observer's blank desk. The input is the image block returned over stdio.
async function verifyPixels(observer, image, labels) {
  const mismatches = await observer.evaluate(async ({ data, labels, width, height }) => {
    const blob = await (await fetch("data:image/png;base64," + data)).blob();
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width !== width || bitmap.height !== height) return ["dimensions"];
    const ctx = new OffscreenCanvas(width, height).getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const mask = new OffscreenCanvas(400, 30).getContext("2d");
    mask.font = "bold 20px monospace";
    return labels.filter(([text, x, y, w = 300]) => {
      if (x + w > width || y - 22 < 0 || y + 8 > height) return true;
      // Match the glyph rasterization on opaque dark backgrounds in Chrome.
      const [r, g, b] = ctx.getImageData(x, y - 22, 1, 1).data;
      mask.fillStyle = "rgb(" + r + "," + g + "," + b + ")";
      mask.fillRect(0, 0, w, 30);
      mask.fillStyle = "#fff";
      mask.fillText(text, 0, 22);
      const expected = mask.getImageData(0, 0, w, 30).data;
      const actual = ctx.getImageData(x, y - 22, w, 30).data;
      let error = 0, ink = 0;
      for (let i = 0; i < expected.length; i += 4) {
        const lit = expected[i] > 145;
        if (lit) ink++;
        if (lit !== (actual[i] > 145)) error++;
      }
      return ink < 30 || error > 3;
    }).map(([text]) => text);
  }, { data: image.data, labels, width: image.width, height: image.height });
  assert.deepEqual(mismatches, [], "Unverified screenshot text: " + mismatches.join(", "));
}

function wire(client, sentinel) {
  const events = [];
  async function raw(name, args) {
    assert.ok(!JSON.stringify(args).includes(sentinel), "Synthetic secret entered MCP input");
    const start = performance.now();
    const result = await client.callToolRaw(name, args);
    assert.ok(!JSON.stringify(result).includes(sentinel), "Synthetic secret entered MCP output");
    if (process.env.ASIDE_JOURNEY_TRACE === "1") {
      const { title, nodes, frames, pointable, width, height, change, focus, pages, code } = result.structuredContent;
      console.log("  " + name, JSON.stringify({ title, nodes, frames, pointable, width, height, change, focus, pages, code }));
    }
    events.push({ name, ms: Math.round(performance.now() - start), code: result.structuredContent.code });
    return result;
  }
  async function call(name, args) {
    const result = await raw(name, args);
    assert.ok(!result.isError, name + " failed: " + result.content[0].text);
    return result.structuredContent;
  }
  async function screenshot(page, op, after) {
    const result = await raw("screenshot", { page: page.page, key: op, inline: true, after });
    assert.ok(!result.isError, "Screenshot failed: " + result.content[0].text);
    const shot = result.structuredContent;
    assert.equal(shot.document, page.document);
    page.page = shot.page;
    assert.equal(shot.title, page.title);
    assert.equal(shot.url, page.url);
    const block = one(result.content.filter(b => b.type === "image"), "screenshot");
    assert.equal(block.mimeType, "image/png");
    return { ...shot, data: block.data };
  }
  return { events, raw, call, screenshot };
}

async function finish(w, task, pages) {
  const { report: { pages: done } } = await w.call("finish", { task, key: randomUUID() });
  for (const page of pages) {
    const row = one(done.filter(t => t.item === page.item), "released member");
    assert.equal(row.tabId, page.tabId);
    assert.equal(row.retained, true, "Borrowed site tab must be retained");
    assert.equal(row.detached, true, "Borrowed site tab must be detached");
  }
}

const panel = { x: 250, y: 60, w: 660, h: 450 };
const host = { x: 95, y: 103, region: { x: 20, y: 84, w: 180, h: 40 } };

async function desktop(h, w, browser, samples) {
  const { context, sw, observer } = browser;
  const { baseUrl } = h.fixture;
  const neighbor = await h.openTrackedTab(context, sw, baseUrl + "/journey/neighbor");
  assert.equal(await neighbor.page.locator("h1").innerText(), "Hosts 1");
  if (!samples) {
    // Size the native window for the canvas and debugger notice before opening the borrowed tab.
    const cdp = await context.newCDPSession(neighbor.page);
    try {
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { width: 1280, height: 820 } });
    } finally {
      await cdp.detach();
    }
  }
  const target = await h.openTrackedTab(context, sw, baseUrl + "/journey/h5");
  const token = await target.page.evaluate(() => window.docToken);
  assert.ok(token);
  const geometry = () => target.page.evaluate(() => ({
    width: innerWidth, height: innerHeight, outerWidth, outerHeight, x: scrollX, y: scrollY,
    scale: visualViewport.scale, dpr: devicePixelRatio,
  }));
  const original = await geometry();
  await installProbe(sw);
  const listing = await w.call("tabs", {});
  const row = one(listing.tabs.filter(t => t.tab === listing.current), "current H5");
  assert.ok(row.control && row.active);
  assert.equal(row.title, "H5 workspace");
  assert.equal(row.url, baseUrl + "/journey/h5");
  assert.equal(row.tabId, target.tabId);
  const page = await w.call("attach", { tab: row.tab, key: "desk.attach" });
  assert.equal(page.tabId, target.tabId);
  let image = await w.screenshot(page, "desk.first");
  // Chrome's debugger notification can resize the viewport during the first
  // capture. Only a fresh, pointable viewport authorizes the first input.
  for (let retry = 0; !image.pointable && retry < 2; ++retry)
    image = await w.screenshot(page, "desk.geometry." + retry);
  const stable = await geometry();
  console.log("  H5 geometry=" + JSON.stringify({ original, stable }));
  assert.equal(image.pointable, true, "No pointable view");
  assert.deepEqual([image.width, image.height], [stable.width, stable.height]);
  assert.deepEqual([stable.outerWidth, stable.outerHeight], [original.outerWidth, original.outerHeight]);
  if (samples) {
    await stress(h, w, page, target.page, observer);
  } else {
    await verifyPixels(observer, image, [["Remote workspace", 20, 36], ["Home", 280, 100], ["Hosts", 40, 112, 155]]);
    async function step(op, at, labels, gesture = { kind: "click" }) {
      assert.equal(image.pointable, true, "Expected pointable before " + op);
      const point = { image: image.image, ...at };
      const input = { page: image.page, key: op };
      const result = gesture.kind === "wheel"
        ? await w.call("pointer", { ...input, gesture: { at: point, wheel: { dx: gesture.dx, dy: gesture.dy } } })
        : await w.call("click", { ...input, target: point });
      page.page = result.page;
      image = await w.screenshot(page, op + ".result", { receipt: result.receipt, region: panel, ms: 5000 });
      if (gesture.kind === "wheel") {
        const wheels = await target.page.evaluate(() => window.wheels);
        console.log("  Wheel events=" + JSON.stringify(wheels));
        assert.deepEqual(wheels, [[640, 420, 0, 600, true]]);
      }
      assert.equal(image.change, "settled", op + " did not settle");
      await verifyPixels(observer, image, labels);
    }
    const hosts = ["h-17", "h-32", "h-49", "h-51"];
    await step("desk.hosts", host, [["Hosts 4", 280, 100], ...hosts.map((id, i) => [id, 282, 140 + 44 * i])]);
    const hostsCalls = w.events.length;
    assert.ok(hostsCalls <= 8);
    const count = w.events.length;
    const first = Array.from({ length: 9 }, (_, i) => "cluster-" + (i + 1));
    const second = Array.from({ length: 6 }, (_, i) => "cluster-" + (i + 9));
    const last = ["cluster-11", "cluster-12", "cluster-13", "cluster-14", "cluster-15"];
    const rows = (ids, step) => ids.map((id, i) => [id, 282, 140 + i * step]);
    await verifyPixels(observer, image, [["Clusters", 40, 176, 160]]);
    await step("desk.clusters", { x: 95, y: 166 },
      [["Clusters 1/2", 280, 100], ...rows(first, 42), ["Next", 40, 240, 150]]);
    await step("desk.next", { x: 90, y: 230 },
      [["Clusters 2/2", 280, 100], ...rows(second, 64)]);
    await step("desk.scroll", { x: 640, y: 420 },
      [["Clusters 2/2 end", 280, 100], ...rows(last, 64), ["Open", 765, 396, 90]],
      { kind: "wheel", dx: 0, dy: 600 });
    assert.equal(new Set([...first, ...second, ...last]).size, 15);
    assert.ok(w.events.length - count <= 12);
    const details = w.events.length;
    await step("desk.detail", { x: 780, y: 385, region: { x: 270, y: 369, w: 595, h: 40 } },
      [["Cluster details", 280, 100], ["cluster-15", 280, 160], ["Zone east-4 / healthy", 280, 210]]);
    const actual = await target.page.evaluate(() => [actions, dispatches, docToken]);
    assert.deepEqual(actual[0], ["Hosts 4", "Clusters 1/2", "Clusters 2/2", "Clusters 2/2 end", "Cluster details"]);
    assert.deepEqual(actual[1], [[95, 103, true], [95, 166, true], [90, 230, true], [780, 385, true]]);
    assert.equal(actual[2], token);
    await finish(w, page.task, [page]);
    assert.ok(w.events.length - details <= 5);
    // The native debugger notice persists for several seconds after detach.
    const detached = performance.now();
    await h.waitUntil(async () => {
      const now = await geometry();
      return Object.entries(original).every(([key, value]) => now[key] === value);
    }, 10000, 50, "Chrome did not restore the H5 viewport after finish");
    console.log("  H5 viewport restored after " + Math.round(performance.now() - detached) + " ms");
    console.log("  B4=4 unique hosts (" + hostsCalls + " calls) B5=15 unique clusters, last row verified in detail, events=" + JSON.stringify(w.events));
  }
  const changes = await sw.evaluate(() => globalThis.__asideProbe.events.filter(e =>
    e.method === "active" || e.method === "created" || e.method === "attach"));
  assert.deepEqual(changes.map(e => [e.method, e.tabId]), [["attach", target.tabId]]);
  assert.equal(await neighbor.page.locator("h1").innerText(), "Hosts 1");
}

async function stress(h, w, page, app, observer) {
  let first = 0;
  const cdp = await app.context().newCDPSession(app);
  const shot = after => w.screenshot(page, h.nextOp(), after);
  const prepare = (delay, i) => app.evaluate(([delay, seed]) => prepare(delay, seed), [delay, i]);
  const click = async image => {
    assert.equal(image.pointable, true);
    const result = await w.raw("click", { key: h.nextOp(), page: image.page, target: { image: image.image, ...host } });
    page.page = result.structuredContent.page ?? page.page;
    return result;
  };
  const sent = () => app.evaluate(() => dispatches.slice());
  const allowed = ["IMAGE_CHANGED", "GEOMETRY_CHANGED", "HUMAN_ACTIVE", "STALE_IMAGE", "SCENE_CHANGED", "VIEW_CHANGED", "UNSUPPORTED_GEOMETRY", "USER_EDITED"];
  function rejected(result, kind, seed) {
    const context = kind + " seed=" + seed;
    assert.equal(result.isError, true, "Expected rejection " + context);
    const error = result.structuredContent;
    assert.ok(allowed.includes(error?.code), context + " " + JSON.stringify(error));
    // A move is observable even when the pre-press check prevents mousedown.
    assert.ok(
      (error.stage === "locate" && error.effect === "none") ||
      (error.stage === "dispatch" && error.effect === "unknown"),
      context + " stage=" + error.stage + " effect=" + error.effect,
    );
  }
  for (let i = 0; i < 100; ++i) {
    const delay = 80 + Math.round(((i * 37) % 100) * 1720 / 99);
    await prepare(delay, i);
    for (let retry = 0; ; retry++) {
      const image = await shot();
      await verifyPixels(observer, image, [["Hosts", 40, 112, 150], ["Ready " + i, 280, 100]]);
      const result = await click(image);
      if (!result.isError) {
        first += retry === 0 ? 1 : 0;
        const outcome = await shot({ receipt: result.structuredContent.receipt, region: panel, ms: 5000 });
        assert.equal(outcome.change, "settled", "seed=" + i);
        await verifyPixels(observer, outcome, [["Hosts 4", 280, 100], ["h-51", 282, 272]]);
        assert.deepEqual(await sent(), [[95, 103, true]]);
        break;
      }
      rejected(result, "dynamic", i);
      assert.equal(result.structuredContent.effect, "none", "Cannot retry dynamic seed=" + i);
      assert.deepEqual(await sent(), []);
      assert.ok(retry < 2, "Too many refusals, seed=" + i);
    }
    if ((i + 1) % 20 === 0) console.log("  H5 dynamic samples=" + (i + 1) + " first=" + first);
  }
  const zoom = pageScaleFactor => cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor });
  for (let i = 0; i <= 100; ++i) {
    const kind = i === 100 ? "motion" : ["row", "overlay", "zoom", "user"][i % 4];
    await prepare(80, i);
    const image = await shot();
    if (kind === "zoom") await zoom(1.5);
    else if (kind === "user") await app.mouse.click(930, 525);
    else await app.evaluate(kind => interfere(kind), kind);
    const before = await sent();
    try {
      const result = await click(image);
      assert.deepEqual(await sent(), before, "Wrong dispatch " + kind + " seed=" + i);
      rejected(result, kind, i);
    } finally {
      if (kind === "zoom") await zoom(1);
    }
  }
  await cdp.detach();
  await finish(w, page.task, [page]);
  console.log("  H5 first=" + first + "/100 final=100/100 wrong=0/100 continuous-motion=rejected");
  assert.ok(first >= 95);
}

function authorizedForm(profile, base, auth, value) {
  return {
    alias: "fixture.login", kind: "field", profile, origins: [base, base, auth], selector: "#access",
    type: "password", action: auth + "/journey/connect", expires: Date.now() + 300000, value,
  };
}

async function ssh(h, w, browser, sentinel) {
  const { context, sw, observer } = browser;
  const { baseUrl: base, crossSiteBaseUrl: auth } = h.fixture;
  const url = base + "/journey/portal";
  const target = await h.openTrackedTab(context, sw, url);
  const portal = target.page;
  const docToken = await portal.evaluate(() => window.docToken);
  assert.ok(docToken);
  // DOMContentLoaded can fire while Chrome is still loading the portal's frames.
  await h.waitUntil(() => sw.evaluate(async id => (await chrome.tabs.get(id)).status === "complete", target.tabId),
    5000, 25, "Chrome did not finish loading the workspace portal");
  await installProbe(sw);
  const found = await w.call("tabs", { query: "Workspace portal" });
  assert.ok(!found.more);
  const source = one(found.tabs.filter(t => t.url === url && t.control), "portal");
  assert.equal(source.tabId, target.tabId);
  const page = await w.call("attach", { key: "portal.attach", tab: source.tab });
  const { item, task } = page;
  assert.equal(page.tabId, target.tabId);
  async function see(value) {
    const tree = await w.call("inspect", { page: page.page, values: true,
      when: { conditions: [{ text: value }], timeoutMs: 5000 } });
    assert.equal(tree.document, page.document);
    assert.equal(tree.url, url);
    assert.ok(!tree.more);
    return tree;
  }
  function field(tree, name, role, origins, grant = false) {
    const node = one(tree.nodes.filter(n => n.name === name && (!role || n.role === role)), name);
    assert.ok(node.ref, "Missing reference for " + name);
    if (grant) assert.equal(node.grantMatch, true);
    const chain = [];
    for (let id = node.frame; id;) {
      const frame = one(tree.frames.filter(f => f.id === id), "frame for " + name);
      assert.ok(frame.accessible && frame.document);
      chain.unshift(frame.origin);
      assert.ok(chain.length <= tree.frames.length);
      id = frame.parent;
    }
    assert.deepEqual(chain, origins, "Wrong frame chain for " + name);
    return { ref: node.ref };
  }
  const inner = [base, base], login = [base, base, auth];
  async function click(tree, target, key) {
    page.page = (await w.call("click", { key, page: tree.page, target })).page;
  }
  let d = await see("Workspace A");
  const workspace = field(d, "Workspace A", "row", inner);
  assert.ok(d.nodes.find(n => n.ref === workspace.ref).states?.some(s => /collapsed|expanded.*false/.test(s)));
  await click(d, workspace, "portal.expand");
  d = await see("Web SSH");
  await click(d, field(d, "Web SSH", "button", inner), "portal.web");
  d = await see("Connect");
  const protocol = await w.call("fill", { key: "portal.protocol", page: d.page, fields: [
    { target: field(d, "Protocol", "combobox", login), value: { select: [{ label: "SSH" }] } },
  ] });
  assert.equal(protocol.completed, 1);
  page.page = protocol.page;
  d = await see("Connect");
  const grant = { grant: "fixture.login" };
  const filled = await w.call("fill", { key: "portal.form", page: d.page, fields: [
    { target: field(d, "Account", "textbox", login), value: "demo" },
    { target: field(d, "Access", undefined, login, true), value: grant },
  ] });
  assert.equal(filled.completed, 2);
  page.page = filled.page;
  d = await see("Connect");
  const frame = portal.frame({ url: auth + "/journey/auth" });
  const decoy = portal.frame({ url: auth + "/journey/decoy" });
  assert.ok((await frame.locator("#access").inputValue()) === sentinel, "Wrong synthetic grant delivered");
  assert.equal(await decoy.locator("#access").inputValue(), "");
  await click(d, field(d, "Connect", "button", login), "portal.submit");
  const state = await w.call("status", { task, from: "portal.submit", opener: item, waitMs: 5000 });
  const candidate = one(state.members.filter(t => t.access === "popup" && t.opener === item), "related popup");
  assert.ok(candidate.originKey === "portal.submit" || candidate.reason === "ORIGIN_UNCONFIRMED");
  assert.ok(candidate.document);
  assert.equal(candidate.url, base + "/journey/console");
  const popup = one(context.pages().filter(p => p.url() === candidate.url), "Chrome popup");
  const token = await popup.evaluate(() => window.docToken);
  assert.ok(token);
  const shell = await w.call("attach", { key: "shell.attach", tab: candidate.tab, task });
  assert.equal(shell.document, candidate.document);
  assert.equal(shell.task, task);
  assert.notEqual(shell.item, item);
  let image = await w.screenshot(shell, "shell.first");
  assert.ok(image.focus?.receiver, "Terminal lacks input focus");
  await verifyPixels(observer, image, [["Console connected", 20, 40], ["Welcome", 20, 100], ["ready 0 >", 20, 145]]);
  assert.deepEqual(await frame.evaluate(() => [writes, submits]), [1, 1]);
  assert.deepEqual(await portal.evaluate(() => [installs, docToken]), [0, docToken]);
  const created = await sw.evaluate(() => globalThis.__asideProbe.events.filter(e => e.method === "created").map(e => e.tabId));
  assert.deepEqual(created, [shell.tabId]);
  const loginCalls = w.events.length;
  assert.ok(loginCalls <= 18);
  const answers = [["alpha", "OK 17"], ["beta", "OK 83"], ["gamma", "OK 29"]];
  const { role: receiverRole } = image.focus;
  for (const [i, [query, answer]] of answers.entries()) {
    assert.ok(image.focus?.receiver);
    assert.ok(image.focus.frame);
    assert.equal(image.focus.role, receiverRole);
    assert.equal(await popup.evaluate(() => document.activeElement.tagName), "TEXTAREA");
    const op = "shell.query." + i;
    const write = await w.call("press", { key: op, page: image.page, text: "fixture " + query, enter: true });
    shell.page = write.page;
    image = await w.screenshot(shell, "shell.result." + i, {
      receipt: write.receipt, region: { x: 12, y: 65, w: 150, h: 100 }, ms: 5000,
    });
    assert.equal(image.change, "settled");
    await verifyPixels(observer, image, [[answer, 20, 100], ["ready " + (i + 1) + " >", 20, 145]]);
  }
  await popup.locator("input").focus();
  const rejected = await w.raw("press", { key: "shell.refuse", page: image.page, text: "refuse" });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.code, "FOCUS_CHANGED");
  assert.equal(await popup.locator("input").inputValue(), "");
  assert.deepEqual(await popup.evaluate(() => [docToken, queries]), [token, answers.map(([id]) => "fixture " + id)]);
  await finish(w, task, [page, shell]);
  assert.ok(w.events.length - loginCalls <= 12);
  assert.equal(await popup.evaluate(() => window.docToken), token);
  assert.equal(await portal.evaluate(() => window.docToken), docToken);
  console.log("  B3 portal=" + loginCalls + " follow-up=" + (w.events.length - loginCalls) + " events=" + JSON.stringify(w.events));

  // Adversarial checks are separate from the positive path's call budget.
  const follow = await w.call("tabs", { query: "Workspace portal" });
  const again = await w.call("attach", { key: "check.attach", tab: one(follow.tabs, "portal").tab });
  const fresh = () => w.call("inspect", { page: again.page });
  for (const [alias, name, origins] of [
    ["fixture.login", "Access", login],
    ["fixture.wrong-frame", "Other access", [base, auth]],
    ["fixture.expired", "Access", login],
  ]) {
    const tree = await fresh();
    const node = tree.nodes.find(n => n.name === name);
    // Password controls without a grant can be absent from the accessibility tree.
    const target = node?.ref ? field(tree, name, undefined, origins) : {
      css: "#access", frame: one(tree.frames.filter(f => f.origin === auth &&
        (tree.frames.find(p => p.id === f.parent)?.parent ? 3 : 2) === origins.length), "login frame").id,
    };
    const denied = await w.raw("fill", { key: h.nextOp(), page: tree.page, fields: [{ target, value: { grant: alias } }] });
    again.page = denied.structuredContent.page ?? again.page;
    assert.equal(denied.isError, true, "Grant should be rejected: " + alias);
    assert.ok(["DENIED", "GRANT_REQUIRED"].includes(denied.structuredContent.code));
    assert.equal(denied.structuredContent.completed ?? 0, 0);
    assert.equal(await decoy.locator("#access").inputValue(), "");
    assert.deepEqual(await frame.evaluate(() => [writes, submits]), [1, 1]);
  }
  const tree = await fresh();
  const popupStatus = from => w.call("status", { task: again.task, from, opener: again.item, waitMs: 5000 });
  again.page = (await w.call("click", {
    key: "check.double", page: tree.page, target: field(tree, "Open two previews", "button", [base]),
  })).page;
  const previews = await popupStatus("check.double");
  const options = previews.members.filter(t => t.access === "popup" && t.opener === again.item);
  assert.equal(new Set(options.map(t => t.tab)).size, 2, "Ambiguous popups collapsed to one");
  assert.ok(options.every(t => t.url === base + "/journey/neighbor"));
  const redirect = await fresh();
  await w.call("click", {
    key: "check.redirect", page: redirect.page, target: field(redirect, "Open redirected preview", "button", [base]),
  });
  const redirects = await popupStatus("check.redirect");
  const landed = one(redirects.members.filter(t => t.opener === again.item &&
    t.url === base + "/redirect-target"), "redirected popup");
  const proof = await w.call("attach", { key: "check.landed", task: again.task, tab: landed.tab });
  assert.equal(proof.document, landed.document);
  assert.equal(proof.title, "Redirect Target Ready");
  await finish(w, again.task, [again, proof]);
  console.log("  B3 denied exhausted, wrong frame and expired grants, two unclaimed candidates and a 302");
}

async function directLogin(h, w, { context, sw }, deskTabId) {
  const url = h.fixture.baseUrl + "/direct-portal";
  const target = await h.openTrackedTab(context, sw, url, { activateDeskId: deskTabId });
  await target.page.waitForLoadState("load");
  const listing = await w.call("tabs", { query: "direct-portal" });
  const row = one(listing.tabs.filter(t => t.tabId === target.tabId), "login portal");
  const lease = await w.call("attach", { tab: row.tab, key: randomUUID() });
  const tree = await w.call("inspect", { page: lease.page, when: { conditions: [{ text: "Password" }] } });
  const fields = ["Password", "Code", "Payment"].map((name, i) => {
    const node = one(tree.nodes.filter(n => n.name === name), name);
    const frame = tree.frames.find(f => f.id === node.frame);
    assert.ok(frame?.accessible && tree.frames.find(f => f.id === frame.parent)?.parent);
    return { target: { ref: node.ref }, value: randomUUID(), submit: i === 2 };
  });
  const result = await w.call("fill", { key: randomUUID(), page: lease.page, fields });
  assert.equal(result.completed, 3);
  const after = await w.call("inspect", { page: result.page, values: true,
    when: { conditions: [{ text: "Accepted 1" }] }, find: { query: "Accepted 1" } });
  assert.ok(after.nodes.some(n => n.match));
  assert.ok(fields.every(f => !JSON.stringify(after).includes(f.value)));
  const form = target.page.frame({ url: h.fixture.baseUrl + "/direct" });
  assert.equal(await form.evaluate(() => submissions), 1);
  for (const [i, id] of ["password", "otp", "card"].entries())
    assert.ok(await form.locator("#" + id).inputValue() === fields[i].value);
  await finish(w, lease.task, [lease]);
}

export async function runJourney(h, mode) {
  const { tracker, fixture, scratch, headed, McpClient, cliPath } = h;
  const userDataDir = join(scratch, "chrome");
  const { pairingCode } = h.setupProfile(userDataDir, scratch);
  // The restoration check needs the native viewport before debugger attachment.
  const profile = await h.launchProfile(tracker, fixture, {
    userDataDir, asideHome: scratch, headed, viewport: mode === "h5" ? null : undefined,
  });
  const { context, sw, deskTabId, extId } = profile;
  const pairing = new McpClient(scratch, tracker, cliPath, { cwd: scratch });
  await pairing.initialize();
  const { deskRow } = await h.pairViaPopup(context, extId, pairingCode, pairing, deskTabId, sw);
  await pairing.close();
  const sentinel = "synthetic-" + randomUUID();
  const field = authorizedForm(deskRow.profile, fixture.baseUrl, fixture.crossSiteBaseUrl, sentinel);
  const policy = mode !== "ssh" ? undefined : { grants: [
    field, { ...field, alias: "fixture.wrong-frame" }, { ...field, alias: "fixture.expired", expires: Date.now() - 1 },
  ] };
  const cwd = join(scratch, "workspace");
  mkdirSync(cwd);
  const client = new McpClient(scratch, tracker, cliPath, { cwd, root: cwd, policy });
  const w = wire(client, sentinel);
  console.log("  chrome=" + profile.browser.pid + " mcp=" + client.pid + " scratch=" + scratch);
  const observer = one(context.pages().filter(p => p.url() === fixture.baseUrl + "/desk"), "observer");
  try {
    await client.initialize();
    const browser = { context, sw, observer };
    if (mode === "ssh") await ssh(h, w, browser, sentinel);
    else if (mode === "direct-login") await directLogin(h, w, browser, deskTabId);
    else await desktop(h, w, browser, mode === "h5-samples");
    assert.deepEqual(readdirSync(cwd), [], "Unexpected intermediate files in workspace");
  } finally {
    await client.close();
    assert.ok(!client.stderrChunks.join("").includes(sentinel), "Synthetic secret leaked in stderr");
  }
}
