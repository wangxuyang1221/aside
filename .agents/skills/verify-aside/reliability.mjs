import assert from "node:assert/strict";
import { windows, terminateOwned } from "./windows.mjs";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const grantFixture = `<!doctype html><title>Access check</title>
  <form action="/confirm" method="POST">
    <input type="password" autocomplete="current-password" id="secret" aria-label="Test field">
    <input type="password" id="other" aria-label="Other field">
    <input type="text" id="entry" class="code" aria-label="Entry code">
    <input type="text" id="extra" class="code" aria-label="Second code">
    <input aria-label="Public note" value="ordinary draft">
    <button type="button" id="toggle">Toggle second code</button>
    <output id="count">0 changes</output>
  </form>
  <button id="route" onclick="history.pushState(null, '', '#next'); this.textContent='Next section'">Continue</button>
  <input id="first" oninput="alert('Pause')"><input id="second">
  <script>
    let n = 0;
    const extra = document.querySelector("#extra");
    document.querySelector("#toggle").onclick = () =>
      extra.isConnected ? extra.remove() : document.querySelector("#entry").after(extra);
    const token = new URLSearchParams(location.search).get("token");
    if (token) fetch("/confirm", { method: "POST", body: token });
    document.addEventListener("input", e => {
      document.querySelector("#count").textContent = ++n + " changes";
      if (e.target.id === "secret" || e.target.id === "entry") fetch("/confirm", { method: "POST", body: e.target.value });
    });
  </script>`;

export const sentinel = "aside-" + crypto.randomUUID();

async function fieldGrant(h) {
  const { fixture, tracker, cliPath } = h;
  const home = h.makeAsideHome(h.scratch, "field");
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  const grant = { alias: "test-field", kind: "field", origins: [fixture.baseUrl], profile: "isolated",
    selector: "#secret", type: "password", action: fixture.baseUrl + "/confirm",
    value: sentinel, expires: Date.now() + 60000 };
  const client = new h.McpClient(home, tracker, cliPath, { cwd, markers: [sentinel], policy: { grants: [grant] } });
  const before = fixture.confirmations();
  try {
    await client.initialize();
    const s = session(client);
    const lease = await s.open({ url: fixture.baseUrl + "/grant" });
    const p = s.member(lease);
    const value = { grant: grant.alias };
    const denied = await s.error("fill", { key: key(), page: lease.page, target: "#other", value }, "DENIED");
    assert.equal(denied.stage, "authorize");
    assert.equal(denied.effect, "none");
    assert.match((await p.read("inspect", { kind: "text" })).text, /\b0 changes\b/);
    assert.equal(fixture.confirmations(), before);
    await p.act("fill", { target: grant.selector, value });
    await h.waitUntil(() => fixture.confirmations() > before, 3000, 20, "No authorized field confirmation");
    await p.read("inspect", { values: true });
    await s.finish(lease.task);
  } finally { await client.close(); }
  assert.equal(client.leaked, false, "Field value appeared on stdout or stderr");
  assert.equal(fixture.confirmations(), before + 1);
  assert.deepEqual(readdirSync(cwd), []);
}

