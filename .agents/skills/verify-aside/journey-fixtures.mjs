// Synthetic, loopback-only applications. Only the independent observer reads
// their event records. The MCP client has to derive its targets from the wire.
function desktop() {
  const canvas = document.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  let screen = "Home", hover, blink = false, sample = null, blocked, motion;
  const changes = [320, 1800, 80, 1020, 680];
  const names = ["Hosts", "Clusters", "Next"];
  const label = (text, x, y, color = "#fff") => {
    ctx.fillStyle = color;
    ctx.font = "bold 20px monospace";
    ctx.fillText(text, x, y);
  };
  function draw() {
    ctx.fillStyle = "#0a1620";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    label("Remote workspace", 20, 36);
    for (let i = 0; i < names.length; i++) {
      const y = 80 + 64 * i;
      ctx.fillStyle = hover === i ? "#244456" : "#1f3648";
      ctx.fillRect(18, y, 200, 48);
      label(names[i], 40, y + 32);
    }
    ctx.fillStyle = "#163447";
    ctx.fillRect(250, 60, 660, 450);
    label(screen, 280, 100);
    const row = (name, index, step) => {
      const y = 140 + step * index;
      if (y > 485) return;
      ctx.fillStyle = "#27516b";
      ctx.fillRect(267, y - 26, 600, 36);
      label(name, 282, y);
      label("Open", 765, y);
    };
    if (screen === "Hosts 4") {
      ["h-17", "h-32", "h-49", "h-51"].forEach((id, i) => row(id, i, 44));
    } else if (screen === "Clusters 1/2") {
      for (let i = 0; i < 9; i++) row("cluster-" + (i + 1), i, 42);
    } else if (screen.startsWith("Clusters 2/2")) {
      const first = screen.endsWith("end") ? 11 : 9;
      for (let i = first; i <= 15; i++) row("cluster-" + i, i - first, 64);
    } else if (screen === "Cluster details") {
      label("cluster-15", 280, 160);
      label("Zone east-4 / healthy", 280, 210);
    }
    if (blink) label("|", 880, 36);
  }
  window.actions = [];
  window.dispatches = [];
  window.wheels = [];
  window.docToken = crypto.randomUUID();
  function show(next) {
    const delay = sample === null ? changes[actions.length] : sample;
    actions.push(next);
    setTimeout(() => { screen = next; draw(); }, delay);
  }
  canvas.addEventListener("mousemove", event => {
    hover = event.clientX < 218 ? Math.floor((event.clientY - 80) / 64) : -1;
    draw();
  });
  document.addEventListener("mousedown", event => dispatches.push([event.clientX, event.clientY, event.isTrusted]), true);
  canvas.addEventListener("click", event => {
    if (!event.isTrusted) return;
    const { clientX: x, clientY: y } = event;
    if (x > 18 && x < 218) {
      if (y > 80 && y < 128) show(names[0] === "Hosts" ? "Hosts 4" : "Wrong target");
      else if (y > 144 && y < 192) show("Clusters 1/2");
      else if (y > 208 && y < 256 && screen === "Clusters 1/2") show("Clusters 2/2");
    } else if (x >= 752 && x < 840 && y > 370 && y < 404 && screen === "Clusters 2/2 end") {
      show("Cluster details");
    }
  });
  canvas.addEventListener("wheel", event => {
    wheels.push([event.clientX, event.clientY, event.deltaX, event.deltaY, event.isTrusted]);
    if (event.isTrusted && event.deltaY === 600 && event.clientX > 267 &&
        event.clientY > 140 && event.clientY < 500 && screen === "Clusters 2/2") show("Clusters 2/2 end");
  });
  window.prepare = (delay, seed) => {
    blocked?.remove();
    clearInterval(motion);
    sample = delay;
    screen = "Ready " + seed;
    names[0] = "Hosts";
    actions.length = 0;
    dispatches.length = 0;
    hover = undefined;
    draw();
  };
  window.interfere = kind => {
    if (kind === "row") names[0] = "Erase";
    if (kind === "motion") {
      motion = setInterval(() => {
        names[0] = String(Math.random()).slice(2, 11);
        draw();
      }, 17);
    }
    if (kind === "overlay") {
      blocked = document.createElement("div");
      blocked.style.cssText = "position:fixed;left:18px;top:80px;width:200px;height:48px;opacity:0";
      document.body.append(blocked);
    }
    draw();
  };
  setInterval(() => { blink = !blink; draw(); }, 137);
  draw();
}

