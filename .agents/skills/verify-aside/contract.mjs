import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv/dist/2020.js";
import { tools, wire, settings, instructions, discover, brief, optional, catalog as rows } from "./oracle/source.mjs";
import { policy } from "./oracle/invariants.mjs";
import { postconditions } from "./oracle/postconditions.mjs";
import { reviewResponse } from "./oracle/lifecycle.mjs";

const { aside, playwright } = JSON.parse(readFileSync(new URL("./contracts.json", import.meta.url)));
const ajv = new Ajv({ strict: false, ownProperties: true });
const inputs = new Map(), outputs = new Map();
export const validSettings = ajv.compile(settings);
export const packages = optional.join(",");
export function catalog(config = {}, grants = {}) {
  assert.equal(createHash("sha256").update(JSON.stringify({ tools, wire, settings, instructions })).digest("hex"),
    aside.sha256, "Frozen Aside contract changed");
  assert.equal(tools.length, 48);
  for (const [pack, expected] of Object.entries(aside.packages))
    assert.deepEqual(rows.filter(r => r.pack === pack).map(r => r.tool.name), expected);
  for (const t of tools) {
    if (inputs.has(t.name)) continue;
    inputs.set(t.name, ajv.compile(t.inputSchema));
    outputs.set(t.name, ajv.compile(t.outputSchema));
  }
  return { instructions, tools: discover(config, grants).map(brief) };
}

export async function checkDiscovery(client, init, config, grants) {
  const expected = catalog(config, grants);
  assert.ok(aside.versions.includes(init.protocolVersion));
  const listed = await client.listTools();
  assert.equal(listed.length, expected.tools.length,
    `Aside ${aside.version} discovery expected ${expected.tools.length} tools, received ${listed.length}`);
  assert.equal(init.instructions, instructions);
  const legacy = ({ name, description, inputSchema }) => ({ name, description, inputSchema });
  assert.deepEqual(listed, init.protocolVersion === "2024-11-05" ? expected.tools.map(legacy) : expected.tools);
}

export function checkResponse(name, args, result, version) {
  if (!inputs.size) catalog();
  assert.ok(aside.versions.includes(version));
  const valid = outputs.get(name);
  assert.ok(valid, "Unknown tool " + name);
  const [first, ...blocks] = result.content;
  assert.equal(first.type, "text");
  const body = JSON.parse(first.text);
  assert.equal(first.text, JSON.stringify(body), "Expected compact JSON");
  if (version === "2024-11-05") assert.equal(result.structuredContent, undefined);
  else assert.deepEqual(result.structuredContent, body, name + " text and structuredContent differ");
  if (!valid(body)) assert.fail(name + " output: " + ajv.errorsText(valid.errors));
  assert.equal(result.isError ?? false, !body.ok, name + " error signals disagree");
  try {
    policy(name, args, inputs);
  } catch (error) {
    assert.equal(body.ok, false, name + " accepted " + error.message);
    assert.equal(body.effect, "none");
    assert.equal(body.code, error.message);
    assert.ok(!body.receipt && !body.batch && !blocks.length);
    return;
  }
  postconditions(name, args, body);
  reviewResponse(name, args, body);
  if (version !== "2024-11-05" && ["export_file", "download"].includes(name) && body.ok && body.artifact?.uri) {
    assert.equal(blocks.length, 1);
    const [block] = blocks;
    assert.equal(block.type, "resource_link");
    assert.equal(block.uri, body.artifact.uri);
    assert.ok(typeof block.name === "string" && block.name.trim().length > 0);
    for (const [field, value] of Object.entries(block)) {
      if (["type", "uri", "name"].includes(field)) continue;
      assert.ok(["mimeType", "description", "title"].includes(field), "Unexpected resource link field");
      assert.ok(typeof value === "string" && value.trim().length > 0, "Invalid resource link " + field);
    }
  } else if (!body.ok || name !== "screenshot" || args.inline === false) assert.equal(blocks.length, 0);
  else {
    if (args.inline) assert.equal(blocks.length, 1);
    assert.ok(blocks.length <= 1 && body.width && body.height);
    for (const block of blocks) {
      assert.equal(block.type, "image");
      assert.equal(block.mimeType, body.artifact.mime);
      assert.equal(Buffer.from(block.data, "base64").length, body.artifact.bytes);
    }
  }
}

