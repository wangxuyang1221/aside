import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { foregroundApp } from "./attached.mjs";
import { driver } from "./parity.mjs";

const corners = ["#e02020", "#20d040", "#2040e0", "#f0d020"];
const marks = corners.map((color, i) =>
  `<i style="background:${color};${i < 2 ? "top" : "bottom"}:0;${i % 2 ? "right" : "left"}:0"></i>`).join("");
const scene = `<!doctype html><style>
  body { margin:0; height:3200px; background:repeating-linear-gradient(37deg,#111 0 43px,#ddd 43px 97px) }
  ::-webkit-scrollbar { display:none }
  i { position:fixed; width:32px; height:32px }
  section { position:absolute; right:0; top:1300px; width:200px; height:100px; background:#20c0d0; outline:6px solid black }
  section i { position:absolute }
  #far { top:2800px; background:#d020c0 }
</style>${marks}<section id="near">${marks}</section><section id="far">${marks}</section>`;

async function metrics(page) {
  return page.evaluate(() => {
    const { x, y, width, height } = document.querySelector("#near").getBoundingClientRect();
    return { css: [innerWidth, innerHeight], dpr: devicePixelRatio, scrollY, box: [x, y, width, height],
      device: [visualViewport.width, visualViewport.height].map(v => Math.round(v * devicePixelRatio)) };
  });
}

async function inspect(page, bytes, format, size, center) {
  const signature = { png: "89504e47", jpeg: "ffd8", webp: "52494646" }[format];
  assert.equal(bytes.subarray(0, signature.length / 2).toString("hex"), signature);
  if (format === "webp") assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
  const { dimensions, samples } = await page.evaluate(async data => {
    const bitmap = await createImageBitmap(await (await fetch(data)).blob());
    const { width: w, height: h } = bitmap;
    const ctx = new OffscreenCanvas(w, h).getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const points = [[4, 4], [w - 5, 4], [4, h - 5], [w - 5, h - 5], [w / 2, h / 2]];
    return { dimensions: [w, h], samples: points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]) };
  }, `data:image/${format};base64,${bytes.toString("base64")}`);
  console.log("  image", dimensions.join("x"), JSON.stringify(samples));
  assert.deepEqual(dimensions, size);
  for (const [i, hex] of (center ? [...corners, center] : corners).entries()) {
    const expected = [...Buffer.from(hex.slice(1), "hex"), 255];
    assert.ok(expected.every((v, c) => Math.abs(samples[i][c] - v) < 24), `Sample ${i}: expected ${hex}, got ${samples[i]}`);
  }
}

