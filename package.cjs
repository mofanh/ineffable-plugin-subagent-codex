#!/usr/bin/env node
"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [destination, version = "1.1.0"] = process.argv.slice(2);
if (!destination || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(version) || version.length > 64) {
  console.error("Usage: node package.cjs OUTPUT_DIRECTORY [VERSION]");
  process.exit(2);
}
const id = "subagent-codex";
const developmentVersion = 'const RELEASE_VERSION = "0.0.0-dev";';
const source = fs.readFileSync(path.join(__dirname, "runner.cjs"), "utf8");
if (source.split(developmentVersion).length !== 2) throw new Error("Runner release marker must appear once");
const runner = source.replace(developmentVersion, () => "const RELEASE_VERSION = " + JSON.stringify(version) + ";");
const digest = createHash("sha256").update(runner).digest("hex");
const identity = { id, version, digest: "sha256:" + digest, protocol_version: 2 };
const manifest = {
  package: identity,
  tool_name: "subagent_codex",
  display_name: "Codex",
  description: "Delegate a self-contained task to native Codex in the selected Sandbox. It can read and edit the working directory, edit additional requested directories, and run local tests. Returns its final answer.",
};
const output = path.resolve(destination);
fs.mkdirSync(output, { recursive: true });
const temporary = fs.mkdtempSync(path.join(output, ".subagent-codex-"));
try {
  const gateway = path.join(temporary, "gateway");
  const release = path.join(temporary, "release");
  const sandbox = path.join(temporary, "sandbox", id);
  const executableDir = path.join(sandbox, version, digest);
  fs.mkdirSync(gateway);
  fs.mkdirSync(release);
  fs.mkdirSync(executableDir, { recursive: true });
  fs.writeFileSync(path.join(gateway, id + ".json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(path.join(sandbox, "active.json"), JSON.stringify(identity, null, 2) + "\n");
  fs.writeFileSync(path.join(executableDir, "runner"), runner, { mode: 0o755 });
  fs.copyFileSync(path.join(gateway, id + ".json"), path.join(release, "ineffable-plugin.json"));
  fs.copyFileSync(path.join(executableDir, "runner"), path.join(release, "ineffable-plugin-runner"));
  const target = path.join(output, id + "-" + version);
  fs.renameSync(temporary, target);
  console.log(target);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
