#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { isIP } = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");

const MAX_PROMPT_BYTES = 32 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_RPC_LINE_BYTES = 1024 * 1024;
const RELEASE_VERSION = "0.0.0-dev";

class DelegationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function fail(code) {
  throw new DelegationError(code);
}

function readMacProxySettings() {
  const result = spawnSync("/usr/sbin/scutil", ["--proxy"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 750,
    maxBuffer: 32 * 1024,
  });
  return result.status === 0 ? result.stdout : "";
}

function codexEnvironment(environment, platform, readProxySettings) {
  const proxyNames = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  if (platform !== "darwin" || proxyNames.some((name) => environment[name]?.trim())) {
    return environment;
  }

  const output = readProxySettings();
  const settings = Object.fromEntries(
    Array.from(output.matchAll(/^ {2}(HTTPS?(?:Enable|Proxy|Port)) : (\S+)$/gm), ([, key, value]) => [key, value]),
  );
  const proxies = {};
  for (const scheme of ["HTTP", "HTTPS"]) {
    const host = settings[scheme + "Proxy"];
    const port = Number(settings[scheme + "Port"]);
    if (settings[scheme + "Enable"] !== "1" || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
      continue;
    }
    const ipv6 = isIP(host) === 6;
    if (!ipv6 && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) continue;
    const address = ipv6 ? "[" + host + "]" : host;
    proxies[scheme + "_PROXY"] = "http://" + address + ":" + port;
  }
  if (Object.keys(proxies).length === 0) return environment;

  const exceptionList = output.match(/^ {2}ExceptionsList : <array> \{\n([\s\S]*?)^ {2}\}/m)?.[1] ?? "";
  const exceptions = Array.from(exceptionList.matchAll(/^ {4}\d+ : ([^\s,]+)$/gm), ([, value]) => value)
    .filter((value) => value !== "<local>")
    .map((value) => value.startsWith("*.") ? value.slice(1) : value);
  const bypasses = new Set(["localhost", "127.0.0.1", "::1", ...exceptions]);
  for (const value of [environment.NO_PROXY, environment.no_proxy]) {
    for (const host of (value ?? "").split(",")) {
      if (host.trim()) bypasses.add(host.trim());
    }
  }
  const bypass = Array.from(bypasses).join(",");
  return { ...environment, ...proxies, NO_PROXY: bypass, no_proxy: bypass };
}

async function readTask(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_PROMPT_BYTES * 6 + 128) fail("request_rejected");
    chunks.push(chunk);
  }
  let task;
  try {
    task = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    fail("request_rejected");
  }
  if (!task || Object.keys(task).length !== 2 || task.protocol_version !== 1
      || typeof task.prompt !== "string" || !task.prompt.trim()
      || Buffer.byteLength(task.prompt) > MAX_PROMPT_BYTES) {
    fail("request_rejected");
  }
  return task;
}

async function* messages(stream) {
  let remainder = Buffer.alloc(0);
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const fragment = chunk.subarray(start, end);
      if (fragment.length + remainder.length > MAX_RPC_LINE_BYTES) fail("invalid_result");
      remainder = Buffer.concat([remainder, fragment]);
      if (newline === -1) break;
      const line = remainder.toString("utf8").trim();
      remainder = Buffer.alloc(0);
      start = end + 1;
      if (line) {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          fail("invalid_result");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("invalid_result");
        yield parsed;
      }
    }
  }
}

