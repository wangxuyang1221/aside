import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { installProbe } from "./attached.mjs";

const contracts = JSON.parse(readFileSync(new URL("./contracts.json", import.meta.url), "utf8"));
const trace = process.env.ASIDE_PARITY_TRACE === "1";

// Preserve both call shapes on overlapping names. Shared v3 arguments can be
// optional at discovery time, but their guards must still hold at runtime.
function checkShape(actual, expected, path) {
  assert.ok(actual, `Missing schema at ${path}`);
  assert.equal(actual.type, expected.type, path);
  for (const key of ["const", "default"]) {
    if (key in expected) assert.equal(actual[key], expected[key], `${path}.${key}`);
  }
  if (expected.enum) for (const value of expected.enum)
    assert.ok(actual.enum?.includes(value), `${path} lost ${value}`);
  if (expected.anyOf) for (const shape of expected.anyOf)
    checkShape(actual.anyOf?.find(candidate => candidate.type === shape.type), shape, path);
  if (expected.items) checkShape(actual.items, expected.items, path + "[]");
  if (typeof expected.additionalProperties === "object")
    checkShape(actual.additionalProperties, expected.additionalProperties, path + ".*");
  for (const [key, shape] of Object.entries(expected.properties ?? {}))
    checkShape(actual.properties?.[key], shape, path + "." + key);
  for (const key of actual.required ?? [])
    assert.ok(expected.required?.includes(key), `${path} now requires ${key}`);
}

export function checkCatalog(tools, upstream = false) {
  const sources = upstream ? [contracts.playwright] : [contracts.playwright, contracts.aside];
  const expected = new Set(sources.flatMap(Object.keys));
  if (!upstream) expected.add("aside_select");
  const actual = new Map(tools.map(tool => [tool.name, tool.inputSchema]));
  assert.equal(actual.size, tools.length, "Duplicate tool names");
  assert.deepEqual([...actual.keys()].sort(), [...expected].sort());
  if (!upstream) checkShape(actual.get("aside_select"), {
    type: "object", properties: { task: { type: "string" }, page: { type: "string" } }, required: ["task", "page"],
  }, "aside_select");
  for (const source of sources) for (const [name, schema] of Object.entries(source))
    checkShape(actual.get(name), schema, name);
  console.log(`catalog tools=${actual.size} playwright=${Object.keys(contracts.playwright).length} v3=${upstream ? 0 : Object.keys(contracts.aside).length}`);
}

export const parityPage = `<!doctype html><meta charset="utf-8"><title>Dispatch board</title>
<style>h1{margin:0;height:50px} section{height:40px} button {width:130px;height:40px} body{min-height:1100px}</style>
<h1>Dispatch board</h1>
<section aria-label="Details">
  <input id="note" aria-label="Note" onkeydown="events.push(event.key)">
  <input id="send" type="checkbox" aria-label="Send">
  <input id="air" type="radio" aria-label="Air">
  <select id="size" aria-label="Size"><option>Small</option><option>Large</option></select>
  <input id="speed" type="range" aria-label="Speed">
</section>
<button id="mark" onclick="events.push('mark')" ondblclick="events.push('twice:'+event.shiftKey)"
  oncontextmenu="event.preventDefault(); events.push('menu')">Record check</button>
<button id="from" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','parcel')"
  onmouseenter="events.push('hover')">Pickup</button>
<button id="to" ondragover="event.preventDefault()" ondrop="receive(event)">Delivery</button>
<button id="ask" onclick="events.push('reply:'+prompt('Tracking number'))">Ask</button>
<button id="choose" onclick="document.querySelector('#files').click()">Choose</button>
<input type="file" id="files" hidden multiple onchange="upload(this.files)">
<button id="inspect" onclick="inspectDelivery()">Inspect</button>
<button onclick="window.trusted=event.isTrusted; window.receipt=window.open('/doc','_blank')">Open receipt</button>
<p id="state">Pending delivery</p>
<script>
  window.events = [];
  window.token = crypto.randomUUID();
  async function upload(files) {
    for (const file of files) events.push(file.name + ':' + await file.text());
  }
  function receive(e) {
    e.preventDefault();
    events.push('drop:' + e.dataTransfer.getData('text/plain'));
    upload(e.dataTransfer.files);
  }
  async function inspectDelivery() {
    console.info("route-open");
    console.warn("fragile-cargo");
    const response = await fetch('/parity-receipt', { method: 'POST', body: 'package-104' });
    document.querySelector('#state').textContent = await response.text();
  }
</script>`;

