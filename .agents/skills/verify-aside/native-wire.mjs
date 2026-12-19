import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { observeChild, windows } from "./windows.mjs";

function frame(packet, newline = false) {
  let body = JSON.stringify(packet);
  if (newline) body += " ".repeat((266 - Buffer.byteLength(body) % 256) % 256);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(Buffer.byteLength(body));
  return Buffer.concat([head, Buffer.from(body)]);
}

function fragmented(packet) {
  const body = Buffer.from(JSON.stringify(packet));
  const frames = [];
  const chunkId = randomUUID();
  for (let offset = 0; offset < body.length; offset += 524288) {
    frames.push(frame({ chunkId, offset, total: body.length, part: body.subarray(offset, offset + 524288).toString("base64") }));
  }
  return frames;
}

// Observe the registered executable before Chrome opens its own channel.
// The synthetic hello never accepts an invitation or claims a tab.
export async function checkWire({ path, allowed_origins: [origin] }, code, tracker, waitUntil, version) {
  assert.ok(Number.isInteger(version) && version > 3);
  const profile = randomBytes(16).toString("hex");
  const hello = { control: "hello", profile, epoch: randomUUID(), version };
  const old = frame({ ...hello, version: 3 }, true);
  assert.equal(old[0], 10);
  const runs = [
    { input: old, expected: "upgrade" },
    { input: Buffer.concat([...fragmented({ ...hello, padding: "字".repeat(400000) }),
      frame({ control: "pair", code: "invalid" }, true)]), expected: "invite" },
  ];
  for (const [i, { input, expected }] of runs.entries()) {
    const args = [origin];
    if (windows) args.push("--parent-window=" + (i ? 1234 : 0));
    const child = spawn(path, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    tracker.trackPid(child.pid);
    const exit = once(child, "close");
    let error;
    child.stdin.on("error", cause => { error = cause; });
    let output = Buffer.alloc(0);
    child.stdout.on("data", part => { output = Buffer.concat([output, part]); });
    const controls = [];
    const consume = () => {
      if (error) throw error;
      while (output.length >= 4) {
        const size = output.readUInt32LE(0);
        assert.ok(size > 0 && size <= 1048576, "Invalid native frame length");
        if (output.length < size + 4) break;
        const message = JSON.parse(output.subarray(4, 4 + size).toString("utf8"));
        output = output.subarray(4 + size);
        if (message.control === "invite") assert.ok(message.code === code, "Invitation mismatch");
        controls.push(message.control);
      }
      return controls.length >= i + 1;
    };
    try {
      if (windows) observeChild(child.pid);
      for (const part of [input.subarray(0, 1), input.subarray(1, 3), input.subarray(3)]) {
        if (!child.stdin.write(part)) await once(child.stdin, "drain", { signal: AbortSignal.timeout(5000) });
      }
      await waitUntil(consume, 5000, 20, "Missing native response");
      child.stdin.end();
      await waitUntil(() => child.exitCode !== null, 5000, 25, "Native host ignored EOF");
      assert.equal((await exit)[0], 0);
      consume();
      assert.deepEqual(controls, Array(i + 1).fill(expected));
      assert.equal(output.length, 0, "Trailing native stdout");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }
  const rejected = windows ? [["invalid"], [origin, "--parent-window=-1"], [origin, "extra"]] : [["invalid"]];
  for (const args of rejected) {
    const res = spawnSync(path, args, { windowsHide: true, input: old, timeout: 5000 });
    assert.ok(!res.error && res.status > 0 && res.stdout.length === 0, "Native launcher accepted invalid arguments");
  }
  console.log("  native wire: newline header, chunked UTF-8, coalesced packets, v3 refusal, EOF");
}