function terminal() {
  const ctx = document.querySelector("canvas").getContext("2d");
  const receiver = document.querySelector("textarea");
  const responses = new Map([["fixture alpha", "OK 17"], ["fixture beta", "OK 83"], ["fixture gamma", "OK 29"]]);
  window.queries = [];
  window.docToken = crypto.randomUUID();
  function draw(result) {
    ctx.fillStyle = "#0b1020";
    ctx.fillRect(0, 0, 640, 420);
    ctx.font = "bold 20px monospace";
    ctx.fillStyle = "#fff";
    ctx.fillText("Console connected", 20, 40);
    ctx.fillText(result, 20, 100);
    ctx.fillText("ready " + queries.length + " >", 20, 145);
  }
  receiver.addEventListener("keydown", event => {
    if (event.key !== "Enter" || !event.isTrusted) return;
    event.preventDefault();
    const line = receiver.value;
    queries.push(line);
    receiver.value = "";
    setTimeout(() => draw(responses.get(line) || "Unknown"), 320);
  });
  document.querySelector("canvas").onclick = () => receiver.focus();
  draw("Welcome");
  receiver.focus();
}

const shell = (title, html) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0}canvas{display:block}iframe{display:block;border:0}button,input,select{height:32px}</style>${html}`;

export function journeyFixture(path, base) {
  const auth = base.replace("127.0.0.1", "localhost");
  switch (path) {
    case "/journey/h5":
      return shell("H5 workspace", `<canvas width="960" height="560"></canvas><script>(${desktop})()</script>`);
    case "/journey/neighbor":
      return shell("Resource pool", "<h1>Hosts 1</h1><p>h-404</p>");
    case "/journey/portal":
      return shell("Workspace portal", `
        <p>Optional desktop client <button id="install">Install client</button></p>
        <iframe id="workspace" title="Resources" src="/journey/workspace" width="900" height="290"></iframe>
        <iframe title="Unrelated login" src="${auth}/journey/decoy" width="900" height="74"></iframe>
        <button id="double">Open two previews</button>
        <button id="redirect">Open redirected preview</button>
        <script>
          window.installs = 0;
          window.docToken = crypto.randomUUID();
          install.onclick = () => window.installs++;
          double.onclick = () => { window.open("/journey/neighbor"); window.open("/journey/neighbor"); };
          redirect.onclick = () => window.open("/redirect-start");
        </script>`);
    case "/journey/workspace":
      return shell("Resources", `
        <table><tr tabindex="0" aria-label="Workspace A" aria-expanded="false" id="workspace"><td>Workspace A</td></tr></table>
        <div id="menu"></div>
        <script>
          workspace.onclick = () => {
            workspace.setAttribute("aria-expanded","true");
            setTimeout(() => {
              menu.innerHTML = '<button id="web">Web SSH</button>';
              web.onclick = () => setTimeout(() => {
                menu.innerHTML = '<iframe src="${auth}/journey/auth" title="Authorized form" width="890" height="210"></iframe>';
              }, 240);
            }, 320);
          };
        </script>`);
    case "/journey/decoy":
      return shell("Other account", `<form action="${auth}/journey/connect">
        <input type="password" id="access" aria-label="Other access"></form>`);
    case "/journey/auth":
      return shell("Login", `
        <form action="/journey/connect" id="login">
          <select id="protocol" aria-label="Protocol"><option>Choose</option><option value="ssh">SSH</option></select>
          <input aria-label="Account" id="account">
          <input aria-label="Access" id="access" type="password">
          <button>Connect</button>
        </form>
        <script>
          window.submits = 0;
          window.writes = 0;
          protocol.onchange = () => {
            for (const key of ["account","access"]) {
              const field = document.getElementById(key);
              field.replaceWith(field.cloneNode());
            }
          };
          login.oninput = e => { if (e.target.id === "access") window.writes++; };
          login.onsubmit = e => {
            e.preventDefault();
            window.submits++;
            if (e.isTrusted && account.value === "demo" && protocol.value === "ssh" && access.value)
              window.open("${base}/journey/console", "_blank");
          };
        </script>`);
    case "/journey/console":
      return shell("Workspace terminal", `
        <canvas width="640" height="420"></canvas>
        <textarea aria-label="Terminal" style="position:absolute;opacity:0;left:12px;top:120px;width:2px;height:3px"></textarea>
        <input aria-label="Unrelated">
        <script>(${terminal})()</script>`);
  }
}
