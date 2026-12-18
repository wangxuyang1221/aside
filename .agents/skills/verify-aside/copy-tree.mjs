import assert from "node:assert/strict";
import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Avoid Node 22's recursive cpSync path conversion on Windows. Both trees
// must contain only directories and independent regular files.
export function copyTree(source, destination) {
  assert.ok(lstatSync(source).isDirectory());
  mkdirSync(destination);
  assert.ok(lstatSync(destination).isDirectory());
  const names = readdirSync(source).sort();
  for (const name of names) {
    const from = join(source, name);
    const to = join(destination, name);
    const entry = lstatSync(from);
    if (entry.isDirectory()) {
      copyTree(from, to);
    } else {
      assert.ok(entry.isFile() && entry.nlink === 1);
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      const copy = lstatSync(to);
      assert.ok(copy.isFile() && copy.nlink === 1);
      assert.ok(readFileSync(from).equals(readFileSync(to)), "Copied file differs from source");
    }
  }
  assert.deepEqual(readdirSync(destination).sort(), names);
}
