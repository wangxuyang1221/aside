import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import { join } from "node:path";
import { key } from "./session.mjs";
import { optional } from "./oracle/source.mjs";

const url = h => h.fixture.baseUrl + "/gates";

async function document(s, h) {
  const lease = await s.open({ url: url(h) });
  const p = s.member(lease);
  const { settings } = await s.ok("config", { task: lease.task });
  for (const pack of optional) assert.ok(settings.packages.includes(pack), "Missing package " + pack);
  for (const [text, expected] of [["Dispatch", true], ["not present", false]]) {
    const result = await p.read("verify", { check: { text }, timeoutMs: 500 });
    assert.equal(result.matched, expected);
  }
  const locator = await p.read("verify", { check: { locator: "#pay" }, language: "js" });
  assert.ok(locator.matched && locator.locator.length);
  const pdf = await p.act("pdf", { paper: "A4" });
  const source = (await s.publish(pdf.artifact, "print.pdf")).toString("latin1");
  assert.match(source, /^%PDF-1\./);
  assert.match(source, /\/Type\s*\/Page\b/);
  assert.match(source, /\/Count\s+[1-9]\d*\b/);
  assert.match(source, /startxref\s+\d+\s+%%EOF\s*$/);
  await s.finish(lease.task);
}

async function storage(s, h) {
  const lease = await s.open({ url: url(h) });
  const p = s.member(lease);
  const check = async (page, restored = false) => {
    for (const area of ["local", "session"]) {
      const { entries } = await page.read("storage", { area, name: "theme" });
      assert.deepEqual(entries.map(e => [e.name, e.value]),
        restored && area === "session" ? [] : [["theme", area]]);
    }
    const { cookies } = await page.read("cookies", { name: "style" });
    assert.deepEqual(cookies.map(e => e.value), ["night"]);
  };
  for (const area of ["local", "session"])
    await p.act("set_storage", { area, change: { set: "theme", value: area } });
  await p.act("set_cookies", { change: { set: { url: url(h), name: "style", value: "night" } } });
  await check(p);
  const out = await p.act("state", { action: { export: true } });
  const data = JSON.parse(await s.publish(out.artifact, "state.json"));
  assert.ok(data.cookies.some(c => c.name === "style"));
  const blank = await s.open({ context: { fresh: true } });
  const restored = s.member(blank);
  const back = await restored.act("state", { action: { restore: "state.json" } });
  assert.notEqual(back.context, out.context);
  assert.notEqual(back.context, blank.context);
  await restored.act("go", { to: url(h) });
  await check(restored, true);
  await s.finish(blank.task);
  await s.finish(lease.task);
}

async function network(s, h) {
  const a = await s.open({ url: url(h) });
  const b = await s.open({ url: url(h), task: a.task });
  const p = s.member(a);
  const peer = async () => {
    const state = await s.ok("status", { task: a.task });
    return s.member(state.members.find(m => m.item === b.item));
  };
  const load = page => page.evaluate("async () => fetch('/parity-gate',{cache:'no-store'}).then(r => r.text(), () => 'offline')");
  for (const scope of ["page", "context"]) {
    const { rule } = await p.act("route", {
      scope, rule: { glob: "**/parity-gate", times: 4, response: { status: 200, body: scope, contentType: "text/plain" } },
    });
    assert.equal(await load(p), scope);
    assert.equal(await load(await peer()), scope === "page" ? "Released" : scope);
    const active = (await p.read("routes")).rules.find(r => r.id === rule);
    assert.equal(active.scope, scope);
    assert.equal(active.hits, scope === "page" ? 1 : 2);
    const removed = await p.act("unroute", { rule });
    assert.equal(removed.drained, 0);
    assert.ok(!(await p.read("routes")).rules.some(r => r.id === rule));
    assert.equal(await load(p), "Released");
  }
  const before = h.fixture.gateHits();
  const active = await p.act("route", {
    rule: { glob: "**/parity-gate", response: { forward: true } },
  });
  const hold = h.fixture.holdResponse("/parity-gate");
  let drain;
  try {
    await p.evaluate("() => { window.requestDone = fetch('/parity-gate').then(r => r.text()); return true }");
    await h.waitUntil(hold.pending, 5000, 25, "Forwarding never reached the server");
    drain = p.act("unroute", { rule: active.rule });
    const result = await Promise.race([drain.then(() => "early"), h.sleep(150).then(() => "blocked")]);
    assert.equal(result, "blocked", "Unroute returned before the forwarded response");
  } finally { hold.resume(); }
  const drained = await drain.finally(() => {
    assert.equal(h.fixture.gateHits() - before, 1, "Duplicate forwarded request");
  });
  assert.equal(drained.drained, 1);
  assert.equal(await p.evaluate("() => window.requestDone"), "Released");
  for (const offline of [true, false]) {
    await p.act("offline", { offline });
    for (const page of [p, await peer()]) assert.equal(await load(page), offline ? "offline" : "Released");
  }
  await s.finish(a.task);
}