export function verifyResponseChecks() {
  assert.equal(catalog().tools.length, 31);
  assert.equal(catalog({ preset: "minimal" }).tools.length, 18);
  assert.equal(catalog({ enable: optional }).tools.length, 45);
  const fault = { ok: false, code: "INVALID_ARGUMENT", stage: "validate", effect: "none", next: "fix" };
  const reply = (data, isError = true) => ({
    structuredContent: data, isError, content: [{ type: "text", text: JSON.stringify(data) }],
  });
  const check = result => checkResponse("tabs", {}, result, aside.versions[0]);
  check(reply(fault));
  for (const bad of [reply({ ok: true, tabs: [] }, false), reply({ ...fault, tabs: [] }), reply(fault, false),
    { ...reply(fault), structuredContent: undefined }, { ...reply(fault), structuredContent: {} },
    { ...reply(fault), content: [{ type: "text", text: "{" }] }]) assert.throws(() => check(bad));
  for (const key of Object.keys(fault)) {
    const incomplete = { ...fault };
    delete incomplete[key];
    assert.throws(() => check(reply(incomplete)));
  }
  for (const { tool, example } of rows) policy(tool.name, example, inputs);
}

export async function rejectLegacy(client, name, args) {
  const reply = await client.request("tools/call", { name, arguments: args });
  if (reply.error) assert.ok([-32601, -32602].includes(reply.error.code));
  else {
    assert.equal(reply.result.isError, true);
    assert.ok(["UPGRADE_REQUIRED", "UNKNOWN_TOOL", "TOOL_NOT_FOUND", "DENIED", "UNSUPPORTED", "INVALID_ARGUMENT"]
      .includes(JSON.parse(reply.result.content[0].text).code));
  }
}

export async function verifyStdio({ McpClient, tracker, home, listDescendantProcesses, isBrowserProcess }) {
  const file = join(home, "settings.json");
  const config = { version: 6, enable: optional, waitMs: 4321 };
  assert.ok(validSettings(config));
  writeFileSync(file, JSON.stringify(config));
  const plans = [
    ...aside.versions.map(version => ({ version })),
    { policy: { runLocal: true } },
    { env: { ASIDE_PRESET: "minimal" }, config: { preset: "minimal" } },
    { env: { ASIDE_ENABLE: packages }, config },
    { env: { ASIDE_SETTINGS: file }, config },
    { env: { ASIDE_TRUSTED_HOST: "1" }, grants: { dedicatedHost: true }, policy: { runLocal: true } },
  ];
  for (const { version = aside.versions[0], env, config, grants, policy } of plans) {
    const client = new McpClient(home, tracker, undefined, { env, policy });
    try {
      const init = await client.initialize(version);
      assert.equal(init.protocolVersion, version);
      await checkDiscovery(client, init, config, grants);
      const names = catalog(config, grants).tools.map(t => t.name);
      for (const name of tools.map(t => t.name).filter(name => !names.includes(name)))
        await rejectLegacy(client, name, rows.find(r => r.tool.name === name).example);
      if (!env && !policy) {
        for (const name of new Set([...aside.retired, ...Object.keys(playwright)])) await rejectLegacy(client, name, {});
        for (const name of names) await client.callToolError(name, { v: 3 }, "INVALID_ARGUMENT");
      }
      if (env?.ASIDE_SETTINGS) assert.equal((await client.callToolOk("config")).settings.waitMs, 4321);
      assert.deepEqual((await client.callToolOk("status")).tasks, []);
      const children = listDescendantProcesses(client.pid);
      assert.ok(!children.some(isBrowserProcess), "Discovery started a browser");
      if (process.platform === "win32") assert.deepEqual(children, []);
    } finally { await client.close(); }
  }
}