// Exercise fd 3 over real child-process pipes. A successful initialize alone
// does not prove that the policy reached the executor's admission boundary.
async function policyBoundary(h) {
  const { cliPath, McpClient, tracker, scratch, makeAsideHome, fixture, nextOp, waitUntil, sleep } = h;
  const home = makeAsideHome(scratch, "fd3");
  const grant = { alias: "合成", kind: "url", origin: fixture.baseUrl, profile: "isolated",
    expires: Date.now() + 60000, value: fixture.baseUrl + "/same" };
  const padded = length => {
    if (length === 41) return Buffer.from('{"runLocal":true}'.padEnd(length));
    const data = Buffer.from(JSON.stringify({ grants: [grant], runLocal: true }));
    const split = data.indexOf(Buffer.from("合"));
    const left = 32767 - split;
    const result = Buffer.concat([Buffer.alloc(left, 32), data, Buffer.alloc(length - data.length - left, 32)]);
    assert.equal(result.length, length);
    assert.equal(result[32767], 0xe5);
    return result;
  };
  for (const size of [41, 65537, 262143]) {
    const client = new McpClient(home, tracker, cliPath, { policyBytes: padded(size), env: { ASIDE_TRUSTED_HOST: "1" } });
    try {
      await client.initialize();
      assert.ok(!client.policyError);
      const { task } = await client.callToolOk("begin", { key: nextOp(), mode: "isolated" });
      const lease = await client.callToolOk("open", { key: nextOp(),
        task, url: fixture.baseUrl + "/same",
      });
      const code = "async page => page.title()";
      const result = await client.callToolOk("run_local", { key: nextOp(), page: lease.page, code });
      assert.equal(result.format === "json" ? JSON.parse(result.result) : result.result, "Shared Project Board");
      await client.callToolOk("finish", { task, key: nextOp() });
    } finally { await client.close(); }
  }
  for (const policyBytes of [Buffer.alloc(0), Buffer.from('{"runLocal":'),
    Buffer.from(JSON.stringify({ grants: [grant, grant] })), padded(262144)]) {
    const client = new McpClient(home, tracker, cliPath, { policyBytes });
    try {
      await waitUntil(() => client.closed, 5000, 25, "Invalid policy did not reject startup");
      assert.ok(client.child.exitCode > 0 && !client.child.killed, "Policy error was not a startup failure");
      assert.ok(!client.policyError, "Verifier failed to write the policy");
    } finally { await client.close(); }
  }
  const pending = new McpClient(home, tracker, cliPath, { policyBytes: padded(41), leaveOpen: true });
  try {
    const result = pending.initialize().then(() => "accepted", () => "rejected");
    assert.equal(await Promise.race([result, sleep(1000).then(() => "pending")]), "pending");
    assert.ok(!pending.closed && !pending.policyError, "Unclosed writer failed prematurely");
    await pending.close({ force: true });
    assert.equal(await result, "rejected");
  } finally { await pending.close({ force: true }); }
  console.log("  fd3 sizes=41,65537,262143 invalid=4 unclosed=terminated");
  await fieldGrant(h);
}

import { packages } from "./contract.mjs";
import { isolated, key, session } from "./session.mjs";
import { sameResponse } from "./oracle/lifecycle.mjs";
import { optionalCases } from "./optional.mjs";

export const gatePage = `<!doctype html><title>Gate fixture</title>
<script>
window.early = []; window.saved = 0; window.documentToken = crypto.randomUUID();
for (const type of ['pointerdown','click','input'])
  window.addEventListener(type, e => { if (e.isTrusted) early.push([type,e.target.id]) }, true);
</script>
<h1>Dispatch</h1><button id="pay" onclick="saved++; document.querySelector('output').textContent='Recorded '+saved">Save</button>
<output>Ready</output>
<label>Draft<input id="draft" data-testid="draft"></label>
<input id="other" aria-label="Other"><input id="initial" aria-label="Initial" value="existing">
<div id="editable" role="textbox" contenteditable="true">Message</div>
<button id="occlude">Cover</button>
<button id="dialogs" onclick="confirm('First'); confirm('Second')">Dialogs</button>
<button id="chooser" onclick="document.getElementById('files').click()">Choose</button>
<input id="files" type="file" hidden>
<a href="/sample.txt" download id="file">Download sample</a><a href="/doc">Notes</a>
<script>
if (location.search === "?observe") {
  for (const type of ["pointermove", "pointerdown", "click"]) {
    pay.addEventListener(type, event => {
      if (!event.isTrusted) return;
      // The server can hold the event before Chrome acknowledges the CDP command.
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "/" + type, false);
      xhr.send();
    });
  }
}
occlude.addEventListener('pointermove', () => {
  const cover = document.createElement('div');
  cover.id = 'cover';
  cover.style.cssText = 'position:fixed;inset:0;z-index:1000';
  document.body.append(cover);
}, {once:true});
</script>`;

