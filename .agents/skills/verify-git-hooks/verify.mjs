#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../../", import.meta.url));
const hookFiles = [".gitignore", ".githooks", "scripts/install-hooks.sh"];
const profile = "verification-fixture";
const privatePaths = [
  ["", "Users", profile, "work", "private.txt"].join("/"),
  ["", "home", profile, "work", "private.txt"].join("/"),
  ["C:", "Users", profile, "work", "private.txt"].join("\\"),
];
const token = `gh${"p_"}${randomBytes(27).toString("base64").replaceAll("+", "X").replaceAll("/", "Y")}`;
const apiKey = randomBytes(27).toString("base64url");
const keyBody = randomBytes(24).toString("base64");
const marker = `integration value: ${token}\n`;
const clean = "Use project defaults.\n";
const personalEmail = "synthetic-user@example.test";
const allProtectedValues = [token, apiKey, keyBody, profile, personalEmail];

class VerificationFailure extends Error {}

function verify(condition, message) {
  if (!condition) throw new VerificationFailure(message);
}

function invoke(command, args, { cwd, env, input }) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  verify(Number.isInteger(result.status), `${basename(command)} could not run (${result.error?.code ?? result.signal ?? "unknown error"}).`);
  const output = result.stdout + result.stderr;
  verify(!allProtectedValues.some((value) => output.includes(value)), "Command output exposed a protected fixture value.");
  return result;
}

function succeeds(result, operation) {
  verify(result.status === 0, `${operation} failed (exit ${result.status}).`);
  return result.stdout;
}

function blocked(result, operation) {
  verify(result.status !== 0, `${operation} unexpectedly succeeded.`);
}

function ref(git, name) {
  const result = git(["rev-parse", "--verify", "--quiet", name]);
  verify(result.status === 0 || result.status === 1, "Could not resolve Git ref.");
  return result.stdout.trim();
}

