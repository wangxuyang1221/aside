import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

// Canonicalize object keys only. The fingerprint pins instructions and the complete
// v4 tool definitions, including ordering, annotations and nested unions.
const fingerprint = "58424c46c084bc3736ea3eb423f34e7b7aa4f52e62a981d47e1723ac6d5a126e";
let cached;
const checks = new Map();

export function catalog() {
  if (cached) return cached;
  const file = new URL("../../../dist/tools.json", import.meta.url);
  const actual = JSON.parse(readFileSync(file, "utf8"));
  const normalized = JSON.stringify(actual, (_, value) => value?.constructor === Object
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  assert.equal(createHash("sha256").update(normalized).digest("hex"), fingerprint, "v4 tool contract changed");
  const validator = new AjvJsonSchemaValidator();
  for (const tool of actual.tools) {
    checks.set(tool.name, {
      input: validator.getValidator(tool.inputSchema),
      output: validator.getValidator(tool.outputSchema),
    });
  }
  return cached = actual;
}

export function checkResponse(name, args, result, version) {
  catalog();
  if (!checks.has(name)) return;
  const { input, output } = checks.get(name);
  const payload = JSON.parse(result.content[0].text);
  assert.equal(result.content[0].text, JSON.stringify(payload), name + " must return compact JSON");
  if (version !== "2024-11-05" || result.structuredContent !== undefined)
    assert.deepEqual(result.structuredContent, payload, name + " text and structuredContent differ");
  const shape = output(payload);
  assert.ok(shape.valid, name + " output: " + shape.errorMessage);
  assert.equal(result.isError ?? false, "code" in payload, name + " error signals disagree");
  if (result.isError) {
    assert.ok(payload.code && payload.stage);
    assert.equal(result.content.length, 1, "Fault leaked extra content");
    return;
  }
  const request = input(args);
  assert.ok(request.valid, name + " accepted invalid input: " + request.errorMessage);
  const images = result.content.filter(item => item.type === "image");
  if (name === "screenshot") {
    assert.equal(images.length, 1, "Missing or duplicate screenshot");
    assert.ok(images[0].data && images[0].mimeType.startsWith("image/") && payload.width > 0 && payload.height > 0);
  }
}

// Run malformed replies through the same checks used for real stdio. This
// verifies the verifier itself and never substitutes for a server interaction.
export function verifyResponseChecks() {
  const version = "2025-11-25";
  const fault = { code: "INVALID_ARGUMENT", stage: "validate", effect: "none" };
  const reply = (data, isError = false) => ({
    structuredContent: data, isError, content: [{ type: "text", text: JSON.stringify(data) }],
  });
  const check = result => checkResponse("tabs", {}, result, version);
  check(reply(fault, true));
  assert.throws(() => check(reply({ tabs: [] })));
  assert.throws(() => check(reply({ ...fault, tabs: [] }, true)));
  assert.throws(() => check(reply(fault)));
  assert.throws(() => check({ ...reply(fault, true), structuredContent: undefined }));
  assert.throws(() => check({ ...reply(fault, true), content: [{ type: "text", text: "{" }] }));
  assert.throws(() => checkResponse("screenshot", { tab: "t", op: "s" }, reply({
    tab: "t", op: "s", document: "d", view: "v", title: "", url: "", width: 1, height: 1, pointable: true,
  }), version), /Missing or duplicate screenshot/);
}

export async function rejectLegacy(client, name, args) {
  const reply = await client.request("tools/call", { name, arguments: args });
  if (reply.error) {
    assert.ok([-32601, -32602].includes(reply.error.code), "Unexpected legacy RPC failure");
  } else {
    assert.equal(reply.result.isError, true);
    assert.equal(JSON.parse(reply.result.content[0].text).code, "UPGRADE_REQUIRED");
  }
}

export async function verifyStdio(h) {
  const { McpClient, tracker, home, listDescendantProcesses, isBrowserProcess } = h;
  const { instructions, tools } = catalog();
  const { playwright, aside } = JSON.parse(readFileSync(new URL("./contracts.json", import.meta.url)));
  const retired = new Set([...Object.keys(playwright), ...Object.keys(aside), "aside_select"]);
  assert.equal(retired.size, 41);
  assert.equal(tools.length, 20);
  assert.ok(instructions.length <= 250);
  for (const version of ["2025-11-25", "2025-06-18", "2024-11-05"]) {
    const client = new McpClient(home, tracker);
    const checkIdle = () => {
      const children = listDescendantProcesses(client.pid);
      assert.ok(!children.some(isBrowserProcess), "Discovery started a browser");
      if (process.platform === "win32") assert.deepEqual(children, [], "Discovery started a helper");
    };
    try {
      const init = await client.initialize(version);
      assert.equal(init.protocolVersion, version);
      assert.equal(init.instructions, instructions);
      const listed = await client.listTools();
      if (version === "2024-11-05") {
        const project = ({ name, description, inputSchema }) => ({ name, description, inputSchema });
        assert.deepEqual(listed.map(project), tools.map(project));
      } else assert.deepEqual(listed, tools);
      checkIdle();
      assert.equal((await client.callToolOk("status")).protocol, 4);
      const offline = await client.callToolRaw("tabs");
      if (!offline.isError) assert.equal(JSON.parse(offline.content[0].text).tabs.length, 0);
      for (const name of retired) await rejectLegacy(client, name, {});
      for (const v of [1, 2, 3]) await rejectLegacy(client, "aside_find", { v });
      await rejectLegacy(client, "aside_open", { url: h.fixture.baseUrl + "/isolated", mode: "isolated" });
      for (const { name } of tools) {
        const failure = await client.callToolError(name, { v: 3, page: "old", revision: "old" }, "INVALID_ARGUMENT");
        assert.equal(failure.effect, "none");
      }
      for (const [name, args] of [
        ["tabs", { limit: 201 }], ["tabs", { cursor: "" }], ["begin", { mode: "isolated", profile: "daily" }],
        ["bind", { source: { kind: "current", task: "T", tab: "hidden" }, op: "x" }],
        ["fill", { view: "V", fields: [], op: "x" }], ["end", { task: "T", op: "x" }],
      ]) await client.callToolError(name, args, "INVALID_ARGUMENT");
      assert.deepEqual((await client.callToolOk("status")).tasks, []);
      checkIdle();
      console.log("  protocol=%s discovery_bytes=%d retired=%d", version, Buffer.byteLength(JSON.stringify({tools: listed})), retired.size);
    } finally {
      await client.close();
    }
  }
}