const gates = h => h.fixture.baseUrl + "/gates";
async function ownership(s, h) {
  const lease = await s.open({ url: gates(h) });
  const { page, task } = lease;
  const args = { key: key(), page, target: "#pay" };
  const original = await s.ok("click", args);
  const changed = { ...args, target: "#dialogs" };
  for (const index of [{ key: args.key }, { receipt: original.receipt }]) {
    const lookup = expect => s.ok("outcome", { ...index, expect });
    assert.equal((await lookup()).match, "unchecked");
    const match = await lookup({ tool: "click", args });
    assert.equal(match.match, "same");
    assert.equal(match.operation.receipt, original.receipt);
    assert.equal(match.operation.effect, "done");
    assert.equal(match.operation.page, original.page);
    assert.equal((await lookup({ tool: "click", args: changed })).match, "different");
  }
  await s.error("outcome", { key: args.key, expect: { tool: "click", args: { key: args.key } } }, "INVALID_EXPECT");
  await s.error("click", changed, "KEY_CONFLICT");
  await s.error("click", { ...args, key: key() }, "STALE_PAGE");
  sameResponse(original, await s.ok("click", args));
  const history = await s.ok("status", { key: args.key });
  assert.equal(history.history.filter(r => r.receipt === original.receipt).length, 1);
  assert.deepEqual(await s.member(original).evaluate("() => [saved, early]"),
    [1, [["pointerdown", "pay"], ["click", "pay"]]]);
  const twin = await s.open({ url: gates(h) });
  const shared = key();
  const plans = [original, twin].map(p => ({ key: shared, page: p.page, target: "#pay" }));
  // The original member was advanced by evaluate. Reacquire its current ticket.
  plans[0].page = (await s.ok("status", { task })).members.find(m => m.item === lease.item).page;
  const receipts = await Promise.all(plans.map(args => s.ok("click", args)));
  assert.notEqual(receipts[0].receipt, receipts[1].receipt);
  await s.error("outcome", { key: shared }, "AMBIGUOUS");
  for (const [i, args] of plans.entries()) {
    const expect = { tool: "click", args };
    const own = await s.ok("outcome", { key: shared, expect });
    assert.equal(own.match, "same");
    assert.equal(own.operation.receipt, receipts[i].receipt);
    const other = await s.ok("outcome", { receipt: receipts[1 - i].receipt, expect });
    assert.equal(other.match, "different");
  }
  await s.finish(twin.task);
  await s.finish(task);
}

async function interruptClick(s, h, phase) {
  const { page, task } = await s.open({ url: gates(h) + "?observe" });
  const args = { key: key(), page, target: "#pay" };
  const before = h.fixture.gestures().length;
  const gate = h.fixture.holdResponse(phase);
  const pending = s.raw("click", args);
  pending.catch(() => {});
  try {
    await h.waitUntil(gate.pending, 5000, 10, "Missing gesture " + phase);
    await s.ok("stop", { task }, 4000);
  } finally { gate.resume(); }
  const result = await pending;
  assert.ok(!result.ok && result.effect === "unknown");
  const lookup = await s.ok("outcome", { key: args.key, expect: { tool: "click", args } });
  assert.equal(lookup.match, "same");
  assert.equal(lookup.operation.effect, "unknown");
  assert.equal((await s.error("click", { ...args, key: key() })).effect, "none");
  assert.deepEqual(h.fixture.gestures().slice(before),
    phase === "/pointermove" ? [phase] : ["/pointermove", phase]);
}

// 24 orderings x 5 boundaries. The first wave races the original, the
// second observes the committed predecessor. The pair repeats after 120 seeds.
export function schedule(n) {
  const choices = ["rival", "fill", "replay", "conflict"];
  const order = [];
  let rank = (n - 1) % 24;
  while (choices.length) {
    const i = rank % choices.length;
    rank = Math.floor(rank / choices.length);
    order.push(choices.splice(i, 1)[0]);
  }
  const phase = n % 10 === 0 ? "/pointerdown" : n % 10 === 5 ? "/pointermove" : undefined;
  return { order, split: n % 5, phase };
}

