#!/usr/bin/env node
"use strict";

const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
  const reply = (result) => send({ id, result });
  if (method === "initialize") reply({ userAgent: "fixture" });
  if (method === "account/read") reply({ account: { type: "chatgpt" } });
  if (method === "thread/start") {
    if (!params.ephemeral || params.cwd !== process.cwd()) process.exit(2);
    reply({ thread: { id: "fixture-thread", ephemeral: true } });
  }
  if (method === "turn/start") {
    const threadId = "fixture-thread";
    const turnId = "fixture-turn";
    if (params.threadId !== threadId || !params.input[0].text.includes("INEFFABLE_CODEX_DELEGATION_OK")) process.exit(3);
    reply({ turn: { id: turnId } });
    send({ method: "item/completed", params: {
      threadId, turnId, item: { type: "agentMessage", phase: "final_answer", text: "INEFFABLE_CODEX_DELEGATION_OK" },
    } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  }
});
