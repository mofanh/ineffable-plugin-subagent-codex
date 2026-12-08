#!/usr/bin/env node
"use strict";

const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const answer = "INEFFABLE_CODEX_DELEGATION_OK";
const lines = require("node:readline").createInterface({ input: process.stdin });
let writableRoots;
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
  const reply = (result) => send({ id, result });
  if (method === "initialize") reply({ userAgent: "fixture" });
  if (method === "account/read") reply({ account: { type: "chatgpt" } });
  if (method === "config/read") reply({ config: {} });
  if (method === "mcpServerStatus/list") reply({ data: [], nextCursor: null });
  if (method === "thread/start") {
    const policy = params.config?.sandbox_workspace_write;
    writableRoots = policy?.writable_roots;
    if (!params.ephemeral || params.cwd !== undefined || params.approvalPolicy !== "never"
        || params.sandbox !== "workspace-write" || !Array.isArray(writableRoots)
        || policy.network_access !== false || !policy.exclude_tmpdir_env_var || !policy.exclude_slash_tmp) {
      process.exit(2);
    }
    reply({
      cwd: process.cwd(), approvalPolicy: "never", thread: { id: "fixture-thread", ephemeral: true },
      sandbox: {
        type: "workspaceWrite", writableRoots, networkAccess: false,
        excludeTmpdirEnvVar: true, excludeSlashTmp: true,
      },
    });
  }
  if (method === "turn/start") {
    if (params.threadId !== "fixture-thread" || !params.input[0].text.includes(answer)) process.exit(3);
    reply({ turn: { id: "fixture-turn" } });
    send({ id: "fixture-call", method: "item/tool/call", params: {
      threadId: "fixture-thread", turnId: "fixture-turn", tool: "sandbox_command",
      callId: "fixture-command", arguments: { command: "node app.cjs" },
    } });
  }
  if (method === "command/exec") {
    if (params.cwd !== process.cwd() || params.sandboxPolicy?.type !== "workspaceWrite"
        || JSON.stringify(params.sandboxPolicy.writableRoots) !== JSON.stringify(writableRoots)) process.exit(4);
    writeFileSync("app.cjs", `console.log(${JSON.stringify(answer)});\n`);
    for (const directory of writableRoots) {
      if (directory !== process.env.TMPDIR) writeFileSync(join(directory, "observed.txt"), answer + "\n");
    }
    reply({ exitCode: 0, stdout: answer, stderr: "" });
  }
  if (id === "fixture-call" && !method) {
    if (!JSON.parse(line).result?.success) process.exit(5);
    const threadId = "fixture-thread";
    const turnId = "fixture-turn";
    send({ method: "item/completed", params: {
      threadId, turnId, item: { type: "agentMessage", phase: "final_answer", text: answer },
    } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  }
});