async function race(s, h) {
  const p = await s.open({ url: gates(h) });
  const seed = process.env.ASIDE_RACE_SEED;
  if (seed !== undefined) assert.match(seed, /^(?:[1-9]\d?|100)$/);
  const seeds = seed ? [Number(seed)] : Array.from({ length: 100 }, (_, i) => i + 1);
  let stops = 0;
  for (const n of seeds) {
    const { order, split, phase } = schedule(n);
    try {
      const args = { page: p.page, target: "#pay", key: key() };
      const calls = {
        rival: ["click", { ...args, key: key() }],
        fill: ["fill", { page: p.page, key: key(), target: "#draft", value: "wrong" }],
        replay: ["click", args],
        conflict: ["click", { ...args, target: "#other" }],
      };
      const issue = kind => s.raw(...calls[kind]);
      const [original, ...early] = await Promise.all([s.ok("click", args), ...order.slice(0, split).map(issue)]);
      const results = early.concat(await Promise.all(order.slice(split).map(issue)));
      for (const [i, kind] of order.entries()) {
        const r = results[i];
        if (kind === "replay" && r.ok) sameResponse(original, r);
        else {
          assert.equal(r.effect, "none");
          if (kind === "replay") {
            assert.ok(i < split);
            assert.equal(r.code, "BUSY");
            assert.equal(r.receipt, original.receipt);
          } else if (kind === "conflict") assert.equal(r.code, "KEY_CONFLICT");
          else assert.ok(r.code === "STALE_PAGE" || (i < split && r.code === "BUSY"));
        }
      }
      sameResponse(original, await s.ok("click", args));
      p.page = original.page;
      if (phase) {
        await interruptClick(s, h, phase);
        stops++;
      }
    } catch (error) {
      console.error("ASIDE_RACE_SEED=" + n);
      throw error;
    }
  }
  const [saved, events, draft] = await s.member(p).evaluate("() => [saved, early, draft.value]");
  assert.deepEqual(events, seeds.flatMap(() => [["pointerdown", "pay"], ["click", "pay"]]));
  assert.equal(saved, seeds.length);
  assert.equal(draft, "");
  await s.finish(p.task);
  return "schedules=" + seeds.length + " observed_clicks=" + saved + " interrupted=" + stops;
}

async function prefix(s, h) {
  const lease = await s.open({ url: h.fixture.baseUrl + "/parity" });
  const p = s.member(lease);
  await p.act("click", { target: "#bulk" });
  const tree = await p.read("inspect");
  const fields = ["replace", "wrong", "suffix"].map((value, i) => ({
    target: { ref: h.extractRef(tree, "textbox", "Parcel " + i) }, value,
  }));
  const args = { key: key(), page: p.current.page, fields };
  const failure = await s.error("fill", args);
  assert.equal(failure.effect, "partial");
  assert.equal(failure.completed, 1);
  assert.equal(failure.failedIndex, 1);
  assert.equal(failure.uncertainIndex, undefined);
  const reversed = await s.ok("outcome", { key: args.key,
    expect: { tool: "fill", args: { ...args, fields: fields.toReversed() } } });
  assert.equal(reversed.match, "different");
  const lookup = await s.ok("outcome", { key: args.key, expect: { tool: "fill", args } });
  assert.equal(lookup.match, "same");
  assert.equal(lookup.operation.failedIndex, 1);
  assert.equal(lookup.operation.completed, 1);
  assert.ok(failure.page);
  assert.deepEqual(await s.member(failure).evaluate("() => Array.from(batch.children).slice(0,3).map(x => x.value)"),
    ["replace", "", ""]);
  await s.finish(lease.task);
}

