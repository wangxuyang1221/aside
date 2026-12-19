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
<style>h1{margin:0;height:50px} section{height:40px} button {width:130px;height:40px} body{min-height:2400px}</style>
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
  window.wheels = [];
  window.addEventListener("wheel", e => wheels.push([e.deltaX, e.deltaY, e.isTrusted]), { passive: true });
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

import { key, session } from "./session.mjs";
import { checkDiscovery } from "./contract.mjs";

async function observe(s, p, h) {
  const before = await p.read("inspect");
  assert.ok(before.nodes.some(n => n.name === "Record check" && n.ref));
  const tree = await p.read("inspect", { when: { conditions: [{ role: "button" }, { text: "Dispatch board" }] },
    find: { query: "Record check", limit: 1 } });
  assert.ok(tree.nodes.some(n => n.match && n.name === "Record check"));
  assert.match((await p.read("inspect", { kind: "text" })).text, /Pending delivery/);
  assert.equal((await p.read("inspect", { kind: "exists", target: "#none" })).exists, false);
  assert.equal((await p.read("inspect", { kind: "exists", target: "#mark" })).exists, true);
  assert.deepEqual((await p.read("wait", { text: "Pending delivery" })).matched, [0]);
  assert.deepEqual((await p.read("wait", { match: "any", conditions: [
    { text: "missing" }, { target: "#note", state: "editable" }] })).matched, [1]);
  assert.deepEqual((await p.read("wait", { delayMs: 20 })).matched, []);
  await p.act("click", { target: "#bulk" });
  const diff = await p.read("inspect", { kind: "diff", base: before.version });
  assert.ok(diff.changes.length);
  await p.act("go", { to: h.fixture.baseUrl + "/pages" });
  const first = await p.read("inspect");
  assert.ok(first.more);
  const next = await p.read("inspect", { cursor: first.more });
  assert.equal(next.version, first.version);
  assert.ok(next.nodes.length && !next.nodes.some(n => n.ref && first.nodes.some(v => v.ref === n.ref)));
  await p.act("go", { to: "back" });
  await p.read("wait", { text: "Dispatch board" });
  await s.error("inspect", { page: p.current.page, cursor: first.more });
}

async function interactions(s, p, daily) {
  await p.act("fill", { fields: [
    { target: { label: "Note" }, value: "ready" },
    { target: "#size", value: { select: ["Large"] } },
    { target: "#send", value: { checked: true } },
    { target: "#speed", value: { slider: 33 } },
  ] });
  assert.deepEqual(await p.evaluate("() => [note.value, size.value, send.checked, +speed.value]"),
    ["ready", "Large", true, 33]);
  await p.act("click", { target: "#mark", count: 2, modifiers: ["Shift"] });
  await p.act("click", { target: "#mark", button: "right" });
  await p.act("pointer", { gesture: { hover: "#from" } });
  await beforeDrag(p.evaluate);
  await verifyDrag(p.evaluate, () => p.act("pointer", { gesture: { drag: "#from", to: "#to", steps: 12 } }), daily);
  await p.act("drop", { target: "#to", data: [{ mime: "text/plain", value: "manifest" }] });
  assert.ok(await p.evaluate("() => events.includes('drop:manifest')"));
  await p.act("pointer", { gesture: { wheel: { dx: 0, dy: 320 }, at: "#mark" } });
  // Poll from Node so background tab timer throttling cannot delay the checks.
  const deadline = performance.now() + 2000;
  for (;;) {
    const [trustedWheel, scrolled] = await p.evaluate(`() => [
      wheels.some(([dx, dy, trusted]) => dx === 0 && dy > 0 && trusted === true),
      scrollY > 0
    ]`);
    if (trustedWheel && scrolled) break;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      assert.ok(trustedWheel, "Missing trusted downward wheel event");
      assert.ok(scrolled, "Page did not scroll after the wheel event");
    }
    await delay(Math.min(50, remaining));
  }
  await s.error("pointer", { page: p.current.page, key: key(), gesture: { path: [{ down: "left" }] } }, "UNBALANCED");
  await p.act("pointer", { gesture: { path: [{ down: "left" }, { pause: 20 }, { up: "left" }] } });
  await p.act("emulate", { size: { width: 831, height: 612 }, colorScheme: "dark" });
  assert.deepEqual(await p.evaluate("() => [innerWidth,innerHeight,matchMedia('(prefers-color-scheme: dark)').matches]"),
    [831, 612, true]);
  await p.act("emulate", { size: null, colorScheme: null });
}

async function diagnostics(p) {
  const net = await p.read("logs", { kind: "network" });
  const consoleLog = await p.read("logs", { kind: "console" });
  await p.act("click", { target: "#inspect" });
  await p.read("wait", { text: "Shipment accepted" });
  const entries = await p.read("logs", { kind: "network", since: net.watermark });
  assert.notEqual(entries.watermark, net.watermark);
  const hit = entries.entries.find(e => e.url?.endsWith("/parity-receipt") && e.method === "POST");
  assert.ok(hit);
  const detail = await p.read("request", { request: hit.request ?? hit.id });
  assert.equal(detail.request.body, "package-104");
  assert.equal(detail.response.body, "Shipment accepted");
  const logs = await p.read("logs", { kind: "console", since: consoleLog.watermark });
  assert.notEqual(logs.watermark, consoleLog.watermark);
  assert.ok(logs.entries.some(e => e.text?.includes("route-open")));
}

