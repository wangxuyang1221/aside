import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { within } from "./windows.mjs";
import { installProbe } from "./attached.mjs";

const contracts = JSON.parse(readFileSync(new URL("./contracts.json", import.meta.url), "utf8"));
const trace = process.env.ASIDE_PARITY_TRACE === "1";

// The reference arm checks the pinned upstream schema independently.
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

function checkUpstream(tools) {
  const actual = new Map(tools.map(tool => [tool.name, tool.inputSchema]));
  assert.equal(actual.size, tools.length, "Duplicate tool names");
  assert.deepEqual([...actual.keys()].sort(), Object.keys(contracts.playwright).sort());
  for (const [name, schema] of Object.entries(contracts.playwright))
    checkShape(actual.get(name), schema, name);
}

// Run in the fixture's capture phase. Any extra start or delivery is terminal.
export function parcelPhase(phase, event) {
  if (!["idle", "started", "delivered"].includes(phase)) return phase;
  if (!event.isTrusted) return "untrusted";
  if (event.type === "dragstart") {
    if (phase !== "idle") return "unexpected-start";
    return event.target.id === "from" ? "started" : "wrong-source";
  }
  if (event.type !== "drop" || phase !== "started") return "unexpected-drop";
  if (event.target.id !== "to") return "wrong-target";
  return event.dataTransfer?.getData("text/plain") === "parcel" ? "delivered" : "wrong-payload";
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
<select multiple aria-label="Packages" id="packages"><option>A</option><option>B</option><option>C</option></select>
<button id="notice" onclick="alert('Notice');events.push('dismissed')">Notice</button>
<button id="confirmButton" onclick="events.push('decision:'+confirm('Accept?'))">Decide</button>
<textarea aria-label="Summary" id="summary"></textarea>
<button id="bulk">Parcel labels</button>
<section id="batch" hidden></section>
<script>
  window.events = [];
  window.parcel = "idle";
  const observeParcel = event => { window.parcel = (${parcelPhase})(window.parcel, event); };
  for (const type of ["dragstart", "drop"]) window.addEventListener(type, observeParcel, true);
  window.modifiers = [];
  mark.onauxclick = e => { if (e.button === 1) events.push('middle') };
  mark.onmousedown = e => {
    // Windows autoscroll can consume the middle button before auxclick.
    if (e.button === 1) e.preventDefault();
    modifiers.push([e.altKey, e.ctrlKey, e.metaKey, e.shiftKey]);
  };
  window.token = crypto.randomUUID();
  bulk.onclick = () => {
    batch.hidden = !batch.hidden;
    batch.innerHTML = Array.from({length: 33}, (_, i) => '<input aria-label="Parcel ' + i + '" id="parcel-' + i + '">').join("");
    batch.firstChild.oninput = () => {
      if (batch.firstChild.value === "replace") {
        const field = batch.children[1];
        field.replaceWith(field.cloneNode());
      }
    };
  };
  window.fileReads = Promise.resolve();
  function upload(files) {
    // DataTransfer.files is only available while handling the drop event.
    const batch = Array.from(files);
    window.fileReads = window.fileReads.then(async () => {
      for (const file of batch) events.push(file.name + ':' + await file.text());
    });
  }
  function receive(e) {
    e.preventDefault();
    events.push('drop:' + e.dataTransfer.getData('text/plain'));
    upload(e.dataTransfer.files);
  }
  async function inspectDelivery() {
    console.debug("route-debug");
    console.info("route-open");
    console.error("route-error");
    console.warn("fragile-cargo");
    const source = "onmessage=async e=>{const r=await fetch(e.data); console.info('worker-check');postMessage(r.status)}";
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const worker = new Worker(url);
    const checked = new Promise(resolve => worker.onmessage = e => resolve(e.data));
    worker.postMessage(location.origin + "/parity-gate");
    if (await checked !== 200) throw Error("worker fetch failed");
    worker.terminate();
    URL.revokeObjectURL(url);
    // A successful static HTTP request with no decodable image content.
    const image = new Image();
    const fetched = new Promise(resolve => image.onload = image.onerror = resolve);
    image.src = "/doc";
    await fetched;
    const response = await fetch('/parity-receipt', { method: 'POST', body: 'package-104' });
    document.querySelector('#state').textContent = await response.text();
  }
</script>`;

async function beforeDrag(evaluate) {
  assert.deepEqual(await evaluate("() => [events, window.parcel]"),
    [["mark", "mark", "twice:true", "menu", "hover"], "idle"]);
}

// These functions run in the temporary worker and page. Retain only stage
// names, never command arguments, return values or event objects.
export function observeDragCommands(id) {
  const api = chrome.debugger;
  const send = api.sendCommand;
  const cdp = new Set();
  const input = [];
  const pending = new Set();
  const intercepted = (source, method) => {
    if (source.tabId === id && method === "Input.dragIntercepted") cdp.add(method);
  };
  api.onEvent.addListener(intercepted);
  api.sendCommand = function (...args) {
    const [source, method, params = {}] = args;
    if (source.tabId !== id) return send.apply(this, args);
    if (method === "Input.setInterceptDrags" || method === "Input.dispatchDragEvent") cdp.add(method);
    if (method === "Runtime.callFunctionOn" && params?.awaitPromise) {
      // A checked hover may still be waiting before or after mouse dispatch.
      const fn = typeof params.functionDeclaration === "string" ? params.functionDeclaration : "";
      const call = { stage: fn.includes(".checkElementStates(") ? "stable" :
        fn.includes(".setupHitTargetInterceptor(") ? "setup" : fn.includes("h.stop()") ? "stop" : "runtime" };
      const reply = send.apply(this, args);
      pending.add(call);
      const done = () => pending.delete(call);
      reply.then(done, done);
      return reply;
    }
    if (method !== "Input.dispatchMouseEvent" && method !== "Input.cancelDragging")
      return send.apply(this, args);
    const stage = method === "Input.cancelDragging" ? "cancel" :
      params.type === "mouseMoved" && params.buttons === 1 ? "move" :
      params.type === "mouseMoved" && !params.buttons ? "hover" :
      params.type === "mousePressed" && params.button === "left" ? "down" :
      params.type === "mouseReleased" && params.button === "left" ? "up" : "other";
    const step = { stage, state: "throw" };
    if (input.length < 6) input.push(step);
    else if (input.length === 6) input.push({ stage: "more" });
    const reply = send.apply(this, args);
    step.state = "sent";
    reply.then(() => { step.state = "ok"; }, () => { step.state = "error"; });
    return reply;
  };
  globalThis.__asideProbe.finishDrag = () => {
    api.sendCommand = send;
    api.onEvent.removeListener(intercepted);
    delete globalThis.__asideProbe.finishDrag;
    return { cdp: [...cdp], input: input.map(step => step.state ? step.stage + "." + step.state : step.stage),
      pending: pending.values().next().value?.stage };
  };
}

export function observeDragEvents() {
  const controller = new AbortController();
  const dom = new Set();
  const events = { mousedown: "down", mouseup: "up", dragstart: "start", dragover: "over", drop: "drop", dragend: "end" };
  const listen = event => {
    if (!event.isTrusted || dom.size >= 8) return;
    if ((event.type === "mousedown" || event.type === "mouseup") && event.button !== 0) return;
    const stage = event.type === "mousemove" ? (event.buttons & 1 ? "move" : "hover") : events[event.type];
    const target = event.target.id;
    dom.add(stage + "." + (target === "from" || target === "to" ? target : "other"));
  };
  for (const type of ["mousemove", ...Object.keys(events)])
    window.addEventListener(type, listen, { capture: true, passive: true, signal: controller.signal });
  window.__finishDrag = () => {
    controller.abort();
    delete window.__finishDrag;
    return [...dom];
  };
}

async function verifyDrag(evaluate, drag, daily) {
  if (daily) await Promise.all([
    daily.sw.evaluate(observeDragCommands, daily.target.tabId),
    daily.target.page.evaluate(observeDragEvents),
  ]);
  const finishPage = () => daily.target.page.evaluate(() => ({ phase: window.parcel, dom: window.__finishDrag?.() }));
  let confirmed = false;
  let page;
  try {
    await drag();
    confirmed = true;
    assert.deepEqual(await evaluate("() => [window.parcel, events.at(-1) === 'drop:parcel']"), ["delivered", true]);
    if (daily) {
      page = await finishPage();
      assert.equal(page.phase, "delivered");
    }
  } catch (error) {
    // An issued action can have an unknown outcome. Never retry or send another MCP write.
    if (daily) {
      const observe = promise => Promise.race([promise.catch(() => undefined), delay(500, undefined, { ref: false })]);
      const [observed, commands] = await Promise.all([
        page ?? observe(finishPage()),
        observe(daily.sw.evaluate(() => globalThis.__asideProbe.finishDrag())),
      ]);
      error.drag = { phase: observed?.phase ?? "unavailable", confirmed, dom: observed?.dom, ...commands };
    }
    throw error;
  }
  if (daily) await daily.sw.evaluate(() => globalThis.__asideProbe.finishDrag());
}

// Input dispatch can finish before the page has read the files. Compare the
// entire new event sequence so an earlier delivery cannot satisfy a later one.
async function trackFileEvents(evaluate) {
  let [offset, phase] = await evaluate("() => [events.length, window.parcel]");
  assert.equal(phase, "delivered", "Unexpected drag event before file transfers");
  return async (...expected) => {
    const actual = await evaluate(`async () => { await window.fileReads; return events.slice(${offset}); }`);
    assert.deepEqual(actual, expected);
    offset += expected.length;
  };
}

function upstreamDriver(client, cwd) {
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

async function exerciseUpstreamPage(d, extractRef) {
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
  await beforeDrag(evaluate);
  await verifyDrag(evaluate, () => call("browser_drag", {
    startElement: "Pickup", startTarget: ref("button", "Pickup"),
    endElement: "Delivery", endTarget: ref("button", "Delivery"),
  }));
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
  const expectFiles = await trackFileEvents(evaluate);
  assert.match(await click("#choose"), /browser_file_upload/);
  await call("browser_file_upload", {});
  assert.equal(await evaluate("() => files.files.length"), 0);
  await expectFiles();
  assert.match(await click("#choose"), /browser_file_upload/);
  await call("browser_file_upload", { paths });
  await expectFiles("first.txt:blue", "second.txt:green");
  await call("browser_drop", { target: "#to", data: { "text/plain": "manifest" } });
  await expectFiles("drop:manifest");
  await call("browser_drop", { target: ref("button", "Delivery"), paths: paths.slice(0, 1) });
  await expectFiles("drop:", "first.txt:blue");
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
  assert.deepEqual(readFileSync(within(cwd, resolve(cwd, autoFile[1]))), png);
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
  console.log("  verified viewport, media, image bytes, files and trusted Playwright code");
  return () => {
    assert.deepEqual(readFileSync(resolve(cwd, autoFile[1])), png);
    assert.deepEqual(readFileSync(join(cwd, "board.png")), board);
    assert.equal(read("response.txt").trim(), "Shipment accepted");
  };
}

async function exerciseUpstreamTabs(d, baseUrl) {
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
  assert.match(await call("browser_snapshot"), /Design Spec Notes/);
  current(await tabs({ action: "select", index: original }), "/parity");
  assert.equal(await evaluate("() => token"), token);
  const selected = await tabs({ action: "select", index: other });
  current(selected, "/doc");
  assert.doesNotMatch(await tabs({ action: "close", index: other }), /\[Design Spec Notes\]/);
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

async function reference(h, client, root) {
  const d = upstreamDriver(client, root);
  await d.call("browser_navigate", { url: h.fixture.baseUrl + "/parity" });
  assert.ok(client.rootRequests > 0, "MCP server ignored the advertised workspace root");
  const filename = join(h.scratch, "outside.txt");
  const denied = await client.callToolRaw("browser_evaluate", { function: "() => document.title", filename });
  assert.equal(denied.isError, true, "Outside-root output accepted");
  assert.match(denied.content[0].text, /outside allowed roots|File access denied/i);
  assert.equal(existsSync(filename), false);
  const artifacts = await exerciseUpstreamPage(d, h.extractRef);
  await exerciseUpstreamTabs(d, h.fixture.baseUrl);
  const target = h.extractRef(await d.call("browser_snapshot"), "button", "Open receipt");
  await d.call("browser_click", { target });
  const index = await h.waitUntil(async () => {
    const list = await d.call("browser_tabs", { action: "list" });
    return /^- (\d+):.*\[Design Spec Notes\]/m.exec(list)?.[1];
  }, 3500, 200, "Missing site popup");
  await d.call("browser_tabs", { action: "select", index: Number(index) });
  const token = await d.evaluate("() => window.opener.receipt.__docToken");
  assert.ok(token);
  assert.equal(await d.evaluate("() => window.opener.trusted"), true);
  assert.equal(await d.evaluate("() => window.__docToken"), token);
  await d.call("browser_type", { target: "#draft", text: "original receipt" });
  assert.equal(await d.evaluate("el => el.value", "#draft"), "original receipt");
  const pids = browserPids(h, client);
  assert.match(await d.call("browser_close"), /No open tabs/);
  artifacts();
  assert.deepEqual([...d.called].sort(), Object.keys(contracts.playwright).sort());
  assert.ok(pids.length && await h.waitForPidsExit(pids), "Expected a disposable browser and verified exit");
  return "upstream: 25 raw tools";
}

function browserPids(h, client) {
  const pids = h.listDescendantProcesses(client.pid).filter(h.isBrowserProcess).map(p => p.pid);
  for (const pid of pids) h.tracker.trackPid(pid);
  console.log("  browser pids=" + pids.join(","));
  return pids;
}

const selector = value => ({ by: "selector", value });
function ref(tree, role, name) {
  const targets = tree.nodes.filter(node => node.name === name && node.role === role);
  assert.equal(targets.length, 1, "Expected one " + role + " " + name);
  assert.ok(targets[0].ref, "Missing ref for " + name);
  return { by: "ref", value: targets[0].ref };
}

// Tools are invoked using the public v4 contract. A write never falls back to
// a selector, a different observation, another tab or an implicit selection.
function session(h, client, root) {
  const op = h.nextOp;
  const call = client.callToolOk.bind(client);
  const fail = client.callToolError.bind(client);
  const bind = source => call("bind", { source, op: op() });
  const open = (task, url, context) => bind({ kind: "new", task, url, context });
  const end = (task, kind = "finish", tab, closeProof) =>
    call("end", { task, op: op(), action: { kind, tab, closeProof } });
  const status = async task => (await call("status", { task })).tabs;
  const proof = async (task, tab) => {
    const row = (await status(task)).find(t => t.tab === tab);
    assert.ok(row?.closeProof, "Missing close proof");
    return row.closeProof;
  };
  const close = async (task, tab) => end(task, "close", tab, await proof(task, tab));
  function page({ tab, task }) {
    const snapshot = (args = {}) => call("snapshot", { tab, ...args });
    async function write(name, args, evidence) {
      const { view } = evidence ?? await snapshot();
      const result = await call(name, { view, op: op(), ...args });
      assert.equal(result.tab, tab);
      return result;
    }
    const pointer = (at, gesture = { kind: "click" }, evidence) => write("pointer", { at, gesture }, evidence);
    const evaluate = async (fn, target, evidence) => {
      const result = await write("evaluate", { fn, target, format: "json" }, evidence);
      assert.equal(result.format, "json");
      return JSON.parse(result.result);
    };
    return { task, tab, snapshot, write, pointer, evaluate };
  }
  return { h, client, root, op, call, fail, bind, open, end, status, proof, close, page };
}

async function prepareDaily(s, mode, url) {
  const { h, client, call, end, open, op } = s;
  const { tracker, fixture, scratch, headed, McpClient, cliPath } = h;
  const userDataDir = join(scratch, "chrome");
  const { pairingCode } = h.setupProfile(userDataDir, scratch);
  // A borrowed tab must start at the native window size so clearing emulation restores it.
  const { context, sw, extId, deskTabId, deskWindowId, browser } =
    await h.launchProfile(tracker, fixture, { userDataDir, asideHome: scratch, headed, viewport: null });
  console.log("  chrome=" + browser.pid);
  await h.pairViaPopup(context, extId, pairingCode, client, deskTabId, sw);
  const target = await h.openTrackedTab(context, sw, url, { activateDeskId: deskTabId });
  target.page.on("dialog", () => {});
  const tabs = () => sw.evaluate(async () => (await chrome.tabs.query({})).map(({ id, url, active }) => ({ id, url, active })));
  const before = await tabs();
  await installProbe(sw);
  s.dailyWorker = sw;
  const daily = { target, tabs, context, sw, deskTabId };
  if (mode === "popup" || mode === "indexed-close") return daily;
  const fresh = new McpClient(scratch, tracker, cliPath, { cwd: scratch, trace });
  try {
    await fresh.initialize();
    await fresh.listTools();
    await call("status");
    await h.findAll(client);
    assert.deepEqual(await tabs(), before);
    assert.deepEqual(await sw.evaluate(() => globalThis.__asideProbe.events.filter(event =>
      ["attach", "created", "active", "update", "group"].includes(event.method))), []);
    const other = session(h, fresh, scratch);
    const { task } = await other.call("begin");
    const active = await other.bind({ kind: "current", task });
    assert.equal(active.tabId, deskTabId);
    const page = other.page(active);
    assert.equal((await page.snapshot()).title, "Aside Desk");
    await page.write("fill", { fields: [{ target: selector("input"), value: { kind: "text", text: "desk-owned" } }] });
    const desk = context.pages().find(page => page.url() === fixture.baseUrl + "/desk");
    assert.equal(await desk.locator("input").inputValue(), "desk-owned");
    await other.end(task);
    assert.deepEqual(await tabs(), before);
  } finally {
    await fresh.close();
  }
  const { task } = await call("begin");
  daily.peer = await s.bind({ kind: "new", task, url: fixture.baseUrl + "/research-1", keep: "temporary" });
  daily.check = async () => {
    const rows = await tabs();
    assert.deepEqual(rows.filter(t => t.active).map(t => t.id), [deskTabId]);
    assert.ok(rows.some(t => t.id === target.tabId && t.url === url), "Lost the original borrowed tab");
    const activated = await sw.evaluate(id => globalThis.__asideProbe.events.filter(e =>
      e.method === "active" || e.method === "focus" && e.detail !== id), deskWindowId);
    assert.deepEqual(activated, [], "Unexpected foreground tab or window change");
    assert.equal((await s.page(daily.peer).snapshot()).title, "Research Note One");
    await end(task);
  };
  return daily;
}

async function claim(s, tabId, task) {
  // DOMContentLoaded can precede the tab's transition out of "loading".
  await s.h.waitUntil(() => s.dailyWorker.evaluate(async id => (await chrome.tabs.get(id)).status === "complete", tabId),
    5000, 25, "Chrome did not finish loading the candidate " + tabId);
  const row = (await s.h.findAll(s.client)).tabs.find(t => t.tabId === tabId);
  assert.ok(row?.tab && row.control, "Missing control candidate " + tabId + " reason=" + (row?.reason ?? "absent"));
  const lease = await s.bind({ kind: "tab", task, tab: row.tab });
  assert.equal(lease.tabId, tabId);
  return lease;
}

async function guards(s, p) {
  const { call, fail, op } = s;
  const { snapshot, pointer, evaluate, tab } = p;
  const click = (view, at) => ({ view, op: op(), at, gesture: { kind: "click" } });
  const fake = { by: "ref", value: "#send" };
  await fail("pointer", click((await snapshot()).view, fake), "STALE_REF");
  const tree = await snapshot();
  const request = click(tree.view, ref(tree, "checkbox", "Send"));
  const applied = await call("pointer", request);
  assert.equal(applied.tab, tab);
  await call("pointer", request);
  await fail("pointer", { ...request, op: op() }, ["STALE_REF", "VIEW_CHANGED"]);
  assert.equal(await evaluate("el => el.checked", selector("#send")), true);
  const previous = await snapshot();
  await pointer(selector("#send"));
  await fail("pointer", click(previous.view, ref(previous, "checkbox", "Send")), ["STALE_REF", "VIEW_CHANGED"]);
  assert.equal(await evaluate("el => el.checked", selector("#send")), false);
  const filename = join(s.h.scratch, "outside.txt");
  await fail("evaluate", { view: (await snapshot()).view, op: op(), fn: "() => document.title", file: filename },
    ["DENIED", "PATH_OUTSIDE_ROOTS"]);
  assert.equal(existsSync(filename), false);
  assert.ok(s.client.rootRequests > 0, "Ignored the advertised root");
}

async function actions(s, p, daily) {
  const observer = daily?.target.page;
  const { snapshot, write, pointer, evaluate } = p;
  const read = file => readFileSync(join(s.root, file), "utf8");
  const save = path => ({ op: s.op(), path });
  const all = await snapshot({ boxes: true });
  const mark = all.nodes.find(n => n.name === "Record check" && n.role === "button");
  assert.deepEqual([mark.box.w, mark.box.h], [130, 40]);
  const subtree = await snapshot({ under: ref(all, "region", "Details"), depth: 1 });
  ref(subtree, "textbox", "Note");
  assert.ok(!subtree.nodes.some(n => ["Record check", "Large"].includes(n.name)));
  await snapshot({ under: selector("#mark"), save: save("button.txt") });
  assert.match(read("button.txt"), /Record check/);
  assert.doesNotMatch(read("button.txt"), /Pickup/);
  await snapshot({ find: { kind: "text", query: "delivery" }, save: save("find.txt") });
  assert.match(read("find.txt"), /Delivery/);
  const found = await snapshot({ find: { kind: "regex", query: "/record che.k/i", limit: 1 } });
  assert.deepEqual(found.nodes.filter(n => n.match).map(n => n.name), ["Record check"]);
  await pointer(ref(found, "button", "Record check"), { kind: "click", button: "left", double: true, modifiers: ["Shift"] }, found);
  await pointer(selector("#mark"), { kind: "click", button: "right" });
  const buttons = await snapshot();
  await pointer(ref(buttons, "button", "Pickup"), { kind: "hover" }, buttons);
  await beforeDrag(evaluate);
  const drag = await snapshot();
  const from = ref(drag, "button", "Pickup"), to = ref(drag, "button", "Delivery");
  await verifyDrag(evaluate, () => pointer(from, { kind: "drag", to }, drag), daily);
  await pointer(selector("#mark"), { kind: "click", button: "middle", modifiers: ["Alt", "Control", "Meta"] });
  assert.deepEqual(await evaluate("() => [events.at(-1),modifiers.at(-1)]"), ["middle", [true, true, true, false]]);
  await pointer(selector("#mark"), { kind: "click", modifiers: ["ControlOrMeta"] });
  assert.deepEqual(await evaluate("() => modifiers.at(-1)"), [false, process.platform !== "darwin", process.platform === "darwin", false]);
  const form = await snapshot();
  const fields = [
    ["textbox", "Note", { kind: "text", text: "mail" }],
    ["checkbox", "Send", { kind: "checkbox", checked: true }],
    ["radio", "Air", { kind: "radio", checked: true }],
    ["combobox", "Size", { kind: "select", by: "label", values: ["Large"] }],
    ["slider", "Speed", { kind: "slider", value: 37 }],
  ].map(([role, name, value]) => ({ target: ref(form, role, name), value }));
  assert.equal((await write("fill", { fields }, form)).completed, 5);
  assert.deepEqual(await evaluate("() => [note.value,send.checked,air.checked,size.value,speed.value]"),
    ["mail", true, true, "Large", "37"]);
  const select = (target, ...values) => ({ target: selector(target), value: { kind: "select", by: "value", values } });
  await write("fill", { fields: [select("#size", "Small"), select("#packages", "A", "C")] });
  assert.equal(await evaluate("el => el.value", selector("#size")), "Small");
  assert.deepEqual(await evaluate("() => Array.from(packages.selectedOptions, o => o.value)"), ["A", "C"]);
  await write("fill", { fields: [
    { target: selector("#summary"), value: { kind: "text", text: "two\nlines" } },
    { target: selector("#note"), value: { kind: "text", text: "" } },
  ] });
  assert.deepEqual(await evaluate("() => [summary.value, note.value]"), ["two\nlines", ""]);
  const fresh = await snapshot();
  await write("fill", { fields: [{ target: ref(fresh, "textbox", "Note"),
    value: { kind: "text", text: "xyz", slowly: true, submit: true } }] }, fresh);
  await write("keys", { stroke: { kind: "key", key: "End" } });
  assert.deepEqual(await evaluate("() => events.slice(-5)"), ["x", "y", "z", "Enter", "End"]);
  const note = await snapshot();
  assert.equal(await evaluate("el => el.value", ref(note, "textbox", "Note"), note), "xyz");
  if (observer) assert.deepEqual(await observer.evaluate(() => [send.checked, speed.value, events.at(-1)]), [true, "37", "End"]);
  await write("keys", { stroke: { kind: "key", key: "Control+End" } });
  assert.deepEqual(await evaluate("() => events.slice(-2)"), ["Control", "End"]);
  await pointer(selector("#bulk"));
  const labels = Array.from({ length: 33 }, (_, i) => ({
    target: selector("#parcel-" + i), value: { kind: "text", text: "p" + i },
  }));
  const evidence = await snapshot();
  const changed = await s.fail("fill", {
    op: s.op(), view: evidence.view, fields: [
      { target: labels[0].target, value: { kind: "text", text: "replace" } }, labels[1],
    ],
  });
  assert.equal(changed.completed, 1);
  assert.equal(await evaluate("el => el.value", labels[1].target), "");
  assert.equal((await write("fill", { fields: labels.slice(0, 32) })).completed, 32);
  assert.equal((await write("fill", { fields: labels.slice(32) })).completed, 1);
  assert.deepEqual(await evaluate("() => Array.from(batch.children, node => node.value)"), labels.map(f => f.value.text));
  await pointer(selector("#bulk"));
  console.log("  verified P09–P12 P19–P23 refs, subtrees, events, controls and key sequence");
}

async function prompts(s, p) {
  const { write, pointer, evaluate, task, tab } = p;
  let spent;
  async function answer(id, answer, message) {
    const expected = answer.kind === "dialog" ? "dialog" : "chooser";
    const click = await pointer(selector("#" + id));
    assert.equal(click.pending, expected);
    const prompt = (await s.status(task)).find(row => row.tab === tab)?.prompt;
    assert.ok(prompt?.view);
    if (message) assert.equal(prompt.message, message);
    if (spent) await s.fail("respond", { op: s.op(), view: spent, answer });
    await write("respond", { answer }, prompt);
    spent = prompt.view;
  }
  await answer("ask", { kind: "dialog", accept: true, prompt: "BR-421" }, "Tracking number");
  assert.equal(await evaluate("() => events.at(-1)"), "reply:BR-421");
  await answer("ask", { kind: "dialog", accept: false }, "Tracking number");
  assert.equal(await evaluate("() => events.at(-1)"), "reply:null");
  await answer("notice", { kind: "dialog", accept: true }, "Notice");
  await answer("confirmButton", { kind: "dialog", accept: false }, "Accept?");
  assert.deepEqual(await evaluate("() => events.slice(-2)"), ["dismissed", "decision:false"]);
  const paths = ["first.txt", "second.txt"].map(file => join(s.root, file));
  writeFileSync(paths[0], "blue");
  writeFileSync(paths[1], "green");
  const expectFiles = await trackFileEvents(evaluate);
  await answer("choose", { kind: "upload", paths });
  await expectFiles("first.txt:blue", "second.txt:green");
  await answer("choose", { kind: "cancelUpload" });
  assert.equal(await evaluate("() => files.files.length"), 0);
  await expectFiles();
  await answer("choose", { kind: "upload", paths: [paths[1]] });
  await expectFiles("second.txt:green");
  const data = [{ mime: "text/plain", value: "manifest" }];
  await write("respond", { answer: { kind: "drop", target: selector("#to"), data } });
  await expectFiles("drop:manifest");
  const tree = await p.snapshot();
  const target = ref(tree, "button", "Delivery");
  await write("respond", { answer: { kind: "drop", target, paths: paths.slice(0, 1) } }, tree);
  await expectFiles("drop:", "first.txt:blue");
  await write("respond", { answer: { kind: "drop", target: selector("#to"), data, paths } });
  await expectFiles("drop:manifest", "first.txt:blue", "second.txt:green");
  console.log("  verified P04 P07 P08 prompt identity, chooser cancellation, file and MIME deliveries");
}

async function diagnostics(s, p) {
  const { snapshot, pointer, tab } = p;
  const read = file => readFileSync(join(s.root, file), "utf8");
  const trace = async (query, path) => {
    const save = path ? { op: s.op(), path } : undefined;
    const result = await s.call("trace", { tab, query, save });
    assert.equal(result.data.kind, query.kind);
    return result.data;
  };
  await pointer(selector("#inspect"));
  const present = { test: "text", value: "Shipment accepted" };
  const gone = { test: "gone", value: "Pending delivery" };
  for (const conditions of [[present], [gone], [{ test: "text", value: "not present" }, gone]]) {
    const state = await snapshot({ wait: { kind: "any", conditions, ms: 3000 } });
    assert.match(JSON.stringify(state.nodes), /Shipment accepted/);
  }
  const start = performance.now();
  await snapshot({ wait: { kind: "delay", ms: 100 } });
  assert.ok(performance.now() - start >= 95);
  const logs = async (level, file) => (await trace({ kind: "console", level, all: true }, file)).messages.map(m => m.text);
  assert.deepEqual((await logs("warning")).filter(m => /route-|fragile-cargo/.test(m)), ["route-error", "fragile-cargo"]);
  assert.ok(!(await logs("error")).includes("fragile-cargo"));
  assert.ok((await logs("debug")).includes("route-debug"));
  await logs("info", "messages.log");
  assert.match(read("messages.log"), /route-open/);
  const ordinary = (await trace({ kind: "network" })).requests;
  assert.deepEqual({
    console: read("messages.log").includes("worker-check"),
    network: ordinary.some(r => r.url.endsWith("/parity-gate") && r.status === 200),
  }, { console: true, network: true }, "Missing dedicated worker activity");
  assert.ok(!ordinary.some(r => r.url.endsWith("/doc")), "Static resource exposed in default network trace");
  const { requests } = await trace({ kind: "network", static: false, filter: "parity-receipt", all: true });
  assert.equal(requests.length, 1);
  const [{ method, url, status, index }] = requests;
  assert.deepEqual([method, url, status], ["POST", s.h.fixture.baseUrl + "/parity-receipt", 200]);
  assert.ok(index > 0);
  const detail = (part, file) => trace({ kind: "detail", index, part }, file);
  const full = await detail();
  assert.deepEqual([full.index, full.url, full.status], [index, url, 200]);
  assert.ok((await detail("request-headers")).request.headers.some(
    h => h.name.toLowerCase() === "content-type" && /^text\/plain/.test(h.value)));
  assert.ok((await detail("response-headers")).response.headers.some(
    h => h.name.toLowerCase() === "cache-control" && h.value === "no-store"));
  assert.equal((await detail("request-body")).request.body, "package-104");
  const complete = await trace({ kind: "network", static: true }, "network.log");
  assert.ok(complete.requests.some(r => r.url.endsWith("/doc") && r.status === 200), "Missing static request");
  assert.match(read("network.log"), /POST/);
  assert.match(read("network.log"), /parity-receipt/);
  assert.equal((await detail("response-body", "response.txt")).response.body, "Shipment accepted");
  assert.equal(read("response.txt").trim(), "Shipment accepted");
  console.log("  verified P03 P15 P16 P25 waits, filtered diagnostics, stable index, headers and bodies");
}

async function mediaAndFiles(s, p, observer) {
  const { snapshot, evaluate, write, tab } = p;
  const originalSize = await evaluate("() => [innerWidth,innerHeight]");
  await write("emulate", { size: { width: 831, height: 612 } });
  assert.deepEqual(await evaluate("() => [innerWidth,innerHeight]"), [831, 612]);
  if (observer) assert.deepEqual(await observer.evaluate(() => [innerWidth, innerHeight]), [831, 612]);
  const media = "() => ['print','(prefers-color-scheme: dark)','(prefers-reduced-motion: reduce)','(forced-colors: active)','(prefers-contrast: more)'].map(q => matchMedia(q).matches)";
  await write("emulate", { colorScheme: "dark", media: "print", reducedMotion: "reduce", forcedColors: "active", contrast: "more" });
  assert.deepEqual(await evaluate(media), [true, true, true, true, true]);
  await write("emulate", { media: null });
  assert.deepEqual(await evaluate(media), [false, true, true, true, true]);
  await write("emulate", { forcedColors: null, contrast: null });
  const files = new Map();
  async function shot(args, mime, size) {
    const raw = await s.client.callToolRaw("screenshot", { tab, op: s.op(), ...args });
    assert.ok(!raw.isError, JSON.stringify(raw.structuredContent));
    const { width, height, file, pointable } = raw.structuredContent;
    const images = raw.content.filter(b => b.type === "image");
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, "image/" + mime);
    const bytes = Buffer.from(images[0].data, "base64");
    if (mime === "png") {
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
    } else if (mime === "jpeg") assert.equal(bytes.readUInt16BE(0), 0xffd8);
    else assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
    if (size) assert.deepEqual([width, height], size);
    if (args.area) assert.equal(pointable, false);
    if (args.file) {
      assert.ok(file && file !== "auto");
      const path = resolve(s.root, file);
      within(s.root, path);
      if (args.file !== "auto") assert.equal(path, resolve(s.root, args.file));
      assert.deepEqual(readFileSync(path), bytes);
      files.set(path, bytes);
    }
  }
  const target = ref(await snapshot(), "button", "Record check");
  await shot({ area: { kind: "element", target }, file: "auto", scale: "css" }, "png", [130, 40]);
  await shot({}, "png", [831, 612]);
  const size = await evaluate("() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]");
  assert.ok(size[1] >= 1100);
  await shot({ area: { kind: "full" }, file: "board.png", scale: "css" }, "png", size);
  await shot({ format: "jpeg", scale: "device", file: "board.jpg" }, "jpeg");
  await shot({ scale: "css", file: "board.webp", omitBackground: true }, "webp", [831, 612]);
  await write("emulate", { size: null });
  assert.deepEqual(await evaluate("() => [innerWidth,innerHeight]"), originalSize);
  await write("evaluate", { fn: "el => el.textContent", target: selector("#state"), format: "json", file: "state.json" });
  assert.equal(JSON.parse(readFileSync(join(s.root, "state.json"), "utf8")), "Shipment accepted");
  const title = await write("evaluate", { fn: "() => document.title", format: "string" });
  assert.deepEqual([title.format, title.result], ["string", "Dispatch board"]);
  const code = "async page => { await page.getByRole('textbox', {name:'Note'}).fill('Signed'); return page.title(); }";
  const run = async source => {
    const out = await write("run_local", { source });
    return out.format === "json" ? JSON.parse(out.result) : out.result;
  };
  assert.equal(await run({ kind: "code", code }), "Dispatch board");
  writeFileSync(join(s.root, "read.js"), "async page => page.locator('#note').inputValue()");
  assert.equal(await run({ kind: "file", path: "read.js" }), "Signed");
  if (observer) assert.equal(await observer.locator("#note").inputValue(), "Signed");
  console.log("  verified P02 P05 P06 P17 P18 viewport, media, files, image bytes and trusted local code");
  return () => {
    for (const [path, bytes] of files) assert.deepEqual(readFileSync(path), bytes);
    assert.equal(readFileSync(join(s.root, "response.txt"), "utf8").trim(), "Shipment accepted");
  };
}

async function tabsAndNavigation(s, p, daily) {
  const { task, tab, evaluate, write } = p;
  const base = s.h.fixture.baseUrl;
  const status = () => s.status(task);
  const listed = await status();
  assert.ok(listed.some(t => t.tab === tab && t.url === base + "/parity"));
  assert.ok(!listed.some(t => t.title === "Aside Desk" || t.title === "Research Note One"));
  const token = await evaluate("() => token");
  const blank = s.page(await s.open(task));
  assert.equal(await blank.evaluate("() => location.href"), "about:blank");
  await blank.write("navigate", { to: { kind: "url", url: base + "/home" } });
  assert.equal(await blank.evaluate("() => location.pathname"), "/home");
  await s.close(task, blank.tab);
  assert.ok(!(await status()).some(t => t.tab === blank.tab));
  const other = await s.open(task, base + "/doc");
  assert.notEqual(other.tab, tab);
  if (daily) assert.ok((await daily.tabs()).some(t => t.id === other.tabId && t.url === base + "/doc"));
  const [doc, original] = await Promise.all([s.page(other).snapshot(), evaluate("() => token")]);
  assert.equal(doc.title, "Design Spec Notes");
  assert.equal(original, token);
  await s.close(task, other.tab);
  if (daily) assert.ok(!(await daily.tabs()).some(t => t.id === other.tabId));
  assert.ok(!(await status()).some(t => t.tab === other.tab));
  await write("navigate", { to: { kind: "url", url: base + "/issue" } });
  assert.equal((await p.snapshot()).title, "Issue #108 Tracking");
  assert.equal(await evaluate("() => location.pathname"), "/issue");
  await write("navigate", { to: { kind: "back" } });
  assert.equal(await evaluate("() => location.pathname"), "/parity");
  const current = await s.call("trace", { tab, query: { kind: "console" } });
  const history = await s.call("trace", { tab, query: { kind: "console", all: true } });
  assert.ok(!current.data.messages.some(m => m.text === "route-open"));
  assert.ok(history.data.messages.some(m => m.text === "route-open"));
  const shared = name => ({ kind: "shared", name });
  const storage = "() => [localStorage.route ?? null,document.cookie]";
  const store = async (context, expected) => {
    const lease = await s.open(task, base + "/parity", context);
    const page = s.page(lease);
    assert.deepEqual(await page.evaluate(storage), expected);
    return page;
  };
  await evaluate("() => {localStorage.route='base'; document.cookie='route=base'; return true}");
  const first = await store(shared("alpha"), [null, ""]);
  await first.evaluate("() => {localStorage.route='alpha'; document.cookie='route=alpha'; return true}");
  await store(shared("alpha"), ["alpha", "route=alpha"]);
  await store({ kind: "same", tab: first.tab }, ["alpha", "route=alpha"]);
  const second = await store(shared("beta"), [null, ""]);
  await s.close(task, second.tab);
  if (!daily) await store({ kind: "fresh" }, [null, ""]);
  assert.deepEqual(await evaluate(storage), ["base", "route=base"]);
  console.log("  verified P13 P14 P24 navigation, history, explicit addressing, close and isolated storage");
}

async function openReceipt(s, p) {
  const { task, tab } = p;
  const view = await p.snapshot();
  const click = await p.pointer(ref(view, "button", "Open receipt"), { kind: "click" }, view);
  const list = await s.call("status", { task, popup: { from: tab, op: click.op, ms: 5000 } });
  const candidates = list.tabs.filter(t => t.access === "popup" && t.opener === tab && t.originOp === click.op);
  assert.equal(candidates.length, 1);
  const [candidate] = candidates;
  assert.ok(candidate.document);
  assert.equal(candidate.url, s.h.fixture.baseUrl + "/doc");
  return candidate;
}

async function isolatedPopup(s, opener, receipt) {
  const { task, tab } = receipt;
  const proof = () => s.proof(task, tab);
  const protectedClose = closeProof => s.fail("end", {
    task, op: s.op(), action: { kind: "close", tab, closeProof },
  }, "TAB_PROTECTED", 3000);
  const stale = await proof();
  // Let the site change the document without issuing a write against the target tab.
  await opener.evaluate("() => { receipt.location = '/parity'; return true; }");
  await s.h.waitUntil(() => opener.evaluate("() => receipt.document.title === 'Dispatch board'"),
    5000, 25, "Receipt did not navigate");
  await protectedClose(stale);
  assert.equal((await receipt.snapshot()).title, "Dispatch board");
  const beforePrompt = await proof();
  assert.equal((await receipt.pointer(selector("#ask"))).pending, "dialog");
  await protectedClose(beforePrompt);
  const row = (await s.status(task)).find(t => t.tab === tab);
  assert.ok(row.prompt && !row.closeProof);
  await receipt.write("respond", { answer: { kind: "dialog", accept: false } }, row.prompt);

  const beforeWrite = await proof();
  const gate = s.h.fixture.holdResponse("/parity-gate");
  const writing = receipt.evaluate("async () => { await fetch('/parity-gate'); return note.value = 'completed'; }");
  try {
    await s.h.waitUntil(gate.pending, 5000, 25, "Receipt write did not reach the gate");
    await protectedClose(beforeWrite);
  } finally {
    gate.resume();
    assert.equal(await writing, "completed");
  }
  const valid = await proof();
  await s.status(task);
  assert.equal(await opener.evaluate("() => note.value = receipt.document.querySelector('#note').value"), "completed");
  await s.end(task, "close", tab, valid);
  assert.equal(await opener.evaluate("() => receipt.closed"), true);

  const before = await opener.evaluate("() => events.length");
  await openReceipt(s, opener);
  const navigation = s.h.fixture.holdResponse("/parity-gate");
  try {
    await opener.evaluate("() => { receipt.location = '/parity-gate'; return true; }");
    await s.h.waitUntil(navigation.pending, 5000, 25, "Popup navigation did not start");
    await opener.pointer(selector("#mark"));
  } finally {
    navigation.resume();
  }
  await s.h.waitUntil(() => opener.evaluate("() => receipt.document.body?.innerText === 'Released'"),
    5000, 25, "Popup did not land");
  const vanished = (await s.status(task)).find(t => t.opener === opener.tab && t.access === "popup");
  assert.equal(vanished?.url, s.h.fixture.baseUrl + "/parity-gate");
  // Bind immediately after the popup observes closure, even if Playwright has not seen its close event yet.
  assert.equal(await opener.evaluate(`() => new Promise(done => {
    receipt.reportClosed = done;
    receipt.setTimeout('window.close(); reportClosed(window.closed)', 0);
  })`), true);
  await s.fail("bind", { source: { kind: "tab", tab: vanished.tab, task }, op: s.op() },
    ["TARGET_CLOSED", "STALE_CANDIDATE"]);
  await opener.pointer(selector("#mark"));
  assert.deepEqual(await opener.evaluate(`() => events.slice(${before})`), ["mark", "mark"]);
  console.log("  verified isolated close proofs, disappeared popup and continued opener input");
}

async function popup(s, p, daily) {
  const { h, open, end } = s;
  const { task } = p;
  const base = h.fixture.baseUrl;
  const candidate = await openReceipt(s, p);
  const lease = await s.bind({ kind: "tab", tab: candidate.tab, task });
  assert.equal(lease.document, candidate.document);
  const receipt = s.page(lease);
  const token = await receipt.evaluate("() => window.opener.receipt.__docToken");
  assert.ok(token);
  assert.equal(await receipt.evaluate("() => window.opener.trusted"), true);
  assert.equal(await receipt.evaluate("() => window.__docToken"), token);
  const fill = (page, text) => page.write("fill", {
    fields: [{ target: selector("#draft, #note"), value: { kind: "text", text } }],
  });
  let owned;
  if (daily) {
    owned = await open(task, base + "/home");
    assert.ok((await daily.tabs()).some(t => t.id === owned.tabId));
    await s.close(task, owned.tab);
    assert.ok(!(await daily.tabs()).some(t => t.id === owned.tabId));
    await fill(p, "Receipt reviewed");
    assert.equal(await daily.target.page.locator("#note").inputValue(), "Receipt reviewed");
    assert.equal(await receipt.evaluate("() => draft.value"), "");
  }
  await fill(receipt, "original receipt");
  assert.equal(await receipt.evaluate("el => el.value", selector("#draft")), "original receipt");
  if (!daily) return isolatedPopup(s, p, receipt);
  const page = daily.context.pages().find(p => p.url() === base + "/doc");
  assert.equal(await page.locator("#draft").inputValue(), "original receipt");
  await end(task);
  assert.deepEqual((await daily.tabs()).filter(t => t.url === base + "/doc").map(t => t.id), [lease.tabId]);
  assert.equal(await page.evaluate(() => window.__docToken), token);
  const created = await daily.sw.evaluate(() => globalThis.__asideProbe.events.filter(e => e.method === "created"));
  assert.deepEqual(created.map(e => e.tabId), [lease.tabId, owned.tabId]);
  const next = await claim(s, daily.target.tabId);
  const opener = s.page(next);
  const original = await daily.target.page.evaluate(() => window.token);
  const again = s.page(await claim(s, lease.tabId, next.task));
  assert.equal(await again.evaluate("() => window.__docToken"), token);
  async function rejectEdit(tree) {
    await s.fail("fill", { view: tree.view, op: s.op(),
      fields: [{ target: selector("#draft,#note"), value: { kind: "text", text: "Late edit" } }] });
    assert.equal(await daily.target.page.locator("#note").inputValue(), "Receipt reviewed");
  }
  const before = await again.snapshot();
  await page.evaluate(() => window.close());
  await h.waitUntil(() => page.isClosed(), 5000, 50, "Receipt failed to close itself");
  await h.waitUntil(() => daily.sw.evaluate(id => globalThis.__asideProbe.events.some(
    e => e.method === "removed" && e.tabId === id), lease.tabId), 5000, 25, "Missing popup removal");
  await s.fail("snapshot", { tab: again.tab }, "TARGET_CLOSED");
  await rejectEdit(before);
  assert.ok(!(await s.status(next.task)).some(t => t.tab === again.tab));
  const issue = await open(next.task, base + "/issue");
  const stale = await s.page(issue).snapshot();
  await end(next.task, "release", issue.tab);
  await rejectEdit(stale);
  const home = await open(next.task, base + "/home");
  assert.equal(await s.page(home).evaluate("() => location.pathname"), "/home");
  assert.equal(await opener.evaluate("() => token"), original);
  await end(next.task, "stop", next.tab);
  await s.fail("snapshot", { tab: next.tab }, "USER_STOPPED");
  assert.equal((await s.page(home).snapshot()).title, "Repository Home");
  await end(next.task);
  return "original popup, document identity, self-close, release, stale writes and targeted stop";
}

async function indexedClose(s, daily, { task, tab }) {
  const { call, open, end, proof, op } = s;
  const { context, sw, deskTabId, tabs } = daily;
  const base = s.h.fixture.baseUrl;
  const text = "QA guide\n### Open tabs\n- 0: (current) [Example page](" + base + "/doc)\nEnd of example";
  await s.page({ task, tab }).evaluate("() => {console.info(" + JSON.stringify(text) + ");return true}");
  const logs = await call("trace", { tab, query: { kind: "console", level: "info", all: true } });
  assert.ok(logs.data.messages.some(m => m.text === text));
  const denied = (target, closeProof) => s.fail("end", {
    task, op: op(), action: { kind: "close", tab: target, closeProof },
  });
  await denied(tab);
  await denied(tab, "0");
  const other = await s.h.openTrackedTab(context, sw, base + "/doc", { activateDeskId: deskTabId });
  const second = await claim(s, other.tabId, task);
  const firstList = await s.status(task);
  const oldProof = firstList.find(t => t.tab === tab).closeProof;
  const otherProof = firstList.find(t => t.tab === second.tab).closeProof;
  assert.ok(oldProof && otherProof);
  await denied(second.tab, oldProof);
  await end(task, "release", tab);
  await denied(tab, oldProof);
  await denied(second.tab, otherProof);
  assert.ok((await tabs()).some(t => t.id === other.tabId));
  await end(task, "close", second.tab, await proof(task, second.tab));
  const remaining = (await tabs()).map(t => t.id);
  assert.ok(!remaining.includes(other.tabId) && remaining.includes(daily.target.tabId) && remaining.includes(deskTabId));
  await end(task);
  const group = await call("begin", { group: { kind: "new", name: "Review" } });
  const keep = await open(group.task, base + "/home");
  const remove = await open(group.task, base + "/issue");
  await s.close(group.task, remove.tab);
  assert.deepEqual((await s.status(group.task)).map(t => t.tab), [keep.tab]);
  const sealed = await call("group", {
    task: group.task, op: op(), action: { kind: "seal", expected: [keep.tab] },
  });
  assert.deepEqual(sealed.members, [keep.tab]);
  assert.equal((await end(group.task)).delivered, true);
  return "fake tab listing, missing, swapped and stale proof rejected, exact close and group delivery";
}

async function stopPending(s, lease, daily) {
  const { task, tab, view } = lease;
  const gate = s.h.fixture.holdResponse("/parity-gate");
  const code = "async page => { await page.evaluate(async () => (await fetch('/parity-gate')).text());" +
    " await page.locator('#note').fill('late write'); }";
  const pending = s.fail("run_local", { source: { kind: "code", code }, op: s.op(), view }, "USER_STOPPED", 12000);
  const started = s.h.waitUntil(gate.pending, 5000, 25, "Script did not reach gate");
  try {
    await Promise.race([started, pending.then(() => assert.fail("Script stopped before end"))]);
    await s.call("end", { task, op: s.op(), action: { kind: "stop", tab } }, 3500);
    await s.fail("snapshot", { tab }, "USER_STOPPED");
  } finally {
    gate.resume();
  }
  await pending;
  await s.fail("evaluate", { view, op: s.op(), fn: "() => location.pathname" });
  if (daily) assert.notEqual(await daily.target.page.locator("#note").inputValue(), "late write");
  await s.end(task);
}

export async function runParity(h, mode) {
  const { McpClient, tracker, scratch, fixture, chromiumExecutable, repoRoot, cliPath } = h;
  const upstream = mode === "upstream";
  const cli = upstream ? (process.env.ASIDE_REFERENCE_MCP ?? join(repoRoot, "node_modules/@playwright/mcp/cli.js")) : cliPath;
  const args = upstream ? ["--headless", "--isolated", "--executable-path", chromiumExecutable] : ["mcp"];
  const root = join(scratch, "project files");
  mkdirSync(root);
  const policy = upstream ? undefined : { runLocal: true };
  const client = new McpClient(scratch, tracker, cli, { cwd: scratch, args, trace, root, policy });
  try {
    console.log("  mcp=" + client.pid + " scratch=" + scratch);
    await client.initialize();
    const tools = await client.listTools();
    if (upstream) checkUpstream(tools);
    else {
      const { catalog } = await import("./contract.mjs");
      assert.deepEqual(tools, catalog().tools);
    }
    assert.deepEqual(browserPids(h, client), [], "Discovery launched a browser");
    if (mode === "catalog") return "v4: 20 static tools";
    if (upstream) return await reference(h, client, root);
    const s = session(h, client, root);
    const url = fixture.baseUrl + "/parity";
    const daily = mode !== "isolated" ? await prepareDaily(s, mode, url) : null;
    const acquire = async () => daily ? claim(s, daily.target.tabId)
      : s.open((await s.call("begin", { mode: "isolated" })).task, url);
    const lease = await acquire();
    const { task, tab } = lease;
    const page = s.page(lease);
    if (mode === "popup") return await popup(s, page, daily);
    if (mode === "indexed-close") return await indexedClose(s, daily, lease);
    if (mode === "context-stop") {
      const before = await daily.tabs();
      const branch = await s.open(task, fixture.baseUrl + "/doc", { kind: "shared", name: "stoppable" });
      assert.equal(await s.page(branch).evaluate("() => location.pathname"), "/doc");
      assert.deepEqual(await daily.tabs(), before);
      const pids = browserPids(h, client);
      await s.end(task, "stop");
      await s.fail("snapshot", { tab: branch.tab }, "USER_STOPPED");
      assert.ok(pids.length && await h.waitForPidsExit(pids), "Task stop leaked the named context");
      await daily.check();
      return "named context exited before disconnect, unrelated task remained usable";
    }
    const second = await s.open(task, fixture.baseUrl + "/research-2");
    assert.equal(await s.page(second).evaluate("() => location.pathname"), "/research-2");
    assert.equal(await page.evaluate("() => location.pathname"), "/parity");
    if (daily) {
      await s.fail("bind", { op: s.op(), source: { kind: "tab", task, tab: daily.peer.tab } });
      assert.equal(await page.evaluate("() => token"), await daily.target.page.evaluate(() => window.token));
    }
    await guards(s, page);
    await actions(s, page, daily);
    await prompts(s, page);
    await diagnostics(s, page);
    const artifacts = await mediaAndFiles(s, page, daily?.target.page);
    await tabsAndNavigation(s, page, daily);
    if (!daily) await popup(s, page);
    const pids = browserPids(h, client);
    await s.end(task);
    artifacts();
    assert.ok(pids.length && await h.waitForPidsExit(pids), "finish leaked isolated browsers");
    await s.fail("snapshot", { tab });
    if (daily) assert.ok((await daily.tabs()).some(t => t.id === second.tabId && t.url === fixture.baseUrl + "/research-2"));
    await stopPending(s, await acquire(), daily);
    await daily?.check();
    return mode + ": P01–P25 behavior, task ownership and stop";
  } finally {
    for (const proc of h.listDescendantProcesses(client.pid)) tracker.trackPid(proc.pid);
    await client.close();
  }
}