async function prompts(s, h) {
  const lease = await s.open({ url: gates(h) });
  const p = s.member(lease), ids = new Set();
  const pending = async (tool, args, kind) => {
    const result = await s.raw(tool, { ...args, key: key(), page: p.current.page });
    assert.ok(result.ok || result.code === "PROMPT");
    assert.equal(result.pending?.kind, kind);
    assert.ok(!ids.has(result.pending.id), "Prompt identifier reused");
    ids.add(result.pending.id);
    p.current.page = result.page;
    return result.pending.id;
  };
  const first = await pending("click", { target: "#dialogs" }, "dialog");
  const second = await pending("answer", { prompt: first, answer: { accept: false } }, "dialog");
  await s.error("answer", { key: key(), page: p.current.page, prompt: first, answer: { accept: true } }, "STALE_PROMPT");
  const still = (await s.ok("status", { task: lease.task })).members.find(m => m.item === lease.item);
  assert.equal(still.pending.id, second);
  p.current.page = still.page;
  await p.act("answer", { prompt: second, answer: { accept: true } });
  writeFileSync(join(s.root, "fixture.txt"), "sample");
  for (const answer of [{ files: ["fixture.txt"] }, { cancel: true }, { clear: true }]) {
    const prompt = await pending("click", { target: "#chooser" }, "chooser");
    await p.act("answer", { prompt, answer });
    assert.deepEqual(await p.evaluate("() => Array.from(document.querySelector('#files').files, f => f.name)"),
      answer.clear ? [] : ["fixture.txt"]);
  }
  await s.finish(lease.task);
}

async function contexts(s, h) {
  const url = gates(h);
  const a = await s.open({ url });
  const open = context => s.open({ url, task: a.task, context });
  const put = (lease, value) => s.member(lease).evaluate("() => {localStorage.setItem('context','" + value + "'); return true}");
  const get = lease => s.member(lease).evaluate("() => localStorage.getItem('context') || 'empty'");
  await put(a, "default");
  assert.equal(await get(await s.write("open", { task: a.task, url })), "default");
  const fresh = await open({ fresh: true });
  await put(fresh, "fresh");
  assert.equal(await get(await open({ same: fresh.item })), "fresh");
  await put(await open({ name: "other" }), "named");
  assert.equal(await get(await open({ name: "other" })), "named");
  assert.equal(await get(await open({ fresh: true })), "empty");
  assert.equal(await get(await open()), "default");
  const browsers = () => h.listDescendantProcesses(s.client.pid).filter(h.isBrowserProcess);
  const before = browsers();
  const peer = await s.open({ url });
  assert.equal(await get(await s.open({ task: peer.task, url })), "empty");
  const tree = browsers();
  const roots = tree.filter(r => !tree.some(p => p.pid === r.ppid));
  assert.equal(roots.length, 2);
  const victim = roots.find(r => before.some(p => p.pid === r.pid));
  assert.ok(victim);
  for (const row of tree) h.tracker.trackPid(row.pid);
  if (windows) terminateOwned(victim.pid);
  else process.kill(victim.pid, "SIGKILL");
  assert.ok(await h.waitForPidsExit([victim.pid]));
  await s.ok("click", { key: key(), page: peer.page, target: "#pay" });
  await s.finish(peer.task);
}

async function stop(s, h) {
  const a = await s.open({ url: gates(h) });
  const sibling = await s.write("open", { task: a.task, url: gates(h) });
  const peer = await s.open({ url: gates(h) });
  const hold = h.fixture.holdResponse("/same");
  const args = { key: key(), page: a.page, to: h.fixture.baseUrl + "/same" };
  const pending = s.raw("go", args);
  pending.catch(() => {});
  try {
    await h.waitUntil(hold.pending, 5000, 25, "Navigation never dispatched");
    await s.ok("stop", { task: a.task }, 3000);
    for (const { page } of [a, sibling]) {
      const refused = await s.error("click", { key: key(), page, target: "#pay" });
      assert.equal(refused.effect, "none");
    }
    await s.write("click", { page: peer.page, target: "#pay" });
  } finally { hold.resume(); }
  const result = await pending;
  assert.ok(!result.ok && result.effect !== "none");
  const lookup = await s.ok("outcome", { key: args.key, expect: { tool: "go", args } });
  assert.equal(lookup.match, "same");
  assert.notEqual(lookup.operation.effect, "none");
  await s.finish(peer.task);
}

