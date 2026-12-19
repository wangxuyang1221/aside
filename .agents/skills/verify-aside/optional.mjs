import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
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
  const hold = h.fixture.holdResponse("/parity-gate");
  const active = await p.act("route", {
    rule: { glob: "**/parity-gate", response: { forward: true } },
  });
  let drain;
  try {
    await p.evaluate("() => { window.requestDone = fetch('/parity-gate').then(r => r.text()); return true }");
    await h.waitUntil(hold.pending, 5000, 25, "Forwarding never reached the server");
    drain = p.act("unroute", { rule: active.rule });
    const result = await Promise.race([drain.then(() => "early"), h.sleep(150).then(() => "blocked")]);
    assert.equal(result, "blocked", "Unroute returned before the forwarded response");
  } finally { hold.resume(); }
  assert.equal((await drain).drained, 1);
  assert.equal(await p.evaluate("() => window.requestDone"), "Released");
  for (const offline of [true, false]) {
    await p.act("offline", { offline });
    for (const page of [p, await peer()]) assert.equal(await load(page), offline ? "offline" : "Released");
  }
  await s.finish(a.task);
}

export function checkRecording(tool, bytes) {
  if (tool === "trace") {
    assert.equal(bytes.readUInt32LE(0), 0x04034b50);
    const end = bytes.lastIndexOf(Buffer.from("504b0506", "hex"));
    assert.ok(end >= 0 && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length);
    const count = bytes.readUInt16LE(end + 10);
    let cursor = bytes.readUInt32LE(end + 16);
    assert.equal(cursor + bytes.readUInt32LE(end + 12), end);
    let traceEvents = 0;
    for (let i = 0; i < count; i++) {
      assert.equal(bytes.readUInt32LE(cursor), 0x02014b50);
      assert.equal(bytes.readUInt32LE(bytes.readUInt32LE(cursor + 42)), 0x04034b50);
      const len = bytes.readUInt16LE(cursor + 28);
      const name = bytes.toString("utf8", cursor + 46, cursor + 46 + len);
      if (name.endsWith(".trace")) {
        const header = bytes.readUInt32LE(cursor + 42);
        const start = header + 30 + bytes.readUInt16LE(header + 26) + bytes.readUInt16LE(header + 28);
        const stored = bytes.subarray(start, start + bytes.readUInt32LE(cursor + 20));
        const data = bytes.readUInt16LE(cursor + 10) === 0 ? stored : inflateRawSync(stored, { maxOutputLength: 16 << 20 });
        assert.equal(data.length, bytes.readUInt32LE(cursor + 24));
        for (const line of data.toString().split("\n").filter(Boolean)) {
          assert.equal(typeof JSON.parse(line).type, "string");
          traceEvents++;
        }
      }
      cursor += 46 + len + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
    }
    assert.equal(cursor, end);
    assert.ok(traceEvents > 1, "Missing trace events");
  } else {
    assert.equal(bytes.readUInt32BE(0), 0x1a45dfa3);
    assert.ok(bytes.subarray(0, 128).includes("webm"));
    assert.ok(bytes.includes(Buffer.from("1f43b675", "hex")), "Missing video cluster");
    assert.match(bytes.toString("latin1"), /V_(VP8|VP9|AV1)/);
  }
}

const capture = tool => async (s, h) => {
  const lease = await s.open({ url: url(h) });
  const p = s.member(lease);
  const action = tool === "video" ? { start: true, format: "webm" } : { start: true };
  const start = await s.raw(tool, { key: key(), page: lease.page, action });
  if (!start.ok) {
    assert.equal(tool, "video");
    assert.equal(start.code, "UNSUPPORTED");
    assert.equal(start.effect, "none");
    assert.ok(!start.artifact);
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
