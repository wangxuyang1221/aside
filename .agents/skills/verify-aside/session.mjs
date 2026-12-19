import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { within } from "./windows.mjs";

export const key = () => randomUUID();
export const json = reply => reply.format === "json" ? JSON.parse(reply.result) : reply.result;

// A failed write never supplies an implicit retry. Callers must reconcile the
// operation explicitly before adopting a replacement page.
export function session(client, root) {
  const ok = client.callToolOk.bind(client);
  const error = client.callToolError.bind(client);
  const raw = async (...args) => (await client.callToolRaw(...args)).structuredContent;
  const write = (tool, args) => ok(tool, { key: key(), ...args });
  const open = args => write("open", { mode: "isolated", ...args });
  const finish = task => write("finish", { task });
  function member(lease) {
    const current = { ...lease };
    const read = (tool, args) => ok(tool, { page: current.page, ...args });
    const act = async (tool, args) => {
      const result = await write(tool, { page: current.page, ...args });
      current.page = result.page;
      return result;
    };
    const evaluate = async fn => json(await act("evaluate", { fn }));
    return { current, read, act, evaluate };
  }
  function bytes(artifact, file) {
    const data = readFileSync(within(root, join(root, file)));
    assert.equal(data.length, artifact.bytes);
    if (artifact.sha256) assert.equal(createHash("sha256").update(data).digest("hex"), artifact.sha256);
    return data;
  }
  async function publish(artifact, path) {
    const result = await write("export_file", { artifact: artifact.artifact, path });
    assert.equal(result.artifact.bytes, artifact.bytes);
    return bytes(artifact, path);
  }
  return { client, root, ok, error, raw, write, open, member, finish, bytes, publish };
}

export async function isolated(h, test, env = {}, grants = []) {
  const home = h.makeAsideHome(h.scratch, key().slice(0, 8));
  const workspace = join(home, "files");
  mkdirSync(workspace);
  const root = realpathSync(workspace);
  const client = new h.McpClient(home, h.tracker, h.cliPath, { root, cwd: root, env, policy: { roots: [root], grants } });
  try {
    await client.initialize();
    return await test(session(client, root), h);
  } finally { await client.close(); }
}