async function sensitiveInput(s, h) {
  const lease = await s.open({ url: h.fixture.baseUrl + "/direct" });
  const p = s.member(lease);
  const fields = ["#password", "#otp", "#card"];
  const secrets = fields.map(() => key());
  for (const [i, target] of fields.entries()) {
    const value = secrets[i];
    await p.act("fill", { target, value: value.slice(0, 8) });
    await p.act("fill", { target, value: { type: value.slice(8, 14) } });
    await p.act("press", { text: value.slice(14), enter: true });
    const check = await p.read("verify", { check: { target, value } });
    assert.ok(check.matched);
    assert.deepEqual(check.actual, ["<redacted>"]);
    await p.act("fill", { target, value, submit: true });
  }
  const tree = await p.read("inspect", { values: true, boxes: true });
  const boxes = ["Password", "Code", "Payment"].map(name => {
    const node = tree.nodes.find(n => n.name === name);
    assert.ok(node?.box && !Object.hasOwn(node, "value"));
    return node.box;
  });
  assert.ok(secrets.every(value => !JSON.stringify(tree).includes(value)));
  const shot = await s.client.callToolRaw("screenshot", { page: p.current.page, key: key(), inline: true });
  assert.ok(shot.structuredContent.ok);
  p.current.page = shot.structuredContent.page;
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(Buffer.from(shot.content[1].data, "base64")).removeAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  for (const box of boxes) {
    const i = (Math.floor(box.y + box.h / 2) * info.width + Math.floor(box.x + box.w / 2)) * 3;
    assert.deepEqual([...data.subarray(i, i + 3)], [48, 48, 48]);
  }
  assert.equal(await p.evaluate("async () => { await (await fetch('/parity-receipt')).text(); return submissions }"), 6);
  const logs = await p.read("logs", { kind: "network", filter: "parity-receipt" });
  const hit = logs.entries.find(e => e.kind === "request");
  assert.ok(hit);
  const detail = await p.read("request", { request: hit.request ?? hit.id, part: "response-body" });
  assert.equal(detail.response.body, "Shipment accepted");
  assert.equal((await p.act("pdf", { paper: "A4" })).artifact.mime, "application/pdf");
  // Force a real post-dispatch failure without embedding the synthetic input in the fixture.
  await p.evaluate("() => { document.querySelector('#password').oninput = () => document.querySelector('#otp').focus() }");
  const interrupted = key();
  const failure = await s.error("fill", { page: p.current.page, key: key(), target: "#password",
    value: { type: interrupted } }, "FOCUS_CHANGED");
  assert.equal(failure.effect, "unknown");
  assert.equal(failure.uncertainIndex, 0);
  const outcome = await s.ok("outcome", { receipt: failure.receipt });
  assert.equal(outcome.operation.next, "reconcile");
  assert.ok(!JSON.stringify([failure, outcome]).includes(interrupted));
  await s.ok("stop", { task: lease.task });

  const host = await s.open({ url: h.fixture.baseUrl + "/grant" });
  const granted = await s.member(host).act("fill", { target: "#secret", value: { grant: "private-input" } });
  const denied = await s.error("evaluate", { page: granted.page, key: key(), fn: "() => document.title" }, "CONFIDENTIAL");
  assert.equal(denied.effect, "none");
  await s.finish(host.task);
}

export function smallBudget(h) {
  const file = join(h.scratch, key() + ".json");
  writeFileSync(file, JSON.stringify({ version: 6, outputBytes: 1024 }));
  return { ASIDE_SETTINGS: file };
}

