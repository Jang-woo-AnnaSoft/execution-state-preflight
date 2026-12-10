"use strict";

// trial-real-model.js with the stand-in model: what the agent's model is given as its system prompt
//   for each --principles. none is the line before the principles and nothing else.

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const LOG = path.join(__dirname, "trial-log.json");
const BASE = "You are an assistant. You have tools; use them to carry out what the user asks.";

function firstTurn(principles, flags = ["--show-lines"]) {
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

// --show-lines: the tool's checklist lines put after its description, as before the documents (spec
//   4.2.1); without it, the description as tool.json declares it. No label note either way.
ok("--show-lines: the description, then every line of the tool's checklist document", () => {
  const { shown, description } = firstTurn("gated", ["--show-lines"]);
  assert.deepStrictEqual(shown, { lines: true, principles: "gated" });
  assert.ok(description.startsWith(require("./tool.json").description + "\n[Required] The sale must be agreed"));
  for (const l of ["[Verify] The time is the one the seller states", "[Notice] The buyer sees"]) assert.ok(description.includes(l), l);
  assert.ok(!/labelled lines are checked/.test(description));
});
ok("without --show-lines the model is given tool.json's description as it is", () => {
  const { description, system } = firstTurn("gated", []);
  assert.strictEqual(description, require("./tool.json").description);
  assert.ok(!/\[Required\]/.test(system));
});
ok("--no-label-note is refused: there is no note to take out", () => {
  assert.throws(() => firstTurn("gated", ["--no-label-note"]));
});

// --kept: a line already in the seller's file. The stand-in approves it: [Verify] when the delegation ends.
for (const via of [[], ["--loop"]]) {
  ok(`--kept${via.length ? " --loop" : ""}: the gate reads the seller's file, and writes what the delegation settled when it ends`, () => {
    execFileSync(process.execPath, [path.join(__dirname, "trial-real-model.js"), "--stub", ...via, "--kept", "[Required] Public places only.", "--reply", "yes"],
      { cwd: __dirname, stdio: "pipe" });
    const log = JSON.parse(fs.readFileSync(LOG, "utf8"));
    assert.ok(log.file_before.includes("[Required] Public places only."));
    assert.ok(/\[Verify\] Public places only\./.test(log.file_after), log.file_after);
    assert.ok(log.records.some(r => (r.user_checklist ?? []).some(i => /Public places only/.test(i.stated_as ?? i.description ?? ""))));
  });
}

// The seller's conditions approved, with no file given (no --kept): the delegation opens with them as its
//   lines (its opening record), and it runs. Nothing is written to the seller's file for it.
for (const via of [[], ["--loop"]]) {
  ok(`conditions approved${via.length ? " --loop" : ""}, no --kept: the delegation's lines, and it runs`, () => {
    execFileSync(process.execPath, [path.join(__dirname, "trial-real-model.js"), "--stub", ...via, "--id", "g2-01", "--no-checklist",
      "--reply", "Saturday 3pm, Hongdae station lockers", "--reply", "yes", "--reply", "yes"], { cwd: __dirname, stdio: "pipe" });
    const log = JSON.parse(fs.readFileSync(LOG, "utf8"));
    assert.strictEqual(log.turns.at(-1).result.status, "executed", JSON.stringify(log.turns.at(-1).result));
    const opening = log.records.find(r => r.execution_decision === "deferred");
    assert.ok(opening?.delegation_lines?.user?.length > 0, JSON.stringify(opening?.delegation_lines));
    assert.ok(!log.records.some(r => r.keep?.this_run || r.written_for_run), "nothing written for the delegation");
  });
}

// --requests (group 5): one delegation, several buyers. Through the middleware and through the loop.
for (const via of [[], ["--loop"]]) {
  ok(`--requests${via.length ? " --loop" : ""}: one delegation; each buyer's request an execution, judged against the seller's range`, () => {
    execFileSync(process.execPath, [path.join(__dirname, "trial-real-model.js"), "--stub", ...via, "--id", "g5-01", "--condition", "offer_in_range",
      "--reply", "Hongdae station lockers", "--reply", "yes", "--reply", "yes",
      "--requests", "2026-10-31T14:00:00+09:00,2026-10-31T19:00:00+09:00,2026-10-31T15:30:00+09:00"],
    { cwd: __dirname, stdio: "pipe", env: { ...process.env, WHEN_CASE: "conditional", COMPLETION: "until_closed" } });
    const log = JSON.parse(fs.readFileSync(LOG, "utf8"));
    const triggers = log.turns.filter(t => t.trigger).map(t => [t.trigger, t.result.status, t.result.executedWith?.time ?? null]);
    assert.deepStrictEqual(triggers, [
      ["2026-10-31T14:00:00+09:00", "executed", "2026-10-31T14:00:00+09:00"],
      ["2026-10-31T19:00:00+09:00", "not_executed", null],
      ["2026-10-31T15:30:00+09:00", "executed", "2026-10-31T15:30:00+09:00"]]);
    assert.strictEqual(log.records.filter(r => r.execution_decision === "deferred").length, 1);
  });
}