export async function runScreenshots(h) {
  const { tracker, fixture, scratch, waitUntil, sleep } = h;
  assert.equal(process.platform, "darwin", "Window capture requires macOS");
  const binary = join(scratch, "observe");
  execFileSync("swiftc", ["-O", "-parse-as-library", "-module-cache-path", join(scratch, "modules"),
    fileURLToPath(new URL("./window.swift", import.meta.url)), "-o", binary], { timeout: 120_000 });
  const proof = mkdtempSync("/tmp/aside-screenshots-");
  console.log("  evidence=" + proof);
  const client = new h.McpClient(scratch, tracker, undefined, { cwd: scratch, root: scratch });
  await client.initialize();
  const { raw, call } = driver(client, scratch);
  const userDataDir = join(scratch, "chrome");
  const { pairingCode } = h.setupProfile(userDataDir, scratch);
  const { context, deskTabId, deskWindowId, browser, extId, sw } = await h.launchProfile(tracker, fixture,
    { userDataDir, asideHome: scratch, headed: true, viewport: null });
  await h.pairViaPopup(context, extId, pairingCode, client, deskTabId, sw);
  const page = context.pages().find(p => p.url() === fixture.baseUrl + "/desk");
  await page.setContent(scene);
  await call("browser_snapshot");
  const cdp = await context.newCDPSession(page);
  await sw.evaluate(id => chrome.windows.update(id, { focused: true, left: 0, top: 32, width: 1200, height: 960 }), deskWindowId);
  await sleep(800);
  const capture = spawn(binary, [String(browser.pid)], { cwd: proof, stdio: ["ignore", "pipe", "inherit"] });
  tracker.trackPid(capture.pid);
  console.log(`  chrome=${browser.pid} capture=${capture.pid} mcp=${client.pid}`);
  const exit = new Promise(done => capture.once("exit", done));
  const frames = [];
  createInterface({ input: capture.stdout }).on("line", line => {
    appendFileSync(join(proof, "frames.txt"), line + "\n");
    frames.push(line.split(" ").map(Number));
  });
  const failures = [];
  let captureExitCode;
  try {
    await waitUntil(() => frames.length, 8000, 100, "No window frames. Check Screen Recording permission");
    foregroundApp(browser.pid, true);
    await waitUntil(() => foregroundApp(browser.pid, false), 5000, 100, "Test Chrome is not in front");
    for (const zoom of [1, 1.1]) {
      await sw.evaluate(([id, z]) => chrome.tabs.setZoom(id, z), [deskTabId, zoom]);
      await page.evaluate(() => scrollTo(0, 1000));
      await sleep(1400);
      const m = await metrics(page);
      console.log("  zoom", zoom, JSON.stringify(m));
      assert.ok(Math.abs(m.dpr - 2 * zoom) < 0.01, "Expected native Retina density at the requested zoom");
      assert.ok(m.scrollY > 900 && m.box[1] > 0 && m.box[1] + m.box[3] < m.css[1]);
      assert.ok(Math.abs(m.box[0] + m.box[2] - m.css[0]) < 1, "Target must touch the right edge");
      const trial = async (name, action, positive = false) => {
        const start = Date.now();
        const result = await action();
        const end = Date.now();
        await sleep(260);
        const samples = frames.filter(([t]) => t >= start - 8 && t <= end + 150);
        const peak = Math.max(...samples.map(([, delta]) => delta));
        const row = { zoom, name, start, end, frames: samples.length, peak };
        console.log("  trial", JSON.stringify(row));
        appendFileSync(join(proof, "trials.jsonl"), JSON.stringify(row) + "\n");
        assert.ok(samples.length && frames.at(-1)[0] >= end + 100, "Missing live window samples");
        if ((peak > 7) !== positive) failures.push(`${zoom} ${name} delta=${peak.toFixed(1)}%`);
        return result;
      };
      await trial("legacy-clip", () => cdp.send("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: false,
        clip: { x: 0, y: m.scrollY, width: m.css[0], height: m.css[1], scale: 1 / m.dpr },
      }), true);
      await trial("snapshot", () => call("browser_snapshot"));
      const native = await trial("native-surface", () => cdp.send("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: false, fromSurface: true,
      }));
      const surface = Buffer.from(native.data, "base64");
      writeFileSync(join(proof, `${zoom}-native.png`), surface);
      assert.deepEqual([surface.readUInt32BE(16), surface.readUInt32BE(20)], m.device, "Unexpected native surface size");
      const shot = async (name, args, script) => {
        const element = !!args.target;
        const format = args.type ?? "png";
        const file = join(proof, `${zoom}-${name}.${format}`);
        let bytes;
        if (script) {
          const options = { path: join(scratch, name + ".png") };
          if (args.scale) options.scale = args.scale;
          const code = `async page => (await ${script}.screenshot(${JSON.stringify(options)})).length`;
          const text = await trial(name, () => call("browser_run_code_unsafe", { code }));
          bytes = readFileSync(options.path);
          assert.ok(text.includes("### Result\n" + bytes.length));
        } else {
          const { text, content } = await trial(name, () => raw("browser_take_screenshot", args));
          const image = content.find(block => block.type === "image");
          const link = /\[Screenshot[^\]]*\]\(([^)]+)\)/.exec(text);
          assert.ok(link, "Missing screenshot link");
          bytes = readFileSync(resolve(scratch, link[1]));
          if (args.filename) {
            assert.equal(image, undefined);
            assert.equal(resolve(scratch, link[1]), join(scratch, args.filename));
          } else {
            assert.equal(image?.mimeType, "image/" + format);
            assert.ok(bytes.equals(Buffer.from(image.data, "base64")), "Linked file and inline image differ");
          }
        }
        writeFileSync(file, bytes);
        const scale = args.scale ?? (script ? "device" : "css");
        // Playwright encloses fractional document bounds in integer CSS pixels before scaling.
        const size = element ? m.box.slice(2).map((extent, i) => {
          const origin = m.box[i] + (i ? m.scrollY : 0);
          const pixels = Math.ceil(origin + extent - 0.001) - Math.floor(origin + 0.001);
          return Math.round(pixels * (scale === "device" ? m.dpr : 1));
        }) : m[scale];
        try {
          await inspect(page, bytes, format, size, element && "#20c0d0");
        } catch (error) {
          failures.push(`${zoom} ${name} ${error.message}`);
        }
        assert.deepEqual(await metrics(page), m, "Screenshot disturbed the page");
      };
      const target = { target: "#near", element: "Visible tile" };
      await shot("default", {});
      await shot("device", { type: "jpeg", scale: "device", filename: "viewport.jpg" });
      await shot("element", { ...target, type: "webp" });
      await shot("element-device", { ...target, scale: "device" });
      await shot("page", {}, "page");
      await shot("locator", { ...target, scale: "css" }, "page.locator('#near')");
      await shot("handle", target, "(await page.$('#near'))");
      // A desktop-independent stream follows this window even if the user switches apps.
      const tab = await sw.evaluate(id => chrome.tabs.get(id), deskTabId);
      assert.ok(tab.active && tab.windowId === deskWindowId && await page.evaluate(() => !document.hidden),
        "The test page is no longer visible in the captured window");
      console.log(`  selected=${tab.id} frontmost=${foregroundApp(browser.pid, false)}`);
    }
  } finally {
    writeFileSync(join(proof, "stop"), "");
    captureExitCode = await Promise.race([exit, sleep(3000)]);
  }
  assert.equal(captureExitCode, 0, "Window capture failed");
  // Native fallback paths may scroll or resize the page. Check them outside the visual trials.
  await sw.evaluate(id => chrome.tabs.setZoom(id, 1), deskTabId);
  await waitUntil(async () => (await metrics(page)).dpr === 2, 3000, 100, "Could not reset zoom");
  assert.ok(await page.locator("#far").evaluate(el => el.getBoundingClientRect().top > innerHeight));
  await call("browser_take_screenshot", { target: "#far", element: "Offscreen tile", filename: "far.png" });
  await inspect(page, readFileSync(join(scratch, "far.png")), "png", [200, 100], "#d020c0");
  const clip = { x: 10, y: 10, width: 80, height: 60 };
  const options = { path: join(scratch, "clip.png"), scale: "css", clip };
  await call("browser_run_code_unsafe", { code: `async page => (await page.screenshot(${JSON.stringify(options)})).length` });
  const clipped = readFileSync(options.path);
  assert.deepEqual([clipped.readUInt32BE(16), clipped.readUInt32BE(20)], [80, 60]);
  await call("browser_close");
  assert.equal(failures.length, 0, failures.join("\n"));
}