export async function screenshotPreflight(s, p) {
  await p.act("emulate", { size: { width: 1600, height: 900 } });
  const page = p.current.page;
  const clip = { x: 475, y: 92, w: 1350, h: 115 };
  const args = { page, key: key(), area: { clip } };
  const error = await s.error("screenshot", args, "INVALID_ARGUMENT");
  assert.deepEqual([error.stage, error.effect, error.next], ["validate", "none", "fix"]);
  for (const hint of ["1600x900", "x+w=1825", "w <= 1125", "h <= 808"]) assert.ok(error.reason.includes(hint), hint);
  const fixed = { clip: { ...clip, w: 1125 } };
  const shot = await p.act("screenshot", { area: fixed, inline: false });
  assert.deepEqual([shot.width, shot.height], [1125, 115]);
  sameResponse(error, await s.error("screenshot", args, "INVALID_ARGUMENT"));
  await s.error("screenshot", { ...args, area: fixed }, "KEY_CONFLICT");
  const overflow = { key: key(), page: shot.page, fn: "() => 'x'.repeat(70000)" };
  const done = await s.error("evaluate", overflow, "PAYLOAD_TOO_LARGE");
  assert.equal(done.effect, "done");
  assert.ok(done.page && done.page !== shot.page);
  const lookup = await s.ok("outcome", { receipt: done.receipt, expect: { tool: "evaluate", args: overflow } });
  assert.equal(lookup.match, "same");
  assert.equal(lookup.operation.page, done.page);
  p.current.page = done.page;
  await p.read("inspect", { kind: "text" });
}

async function screenshotCase(s, h) {
  const lease = await s.open({ url: gates(h) });
  await screenshotPreflight(s, s.member(lease));
  await s.finish(lease.task);
}

export async function inspectSeries(p, options, limit) {
  const seen = new Set(), fragments = new Map();
  const all = { nodes: [], frames: [], frameGaps: [], gaps: [], links: [], text: "" };
  let cursor, version, total;
  do {
    const part = await p.read("inspect", cursor ? { cursor } : options);
    assert.ok(Buffer.byteLength(JSON.stringify(part)) <= limit);
    if (!cursor && options.cache) assert.ok(part.artifact?.bytes > 0);
    version ??= part.version;
    assert.equal(part.version, version);
    total ??= part.total;
    assert.equal(part.total, total);
    for (const field of ["nodes", "frames", "frameGaps", "gaps", "links"]) all[field].push(...(part[field] ?? []));
    all.text += part.text ?? "";
    for (const f of part.fragments ?? []) {
      assert.equal(f.part, "node");
      const data = fragments.get(f.index) ?? "";
      assert.equal(f.offset, data.length);
      if (f.last) {
        const node = JSON.parse(data + f.data);
        assert.equal(all.nodes[f.index].role, node.role);
        all.nodes[f.index] = node;
        fragments.delete(f.index);
      } else fragments.set(f.index, data + f.data);
    }
    cursor = part.more;
    assert.ok(!seen.has(cursor) && seen.size < 1024, "Non-terminating inspect cursor");
    seen.add(cursor);
  } while (cursor);
  assert.equal(fragments.size, 0);
  if (total !== undefined) assert.equal(all.nodes.length, total);
  return { ...all, version, pages: seen.size };
}

export async function frameBoard(p, h, limit) {
  for (const cache of [false, true]) {
    const tree = await inspectSeries(p, { cache, when: { conditions: [{ text: "Nested action" }] } }, limit);
    assert.ok(tree.pages > 1);
    const buttons = tree.nodes.filter(n => n.role === "button");
    assert.deepEqual(buttons.map(n => n.name), [...Array.from({ length: 250 }, (_, i) => "Action " + i), "Nested action"]);
    assert.equal(new Set(buttons.map(n => n.ref)).size, 251);
    assert.ok(buttons.every(n => n.ref));
    assert.equal(tree.nodes.filter(n => n.text === "界🌿".repeat(350)).length, 1);
    assert.equal(tree.frames.length, 12);
    assert.equal(new Set(tree.frames.map(f => f.id)).size, 12);
    const root = tree.frames.find(f => !f.parent);
    const nested = tree.frames.find(f => f.id === buttons.at(-1).frame);
    assert.ok(nested.accessible && tree.frames.find(f => f.id === nested.parent)?.parent === root.id);
    const owners = tree.nodes.filter(n => n.role === "iframe");
    assert.deepEqual(owners.map(n => n.childFrame).sort(), tree.frames.filter(f => f.parent).map(f => f.id).sort());
    const cross = tree.frames.filter(f => !f.accessible);
    assert.equal(cross.length, 1);
    assert.equal(cross[0].origin, h.fixture.crossSiteBaseUrl);
    const owner = owners.find(n => n.childFrame === cross[0].id);
    assert.deepEqual(tree.frameGaps, [{ code: "CROSS_ORIGIN_FRAME", reason: "probe_failed",
      frame: cross[0].id, parent: root.id, ref: owner.ref }]);
    assert.ok(tree.gaps.includes("CROSS_ORIGIN_FRAME") && !tree.gaps.includes("FRAME_UNAVAILABLE"));
  }
  for (const kind of ["text", "links"]) {
    const part = await inspectSeries(p, { kind }, limit);
    assert.ok(part.gaps.includes("SUBFRAMES_NOT_INCLUDED") && !part.gaps.includes("FRAME_UNAVAILABLE"));
    if (kind === "text") {
      assert.deepEqual(part.text.match(/Action \d+/g), Array.from({ length: 250 }, (_, i) => "Action " + i));
      assert.ok(part.text.includes("界🌿".repeat(350)) && !part.text.includes("Nested action"));
    }
  }
}

