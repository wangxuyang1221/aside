import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const matrix = JSON.parse(readFileSync(new URL("../features/windows-matrix.json", import.meta.url)));
const expected = ["P", "A", "R"].flatMap((prefix, i) =>
  Array.from({ length: [25, 22, 8][i] }, (_, n) => prefix + String(n + 1).padStart(i === 2 ? 1 : 2, "0")));

export function validate(plan) {
  assert.deepEqual(plan.platforms, ["windows", "macos"]);
  assert.deepEqual(plan.rows.map(row => row.id), expected);
  assert.deepEqual(plan.suites.map(s => s.args.join(" ")),
    ["--doctor --all", "--all", "--parity", "--journeys", "--rollout", "--benchmark"]);
  assert.deepEqual(plan.suites.filter(s => s.candidate).map(s => [s.mode, s.candidate]),
    [["rollout", "macos"], ["benchmark", "macos"]]);
  const names = plan.suites.flatMap(s => s.cases);
  assert.equal(names.length, new Set(names).size);
  for (const row of plan.rows) {
    assert.ok(row.promise && row.verdict && row.observe && row.cases.length > 0, row.id);
    for (const name of row.cases) assert.ok(names.includes(name), row.id + " has an unknown case");
  }
  for (const name of names) assert.ok(plan.rows.some(row => row.cases.includes(name)), "Unmapped case " + name);
  for (const group of plan.lab) {
    assert.ok(expected.includes(group.id) && plan.platforms.includes(group.platform));
    assert.ok(["stable", "cft"].includes(group.browser) && ["preview", "supported"].includes(group.tier));
    assert.ok(group.procedure && group.variants.length);
  }
}

validate(matrix);

export function suitesFor(platform, candidate) {
  return matrix.suites.filter(s => !s.candidate || (candidate && s.candidate === platform));
}

export function labRequirements(tier) {
  assert.ok(["preview", "supported"].includes(tier));
  return matrix.lab.filter(group => tier === "supported" || group.tier === "preview")
    .flatMap(({ variants, id, platform, browser }) => variants.map(variant => ({ platform, browser, id, variant })));
}

export function parseSuite(suite, output, exitCode) {
  const doctor = suite.mode === "doctor";
  const lines = output.split(/\r?\n/);
  const cases = [];
  const failures = [];
  const errors = [];
  // Never include free-form stderr, paths, arguments, page content or MCP replies.
  const categories = [
    ["candidate", /Missing control candidate/],
    ["timeout", /timed? ?out/i],
    ["state-permissions", /private user-owned|private state|state permissions|parent ACL|untrusted parent|replace the state directory/i],
    ["filesystem", /\b(?:NTFS|ReFS|EACCES|EPERM|ENAMETOOLONG|ENOSPC)\b/i],
    ["registration", /registration|uninstall|setup failed/i],
    ["observer", /observer|observation/i],
    ["discovery", /discovery|catalog/i],
    ["pairing", /pairing|native host/i],
    ["target-closed", /TARGET_CLOSED/],
  ];
  const category = text => categories.find(([, regex]) => regex.test(text))?.[0];
  for (const line of lines) {
    const success = line.match(doctor ? /^ok (stdio): v4 discovery pid=\d+$/ : /^ok ([\w-]+) \((\d+)ms\)/);
    if (success && suite.cases.includes(success[1])) cases.push(success[1]);
    const failure = line.match(/^FAIL ([\w-]+)/);
    if (failure) {
      failures.push(suite.cases.includes(failure[1]) ? failure[1] : "harness");
      errors.push(category(line.slice(failure[0].length)) || "assertion");
    }
  }
  const port = output.match(/^fixture pid=\d+ loopback port=(\d+)$/m)?.[1];
  const portsReleased = doctor || Boolean(port && lines.includes("fixture released port=" + port));
  const clean = doctor ? lines.includes("doctor cleanup lingering=0") :
    lines.some(line => /^cleanup ok \(tracked_pids=\d+, lingering=0\)/.test(line));
  const race = suite.mode !== "all" || lines.some(line =>
    /^ok isolated-race-replay .*schedules=100 observed_clicks=100/.test(line));
  const complete = cases.length === suite.cases.length && suite.cases.every(name => cases.includes(name));
  const passed = exitCode === 0 && clean && complete && portsReleased && race && !failures.length;
  if (!passed && !errors.length) {
    errors.push(category(lines.filter(line => !line.startsWith("ok ")).join("\n")) ||
      (!complete ? "incomplete" : !clean || !portsReleased ? "cleanup" : !race ? "schedules" : "exit"));
  }
  return { mode: suite.mode, exitCode, cases, failures, errors, portsReleased, lingering: clean ? 0 : null,
    failedSeed: Number(output.match(/ASIDE_RACE_SEED=(\d{1,3})\b/)?.[1]) || null,
    schedules: suite.mode === "all" && race ? 100 : null, result: passed ? "pass" : "fail" };
}
