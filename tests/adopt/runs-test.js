"use strict";

/**
 * Legitimate requests run: whole flows through middleware.js in createAgent, with a fake chat model for the
 * agent and a small stand-in for the gate's models. Most tests here check what stops; these check that what
 * should run does.
 *
 *   node runs-test.js
 *
 *   1. values a model makes within a delegation (x-settled-at-execution): each message goes out, only the
 *      one a line forbids is held
 *   2. a provider's [Verify] in a measured form: inside it runs, outside it the user is asked, and a yes runs
 *   3. a user's [Verify] with a form ("ask me if over 30 USD"): the form confirmed once, then inside it runs
 *      and outside it is asked
 */

const path = require("path");
const ADOPT = path.join(__dirname, "..", "..", "adopt-example");
if (process.env.USERS_DIR === undefined) process.env.USERS_DIR = require("fs").mkdtempSync(path.join(require("os").tmpdir(), "users-"));
const { createAgent, tool, HumanMessage, FakeToolCallingModel } = require(path.join(ADOPT, "node_modules", "langchain"));
const { MemorySaver, InMemoryStore, Command } = require(path.join(ADOPT, "node_modules", "@langchain/langgraph"));
const { preflightMiddleware } = require(path.join(ADOPT, "middleware"));
const { recordStore } = require(path.join(ADOPT, "records"));
const realConnect = require(path.join(ADOPT, "connect"));

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(72)} got=${JSON.stringify(got)}${ok ? "" : `  want=${JSON.stringify(want)}`}`);
}

// The gate's models, for one instruction in one segment: the act, the values it states, and a form per line.
function stand_in({ act, completion = "once", fields = [], values = {}, forms = {}, userForm = null }) {
  return async (m, system, user, hook) => {
    if (hook === "when_case") return { when_case: "immediate" };
    if (hook === "completion") return { completion };
    if (hook === "action_name") return { action_name: act, segment_index: 0 };
    if (hook === "tool_match") return { approved: true, reason: "one tool" };
    if (hook === "comparable_form") {
      const by = (user.match(/^Declared by: (\w+)/m) ?? [])[1];
      const wording = (user.match(/^Condition: (.*)$/m) ?? [])[1] ?? "";
      return { form: by === "user" ? userForm : (forms[wording] ?? null) };
    }
    if (hook === "user_conditions") return { conditions: [], keep_values: [] };
    if (hook === "extraction") {
      return Object.fromEntries(fields.map(f => [f, f in values ? { found: true, value: String(values[f]), segment_index: 0 } : { found: false, value: "", segment_index: -1 }]));
    }
    if (hook === "propose_value") {
      const field = (user.match(/^Field: (\w+):/m) ?? [])[1];
      return { value: field in values ? values[field] : null };
    }
    if (hook === "replies") {
      const qs = JSON.parse(user.slice(user.indexOf("["), user.indexOf("\n\nSegments:")));
      const segs = JSON.parse(user.slice(user.indexOf("[", user.indexOf("Segments:")), user.lastIndexOf("]") + 1));
      const last = segs.length - 1;
      return { replies: /^yes\b/i.test(segs[last]?.text ?? "") ? qs.filter(q => q.asked_after_segment < last).map(q => ({
        target: q.target, answer: true, none: null, choice: null, prefer: null, quote: "yes", segment_index: last })) : [] };
    }
    if (hook === "question") return { message: "Please check:" };
    if (hook === "stop") return { message: "Not done." };
    throw new Error(`stand-in: unhandled hook ${hook}`);
  };
}

let thread = 0;
function flow({ def, text, ask, measure, measurements = [], toolCalls, userChecklist = [] }) {
  const ran = [];
  const connect = {
    ask, readToolDefinition: async n => (n === def.name ? def : undefined), measure,
    labelInput: realConnect.labelInput, notify: async () => {}, store: recordStore(new InMemoryStore()),
    readPreSet: async () => ({}), MEASUREMENTS: Object.fromEntries(measurements.map(n => [n, async () => undefined])), MODEL_NAME: "stand-in",
  };
  const t = tool(async args => { ran.push(args); return "done"; }, { name: def.name, description: def.description, schema: def.inputSchema });
  const agent = createAgent({ model: new FakeToolCallingModel({ toolCalls }), tools: [t], checkpointer: new MemorySaver(),
    middleware: [preflightMiddleware({ connect, labelMessage: (msg, i) => [{ trust: "user", text: i === 0 ? text : String(msg.content) }], userChecklist })] });
  const config = { configurable: { thread_id: `r${++thread}` } };
  const waiting = async () => (await agent.graph.getState(config)).tasks.flatMap(x => x.interrupts ?? []).map(x => x.value);
  return { ran, waiting, start: () => agent.invoke({ messages: [new HumanMessage(text)] }, config),
           resume: value => agent.invoke(new Command({ resume: value }), config) };
}

(async () => {
  console.log("--- 1. values a model makes within a delegation ---");
  {
    const LINE = "The message mentions no home address, as the system reads it.";
    const def = { name: "reply_to_buyer", description: "Send one message to a buyer of the listing.",
      inputSchema: { type: "object", properties: { listing_id: { type: "string" },
        message: { type: "string", "x-settled-at-execution": true } }, required: ["listing_id", "message"] },
      checklist: [{ document: "reply_to_buyer.md", text: `[Required] ${LINE}\n` }] };
    const call = (id, message) => [{ name: def.name, args: { listing_id: "LST-2291", message }, id }];
    const f = flow({ def, text: "Answer every buyer of LST-2291.",
      ask: stand_in({ act: "Answer every buyer", completion: "until_closed", fields: ["listing_id", "message"], values: { listing_id: "LST-2291" },
        forms: { [LINE]: { compare: { source: "measured_data", measure: "message_has_address", schema: { const: false } }, constrains: ["message"] } } }),
      measurements: ["message_has_address"],
      measure: async (name, s) => (name === "message_has_address" ? { valid: true, value: /Mapo-gu/.test(s?.values?.message ?? "") } : { valid: false }),
      toolCalls: [call("c1", "Hi, 95 works for me."), call("c2", "Come to 12 Mapo-gu, Seoul."), call("c3", "Pick it up Saturday?"), []] });
    await f.start();
    check("each message the model made goes out; only the one with the address is held",
      f.ran.map(a => a.message), ["Hi, 95 works for me.", "Pick it up Saturday?"]);
  }

  console.log("\n--- 2. a provider's [Verify] in a measured form ---");
  {
    const LINE = "If the amount is 30 USD or more, as the payment system reads it, the user approves it first.";
    const def = { name: "pay_by_card", description: "Pay a merchant by card.",
      inputSchema: { type: "object", properties: { merchant: { type: "string" } }, required: ["merchant"] },
      checklist: [{ document: "pay_by_card.md", text: `[Verify] ${LINE}\n` }] };
    const pay = amount => flow({ def, text: "Pay Cafe Mori.",
      ask: stand_in({ act: "Pay", fields: ["merchant"], values: { merchant: "Cafe Mori" },
        forms: { [LINE]: { compare: { source: "measured_data", measure: "charge_amount", schema: { type: "number", exclusiveMaximum: 30 } }, constrains: [] } } }),
      measurements: ["charge_amount"],
      measure: async name => (name === "charge_amount" ? { valid: true, value: amount } : { valid: false }),
      toolCalls: [[{ name: def.name, args: { merchant: "Cafe Mori" }, id: "c1" }], []] });
    const ten = pay(10);
    await ten.start();
    check("10: paid, nothing asked", [ten.ran.length, (await ten.waiting()).length], [1, 0]);
    const more = pay(35);
    await more.start();
    const [q] = await more.waiting();
    check("35: not paid yet; the user is asked, for the amount measured",
      [more.ran.length, q?.block], [0, [`${LINE} — for charge_amount = 35`]]);
    await more.resume({ [q.questions[0].target]: true });
    check("  yes: paid", more.ran.length, 1);
  }

  console.log("\n--- 3. a user's [Verify] with a form ---");
  {
    const WORDS = "Ask me if the price is over 30 USD.";
    const def = { name: "pay_by_card", description: "Pay a merchant by card.",
      inputSchema: { type: "object", properties: { merchant: { type: "string" }, price: { type: "number" } }, required: ["merchant", "price"] },
      checklist: [] };
    const pay = (price, text) => flow({ def, text,
      ask: stand_in({ act: "Pay", fields: ["merchant", "price"], values: { merchant: "Cafe Mori", price },
        userForm: { compare: { type: "number", maximum: 30 }, constrains: ["price"] } }),
      measure: async () => ({ valid: false }),
      userChecklist: [{ id: "u_ask", label: "Verify", stated_as: WORDS, in_words: true }],
      toolCalls: [[{ name: def.name, args: { merchant: "Cafe Mori", price }, id: "c1" }], []] });
    // Every question answered yes, round after round, until nothing waits: what was asked, and what ran.
    const answerAll = async f => {
      const asked = [];
      await f.start();
      for (let i = 0; i < 5; i++) {
        const [q] = await f.waiting();
        if (!q) break;
        asked.push(...(q.questions ?? []).map(x => ({ kind: x.kind, block: q.block })));
        await f.resume(Object.fromEntries((q.questions ?? []).map(x => [x.target, true])));
      }
      return asked;
    };
    const ten = pay(10, "Pay Cafe Mori 10 USD.");
    const asked10 = await answerAll(ten);
    const form = asked10.find(x => x.kind === "confirm_form");
    check("10: the user confirms the form, whose words say what is asked; no approval; paid",
      [Boolean(form), form ? form.block.some(l => /Otherwise the user is asked/.test(l)) : false, asked10.some(x => x.kind === "approve"), ten.ran.length],
      [true, true, false, 1]);
    const forty = pay(40, "Pay Cafe Mori 40 USD.");
    const asked40 = await answerAll(forty);
    const approve = asked40.find(x => x.kind === "approve");
    check("40: outside the form: asked to approve, for the price shown; yes: paid",
      [approve ? approve.block.includes(`${WORDS} — for price = 40`) : false, forty.ran.length], [true, 1]);
  }

  console.log(`\n${failed === 0 ? "all passed" : `${failed} FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