async function files(s, p, h) {
  await p.act("go", { to: h.fixture.baseUrl + "/gates" });
  const links = await p.read("inspect", { kind: "links" });
  assert.ok(links.links.some(l => l.text === "Notes" && l.link));
  const follow = await p.act("go", { to: { link: "a[href='/doc']", where: "new" } });
  assert.notEqual(follow.opened.item, p.current.item);
  await s.ok("wait", { page: follow.opened.page, text: "Design Spec Notes" });
  const args = { key: key(), page: p.current.page, inline: true };
  const shot = await s.client.callToolRaw("screenshot", args);
  assert.equal(shot.structuredContent.ok, true);
  p.current.page = shot.structuredContent.page;
  const { artifact, width, height } = shot.structuredContent;
  const bytes = await s.publish(artifact, "view.png");
  assert.deepEqual(bytes, Buffer.from(shot.content[1].data, "base64"));
  assert.equal(bytes.readUInt32BE(0), 0x89504e47);
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
  await s.error("export_file", { key: key(), artifact: artifact.artifact, path: "view.png" }, "FILE_EXISTS");
  const escape = join(h.scratch, "outside.png");
  await s.error("export_file", { key: key(), artifact: artifact.artifact, path: escape });
  assert.ok(!existsSync(escape));
  const action = await p.act("click", { target: "#file" });
  const download = await h.waitUntil(async () => {
    const events = (await s.ok("status", { task: p.current.task })).events ?? [];
    return [...(action.events ?? []), ...events].find(e => e.kind === "download")?.download;
  }, 5000, 50, "Missing download");
  const result = await s.write("download", { task: p.current.task, download, path: "sample.txt" });
  assert.equal(s.bytes(result.artifact, "sample.txt").toString(), "Aside synthetic file");
}

async function attached(h, s, url) {
  const userDataDir = join(h.scratch, "chrome");
  const { pairingCode } = h.setupProfile(userDataDir, h.scratch);
  const profile = await h.launchProfile(h.tracker, h.fixture, { userDataDir, asideHome: h.scratch, headed: h.headed });
  const { context, sw, extId, deskTabId } = profile;
  await h.pairViaPopup(context, extId, pairingCode, s.client, deskTabId, sw);
  const target = await h.openTrackedTab(context, sw, url, { activateDeskId: deskTabId });
  await installProbe(sw);
  const tab = (await h.findAll(s.client)).tabs.find(t => t.tabId === target.tabId).tab;
  return { ...profile, target, lease: await s.write("attach", { tab }) };
}

export const parityModes = ["catalog", "upstream", "isolated", "attached", "inspect", "files", "logs", "script-error"];
export async function runParity(h, mode) {
  const { McpClient, tracker, scratch, fixture, chromiumExecutable, repoRoot, cliPath } = h;
  const upstream = mode === "upstream";
  const cli = upstream ? (process.env.ASIDE_REFERENCE_MCP ?? join(repoRoot, "node_modules/@playwright/mcp/cli.js")) : cliPath;
  const args = upstream ? ["--headless", "--isolated", "--executable-path", chromiumExecutable] : ["mcp"];
  const root = join(scratch, "project files");
  mkdirSync(root);
  const policy = upstream ? undefined : { roots: [root] };
  const client = new McpClient(scratch, tracker, cli, { cwd: scratch, args, trace, root, policy });
  try {
    const init = await client.initialize();
    if (upstream) checkUpstream(await client.listTools());
    else await checkDiscovery(client, init);
    assert.deepEqual(browserPids(h, client), [], "Discovery launched a browser");
    if (mode === "catalog") return "31 standard tools";
    if (upstream) return await reference(h, client, root);
    const s = session(client, root);
    const url = fixture.baseUrl + "/parity";
    const daily = mode === "attached" ? await attached(h, s, url) : undefined;
    const lease = daily?.lease ?? await s.open({ url });
    const p = s.member(lease);
    if (mode === "inspect") await observe(s, p, h);
    else if (mode === "files") await files(s, p, h);
    else if (mode === "logs") await diagnostics(p);
    else if (mode === "script-error") {
      const args = { key: key(), page: lease.page, fn: "() => { document.title='Dispatched'; throw Error('fixture') }" };
      const result = await s.error("evaluate", args, "SCRIPT_ERROR");
      assert.notEqual(result.effect, "none");
      const check = await s.ok("outcome", { key: args.key, expect: { tool: "evaluate", args } });
      assert.equal(check.match, "same");
      assert.notEqual(check.operation.effect, "none");
      await s.ok("stop", { task: lease.task });
      return;
    } else await interactions(s, p, daily);
    const pids = browserPids(h, client);
    await s.finish(lease.task);
    if (daily) {
      assert.ok(!daily.target.page.isClosed());
      assert.ok(await daily.sw.evaluate(async id => (await chrome.tabs.get(id)).active, daily.deskTabId));
    } else assert.ok(pids.length && await h.waitForPidsExit(pids));
  } finally { await client.close(); }
}
