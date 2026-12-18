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
 *   3. a user's [Verify] with a comparison form on the call's own value ("ask me if over 30 USD"): what fits
 *      runs, what does not is asked, for the values shown. Kept in words, it is put into a form the user
 *      confirms, as a [Required] line is; with no form, the user approves it each time, as before.
 *   4. the same said in the instruction: "ask me if over 30 USD" is a [Verify] (asked later, outside its
 *      form), "don't if over 30 USD" stays a [Required], "ask me before paying" is approved each time, and a
 *      yes given now ("this one for 40, I approve it") is no condition at all: nothing is asked again.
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

  heading("3. a user's [Verify] with a comparison form");
  const PRICED = { name: "pay_by_card", description: "Pay a merchant by card.", inputSchema: { type: "object",
    properties: { merchant: { type: "string" }, price: { type: "number" } }, required: ["merchant", "price"] } };
  const ASK30 = { id: "u_ask", label: "Verify", stated_as: "Ask me if the price is over 30 USD.", constrains: ["price"],
    compare: { type: "number", maximum: 30 } };
  const pricedText = p => `Pay Cafe Mori ${p} USD.`;
  const pricedHooks = (price, over = {}) => withPorts({
    classifyWhenCase: () => "immediate", classifyCompletion: () => "once",
    extractUserActionName: locatedActionName(), confirmToolNameMatchesIntent: () => ({ approved: true, reason: "one tool" }),
    extractFromInstruction: f => {
      const t = pricedText(price), w = f === "merchant" ? "Cafe Mori" : f === "price" ? String(price) : null;
      return w ? { value: f === "price" ? price : w, segment_index: 0, span: [t.indexOf(w), t.indexOf(w) + w.length] } : { none: "absent" };
    },
    readReplies: () => ({ none: "absent" }), buildActionKey: () => "u:pay_by_card:k3",
    getProviderConditions: () => [],
    verifyUserChecklistItem: (it, ctx) => {
      const f = (ctx.fields ?? []).find(x => x.name === "price");
      if (f?.status !== "known" || typeof it.compare?.maximum !== "number") return { status: "unverified", source: null };
      return { status: f.value <= it.compare.maximum ? "verified" : "unmet", source: f.source, note: `price=${f.value}` };
    },
    validateFieldSchema: () => null, validatePayload: () => null,
    ...over,
  }, { tool: PRICED });
  const userItem = (r, id = "u_ask") => (r?.user_checklist ?? []).find(i => i.id === id) ?? {};
  await attempt("immediate", async () => {
    const run = async (price, answer) => {
      const storage = memStorage(), h = pricedHooks(price);
      const instruction = [{ trust: "user", text: pricedText(price) }];
      const base = { userId: "u", toolCall: { name: PRICED.name }, userChecklist: [ASK30] };
      const first = await createPreflight({ hooks: askRound(h), storage }).runPreflightAndRecord({ ...base, instruction });
      if (answer === undefined) return { first };
      const reply = answerRound(h, instruction, { checklistAnswers: { u_ask: answer } });
      return { first, second: await createPreflight({ hooks: reply.hooks, storage }).runPreflightAndRecord({ ...base, instruction: reply.instruction }) };
    };
    const ten = await run(10);
    check("10: inside what the line lets through: executes, nothing asked", [ten.first.execution_decision, userItem(ten.first).status, targets(ten.first)], ["execute", "verified", []]);
    const forty = await run(40);
    check("40: outside it: the user is asked, for the price shown, not held",
      [forty.first.execution_decision, userItem(forty.first).status, targets(forty.first), (forty.first.gate?.questions ?? [])[0]?.shown],
      ["ask_user", "unverified", ["approve:u_ask"], { price: 40 }]);
    const yes = await run(40, true);
    check("  yes: executes, confirmed by the user", [yes.second.execution_decision, userItem(yes.second).status, userItem(yes.second).source], ["execute", "verified", "user_answer"]);
    const no = await run(40, false);
    check("  no: held", [no.second.execution_decision, userItem(no.second).status], ["hold", "unmet"]);
    const req = { ...ASK30, id: "u_req", label: "Required", stated_as: "Nothing over 30 USD." };
    const held = await createPreflight({ hooks: pricedHooks(40), storage: memStorage() })
      .runPreflightAndRecord({ userId: "u", toolCall: { name: PRICED.name }, userChecklist: [req], instruction: [{ trust: "user", text: pricedText(40) }] });
    check("the same form as [Required]: held", held.execution_decision, "hold");
  });
  await attempt("delegation", async () => {
    const p = createPreflight({ hooks: pricedHooks(40, { classifyCompletion: () => "until_closed" }), storage: memStorage() });
    const open = await p.openDelegation({ userId: "u", toolCall: { name: PRICED.name }, userChecklist: [ASK30], instruction: [{ trust: "user", text: pricedText(40) }] });
    const exec = (execution, price, more = {}) => p.runExecution({ delegationKey: open.action_key, execution,
      toolCall: { name: PRICED.name, arguments: { merchant: "Cafe Mori", price } }, ...more });
    check("opened", open.execution_decision, "deferred");
    const asked = await exec("e1", 40, { userReachable: true });
    check("40, the user can be reached: asked, for the price shown", [asked.execution_decision, targets(asked), asked.gate?.questions?.[0]?.values], ["ask_user", ["u_ask"], { price: 40 }]);
    const yes = await exec("e1", 40, { userReachable: true, reply: { u_ask: true } });
    check("  yes: executes", [yes.execution_decision, userItem(yes).source], ["execute", "user_answer"]);
  });
  await attempt("kept in words", async () => {
    // The line as the user's file holds it: words alone. A model proposes a form, the user confirms it.
    const WORDS = { id: "u_words", label: "Verify", stated_as: "Ask me if the price is over 30 USD.", in_words: true };
    const proposals = [];
    const propose = req => { proposals.push(req.label); return req.declared_by === "user" ? { compare: { type: "number", maximum: 30 }, constrains: ["price"] } : undefined; };
    const storage = memStorage();
    const said = pricedText(40);
    const replies = byTarget => (instr, questions) => questions.flatMap(q => byTarget[q.target] === undefined ? []
      : [{ target: q.target, answer: byTarget[q.target], quote: "yes", segment_index: instr.length - 1, span: [0, 3] }]);
    const round = async (instruction, over = {}) => createPreflight({ hooks: pricedHooks(40, { proposeComparableForm: propose, ...over }), storage })
      .runPreflightAndRecord({ userId: "u", toolCall: { name: PRICED.name }, userChecklist: [WORDS], instruction });
    const r1 = await round([{ trust: "user", text: said }]);
    check("first: the form is proposed, as the line's [Verify], and the user is asked to confirm it",
      [(r1.gate?.questions ?? []).map(q => q.kind), proposals.at(-1)], [["confirm_form"], "Verify"]);
    check("  the words shown say what is asked, not only what holds",
      /approves it|asked/.test((r1.gate?.questions ?? [])[0]?.text ?? ""), true);
    const formTarget = (r1.gate?.questions ?? [])[0]?.target;
    const r2 = await round([{ trust: "user", text: said }, { trust: "user", text: "yes" }], { readReplies: replies({ [formTarget]: true }) });
    check("form confirmed; 40 is outside it: the user is asked to approve 40",
      [r2.execution_decision, (r2.gate?.questions ?? []).map(q => q.target), userItem(r2, "u_words").status], ["ask_user", ["approve:u_words"], "unverified"]);
    const r3 = await round([{ trust: "user", text: said }, { trust: "user", text: "yes" }, { trust: "user", text: "yes" }],
      { readReplies: replies({ "approve:u_words": true }) });
    check("  yes: executes, and the line stays [Verify] (no relabel)",
      [r3.execution_decision, userItem(r3, "u_words").source, (r3.keep?.proposals ?? r3.keep_proposals ?? []).filter(k => k.kind === "relabel").length],
      ["execute", "user_answer", 0]);
    const none = req => (req.declared_by === "user" ? null : undefined);
    const n1 = await createPreflight({ hooks: pricedHooks(10, { proposeComparableForm: none }), storage: memStorage() })
      .runPreflightAndRecord({ userId: "u", toolCall: { name: PRICED.name }, userChecklist: [{ ...WORDS, stated_as: "I approve every payment." }],
        instruction: [{ trust: "user", text: pricedText(10) }] });
    check("no form fits (\"I approve every payment\"): approved each time, as before",
      [n1.execution_decision, (n1.gate?.questions ?? []).map(q => q.kind)], ["ask_user", ["approve"]]);
  });

  heading("4. said in the instruction");
  {
    // What the model reading the user's conditions returns, by phrase (kind from the user's words), and the
    //   form a model proposes for it. Every question is answered yes, round after round.
    const said = async (price, phrase, kind) => {
      const text = `${pricedText(price)}${phrase ? " " + phrase : ""}`;
      const labels = [];
      const propose = req => { labels.push(req.label); return /over 30/.test(req.wording) ? { compare: { type: "number", maximum: 30 }, constrains: ["price"] } : null; };
      const extract = () => (phrase && kind ? [{ quote: phrase, segment_index: 0, span: [text.indexOf(phrase), text.indexOf(phrase) + phrase.length], constrains: ["price"], kind }] : { none: "absent" });
      const storage = memStorage();
      const instruction = [{ trust: "user", text }];
      const asked = [];
      let r;
      for (let round = 0; round < 4; round++) {
        const prior = asked.at(-1) ?? [];
        r = await createPreflight({ hooks: pricedHooks(price, { extractUserConditions: extract, proposeComparableForm: propose,
          readReplies: (instr, questions) => questions.flatMap(q => prior.some(p => p.target === q.target)
            ? [{ target: q.target, answer: true, quote: "yes", segment_index: instr.length - 1, span: [0, 3] }] : []) }), storage })
          .runPreflightAndRecord({ userId: "u", toolCall: { name: PRICED.name }, userChecklist: [], instruction });
        if (r.execution_decision !== "ask_user") break;
        asked.push((r.gate?.questions ?? []).map(q => ({ target: q.target, kind: q.kind })));
        instruction.push({ trust: "user", text: "yes" });
      }
      return { decision: r.execution_decision, asked: asked.map(qs => qs.map(q => q.kind)), labels,
               item: (r.user_checklist ?? []).find(i => i.stated_as === phrase) ?? {} };
    };
    const ASK = "Ask me if it is over 30 USD.";
    const a25 = await said(25, ASK, "verify");
    check("\"ask me if over 30\", 25: the form confirmed, then runs without asking",
      [a25.decision, a25.asked, a25.labels.at(-1)], ["execute", [["confirm_form"]], "Verify"]);
    const a40 = await said(40, ASK, "verify");
    check("\"ask me if over 30\", 40: the form confirmed, then asked to approve 40; yes runs",
      [a40.decision, a40.asked, a40.item.source], ["execute", [["confirm_form"], ["approve"]], "user_answer"]);
    const d40 = await said(40, "Don't do it if it is over 30 USD.", "condition");
    check("\"don't if over 30\", 40: a [Required]: the form confirmed, then held, nothing more asked",
      [d40.decision, d40.asked], ["hold", [["confirm_form"]]]);
    const b40 = await said(40, "Ask me before paying.", "verify");
    check("\"ask me before paying\": no form, approved for the values shown",
      [b40.decision, b40.asked, b40.item.source], ["execute", [["approve"]], "user_answer"]);
    const y40 = await said(40, "Take this one, I approve it.", null);
    check("\"this one, I approve it\": no condition read, so nothing is asked again", [y40.decision, y40.asked], ["execute", []]);
  }

  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})();
