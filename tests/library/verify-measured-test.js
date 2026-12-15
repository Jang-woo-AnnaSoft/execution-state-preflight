"use strict";

/**
 * A [Verify] line compared in a measured form (spec 3.3, 4.5, 6.3).
 *
 *   node verify-measured-test.js
 *
 * No API calls. A card payment, with the provider's lines:
 *
 *   [Required] Pay only when the amount is under 50 USD.
 *   [Verify]   If the amount is 30 USD or more, the user approves it first.
 *
 * Both are compared against the amount the system measures (charge_amount). [Required] is the provider's
 * alone: a measurement that does not fit holds. [Verify] is the user's to approve: a measurement that does
 * not fit is a question for the user (rule 6: what cannot be confirmed goes back to whoever can fill it),
 * for the measurement shown, never a hold. A yes is bound to that measurement: another amount is asked
 * again.
 *
 *   1. the immediate path (runPreflight)
 *   2. an execution in a delegation (runExecution)
 */

const { createPreflight } = require("../../execution-state-preflight");
const { locatedActionName } = require("./c2-stub");
const { withPorts, askRound, answerRound } = require("./ports");

let failures = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(72)} got=${JSON.stringify(got)}${ok ? "" : `  want=${JSON.stringify(want)}`}`);
}
const heading = t => console.log(`\n--- ${t} ---`);
async function attempt(label, fn) {
  try { await fn(); } catch (e) { failures += 1; console.log(`FAIL  ${label.padEnd(72)} threw: ${e?.stack ?? e}`); }
}

const TOOL = { name: "pay_by_card", description: "Pay a merchant by card.", inputSchema: { type: "object",
  properties: { merchant: { type: "string" } }, required: ["merchant"] } };
const TEXT = "Pay Cafe Mori.";
const at = w => ({ value: w, segment_index: 0, span: [TEXT.indexOf(w), TEXT.indexOf(w) + w.length] });

const REQ = { id: "p_req", label: "Required", description: "Pay only when the amount is under 50 USD.", constrains: [],
  compare: { source: "measured_data", measure: "charge_amount", schema: { type: "number", exclusiveMaximum: 50 } } };
const VER = { id: "p_ver", label: "Verify", description: "If the amount is 30 USD or more, the user approves it first.", constrains: [],
  compare: { source: "measured_data", measure: "charge_amount", schema: { type: "number", exclusiveMaximum: 30 } } };

// Code, not a model: the measured value against the form's schema.
function verifyProviderCondition(c, ctx) {
  const m = ctx?.measurements?.[c.compare?.measure];
  if (m?.valid !== true) return { status: "unverified", source: null, note: "not measured" };
  const s = c.compare.schema;
  const ok = typeof m.value === "number" && (s.exclusiveMaximum === undefined || m.value < s.exclusiveMaximum);
  return { status: ok ? "checked" : "unmet", source: "measured_data", note: `${c.compare.measure} = ${m.value}` };
}

function hooks(system, { completion = "once" } = {}) {
  return withPorts({
    classifyWhenCase: () => "immediate",
    classifyCompletion: () => completion,
    extractUserActionName: locatedActionName(),
    confirmToolNameMatchesIntent: () => ({ approved: true, reason: "one tool" }),
    extractFromInstruction: f => (f === "merchant" ? at("Cafe Mori") : { none: "absent" }),
    readReplies: () => ({ none: "absent" }),
    buildActionKey: () => "u:pay_by_card:k1",
    getProviderConditions: () => [REQ, VER],
    measure: name => (name === "charge_amount" ? { valid: true, value: system.amount } : undefined),
    verifyProviderCondition,
    validateFieldSchema: () => null,
    validatePayload: () => null,
  }, { tool: TOOL });
}
function memStorage() {
  const all = [];
  return { all, async persist(key, record) { all.push({ key, record: JSON.parse(JSON.stringify(record)) }); return record; },
           async load() { return null; }, async list(key) { return all.filter(e => e.key === key).map(e => e.record); } };
}
const INSTRUCTION = [{ trust: "user", text: TEXT }];
const BASE = { userId: "u", toolCall: { name: TOOL.name }, userChecklist: [] };
const item = (r, id) => (r?.provider_checklist ?? []).find(c => c.id === id) ?? {};
const targets = r => (r?.gate?.questions ?? []).map(q => q.target);

// The immediate path: one run, or the run that asks and then the run with the user's reply.
async function immediate(amount, { answer, amountAtReply } = {}) {
  const system = { amount };
  const storage = memStorage();
  const h = hooks(system);
  const first = await createPreflight({ hooks: askRound(h), storage }).runPreflightAndRecord({ ...BASE, instruction: INSTRUCTION });
  if (answer === undefined) return { first };
  if (amountAtReply !== undefined) system.amount = amountAtReply;
  const reply = answerRound(h, INSTRUCTION, { checklistAnswers: { p_ver: answer } });
  const second = await createPreflight({ hooks: reply.hooks, storage }).runPreflightAndRecord({ ...BASE, instruction: reply.instruction });
  return { first, second };
}

(async () => {
  console.log("[VERIFY] IN A MEASURED FORM");

  heading("1. the immediate path");
  await attempt("under 30", async () => {
    const { first } = await immediate(10);
    check("10: both lines hold, nothing is asked: executes", [first.execution_decision, item(first, "p_ver").status, targets(first)], ["execute", "checked", []]);
  });
  await attempt("from 30", async () => {
    const { first } = await immediate(35);
    check("35: the [Verify] measurement does not fit: the user is asked, not held",
      [first.execution_decision, item(first, "p_ver").status, item(first, "p_ver").route, targets(first)],
      ["ask_user", "unverified", "ask_user", ["approve:p_ver"]]);
    check("  the question shows the measurement it is for", (first.gate?.questions ?? [])[0]?.shown, { charge_amount: 35 });
    check("  the record keeps the comparison that sent it to the user", /charge_amount = 35/.test(item(first, "p_ver").note ?? ""), true);
  });
  await attempt("from 30, yes", async () => {
    const { second } = await immediate(35, { answer: true });
    check("35, the user says yes: executes, the line confirmed by the user",
      [second.execution_decision, item(second, "p_ver").status, item(second, "p_ver").source], ["execute", "checked", "user_answer"]);
  });
  await attempt("from 30, no", async () => {
    const { second } = await immediate(35, { answer: false });
    check("35, the user says no: held", [second.execution_decision, item(second, "p_ver").status], ["hold", "unmet"]);
  });
  await attempt("a yes for another amount", async () => {
    const { second } = await immediate(35, { answer: true, amountAtReply: 45 });
    check("a yes given for 35, the system now measures 45: asked again", [second.execution_decision, targets(second)], ["ask_user", ["approve:p_ver"]]);
    check("  for 45", (second.gate?.questions ?? [])[0]?.shown, { charge_amount: 45 });
  });
  await attempt("from 50", async () => {
    const { first } = await immediate(60);
    check("60: [Required] does not fit: held, whatever [Verify] would ask", [first.execution_decision, item(first, "p_req").status], ["hold", "unmet"]);
  });

  heading("2. an execution in a delegation");
  const opened = async () => {
    const system = { amount: 10 };
    const p = createPreflight({ hooks: hooks(system, { completion: "until_closed" }), storage: memStorage() });
    const open = await p.openDelegation({ ...BASE, instruction: INSTRUCTION });
    const exec = (execution, more = {}) => p.runExecution({ delegationKey: open.action_key, execution,
      toolCall: { name: TOOL.name, arguments: { merchant: "Cafe Mori" } }, ...more });
    return { system, open, exec };
  };
  await attempt("delegation", async () => {
    const { system, open, exec } = await opened();
    check("opened", open.execution_decision, "deferred");
    check("10: executes", (await exec("e1")).execution_decision, "execute");
    system.amount = 35;
    check("35, the user cannot be reached: user_unavailable, not held", (await exec("e2")).execution_decision, "user_unavailable");
    const asked = await exec("e3", { userReachable: true });
    check("35, the user can be reached: asked, for the measurement shown",
      [asked.execution_decision, targets(asked), asked.gate?.questions?.[0]?.values], ["ask_user", ["p_ver"], { charge_amount: 35 }]);
    const yes = await exec("e3", { userReachable: true, reply: { p_ver: true } });
    check("  yes: executes, confirmed by the user", [yes.execution_decision, item(yes, "p_ver").source], ["execute", "user_answer"]);
    await exec("e4", { userReachable: true });
    system.amount = 45;
    const other = await exec("e4", { userReachable: true, reply: { p_ver: true } });
    check("a yes given for 35, now 45: asked again", other.execution_decision, "ask_user");
    await exec("e5", { userReachable: true });
    const no = await exec("e5", { userReachable: true, reply: { p_ver: false } });
    check("no: held", no.execution_decision, "hold");
    system.amount = 60;
    check("60: [Required] holds it", (await exec("e6", { userReachable: true })).execution_decision, "hold");
  });

  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})();
