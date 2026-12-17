"use strict";

/**
 * Lines put into forms at once (4.2.1, 4.4).
 *
 *   node forms-at-once-test.js
 *
 * No API calls. Each line is its own call to proposeComparableForm, as before, but the calls for a
 * checklist go out together instead of one after another: a checklist of a hundred lines does not keep
 * the first instruction waiting for a hundred answers in a row. What comes back keeps the checklist's
 * order: the items, and the questions asked about them.
 */

const { createPreflight } = require("../../execution-state-preflight");
const { locatedActionName } = require("./c2-stub");
const { withPorts } = require("./ports");

let failures = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(72)} got=${JSON.stringify(got)}${ok ? "" : `  want=${JSON.stringify(want)}`}`);
}

const TEXT = "Send a note to Kim.";
const at = w => ({ value: w, segment_index: 0, span: [TEXT.indexOf(w), TEXT.indexOf(w) + w.length] });
const PROVIDER = ["Alpha holds, as the system reads it (m0).", "Beta holds, as the system reads it (m1).", "Gamma holds, as the system reads it (m2)."];
const TOOL = { name: "send_note", description: "Send a note.",
  inputSchema: { type: "object", properties: { to: { type: "string" }, text: { type: "string" } }, required: ["to"] },
  checklist: [{ document: "send_note.md", text: PROVIDER.map(l => `[Required] ${l}`).join("\n") + "\n" }] };
const USER = ["Never write zeta.", "Never write eta.", "Never write theta."]
  .map((s, i) => ({ id: `u${i}`, label: "Required", stated_as: s, in_words: true }));

(async () => {
  console.log("[FORMS AT ONCE]");
  // Each answer waits until every call of its group has arrived, or 1s: called one after another, the
  //   first never sees the others and each waits out the second.
  let inFlight = 0, most = 0;
  const waiting = [];
  const order = [];
  const propose = async req => {
    order.push(req.wording);
    inFlight += 1; most = Math.max(most, inFlight);
    const group = req.declared_by === "provider" ? PROVIDER.length : USER.length;
    await new Promise(resolve => { waiting.push(resolve); if (waiting.length >= group) waiting.splice(0).forEach(r => r()); else setTimeout(resolve, 1000); });
    inFlight -= 1;
    // Answers come back in the reverse order, to show the result keeps the checklist's.
    const idx = Math.max(PROVIDER.indexOf(req.wording), USER.findIndex(u => u.stated_as === req.wording));
    await new Promise(r => setTimeout(r, 10 * (group - idx)));
    const m = req.wording.match(/\((m\d)\)/);
    return m ? { compare: { source: "measured_data", measure: m[1], schema: { const: true } }, constrains: [] }
             : { compare: { type: "string", not: { pattern: req.wording.match(/write (\w+)/)[1] } }, constrains: ["text"] };
  };
  const hooks = withPorts({
    classifyWhenCase: () => "immediate", classifyCompletion: () => "once",
    extractUserActionName: locatedActionName(), confirmToolNameMatchesIntent: () => ({ approved: true, reason: "one tool" }),
    extractFromInstruction: f => (f === "to" ? at("Kim") : { none: "absent" }),
    readReplies: () => ({ none: "absent" }), buildActionKey: () => "u:send_note:k",
    proposeComparableForm: propose,
    measure: () => ({ valid: true, value: true }),
    verifyProviderCondition: (c, ctx) => ({ status: ctx.measurements?.[c.compare?.measure]?.value === true ? "checked" : "unverified", source: "measured_data" }),
    validateFieldSchema: () => null, validatePayload: () => null,
  }, { tool: TOOL });
  const t0 = Date.now();
  const r = await createPreflight({ hooks, storage: { async persist(k, x) { return x; }, async load() { return null; }, async list() { return []; } } })
    .runPreflightAndRecord({ userId: "u", toolCall: { name: TOOL.name }, userChecklist: USER, instruction: [{ trust: "user", text: TEXT }] });
  const ms = Date.now() - t0;
  check("the provider's three lines were out together, as were the user's three", most, 3);
  check("so the run did not wait one second per line", ms < 1500, true);
  check("the provider's items keep the checklist's order",
    (r.provider_checklist ?? []).map(c => c.description), PROVIDER);
  check("the questions about the user's forms keep the checklist's order",
    (r.gate?.questions ?? []).filter(q => q.kind === "confirm_form").map(q => q.wording), USER.map(u => u.stated_as));

  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})();