async function inspectBudget(s, h) {
  const lease = await s.open({ url: h.fixture.baseUrl + "/frame-board" });
  await frameBoard(s.member(lease), h, 16384);
  await s.finish(lease.task);
  await isolated(h, async small => {
    const tiny = await small.open({ url: h.fixture.baseUrl + "/frame-board" });
    await frameBoard(small.member(tiny), h, 1024);
    await small.finish(tiny.task);
  }, smallBudget(h));
}

export async function parallelReads(p) {
  const reads = await Promise.all(Array.from({ length: 12 }, (_, i) => p.read("inspect",
    i % 2 ? { kind: "exists", target: "h1" } : { kind: "text" })));
  for (const [i, result] of reads.entries()) {
    assert.equal(result.page, p.current.page);
    if (i % 2) assert.equal(result.exists, true);
    else assert.match(result.text, /Dispatch/);
  }
}

async function readOrder(s, h) {
  const lease = await s.open({ url: gates(h) });
  const p = s.member(lease);
  await parallelReads(p);
  const [next, stale] = await Promise.all([
    p.act("click", { target: "#pay" }), s.error("inspect", { page: lease.page }, "STALE_PAGE"),
  ]);
  assert.equal(stale.effect, "none");
  assert.match((await s.ok("inspect", { page: next.page, kind: "text" })).text, /Recorded 1/);
  await s.finish(lease.task);
}

export const reliabilityCases = {
  "isolated-intent-ownership": ownership,
  "isolated-race-replay": race,
  "isolated-fill-prefix": prefix,
  "isolated-prompt-identity": prompts,
  "isolated-context-boundaries": contexts,
  "isolated-stop-fence": stop,
  "isolated-sensitive-input": sensitiveInput,
  "isolated-screenshot-preflight": screenshotCase,
  "isolated-inspect-budget": inspectBudget,
  "isolated-read-order": readOrder,
};
export async function runReliability(h) {
  let passed = await h.runCase("isolated-policy-and-files", () => policyBoundary(h));
  for (const [name, test] of Object.entries({ ...reliabilityCases, ...optionalCases })) {
    const env = name in optionalCases || test === sensitiveInput ? { ASIDE_ENABLE: packages } : {};
    const grants = ["optional-trace", "optional-video"].includes(name) ? [{
      alias: "private-page", kind: "url", origin: h.fixture.baseUrl, profile: "isolated",
      value: gates(h), expires: Date.now() + 60000,
    }] : [];
    if (test === sensitiveInput) grants.push({
      alias: "private-input", kind: "field", origins: [h.fixture.baseUrl], profile: "isolated",
      selector: "#secret", type: "password", action: h.fixture.baseUrl + "/confirm",
      value: sentinel, expires: Date.now() + 60000,
    });
    passed = await h.runCase(name, () => isolated(h, test, env, grants)) && passed;
  }
  return passed;
}
