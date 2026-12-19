import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

import { contractVersion } from "./matrix.mjs";

console.log("package-platform");
assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
console.log("package-inventory");
assert.equal(JSON.parse(readFileSync("package.json")).version, contractVersion);
const { verifyResponseChecks } = await import("../contract.mjs");
verifyResponseChecks();
for (const entry of readdirSync(".", { recursive: true, withFileTypes: true })) {
  assert.ok(entry.isDirectory() || entry.isFile(), "Nonportable package entry");
}
for (const file of ["dist/cli.js", "extension/manifest.json", "node_modules/playwright-core/package.json"]) {
  assert.ok(existsSync(file), "Missing " + file);
}
assert.ok(!existsSync("node_modules/@playwright/mcp"));
for (const binary of ["aside-win.node", "aside-host.exe"]) {
  console.log(binary.endsWith(".node") ? "package-addon-pe" : "package-host-pe");
  const bytes = readFileSync(join("dist", binary));
  assert.equal(bytes.readUInt16LE(0), 0x5a4d);
  const start = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt32LE(start), 0x4550);
  assert.equal(bytes.readUInt16LE(start + 4), 0x8664);
}
console.log("package-addon");
const fromPackage = createRequire(resolve("package.json"));
assert.equal(fromPackage("./dist/aside-win.node").version(), 1);
console.log("package-host");
const rejected = spawnSync(resolve("dist/aside-host.exe"), ["invalid-origin"], { timeout: 5000 });
assert.ok(!rejected.error && rejected.status > 0 && rejected.stdout.length === 0, "Unexpected host startup");

console.log("package-sharp");
const sharp = fromPackage("sharp");
const create = { width: 20, height: 12, channels: 3, background: "#000" };
for (const format of ["png", "jpeg", "webp"]) {
  console.log("package-" + format);
  const bytes = await sharp({ create }).composite([{
    input: { create: { ...create, width: 8, background: "#fff" } }, left: 0, top: 0,
  }]).toFormat(format).toBuffer();
  const decoded = sharp(bytes);
  assert.equal((await decoded.metadata()).format, format);
  const pixels = await decoded.raw().toBuffer();
  assert.ok(pixels[0] > 220 && pixels[19 * 3] < 35, "Invalid ruler pixels");
}