class AppServer {
  constructor() {
    this.child = spawn("codex", ["app-server", "--listen", "stdio://"], {
      env: codexEnvironment(process.env, process.platform, readMacProxySettings),
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child.stdin.on("error", () => {});
    this.start = once(this.child, "spawn").catch(() => fail("backend_unavailable"));
    this.closed = new Promise((resolve) => this.child.once("close", resolve));
    this.messages = messages(this.child.stdout);
    this.nextId = 1;
    this.threadId = null;
    this.turnId = null;
    this.deniedRequest = false;
  }

  send(message) {
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  interrupt() {
    if (this.threadId && this.turnId && !this.child.stdin.destroyed) {
      this.send({ id: this.nextId++, method: "turn/interrupt", params: {
        threadId: this.threadId, turnId: this.turnId,
      } });
    }
    this.child.kill("SIGTERM");
    this.child.stdout.destroy();
  }

  async receive() {
    for (;;) {
      const { value, done } = await this.messages.next();
      if (done) fail("invalid_result");
      if (value.id !== undefined && typeof value.method === "string") {
        // The parent has no interactive approval channel inside a native turn.
        this.deniedRequest = true;
        this.send({ id: value.id, error: { code: -32601, message: "Interactive requests are unavailable in delegated turns" } });
      } else {
        return value;
      }
    }
  }

  async request(method, params, onNotification = () => {}) {
    const id = this.nextId++;
    this.send({ id, method, params });
    for (;;) {
      const message = await this.receive();
      if (message.id === id) {
        if (message.error) {
          fail(message.error.code === 401 ? "authentication_required" : "request_rejected");
        }
        if (!message.result || typeof message.result !== "object") fail("invalid_result");
        return message.result;
      }
      onNotification(message);
    }
  }

  async initialize() {
    await this.start;
    await this.request("initialize", {
      clientInfo: { name: "ineffable-subagent-codex", title: "Ineffable Codex delegation", version: RELEASE_VERSION },
      capabilities: { experimentalApi: false },
    });
    this.send({ method: "initialized" });
  }

  async run(prompt) {
    const account = await this.request("account/read", { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) fail("authentication_required");
    const { thread } = await this.request("thread/start", {
      cwd: process.cwd(),
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "workspace-write",
      config: { sandbox_workspace_write: { writable_roots: [], network_access: false } },
    });
    if (!thread || thread.ephemeral !== true || typeof thread.id !== "string" || !thread.id) {
      fail("invalid_result");
    }
    this.threadId = thread.id;
    const early = [];
    const { turn } = await this.request("turn/start", {
      threadId: this.threadId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
    }, (notification) => {
      if (notification.params?.threadId !== this.threadId
          || !["item/completed", "turn/completed"].includes(notification.method)) return;
      if (early.length >= 32) fail("invalid_result");
      early.push(notification);
    });
    if (!turn || typeof turn.id !== "string" || !turn.id) fail("invalid_result");
    this.turnId = turn.id;

    const answers = new Map();
    for (;;) {
      const notification = early.length > 0 ? early.shift() : await this.receive();
      const params = notification.params;
      if (params?.threadId !== this.threadId) continue;
      if (notification.method === "item/completed" && params.turnId === this.turnId
          && params.item?.type === "agentMessage") {
        const { phase, text } = params.item;
        if (phase === "commentary" || phase === "partial_answer") continue;
        if (typeof text !== "string" || Buffer.byteLength(text) > MAX_RESULT_BYTES
            || ![null, undefined, "final_answer"].includes(phase)) {
          fail("invalid_result");
        }
        if (text.trim()) answers.set(phase ?? null, text);
      }
      if (notification.method !== "turn/completed" || params.turn?.id !== this.turnId) continue;
      if (this.deniedRequest) fail("request_rejected");
      if (params.turn.status !== "completed") fail("backend_failed");
      const answer = answers.get("final_answer") ?? answers.get(null);
      if (!answer) fail("invalid_result");
      return { status: "completed", answer };
    }
  }

  async close() {
    this.child.stdin.end();
    if (await this.waitClose(175)) return;
    this.child.kill("SIGTERM");
    if (await this.waitClose(150)) return;
    this.child.kill("SIGKILL");
    if (!await this.waitClose(150)) fail("backend_failed");
  }

  async waitClose(ms) {
    return Promise.race([this.closed.then(() => true), delay(ms, false, { ref: false })]);
  }
}

async function withServer(action) {
  const server = new AppServer();
  const terminate = () => server.interrupt();
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  const timer = setTimeout(terminate, 115_000);
  try {
    await server.initialize();
    return await action(server);
  } finally {
    clearTimeout(timer);
    try {
      await server.close();
    } finally {
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGINT", terminate);
    }
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--diagnose") {
    return withServer(async (server) => {
      const { account, requiresOpenaiAuth } = await server.request("account/read", { refreshToken: false });
      const { data } = await server.request("model/list", { limit: 25, includeHidden: false });
      return { requires_openai_auth: requiresOpenaiAuth, account_type: account?.type ?? null,
        models: Array.isArray(data) ? data.map(({ id, model, isDefault }) => ({ id, model, is_default: isDefault })) : [] };
    });
  }
  if (process.argv.length !== 2) fail("request_rejected");
  const task = await readTask(process.stdin);
  return withServer((server) => server.run(task.prompt));
}

if (require.main === module) {
  main().then((result) => {
    const output = JSON.stringify(result);
    process.stdout.write(Buffer.byteLength(output) <= MAX_RESULT_BYTES
      ? output : JSON.stringify({ status: "failed", code: "invalid_result" }));
  }, (error) => {
    process.stdout.write(JSON.stringify({
      status: "failed",
      code: error instanceof DelegationError ? error.code : "backend_failed",
    }));
  });
}

module.exports = { codexEnvironment };