// Read element boundaries, so tags inside compressed frame bytes cannot stand
// in for a Tracks entry, a Cluster or an actual block on the video track.
function checkWebM(bytes) {
  const vint = (at, id = false) => {
    const width = Math.clz32(bytes[at]) - 23;
    assert.ok(width <= (id ? 4 : 8) && at + width <= bytes.length, "Invalid EBML integer");
    let value = id ? bytes[at] : bytes[at] & (255 >> width);
    for (let i = 1; i < width; i++) value = value * 256 + bytes[at + i];
    return { value, width };
  };
  function* elements(data) {
    let pos = data.start;
    while (pos < data.end) {
      const id = vint(pos, true);
      pos += id.width;
      const size = vint(pos);
      const start = pos + size.width;
      const unknown = size.value === 2 ** (7 * size.width) - 1;
      const end = unknown && id.value === 0x18538067 ? data.end : start + size.value;
      assert.ok(start <= end && end <= data.end, "EBML element exceeds parent");
      yield { id: id.value, start, end };
      pos = end;
    }
  }
  const child = (node, id) => {
    const item = [...elements(node)].find(e => e.id === id);
    assert.ok(item, "Missing WebM element " + id.toString(16));
    return item;
  };
  const string = node => bytes.toString("ascii", node.start, node.end);
  const uint = node => bytes.readUIntBE(node.start, node.end - node.start);
  const file = { start: 0, end: bytes.length };
  assert.equal(bytes.readUInt32BE(0), 0x1a45dfa3);
  assert.equal(string(child(child(file, 0x1a45dfa3), 0x4282)), "webm");
  const segment = child(file, 0x18538067);
  const tracks = new Set();
  for (const entry of elements(child(segment, 0x1654ae6b))) {
    if (entry.id !== 0xae || uint(child(entry, 0x83)) !== 1) continue;
    assert.match(string(child(entry, 0x86)), /^V_(VP8|VP9|AV1)$/);
    const number = uint(child(entry, 0xd7));
    assert.ok(number > 0);
    tracks.add(number);
  }
  assert.ok(tracks.size, "No WebM video track");
  let frames = 0;
  for (const cluster of elements(segment)) {
    if (cluster.id !== 0x1f43b675) continue;
    for (const entry of elements(cluster)) {
      if (entry.id !== 0xa3 && entry.id !== 0xa0) continue;
      const block = entry.id === 0xa3 ? entry : child(entry, 0xa1);
      const track = vint(block.start);
      assert.ok(block.start + track.width + 3 < block.end, "Empty video block");
      if (tracks.has(track.value)) frames++;
    }
  }
  assert.ok(frames > 0, "No clustered WebM video frame");
}

export function checkDefaultTrace(bytes) {
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  const end = bytes.lastIndexOf(Buffer.from("504b0506", "hex"));
  assert.ok(end >= 0 && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length);
  const count = bytes.readUInt16LE(end + 10);
  let cursor = bytes.readUInt32LE(end + 16);
  assert.equal(cursor + bytes.readUInt32LE(end + 12), end);
  let traceEvents = 0;
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50);
    const header = bytes.readUInt32LE(cursor + 42);
    assert.equal(bytes.readUInt32LE(header), 0x04034b50);
    const len = bytes.readUInt16LE(cursor + 28);
    const name = bytes.toString("utf8", cursor + 46, cursor + 46 + len);
    assert.equal(bytes.toString("utf8", header + 30, header + 30 + bytes.readUInt16LE(header + 26)), name);
    // This fixture only produces Playwright metadata. Even opaque resources can contain source files.
    assert.match(name, /^trace\.(?:trace|network|stacks)$/, "Unexpected default trace resource");
    if (name.endsWith(".trace") || name.endsWith(".network")) {
      const start = header + 30 + bytes.readUInt16LE(header + 26) + bytes.readUInt16LE(header + 28);
      const stored = bytes.subarray(start, start + bytes.readUInt32LE(cursor + 20));
      const data = bytes.readUInt16LE(cursor + 10) === 0 ? stored : inflateRawSync(stored, { maxOutputLength: 16 << 20 });
      assert.equal(data.length, bytes.readUInt32LE(cursor + 24));
      for (const line of data.toString().split("\n").filter(Boolean)) {
        const event = JSON.parse(line);
        assert.equal(typeof event.type, "string");
        assert.ok(!["screencast-frame", "frame-snapshot", "resource-snapshot", "source", "attachment"].includes(event.type)
          && !event.attachments?.length, "Unexpected default trace capture");
        const options = event.options;
        assert.ok(!options?.screenshots && !options?.snapshots && !options?.sources, "Unsafe default trace options");
        if (name.endsWith(".trace")) traceEvents++;
      }
    }
    cursor += 46 + len + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  assert.equal(cursor, end);
  assert.ok(traceEvents > 1, "Missing trace events");
}

