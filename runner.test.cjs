"use strict";

const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const { codexEnvironment } = require("./runner.cjs");

const runner = path.join(__dirname, "runner.cjs");
const native = String.raw`#!/usr/bin/env node
const readline = require("node:readline");
const fs = require("node:fs");
const lines = readline.createInterface({ input: process.stdin });
const reply = (message) => console.log(JSON.stringify(message));
const notify = (method, params) => reply({ method, params });
const answer = (threadId, turnId, phase, text) =>
  notify("item/completed", { threadId, turnId, item: { type: "agentMessage", phase, text } });
let initialized = false;
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const result = (value) => reply({ id, result: value });
  if (method === "initialize") result({ userAgent: "fixture" });
  if (method === "initialized") initialized = true;
  if (method === "account/read") {
    if (!initialized) process.exit(2);
    result({ requiresOpenaiAuth: true, account: process.env.FIXTURE_SIGNED_OUT ? null : { type: "chatgpt" } });
  }
  if (method === "model/list") result({ data: [{ id: "fixture", model: "fixture", isDefault: true }] });
  if (method === "thread/start") {
    if (!params.ephemeral || params.cwd !== process.cwd() || params.approvalPolicy !== "never"
        || params.sandbox !== "workspace-write" || params.model
        || params.config?.sandbox_workspace_write?.network_access !== false
        || !Array.isArray(params.config?.sandbox_workspace_write?.writable_roots)
        || params.config.sandbox_workspace_write.writable_roots.length !== 0) process.exit(2);
    result({ thread: { id: "thread", ephemeral: true } });
  }
  if (method !== "turn/start") return;
  if (params.threadId !== "thread") process.exit(2);
  const prompt = params.input[0].text;
  answer("thread", "other", "final_answer", "WRONG_TURN");
  answer("other", "current", "final_answer", "WRONG_THREAD");
  if (prompt === "early") answer("thread", "current", "final_answer", "DONE");
  result({ turn: { id: "current" } });
  if (prompt === "hang") {
    fs.writeFileSync("native.pid", String(process.pid));
    return;
  }
  if (prompt === "process-exit") process.exit(7);
  if (prompt === "too-big") {
    process.stdout.write("!".repeat(1024 * 1024 + 1) + "\n");
    return;
  }
  if (prompt === "request-approval") {
    reply({ id: "server-approval", method: "item/commandExecution/requestApproval", params: {} });
    answer("thread", "current", "final_answer", "MUST_NOT_ACCEPT");
  }
  if (prompt === "partial-only") answer("thread", "current", "partial_answer", "INCOMPLETE");
  if (prompt === "early") {
    answer("thread", "current", "commentary", "COMMENTARY");
    answer("thread", "current", "partial_answer", "PARTIAL");
  }
  notify("turn/completed", { threadId: "thread", turn: { id: "other", status: "completed" } });
  notify("turn/completed", { threadId: "thread", turn: { id: "current", status: prompt === "failed" ? "failed" : "completed" } });
});
`;

async function fixture(test, environment = {}) {
  const cwd = await mkdtemp(path.join(tmpdir(), "codex-plugin-test-"));
  test.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "codex"), native, { mode: 0o700 });
  return (prompt, args = []) => {
    const processHandle = spawn(process.execPath, [runner, ...args], {
      cwd,
      env: { PATH: cwd + path.delimiter + process.env.PATH, ...environment },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    processHandle.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    const finished = once(processHandle, "close").then(([status]) => {
      assert.equal(status, 0);
      return JSON.parse(output);
    });
    processHandle.stdin.end(JSON.stringify({ protocol_version: 1, prompt }));
    return { finished, processHandle, cwd };
  };
}

test("uses the macOS HTTP proxy and merges bypass rules when the daemon has no explicit proxy", () => {
  const environment = { PATH: "/usr/bin", no_proxy: "internal.example" };
  const settings = `<dictionary> {
  ExceptionsList : <array> {
    0 : 10.0.0.0/8
    1 : *.local
    2 : localhost
    3 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 7891
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7892
  HTTPSProxy : ::1
}`;
  const bypass = "localhost,127.0.0.1,::1,10.0.0.0/8,.local,internal.example";
  assert.deepEqual(codexEnvironment(environment, "darwin", () => settings), {
    PATH: "/usr/bin",
    HTTP_PROXY: "http://127.0.0.1:7891",
    HTTPS_PROXY: "http://[::1]:7892",
    NO_PROXY: bypass,
    no_proxy: bypass,
  });
});

test("preserves explicit or non-macOS proxy settings and ignores invalid system proxies", () => {
  const explicit = { https_proxy: "http://proxy.example:8080", no_proxy: "localhost" };
  const readUnexpectedly = () => assert.fail("unexpected macOS proxy discovery");
  assert.equal(codexEnvironment(explicit, "darwin", readUnexpectedly), explicit);
  const environment = { PATH: "/usr/bin" };
  assert.equal(codexEnvironment(environment, "linux", readUnexpectedly), environment);
  const invalid = `<dictionary> {
  HTTPEnable : 0
  HTTPPort : 7891
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : user:password@proxy.example
}`;
  assert.equal(codexEnvironment(environment, "darwin", () => invalid), environment);
  assert.equal(codexEnvironment(environment, "darwin", () => ""), environment);
});

test("uses one workspace-write ephemeral thread and prefers the associated final answer", { timeout: 5000 }, async (t) => {
  const run = await fixture(t);
  assert.deepEqual(await run("early").finished, { status: "completed", answer: "DONE" });
});

test("rejects missing answers, wrong identities, native failure and unsolicited approvals", { timeout: 5000 }, async (t) => {
  const run = await fixture(t);
  for (const [prompt, code] of [
    ["missing-answer", "invalid_result"],
    ["partial-only", "invalid_result"],
    ["process-exit", "invalid_result"],
    ["too-big", "invalid_result"],
    ["failed", "backend_failed"],
    ["request-approval", "request_rejected"],
  ]) {
    assert.deepEqual(await run(prompt).finished, { status: "failed", code }, prompt);
  }
});

test("reports absent native login and supports account and model diagnostics", { timeout: 5000 }, async (t) => {
  const run = await fixture(t, { FIXTURE_SIGNED_OUT: "1" });
  assert.deepEqual(await run("early").finished, { status: "failed", code: "authentication_required" });
  assert.deepEqual(await run("", ["--diagnose"]).finished, {
    requires_openai_auth: true, account_type: null,
    models: [{ id: "fixture", model: "fixture", is_default: true }],
  });
});

test("cancelling the runner also reaps its native App Server", { timeout: 5000 }, async (t) => {
  const run = await fixture(t);
  const { processHandle, finished, cwd } = run("hang");
  t.after(() => processHandle.kill("SIGTERM"));
  let nativePid;
  for (let i = 0; i < 100; i++) {
    nativePid = Number(await readFile(path.join(cwd, "native.pid"), "utf8").catch(() => ""));
    if (nativePid) break;
    await delay(10);
  }
  assert.ok(nativePid);
  processHandle.kill("SIGTERM");
  assert.equal((await finished).status, "failed");
  assert.throws(() => process.kill(nativePid, 0), { code: "ESRCH" });
});