function exercise(scratch, env) {
  function fixture(id) {
    const directory = join(scratch, id);
    const checkout = join(directory, "checkout with spaces");
    const remote = join(directory, "local bare remote.git");
    mkdirSync(checkout, { recursive: true });
    const git = (args, options = {}) => invoke("git", args, { cwd: checkout, env, ...options });
    const remoteGit = (args) => git(["--git-dir", remote, ...args]);
    const write = (path, content) => {
      const target = join(checkout, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    };
    const stage = (...paths) => succeeds(git(["add", "--", ...paths]), "Git add");
    const commit = (message, { bypass = false, environment = env } = {}) => {
      const config = bypass ? ["-c", "core.hooksPath=/dev/null"] : [];
      return git([...config, "commit", "--quiet", "--file=-"], { input: `${message}\n`, env: environment });
    };
    succeeds(git(["init", "--quiet", "--template=", "-b", "main"]), "Git init");
    succeeds(git(["config", "user.name", "Verification User"]), "Git user name setup");
    succeeds(git(["config", "user.email", "user@example.com"]), "Git user email setup");
    mkdirSync(join(checkout, "scripts"));
    for (const file of hookFiles) cpSync(join(source, file), join(checkout, file), { recursive: true });
    succeeds(invoke("sh", ["scripts/install-hooks.sh"], { cwd: checkout, env }), "Hook installation");

    return {
      git,
      remoteGit,
      write,
      stage,
      commit,
      head: () => ref(git, "HEAD"),
      seed: () => {
        write("settings.txt", clean);
        stage(".");
        succeeds(commit("Initialize project"), "First clean commit");
        return ref(git, "HEAD");
      },
      addRemote: () => {
        succeeds(git(["init", "--quiet", "--bare", "--template=", "-b", "main", remote]), "Local bare Git init");
        succeeds(git(["remote", "add", "origin", remote]), "Local Git remote setup");
      },
    };
  }

  const cases = [
    ["install-and-publish", "A clean push includes multiple files, an empty file and a safe environment example", (repo) => {
      const example = 'API_KEY=""\n';
      repo.write("docs/notes.md", "Private fixture notes.\n");
      repo.write(".env.example", example);
      repo.write("empty file.txt", "");
      repo.write("config with spaces.txt", "Use portable defaults.\n");
      const commit = repo.seed();
      succeeds(repo.git(["check-ignore", "--quiet", "docs/notes.md"]), "Ignored local docs check");
      verify(succeeds(repo.git(["ls-tree", "--name-only", "HEAD", "docs"]), "Committed docs check") === "", "Local docs entered the first commit.");
      repo.addRemote();
      succeeds(repo.git(["push", "--quiet", "origin", "main"]), "Clean push");
      verify(ref(repo.remoteGit, "refs/heads/main") === commit, "Clean push did not update the remote ref.");
      verify(succeeds(repo.remoteGit(["show", "refs/heads/main:.env.example"]), "Published environment example check") === example, "The safe environment example was not published.");
      verify(succeeds(repo.remoteGit(["show", "refs/heads/main:empty file.txt"]), "Published empty file check") === "", "The published file is not empty.");
      succeeds(repo.remoteGit(["cat-file", "-e", "refs/heads/main:config with spaces.txt"]), "Published additional file check");
    }],
    ...[["local-docs", "docs/notes.md"], ["local-env", ".env.local"]].map(([id, path]) => {
      return [id, `A force-added ${path} file is rejected`, (repo) => {
        const before = repo.seed();
        repo.write(path, "MODE=development\n");
        succeeds(repo.git(["add", "--force", "--", path]), "Force-add private file");
        blocked(repo.commit("Update configuration"), "Commit with a force-added private file");
        verify(repo.head() === before, "Blocked commit moved HEAD.");
      }];
    }),
    ["first-commit-credential", "The first commit rejects a generic API key in a staged file", (repo) => {
      repo.write("settings.txt", `API_KEY="${apiKey}"\n`);
      repo.stage("settings.txt");
      blocked(repo.commit("Initialize settings"), "First commit with staged credential");
      verify(repo.head() === "", "Blocked first commit created a HEAD ref.");
    }],
    ["index-credential", "A clean working copy cannot hide a credential left in the index", (repo) => {
      const before = repo.seed();
      repo.write("settings.txt", marker);
      repo.stage("settings.txt");
      repo.write("settings.txt", clean);
      blocked(repo.commit("Update settings"), "Commit with indexed credential");
      verify(repo.head() === before, "Blocked commit moved HEAD.");
    }],
    ["unindexed-credential", "A credential confined to the working tree does not enter the commit", (repo) => {
      repo.seed();
      const newSettings = "Use portable defaults.\n";
      repo.write("settings.txt", newSettings);
      repo.stage("settings.txt");
      repo.write("settings.txt", marker);
      succeeds(repo.commit("Update settings"), "Commit with clean index");
      verify(succeeds(repo.git(["show", "HEAD:settings.txt"]), "Committed settings lookup") === newSettings, "Commit did not retain the clean indexed content.");
    }],
    ...privatePaths.map((path, index) => {
      const platform = ["macOS", "Linux", "Windows"][index];
      return [`private-path-${index}`, `The index rejects an absolute ${platform} user directory`, (repo) => {
        const before = repo.seed();
        repo.write("settings.txt", `Workspace directory = ${path}\n`);
        repo.stage("settings.txt");
        blocked(repo.commit("Update settings"), "Commit with indexed private directory");
        verify(repo.head() === before, "Blocked commit moved HEAD.");
      }];
    }),
    ["private-key", "Private key material is rejected under an ordinary filename", (repo) => {
      const before = repo.seed();
      const boundary = (direction) => ["-----", direction, " RSA PRIVATE ", "KEY", "-----"].join("");
      repo.write("settings.txt", [boundary("BEGIN"), keyBody, boundary("END"), ""].join("\n"));
      repo.stage("settings.txt");
      blocked(repo.commit("Update settings"), "Commit with private key material");
      verify(repo.head() === before, "Blocked commit moved HEAD.");
    }],
    ["message-credential", "Commit messages reject credentials with a clean index", (repo) => {
      const before = repo.seed();
      repo.write("update.txt", clean);
      repo.stage("update.txt");
      blocked(repo.commit(`Describe settings: ${token}`), "Commit with credential in message");
      verify(repo.head() === before, "Blocked commit message moved HEAD.");
    }],
    ["message-private-path", "Commit messages reject local user directories with a clean index", (repo) => {
      const before = repo.seed();
      repo.write("update.txt", clean);
      repo.stage("update.txt");
      blocked(repo.commit(`Describe settings: ${privatePaths[0]}`), "Commit with private directory in message");
      verify(repo.head() === before, "Blocked commit message moved HEAD.");
    }],
    ["personal-email", "A checkout with a noreply identity rejects the global personal email", (repo) => {
      const before = repo.seed();
      const noreply = "0+aside-verifier@users.noreply.github.com";
      const environment = { ...env, GIT_CONFIG_GLOBAL: join(scratch, "identity.gitconfig") };
      succeeds(repo.git(["config", "--global", "user.email", personalEmail], { env: environment }), "Isolated global email setup");
      succeeds(repo.git(["config", "user.email", noreply]), "Checkout noreply setup");
      repo.write("contact.txt", `Contact address: ${personalEmail}\n`);
      repo.stage("contact.txt");
      blocked(repo.commit("Update contacts", { environment }), "Commit with an indexed personal email");
      verify(repo.head() === before, "Commit with an indexed personal email moved HEAD.");

      repo.write("contact.txt", clean);
      repo.stage("contact.txt");
      for (const role of ["AUTHOR", "COMMITTER"]) {
        const identity = { ...environment, [`GIT_${role}_EMAIL`]: personalEmail };
        blocked(repo.commit("Update contacts", { environment: identity }), `Commit with a personal ${role.toLowerCase()} email`);
        verify(repo.head() === before, "Commit with a personal identity moved HEAD.");
      }
      succeeds(repo.commit("Update contacts", { environment }), "Commit with checkout noreply identity");
      const identities = succeeds(repo.git(["show", "--no-patch", "--format=%ae %ce", "HEAD"]), "Committed identity lookup");
      verify(identities.trim() === `${noreply} ${noreply}`, "The commit did not use the checkout noreply identity.");
    }],
    ["scanner-error", "A scanner execution failure prevents a commit", (repo) => {
      const before = repo.seed();
      const scannerBin = join(scratch, "scanner failure");
      mkdirSync(scannerBin);
      writeFileSync(join(scannerBin, "gitleaks"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      repo.write("update.txt", clean);
      repo.stage("update.txt");
      const environment = { ...env, PATH: `${scannerBin}:${env.PATH}` };
      blocked(repo.commit("Update settings", { environment }), "Commit with a broken scanner");
      verify(repo.head() === before, "Commit with a broken scanner moved HEAD.");
    }],
    ["push-existing-branch", "A prior private commit message blocks an update to an existing remote branch", (repo) => {
      const published = repo.seed();
      repo.addRemote();
      succeeds(repo.git(["push", "--quiet", "origin", "main"]), "Initial clean push");
      repo.write("update.txt", clean);
      repo.stage("update.txt");
      succeeds(repo.commit(`Describe settings: ${privatePaths[1]}`, { bypass: true }), "Fixture commit setup");
      repo.write("update.txt", "Use portable defaults.\n");
      repo.stage("update.txt");
      succeeds(repo.commit("Update settings"), "Clean tip commit");
      blocked(repo.git(["push", "--quiet", "origin", "main"]), "Push with an outgoing private commit message");
      verify(ref(repo.remoteGit, "refs/heads/main") === published, "Blocked push moved the existing remote ref.");
    }],
    ["push-new-branch", "An earlier credential blocks a new branch push after the file is removed", (repo) => {
      repo.seed();
      repo.addRemote();
      succeeds(repo.git(["push", "--quiet", "origin", "main"]), "Initial clean push");
      succeeds(repo.git(["switch", "--quiet", "-c", "review"]), "New branch setup");
      repo.write("integration.txt", marker);
      repo.stage("integration.txt");
      succeeds(repo.commit("Add integration", { bypass: true }), "Fixture commit setup");
      succeeds(repo.git(["rm", "--quiet", "integration.txt"]), "Credential file removal");
      succeeds(repo.commit("Remove integration"), "Clean tip commit");
      blocked(repo.git(["push", "--quiet", "origin", "review"]), "Push with an outgoing credential removed at the tip");
      verify(ref(repo.remoteGit, "refs/heads/review") === "", "Blocked push created a remote branch.");
    }],
    ["push-annotated-tag", "An annotated tag can be pushed after removing a credential from its message", (repo) => {
      repo.seed();
      repo.addRemote();
      succeeds(repo.git(["push", "--quiet", "origin", "main"]), "Initial clean push");
      const tag = "review-candidate";
      const tagRef = `refs/tags/${tag}`;
      succeeds(repo.git(["tag", "--annotate", "--file=-", tag], { input: marker }), "Fixture tag creation");
      blocked(repo.git(["push", "--quiet", "origin", tagRef]), "Push with a credential in the tag annotation");
      verify(ref(repo.remoteGit, tagRef) === "", "Blocked push published the tag.");
      succeeds(repo.git(["tag", "--force", "--annotate", "--file=-", tag], { input: clean }), "Clean tag creation");
      succeeds(repo.git(["push", "--quiet", "origin", tagRef]), "Clean tag push");
      verify(ref(repo.remoteGit, tagRef) === ref(repo.git, tagRef), "Clean push did not update the remote tag ref.");
    }],
  ];

  console.log("TAP version 13");
  let failures = 0;
  for (const [index, [id, title, test]] of cases.entries()) {
    try {
      test(fixture(id));
      console.log(`ok ${index + 1} - ${title}`);
    } catch (error) {
      failures += 1;
      console.log(`not ok ${index + 1} - ${title}`);
      console.log(`# ${error instanceof VerificationFailure ? error.message : "Unexpected fixture setup error."}`);
    }
  }
  console.log(`1..${cases.length}`);
  process.exitCode = failures > 0 ? 1 : 0;
}

const scratch = mkdtempSync("/tmp/aside-git-hooks-");
try {
  const home = join(scratch, "home");
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    LC_ALL: "C",
  };
  const cwd = scratch;
  verify(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--doctor"), "Usage: verify.mjs [--doctor]");
  verify(hookFiles.every((path) => existsSync(join(source, path))), "The checkout is missing Git hook installation files.");
  const gitVersion = succeeds(invoke("git", ["--version"], { cwd, env }), "Git version check");
  const gitleaksVersion = succeeds(invoke("gitleaks", ["version"], { cwd, env }), "Gitleaks version check");
  if (process.argv[2] === "--doctor") {
    console.log(gitVersion.trim());
    console.log(`Node.js ${process.version}`);
    console.log(`Gitleaks ${gitleaksVersion.trim()}`);
  } else {
    exercise(scratch, env);
  }
} catch (error) {
  console.error(error instanceof VerificationFailure ? error.message : "Unexpected verification setup error.");
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