export function checkRecording(tool, bytes) {
  if (tool === "trace") checkDefaultTrace(bytes);
  else checkWebM(bytes);
}

// Probe the same Playwright installation outside Aside. An arbitrary startup
// error or a working encoder invalidates an UNSUPPORTED result.
async function verifyUnavailable(h) {
  const browser = await h.resolvePlaywright().chromium.launch({
    executablePath: h.chromiumExecutable || undefined, chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage();
    if (!page.screencast?.start) return;
    await assert.rejects(page.screencast.start({ path: join(h.scratch, "encoder.webm") }),
      /(?:executable (?:doesn't exist|not found)|ENOENT|EACCES).*ffmpeg|ffmpeg.*(?:ENOENT|EACCES|not found)/i);
  } finally { await browser.close(); }
}

const capture = tool => async (s, h) => {
  const lease = await s.open({ url: url(h) });
  const p = s.member(lease);
  const action = tool === "video" ? { start: true, format: "webm" } : { start: true };
  const confidential = await s.open({ url: { grant: "private-page" } });
  const denied = await s.error(tool, { key: key(), page: confidential.page, action }, "CONFIDENTIAL");
  assert.equal(denied.effect, "none");
  assert.ok(!denied.artifact && !denied.recording);
  await s.finish(confidential.task);
  const start = await s.raw(tool, { key: key(), page: lease.page, action });
  if (!start.ok) {
    assert.equal(tool, "video");
    assert.equal(start.code, "UNSUPPORTED", JSON.stringify({ code: start.code, stage: start.stage }));
    assert.equal(start.effect, "none");
    assert.ok(!start.artifact && !start.recording);
    await verifyUnavailable(h);
    await s.finish(lease.task);
    return "WebM encoder unavailable, UNSUPPORTED";
  }
  p.current.page = start.page;
  await p.act("click", { target: "#pay" });
  await p.read("wait", { text: "Recorded 1" });
  if (tool === "video") await p.read("wait", { delayMs: 500 });
  const output = await p.act(tool, { action: { stop: start.recording } });
  const bytes = await s.publish(output.artifact, tool === "trace" ? "trace.zip" : "video.webm");
  checkRecording(tool, bytes);
  if (tool === "video") {
    h.fixture.setRecording(bytes);
    try {
      const decoded = await p.evaluate(`async () => {
        const video = document.createElement("video");
        video.muted = true;
        video.src = "/recording.webm";
        document.body.append(video);
        try {
          const frame = new Promise(resolve => video.requestVideoFrameCallback((_, m) => resolve([m.width, m.height])));
          await video.play();
          return await Promise.race([frame, new Promise(resolve => setTimeout(() => resolve([]), 3000))]);
        } finally { video.remove(); }
      }`);
      assert.ok(decoded.length === 2 && decoded.every(n => n > 0), "No decodable video frame");
    } finally { h.fixture.setRecording(undefined); }
  }
  const next = await p.act(tool, { action });
  assert.notEqual(next.recording, start.recording);
  await s.ok("stop", { task: lease.task });
  await s.error(tool, { key: key(), page: p.current.page, action: { stop: next.recording } });
  const pids = h.listDescendantProcesses(s.client.pid).filter(h.isBrowserProcess).map(p => p.pid);
  assert.ok(await h.waitForPidsExit(pids), "Browser survived stop during recording");
};
export const optionalCases = {
  "optional-config-verify-pdf": document,
  "optional-storage-restore": storage,
  "optional-network-scopes": network,
  "optional-trace": capture("trace"),
  "optional-video": capture("video"),
};
