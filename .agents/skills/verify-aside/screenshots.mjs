import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { foreground, observeChild, windows, within } from "./windows.mjs";
import { foregroundApp } from "./attached.mjs";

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
  assert.ok(windows || process.platform === "darwin", "Unsupported capture platform");
  const binary = join(scratch, windows ? "observe.exe" : "observe");
  if (windows) {
    execFileSync("cl.exe", ["/nologo", "/std:c++20", "/EHsc", "/O2", "/Fe:" + binary,
      fileURLToPath(new URL("./window.cpp", import.meta.url)), "windowsapp.lib", "d3d11.lib", "user32.lib"],
      { cwd: scratch, timeout: 120000, windowsHide: true, stdio: "inherit" });
  } else execFileSync("swiftc", ["-O", "-parse-as-library", "-module-cache-path", join(scratch, "modules"),
    fileURLToPath(new URL("./window.swift", import.meta.url)), "-o", binary], { timeout: 120_000 });
  const proof = mkdtempSync(join(dirname(scratch), "aside-screenshots-"));
  console.log("  evidence=" + proof);
  const root = mkdtempSync(join(scratch, "exports-"));
  const client = new h.McpClient(scratch, tracker, undefined, { cwd: root, root, policy: { runLocal: true, roots: [root] } });
  await client.initialize();
  let seq = 0;
  const op = () => "screen-" + (++seq);
  const userDataDir = join(scratch, "chrome");
  const { pairingCode } = h.setupProfile(userDataDir, scratch);
  const { context, deskTabId, deskWindowId, browser, extId, sw } = await h.launchProfile(tracker, fixture,
    { userDataDir, asideHome: scratch, headed: true, viewport: null });
  await h.pairViaPopup(context, extId, pairingCode, client, deskTabId, sw);
  const page = context.pages().find(p => p.url() === fixture.baseUrl + "/desk");
  await page.setContent(scene);
  const desk = (await client.callToolOk("tabs")).tabs.find(t => t.tabId === deskTabId);
  const { tab, task } = await client.callToolOk("bind", { op: op(), source: { kind: "tab", tab: desk.tab } });
  const snapshot = () => client.callToolOk("snapshot", { tab });
  const scriptShot = async (code, name, trial) => {
    const { view } = await snapshot();
    const action = () => client.callToolOk("run_local", { op: op(), view, source: { kind: "code", code } });
    return trial ? trial(name, action) : action();
  };
  const screenshot = async args => {
    const raw = await client.callToolRaw("screenshot", { tab, op: op(), ...args });
    assert.ok(!raw.isError, "Screenshot failed: " + raw.structuredContent.code);
    const { structuredContent: shot, content } = raw;
    assert.equal(shot.tab, tab);
    const image = content.find(b => b.type === "image");
    assert.equal(image?.mimeType, "image/" + (args.format ?? "png"));
    const bytes = Buffer.from(image.data, "base64");
    if (args.file) {
      if (args.file === "auto") {
        assert.ok(shot.file && shot.file !== "auto");
      } else assert.equal(realpathSync(resolve(root, shot.file)), realpathSync(resolve(root, args.file)));
      assert.ok(bytes.equals(readFileSync(within(root, resolve(root, shot.file)))), "Exported file differs from image");
    } else assert.equal(shot.file, undefined, "Unexpected export");
    return { shot, bytes };
  };
  await snapshot();
  const cdp = await context.newCDPSession(page);
  await sw.evaluate(id => chrome.windows.update(id, { focused: true, left: 0, top: 32, width: 1200, height: 960 }), deskWindowId);
  await sleep(800);
  const window = windows ? foreground() : null;
  const scaleFactor = windows ? window.dpi / 96 : 2;
  if (windows) {
    assert.equal(window.pid, browser.pid);
    assert.ok([1, 1.25, 1.5, 2].includes(scaleFactor));
    assert.equal(Number(process.env.ASIDE_EXPECT_DPI), window.dpi, "Set ASIDE_EXPECT_DPI to the actual trial DPI");
    console.log("  desktop", JSON.stringify(window));
    // WGC emits changed frames. Keep a tiny corner ticking outside sample targets.
    await page.evaluate(() => {
      const pixel = document.createElement("div");
      pixel.style.cssText = "position:fixed;left:50%;top:0;width:2px;height:2px;pointer-events:none";
      document.body.append(pixel);
      requestAnimationFrame(function tick(t) {
        pixel.style.background = "hsl(" + Math.floor(t % 360) + " 100% 50%)";
        requestAnimationFrame(tick);
      });
    });
  }
  const capture = spawn(binary, windows ? [String(window.hwnd), String(browser.pid)] : [String(browser.pid)],
    { cwd: proof, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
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
    if (windows) observeChild(capture.pid);
    await waitUntil(() => frames.length, 8000, 100, "No window frames. Check Screen Recording permission");
    foregroundApp(browser.pid, true);
    await waitUntil(() => foregroundApp(browser.pid, false), 5000, 100, "Test Chrome is not in front");
    for (const zoom of [1, 1.1]) {
      await sw.evaluate(([id, z]) => chrome.tabs.setZoom(id, z), [deskTabId, zoom]);
      await page.evaluate(() => scrollTo(0, 1000));
      await sleep(1400);
      const m = await metrics(page);
      console.log("  zoom", zoom, JSON.stringify(m));
      assert.ok(Math.abs(m.dpr - scaleFactor * zoom) < 0.01, "Unexpected native density at the requested zoom");
      assert.ok(m.scrollY > 900 && m.box[1] > 0 && m.box[1] + m.box[3] < m.css[1]);
      assert.ok(Math.abs(m.box[0] + m.box[2] - m.css[0]) < 1, "Target must touch the right edge");
      const trial = async (name, action, positive = false) => {
        const start = Date.now();
        const result = await action();
        const end = Date.now();
        await sleep(260);
        const samples = frames.filter(([t]) => t >= start - 8 && t <= end + 150);
        const peak = Math.max(...samples.map(([, delta]) => delta));
        const times = [start - 8, ...samples.map(([t]) => t), end + 150];
        const gapMs = Math.max(...times.slice(1).map((t, i) => t - times[i]));
        const row = { zoom, name, start, end, frames: samples.length, peak, gapMs };
        if (windows) {
          assert.ok(gapMs <= 80 && samples.length >= 2, "Window sample gap");
          assert.deepEqual(foreground(), window, "Captured window changed");
          assert.ok(samples.every(([t, d, w, h, dpi], i) =>
            t >= times[i] && d >= 0 && d <= 100 && w > 0 && h > 0 && dpi === window.dpi));
          assert.ok(Math.abs(frames.at(-1)[0] - Date.now()) < 500, "Capture timeline is out of sync");
        }
        console.log("  trial", JSON.stringify(row));
        appendFileSync(join(proof, "trials.jsonl"), JSON.stringify(row) + "\n");
        assert.ok(samples.length && frames.at(-1)[0] >= end + 100, "Missing live window samples");
        if ((peak > 7) !== positive) failures.push(`${zoom} ${name} delta=${peak.toFixed(1)}%`);
        return result;
      };
      await trial("legacy-clip", () => cdp.send("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: false,
        clip: { x: 0, y: m.scrollY, width: m.css[0], height: m.css[1], scale: 1 / m.dpr },
      }), Math.abs(m.dpr - 1) > 0.001);
      if (windows && Math.abs(m.dpr - 1) <= 0.001) {
        await trial("forced-scale", () => cdp.send("Page.captureScreenshot", {
          format: "png", captureBeyondViewport: false,
          clip: { x: 0, y: m.scrollY, width: m.css[0], height: m.css[1], scale: 0.5 },
        }), true);
      }
      await trial("snapshot", snapshot);
      const native = await trial("native-surface", () => cdp.send("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: false, fromSurface: true,
      }));
      const surface = Buffer.from(native.data, "base64");
      writeFileSync(join(proof, `${zoom}-native.png`), surface);
      assert.deepEqual([surface.readUInt32BE(16), surface.readUInt32BE(20)], m.device, "Unexpected native surface size");
      const shot = async (name, args, script) => {
        const element = args.area?.kind === "element";
        const format = args.format ?? "png";
        const file = join(proof, `${zoom}-${name}.${format}`);
        let bytes, shot;
        if (script) {
          const options = { path: join(root, `${zoom}-${name}.png`) };
          if (args.scale) options.scale = args.scale;
          const code = `async page => (await ${script}.screenshot(${JSON.stringify(options)})).length`;
          const response = await scriptShot(code, name, trial);
          bytes = readFileSync(options.path);
          assert.equal(Number(response.result), bytes.length);
        } else {
          ({ shot, bytes } = await trial(name, () => screenshot(args)));
          assert.equal(shot.pointable, !element);
        }
        writeFileSync(file, bytes);
        const scale = args.scale ?? (script ? "device" : "css");
        // Playwright encloses fractional document bounds in integer CSS pixels before scaling.
        const size = element ? m.box.slice(2).map((extent, i) => {
          const origin = m.box[i] + (i ? m.scrollY : 0);
          const pixels = Math.ceil(origin + extent - 0.001) - Math.floor(origin + 0.001);
          return Math.round(pixels * (scale === "device" ? m.dpr : 1));
        }) : m[scale];
        if (shot) assert.deepEqual([shot.width, shot.height], size);
        try {
          await inspect(page, bytes, format, size, element && "#20c0d0");
        } catch (error) {
          failures.push(`${zoom} ${name} ${error.message}`);
        }
        assert.deepEqual(await metrics(page), m, "Screenshot disturbed the page");
      };
      const target = { area: { kind: "element", target: { by: "selector", value: "#near" } } };
      await shot("default", {});
      await shot("device", { format: "jpeg", scale: "device", file: zoom + "-viewport.jpg" });
      await shot("element", { ...target, format: "webp" });
      await shot("element-device", { ...target, scale: "device" });
      await shot("page", {}, "page");
      await shot("locator", { ...target, scale: "css" }, "page.locator('#near')");
      await shot("handle", target, "(await page.$('#near'))");
      const region = { x: Math.floor(m.box[0]), y: Math.floor(m.box[1]), w: 198, h: 98 };
      for (const scale of ["css", "device"]) {
        const { shot: clip, bytes } = await trial("clip-" + scale,
          () => screenshot({ area: { kind: "clip", region }, scale }));
        assert.ok(clip.pointable);
        const expected = [region.w, region.h].map(d => Math.round(d * (scale === "device" ? m.dpr : 1)));
        assert.deepEqual([clip.width, clip.height], expected);
        await inspect(page, bytes, "png", expected, "#20c0d0");
        writeFileSync(join(proof, zoom + "-clip-" + scale + ".png"), bytes);
        const x = Math.floor(clip.width / 2);
        const y = Math.floor(clip.height / 2);
        await page.evaluate(() => {
          window.__hits = [];
          addEventListener("click", e => {
            window.__hits.push({ id: e.target.id, x: e.clientX, y: e.clientY, trusted: e.isTrusted });
          }, { once: true });
        });
        const args = { view: clip.view, op: op(), at: { by: "pixel", x, y }, gesture: { kind: "click" } };
        await client.callToolOk("pointer", args);
        const hits = await page.evaluate(() => window.__hits);
        assert.equal(hits.length, 1);
        assert.ok(hits[0].trusted && hits[0].id === "near");
        assert.ok(Math.abs(hits[0].x - region.x - (x + 0.5) * region.w / clip.width) <= 1);
        assert.ok(Math.abs(hits[0].y - region.y - (y + 0.5) * region.h / clip.height) <= 1);
        assert.deepEqual(await metrics(page), m);
      }
      // A desktop-independent stream follows this window even if the user switches apps.
      const active = await sw.evaluate(id => chrome.tabs.get(id), deskTabId);
      assert.ok(active.active && active.windowId === deskWindowId && await page.evaluate(() => !document.hidden),
        "The test page is no longer visible in the captured window");
      console.log(`  selected=${active.id} frontmost=${foregroundApp(browser.pid, false)}`);
    }
  } finally {
    writeFileSync(join(proof, "stop"), "");
    captureExitCode = await Promise.race([exit, sleep(3000)]);
  }
  assert.equal(captureExitCode, 0, "Window capture failed");
  // Native fallback paths may scroll or resize the page. Check them outside the visual trials.
  await sw.evaluate(id => chrome.tabs.setZoom(id, 1), deskTabId);
  await waitUntil(async () => (await metrics(page)).dpr === scaleFactor, 3000, 100, "Could not reset zoom");
  assert.ok(await page.locator("#far").evaluate(el => el.getBoundingClientRect().top > innerHeight));
  const auto = await screenshot({ file: "auto" });
  await inspect(page, auto.bytes, "png", (await metrics(page)).css);
  const far = await screenshot({ area: { kind: "element", target: { by: "selector", value: "#far" } }, file: "far.png" });
  assert.equal(far.shot.pointable, false);
  await inspect(page, far.bytes, "png", [200, 100], "#d020c0");
  const clip = { x: 10, y: 10, width: 80, height: 60 };
  const options = { path: join(root, "clip.png"), scale: "css", clip };
  await scriptShot(`async page => (await page.screenshot(${JSON.stringify(options)})).length`);
  const clipped = readFileSync(options.path);
  assert.deepEqual([clipped.readUInt32BE(16), clipped.readUInt32BE(20)], [80, 60]);
  await client.callToolOk("end", { task, op: op(), action: { kind: "finish" } });
  assert.ok(readFileSync(join(root, "far.png")).equals(far.bytes));
  assert.ok(readFileSync(resolve(root, auto.shot.file)).equals(auto.bytes));
  await client.close();
  await context.close();
  assert.equal(failures.length, 0, failures.join("\n"));
}