export function driver(client, cwd) {
  const called = new Set();
  async function raw(name, args = {}) {
    const result = await client.callToolRaw(name, args);
    const text = result.content[0].text;
    assert.ok(!result.isError, `${name} ${JSON.stringify(args)}: ${text}`);
    assert.match(text, /^### /, `${name} did not return Playwright content: ${text}`);
    called.add(name);
    return { text, content: result.content };
  }
  const call = async (name, args) => (await raw(name, args)).text;
  const result = text => {
    const match = /^### Result\n([\s\S]*?)(?=\n### |$)/.exec(text);
    assert.ok(match, "Missing result section: " + text);
    return match[1];
  };
  const evaluate = async (expression, target) => {
    const text = await call("browser_evaluate", { function: expression, target });
    return JSON.parse(result(text));
  };
  const read = file => readFileSync(join(cwd, file), "utf8");
  return { called, raw, call, evaluate, read, cwd };
}

async function exercisePage(d, extractRef, observer) {
  const { raw, call, evaluate, read, cwd } = d;
  const snapshot = await call("browser_snapshot", { boxes: true });
  assert.match(snapshot, /### Snapshot[\s\S]*\[box=[\d., -]+\]/);
  const ref = (role, name, text = snapshot) => {
    const value = extractRef(text, role, name);
    assert.match(value, /^(?:f\d+)?e\d+$/);
    return value;
  };
  const found = await call("browser_find", { regex: "Record che.k", maxResults: 1 });
  const mark = ref("button", "Record check", found);
  await call("browser_find", { text: "Delivery", filename: "find.txt" });
  assert.match(read("find.txt"), /Delivery.*\[ref=/);
  const subtree = await call("browser_snapshot", { target: ref("region", "Details"), depth: 1 });
  assert.match(subtree, /textbox "Note"/);
  assert.doesNotMatch(subtree, /Record check|option "Large"/);
  await call("browser_snapshot", { target: "#mark", filename: "button.yml" });
  assert.match(read("button.yml"), /button "Record check"/);
  assert.doesNotMatch(read("button.yml"), /Pickup/);

  await call("browser_click", { element: "Record", target: mark, button: "left", doubleClick: true, modifiers: ["Shift"] });
  await call("browser_click", { target: "#mark", button: "right" });
  await call("browser_hover", { target: ref("button", "Pickup"), element: "Pickup" });
  assert.deepEqual(await evaluate("() => events"), ["mark", "mark", "twice:true", "menu", "hover"]);
  await call("browser_drag", {
    startElement: "Pickup", startTarget: ref("button", "Pickup"),
    endElement: "Delivery", endTarget: ref("button", "Delivery"),
  });
  assert.equal(await evaluate("() => events.at(-1)"), "drop:parcel");
  const fields = [
    ["textbox", "Note", "mail"],
    ["checkbox", "Send", "true"],
    ["radio", "Air", "true"],
    ["combobox", "Size", "Large"],
    ["slider", "Speed", "37"],
  ].map(([type, name, value]) => ({ type, name, value, target: ref(type, name) }));
  await call("browser_fill_form", { fields });
  assert.deepEqual(await evaluate("() => [note.value,send.checked,air.checked,size.value,speed.value]"), ["mail", true, true, "Large", "37"]);
  await call("browser_select_option", { target: ref("combobox", "Size"), values: ["Small"] });
  assert.equal(await evaluate("el => el.value", "#size"), "Small");
  await call("browser_type", { target: "#note", text: "" });
  await call("browser_type", { target: ref("textbox", "Note"), text: "xyz", slowly: true, submit: true });
  await call("browser_press_key", { key: "End" });
  assert.deepEqual(await evaluate("() => events.slice(-5)"), ["x", "y", "z", "Enter", "End"]);
  assert.equal(await evaluate("el => el.value", ref("textbox", "Note")), "xyz");
  if (observer) assert.deepEqual(await observer.evaluate(() => [send.checked, speed.value, events.at(-1)]), [true, "37", "End"]);
  console.log("  verified native refs, selectors, find, clicks, hover, drag, form and keyboard");

  const click = target => call("browser_click", { target });
  assert.match(await click("#ask"), /Tracking number[\s\S]*browser_handle_dialog/);
  await call("browser_handle_dialog", { accept: true, promptText: "BR-421" });
  assert.equal(await evaluate("() => events.at(-1)"), "reply:BR-421");
  assert.match(await click("#ask"), /browser_handle_dialog/);
  await call("browser_handle_dialog", { accept: false });
  assert.equal(await evaluate("() => events.at(-1)"), "reply:null");
  const paths = ["first.txt", "second.txt"].map(file => join(cwd, file));
  writeFileSync(paths[0], "blue");
  writeFileSync(paths[1], "green");
  assert.match(await click("#choose"), /browser_file_upload/);
  await call("browser_file_upload", {});
  assert.equal(await evaluate("() => files.files.length"), 0);
  assert.match(await click("#choose"), /browser_file_upload/);
  await call("browser_file_upload", { paths });
  assert.deepEqual(await evaluate("() => events.slice(-2)"), ["first.txt:blue", "second.txt:green"]);
  await call("browser_drop", { target: "#to", data: { "text/plain": "manifest" } });
  assert.equal(await evaluate("() => events.at(-1)"), "drop:manifest");
  await call("browser_drop", { target: ref("button", "Delivery"), paths: paths.slice(0, 1) });
  assert.deepEqual(await evaluate("() => events.slice(-2)"), ["drop:", "first.txt:blue"]);
  console.log("  verified prompt replies, chooser cancellation, file contents and MIME drop");

  await click("#inspect");
  assert.match(await call("browser_wait_for", { text: "Shipment accepted", time: 3 }), /Waited for Shipment accepted/);
  assert.match(await call("browser_wait_for", { textGone: "Pending delivery" }), /Waited for Pending delivery/);
  const consoleText = await call("browser_console_messages", { level: "warning", all: true });
  assert.match(consoleText, /fragile-cargo/);
  assert.doesNotMatch(consoleText, /route-open/);
  await call("browser_console_messages", { level: "info", filename: "messages.log" });
  assert.match(read("messages.log"), /route-open/);
  const network = await call("browser_network_requests", { static: false, filter: "parity-receipt", all: true });
  const request = /^(\d+)\. \[POST\] .*parity-receipt.*\[200\]/m.exec(network);
  assert.ok(request, network);
  const index = Number(request[1]);
  assert.match(await call("browser_network_request", { index }), /parity-receipt[\s\S]*200/);
  assert.match(await call("browser_network_request", { index, part: "request-headers" }), /content-type: text\/plain/i);
  assert.match(await call("browser_network_request", { index, part: "response-headers" }), /cache-control: no-store/i);
  assert.match(await call("browser_network_request", { index, part: "request-body" }), /package-104/);
  await call("browser_network_requests", { static: true, filename: "network.log" });
  assert.match(read("network.log"), /\[POST\].*parity-receipt/);
  await call("browser_network_request", { index, part: "response-body", filename: "response.txt" });
  assert.equal(read("response.txt").trim(), "Shipment accepted");
  console.log("  verified waits, filtered console, network index, request and response bodies");

  await call("browser_resize", { width: 831, height: 612 });
  assert.deepEqual(await evaluate("() => [innerWidth,innerHeight]"), [831, 612]);
  await call("browser_emulate_media", { colorScheme: "dark", media: "print", reducedMotion: "reduce" });
  const media = "() => ['print','(prefers-color-scheme: dark)','(prefers-reduced-motion: reduce)'].map(q => matchMedia(q).matches)";
  assert.deepEqual(await evaluate(media), [true, true, true]);
  await call("browser_emulate_media", { media: null });
  assert.deepEqual(await evaluate(media), [false, true, true]);
  const shot = await raw("browser_take_screenshot", { type: "png", scale: "css", target: mark, element: "Record" });
  const image = shot.content.find(block => block.type === "image");
  assert.equal(image?.mimeType, "image/png");
  const png = Buffer.from(image.data, "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [130, 40]);
  const autoFile = /\[Screenshot[^\]]*\]\(([^)]+\.png)\)/.exec(shot.text);
  assert.ok(autoFile, "Missing auto-generated screenshot link");
  assert.deepEqual(readFileSync(resolve(cwd, autoFile[1])), png);
  const viewport = await raw("browser_take_screenshot");
  const bytes = Buffer.from(viewport.content.find(block => block.type === "image").data, "base64");
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [831, 612]);
  // A non-overlay scrollbar occupies part of the viewport, outside the document.
  const documentSize = await evaluate("() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]");
  assert.ok(documentSize[1] >= 1100, "Expected a scrollable document");
  const full = await call("browser_take_screenshot", { scale: "css", fullPage: true, filename: "board.png" });
  assert.match(full, /board\.png/);
  const board = readFileSync(join(cwd, "board.png"));
  assert.deepEqual([board.readUInt32BE(16), board.readUInt32BE(20)], documentSize);
  await call("browser_take_screenshot", { type: "jpeg", scale: "device", filename: "board.jpg" });
  assert.equal(readFileSync(join(cwd, "board.jpg")).readUInt16BE(0), 0xffd8);
  await call("browser_take_screenshot", { type: "webp", scale: "css", filename: "board.webp" });
  assert.equal(readFileSync(join(cwd, "board.webp")).toString("ascii", 8, 12), "WEBP");
  await call("browser_evaluate", { target: "#state", function: "el => el.textContent", filename: "state.json" });
  assert.equal(JSON.parse(read("state.json")), "Shipment accepted");
  const code = "async page => { await page.getByRole('textbox', {name:'Note'}).fill('Signed'); return page.title(); }";
  assert.match(await call("browser_run_code_unsafe", { code }), /### Result\n"Dispatch board"/);
  writeFileSync(join(cwd, "read.js"), "async page => page.locator('#note').inputValue()");
  assert.match(await call("browser_run_code_unsafe", { filename: "read.js" }), /### Result\n"Signed"/);
  if (observer) assert.equal(await observer.locator("#note").inputValue(), "Signed");
  console.log("  verified viewport, media, image bytes, files and trusted Playwright code");
  return () => {
    assert.deepEqual(readFileSync(resolve(cwd, autoFile[1])), png);
    assert.deepEqual(readFileSync(join(cwd, "board.png")), board);
    assert.equal(read("response.txt").trim(), "Shipment accepted");
  };
}

async function exerciseTabs(d, baseUrl, daily) {
  const { call, evaluate } = d;
  const tabs = args => call("browser_tabs", args);
  const current = (text, path) => {
    const row = text.split("\n").find(line => line.includes("(current)") && line.includes(baseUrl + path));
    assert.ok(row, "No current tab at " + path + ": " + text);
    return Number(/^- (\d+):/.exec(row)[1]);
  };
  const listed = await tabs({ action: "list" });
  assert.doesNotMatch(listed, /Aside Desk|Research Note One/);
  const original = current(listed, "/parity");
  const token = await evaluate("() => token");
  const blank = await tabs({ action: "new" });
  assert.match(blank, /\(current\).*\(about:blank\)/);
  assert.equal(await evaluate("() => location.href"), "about:blank");
  await call("browser_navigate", { url: baseUrl + "/home" });
  assert.equal(await evaluate("() => location.pathname"), "/home");
  await tabs({ action: "close" });
  assert.doesNotMatch(await tabs({ action: "list" }), /Repository Home/);
  current(await tabs({ action: "select", index: original }), "/parity");
  const other = current(await tabs({ action: "new", url: baseUrl + "/doc" }), "/doc");
  assert.notEqual(other, original);
  const created = daily ? (await daily.tabs()).find(tab => tab.url === baseUrl + "/doc") : undefined;
  if (daily) assert.ok(created, "browser_tabs new did not create a Chrome tab");
  assert.match(await call("browser_snapshot"), /Design Spec Notes/);
  current(await tabs({ action: "select", index: original }), "/parity");
  assert.equal(await evaluate("() => token"), token);
  const selected = await tabs({ action: "select", index: other });
  current(selected, "/doc");
  assert.doesNotMatch(await tabs({ action: "close", index: other }), /\[Design Spec Notes\]/);
  if (daily) assert.ok(!(await daily.tabs()).some(tab => tab.id === created.id), "Closed tab still exists in Chrome");
  current(await tabs({ action: "select", index: original }), "/parity");
  assert.match(await call("browser_navigate", { url: baseUrl + "/issue" }), /Issue #108 Tracking/);
  assert.equal(await evaluate("() => location.pathname"), "/issue");
  await call("browser_navigate_back");
  assert.equal(await evaluate("() => location.pathname"), "/parity");
  const open = async isolatedContext => {
    const result = await tabs({ action: "new", url: baseUrl + "/parity", isolatedContext });
    current(result, "/parity");
    return evaluate("() => [localStorage.route ?? null, document.cookie]");
  };
  await evaluate("() => { localStorage.route='base'; document.cookie='route=base'; return true }");
  assert.deepEqual(await open("alpha"), [null, ""]);
  await evaluate("() => { localStorage.route='alpha'; document.cookie='route=alpha'; return true }");
  assert.deepEqual(await open("alpha"), ["alpha", "route=alpha"]);
  assert.deepEqual(await open("beta"), [null, ""]);
  await tabs({ action: "close" });
  current(await tabs({ action: "select", index: original }), "/parity");
  assert.deepEqual(await evaluate("() => [localStorage.route, document.cookie]"), ["base", "route=base"]);
  console.log("  verified navigation, back, indexed selection, close and named context storage");
}

async function prepareDaily(h, client, url, mode) {
  const { tracker, fixture, scratch, headed, McpClient, cliPath } = h;
  const userDataDir = join(scratch, "chrome");
  const { pairingCode } = h.setupProfile(userDataDir, scratch);
  const { context, sw, extId, deskTabId, deskWindowId } = await h.launchProfile(tracker, fixture, { userDataDir, asideHome: scratch, headed });
  await h.pairViaPopup(context, extId, pairingCode, client, deskTabId, sw);
  const target = await h.openTrackedTab(context, sw, url, { activateDeskId: deskTabId });
  // The inspection session must leave prompt handling to the stdio client.
  target.page.on("dialog", () => {});
  const tabs = () => sw.evaluate(async () => (await chrome.tabs.query({})).map(({ id, url, active }) => ({ id, url, active })));
  const before = await tabs();
  await installProbe(sw);
  if (mode === "popup" || mode === "indexed-close") return { target, tabs, context, sw, deskTabId };
  const fresh = new McpClient(scratch, tracker, cliPath, { cwd: scratch, trace });
  try {
    await fresh.initialize();
    await fresh.listTools();
    await client.callToolOk("aside_status");
    await h.findAll(client);
    assert.deepEqual(await tabs(), before);
    const writes = await sw.evaluate(() => globalThis.__asideProbe.events.filter(event =>
      ["attach", "created", "active", "update", "group"].includes(event.method)));
    assert.deepEqual(writes, [], "Discovery changed Chrome or attached a debugger");
    const bare = driver(fresh, scratch);
    assert.match(await bare.call("browser_snapshot"), /Aside Desk/);
    await bare.call("browser_type", { target: "input", text: "desk-owned" });
    const desk = context.pages().find(page => page.url() === fixture.baseUrl + "/desk");
    assert.equal(await desk.locator("input").inputValue(), "desk-owned");
    await bare.call("browser_close");
    assert.deepEqual(await tabs(), before, "Closing the implicit session changed the borrowed tab");
  } finally {
    await fresh.close();
  }
  const { task } = await client.callToolOk("aside_begin", { v: 3 });
  const peer = await client.callToolOk("aside_open", {
    task, op: h.nextOp(), url: fixture.baseUrl + "/research-1", disposition: "temporary",
  });
  const check = async () => {
    const rows = await tabs();
    assert.deepEqual(rows.filter(t => t.active).map(t => t.id), [deskTabId]);
    assert.ok(rows.some(t => t.id === target.tabId && t.url === url), "Lost the original borrowed tab");
    const activated = await sw.evaluate(id => globalThis.__asideProbe.events.filter(e =>
      e.method === "active" || e.method === "focus" && e.detail !== id), deskWindowId);
    assert.deepEqual(activated, [], "Unexpected foreground tab or window change");
    const state = await client.callToolOk("browser_snapshot", { page: peer.page });
    assert.match(state.snapshot, /Research Note One/);
    await client.callToolOk("aside_finish", { task, op: h.nextOp() });
  };
  console.log("  verified non-mutating discovery and implicit active-tab workflow");
  return { target, tabs, check, peer };
}

async function selectPage(h, client, mode, url, daily) {
  const { task } = await client.callToolOk("aside_begin", { v: 3, mode });
  const args = { task, op: h.nextOp() };
  let opened;
  if (daily) {
    const row = (await h.findAll(client)).rows.find(r => r.tabId === daily.target.tabId);
    opened = await client.callToolOk("aside_claim", { ...args, candidate: row.candidate });
    assert.equal(opened.tabId, daily.target.tabId);
  } else {
    opened = await client.callToolOk("aside_open", { ...args, url });
  }
  await client.callToolOk("aside_select", { task, page: opened.page });
  return { task, ...opened };
}

async function checkGuards(h, client, d, page) {
  const snapshot = () => client.callToolOk("browser_snapshot", { page });
  const before = await snapshot();
  assert.ok(before.revision);
  await client.callToolError("browser_click", { page, revision: before.revision, op: h.nextOp(), target: "#send" });
  const { revision, snapshot: tree } = await snapshot();
  const target = h.extractRef(tree, "checkbox", "Send");
  const click = () => ({ page, revision, target, op: h.nextOp() });
  await client.callToolOk("browser_click", click());
  await client.callToolError("browser_click", click(), "STALE_REF");
  assert.equal(await d.evaluate("el => el.checked", "#send"), true);
  const previous = await snapshot();
  await d.call("browser_click", { target: "#send" });
  await client.callToolError("browser_click", {
    page, revision: previous.revision, target: h.extractRef(previous.snapshot, "checkbox", "Send"), op: h.nextOp(),
  }, "STALE_REF");
  assert.equal(await d.evaluate("el => el.checked", "#send"), false);
  console.log("  verified v3 JSON, selector rejection, consumed and superseded revisions");
}

async function stopPending(h, client, lease, daily) {
  const { task, page, member } = lease;
  const gate = h.fixture.holdResponse("/parity-gate");
  const code = `async page => {
    await page.evaluate(async () => (await fetch('/parity-gate')).text());
    await page.getByRole('textbox', { name: 'Note' }).fill('late write');
  }`;
  const pending = client.callToolError("browser_run_code_unsafe", { code }, "USER_STOPPED", 12_000);
  // Keep failures observable even when the script returns before reaching the gate.
  const started = h.waitUntil(gate.pending, 5000, 25, "Playwright did not start the pending script");
  try {
    await Promise.race([started, pending.then(() => assert.fail("Script stopped before aside_stop"))]);
    await client.callToolOk("aside_stop", { task, member, op: h.nextOp() }, 3500);
    await client.callToolError("browser_snapshot", { page }, "USER_STOPPED");
  } finally {
    gate.resume();
  }
  await pending;
  await client.callToolError("browser_evaluate", { function: "() => location.pathname" }, "USER_STOPPED");
  if (daily) assert.notEqual(await daily.target.page.locator("#note").inputValue(), "late write");
}

async function sitePopup(h, d, daily, client) {
  const targetRef = h.extractRef(await d.call("browser_snapshot"), "button", "Open receipt");
  await d.call("browser_click", { target: targetRef });
  const url = h.fixture.baseUrl + "/doc";
  const popup = daily && await h.waitUntil(() => daily.context.pages().find(p => p.url() === url), 5000, 50, "No site popup");
  const row = daily && (await daily.tabs()).find(t => t.url === url);
  let index = await h.waitUntil(async () => {
    const list = await d.call("browser_tabs", { action: "list" });
    return /^- (\d+):.*\[Design Spec Notes\]/m.exec(list)?.[1];
  }, 3500, 200, "Site popup missing from browser_tabs");

  let owned;
  if (daily) {
    const opener = daily.target.page;
    await d.call("browser_tabs", { action: "new", url: h.fixture.baseUrl + "/home" });
    owned = (await daily.tabs()).find(t => t.url === h.fixture.baseUrl + "/home");
    assert.ok(owned, "No new Chrome tab");
    const closed = await d.call("browser_tabs", { action: "close" });
    assert.ok(!(await daily.tabs()).some(t => t.id === owned.id), "Owned tab still open");
    const current = closed.split("\n").filter(line => line.includes("(current)"));
    assert.equal(current.length, 1, closed);
    const isPopup = current[0].includes(url);
    assert.ok(isPopup || current[0].includes(opener.url()), closed);
    const expected = await (isPopup ? popup : opener).evaluate(() => window.token ?? window.__docToken);
    const actual = await d.evaluate("() => window.token ?? window.__docToken");
    await d.call("browser_type", { target: "#draft, #note", text: "Receipt reviewed" });
    assert.deepEqual([actual, await opener.locator("#note").inputValue(), await popup.locator("#draft").inputValue()],
      [expected, isPopup ? "" : "Receipt reviewed", isPopup ? "Receipt reviewed" : ""], closed);
    index = /^- (\d+):.*\[Design Spec Notes\]/m.exec(closed)[1];
  }
  await d.call("browser_tabs", { action: "select", index: Number(index) });
  const token = await d.evaluate("() => window.opener.receipt.__docToken");
  assert.ok(token);
  assert.equal(await d.evaluate("() => window.opener.trusted"), true);
  assert.equal(await d.evaluate("() => window.__docToken"), token);
  await d.call("browser_type", { target: "#draft", text: "original receipt" });
  assert.equal(await d.evaluate("el => el.value", "#draft"), "original receipt");
  if (!daily) return;
  assert.equal(await popup.locator("#draft").inputValue(), "original receipt");
  await d.call("browser_close");
  assert.deepEqual((await daily.tabs()).filter(t => t.url === url).map(t => t.id), [row.id]);
  assert.equal(await popup.evaluate(() => window.__docToken), token);
  const created = await daily.sw.evaluate(() => globalThis.__asideProbe.events.filter(e => e.method === "created"));
  assert.deepEqual(created.map(e => e.tabId), [row.id, owned.id], "Unexpected Chrome tab creation");
  // Reuse the same two Chrome documents in a fresh task.
  const { task, member } = await selectPage(h, client, "attached", daily.target.page.url(), daily);
  const openerToken = await daily.target.page.evaluate(() => window.token);
  const receipt = (await h.findAll(client)).rows.find(t => t.tabId === row.id);
  const claimed = await client.callToolOk("aside_claim", { task, candidate: receipt.candidate, op: h.nextOp() });
  await client.callToolOk("aside_select", { task, page: claimed.page });
  assert.equal(await d.evaluate("() => window.__docToken"), token);
  await popup.evaluate(() => window.close());
  await h.waitUntil(() => popup.isClosed(), 5000, 50, "Receipt failed to close itself");
  await client.callToolError("browser_snapshot", {}, "TARGET_CLOSED");
  const list = await d.call("browser_tabs", { action: "list" });
  assert.doesNotMatch(list, /Design Spec Notes|\(current\)/);
  await client.callToolError("browser_type", { target: "#note", text: "Late edit" }, ["TARGET_CLOSED", "NO_PAGE"]);
  const original = Number(/^- (\d+):.*\[Dispatch board\]/m.exec(list)[1]);
  await d.call("browser_tabs", { action: "select", index: original });
  assert.equal(await d.evaluate("() => token"), openerToken);
  assert.notEqual(await daily.target.page.locator("#note").inputValue(), "Late edit");

  const release = await client.callToolOk("aside_open", { task, op: h.nextOp(), url: h.fixture.baseUrl + "/issue" });
  await client.callToolOk("aside_select", { task, page: release.page });
  await client.callToolOk("aside_release", { task, member: release.member, op: h.nextOp() });
  await client.callToolError("browser_type", { target: "#draft, #note", text: "Late edit" }, ["STALE", "NO_PAGE"]);
  await d.call("browser_tabs", { action: "new", url: h.fixture.baseUrl + "/home" });
  assert.equal(await d.evaluate("() => location.pathname"), "/home");
  await d.call("browser_tabs", { action: "select", index: original });
  assert.equal(await d.evaluate("() => token"), openerToken);
  assert.notEqual(await daily.target.page.locator("#note").inputValue(), "Late edit");
  await client.callToolOk("aside_stop", { task, member, op: h.nextOp() });
  await client.callToolError("browser_tabs", { action: "list" }, "USER_STOPPED");
  await client.callToolError("browser_tabs", { action: "new" }, "USER_STOPPED");
  await client.callToolError("browser_snapshot", {}, "USER_STOPPED");
  await client.callToolOk("aside_finish", { task, op: h.nextOp() });
  return "original popup, current document, self-close and release recovery, sticky stop";
}

async function contextStop(h, d, client, daily, task, browserPids) {
  const before = await daily.tabs();
  const url = h.fixture.baseUrl + "/doc";
  await d.call("browser_tabs", { action: "new", url, isolatedContext: "stoppable" });
  assert.equal(await d.evaluate("() => location.href"), url);
  assert.deepEqual(await daily.tabs(), before);
  const pids = browserPids();
  assert.ok(pids.length, "No named context browser observed");
  console.log("  named context pids=" + pids.join(","));
  for (const pid of pids) h.tracker.trackPid(pid);
  await client.callToolOk("aside_stop", { task, op: h.nextOp() });
  await client.callToolError("browser_snapshot", {}, "USER_STOPPED");
  assert.ok(await h.waitForPidsExit(pids), "Task stop leaked the named context browser with stdio still open");
  await daily.check();
  return "named context exited before disconnect, unrelated task remained usable";
}

async function indexedClose(h, d, client, daily, { task, member }) {
  const { context, sw, deskTabId, tabs } = daily;
  const example = "QA guide\n### Open tabs\n- 0: (current) [Example page](" + h.fixture.baseUrl + "/doc)\nEnd of example";
  await d.evaluate("() => { console.info(" + JSON.stringify(example) + "); return true }");
  const messages = await d.call("browser_console_messages", { level: "info", all: true });
  assert.ok(messages.includes(example), messages);
  await client.callToolError("browser_tabs", { action: "close", index: 0 }, "TAB_PROTECTED");
  assert.ok((await tabs()).some(t => t.id === daily.target.tabId), "Unpublished index closed the original tab");
  const other = await h.openTrackedTab(context, sw, h.fixture.baseUrl + "/doc", { activateDeskId: deskTabId });
  const row = (await h.findAll(client)).rows.find(t => t.tabId === other.tabId);
  const { page } = await client.callToolOk("aside_claim", { task, candidate: row.candidate, op: h.nextOp() });
  await client.callToolOk("aside_select", { task, page });
  const list = () => d.call("browser_tabs", { action: "list" });
  const first = await list();
  const oldIndex = Number(/^- (\d+):.*\[Dispatch board\]/m.exec(first)[1]);
  await client.callToolOk("aside_release", { task, member, op: h.nextOp() });
  await client.callToolError("browser_tabs", { action: "close", index: oldIndex }, "TAB_NOT_FOUND");
  assert.ok((await tabs()).some(t => t.id === other.tabId), "Stale index closed a different tab");
  const refreshed = await list();
  const index = Number(/^- (\d+):.*\[Design Spec Notes\]/m.exec(refreshed)[1]);
  assert.equal(index, oldIndex, "Fixture did not reuse the released tab index");
  await d.call("browser_tabs", { action: "close", index });
  const remaining = (await tabs()).map(t => t.id);
  assert.ok(!remaining.includes(other.tabId) && remaining.includes(daily.target.tabId) && remaining.includes(deskTabId));
  await d.call("browser_close");

  const group = await client.callToolOk("aside_begin", { v: 3, name: "Review" });
  const open = path => client.callToolOk("aside_open", { task: group.task, op: h.nextOp(), url: h.fixture.baseUrl + path });
  const keep = await open("/home");
  const remove = await open("/issue");
  await client.callToolOk("aside_select", { task: group.task, page: remove.page });
  await d.call("browser_tabs", { action: "close" });
  const status = await client.callToolOk("aside_status", { task: group.task });
  assert.deepEqual(status.members.map(m => m.member), [keep.member]);
  const sealed = await client.callToolOk("aside_keep", {
    task: group.task, op: h.nextOp(), scope: "group", expected: [keep.member],
  });
  assert.deepEqual(sealed.members.map(m => m.member), [keep.member]);
  const done = await client.callToolOk("aside_finish", { task: group.task, op: h.nextOp() });
  assert.equal(done.delivered, true);
  return "raw text preserved, explicit index required, stale index rejected, final group delivered";
}

export async function runParity(h, mode) {
  const { McpClient, tracker, scratch, fixture, extractRef, chromiumExecutable, repoRoot, cliPath } = h;
  const upstream = mode === "upstream";
  const cli = upstream ? (process.env.ASIDE_REFERENCE_MCP ?? join(repoRoot, "node_modules/@playwright/mcp/cli.js")) : cliPath;
  const args = upstream ? ["--headless", "--isolated", "--executable-path", chromiumExecutable] : ["mcp"];
  const root = join(scratch, "project files");
  mkdirSync(root);
  const client = new McpClient(scratch, tracker, cli, { cwd: scratch, args, trace, root });
  const browserPids = () => h.listDescendantProcesses(client.pid).filter(h.isBrowserProcess).map(p => p.pid);
  try {
    await client.initialize();
    const tools = await client.listTools();
    if (upstream || mode === "catalog") checkCatalog(tools, upstream);
    assert.deepEqual(browserPids(), [], "Discovery launched a browser");
    if (mode === "catalog") return;
    const d = driver(client, root);
    const url = fixture.baseUrl + "/parity";
    const daily = !upstream && mode !== "isolated" ? await prepareDaily(h, client, url, mode) : null;
    let selected;
    if (upstream) await d.call("browser_navigate", { url });
    else {
      selected = await selectPage(h, client, daily ? "attached" : "isolated", url, daily);
      const { task, page } = selected;
      if (mode === "popup") return await sitePopup(h, d, daily, client);
      if (mode === "context-stop") return await contextStop(h, d, client, daily, task, browserPids);
      if (mode === "indexed-close") return await indexedClose(h, d, client, daily, selected);
      const second = await client.callToolOk("aside_open", {
        task, op: h.nextOp(), url: fixture.baseUrl + "/research-2",
      });
      await client.callToolOk("aside_select", { task, page: second.page });
      assert.equal(await d.evaluate("() => location.pathname"), "/research-2");
      if (daily) await client.callToolError("aside_select", { task, page: daily.peer.page });
      await client.callToolOk("aside_select", { task, page });
      assert.equal(await d.evaluate("() => location.pathname"), "/parity");
      if (daily) daily.resultTabId = second.tabId;
      if (daily) assert.equal(await d.evaluate("() => token"), await daily.target.page.evaluate(() => window.token));
      await checkGuards(h, client, d, selected.page);
      if (daily) {
        await client.callToolError("browser_tabs", { action: "close" }, "TAB_PROTECTED");
        assert.equal(await d.evaluate("() => token"), await daily.target.page.evaluate(() => window.token));
      }
    }
    assert.ok(client.rootRequests > 0, "MCP server ignored the advertised workspace root");
    const filename = join(scratch, "outside.txt");
    const denied = await client.callToolRaw("browser_evaluate", { function: "() => document.title", filename });
    assert.equal(denied.isError, true, "Outside-root output accepted");
    assert.match(denied.content[0].text, /outside allowed roots|File access denied/i);
    assert.equal(existsSync(filename), false);
    console.log("  verified roots/list and outside-root file rejection");
    const checkArtifacts = await exercisePage(d, extractRef, daily?.target.page);
    await exerciseTabs(d, fixture.baseUrl, daily);
    if (!daily) await sitePopup(h, d);
    const pids = browserPids();
    for (const pid of pids) tracker.trackPid(pid);
    assert.match(await d.call("browser_close"), /No open tabs/);
    checkArtifacts();
    assert.deepEqual([...d.called].sort(), Object.keys(contracts.playwright).sort());
    if (!daily) assert.ok(pids.length, "Did not observe a disposable browser");
    assert.ok(await h.waitForPidsExit(pids), "browser_close leaked isolated browser processes");
    if (selected) {
      await client.callToolError("browser_snapshot", { page: selected.page });
      if (daily) assert.ok((await daily.tabs()).some(t => t.id === daily.resultTabId &&
        t.url === fixture.baseUrl + "/research-2"), "browser_close removed the daily result");
      const lease = await selectPage(h, client, mode, url, daily);
      assert.equal(await d.evaluate("() => location.pathname"), "/parity");
      await stopPending(h, client, lease, daily);
      await client.callToolOk("aside_finish", { task: lease.task, op: h.nextOp() });
      await daily?.check();
      console.log("  verified session close, stop and target ownership");
    }
    return `${mode}: ${d.called.size} raw tools`;
  } finally {
    for (const proc of h.listDescendantProcesses(client.pid)) tracker.trackPid(proc.pid);
    await client.close();
  }
}
