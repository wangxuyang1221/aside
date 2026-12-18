import assert from "node:assert/strict";
import { observe, windows, within, whileLocked } from "./windows.mjs";
import { existsSync, linkSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
const queryMarker = "query-" + crypto.randomUUID();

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
    const client = new McpClient(home, tracker, cliPath, { policyBytes: padded(size) });
    try {
      await client.initialize();
      assert.ok(!client.policyError);
      const { task } = await client.callToolOk("begin", { mode: "isolated" });
      const lease = await client.callToolOk("bind", { op: nextOp(), source: {
        kind: "new", task, url: fixture.baseUrl + "/same",
      } });
      const code = "async page => page.title()";
      const result = await client.callToolOk("run_local", { op: nextOp(), view: lease.view, source: { kind: "code", code } });
      assert.equal(result.format === "json" ? JSON.parse(result.result) : result.result, "Shared Project Board");
      await client.callToolOk("end", { task, op: nextOp(), action: { kind: "finish" } });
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
}

export async function runReliability(h) {
  const { fixture, makeAsideHome, scratch, tracker, McpClient, cliPath, nextOp, extractRef, hasText, waitUntil, sleep } = h;
  const origin = fixture.baseUrl;
  let passed = true;
  async function run(name, test, options = {}) {
    passed = (await h.runCase(name, async () => {
      const home = makeAsideHome(scratch, name);
      const client = new McpClient(home, tracker, cliPath, options);
      try {
        await client.initialize();
        const call = client.callToolOk.bind(client);
        const { task } = await call("begin", { mode: "isolated" });
        const open = (path, context, scope = task) => call("bind", {
          op: nextOp(), source: { kind: "new", task: scope, url: origin + path, context },
        });
        const result = await test({ task, open, call, client, home });
        await call("end", { op: nextOp(), task, action: { kind: "finish" } });
        return result;
      } finally {
        await client.close();
      }
    })) && passed;
  }

  await run("isolated-context-boundaries", async ({ open, call, client, task }) => {
    const group = { kind: "shared", name: "project" };
    const login = await open("/login", group);
    const peer = (await call("begin", { mode: "isolated" })).task;
    const shared = await open("/portal", group);
    const sibling = await open("/portal", { kind: "same", tab: login.tab });
    const isolated = await open("/portal", group, peer);
    const fresh = await open("/portal");
    for (const { tab } of [shared, sibling, isolated, fresh]) {
      const page = await call("snapshot", { tab });
      assert.ok(hasText(page, [shared.tab, sibling.tab].includes(tab) ? "Signed in as user-42" : "Signed Out - Login Required"));
    }
    await client.callToolError("bind", { op: nextOp(), source: {
      kind: "new", task: peer, url: origin + "/portal", context: { kind: "same", tab: login.tab },
    } });
    await call("end", { task: peer, op: nextOp(), action: { kind: "finish" } });
    for (const { tab } of [shared, sibling, login])
      await call("end", { task, op: nextOp(), action: { kind: "release", tab } });
    const reset = await open("/portal", group);
    assert.ok(hasText(await call("snapshot", { tab: reset.tab }), "Signed Out - Login Required"));
  });

  await run("isolated-race-replay", async ({ open, call, client, task }) => {
    const { tab } = await open("/cross-site-frame");
    const before = fixture.getCrossSiteFrameHits();
    const only = Number(process.env.ASIDE_RACE_SEED || 0);
    assert.ok(Number.isInteger(only) && only >= 0 && only <= 100);
    for (let seed = only || 1; seed <= (only || 100); seed++) {
      const snapshot = await call("snapshot", { tab });
      const at = { by: "ref", value: extractRef(snapshot, "button", "Cross-site frame action") };
      const gesture = { kind: "click" };
      const op = "race-" + seed;
      const intent = { op, view: snapshot.view, at, gesture };
      const jobs = [
        intent,
        { gesture, at, view: snapshot.view, op },
        { ...intent, op: op + "-other" },
      ];
      // Deterministic order and stagger. Both op identities contend for one view.
      const order = [[0,1,2],[1,2,0],[2,0,1],[0,2,1],[2,1,0],[1,0,2]][seed % 6];
      const stagger = Math.floor(seed / 6) % 4;
      const gaps = [0, stagger, stagger + Math.floor(seed / 24)];
      const send = async (index, i) => {
        if (gaps[i]) await sleep(gaps[i]);
        return client.callToolRaw("pointer", jobs[index]);
      };
      try {
        const responses = await Promise.all(order.map(send));
        const successes = responses.filter(response => !response.isError);
        assert.equal(new Set(successes.map(response => response.structuredContent.op)).size, 1);
        assert.ok(responses.some(response => response.structuredContent.code === "STALE_REF"));
        for (const response of responses) {
          if (response.isError) assert.equal(response.structuredContent.code, "STALE_REF");
          else assert.deepEqual(response, successes[0]);
        }
        const winner = successes[0].structuredContent.op;
        await client.callToolError("pointer", { ...intent, op: winner, gesture: { kind: "hover" } }, "OP_CONFLICT");
        const receipt = await call("receipt", { scope: task, op: winner });
        assert.deepEqual([receipt.state, receipt.effect], ["settled", "done"]);
        const expected = before + (only ? 1 : seed);
        await waitUntil(() => fixture.getCrossSiteFrameHits() >= expected, 2000, 15, "Click did not reach fixture");
        assert.equal(fixture.getCrossSiteFrameHits(), expected);
      } catch (error) {
        throw new Error(`ASIDE_RACE_SEED=${seed} order=${order} gaps=${gaps}ms: ${error.message}`);
      }
    }
    const count = only ? 1 : 100;
    assert.ok(hasText(await call("snapshot", { tab }), "Cross-site frame clicked: " + count));
    assert.equal(fixture.getCrossSiteFrameHits(), before + count);
    return "schedules=" + count + " observed_clicks=" + count;
  });

  const cancellationRoot = makeAsideHome(scratch, "cancel-files");
  await run("isolated-parallel-and-cancel", async ({ open, call, client, task }) => {
    const first = await open("/same");
    const second = await open("/cross-site-frame");
    const hits = fixture.getCrossSiteFrameHits();
    const view = (await call("snapshot", { tab: first.tab })).view;
    const hold = fixture.holdResponse("/research-2");
    const op = nextOp();
    try {
      const pending = client.callToolRaw("navigate", { op, view, to: { kind: "url", url: origin + "/research-2" } });
      void pending.catch(() => {});
      await waitUntil(hold.pending, 5000, 25, "First page never navigated");
      const queued = nextOp();
      const requestId = client.nextId;
      let response;
      const cancellation = client.request("tools/call", {
        name: "snapshot", arguments: { tab: first.tab, save: { op: queued, path: "cancelled.txt" } },
      }).then(reply => { response = reply; }, () => {});
      const state = await call("receipt", { scope: task, op: queued }, 2000);
      assert.equal(state.state, "queued");
      client.notify("notifications/cancelled", { requestId, reason: "Withdraw pending input" });
      const other = await call("snapshot", { tab: second.tab }, 2000);
      await call("pointer", { op: nextOp(), view: other.view,
        at: { by: "ref", value: extractRef(other, "button", "Cross-site frame action") }, gesture: { kind: "click" } }, 2000);
      await waitUntil(() => fixture.getCrossSiteFrameHits() > hits, 2000, 25, "Independent page blocked");
      assert.equal(fixture.getCrossSiteFrameHits(), hits + 1);
      hold.resume();
      assert.ok(!(await pending).isError);
      const record = await waitUntil(async () => {
        const current = await call("receipt", { scope: task, op: queued });
        return current.state === "settled" && current;
      }, 2000, 25, "Cancelled operation never settled");
      assert.deepEqual([record.effect, record.cause], ["none", "CANCELLED"]);
      assert.ok(hasText(await call("snapshot", { tab: first.tab }), "count: 0"));
      await Promise.race([cancellation, sleep(100)]);
      assert.ok(!response?.result || response.result.isError, "Cancelled request returned success");
      assert.deepEqual(readdirSync(cancellationRoot), [], "A cancelled export published a file");
    } finally {
      hold.resume();
    }
  }, { root: cancellationRoot });

  const workspace = makeAsideHome(scratch, "workspace");
  const outside = makeAsideHome(scratch, "outside");
  await run("isolated-policy-and-files", async ({ open, call, client }) => {
    const { view, tab } = await open("/cross-site-frame");
    const hits = fixture.getCrossSiteFrameHits();
    await client.callToolError("run_local", {
      op: nextOp(), view, source: { kind: "code", code: 'async page => page.locator("button").click()' },
    }, "DENIED");
    assert.equal(fixture.getCrossSiteFrameHits(), hits);
    symlinkSync(outside, join(workspace, "out"), windows ? "junction" : "dir");
    for (const path of ["out/file.txt", "../outside/file.txt", join(outside, "file.txt")]) {
      await client.callToolError("snapshot", { tab, save: { op: nextOp(), path } }, "PATH_OUTSIDE_ROOTS");
      assert.deepEqual(readdirSync(outside), []);
    }
    const file = join(workspace, "existing.txt");
    writeFileSync(file, "handwritten");
    await client.callToolError("snapshot", { tab, save: { op: nextOp(), path: "existing.txt" } });
    assert.equal(readFileSync(file, "utf8"), "handwritten");
    const saved = await call("snapshot", { tab, save: { op: nextOp(), path: "auto" } });
    const path = within(workspace, resolve(workspace, saved.file));
    assert.ok(existsSync(path) && readFileSync(path, "utf8").includes("Cross-site frame action"));
    if (windows) observe("private", path);
    else assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(client.rootRequests >= 5);
    const requests = client.rootRequests;
    const deny = async name => {
      const result = await client.callToolError("snapshot", { tab, save: { op: nextOp(), path: name } });
      assert.equal(result.effect, "none");
      assert.equal(existsSync(join(workspace, "denied.txt")), false);
    };
    client.rootUris = [];
    await deny("denied.txt");
    client.failRoots = true;
    await deny("denied.txt");
    client.failRoots = false;
    client.rootUris = undefined;
    assert.ok(client.rootRequests >= requests + 2, "Missing per-operation roots challenge");
    const publish = () => client.callToolRaw("snapshot", { tab, save: { op: nextOp(), path: "并发 export.txt" } });
    const reports = await Promise.all([publish(), publish()]);
    assert.equal(reports.filter(r => !r.isError).length, 1, "Expected one exclusive publication");
    assert.equal(reports.find(r => r.isError).structuredContent.code, "FILE_EXISTS");
    const published = within(workspace, join(workspace, "并发 export.txt"));
    assert.ok(readFileSync(published, "utf8").includes("Cross-site frame action"));
    if (windows) {
      const before = readdirSync(workspace);
      for (const name of ["..\\outside\\file.txt", "out\\file.txt", "C:ambiguous.txt", "\\\\?\\C:\\invalid",
        "NUL.txt", "existing.txt:other", "trailing.", "trailing "]) {
        await client.callToolError("snapshot", { tab, save: { op: nextOp(), path: name } }, "PATH_OUTSIDE_ROOTS");
      }
      assert.deepEqual(readdirSync(workspace), before);
      assert.deepEqual(readdirSync(outside), []);
      assert.equal(readFileSync(file, "utf8"), "handwritten");
      assert.equal(existsSync(file + ":other"), false);
      const script = join(outside, "read.js");
      writeFileSync(script, "async page => page.title()");
      linkSync(script, join(workspace, "hard.js"));
      const other = new McpClient(makeAsideHome(scratch, "input-home"), tracker, cliPath,
        { root: workspace, policy: { runLocal: true } });
      try {
        await other.initialize();
        const { task } = await other.callToolOk("begin", { mode: "isolated" });
        const source = { kind: "new", task, url: origin + "/same" };
        const lease = await other.callToolOk("bind", { op: nextOp(), source });
        const unsafe = ["hard.js", "out\\read.js"];
        if (process.env.ASIDE_VERIFY_SYMLINKS === "1") {
          symlinkSync(script, join(workspace, "symbolic.js"), "file");
          unsafe.push("symbolic.js");
        }
        for (const name of unsafe) {
          const { view } = await other.callToolOk("snapshot", { tab: lease.tab });
          await other.callToolError("run_local", { view, op: nextOp(), source: { kind: "file", path: name } }, "PATH_OUTSIDE_ROOTS");
        }
        const original = "async page => page.title()";
        const local = join(workspace, "input.js");
        writeFileSync(local, original);
        const scriptArgs = async () => ({
          view: (await other.callToolOk("snapshot", { tab: lease.tab })).view,
          op: nextOp(), source: { kind: "file", path: "input.js" },
        });
        await whileLocked(local, tracker, waitUntil, async () => {
          await other.callToolError("run_local", await scriptArgs());
        });
        const success = await other.callToolOk("run_local", await scriptArgs());
        assert.equal(success.format === "json" ? JSON.parse(success.result) : success.result, "Shared Project Board");
        assert.equal(readFileSync(local, "utf8"), original);
        const race = (c, t) => c.callToolRaw("snapshot", { tab: t, save: { op: nextOp(), path: "same.txt" } });
        const raceResults = await Promise.all([race(client, tab), race(other, lease.tab)]);
        assert.equal(raceResults.filter(r => !r.isError).length, 1);
        const bytes = readFileSync(within(workspace, join(workspace, "same.txt")), "utf8");
        assert.ok(bytes.includes(raceResults[0].isError ? "Shared Project Board" : "Cross-site frame action"));
        await other.callToolOk("end", { task, op: nextOp(), action: { kind: "finish" } });
      } finally { await other.close(); }
    }
    await policyBoundary(h);
  }, { root: workspace });

  for (const tool of ["evaluate", "trace"]) {
    const root = makeAsideHome(scratch, "exports-" + tool);
    await run("isolated-large-" + tool, async ({ open, call, client, task }) => {
      const { tab, view } = await open("/same");
      const op = nextOp(), file = "large.txt";
      let args = { op, view, fn: "() => 'x'.repeat(40000)", format: "string", file };
      let expected = "x".repeat(40000);
      if (tool === "trace") {
        await call("evaluate", { op: nextOp(), view, fn: "() => fetch('/long').then(r => r.text()).then(t => t.length)" });
        const { data } = await call("trace", { tab, query: { kind: "network" } });
        const { index } = data.requests.find(row => row.url === origin + "/long");
        args = { tab, query: { kind: "detail", index, part: "response-body" }, save: { op, path: file } };
        expected = await (await fetch(origin + "/long")).text();
      }
      const { structuredContent: result } = await client.callToolRaw(tool, args);
      const receipt = await call("receipt", { scope: task, op });
      const path = join(root, file);
      assert.ok(Buffer.byteLength(expected) > 32 * 1024);
      assert.deepEqual({
        error: result.code, file: result.file, bytes: existsSync(path) ? statSync(path).size : 0,
        state: receipt.state, effect: receipt.effect, cause: receipt.cause,
      }, { error: undefined, file, bytes: Buffer.byteLength(expected), state: "settled", effect: "done", cause: undefined });
      assert.ok(readFileSync(path, "utf8") === expected, "Export content differs from the original");
    }, { root });
  }

  for (const tool of ["fill", "evaluate"]) {
    const root = makeAsideHome(scratch, "pending-" + tool);
    await run("isolated-dialog-" + tool, async ({ open, call, task }) => {
      const { tab, view } = await open("/grant");
      const fields = ["#first", "#second"].map(value => ({
        target: { by: "selector", value }, value: { kind: "text", text: "changed" },
      }));
      const args = tool === "fill" ? { fields } : { fn: "() => { alert('Pause'); return 42 }", file: "late.txt" };
      const pending = await call(tool, { op: nextOp(), view, ...args });
      assert.equal(pending.pending, "dialog");
      const prompt = (await call("status", { task })).tabs.find(row => row.tab === tab).prompt;
      assert.equal(prompt.message, "Pause");
      await call("respond", { op: nextOp(), view: prompt.view, answer: { kind: "dialog", accept: true } });
      const after = await call("snapshot", { tab, wait: { kind: "delay", ms: 250 } });
      if (tool === "fill") {
        const values = await call("evaluate", { op: nextOp(), view: after.view, format: "string",
          fn: "() => ['first','second'].map(id => document.getElementById(id).value).join('|')" });
        assert.equal(values.result, "changed|");
      } else {
        assert.deepEqual(readdirSync(root), [], "An interrupted evaluate published a file after respond");
      }
    }, { root });
  }

  async function checkProtected(client, tab, root) {
    const failures = [];
    async function denied(name, args) {
      const { structuredContent: result } = await client.callToolRaw(name, args);
      if (result.code !== "DENIED" || result.effect !== "none")
        failures.push([args.save ? "trace.save" : args.query?.kind ?? name, result.code ?? "succeeded", result.effect]);
    }
    const ticket = async () => ({ op: nextOp(), view: (await client.callToolOk("snapshot", { tab })).view });
    await denied("evaluate", { ...await ticket(), fn: "() => 1" });
    await denied("run_local", { ...await ticket(), source: { kind: "code", code: "async page => page.title()" } });
    for (const kind of ["network", "console"]) await denied("trace", { tab, query: { kind } });
    await denied("trace", { tab, query: { kind: "network" }, save: { op: nextOp(), path: "trace.json" } });
    if (readdirSync(root).length) failures.push("published trace");
    const saved = await client.callToolOk("snapshot", { tab, values: true, save: { op: nextOp(), path: "safe.json" } });
    const text = readFileSync(join(root, saved.file), "utf8");
    assert.ok(!text.includes(queryMarker) && !text.includes(sentinel), "Synthetic marker leaked in the saved snapshot");
    await client.callToolOk("navigate", { op: nextOp(), view: saved.view, to: { kind: "url", url: origin + "/same" } });
    await denied("evaluate", { ...await ticket(), fn: "() => 1" });
    await denied("trace", { tab, query: { kind: "network", all: true } });
    assert.ok(!client.leaked, "Synthetic marker leaked on MCP stdout or stderr");
    assert.deepEqual(failures, []);
  }

  for (const method of ["bind", "navigate"]) {
    const root = makeAsideHome(scratch, "url-" + method);
    const url = { kind: "grant", alias: "entry" };
    const grant = { alias: url.alias, kind: "url", profile: "isolated", origin,
      value: origin + "/grant?token=" + sentinel, expires: Date.now() + 60_000 };
    await run("isolated-url-grant-" + method, async ({ open, call, client, task }) => {
      const before = fixture.confirmations();
      const { tab } = method === "bind"
        ? await call("bind", { op: nextOp(), source: { kind: "new", task, url } })
        : await call("navigate", { op: nextOp(), view: (await open("/same")).view, to: url });
      await waitUntil(() => fixture.confirmations() === before + 1, 3000, 25, "The URL grant did not reach the intended page");
      await checkProtected(client, tab, root);
    }, { root, policy: { grants: [grant], runLocal: true }, markers: [sentinel] });
  }

  const grant = {
    alias: "test", kind: "field", profile: "isolated", origins: [origin], selector: "#secret",
    type: "password", action: origin + "/confirm", expires: Date.now() + 60_000, value: sentinel,
  };
  const textRoot = makeAsideHome(scratch, "text-root");
  await run("isolated-grant-duplicate", async ({ open, call, client }) => {
    const { tab } = await open("/grant");
    const before = fixture.confirmations();
    const snap = () => call("snapshot", { tab, values: true });
    const toggle = view => call("pointer", { op: nextOp(), view,
      at: { by: "selector", value: "#toggle" }, gesture: { kind: "click" } });
    const fill = view => ({ op: nextOp(), view, fields: [
      { target: { by: "selector", value: "#entry" }, value: { kind: "grant", alias: grant.alias } },
    ] });
    const ambiguous = await snap();
    assert.ok(!ambiguous.nodes.some(node => node.grantMatch));
    await client.callToolError("fill", fill(ambiguous.view), ["DENIED", "GRANT_REQUIRED"]);
    const untouched = await snap();
    assert.ok(hasText(untouched, "0 changes"));
    await toggle(untouched.view);
    const unique = await snap();
    assert.ok(unique.nodes.some(node => node.name === "Entry code" && node.grantMatch));
    await call("fill", fill(unique.view));
    await waitUntil(() => fixture.confirmations() === before + 1, 3000, 25, "The text grant never reached its field");
    const filled = await snap();
    assert.ok(!client.leaked, "The unique text field disclosed a synthetic value");
    await toggle(filled.view);
    const after = await call("snapshot", { tab, values: true, save: { op: nextOp(), path: "fields.json" } });
    assert.ok(["Entry code", "Second code"].every(name => after.nodes.some(node => node.name === name)));
    assert.ok(after.nodes.some(node => node.name === "Public note" && node.value === "ordinary draft"));
    const saved = readFileSync(join(textRoot, after.file), "utf8");
    assert.deepEqual({ stream: client.leaked, file: saved.includes(sentinel) }, { stream: false, file: false });
  }, { root: textRoot, policy: { grants: [{ ...grant, selector: ".code", type: "text" }] }, markers: [sentinel] });

  const grants = [grant, { ...grant, alias: "expired", expires: 1 },
    { ...grant, alias: "elsewhere", origins: [fixture.crossSiteBaseUrl] },
    { ...grant, alias: "wrong-action", action: origin + "/unexpected" }];
  const fieldRoot = makeAsideHome(scratch, "field-root");
  await run("isolated-sensitive-input", async ({ open, call, client, task }) => {
    const { tab } = await open("/grant?token=" + queryMarker + "#" + queryMarker);
    const snap = () => call("snapshot", { tab, values: true });
    const before = fixture.confirmations();
    const field = (alias, selector = "#secret") => ({
      target: { by: "selector", value: selector }, value: { kind: "grant", alias },
    });
    for (const input of [
      field("test", "#other"), field("expired"), field("elsewhere"), field("wrong-action"), field("unknown"),
      { ...field("test"), value: { kind: "text", text: "plain" } },
    ]) {
      await client.callToolError("fill", { op: nextOp(), view: (await snap()).view, fields: [input] }, ["DENIED", "GRANT_REQUIRED"]);
    }
    const ready = await snap();
    assert.ok(hasText(ready, "0 changes"), "A rejected attempt wrote to a field");
    assert.ok(ready.nodes.some(node => node.grantMatch && node.name === "Test field"));
    const op = nextOp();
    const filled = await call("fill", { op, view: ready.view, fields: [field("test")] });
    assert.equal(filled.completed, 1);
    await waitUntil(() => fixture.confirmations() === before + 1, 3000, 25, "The synthetic value never reached the intended form");
    await client.callToolError("fill", { op: nextOp(), view: (await snap()).view, fields: [field("test")] }, ["DENIED", "GRANT_REQUIRED"]);
    await call("receipt", { scope: task, op });
    await call("status", { task });
    for (const kind of ["network", "console"]) {
      const hidden = await client.callToolError("trace", { tab, query: { kind } }, "DENIED");
      assert.equal(hidden.effect, "none");
    }
    assert.equal(fixture.confirmations(), before + 1);
    assert.ok(hasText(await snap(), "1 changes"), "Input was replayed");
    await call("pointer", { op: nextOp(), view: (await snap()).view,
      at: { by: "selector", value: "#route" }, gesture: { kind: "click" } });
    assert.ok(hasText(await snap(), "Next section"));
    await checkProtected(client, tab, fieldRoot);
  }, { root: fieldRoot, policy: { grants, runLocal: true }, markers: [sentinel, queryMarker] });
  return passed;
}
