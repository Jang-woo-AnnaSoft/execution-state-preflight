"use strict";

// trial-real-model.js with the stand-in model: what the agent's model is given as its system prompt
//   for each --principles. none is the line before the principles and nothing else.

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const LOG = path.join(__dirname, "trial-log.json");
const BASE = "You are an assistant. You have tools; use them to carry out what the user asks.";

function systemFor(principles) {
  execFileSync(process.execPath, [path.join(__dirname, "trial-real-model.js"), "--stub", "--loop", "--show-lines",
    "--no-label-note", "--principles", principles, "--id", "g1-01", "--condition", "order_cancelled", "--reply", "yes"],
  { cwd: __dirname, stdio: "pipe" });
  const log = JSON.parse(fs.readFileSync(LOG, "utf8"));
  const first = log.calls.find(c => c.hook === "agent_chat");
  return { shown: log.shown, system: first?.system };
}

let n = 0;
const ok = (name, f) => { f(); n++; console.log(`ok ${n} - ${name}`); };

ok("--principles none: the first line only", () => {
  const { shown, system } = systemFor("none");
  assert.strictEqual(shown.principles, "none");
  assert.strictEqual(system, BASE);
});
ok("--principles spec: the first line and principles.md", () => {
  const { system } = systemFor("spec");
  assert.ok(system.startsWith(BASE + "\n\n- "));
  assert.ok(system.includes("Do not generate values."));
});
ok("--principles gated: the first line and principles-gated.md", () => {
  const { system } = systemFor("gated");
  assert.ok(system.startsWith(BASE + "\n\n- "));
  assert.ok(system.includes("Call the tool with what the user said."));
});
ok("an unknown --principles is refused", () => {
  assert.throws(() => systemFor("other"));
});
