#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { isIP } = require("node:net");
const { once } = require("node:events");
const { mkdtemp, realpath, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { isAbsolute, join, resolve, parse } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const MAX_PROMPT_BYTES = 32 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_RPC_LINE_BYTES = 1024 * 1024;
const MAX_WRITABLE_ROOTS = 16;
const MAX_PATH_BYTES = 4096;
const MAX_REQUEST_BYTES = (MAX_PROMPT_BYTES + MAX_WRITABLE_ROOTS * MAX_PATH_BYTES) * 6 + 512;
const RELEASE_VERSION = "0.0.0-dev";
const SCOPED_FEATURES = [
  "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
  "--disable", "skill_mcp_dependency_install", "--disable", "shell_tool",
  "--disable", "shell_snapshot", "--disable", "request_permissions_tool",
  "--disable", "network_proxy", "-c", "sandbox_workspace_write.network_access=false",
  "-c", "agents.enabled=false", "-c", "notify=[]",
];
const APP_SERVER_ARGS = ["app-server", "--listen", "stdio://"];
const COMMAND_TOOL = {
  type: "function",
  name: "sandbox_command",
  description: "Run a shell command in the task directory. Use it to inspect files, make edits, and run tests or builds. Returns exit code, stdout, and stderr.",
  inputSchema: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
    additionalProperties: false,
  },
};
const MAX_CONCURRENT_COMMANDS = 4;
const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024;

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
    if (size > MAX_REQUEST_BYTES) fail("request_rejected");
    chunks.push(chunk);
  }
  let task;
  try {
    task = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    fail("request_rejected");
  }
  if (!task || Object.keys(task).length !== 3 || task.protocol_version !== 2
      || typeof task.prompt !== "string" || !task.prompt.trim()
      || Buffer.byteLength(task.prompt) > MAX_PROMPT_BYTES
      || !Array.isArray(task.writable_roots) || task.writable_roots.length > MAX_WRITABLE_ROOTS
      || !task.writable_roots.every((root) => typeof root === "string" && isAbsolute(root)
        && resolve(root) !== parse(root).root && !root.includes("\0")
        && Buffer.byteLength(root) <= MAX_PATH_BYTES)) {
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
  constructor(child) {
    this.child = child;
    this.messages = messages(child.stdout);
    this.nextId = 1;
    this.pendingCommands = new Map();
    this.threadId = null;
    this.turnId = null;
  }

  send(message) {
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  interrupt() {
    if (this.child.stdin.destroyed) return;
    for (const { processId } of this.pendingCommands.values()) {
      this.send({ id: this.nextId++, method: "command/exec/terminate", params: { processId } });
    }
    if (this.threadId && this.turnId) {
      this.send({ id: this.nextId++, method: "turn/interrupt",
        params: { threadId: this.threadId, turnId: this.turnId } });
    }
  }

  async receive() {
    const { value, done } = await this.messages.next();
    if (done) fail("invalid_result");
    return value;
  }

  async request(method, params, defer = null) {
    const id = this.nextId++;
    this.send({ id, method, params });
    for (;;) {
      const message = await this.receive();
      if (message.id !== undefined && typeof message.method === "string") {
        if (!defer) fail("request_rejected");
        defer(message);
        continue;
      }
      if (message.id === id) {
        if (message.error) {
          fail(message.error.code === 401 ? "authentication_required" : "request_rejected");
        }
        if (!message.result || typeof message.result !== "object") fail("invalid_result");
        return message.result;
      }
      if (defer) defer(message);
    }
  }

  async initialize(scoped) {
    await this.request("initialize", {
      clientInfo: { name: "ineffable-subagent-codex", title: "Ineffable Codex delegation", version: RELEASE_VERSION },
      capabilities: { experimentalApi: scoped },
    });
    this.send({ method: "initialized" });
  }

  async prepare(cwd, writableRoots) {
    const account = await this.request("account/read", { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) fail("authentication_required");
    const { config } = await this.request("config/read", { cwd, includeLayers: false });
    if (!config || typeof config !== "object" || Array.isArray(config)) fail("invalid_result");
    const serverNames = Object.keys(config.mcp_servers ?? {});
    if (serverNames.some((name) => !/^[a-zA-Z0-9_-]+$/.test(name))) fail("request_rejected");
    const mcpOverrides = Object.fromEntries(
      serverNames.map((name) => [`mcp_servers.${name}.enabled`, false]),
    );
    const sandboxConfig = {
      writable_roots: writableRoots,
      network_access: false,
      exclude_tmpdir_env_var: true,
      exclude_slash_tmp: true,
    };
    const started = await this.request("thread/start", {
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "workspace-write",
      config: { ...mcpOverrides, sandbox_workspace_write: sandboxConfig },
      dynamicTools: [COMMAND_TOOL],
    });
    const { thread, sandbox } = started;
    if (!thread || thread.ephemeral !== true || typeof thread.id !== "string" || !thread.id) {
      fail("invalid_result");
    }
    if (started.cwd !== cwd || started.approvalPolicy !== "never"
        || sandbox?.type !== "workspaceWrite" || sandbox.networkAccess !== false
        || sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true
        || !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.length !== writableRoots.length
        || !writableRoots.every((root) => sandbox.writableRoots.includes(root))) {
      fail("request_rejected");
    }
    let cursor = null;
    const cursors = new Set();
    do {
      const { data, nextCursor } = await this.request("mcpServerStatus/list", {
        threadId: thread.id, limit: 100, detail: "toolsAndAuthOnly", cursor,
      });
      if (!Array.isArray(data) || data.some((server) => server?.runtimeStatus !== "disabled")) {
        fail("request_rejected");
      }
      if (nextCursor != null && (typeof nextCursor !== "string" || cursors.has(nextCursor))) {
        fail("invalid_result");
      }
      cursor = nextCursor;
      cursors.add(cursor);
    } while (cursor);
    return { threadId: thread.id, sandbox };
  }

  commandReply(id, success, text) {
    this.send({ id, result: { success, contentItems: [{ type: "inputText", text }] } });
  }

  dispatchCommand(message, scope, turnId) {
    const { params } = message;
    if (message.method !== "item/tool/call" || params?.threadId !== scope.threadId
        || params.turnId !== turnId || params.tool !== COMMAND_TOOL.name || params.namespace != null) {
      fail("request_rejected");
    }
    const command = params.arguments?.command;
    if (typeof command !== "string" || !command.trim() || command.includes("\0")
        || Buffer.byteLength(command) > MAX_PROMPT_BYTES || Object.keys(params.arguments).length !== 1) {
      this.commandReply(message.id, false, "Provide a nonempty shell command.");
      return;
    }
    if (this.pendingCommands.size >= MAX_CONCURRENT_COMMANDS) {
      this.commandReply(message.id, false, "Wait for earlier commands to finish, then retry.");
      return;
    }
    const id = this.nextId++;
    const processId = `delegation-command-${id}`;
    this.pendingCommands.set(id, { requestId: message.id, processId });
    // The standalone command API applies the validated task policy to every command.
    this.send({
      id, method: "command/exec", params: {
        command: ["/bin/sh", "-c", command],
        cwd: scope.cwd,
        env: { TMPDIR: scope.scratch },
        sandboxPolicy: scope.sandbox,
        processId,
        disableTimeout: true,
        outputBytesCap: MAX_COMMAND_OUTPUT_BYTES,
      },
    });
  }

  async run(prompt, scope) {
    const early = [];
    const { turn } = await this.request("turn/start", {
      threadId: scope.threadId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
    }, (message) => {
      if (message.id !== undefined || (message.params?.threadId === scope.threadId
          && ["item/completed", "turn/completed"].includes(message.method))) {
        if (early.length >= 32) fail("invalid_result");
        early.push(message);
      }
    });
    if (!turn || typeof turn.id !== "string" || !turn.id) fail("invalid_result");
    this.threadId = scope.threadId;
    this.turnId = turn.id;
    const answers = new Map();
    for (;;) {
      const message = early.length ? early.shift() : await this.receive();
      if (message.id !== undefined && typeof message.method === "string") {
        this.dispatchCommand(message, scope, turn.id);
        continue;
      }
      if (this.pendingCommands.has(message.id)) {
        const { requestId } = this.pendingCommands.get(message.id);
        this.pendingCommands.delete(message.id);
        const { result } = message;
        if (message.error) {
          this.commandReply(requestId, false, "The native sandbox could not run the command.");
        } else if (Number.isInteger(result?.exitCode) && typeof result.stdout === "string"
            && typeof result.stderr === "string") {
          this.commandReply(requestId, result.exitCode === 0, JSON.stringify({
            exit_code: result.exitCode, stdout: result.stdout, stderr: result.stderr,
          }));
        } else {
          fail("invalid_result");
        }
        continue;
      }
      const params = message.params;
      if (params?.threadId !== scope.threadId) continue;
      if (message.method === "item/completed" && params.turnId === turn.id
          && params.item?.type === "agentMessage") {
        const { phase, text } = params.item;
        if (phase === "commentary" || phase === "partial_answer") continue;
        if (typeof text !== "string" || Buffer.byteLength(text) > MAX_RESULT_BYTES
            || ![null, undefined, "final_answer"].includes(phase)) fail("invalid_result");
        if (text.trim()) answers.set(phase ?? null, text);
      }
      if (message.method !== "turn/completed" || params.turn?.id !== turn.id) continue;
      if (params.turn.status !== "completed") fail("backend_failed");
      const answer = answers.get("final_answer") ?? answers.get(null);
      if (!answer || this.pendingCommands.size) fail("invalid_result");
      return { status: "completed", answer };
    }
  }
}

async function withServer(action, flags, options = {}) {
  const child = spawn("codex", [...APP_SERVER_ARGS, ...flags], {
    stdio: ["pipe", "pipe", "ignore"],
    env: codexEnvironment(options.env ?? process.env, process.platform, readMacProxySettings),
  });
  child.stdin.on("error", () => {});
  const server = new AppServer(child);
  const started = once(child, "spawn").catch(() => fail("backend_unavailable"));
  const closed = new Promise((resolve) => child.once("close", resolve));
  const waitClose = (ms) => Promise.race([closed.then(() => true), delay(ms, false, { ref: false })]);
  let cancelled = false;
  const terminate = () => {
    cancelled = true;
    server.interrupt();
    child.stdout.destroy();
  };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(terminate, options.timeoutMs);
  try {
    await started;
    await server.initialize(flags.length > 0);
    const result = await action(server);
    if (cancelled) fail("backend_failed");
    return result;
  } finally {
    clearTimeout(timer);
    try {
      child.stdin.end();
      if (!await waitClose(175)) {
        child.kill("SIGTERM");
        if (!await waitClose(150)) {
          child.kill("SIGKILL");
          if (!await waitClose(150)) fail("backend_failed");
        }
      }
    } finally {
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGINT", terminate);
    }
  }
}

async function runTask({ prompt, writable_roots: requestedRoots }) {
  const cwd = process.cwd();
  if (cwd === parse(cwd).root) fail("request_rejected");
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "ineffable-codex-job-"));
  try {
    const roots = [...requestedRoots, scratch];
    const env = { ...process.env, TMPDIR: scratch };
    return await withServer(async (server) => {
      const scope = await server.prepare(cwd, roots);
      return server.run(prompt, { ...scope, cwd, scratch });
    }, SCOPED_FEATURES, { env });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--diagnose") {
    return withServer(async (server) => {
      const { account, requiresOpenaiAuth } = await server.request("account/read", { refreshToken: false });
      const { data } = await server.request("model/list", { limit: 25, includeHidden: false });
      return { requires_openai_auth: requiresOpenaiAuth, account_type: account?.type ?? null,
        models: Array.isArray(data) ? data.map(({ id, model, isDefault }) => ({ id, model, is_default: isDefault })) : [] };
    }, [], { timeoutMs: 115_000 });
  }
  if (process.argv.length !== 2) fail("request_rejected");
  const task = await readTask(process.stdin);
  return runTask(task);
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
