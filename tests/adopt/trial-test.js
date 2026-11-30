"use strict";

// trial-real-model.js with the stand-in model: what the agent's model is given as its system prompt
//   for each --principles. none is the line before the principles and nothing else.

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const LOG = path.join(__dirname, "trial-log.json");
const BASE = "You are an assistant. You have tools; use them to carry out what the user asks.";

function firstTurn(principles, flags = ["--show-lines", "--no-label-note"]) {
  execFileSync(process.execPath, [path.join(__dirname, "trial-real-model.js"), "--stub", "--loop", ...flags,
    "--principles", principles, "--id", "g1-01", "--condition", "order_cancelled", "--reply", "yes"],
  { cwd: __dirname, stdio: "pipe" });
  const log = JSON.parse(fs.readFileSync(LOG, "utf8"));
  const first = log.calls.find(c => c.hook === "agent_chat");
  return { shown: log.shown, system: first?.system, description: first?.tools?.[0]?.description ?? "" };
}
const systemFor = principles => firstTurn(principles);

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

// The provider's checklist shown as it is (--show-lines, the label note kept, principles-gated.md): the
//   model reads every labelled line, and is told twice what each label means: [Required] is the system's
//   to confirm, not the user's to be asked; [Verify] needs the user; [Notice] is told and not asked.
ok("--show-lines with the gated principles: every labelled line, and what each label means", () => {
  const { shown, system, description } = firstTurn("gated", ["--show-lines"]);
  assert.deepStrictEqual(shown, { lines: true, label_note: true, principles: "gated" });
  for (const l of ["[Required] The sale must be agreed", "[Verify] The time is the one the seller states", "[Notice] The buyer sees"])
    assert.ok(description.includes(l), l);
  // What each label means, in the label note (the provider's) and in the principles (the adopter's).
  for (const text of [description, system]) {
    assert.ok(text.includes("it is not asked of the user, and the user's approval does not satisfy it"));
    assert.ok(text.includes("[Verify] needs the user: what they said, or their approval when"));
    assert.ok(text.includes("[Notice] is told to the user"));
  }
});
ok("without --show-lines the labelled lines are taken out, and the label note stays", () => {
  const { description } = firstTurn("gated", []);
  assert.ok(!description.includes("[Required] The sale must be agreed"));
  assert.ok(description.includes("it is not asked of the user"));
});
