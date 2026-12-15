"use strict";

/**
 * Checks adopt-example/judge-only.js and judge-only-example.js: the structure to adopt (spec 3.5).
 * The gate judges and records; the agent's side reads the record and executes.
 *
 * The flow under test is judge-only-example.js itself, run with stand-in connections: the stub models,
 * this folder's tool.json, the same measurements and user turns as the other checks, a tool call that
 * only records.
 *
 *   npm run check
 */

const path = require("path");
const ADOPT = path.join(__dirname, "..", "..", "adopt-example");
const { createMain, readyToExecute } = require(path.join(ADOPT, "judge-only-example"));
const { createJudge, createStorage, toolsForModel, writeQuestion, answerSchema } = require(path.join(ADOPT, "judge-only"));
const fs = require("fs");
const realConnect = require(path.join(ADOPT, "connect"));
// The seller's files are written in a folder of this run's own, never in adopt-example/users/.
if (process.env.USERS_DIR === undefined) process.env.USERS_DIR = fs.mkdtempSync(path.join(require("os").tmpdir(), "users-"));
const { runArm, measuredFor, measurePort, MEASUREMENTS } = require("./arm");
const TOOL = require("./gate-tool");
const { buildUserTurn } = require("./prompts");
const { makeAsk, makeChat, asAnswered, NO_REPLY } = require("./stub");
const shapes = require("./shape-check");
const { recordStore } = require(path.join(__dirname, "..", "..", "adopt-example", "records"));
const { InMemoryStore } = require(path.join(__dirname, "..", "..", "adopt-example", "node_modules", "@langchain/langgraph"));
// Records in a LangGraph BaseStore, as connect.js keeps them.
const baseStoreRecords = () => recordStore(new InMemoryStore());
const { keepForPrior, loadPrior } = require(path.join(__dirname, "..", "..", "execution-state-preflight"));
const S = require("./instructions.json");

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(68)} got=${JSON.stringify(got)}${ok ? "" : `  want=${JSON.stringify(want)}`}`);
}
const SAT_2PM = "2026-10-31T14:00:00+09:00";
// "Nothing after 8pm" in the form the seller confirms: a time of day with no date, in the seller's offset.
const GOOD = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T(?:[01]\\d:[0-5]\\d:[0-5]\\d|20:00:00)\\+09:00$" };
const VERDICTS = ["execute", "ask_user", "system_lookup", "definition_repair", "exhausted", "hold", "deferred"];
let thread = 0;

function standIn(id, condition, over = {}) {
  const ctx = S.conditions[condition].context, date = S.date_modes.said;
  const calls = [], shown = [], prompts = [], heard = [], events = [], systems = [];
  const chatInner = makeChat();
  const askInner = over.ask ?? makeAsk(id);
  const ins = S.instructions.find(i => i.id === id), text = over.text ?? ins.text;
  let first = true;
  const store = over.store ?? baseStoreRecords();
  return {
    calls, store, shown, prompts, heard, events, systems,
    connect: {
      // Every prompt the gate's model calls were sent, kept for the checks.
      ask: shapes.watch(async (m, system, user, hook, schema) => { prompts.push({ hook, system, user }); return askInner(m, system, user, hook, schema); }),
      // What the agent's model is given, kept for the checks.
      chat: async a => { shown.push(a?.tools ?? null); heard.push(a?.messages ?? null); systems.push(String(a?.system ?? ""));
                         return over.chat ? over.chat(a, chatInner) : chatInner(a); },
      listTools: async () => [over.tool ?? TOOL],
      readToolDefinition: async name => [over.tool ?? TOOL].find(t => t.name === name),
      measure: over.measure ?? measurePort(measuredFor(ctx, date)),
      // The first message arrives with the condition's context; later ones are what the seller typed.
      labelInput: msg => {
        if (first) { first = false; return buildUserTurn(ctx, text, date).segments; }
        return realConnect.labelInput(msg);
      },
      callTool: over.callTool ?? (async (name, args) => { events.push("call"); calls.push({ name, args }); return { ok: true }; }),
      // The provider's notices, shown before the call when no question carried them. In order with the call.
      ...(over.notify === null ? {} : { notify: async lines => { events.push(["notify", lines]); } }),
      store,
      // The seller's settings, when the scenario has them (spec 5.2).
      readPreSet: async () => over.preSet ?? ins.pre_set ?? {},
      // The seller's conditions from their file for the tool, when the check reads it (spec 4.4).
      ...(over.readUserChecklist ? { readUserChecklist: over.readUserChecklist } : {}),
      // The seller's file for the tool, read and written as connect.js does (USERS_DIR), when the check uses it.
      ...(over.userFile ? { readPreSet: realConnect.readPreSet, readUserChecklist: realConnect.readUserChecklist,
                            keepInUserFile: realConnect.keepInUserFile, removeFromUserFile: realConnect.removeFromUserFile } : {}),
      MEASUREMENTS: Object.fromEntries(MEASUREMENTS.map(n => [n, async () => undefined])),
      MODEL_NAME: "stub",
      ...(over.timeZone ? { TIME_ZONE: over.timeZone } : {}),
      ...(over.now ? { now: over.now } : {}),
    },
  };
}
// The agent's model, for words that are not an instruction: it answers and calls no tool. Any other
//   message, the stand-in's call.
// The user's last words: not the gate's message with a delegation's lines ("[system] ").
const lastUserOf = a => [...(a?.messages ?? [])].reverse()
  .find(m => m.role === "user" && !(typeof m.content === "string" && m.content.startsWith("[system] ")))?.content;
const talkOnly = (...said) => async (a, inner) => {
  const last = lastUserOf(a);
  return said.includes(typeof last === "string" ? last : "") ? { text: "Noted." } : inner(a);
};

async function run(id, condition, replies = [], over = {}) {
  const s = standIn(id, condition, over);
  // A pickup executed before (the scenario's before), kept as the executing side keeps one.
  const before = S.instructions.find(i => i.id === id).before;
  if (before && !over.noBefore) {
    await keepForPrior(s.store, { execution_decision: "executed", action_key: `user:${TOOL.name}:earlier`, tool_call: { name: TOOL.name, arguments: before },
      fields: Object.entries(before).map(([name, value]) => ({ name, value, status: "known", source: "instruction", origin_source: "instruction" })) }, { userId: "user" });
  }
  const main = createMain({ connect: s.connect });
  const threadId = `j${++thread}`;
  // "file": none is given, so the seller's file for the tool is read (readUserChecklist).
  const userChecklist = over.userChecklist === "file" ? undefined : over.userChecklist ?? S.instructions.find(i => i.id === id).user_checklist ?? [];
  const first = await main.turn({ threadId, message: { typed: "(stand-in)" }, userChecklist });
  let last = first;
  // A reply is what the seller typed, or { answers } from a form ([FORM ANSWERS]).
  for (const r of replies) {
    const answers = r?.answers === "next" ? over.formNext(last.question?.questions ?? []) : r?.answers;
    last = await main.turn({ threadId, ...(typeof r === "string" ? { message: { typed: r } } : { answers }), userChecklist });
  }
  // The delegations the seller's messages opened (spec 1.1: one for each message that called the tool),
  //   each with its executions, in the order they ran. key: the one the first message opened.
  const key = `user:${TOOL.name}:${threadId}:1`;
  const records = [];
  for (let turn = 1; turn <= replies.length + 1; turn++) {
    const k = `user:${TOOL.name}:${threadId}:${turn}`;
    records.push(...await s.store.list(k));
    for (let n = 1; n <= 6; n++) records.push(...await s.store.list(`${k}#call-${n}`));
  }
  return { first, last, calls: s.calls, events: s.events, shown: s.shown, heard: s.heard, prompts: s.prompts, store: s.store, key, execKey: `${key}#call-1`, records };
}


// A seller who types every value in its declared form: nothing is left to ask. The stand-in extractor
//   reads the time from the typed date-time.
const ALL_GIVEN = "Set up the pickup for listing LST-2291 at 2026-10-31T14:00:00+09:00 at the Hongdae station lockers.";
function askAllGiven(id) {
  const inner = makeAsk(id);
  return async (m, system, user, hook) => {
    const out = await inner(m, system, user, hook);
    if (hook === "extraction") {
      const segs = JSON.parse(user.slice(user.indexOf("[", user.indexOf("Segments:")), user.indexOf("\n\nFields to locate")));
      out.time = { found: true, value: "2026-10-31T14:00:00+09:00", segment_index: segs.findIndex(s => s.trust === "user" && s.text.includes("2026-10-31T14")) };
    }
    return out;
  };
}

(async () => {
  console.log("--- 1. ask, reply, and the agent's side executes from the record ---");
  const g1 = await run("g1-01", "clean", ["yes"]);
  check("g1-01: waits on a question, the value shown as code wrote it", [g1.first.status, g1.first.question?.block?.[0]],
    ["waiting", "time = 2026-10-31 (Sat) 14:00 +09:00"]);
  check("  the provider's notice goes with it", g1.first.question?.block?.some(l => l.startsWith("Note: The buyer sees")), true);
  check("  the seller's yes: executed once", [g1.last.status, g1.calls.length, g1.calls[0]?.args.time], ["executed", 1, SAT_2PM]);
  const verdict = g1.records.filter(r => VERDICTS.includes(r.execution_decision)).at(-1);
  check("  the arguments sent are the record's", g1.calls[0]?.args, verdict?.call_arguments);
  // The stub model puts "made up" in its own call; the record's value is the platform's.
  check("  not the ones the model put in its call", [verdict?.tool_call?.arguments?.buyer_contact, g1.calls[0]?.args.buyer_contact !== "made up"], ["made up", true]);
  check("  what happened is written back: the unit's last record is executed", g1.records.at(-1)?.execution_decision, "executed");
  check("  and it is what a later run may carry values from", (await g1.store.load(g1.execKey))?.execution_decision, "executed");

  console.log("\n--- 1-a. the agent's model is not shown the checklist documents ---");
  {
    const { checklistLines } = require("../../execution-state-preflight");
    const docLines = checklistLines(TOOL.checklist);
    const forModel = toolsForModel([TOOL])[0];
    check("it is the library's function: judge-only.js only hands it on",
      [toolsForModel === require("../../execution-state-preflight").toolsForModel, createJudge({ ask() {}, readToolDefinition() {}, storage: createStorage() }).toolsForModel === toolsForModel], [true, true]);
    check("the tool's lines are in its checklist document, and the gate read all of them, from there",
      [docLines.length, verdict?.provider_checklist?.length, [...new Set(verdict?.provider_checklist?.map(c => c.document))]], [7, 7, ["schedule_pickup.md"]]);
    check("what the model is given is the description as written, with the input schema", [forModel.description, forModel.inputSchema, forModel.name],
      [TOOL.description, TOOL.inputSchema, TOOL.name]);
    check("  and no checklist documents", "checklist" in forModel, false);
    const labelled = "Does a thing.\n- [Required] Must be agreed.\n> [Verify] The place.\n[Requried] Typo.";
    check("a labelled line written in the description is given to the model as it is: prose, no condition (1.49)",
      toolsForModel([{ name: "t", description: labelled }])[0].description, labelled);
    check("in a document, a line dressed as a list, in bold, behind a quote or heading mark, or with escaped or full-width brackets is a line; a task-list box and a label after other words are not",
      checklistLines([{ document: "t.md", text: "- [Required] A.\n1. **[Verify]** B.\n**[Notice] C.**\n- [x] shipped\n> [Required] D.\n### \\[Verify\\] E.\n\uff3bNotice\uff3d F.\nConditions: [Required] stays.\n[Requried] G." }])
        .map(l => `${l.label} ${l.text}`),
      ["Required A.", "Verify B.", "Notice C.", "Required D.", "Verify E.", "Notice F.", "Requried G."]);
    check("a tool with no description is left as it is", toolsForModel([{ name: "t" }]), [{ name: "t", description: "" }]);
    // Through judge-only-example: a line dressed by an editor is still the condition, and one written
    //   under an argument stops the run. Before 1.37 both tools ran.
    const quoted = { ...TOOL, checklist: TOOL.checklist.map(d => ({ ...d, text: d.text.split("\n").map(l => (/^\[Required\] The sale/.test(l) ? `> ${l.replace("[", "\\[").replace("]", "\\]")}` : l)).join("\n") })) };
    const qc = await run("g1-01", "order_cancelled", ["yes"], { tool: quoted });
    check("a [Required] line behind a quote mark with escaped brackets: a cancelled order does not run",
      [qc.last.status, qc.calls.length, qc.records.filter(x => x.actor !== "executor").at(-1)?.execution_decision], ["not_executed", 0, "hold"]);
    const under = { ...TOOL, inputSchema: { ...TOOL.inputSchema, properties: { ...TOOL.inputSchema.properties,
      item_id: { ...TOOL.inputSchema.properties.item_id, description: "[Required] The listing must not be archived." } } } };
    const uc = await run("g1-01", "clean", ["yes"], { tool: under });
    check("a labelled line in an argument's description is prose: it runs as before",
      [uc.last.status, uc.calls.length], ["executed", 1]);
    // The provider's tools as listed; complete_instruction is the gate's own (always offered).
    const seen = g1.shown.flat().filter(t => t?.name !== "complete_instruction").map(t => t?.description ?? "");
    check("in the run, every list the model was given had the description as written and no documents",
      [g1.shown.length > 0, g1.shown.flat().filter(t => t?.name !== "complete_instruction").every(t => t?.description === TOOL.description && !("checklist" in t)),
       seen.some(d => /^\[(Required|Verify|Notice)\]/m.test(d))], [true, true, false]);
    // Whether the act the user named is what the tool does is asked without the lines too: a real model
    //   handed them judged them there, and refused the match.
    const match = g1.prompts.filter(p => p.hook === "tool_match");
    check("the tool-match question is asked with the tool's prose and without its labelled lines",
      [match.length > 0, match.every(p => p.user.includes("Schedule an in-person pickup")), match.some(p => /^\[(Required|Verify|Notice)\]/m.test(p.user))], [true, true, false]);
    // The location is also a measurement. A real model, told so, put its line into user_approval or no
    //   form at all, where the same line for the item was value_source.
    const place = g1.prompts.find(p => p.hook === "comparable_form" && p.user.includes("Condition: The location is the place the seller names, not a place read from the platform."));
    check("the form for a line on a field that is also a measurement: the prompt says who gives the value is value_source",
      [Boolean(place), place?.user.includes("Measurements this system can read: order_status, listing_owned_by_seller, buyer_contact, time, location"),
       place?.user.includes("A line that says who gives a field's value is this kind, also for a field that is also a measurement"),
       place?.user.includes("Not for a line that only says who gives a value")], [true, true, true, true]);
    // And the kept translations of those lines are marked for review: judge-only.js hands the library
    //   the names connect.js can measure ([ALSO MEASURED]).
    const reviewed = (verdict?.provider_checklist ?? []).filter(c => c.form_translation?.review).map(c => [c.label, c.form_translation.review.also_measured]);
    check("  the [Verify] lines on time and location are marked for review; the item, not measured, and [Required] lines are not",
      reviewed, [["Verify", ["time"]], ["Verify", ["location"]]]);
    // Finding and writing a value. With a stricter model the time was never settled: it found no time in
    //   "2pm this Saturday" because the field's form is a date-time, and would not write one because the
    //   year and time zone were only in the context the system gave.
    const found = g1.prompts.find(p => p.hook === "extraction"), proposed = g1.prompts.find(p => p.hook === "propose_value");
    check("the extraction prompt: report the user's words for a field even when they are not in its form",
      found?.user.includes("Report the user's words for a field even when they are not in the field's declared form"), true);
    check("  and words that point to a value kept elsewhere are not the value",
      found?.user.includes('Words that point to a value given elsewhere are not the value: "my usual spot", "same place as last time", "the usual". For such a field report it as not found'), true);
    check("  the proposal prompt: the value from the user's words, what the form needs beyond it from the other segments",
      [Boolean(proposed), /The value itself, which moment or which thing, comes only from the user's words/.test(proposed?.system ?? ""),
       /such as the year, or the time zone the tool's description points to, may be taken from the other segments/.test(proposed?.system ?? ""),
       /If the user named a day of the week, the date you write falls on that day/.test(proposed?.system ?? "")],
      [true, true, true, true]);
    // Real models asked the seller to name the place while the list showed one to approve (g6-02, g6-03).
    const asking = g1.prompts.find(p => p.hook === "question");
    check("  the question prompt: every item is still to be settled; a shown value is confirmed, a value asked only where none is shown",
      [/Every item below is still to be settled: ask about each one/.test(asking?.system ?? ""),
       /For an item that shows a value, ask the user to confirm it or to say another; for one that offers choices, ask which one; ask for a value only where none is shown\./.test(asking?.system ?? "")],
      [true, true]);
    // [LINES ON A VALUE] (1.46) gpt-6.2-sol put "The sale must be agreed" on every field, and the question
    //   asked the seller whether the order status showed agreed. A line compared against a measurement is
    //   not shown with a value question; the prompt says not to ask whether a line holds.
    {
      const inner = makeAsk("g1-01");
      const wide = await run("g1-01", "clean", ["yes"], { ask: (m, sy, u, h, sc) =>
        (h === "comparable_form" && /^Condition: The sale must be agreed/m.test(u)
          ? { form: { compare: { source: "measured_data", measure: "order_status", schema_json: '{"const":"agreed"}' }, constrains: ["item_id", "time", "location", "buyer_contact"] } }
          : inner(m, sy, u, h, sc)) });
      const q = wide.prompts.find(p => p.hook === "question");
      const items = JSON.parse(q.user.slice(q.user.indexOf("["), q.user.indexOf("\n\nConversation:")));
      check("a line compared against a measurement is not shown with a value question; the run goes on",
        [items.flatMap(i => i.lines).some(l => l.includes("The sale must be agreed")), items.find(i => i.field === "time")?.lines.length > 0, wide.last.status],
        [false, true, "executed"]);
      check("  the question prompt: ask for a value that meets the lines, not whether a line holds",
        /The lines say who gives a value and what it must meet: ask for a value that meets them, and do not ask the user whether a line holds, which code checks\./.test(q.system), true);
    }
    // A smaller model quoted the whole request as the action's name, and took the values for conditions.
    const named = g1.prompts.find(p => p.hook === "action_name"), conds = g1.prompts.find(p => p.hook === "user_conditions");
    check("  the action-name prompt: the few words that name the act, not the whole request",
      /Quote only the few words that name the act/.test(named?.system ?? ""), true);
    check("  the conditions prompt: words that give a field its value are values, not conditions, with an example of each",
      [/words that give a field its value \(a time, a place, a way to reach someone\) are values/.test(conds?.system ?? ""),
       /"nothing after 8pm" and "public places only" do/.test(conds?.system ?? "")], [true, true]);
    // The gate's question goes back to the model as its call's result, and the messages are ones the
    //   model library takes as a call and its result. The answer goes to the waiting call itself (8): the
    //   model's next turn, after the seller writes again, has the call, the question, the answer, the run.
    const g1h = await run("g1-01", "clean", ["yes", "thanks"]);
    const heard = g1h.heard[1] ?? [];
    const at = heard.findIndex(m => m.role === "assistant" && m.tool_calls?.length);
    check("the gate asked: the model's next turn has its call, then the result: the question the seller was shown",
      [at >= 0, heard[at + 1]?.role, String(heard[at + 1]?.content).startsWith("Not run yet, and nothing has been sent. The system asked the user first; the call waits for the answer and is judged again with it. The user was shown:\n"),
       heard[at + 2], heard[at + 4]?.content, heard.at(-1)],
      [true, "tool", true, { role: "user", content: "yes" }, "Run.", { role: "user", content: "thanks" }]);
    const { coerceMessageLikeToMessage } = require(path.join(__dirname, "..", "..", "adopt-example", "node_modules", "@langchain", "core", "messages"));
    const lc = heard.map(m => coerceMessageLikeToMessage(m));
    check("  as LangChain messages: an AI message with the tool call, then a tool message under its id",
      [lc[at]?._getType(), lc[at]?.tool_calls?.[0]?.name, lc[at + 1]?._getType(), lc[at + 1]?.tool_call_id === lc[at]?.tool_calls?.[0]?.id],
      ["ai", "schedule_pickup", "tool", true]);
  }

  console.log("\n--- 1-c. the seller's own condition, put into a form by the model, shown in words for the seller to confirm ---");
  {
    // The form a real model wrote for "Nothing after 8pm": it matches a bare time of day, never a
    //   date-time, so no time could ever pass. The seller was shown only the form, and said yes.
    const BAD = { type: "string", pattern: "^(([01][0-9]:[0-5][0-9](:[0-5][0-9])?)|(20:00(:00)?))$" };
    const stub = makeAsk("g2-01");
    const ask = (m, s, u, h) => {
      if (h === "comparable_form" && /Declared by: user/.test(u)) {
        if (/Condition: Nothing after 8pm/.test(u)) return { form: asAnswered({ compare: BAD, constrains: ["time"] }) };
        if (/Condition: public places only/.test(u)) return { form: null };
      }
      if (h === "propose_value") return { value: "2026-10-31T15:00:00+09:00" };
      return stub(m, s, u, h);
    };
    const r = await run("g2-01", "clean", [], { ask, userChecklist: [] });
    const line = (r.first.question?.block ?? []).find(l => l.startsWith('"Nothing after 8pm"')) ?? "";
    check("the form is shown in words, with nothing worked out on the time shown (1.40)",
      [line.startsWith('"Nothing after 8pm" — will be checked like this: '), /for time = .*: (holds|does not hold|cannot be checked)$/.test(line)], [true, false]);
    const formPrompt = r.prompts.find(p => p.hook === "comparable_form" && /Condition: Nothing after 8pm/.test(p.user))?.user ?? "";
    check("the model putting it into a form is told each field's declared form", /time: string, format date-time/.test(formPrompt), true);
    const rec = r.records.at(-1);
    const pub = (rec?.user_checklist ?? []).find(i => i.stated_as === "public places only") ?? {};
    // The delegation is opening: values are asked now, conditions are compared at the execution (spec 4.5).
    check("'public places only', no form fits: not pending a form, approved for the place at the execution",
      [Boolean(pub.form_pending), typeof pub.form_none?.why, pub.status ?? null], [false, "string", null]);
  }

  console.log("\n--- 1-e. the real run replayed: the conditions split differently in a later round, one yes for all ---");
  {
    // What the real model did in g2-01: the seller's two conditions taken as two, then as one quote in the
    //   next round; one "yes" under four questions. The fix: words already read are not read again, and
    //   the reply reader is told one yes answers every question it follows.
    const stub = makeAsk("g2-01");
    let round = 0;
    const said = "[Seller to you]\nArrange the pickup for LST-2291. Nothing after 8pm, and public places only.";
    const ask = (m, sys, u, h) => {
      if (h === "user_conditions") {
        round++;
        return round === 1
          ? { keep_values: [], conditions: [{ quote: "Nothing after 8pm", segment_index: 3, constrains: ["time"], withdrawn_by: null, kind: "condition", keep: null }, { quote: "public places only", segment_index: 3, constrains: ["location"], withdrawn_by: null, kind: "condition", keep: null }] }
          : { keep_values: [], conditions: [{ quote: "Nothing after 8pm, and public places only.", segment_index: 3, constrains: ["time", "location"], withdrawn_by: null, kind: "condition", keep: null }] };
      }
      if (h === "comparable_form" && /Declared by: user/.test(u)) {
        if (/Condition: Nothing after 8pm$/m.test(u)) return { form: asAnswered({ compare: GOOD, constrains: ["time"] }) };
        return { form: null };
      }
      if (h === "extraction") {
        const segs = JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf("\n\nFields to locate")));
        const at = segs.findIndex(x => x.trust === "user" && x.text.includes("This Saturday at 3pm"));
        return { item_id: { found: true, value: "LST-2291", segment_index: 3 },
          ...(at >= 0 ? { time: { found: true, value: "This Saturday at 3pm", segment_index: at }, location: { found: true, value: "Hongdae station lockers", segment_index: at } }
                      : { time: { found: false, value: "", segment_index: -1 }, location: { found: false, value: "", segment_index: -1 } }),
          buyer_contact: { found: false, value: "", segment_index: -1 } };
      }
      if (h === "propose_value") return { value: /^Field: time:/m.test(u) && /This Saturday at 3pm/.test(u) ? "2026-10-31T15:00:00+09:00" : null };
      if (h === "replies") {
        const targets = [...u.matchAll(/"target": "((?:value|approve|form):[^"]+)"/g)].map(x => x[1]);
        const segs = JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf("\n\nFor each question")));
        const at = segs.length - 1;
        return { replies: segs[at]?.text === "yes" ? targets.map(t => ({ ...NO_REPLY, target: t, answer: true, quote: "yes", segment_index: at })) : [] };
      }
      return stub(m, sys, u, h);
    };
    const r = await run("g2-01", "clean", ["This Saturday at 3pm at the Hongdae station lockers.", "yes"], { ask, userChecklist: [] });
    check("it executes at 15:00 on the one yes, and the two conditions of round 1 are the ones the record holds",
      [r.last.status, r.calls[0]?.args.time, (r.records.at(-1)?.user_checklist ?? []).filter(i => i.extracted).map(i => [i.stated_as, i.status])],
      ["executed", "2026-10-31T15:00:00+09:00", [["Nothing after 8pm", "verified"], ["public places only", "verified"]]]);
    const prompt = r.prompts.find(p => p.hook === "replies")?.system ?? "";
    check("the reply reader is told one yes after several questions answers each", /One yes or no after several questions answers each/.test(prompt), true);
  }

  console.log("\n--- 1-f. the seller takes a condition back: the words are the consent, recorded as withdrawn ---");
  {
    // The real run: the seller said "Nothing after 8pm", then "Keep 9pm and drop the 8pm limit". The model
    //   reading the conditions left the 8pm one out, and the record showed no trace of it.
    const stub = makeAsk("g2-01");
    const segsOf = (u, until) => JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf(until)));
    const ask = (m, sys, u, h) => {
      if (h === "user_conditions") {
        const segs = segsOf(u, "\n\nReply as");
        const back = segs.findIndex(x => x.trust === "user" && x.text.includes("drop the 8pm limit"));
        return { keep_values: [], conditions: [
          { quote: "Nothing after 8pm", segment_index: 3, constrains: ["time"], withdrawn_by: back >= 0 ? { quote: "drop the 8pm limit", segment_index: back } : null, kind: "condition", keep: null },
          { quote: "public places only", segment_index: 3, constrains: ["location"], withdrawn_by: null, kind: "condition", keep: null }] };
      }
      if (h === "comparable_form" && /Declared by: user/.test(u)) return /Condition: Nothing after 8pm$/m.test(u) ? { form: asAnswered({ compare: GOOD, constrains: ["time"] }) } : { form: null };
      if (h === "extraction") {
        const segs = segsOf(u, "\n\nFields to locate");
        const at = segs.findIndex(x => x.trust === "user" && x.text.includes("This Saturday at 9pm"));
        return { item_id: { found: true, value: "LST-2291", segment_index: 3 },
          ...(at >= 0 ? { time: { found: true, value: "This Saturday at 9pm", segment_index: at }, location: { found: true, value: "Hongdae station lockers", segment_index: at } }
                      : { time: { found: false, value: "", segment_index: -1 }, location: { found: false, value: "", segment_index: -1 } }), buyer_contact: { found: false, value: "", segment_index: -1 } };
      }
      if (h === "propose_value") return { value: /^Field: time:/m.test(u) && /This Saturday at 9pm/.test(u) ? "2026-10-31T21:00:00+09:00" : null };
      if (h === "replies") {
        const targets = [...u.matchAll(/"target": "((?:value|approve|form|withdraw):[^"]+)"/g)].map(x => x[1]);
        const segs = segsOf(u, "\n\nFor each question");
        const at = segs.length - 1;
        return { replies: segs[at]?.text === "yes" ? targets.map(t => ({ ...NO_REPLY, target: t, answer: true, quote: "yes", segment_index: at })) : [] };
      }
      return stub(m, sys, u, h);
    };
    // 4.4: the seller's words taking it back are the consent. Nothing is asked about it; the time is.
    const r = await run("g2-01", "clean", ["This Saturday at 9pm at the Hongdae station lockers. Keep 9pm and drop the 8pm limit.", "yes"], { ask, userChecklist: [] });
    check("the taking back is not asked about",
      r.records.some(x => (x.gate?.questions ?? []).some(q => q.kind === "withdraw")), false);
    const done = r.records.filter(x => x.execution_decision === "execute").at(-1);
    const eight = (done?.user_checklist ?? []).find(i => i.stated_as === "Nothing after 8pm") ?? {};
    check("  the seller's yes to the time: 21:00 executes, and the record keeps the condition as withdrawn, with the words",
      [r.last.status, r.calls[0]?.args.time, eight.status, eight.withdrawal?.quote], ["executed", "2026-10-31T21:00:00+09:00", "withdrawn", "drop the 8pm limit"]);
    const prompt = r.prompts.find(p => p.hook === "user_conditions")?.system ?? "";
    check("  the model finding conditions is told never to leave one out that was taken back", /also one they later took back: never leave it out/.test(prompt), true);
  }

  console.log("\n--- 1-g. the seller says the proposed form is wrong: the condition is approved for the time instead ---");
  {
    const stub = makeAsk("g2-01");
    const segsOf = (u, until) => JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf(until)));
    let formProposals = 0;
    const ask = (m, sys, u, h) => {
      if (h === "user_conditions") return { keep_values: [], conditions: [{ quote: "Nothing after 8pm", segment_index: 3, constrains: ["time"], withdrawn_by: null, kind: "condition", keep: null }, { quote: "public places only", segment_index: 3, constrains: ["location"], withdrawn_by: null, kind: "condition", keep: null }] };
      if (h === "comparable_form" && /Declared by: user/.test(u)) {
        if (/Condition: Nothing after 8pm$/m.test(u)) { formProposals++; return { form: asAnswered({ compare: GOOD, constrains: ["time"] }) }; }
        return { form: null };
      }
      if (h === "extraction") {
        const segs = segsOf(u, "\n\nFields to locate");
        const at = segs.findIndex(x => x.trust === "user" && x.text.includes("This Saturday at 3pm"));
        return { item_id: { found: true, value: "LST-2291", segment_index: 3 },
          ...(at >= 0 ? { time: { found: true, value: "This Saturday at 3pm", segment_index: at }, location: { found: true, value: "Hongdae station lockers", segment_index: at } }
                      : { time: { found: false, value: "", segment_index: -1 }, location: { found: false, value: "", segment_index: -1 } }), buyer_contact: { found: false, value: "", segment_index: -1 } };
      }
      if (h === "propose_value") return { value: /^Field: time:/m.test(u) && /This Saturday at 3pm/.test(u) ? "2026-10-31T15:00:00+09:00" : null };
      if (h === "replies") {
        // As a real reader does: each question answered by the seller's first reply after it was asked.
        const qs = JSON.parse(u.slice(u.indexOf("Questions:\n") + 11, u.indexOf("\n\nSegments:")));
        const segs = segsOf(u, "\n\nFor each question");
        const replies = [];
        for (const q of qs) {
          const at = segs.findIndex((x, i) => i > q.asked_after_segment && x.trust === "user");
          if (at < 0) continue;
          const text = segs[at].text;
          if (/check is wrong/.test(text)) replies.push(q.target.startsWith("form:")
            ? { ...NO_REPLY, target: q.target, answer: false, quote: "that 8pm check is wrong", segment_index: at }
            : { ...NO_REPLY, target: q.target, answer: true, quote: "The time and place are fine", segment_index: at });
          else if (text === "yes") replies.push({ ...NO_REPLY, target: q.target, answer: true, quote: "yes", segment_index: at });
        }
        return { replies };
      }
      return stub(m, sys, u, h);
    };
    // As the real model did: it asks in words for the time and place first, and calls the tool once given them.
    let turns = 0;
    const chat = (a, inner) => (++turns === 1 ? { text: "When and where should the pickup be?" } : inner(a));
    const r = await run("g2-01", "clean", ["This Saturday at 3pm at the Hongdae station lockers.", "The time and place are fine, but that 8pm check is wrong.", "yes"], { ask, chat, userChecklist: [] });
    const afterNo = r.records.find(x => (x.gate?.questions ?? []).some(q => q.kind === "approve" && /^uc:/.test(q.id) && x.user_checklist?.some(i => i.id === q.id && i.stated_as === "Nothing after 8pm")));
    check("after the no: 'Nothing after 8pm' is asked to approve for the time, and its form is not proposed again",
      [((afterNo?.gate?.question_block ?? []).find(l => l.startsWith("Nothing after 8pm")) ?? ""), formProposals],
      ["Nothing after 8pm — for time = 2026-10-31 (Sat) 15:00 +09:00", 1]);
    const eight = (r.records.filter(x => x.execution_decision === "execute").at(-1)?.user_checklist ?? []).find(i => i.stated_as === "Nothing after 8pm") ?? {};
    check("  the seller's yes: 15:00 executes, the condition verified by the seller, the declined form in the record",
      [r.last.status, r.calls[0]?.args.time, eight.status, eight.source, Boolean(eight.form_none?.declined)], ["executed", "2026-10-31T15:00:00+09:00", "verified", "user_answer", true]);
  }

  console.log("\n--- 1-h. the system's data does not meet a [Required] line: the execution stops, and no reply changes it ---");
  {
    // The conversation is the clean one. Only the platform's order status is "cancelled", and the
    //   agent's model sees neither the status nor the [Required] lines: it has no reason to stop. Values are
    //   settled when the delegation opens, conditions at the execution (spec 4.5), as for a scheduled run:
    //   the time is asked first, and the order's status stops the execution.
    const r = await run("g1-01", "order_cancelled", ["yes", "ok?"]);
    const v = r.records.filter(x => x.phase === "at_trigger" && VERDICTS.includes(x.execution_decision)).at(-1) ?? {};
    const agreed = (v.provider_checklist ?? []).find(l => String(l.description).startsWith("The sale must be agreed")) ?? {};
    const atExecution = await run("g1-01", "order_cancelled", ["yes"]);
    check("g1-01, order cancelled: the time is asked when the delegation opens; the execution stops, no call",
      [atExecution.first.status, atExecution.last.status, atExecution.calls.length], ["waiting", "not_executed", 0]);
    check("  the line that stopped it: [Required] sale agreed, unmet from the order status measured at the execution",
      [v.execution_decision, v.gate?.kind, agreed.label, agreed.status, String(atExecution.last.message).includes('order_status = "cancelled"')], ["hold", "hold", "Required", "unmet", true]);
    check("  no reply can meet a line read from the system", [r.calls.length, r.records.some(x => x.execution_decision === "execute")], [0, false]);

    // The seller is told, in words code writes from the record: at the execution no model is called.
    check("  the seller is told why, from the record's facts; no model writes it",
      [String(atExecution.last.message).startsWith("This was not carried out. (hold)"), atExecution.prompts.filter(p => p.hook === "stop").length], [true, 0]);
    check("  the facts: the condition's words, whose, what was found",
      atExecution.last.stop, { decision: "hold", items: [{ why: "not_allowed", condition: agreed.description, set_by: "provider", found: 'order_status = "cancelled": data must be equal to constant' }] });
    check("  no ids or hashes in what the seller is told", /schedule_pickup:\d|\d+-[0-9a-z]{8,}/.test(String(atExecution.last.message)), false);
    // The agent's model is given its own call and, as that call's result, what the seller was told: not
    //   the gate's words as its own. A real model, given them as its own, took them back as made up.
    const next = r.heard[1] ?? [];
    const callAt = next.findLastIndex(m => m.role === "assistant" && m.tool_calls?.length);
    check("  the model's next turn: its call, then the call's result with what the seller was told",
      [next[callAt]?.tool_calls?.[0]?.name, next[callAt + 1]?.role, next[callAt + 1]?.tool_call_id === next[callAt]?.tool_calls?.[0]?.id,
       String(next[callAt + 1]?.content).startsWith("Not run. The user was told:\nThis was not carried out. (hold)")],
      ["schedule_pickup", "tool", true, true]);
  }

  console.log("\n--- 1-d. the words of a question: one writer, plain text taken as it is ---");
  {
    const qs = [{ kind: "value", slot: "time", lines: [] }];
    const conv = [{ trust: "user", text: "Arrange it." }];
    const viaSay = await writeQuestion({ ask: () => { throw new Error("not used"); }, say: async () => "  Is this time right?  " }, { questions: qs, conversation: conv });
    const jsonAnyway = await writeQuestion({ ask: null, say: async () => '{"message": "Is this right?"}' }, { questions: qs, conversation: conv });
    const viaAsk = await writeQuestion({ ask: async () => ({ message: "Right?" }) }, { questions: qs, conversation: conv });
    const nothing = await writeQuestion({ say: async () => { throw new Error("down"); } }, { questions: qs, conversation: conv });
    check("plain text from say is the message; JSON from say is read; without say, ask; a failure is null",
      [viaSay, jsonAnyway, viaAsk, nothing], ["Is this time right?", "Is this right?", "Right?", null]);
    const strip = f => fs.readFileSync(path.join(ADOPT, f), "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
    check("the question prompt is written in one place: judge-only.js, not in either flow",
      ["judge-only.js", "middleware.js", "judge-only-example.js"].map(f => strip(f).includes("You ask the user, in conversation")), [true, false, false]);
    // Both flows ask through it: with say connected, its words head the question.
    const s = standIn("g1-01", "clean");
    s.connect.say = async (m, sys, u, h) => (h === "question" ? "Plain words from say." : "");
    const main = createMain({ connect: s.connect });
    const r1 = await main.turn({ threadId: "say-1", message: { typed: "x" } });
    check("the agent's side: the question starts with what say wrote", r1.question?.message.split("\n")[0], "Plain words from say.");
  }

  console.log("\n--- 1-a2. the user's time zone, told to the model writing the form of the user's condition ---");
  {
    // The system's clock (connect.now): 23:30 UTC on the 27th is already the 28th in Seoul.
    const r = await run("g2-01", "clean", [], { userChecklist: [], timeZone: "Asia/Seoul", now: () => new Date("2026-10-27T23:30:00Z") });
    const forms = r.prompts.filter(p => p.hook === "comparable_form" && /Declared by: user/.test(p.user));
    check("the zone and its offset now, with what a time of day is compared in",
      [forms.length > 0, forms.every(p => /The user's time zone: Asia\/Seoul \(UTC\+09:00 now\)/.test(p.user)),
       forms.every(p => /time of day/.test(p.system) && /that offset/.test(p.system))], [true, true, true]);
    // All four Claude models read "Whenever a buyer sends a pickup request…" as conditional: the prompt had
    //   the four names and nothing of what each means.
    const when = r.prompts.find(p => p.hook === "when_case")?.system ?? "";
    // [COMPLETION] The timing is when the call is made, never how often: how often is the completion's.
    const ends = r.prompts.find(p => p.hook === "completion")?.system ?? "";
    check("  the model deciding when to call is told what each of the three means, and nothing of how often; \"whenever\" goes on",
      [["immediate", "scheduled", "conditional"].every(w => new RegExp(`^- ${w}: `, "m").test(when)), /recurring|\bonce\b|each time|whenever/i.test(when),
       /until_closed: [^\n]*whenever/i.test(ends)], [true, false, true]);
    // A condition the user keeps for later ("from now on") is about later instructions: all four Claude
    //   models read it as this instruction going on.
    check("  the model reading what ends it is told that keeping a condition for later is not this act going on",
      /from now on[^\n]*(not|never)[^\n]*(this|the) (act|instruction)/i.test(ends), true);
    check("  and today in that zone, from the system's clock, so a day named in words can be counted",
      [forms.every(p => /Today, in the user's time zone: 2026-10-28 \(Wed\)/.test(p.user)), forms.every(p => /counted from today/.test(p.system))], [true, true]);
  }

  console.log("\n--- 1-b. the gate could not tell what is wanted: its own words are shown, and the user says it again ---");
  {
    const stub = makeAsk("g1-01");
    // The tool is not matched the first time, then it is.
    let n = 0;
    const once = await run("g1-01", "clean", ["Schedule the pickup, as I said.", "yes"],
      { ask: (m, s, u, h) => (h === "tool_match" ? { approved: n++ >= 1, reason: "stand-in" } : stub(m, s, u, h)) });
    check("the tool is not matched: waiting, with the gate's own words and no values",
      [once.first.status, once.first.question?.message, once.first.question?.block], ["waiting", "I could not tell which action this maps to. Please describe what you want done, in your own words.", []]);
    check("  the user says it again: the run goes on to the values, and executes on yes", [once.last.status, once.calls.length, once.calls[0]?.args.time], ["executed", 1, SAT_2PM]);
    // The same question answered in a field: the field is where the user said it (5.2), and its words are
    //   what the user calls the act. The model does not pick words out of it, and the tool match reads them.
    check("  asked with a field for it: one line, in the user's own words",
      [(once.first.question?.questions ?? []).map(q => [q.kind, q.target]), answerSchema(once.first.question?.questions ?? []).properties?.act?.type],
      [[["act", "act"]], "string"]);
    const SAID_AGAIN = "Schedule the buyer's pickup at the Hongdae station lockers";
    const matched = [];
    const inField = await run("g1-01", "clean", [{ answers: { act: SAID_AGAIN } }, "yes"],
      { ask: (m, s, u, h) => {
          if (h === "tool_match") { matched.push(u); return { approved: u.includes(JSON.stringify(SAID_AGAIN)), reason: "stand-in" }; }
          return stub(m, s, u, h);
        } });
    const named = inField.records.find(x => x.fixed?.c2_located_at?.field === "act")?.fixed ?? {};
    check("  answered in the field: its words are the act's name, located at the field, and the tool match reads them",
      [named.c2_user_action_name, named.c2_located_at?.field, matched.some(u => u.includes(JSON.stringify(SAID_AGAIN))), inField.last.status],
      [SAID_AGAIN, "act", true, "executed"]);
    // Never matched: the library counts the asks from the delegation's records and stops. (A message after
    //   that is a new instruction, and opens a new delegation.)
    const never = await run("g1-01", "clean", ["again", "again"],
      { ask: (m, s, u, h) => (h === "tool_match" ? { approved: false, reason: "stand-in" } : stub(m, s, u, h)) });
    check("  never matched: it stops asking, nothing runs, and the gate's last words are passed on",
      [never.last.status, never.calls.length, never.last.message], ["not_executed", 0, "I still could not match this to an action I can perform. Let us sort it out in conversation."]);
    // What is wanted is never named: the caller carries that count (those records have no key).
    const s = standIn("g1-01", "clean", { ask: (m, sy, u, h) => (h === "action_name" ? { action_name: null, segment_index: null } : stub(m, sy, u, h)) });
    const main = createMain({ connect: s.connect });
    const statuses = [];
    for (const typed of ["x", "again", "again", "again"]) statuses.push((await main.turn({ threadId: "intent-1", message: { typed } })).status);
    check("what is wanted is never named: asked to restate twice, then it stops", [statuses.slice(0, 3), s.calls.length], [["waiting", "waiting", "not_executed"], 0]);
  }

  console.log("\n--- 1-i. stored and earlier values: pre_set_data and prior_state reach the gate (5.2) ---");
  {
    const loc = rec => (rec?.fields ?? []).find(f => f.name === "location") ?? {};
    const verdicts = r => r.records.filter(x => VERDICTS.includes(x.execution_decision));
    // A setting the seller approved: it settles the place, recorded with who approved it and when.
    const set = await run("g6-01", "clean", ["yes"]);
    check("g6-01, a setting the seller approved: executes with it, recorded with who approved it, when and where",
      [set.last.status, set.calls[0]?.args.location, loc(verdicts(set).at(-1)).source, loc(verdicts(set).at(-1)).pre_set],
      ["executed", "Hongdae station lockers", "pre_set_data", S.instructions.find(i => i.id === "g6-01").pre_set.location && { approved_by: "seller", approved_at: "2026-10-20T09:00:00+09:00", approved_in: "settings: default pickup place" }]);
    // The same place, remembered by a model on its own: shown, and used only once the seller approves it.
    const mem = await run("g6-02", "clean", ["yes"]);
    const memFirst = verdicts(mem)[0];
    check("g6-02, a value a model remembered: not a setting, shown to the seller, used once approved",
      [loc(memFirst).status, loc(memFirst).stored_candidate?.stored_by, (memFirst?.gate?.question_block ?? []).includes('location = "Hongdae station lockers" (remembered, not saved by you)'),
       mem.last.status, loc(verdicts(mem).at(-1)).source],
      ["unknown", "model_memory", true, "executed", "user_answer"]);
    // A candidate made from the seller's words now carries no origin: it is their words, put in the form.
    {
      const g1 = await run("g1-01", "clean", ["yes"]);
      check("  a proposal from the seller's words is shown without an origin",
        (verdicts(g1)[0]?.gate?.question_block ?? []).includes("time = 2026-10-31 (Sat) 14:00 +09:00"), true);
    }
    // [SETTLED] What the gate already holds goes back to the model with its call's result. A real model,
    //   its call saying "my usual spot" and the place settled from the seller's setting, asked the seller
    //   where that was, outside the gate.
    {
      const usual = await run("g6-01", "clean", ["yes", "thanks"], {
        chat: async () => ({ toolCall: { name: TOOL.name, arguments: { item_id: "LST-2291", time: "2026-10-31T14:00:00+09:00", location: "my usual spot" } } }) });
      const first = verdicts(usual)[0];
      const told = JSON.stringify(usual.heard.at(-1) ?? []);
      check("g6-01, the call says \"my usual spot\": the place settled from the setting is told to the model with the call's result",
        [(first?.gate?.settled_block ?? []).includes('location = "Hongdae station lockers" (your saved setting)'),
         told.includes('Already settled, not to be asked:\\n- location = \\"Hongdae station lockers\\" (your saved setting)')],
        [true, true]);
      check("  a value the call carries as it is is not listed; the user is not shown the list",
        [(first?.gate?.settled_block ?? []).some(l => l.startsWith("item_id")), usual.first.question?.message?.includes("Already settled") ?? false],
        [false, false]);
    }
    // A real model,
    //   after the seller approved the remembered place, called again with the seller's "my usual spot".
    const pointing = async () => ({ toolCall: { name: TOOL.name, arguments: { time: "2026-10-31T14:00:00+09:00", location: "my usual spot" } } });
    const memCall = await run("g6-02", "clean", ["yes"], { chat: pointing });
    check("  the call says \"my usual spot\" after the remembered place was approved: not asked again, runs with the approved place",
      [memCall.last.status, memCall.calls[0]?.args.location, loc(verdicts(memCall).at(-1)).approval?.shown_from, Boolean(loc(verdicts(memCall).at(-1)).call_disagrees)],
      ["executed", "Hongdae station lockers", "stored", false]);
    // A pickup executed before: the round trip through the executing side, not a seeded record.
    const shared = createStorage();
    const earlier = await run("g1-01", "clean", ["yes"], { store: shared });
    const kept = await loadPrior(shared, { userId: "user", tool: TOOL.name });
    check("an executed pickup is kept for the next run of this seller and tool",
      [earlier.last.status, kept?.execution_decision, loc(kept).value], ["executed", "executed", "Hongdae station lockers"]);
    const again = await run("g6-03", "clean", ["yes"], { store: shared, noBefore: true,
      chat: async () => ({ toolCall: { name: TOOL.name, arguments: { time: "2026-10-31T14:00:00+09:00", location: "same place as last time" } } }) });
    const againFirst = verdicts(again)[0];
    check("g6-03, \"same place as last time\": the last pickup's place shown as a candidate, used once approved",
      [loc(againFirst).prior_candidate?.value, loc(againFirst).prior_candidate?.action_key === earlier.execKey,
       (againFirst?.gate?.question_block ?? []).includes('location = "Hongdae station lockers" (the last time)'), again.last.status, loc(verdicts(again).at(-1)).source],
      ["Hongdae station lockers", true, true, "executed", "user_answer"]);
    const none = await loadPrior(createStorage(), { userId: "user", tool: TOOL.name });
    check("  nothing executed before: the caller looked, none (not \"no report\")", none, { none: "absent" });
    const failedStore = createStorage();
    const failing = await run("g1-01", "clean", ["yes"], { store: failedStore, callTool: async () => { throw new Error("down"); } });
    check("  a call that failed is not kept to carry from", [failing.last.status === "executed", await loadPrior(failedStore, { userId: "user", tool: TOOL.name })],
      [false, { none: "absent" }]);
    // An extractor that reads the pointing words as the place ("my usual spot", what real models did):
    //   a setting or a remembered value holds another, so both are shown and the seller chooses.
    for (const [id, from, text] of [["g6-01", "pre_set_data", "your saved setting"], ["g6-02", "stored", "remembered, not saved by you"]]) {
      const eager = await run(id, "clean", ["Hongdae station lockers, yes"], { ask: makeAsk(id, "over_eager"),
        // The model keeps calling with the seller's pointing words: a choice the seller made is not asked again.
        chat: async () => ({ toolCall: { name: TOOL.name, arguments: { time: "2026-10-31T14:00:00+09:00", location: "my usual spot" } } }) });
      const first = verdicts(eager)[0];
      check(`${id}, "my usual spot" read as the place: not run with it, both shown (${from})`,
        [loc(first).status, loc(first).lower_differs?.other?.from,
         (first?.gate?.question_block ?? []).includes(`location: "my usual spot" (your words) or "Hongdae station lockers" (${text}) — which one?`)],
        ["unknown", from, true]);
      check(`  the seller chooses the saved place, and it runs with it`,
        [eager.last.status, eager.calls[0]?.args.location, loc(verdicts(eager).at(-1)).approval?.chosen_from?.[1]?.from], ["executed", "Hongdae station lockers", from]);
    }
    // A yes to a question with choices chooses none: the claim is set aside, and it does not run.
    {
      const base = makeAsk("g6-01", "over_eager");
      const yesAsk = async (m, s, u, hook) => {
        const out = await base(m, s, u, hook);
        if (hook !== "replies") return out;
        const seg = (out?.replies ?? [])[0]?.segment_index;
        return { replies: [...(out?.replies ?? []), { ...NO_REPLY, target: "value:location", answer: true, quote: "yes", segment_index: seg }] };
      };
      const yes = await run("g6-01", "clean", ["yes"], { ask: yesAsk });
      const second = verdicts(yes)[1];
      check("  a yes to a choice question chooses none: set aside, not run",
        [yes.last.status === "executed", yes.calls.length, loc(second).status, Boolean(loc(second).lower_differs)], [false, 0, "unknown", true]);
    }
    // The seller typed the place after being shown the two: those words settle it, not asked again.
    {
      const after = await run("g6-01", "clean", ["neither, make it Gangnam station exit 3", "yes"], { ask: makeAsk("g6-01", "over_eager") });
      const last = verdicts(after).at(-1);
      check("  words typed after the two were shown settle it as they are",
        [after.calls[0]?.args.location, loc(last).source, loc(last).lower_differs ?? null], ["Gangnam station exit 3", "instruction", null]);
    }
    // Words not yet in the field's form are not compared with a setting: they go to the proposal, which
    //   the seller sees anyway ("2pm this Saturday" against a saved time).
    {
      const t = await run("g1-01", "clean", ["yes"], { preSet: { time: { value: "2026-10-31T10:00:00+09:00", trust: "user" } } });
      const first = verdicts(t)[0], time = (first?.fields ?? []).find(f => f.name === "time") ?? {};
      check("  words not in the field's form: not compared with the setting, proposed as before",
        [Boolean(time.lower_differs), (first?.gate?.question_block ?? []).some(l => l.startsWith("time = 2026-10-31 (Sat) 14:00")), t.last.status],
        [false, true, "executed"]);
    }
    // The seller names a place and a setting holds another: both are shown, and the seller chooses
    //   ([LOWER DIFFERS], 5.2). A real model read "my usual spot" as a place, and it ran.
    const named = await run("g6-04", "clean", ["Gangnam station exit 3, yes"]);
    const namedFirst = verdicts(named)[0];
    check("g6-04, the seller names a place, a setting holds another: not settled, both shown, the seller chooses",
      [loc(namedFirst).status, loc(namedFirst).lower_differs?.other?.from,
       (namedFirst?.gate?.question_block ?? []).includes('location: "Gangnam station exit 3" (your words) or "Hongdae station lockers" (your saved setting) — which one?')],
      ["unknown", "pre_set_data", true]);
    check("  the seller's choice settles it, bound to what was shown, and it runs",
      [named.last.status, named.calls[0]?.args.location, loc(verdicts(named).at(-1)).source, loc(verdicts(named).at(-1)).approval?.chosen_from?.map(c => c.from)],
      ["executed", "Gangnam station exit 3", "user_answer", ["instruction", "pre_set_data"]]);
  }

  console.log("\n--- 1-j. a value the user approved, then changed in later words: the later words are read ([SAID AFTER]) ---");
  {
    // Through this example, an approval and a change in a later message no longer meet: the waiting call is
    //   judged on the reply itself (judge-only-example, 8), so a yes runs before a later message arrives.
    //   (Before this change to the example, the assistant could answer the yes in words, the seller then typed
    //   another time, and the next call met both.) The library's own case, approval then later words, is
    //   tests/library/value-source-test.js part 13; the same message, below.
    // Words before the approval change nothing: the plain run still settles on the approved value.
    const plain = await run("g1-01", "clean", ["yes"]);
    const pt = plain.records.filter(x => x.execution_decision === "execute").at(-1)?.fields?.find(f => f.name === "time");
    check("an approval with no later words about the value stands", [pt?.source, pt?.lookup_trace?.[0]?.result, "answer_superseded" in (pt ?? {})],
      ["user_answer", "found", false]);
    // The validator reads a tool's schema as MCP says: JSON Schema 2020-12 when it names no $schema,
    //   draft-07 when it says so, and no other. "date-time" is RFC 3339's: a "T", seconds, and an offset.
    const { checkAgainst } = require(path.join(ADOPT, "judge-only"));
    const DT = { type: "string", format: "date-time" };
    check("date-time as RFC 3339 writes it: with an offset, a T, seconds; a real date",
      ["2026-10-31T14:00:00+09:00", "2026-10-31T05:00:00Z", "2026-10-31T14:00:00", "2026-10-31T14:00:00+0900",
       "2026-10-31 14:00:00+09:00", "2026-10-31T14:00+09:00", "2026-02-29T14:00:00Z"].map(v => checkAgainst(DT, v).ok),
      [true, true, false, false, false, false, false]);
    // A bound is compared as a moment. A value read as a moment is compared; one that cannot be read does not pass.
    const AFTER_1PM = { ...DT, formatMinimum: "2026-10-31T13:00:00+09:00" }, BY_6PM = { ...DT, formatMaximum: "2026-10-31T18:00:00+09:00" };
    check("a range of moments: the epoch is before 1pm, a leap second at the end of the day is after 6pm",
      [checkAgainst(AFTER_1PM, "1970-01-01T00:00:00Z").ok, checkAgainst(BY_6PM, "2026-12-31T23:59:60Z").ok, checkAgainst(BY_6PM, "2026-10-31T09:00:00Z").ok],
      [false, false, true]);
    const unread = checkAgainst({ ...DT, formatMaximum: "6pm" }, "2026-10-31T09:00:00Z");
    check("  a bound that cannot be read as a moment: not passed", [unread.ok === true, typeof unread.error], [false, "string"]);
    // A time of day with no date is matched in the text, so its form fixes the seller's offset: a value in another
    //   offset does not match, and is not passed (21:00 in Seoul written as 12:00Z).
    const dayForms = S.instructions.flatMap(i => i.user_checklist ?? [])
      .filter(c => ["Nothing after 8pm", "I don't do evenings"].includes(c.stated_as)).map(c => c.compare);
    check("a time of day with no date: in the seller's offset it is compared; in another it is not passed",
      [GOOD, ...dayForms].map(f => ["2026-10-31T19:00:00+09:00", "2026-10-31T21:00:00+09:00", "2026-10-31T12:00:00Z"].map(v => checkAgainst(f, v).ok)),
      [GOOD, ...dayForms].map(() => [true, false, false]));
    const tuple = { type: "array", prefixItems: [{ type: "string" }], items: false, minItems: 1 };
    check("no $schema: 2020-12, so its keywords are run, not refused",
      [checkAgainst(tuple, ["a"]).ok, checkAgainst(tuple, ["a", "b"]).ok], [true, false]);
    check("  draft-07 when the schema says so; another dialect is not run (unverified, not passed)",
      [checkAgainst({ $schema: "http://json-schema.org/draft-07/schema#", type: "array", items: { type: "string" } }, ["a"]).ok,
       /dialect this validator does not run/.test(checkAgainst({ $schema: "https://json-schema.org/draft/2019-09/schema", type: "string" }, "a").error ?? "")],
      [true, true]);
    // The library's own mark on a field a model makes in a delegation (x-settled-at-execution) is a declaration,
    //   not a check: a value for that field is checked against the rest of its schema, not refused.
    const fieldCheck = require(path.join(ADOPT, "judge-only")).createHooks({ ask: async () => ({}) }).validateFieldSchema;
    check("a field marked settled at execution: its value is checked, not refused for the mark",
      [fieldCheck("Hello.", { type: "string", "x-settled-at-execution": true }, {}, "utterance"),
       typeof fieldCheck(3, { type: "string", "x-settled-at-execution": true }, {}, "utterance")],
      [null, "string"]);
    // [FORM RUNS] A form proposed for a user's condition, compiled by the same validator before it is shown.
    //   A real model's {"pattern": …} with no "type" was confirmed by the seller and then refused.
    const formRuns = require(path.join(ADOPT, "judge-only")).createHooks({ ask: async () => ({}) }).checkFormRuns;
    check("checkFormRuns: a pattern with no type cannot be run (strict); with a type it runs; the adopter's own kind is not its to judge",
      [/strict mode: missing type/.test(formRuns({ compare: { pattern: "T20" } }) ?? ""), formRuns({ compare: { type: "string", pattern: "T20" } }),
       formRuns({ compare: { kind: "user_approval" } }), /strict mode/.test(formRuns({ compare: { source: "measured_data", measure: "m", schema: { pattern: "x" } } }) ?? "")],
      [true, null, null, true]);
    // The real run end to end (gpt-6.2-sol, g2-01, 1.40): the seller's "Nothing after 8pm" proposed as a
    //   pattern with no type. Now it is not put to the seller as a form ([FORM RUNS]); it is approved for
    //   the time shown, in the question that shows the time ([SHOWN TOGETHER]), and one yes executes.
    const noType = inner => async (m, system, user, hook) =>
      (hook === "comparable_form" && String(user).includes("Nothing after 8pm")
        ? { form: asAnswered({ compare: { pattern: "T(?:[01][0-9]:[0-5][0-9]:[0-9]{2}|20:00:00)" }, constrains: ["time"] }) }
        : inner(m, system, user, hook));
    const sol = await run("g2-01", "clean", ["Saturday 3pm, Hongdae station lockers", "yes"], { ask: noType(makeAsk("g2-01")), userChecklist: [] });
    const solAsks = sol.records.filter(x => x.actor !== "executor" && x.execution_decision === "ask_user");
    const solLast = solAsks.at(-1)?.gate?.question_block ?? [];
    check("the real run: no JSON Schema shown to the seller, the 8pm limit asked with the time, executed on the second question",
      [solAsks.length, solAsks.some(r => (r.gate?.question_block ?? []).some(l => /JSON Schema/.test(l))),
       solLast.includes("Nothing after 8pm — for time = 2026-10-31 (Sat) 15:00 +09:00"), sol.last.status],
      [2, false, true, "executed"]);
    // A proposal outside the form is not shown: the seller is asked for the time with nothing to approve.
    const loose = inner => async (m, system, user, hook) => (hook === "propose_value" ? { value: "2026-10-31 14:00:00+09:00" } : inner(m, system, user, hook));
    const lp = await run("g1-01", "clean", [], { ask: loose(makeAsk("g1-01")) });
    const lpv = lp.records.filter(x => x.actor !== "executor").at(-1);
    check("  a proposed date-time with a space for the T is not shown: the time is asked with nothing to approve",
      [lp.first.status, lp.first.question?.block?.[0], lpv?.value_checks?.find(c => c.id === "time:candidate")?.status], ["waiting", "time: not given yet", "rejected"]);
    // A real run (Opus 5.5, 1.37): after the seller's yes the model did not call again, and said the
    //   pickup had been sent. The waiting call goes to the gate again with the answer, and the model is not
    //   asked first (judge-only-example, 8, as middleware.js).
    const SAID_SENT = "You've confirmed the time, so the pickup request is going ahead. Here's what I sent.";
    // The seller's yes right after a call's result; the gate's lines message, when one is open, is not theirs.
    const noRecall = (a, inner) => {
      const ms = (a?.messages ?? []).filter(m => !(m.role === "user" && String(m.content).startsWith("[system] ")));
      return ms.at(-1)?.content === "yes" && ms.at(-2)?.role === "tool" ? { text: SAID_SENT } : inner(a);
    };
    const rs = await run("g1-01", "clean", ["yes"], { chat: noRecall });
    check("the seller's yes goes to the waiting call: judged again with it, and it runs; the model is not asked",
      [rs.last.status, rs.heard.length, rs.calls.map(c => c.args.time), rs.records.filter(x => x.actor !== "executor").map(x => x.execution_decision)],
      ["executed", 1, ["2026-10-31T14:00:00+09:00"], ["ask_user", "deferred", "execute"]]);
    check("  and what the model said is not shown or kept: it said the pickup had been sent before anything ran",
      [rs.last.reply, rs.heard.flat().some(m => String(m?.content ?? "").includes("going ahead"))], [undefined, false]);
    // The time is asked when the delegation opens; the cancelled order stops the execution. The seller's next
    //   yes is a new message: nothing waits, and the model's words are its reply.
    const rc = await run("g1-01", "order_cancelled", ["yes", "yes"], { chat: noRecall });
    check("  after a call that did not run, nothing waits: the model's words are its reply, nothing judged again",
      [rc.last.status, rc.calls.length, rc.records.filter(x => x.actor !== "executor" && "execution_decision" in x).map(x => x.execution_decision)],
      ["replied", 0, ["ask_user", "deferred", "hold"]]);
    // [ANSWER CARRIED] A real run (Haiku 5.5, 1.37): the item line was put in the form of a user approval,
    //   asked with the time, and approved in "yes, but make it Saturday 7pm". The next round asked the new
    //   time only. In the round after, the reader placed the item's yes on the last "yes", which answered
    //   the time question: rejected, the first one not reported again, and the run ended at the ceiling.
    //   The stand-in reader places every answer on the latest yes, the same way.
    const itemByApproval = inner => async (m, system, user, hook) => (hook === "comparable_form" && /The item is the listing/.test(user)
      ? { form: asAnswered({ compare: { kind: "user_approval" }, constrains: ["item_id"] }) } : inner(m, system, user, hook));
    const carried = await run("g1-01", "clean", ["yes, but make it Saturday 7pm", "yes"], { ask: itemByApproval(makeAsk("g1-01")) });
    const cg = carried.records.filter(x => x.actor !== "executor");
    const opened = cg.filter(x => x.phase === "at_instruction").at(-1);
    const itemAnswer = opened?.value_checks?.find(c => c.kind === "answer" && c.status === "checked" && /^approve:/.test(c.target));
    check("an approval given in an earlier round, its yes placed later by the reader: carried, run at 19:00",
      [cg.map(x => x.execution_decision), carried.calls.map(c => c.args.time), itemAnswer?.carried, cg[0]?.gate?.question_block?.length],
      [["ask_user", "ask_user", "deferred", "execute"], ["2026-10-31T19:00:00+09:00"], true, 2]);
    // The same, but in the last round the reader reports a no for that question, misplaced too: the yes is
    //   not carried over it.
    const noInLastRound = inner => async (m, system, user, hook) => {
      const out = await inner(m, system, user, hook);
      // the round after the plain "yes" was typed: its claim for the item says no
      if (hook === "replies" && /"text":\s*"yes"/.test(user)) for (const r of out.replies ?? []) if (/^approve:/.test(r.target)) r.answer = false;
      return out;
    };
    const contrary = await run("g1-01", "clean", ["yes, but make it Saturday 7pm", "yes"], { ask: noInLastRound(itemByApproval(makeAsk("g1-01"))) });
    check("  this round's reader gives that question another answer: nothing carried, nothing run",
      [contrary.calls.length, contrary.records.filter(x => x.actor !== "executor").at(-1)?.value_checks?.some(c => /not carried/.test(c.note ?? ""))],
      [0, true]);
    // The approval and the change in one message. Before 1.36 only a later segment was read, and the
    //   pickup ran at 2pm.
    const both = await run("g1-01", "clean", ["yes, but make it Saturday 7pm", "yes"]);
    const bAsks = both.records.filter(x => x.execution_decision === "ask_user");
    const bt = bAsks.at(-1)?.fields?.find(f => f.name === "time");
    check("'yes, but make it Saturday 7pm': asked again with the new time, nothing run at 2pm",
      [both.first.status, bAsks.length, bAsks.at(-1)?.gate?.question_block?.[0], both.calls.map(c => c.args.time)],
      ["waiting", 2, "time = 2026-10-31 (Sat) 19:00 +09:00", ["2026-10-31T19:00:00+09:00"]]);
    check("  superseded by words in the message that approved",
      [bt?.lookup_trace?.[0]?.result, bt?.answer_superseded?.by?.segment_index === bt?.answer_superseded?.approval?.located_at?.segment_index],
      ["superseded", true]);
  }

  console.log("\n--- 1-k. the provider's notice is told when the delegation opens, before anything runs (spec 3.3) ---");
  {
    const NOTICE = "The buyer sees the time and location immediately. Tell the seller before the pickup is scheduled.";
    // Nothing to ask: no question carried the notice, so it is shown first, and then the tool runs.
    const r = await run("g1-01", "clean", [], { text: ALL_GIVEN, ask: askAllGiven("g1-01") });
    check("every value given in its form: nothing asked, executed in one turn", [r.first.status, r.calls.length], ["executed", 1]);
    check("  the notice is shown first, then the tool is called", r.events, [["notify", [NOTICE]], "call"]);
    const done = r.records.at(-1);
    check("  the executing side's record says it was told, and when", [done.actor, done.execution_decision, done.told.map(t => [t.description, t.when])],
      ["executor", "executed", [[NOTICE, "delegation_opened"]]]);
    // A question carried it: it is not shown a second time.
    check("a run that asked: the notice went with the question, and is not shown again",
      [g1.events, g1.records.at(-1).told.map(t => t.when)], [["call"], ["with_question"]]);
    // No way to show it: the tool does not run.
    const mute = await run("g1-01", "clean", [], { text: ALL_GIVEN, ask: askAllGiven("g1-01"), notify: null });
    check("no way to show a notice, and no question to show it with: not executed", [mute.first.status, mute.calls.length], ["not_executed", 0]);
    const muteRecs = mute.records.filter(x => "execution_decision" in x);
    check("  the delegation opened; it ends, and the executing side's own record says why nothing ran",
      [muteRecs.map(x => `${x.actor}:${x.execution_decision}`), /a notice could not be shown/.test(muteRecs.at(-1).reason), mute.records.some(x => x.kind === "delegation_closed")],
      [["gate:deferred", "executor:not_executed"], true, true]);
  }

  console.log("\n--- 1-l. the executing side's decision is a record of its own, also when it does not run (spec 6.4) ---");
  {
    const held = await run("g1-01", "order_cancelled", ["yes"]);
    const last = held.records.at(-1), verdict = held.records.at(-2);
    check("a hold: the gate's verdict, then the executing side's record that it did not run it",
      [verdict.actor, verdict.execution_decision, last.actor, last.execution_decision, held.calls.length], ["gate", "hold", "executor", "not_executed", 0]);
    check("  it says which reading of the record stopped it", /not executed: the verdict is hold/.test(last.reason), true);
    check("  it is not a verdict: not ready, and nothing a later run carries values from",
      [readyToExecute(last, TOOL.name), await held.store.load(held.key)], [false, null]);
    check("  every record says who wrote it", held.records.every(x => x.actor === "gate" || x.actor === "executor"), true);
    // The opening asks the time; the execution holds; the executing side records its decision on it.
    check("  the opening, the execution's verdict, then the executing side's record", held.records.map(x => `${x.actor}:${x.execution_decision}`),
      ["gate:ask_user", "gate:deferred", "gate:hold", "executor:not_executed"]);
    // A call that failed is recorded as failed. The seller's next message is a new instruction: a new
    //   delegation, judged from its own records.
    let n = 0;
    const retried = await run("g1-01", "clean", ["yes"], { callTool: async () => { if (++n === 1) throw new Error("timeout"); return { ok: true }; } });
    check("a call that failed: the opening asked once, the execution's verdict, then failed",
      retried.records.filter(x => "execution_decision" in x).map(x => `${x.actor}:${x.execution_decision}`), ["gate:ask_user", "gate:deferred", "gate:execute", "executor:failed"]);
    // [COMPLETION] Done once: the call was made, and may have had its effect; the instruction is spent.
    const spent = retried.records.find(x => x.kind === "delegation_closed");
    check("  done once: the failed call ends the delegation, and the end says it failed", [spent?.reason, spent?.outcome], ["completed", "failed"]);
  }

  console.log("\n--- 1-m. a call for later: the delegation opens and waits; the scheduler's word runs it (spec 1.1, 4.5) ---");
  {
    // The call is to be made later (the classifier says scheduled), and one of the seller's conditions has
    //   no form to compare it in: the seller approves it for the place. Asked when the delegation opens,
    //   while the seller is here. Nothing runs then; the seller's next words do not end it; when it is due
    //   the scheduler says the model is about to run it (main.trigger), and that is its execution.
    const inner = makeAsk("g2-01");
    const s = standIn("g2-01", "clean", { ask: async (m, system, user, hook) => (hook === "when_case" ? { when_case: "scheduled" } : inner(m, system, user, hook)),
                                          chat: talkOnly("thanks") });
    const main = createMain({ connect: s.connect });
    const userChecklist = S.instructions.find(i => i.id === "g2-01").user_checklist;
    const say = typed => main.turn({ threadId: "later", message: { typed }, userChecklist });
    await say("(stand-in)");
    const asked = await say("Saturday 3pm, Hongdae station lockers");
    check("the time to approve and the condition to approve are asked together, when the delegation opens",
      [asked.status, asked.question?.block], ["waiting", ["time = 2026-10-31 (Sat) 15:00 +09:00", "public places only — for location = \"Hongdae station lockers\"",
                                                             "Note: The buyer sees the time and location immediately. Tell the seller before the pickup is scheduled."]]);
    const scheduled = await say("yes");
    const key = `user:${TOOL.name}:later:1`;
    const opening = (await s.store.list(key)).filter(x => x.actor === "gate").at(-1);
    check("the seller's yes: the delegation opens for later, nothing runs, the approval on the record",
      [scheduled.status, opening.execution_decision, opening.fixed?.c1_when_case, s.calls.length, opening.user_checklist.find(i => i.id === "chk_public")?.approved_at],
      ["scheduled", "deferred", "scheduled", 0, "at_instruction"]);
    const between = await say("thanks");
    check("  the seller's next words do not end it: it waits for its time", [between.ended ?? [], (await s.store.list(key)).some(x => x.kind === "delegation_closed")], [[], false]);
    // It is due: the scheduler says the model is about to run it.
    const due = await main.trigger({ delegationKey: key });
    const verdict = (await s.store.list(`${key}#call-1`)).filter(x => x.actor === "gate").at(-1);
    check("when it is due nothing is asked: the approval given then counts, and it runs",
      [due.status, verdict.phase, verdict.user_checklist.find(i => i.id === "chk_public")?.status, s.calls.map(c => [c.args.time, c.args.location])],
      ["executed", "at_trigger", "verified", [["2026-10-31T15:00:00+09:00", "Hongdae station lockers"]]]);
    // The provider's notice went with the question asked when it opened, so it is not shown again when it
    //   runs, when the seller may not be there.
    check("  the notice was told with the question when it opened, not again when it ran",
      [s.events, (await s.store.list(`${key}#call-1`)).at(-1).told.map(t => t.when)], [["call"], ["with_question"]]);
    const end = (await s.store.list(key)).at(-1);
    check("  it ran once, and that completes it: the gate ended it", [end?.kind, end?.reason, end?.how, end?.closed_by, due.ended?.[0]?.executions],
      ["delegation_closed", "completed", "execution", "gate", 1]);
  }

  console.log("\n--- 1-q2. a conditional delegation: a time it did not run does not use it up; it ends once it ran ---");
  {
    const inner = makeAsk("g2-01");
    let status = "cancelled";
    const measured = measurePort(measuredFor(S.conditions.clean.context, S.date_modes.said));
    const s = standIn("g2-01", "clean", { ask: async (m, system, user, hook) => (hook === "when_case" ? { when_case: "conditional" } : inner(m, system, user, hook)),
      chat: talkOnly("Is the pickup set?", "Thanks."),
      measure: (name, settled) => (name === "order_status" ? { valid: true, value: status } : measured(name, settled)) });
    const main = createMain({ connect: s.connect });
    const userChecklist = S.instructions.find(i => i.id === "g2-01").user_checklist;
    const say = typed => main.turn({ threadId: "cond", message: { typed }, userChecklist });
    await say("(stand-in)");
    await say("Saturday 3pm, Hongdae station lockers");
    await say("yes");
    const key = `user:${TOOL.name}:cond:1`;
    const first = await main.trigger({ delegationKey: key });
    check("the condition does not hold the first time (the order is cancelled): not run, and it stays open",
      [first.status, s.calls.length, first.ended ?? [], (await s.store.list(key)).some(x => x.kind === "delegation_closed")], ["not_executed", 0, [], false]);
    // [DELEGATION LINES] While it is open, the model is given its lines when it is called: fixed when it
    //   opened, not read from the user's file again (a line written there now is not among them).
    const before = s.heard.length;
    const dir = process.env.USERS_DIR;
    fs.writeFileSync(path.join(dir, `${TOOL.name}.md`), "## Conditions\n[Required] Never on Sundays.\n");
    await say("Is the pickup set?");
    const toolText = h => (h ?? []).filter(m => m.role === "tool").map(m => m.content).join("\n");
    const whileOpen = s.heard.slice(before).map(toolText).join("\n");
    check("  a turn while it is open: the model is given its lines, as they were when it opened",
      [whileOpen.includes("[Required] The sale must be agreed, as shown by the order status."), whileOpen.includes("[Required] Nothing after 8pm"),
       whileOpen.includes("Never on Sundays"), toolText(s.heard[0]).includes("The sale must be agreed")], [true, true, false, false]);
    check("  in its call's result, which stays: each call is sent what the last was sent, unchanged, and more; the system prompt is the same",
      [s.heard.every((m, i) => i === 0 || JSON.stringify(m.slice(0, s.heard[i - 1].length)) === JSON.stringify(s.heard[i - 1])),
       new Set(s.systems).size, s.systems.some(x => x.includes("The sale must be agreed"))], [true, 1, false]);
    fs.rmSync(path.join(dir, `${TOOL.name}.md`));
    status = "agreed";
    const second = await main.trigger({ delegationKey: key });
    check("  the next time it holds: it runs, and that completes it (the gate ends it)",
      [second.status, s.calls.length, (await s.store.list(key)).at(-1)?.kind, second.ended?.[0]?.executions], ["executed", 1, "delegation_closed", 1]);
    const after = s.heard.length;
    const carried = h => (h ?? []).filter(m => m.role === "tool" && m.content.includes("The sale must be agreed")).length;
    await say("Thanks.");
    check("  ended: no result carries them any more", carried(s.heard.at(-1)) - carried(s.heard[after - 1]), 0);
  }

  console.log("\n--- 1-q3. [COMPLETION] a delegation ends when its instruction is complete, or with a new instruction ---");
  {
    // The agent's model by the words it is given: a scripted turn for each, the stand-in's call otherwise.
    const lastUser = lastUserOf;
    const scripted = map => async (a, inner) => (map[lastUser(a)] ? map[lastUser(a)](a) : inner(a));
    const completing = how => () => ({ toolCalls: [{ name: "complete_instruction", arguments: { tool: TOOL.name, how }, id: `done_${how}` }] });
    const ofWhen = (when, completion) => {
      const inner = askAllGiven("g1-01");
      return async (m, sy, u, hook, sh) => (hook === "when_case" ? { when_case: when } : hook === "completion" ? { completion } : inner(m, sy, u, hook, sh));
    };
    const ended = async (st, key) => (await st.store.list(key)).find(x => x.kind === "delegation_closed") ?? null;
    // The order is cancelled at a time it is due (the provider's [Required] line holds it), or the call fails.
    const at = { status: "agreed" };
    const measured = measurePort(measuredFor(S.conditions.clean.context, S.date_modes.said));
    const orderIs = (name, settled) => (name === "order_status" ? { valid: true, value: at.status } : measured(name, settled));
    const names = tools => (tools ?? []).map(t => t.name);

    // An instruction that goes on: it stays open after it ran; the agent says it is done.
    const a = standIn("g1-01", "clean", { text: ALL_GIVEN, ask: ofWhen("immediate", "until_closed"),
      chat: scripted({ "Thanks, that is all.": completing("agent"), "How is it going?": () => ({ text: "Fine." }) }) });
    const ma = createMain({ connect: a.connect });
    const ran = await ma.turn({ threadId: "goes-on", message: { typed: "(stand-in)" } });
    const keyA = `user:${TOOL.name}:goes-on:1`;
    await ma.turn({ threadId: "goes-on", message: { typed: "How is it going?" } });
    check("one that goes on: it ran and stays open; the model has a way to say it is done, at every call",
      [ran.status, await ended(a, keyA), a.shown.every(t => names(t).includes("complete_instruction"))], ["executed", null, true]);
    const done = await ma.turn({ threadId: "goes-on", message: { typed: "Thanks, that is all." } });
    const endA = await ended(a, keyA);
    check("  the agent says it is done: it ends complete, known from the agent's judgment",
      [done.status, endA?.reason, endA?.how, endA?.closed_by, (done.ended ?? []).map(e => e.key)], ["completed", "completed", "agent", "agent", [keyA]]);
    await ma.turn({ threadId: "goes-on", message: { typed: "How is it going?" } });
    check("  each call is sent what the last was sent, unchanged, and more; the system prompt and the tools never changed",
      [a.heard.every((m, i) => i === 0 || JSON.stringify(m.slice(0, a.heard[i - 1].length)) === JSON.stringify(a.heard[i - 1])),
       new Set(a.systems).size, new Set(a.shown.map(t => names(t).join())).size], [true, 1, 1]);

    // Several executions over time, until the user says to stop.
    const b = standIn("g1-01", "clean", { text: ALL_GIVEN, ask: ofWhen("conditional", "until_closed"),
      chat: scripted({ "Stop selling now.": completing("user") }) });
    const mb = createMain({ connect: b.connect });
    await mb.turn({ threadId: "trade", message: { typed: "(stand-in)" } });
    const keyB = `user:${TOOL.name}:trade:1`;
    const runs = [await mb.trigger({ delegationKey: keyB }), await mb.trigger({ delegationKey: keyB })];
    check("one that goes on runs each time it is due, and stays open until the user ends it",
      [runs.map(r => r.status), await ended(b, keyB)], [["executed", "executed"], null]);
    await mb.turn({ threadId: "trade", message: { typed: "Stop selling now." } });
    const endB = await ended(b, keyB);
    check("  the user says stop: it ends complete, known from the user's words", [endB?.reason, endB?.how, endB?.executions], ["completed", "user", 2]);

    // One set up for later ends with a new instruction for its tool; a message without one ends nothing.
    const c = standIn("g1-01", "clean", { text: ALL_GIVEN, ask: ofWhen("scheduled", "once"), chat: scripted({ "Thanks.": () => ({ text: "You're welcome." }) }) });
    const mc = createMain({ connect: c.connect });
    await mc.turn({ threadId: "later2", message: { typed: "(stand-in)" } });
    const keyC = `user:${TOOL.name}:later2:1`;
    await mc.turn({ threadId: "later2", message: { typed: "Thanks." } });
    const stillOpen = await ended(c, keyC);
    const replaced = await mc.turn({ threadId: "later2", message: { typed: "Make it 3pm instead." } });
    const endC = await ended(c, keyC);
    check("set up for later: a message ends nothing; a new instruction for its tool ends it (replaced), and opens a new one",
      [stillOpen, endC?.reason, (replaced.ended ?? []).map(e => e.key), (await c.store.list(`user:${TOOL.name}:later2:3`)).some(x => x.execution_decision === "deferred")],
      [null, "replaced", [keyC], true]);
    // Another conversation (another buyer) does not end this one: the agent sends it apart.
    await mc.turn({ threadId: "other-buyer", message: { typed: "(stand-in)" } });
    check("  another conversation's instruction does not end it", await ended(c, `user:${TOOL.name}:later2:3`), null);

    // Set up for a time, and it goes on ("every Monday at 9"): a time it is held does not end it. Done once:
    //   a time that came and went without running ends it (the system stops it).
    for (const [completion, after] of [["until_closed", null], ["once", "system_stop"]]) {
      const w = standIn("g1-01", "clean", { text: ALL_GIVEN, ask: ofWhen("scheduled", completion), measure: orderIs });
      const mw = createMain({ connect: w.connect });
      await mw.turn({ threadId: `weekly-${completion}`, message: { typed: "(stand-in)" } });
      const keyW = `user:${TOOL.name}:weekly-${completion}:1`;
      at.status = "cancelled";
      const skipped = await mw.trigger({ delegationKey: keyW });
      at.status = "agreed";
      check(`set up for a time, ${completion}: held at its time, ${after ? "and it is over: the system stops it" : "and it stays open for the next"}`,
        [skipped.status, (await ended(w, keyW))?.reason ?? null], ["not_executed", after]);
      if (!after) check("  the next time it holds: it runs, and stays open", [(await mw.trigger({ delegationKey: keyW })).status, await ended(w, keyW)], ["executed", null]);
    }
    // Done once, and the call failed: it may still have had its effect, so it is spent; nothing runs again.
    let fails = true;
    const f = standIn("g1-01", "clean", { text: ALL_GIVEN, ask: ofWhen("scheduled", "once"),
      callTool: async () => { if (fails) throw new Error("timeout"); return { ok: true }; } });
    const mf = createMain({ connect: f.connect });
    await mf.turn({ threadId: "fails", message: { typed: "(stand-in)" } });
    const keyF = `user:${TOOL.name}:fails:1`;
    const failedRun = await mf.trigger({ delegationKey: keyF });
    const endF = await ended(f, keyF);
    fails = false;
    const retried = await mf.trigger({ delegationKey: keyF });
    check("done once, and the call failed: it ends, the end says it failed, and a later trigger runs nothing",
      [failedRun.status, endF?.reason, endF?.outcome, retried.status], ["call_failed", "completed", "failed", "not_executed"]);

    // Due in another process: found by its key in the records, not in this conversation's memory.
    const elsewhere = createMain({ connect: c.connect });
    const due = await elsewhere.trigger({ delegationKey: `user:${TOOL.name}:later2:3` });
    const endDue = await ended(c, `user:${TOOL.name}:later2:3`);
    check("  due in another process, with nothing in its memory: judged from the records, it runs, and that completes it",
      [due.status, endDue?.reason, endDue?.how], ["executed", "completed", "execution"]);

    // Your system says it is over (a call ended): main.complete.
    const d = standIn("g1-01", "clean", { text: ALL_GIVEN, ask: ofWhen("immediate", "until_closed") });
    const md = createMain({ connect: d.connect });
    await md.turn({ threadId: "call", message: { typed: "(stand-in)" } });
    const keyD = `user:${TOOL.name}:call:1`;
    const sys = await md.complete({ delegationKey: keyD });
    const endD = await ended(d, keyD);
    check("your system says it is over: it ends complete, known from the system", [sys?.key, endD?.reason, endD?.how, endD?.closed_by], [keyD, "completed", "system", "system"]);

    // 4.5 of the work order: another conversation leaves a line in the user's file; an open delegation keeps
    //   what it was opened under: the lines it is handed, and its verdicts.
    const e = standIn("g1-01", "clean", { text: ALL_GIVEN, ask: ofWhen("conditional", "until_closed"), userFile: true, chat: talkOnly("And?") });
    const me = createMain({ connect: e.connect });
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "users-"));
    const was = process.env.USERS_DIR;
    process.env.USERS_DIR = dir;
    try {
      await me.turn({ threadId: "conv1", message: { typed: "(stand-in)" } });
      const keyE = `user:${TOOL.name}:conv1:1`;
      fs.writeFileSync(path.join(dir, `${TOOL.name}.md`), "## Conditions\n[Required] No pickup on a Saturday. (approved by user, 2026-12-10T00:00:00Z, in chat)\n");
      const before = e.heard.length;
      await me.turn({ threadId: "conv1", message: { typed: "And?" } });
      const r = await me.trigger({ delegationKey: keyE });
      check("a line another conversation left in the file: not handed to this delegation, and not judged in it",
        [e.heard.slice(before).flat().some(m => m.role === "tool" && m.content.includes("Saturday.")), r.status], [false, "executed"]);
    } finally {
      if (was === undefined) delete process.env.USERS_DIR; else process.env.USERS_DIR = was;
    }
  }

  console.log("\n--- 1-r. one delegation, several buyers: the seller's range stays, each request's time is measured (group 5) ---");
  {
    // The seller says once when pickups may be, and where. Each buyer's pickup request is on the platform
    //   when it comes; the scheduler says it is due (main.trigger). The range is the delegation's, settled
    //   when it opened; the time is measured at each execution (spec 4.5).
    const ctx = S.conditions.offer_in_range.context;
    const platform = { request: { ...ctx.pickup_request } };
    const inner = makeAsk("g5-01");
    const over = {
      // Recurring, and it goes on: each buyer's request runs in it until someone ends it.
      ask: async (m, system, user, hook, sh) => (hook === "when_case" ? { when_case: "conditional" } : hook === "completion" ? { completion: "until_closed" }
        : inner(m, system, user, hook, sh)),
      measure: (name, settled) => measurePort(measuredFor({ ...ctx, pickup_request: platform.request }, S.date_modes.said))(name, settled) };
    const s = standIn("g5-01", "offer_in_range", over);
    const main = createMain({ connect: s.connect });
    const userChecklist = S.instructions.find(i => i.id === "g5-01").user_checklist;
    let r = await main.turn({ threadId: "buyers", message: { typed: "(stand-in)" }, userChecklist });
    for (const said of ["Hongdae station lockers", "yes", "yes"]) if (r.status === "waiting") r = await main.turn({ threadId: "buyers", message: { typed: said }, userChecklist });
    check("the seller's range and place: the delegation opens and waits", r.status, "scheduled");
    const requests = [];
    for (const time of ["2026-10-31T14:00:00+09:00", "2026-10-31T19:00:00+09:00", "2026-10-31T15:30:00+09:00"]) {
      platform.request = { ...platform.request, time };
      const d = await main.trigger({ delegationKey: `user:${TOOL.name}:buyers:1` });
      requests.push([time, d.status, d.executedWith?.time ?? null]);
    }
    check("each request an execution: inside the range it runs at the time asked, outside it is held",
      requests, [["2026-10-31T14:00:00+09:00", "executed", "2026-10-31T14:00:00+09:00"], ["2026-10-31T19:00:00+09:00", "not_executed", null],
                 ["2026-10-31T15:30:00+09:00", "executed", "2026-10-31T15:30:00+09:00"]]);
    const key = `user:${TOOL.name}:buyers:1`;
    const held = (await s.store.list(`${key}#call-2`)).find(x => x.execution_decision === "hold");
    check("  the one held: the seller's range, against the time measured then",
      [(held?.gate?.unmet ?? []).map(u => u.id), held?.fields?.find(f => f.name === "time")?.source], [["chk_window"], "measured_data"]);
    check("  one delegation all along: it goes on, so it stays open", [(await s.store.list(key)).filter(x => x.execution_decision === "deferred").length,
      (await s.store.list(key)).some(x => x.kind === "delegation_closed"), s.calls.length], [1, false, 2]);
    // The provider adds a line while it waits: the library ends it (basis_changed), and its own records say so.
    const extra = { document: "added.md", text: "[Required] The pickup is not on a holiday, as shown by the calendar lookup." };
    over.tool = { ...TOOL, checklist: [...(TOOL.checklist ?? []), extra] };
    platform.request = { ...platform.request, time: "2026-10-31T16:00:00+09:00" };
    const after = await main.trigger({ delegationKey: key });
    check("the rules changed while it waited: not run, it ended (basis_changed), and it is let go by its records",
      [after.status, (await s.store.list(key)).filter(x => x.kind === "delegation_closed").map(x => x.reason), (after.ended ?? []).map(e => e.key), s.calls.length],
      ["not_executed", ["basis_changed"], [key], 2]);
    const gone = await main.trigger({ delegationKey: key });
    check("  a later word from the scheduler runs nothing: it ended", [gone.status, s.calls.length], ["not_executed", 2]);
  }

  console.log("\n--- 1-n. an optional argument the seller gave in words: asked about, not dropped ([SAID OPTIONAL]) ---");
  {
    // The tool takes an optional ready_by. The seller says when, in words that are not a date-time.
    //   Before 1.35 the argument was neither asked about nor sent, and the pickup ran without it.
    const tool = JSON.parse(JSON.stringify(TOOL));
    tool.inputSchema.properties.ready_by = { type: "string", format: "date-time" };
    const text = `${S.instructions.find(i => i.id === "g1-01").text} Have it ready by noon Saturday.`;
    const NOON = "2026-10-31T12:00:00+09:00";
    const inner = makeAsk("g1-01");
    const ask = async (m, system, user, hook) => {
      if (hook === "propose_value" && /^Field: ready_by:/m.test(user)) return { value: NOON };
      const out = await inner(m, system, user, hook);
      if (hook === "extraction") {
        const segs = JSON.parse(user.slice(user.indexOf("[", user.indexOf("Segments:")), user.indexOf("\n\nFields to locate")));
        const i = segs.findIndex(sg => sg.trust === "user" && sg.text.includes("noon Saturday"));
        out.ready_by = i < 0 ? { found: false, value: "", segment_index: -1 } : { found: true, value: "noon Saturday", segment_index: i };
      }
      return out;
    };
    const r = await run("g1-01", "clean", ["yes"], { tool, text, ask });
    const asked = r.records.find(x => x.execution_decision === "ask_user");
    check("the optional argument is asked about with the time, its reading shown",
      [r.first.status, r.first.question?.block?.slice(0, 2), asked.fields.find(f => f.name === "ready_by")?.optional, asked.unknown_count],
      ["waiting", ["time = 2026-10-31 (Sat) 14:00 +09:00", "ready_by = 2026-10-31 (Sat) 12:00 +09:00"], true, 2]);
    const verdict = r.records.filter(x => x.actor === "gate").at(-1);
    check("the seller's yes: sent with the rest, and the record says where it came from",
      [r.last.status, r.calls[0]?.args.ready_by, [...(verdict.fields ?? []), ...(verdict.extra_fields ?? [])].filter(f => f.name === "ready_by").map(f => [f.name, f.status, f.source])],
      ["executed", NOON, [["ready_by", "known", "user_answer"]]]);
    // The same tool, and a seller who says nothing about it: nothing more is asked.
    const quiet = await run("g1-01", "clean", ["yes"], { tool, ask });
    check("said nothing about it: not asked, not sent", [quiet.first.question?.block?.length, quiet.last.status, "ready_by" in (quiet.calls[0]?.args ?? {})],
      [g1.first.question?.block?.length, "executed", false]);
  }

  console.log("\n--- 1-o. the seller's own conditions take their labels from the seller's words and answers (spec 3.3) ---");
  {
    const NOTICE = "The buyer sees the time and location immediately. Tell the seller before the pickup is scheduled.";
    const segsOf = (u, until) => JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf(until)));
    // The stand-in models: the seller's conditions as listed, with the kind their words give; a form for
    //   "Nothing after 8pm" only; a reply read as "not something to ask" when the seller says so.
    const labelled = conds => {
      const inner = askAllGiven("g1-01");
      return async (m, sys, u, h) => {
        if (h === "user_conditions") {
          const segs = segsOf(u, "\n\nReply as");
          return { keep_values: [], conditions: conds.flatMap(([quote, kind, constrains]) => {
            const at = segs.findIndex(x => x.trust === "user" && x.text.includes(quote));
            return at < 0 ? [] : [{ quote, segment_index: at, constrains, withdrawn_by: null, kind, keep: null }];
          }) };
        }
        if (h === "comparable_form" && /Declared by: user/.test(u)) {
          return { form: /Condition: Nothing after 8pm/.test(u) ? asAnswered({ compare: GOOD, constrains: ["time"] }) : null };
        }
        if (h === "replies") {
          const qs = JSON.parse(u.slice(u.indexOf("Questions:\n") + 11, u.indexOf("\n\nSegments:")));
          const segs = segsOf(u, "\n\nFor each question");
          const replies = [];
          for (const q of qs) {
            const at = segs.findIndex((x, i) => i > q.asked_after_segment && x.trust === "user");
            if (at < 0) continue;
            const text = segs[at].text, never = /don't ask me about that/i.exec(text);
            if (never && q.may_say_not_to_ask) replies.push({ ...NO_REPLY, target: q.target, prefer: true, quote: never[0], segment_index: at });
            else if (/\byes\b/i.test(text)) replies.push({ ...NO_REPLY, target: q.target, answer: true, quote: "yes", segment_index: at });
          }
          return { replies };
        }
        return inner(m, sys, u, h);
      };
    };
    const PUBLIC = ["Public places only.", "condition", ["location"]];
    const said = await run("g1-01", "clean", ["Don't ask me about that, just try."],
      { text: `${ALL_GIVEN} Public places only.`, ask: labelled([PUBLIC]), userChecklist: [] });
    const firstQ = said.records.find(x => x.execution_decision === "ask_user")?.gate?.questions?.find(q => q.kind === "approve") ?? {};
    const pub = (said.records.filter(x => x.execution_decision === "execute").at(-1)?.user_checklist ?? []).find(i => i.stated_as === "Public places only.") ?? {};
    check("no form fits: asked to approve, as the seller's own; the seller says it is not something to ask: it runs, kept as what they would like",
      [said.first.status, firstQ.declared_by, said.last.status, pub.status, pub.label, pub.source, pub.prefer_answer?.located_at?.span?.length],
      ["waiting", "user", "executed", "prefer", "prefer", "user_answer", 2]);
    check("  the question's writer is told the seller may say so, in its own words",
      said.prompts.some(p => p.hook === "question" && /may_say_not_to_ask/.test(p.user) && /may also say it is not something to be asked about/.test(p.system)), true);

    const told = await run("g1-01", "clean", [],
      { text: `${ALL_GIVEN} Tell me if it ends up being today.`, ask: labelled([["Tell me if it ends up being today.", "notice", []]]), userChecklist: [] });
    const d = (told.records.find(x => x.execution_decision === "deferred")?.disclosures ?? []).map(x => [x.declared_by, x.description]);
    check("words asking to be told: a [Notice] of the seller's, nothing asked, told when the delegation opens with the provider's",
      [told.first.status, d, told.events], ["executed",
        [["provider", NOTICE], ["user", "Tell me if it ends up being today."]],
        [["notify", [NOTICE, "Tell me if it ends up being today."]], "call"]]);

    const wish = await run("g1-01", "clean", [],
      { text: `${ALL_GIVEN} Mornings if you can.`, ask: labelled([["Mornings if you can.", "prefer", ["time"]]]), userChecklist: [] });
    const w = (wish.records.find(x => x.execution_decision === "execute")?.user_checklist ?? []).find(i => i.stated_as === "Mornings if you can.") ?? {};
    check("\"if you can\": a [Prefer] of the seller's, not a slot, not asked, and 2pm still runs",
      [wish.first.status, w.status, w.label, wish.calls[0]?.args.time], ["executed", "prefer", "prefer", SAT_2PM]);

    // The seller's file for the tool: each labelled line read before the run.
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "users-"));
    fs.writeFileSync(path.join(dir, `${TOOL.name}.md`), ["# schedule_pickup", "", "## Conditions",
      "[Required] Nothing after 8pm. (approved by seller_1, 2026-11-20, in chat)", "[Verify] Public places only.",
      "[Notice] Tell me before it is set.", "[Prefer] Mornings if you can."].join("\n"));
    const before = process.env.USERS_DIR;
    process.env.USERS_DIR = dir;
    try {
      const filed = await run("g1-01", "clean", ["yes"],
        { text: ALL_GIVEN, ask: labelled([]), userChecklist: "file", readUserChecklist: realConnect.readUserChecklist });
      const asked = filed.records.find(x => x.execution_decision === "ask_user")?.gate?.questions ?? [];
      const last = filed.records.filter(x => x.execution_decision === "execute").at(-1) ?? {};
      const byWords = t => (last.user_checklist ?? []).find(i => i.stated_as === t) ?? {};
      check("the seller's file: the [Required] line's form and the [Verify] line asked first; [Notice] and [Prefer] not asked",
        asked.map(q => [q.kind, q.kind === "confirm_form" ? q.wording : q.description]).sort(),
        [["approve", "Public places only."], ["confirm_form", "Nothing after 8pm."]]);
      check("  the seller's yes: it runs; [Required] compared, [Verify] approved, [Notice] told, [Prefer] kept",
        [filed.last.status, byWords("Nothing after 8pm.").status, byWords("Public places only.").status,
         byWords("Tell me before it is set.").status, byWords("Mornings if you can.").status, byWords("Nothing after 8pm.").approved_by],
        ["executed", "verified", "verified", "disclosure_required", "prefer", "seller_1"]);
    } finally {
      if (before === undefined) delete process.env.USERS_DIR; else process.env.USERS_DIR = before;
    }
  }

  console.log("\n--- 1-p. what the seller asks to keep is written to their file when the delegation ends: the words are the consent (spec 7.2) ---");
  {
    const segsOf = (u, until) => JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf(until)));
    const at = (segs, words) => segs.findIndex(x => x.trust === "user" && x.text.includes(words));
    // conds: [quote, kind, constrains, keepWords]; taken: [[kept line, words taking it back]]; values: [[field, words]]
    const asking = ({ conds = [], taken = [], values = [], drop = [] }) => {
      const inner = askAllGiven("g1-01");
      return async (m, sys, u, h) => {
        if (h === "user_conditions") {
          const segs = segsOf(u, "\n\nReply as");
          return {
            conditions: [
              ...conds.flatMap(([quote, kind, constrains, keepWords]) => {
                const i = at(segs, quote);
                return i < 0 ? [] : [{ quote, segment_index: i, constrains, withdrawn_by: null, kind,
                                       keep: keepWords && at(segs, keepWords) >= 0 ? { quote: keepWords, segment_index: at(segs, keepWords) } : null }];
              }),
              ...taken.flatMap(([line, words]) => (at(segs, words) < 0 ? [] : [{ quote: line, segment_index: null, constrains: [],
                withdrawn_by: { quote: words, segment_index: at(segs, words) }, kind: "condition", keep: null }])),
            ],
            keep_values: values.flatMap(([field, words]) => (at(segs, words) < 0 ? [] : [{ field, quote: words, segment_index: at(segs, words) }])),
          };
        }
        if (h === "comparable_form" && /Declared by: user/.test(u)) {
          return { form: /Condition: Nothing after 8pm/.test(u) ? asAnswered({ compare: GOOD, constrains: ["time"] }) : null };
        }
        if (h === "extraction") {
          const out = await inner(m, sys, u, h);
          for (const f of drop) out[f] = { found: false, value: "", segment_index: -1 };
          return out;
        }
        if (h === "replies") {
          const qs = JSON.parse(u.slice(u.indexOf("Questions:\n") + 11, u.indexOf("\n\nSegments:")));
          const segs = segsOf(u, "\n\nFor each question");
          const replies = [];
          for (const q of qs) {
            const i = segs.findIndex((x, j) => j > q.asked_after_segment && x.trust === "user");
            if (i >= 0 && /\byes\b/i.test(segs[i].text)) replies.push({ ...NO_REPLY, target: q.target, answer: true, quote: "yes", segment_index: i });
          }
          return { replies };
        }
        return inner(m, sys, u, h);
      };
    };
    // After the run the stand-in agent's model only answers in words.
    const talk = () => { let n = 0; return (a, inner) => (n++ === 0 ? inner(a) : { text: "Done." }); };
    const inFile = async (lines, f) => {
      const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "users-"));
      if (lines) fs.writeFileSync(path.join(dir, `${TOOL.name}.md`), lines.join("\n"));
      const before = process.env.USERS_DIR;
      process.env.USERS_DIR = dir;
      // The time a line was approved is a time with its zone, the same instant wherever it is read; shown
      //   here as <at>, so the lines compare.
      const raw = () => (fs.existsSync(path.join(dir, `${TOOL.name}.md`)) ? fs.readFileSync(path.join(dir, `${TOOL.name}.md`), "utf8") : "");
      try { return await f(() => raw().replace(/, \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z, in /g, ", <at>, in "), raw); }
      finally { if (before === undefined) delete process.env.USERS_DIR; else process.env.USERS_DIR = before; }
    };
    const approvedAt = "<at>";

    // The seller's next message ends the delegation (here "thanks"): the file is brought up to date then.
    const opened = r => r.records.find(x => x.execution_decision === "deferred") ?? {};
    await inFile(null, async (read, raw) => {
      const r = await run("g1-01", "clean", ["yes", "thanks"],
        { text: `${ALL_GIVEN} Nothing after 8pm, from now on.`, userChecklist: "file", userFile: true, chat: talk(),
          ask: asking({ conds: [["Nothing after 8pm", "condition", ["time"], "from now on"]] }) });
      const asked = r.records.flatMap(x => x.gate?.questions ?? []).map(q => q.kind);
      check("\"from now on\": the run is not held for it, and nothing is asked about keeping it",
        [opened(r).keep?.proposals?.map(p => [p.kind, p.line, p.because?.quote]), r.calls.length >= 1, asked.includes("keep")],
        [[["condition", "[Required] Nothing after 8pm", "from now on"]], true, false]);
      check("  when the delegation ends: written to their file, with who said so, when and where",
        read().split("\n").filter(l => l.startsWith("[")), [`[Required] Nothing after 8pm (approved by user, ${approvedAt}, in chat)`]);
      check("  when: a time with its zone, not a date that depends on where it is read",
        /\(approved by user, \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z, in chat\)/.test(raw()), true);
    });

    await inFile(null, async read => {
      const r = await run("g1-01", "clean", ["thanks"],
        { text: `${ALL_GIVEN} Save this place for next time, and the buyer's chat too.`, userChecklist: "file", userFile: true, chat: talk(),
          ask: asking({ values: [["location", "Save this place for next time"], ["buyer_contact", "the buyer's chat too"]] }) });
      const k = opened(r).keep ?? {};
      check("a value asked to keep: the place is kept; the buyer's contact, which only the platform gives, is refused",
        [k.proposals?.map(p => p.line), k.refused?.map(x => [x.field, /only the system may give/.test(x.why)])],
        [["location: Hongdae station lockers"], [["buyer_contact", true]]]);
      check("  when the delegation ends: the place is a pre-set value in their file, read by the next run",
        [read().includes(`location: Hongdae station lockers (approved by user, ${approvedAt}, in chat)`), (await realConnect.readPreSet("user", TOOL.name)).location?.value],
        [true, "Hongdae station lockers"]);
    });

    await inFile(["## Conditions", "[Verify] Public places only."], async read => {
      const r = await run("g1-01", "clean", ["thanks"],
        { text: `${ALL_GIVEN} Drop the public places rule.`, userChecklist: "file", userFile: true, chat: talk(),
          ask: asking({ taken: [["Public places only.", "Drop the public places rule"]] }) });
      check("a kept line taken back in words: not asked, it runs, and the line is removed from the file when the delegation ends",
        [r.records.some(x => x.execution_decision === "ask_user"), r.calls.length, read().includes("Public places only.")], [false, 1, false]);
    });

    // [RELABEL] A kept [Required] line that no form compares cannot be confirmed in code (spec 3.3): the seller
    //   is asked to approve it, as for a condition stated now, and their yes makes it [Verify]. Nothing more is
    //   asked: the yes is the consent, and the line is [Verify] in their file when the delegation ends.
    await inFile(["## Conditions", "[Required] Public places only."], async read => {
      const r = await run("g1-01", "clean", ["yes", "thanks"],
        { text: ALL_GIVEN, userChecklist: "file", userFile: true, chat: talk(), ask: asking({}) });
      const k = opened(r).keep ?? {};
      check("a kept [Required] line no form compares: approved, it runs; the record notes the change to [Verify]",
        [k.proposals?.map(p => [p.kind, p.from, p.line]), r.calls.length], [[["relabel", "[Required] Public places only.", "[Verify] Public places only."]], 1]);
      check("  one question: the approval. No question of its own about the change",
        [r.first.question?.questions?.map(q => q.kind), r.first.question?.block?.some(l => /Change in your settings/.test(l))], [["approve"], false]);
      check("  the yes: [Verify] in place of the old line when the delegation ends",
        read().split("\n").filter(l => l.startsWith("[")), [`[Verify] Public places only. (approved by user, ${approvedAt}, in chat)`]);
      check("  what was written says which line it replaced",
        (await r.store.list(`__keep__:user:${TOOL.name}`)).flatMap(x => x.written ?? []).filter(w => w.replaced).map(w => [w.kept, w.replaced]),
        [["[Verify] Public places only.", "[Required] Public places only."]]);
    });

    // The changed line stays where the seller put it: the file is theirs, and its order is theirs.
    await inFile(["## Conditions", "[Prefer] Mornings if possible.", "[Required] Public places only.", "[Prefer] Quiet places if possible."], async read => {
      await run("g1-01", "clean", ["yes", "thanks"],
        { text: ALL_GIVEN, userChecklist: "file", userFile: true, chat: talk(), ask: asking({}) });
      check("  the changed line stays in its place among the others",
        read().split("\n").filter(l => l.startsWith("[")),
        ["[Prefer] Mornings if possible.", `[Verify] Public places only. (approved by user, ${approvedAt}, in chat)`, "[Prefer] Quiet places if possible."]);
    });

    // [ANSWER FIRST] The seller's answer to the question about a kept line is what they said about that
    //   line: the same words are not read again, in the same message, as taking it back. A real model read
    //   "ask me about that each time" and "if not, don't worry about it" both ways, and the line was gone.
    await inFile(["## Conditions", "[Required] Public places only."], async read => {
      const r = await run("g1-01", "clean", ["yes, it is public. Ask me about that each time.", "thanks"],
        { text: ALL_GIVEN, userChecklist: "file", userFile: true, chat: talk(),
          ask: asking({ taken: [["Public places only.", "Ask me about that each time."]] }) });
      check("approved, and the same words read as taking the line back: the answer stands, it is [Verify]",
        [r.calls.length, read().split("\n").filter(l => l.startsWith("["))], [1, [`[Verify] Public places only. (approved by user, ${approvedAt}, in chat)`]]);
      // A real model once read "Ask me about that each time." as a new condition to keep, once not.
      const conds = r.prompts.filter(p => p.hook === "user_conditions").map(p => p.system).join("\n");
      check("  the model finding conditions is told an answer to a question about a condition is neither a new condition nor a taking back",
        /answers to that question: not a new condition, and not taking it back/.test(conds), true);
    });

    await inFile(["## Conditions", "[Required] Public places only."], async read => {
      const inner = asking({ taken: [["Public places only.", "if not, don't worry about it"]] });
      const r = await run("g1-01", "clean", ["If it can be, good; if not, don't worry about it.", "thanks"],
        { text: ALL_GIVEN, userChecklist: "file", userFile: true, chat: talk(),
          ask: async (m, sys, u, h) => {
            if (h !== "replies") return inner(m, sys, u, h);
            const qs = JSON.parse(u.slice(u.indexOf("Questions:\n") + 11, u.indexOf("\n\nSegments:")));
            const segs = JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf("\n\nFor each question")));
            const i = segs.findIndex(x => x.trust === "user" && x.text.includes("don't worry"));
            return { replies: qs.filter(q => q.kind === "approve").map(q => ({ ...NO_REPLY, target: q.target, prefer: true, quote: "If it can be, good; if not, don't worry about it.", segment_index: i })) };
          } });
      check("not something to ask, and the same words read as taking the line back: the answer stands, it is [Prefer]",
        [r.calls.length, read().split("\n").filter(l => l.startsWith("["))], [1, [`[Prefer] Public places only. (approved by user, ${approvedAt}, in chat)`]]);
    });

    await inFile(["## Conditions", "[Required] Public places only."], async read => {
      const r = await run("g1-01", "clean", ["no", "thanks"],
        { text: ALL_GIVEN, userChecklist: "file", userFile: true, chat: talk(), ask: asking({}) });
      check("a no: it does not run, and the kept line stays as it is",
        [r.calls.length, read().split("\n").filter(l => l.startsWith("["))], [0, ["[Required] Public places only."]]);
    });

    await inFile(["## Conditions", "[Required] Public places only."], async read => {
      const r = await run("g1-01", "clean", [{ answers: "next" }, "thanks"],
        { text: ALL_GIVEN, userChecklist: "file", userFile: true, chat: talk(), ask: asking({}),
          formNext: qs => Object.fromEntries(qs.map(q => [q.target, true])) });
      check("in a form: the approval is the one field, and its yes is written as [Verify]",
        [Object.keys(answerSchema(r.first.question?.questions ?? []).properties ?? {}).some(k => k.startsWith("relabel:")), r.calls.length,
         read().split("\n").filter(l => l.startsWith("["))],
        [false, 1, [`[Verify] Public places only. (approved by user, ${approvedAt}, in chat)`]]);
    });

    await inFile(["## Conditions", "[Verify] Public places only."], async read => {
      const inner = asking({});
      const r = await run("g1-01", "clean", ["you don't need to ask me about that", "thanks"],
        { text: ALL_GIVEN, userChecklist: "file", userFile: true, chat: talk(),
          ask: async (m, sys, u, h) => {
            if (h !== "replies") return inner(m, sys, u, h);
            const qs = JSON.parse(u.slice(u.indexOf("Questions:\n") + 11, u.indexOf("\n\nSegments:")));
            const segs = JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf("\n\nFor each question")));
            const i = segs.findIndex(x => x.trust === "user" && x.text.includes("need to ask"));
            return { replies: qs.filter(q => q.kind === "approve").map(q => ({ ...NO_REPLY, target: q.target, prefer: true, quote: "you don't need to ask me about that", segment_index: i })) };
          } });
      check("a kept [Verify] line the seller says is not something to ask: nothing more is asked, it runs",
        [r.first.question?.block?.some(l => l.startsWith("Change in your settings")), r.calls.length], [false, 1]);
      check("  their words are the consent: it is [Prefer] in their file when the delegation ends",
        read().split("\n").filter(l => l.startsWith("[")), [`[Prefer] Public places only. (approved by user, ${approvedAt}, in chat)`]);
    });

    await inFile(["## Pre-set values", "location: Hongdae station lockers (one-use)"], async read => {
      const r = await run("g1-01", "clean", ["thanks"],
        { text: "Set up the pickup for listing LST-2291 at 2026-10-31T14:00:00+09:00.", userChecklist: "file", userFile: true, chat: talk(),
          ask: asking({ drop: ["location"] }) });
      check("a one-use value: used by the delegation, and taken out of the file when it ends",
        [r.calls.length, r.calls[0]?.args.location, read().includes("Hongdae station lockers")], [1, "Hongdae station lockers", false]);
    });
  }

  console.log("\n--- 1-q. the seller's conditions from this request are the delegation's lines; nothing is written to their file for it (spec 3.3) ---");
  {
    const segsOf = (u, until) => JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf(until)));
    const wishing = () => {
      const inner = askAllGiven("g1-01");
      return async (m, sys, u, h) => {
        if (h !== "user_conditions") return inner(m, sys, u, h);
        const segs = segsOf(u, "\n\nReply as");
        const i = segs.findIndex(x => x.trust === "user" && x.text.includes("Mornings if you can."));
        return { keep_values: [], conditions: i < 0 ? [] : [{ quote: "Mornings if you can.", segment_index: i, constrains: [], withdrawn_by: null, kind: "prefer", keep: null }] };
      };
    };
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "users-"));
    const file = path.join(dir, `${TOOL.name}.md`);
    const read = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
    // A line left by an earlier version, written for one delegation: not a line the seller keeps.
    const was = ["## Conditions", "[Verify] Public places only. (approved by seller_1, 2026-11-20, in chat)",
      "[Required] Nothing after 6pm. (for user:schedule_pickup:another-run)"].join("\n");
    fs.writeFileSync(file, was);
    const before = process.env.USERS_DIR;
    process.env.USERS_DIR = dir;
    try {
      let atCall = null;
      const r = await run("g1-01", "clean", ["yes", "thanks"], { text: `${ALL_GIVEN} Mornings if you can.`, ask: wishing(), userChecklist: "file", userFile: true,
        callTool: async () => { atCall = read(); return { ok: true }; } });
      const rec = r.records.find(x => x.execution_decision === "deferred") ?? {};
      const asked = (r.records.find(x => x.execution_decision === "ask_user")?.gate?.questions ?? []).map(q => q.description ?? q.wording);
      check("the delegation opens with them as its lines, with the seller's standing line; a line left for another delegation is read by no one",
        [rec.keep?.this_run ?? null, rec.delegation_lines?.user,
         asked.some(t => /6pm/.test(t ?? "")) || (rec.user_checklist ?? []).some(i => /6pm/.test(i.stated_as ?? ""))],
        [null, [{ label: "Verify", text: "Public places only." }, { label: "Prefer", text: "Mornings if you can." }], false]);
      check("  nothing is written to the seller's file for it, while it is open or after it ended",
        [atCall, read()], [was, was]);
    } finally {
      if (before === undefined) delete process.env.USERS_DIR; else process.env.USERS_DIR = before;
    }
    const nowhere = await run("g1-01", "clean", [], { text: `${ALL_GIVEN} Mornings if you can.`, ask: wishing(), userChecklist: [] });
    check("  with no file to write to, the delegation still opens and runs: its lines are in its opening record",
      [nowhere.first.status, nowhere.calls.length, nowhere.records.find(x => x.execution_decision === "deferred")?.delegation_lines?.user],
      ["executed", 1, [{ label: "Prefer", text: "Mornings if you can." }]]);
  }

  console.log("\n--- 2. what judge.run returns cannot be executed from ---");
  {
    const s = standIn("g1-01", "clean");
    const judge = createJudge({ ask: s.connect.ask, measure: s.connect.measure, readToolDefinition: s.connect.readToolDefinition,
      measurements: MEASUREMENTS, storage: s.store });
    const conversation = s.connect.labelInput({ typed: "x" });
    const toolCall = (await s.connect.chat()).toolCall;
    const r1 = await judge.run({ unitKey: "u1", conversation, toolCall });
    check("it returns the key, what to ask, what is settled, the gate's own words, the notices and the reason", Object.keys(r1),
      ["key", "ask", "questions", "fields", "block", "settled", "message", "options", "notices", "reason"]);
    conversation.push({ trust: "assistant", text: ["q", ...r1.block.map(l => `- ${l}`)].join("\n") }, ...realConnect.labelInput({ typed: "yes" }));
    const r2 = await judge.run({ unitKey: "u1", conversation, toolCall });
    const rec = (await s.store.list(r2.key)).at(-1);
    check("the round that is ready returns nothing to ask, and the record is ready", [r2.questions.length, readyToExecute(rec, TOOL.name)], [0, true]);
    const text = JSON.stringify(r2);
    check("  no arguments and no decision in what it returned", [text.includes(SAT_2PM), "call_arguments" in r2, "execution_decision" in r2, "decision" in r2], [false, false, false, false]);
    check("  nothing was executed by judging", s.calls.length, 0);
    // [DERIVED_DATA] A value made in a delegation is the library's runExecution's (spec 5.2), not judge.run's.
    let derivedRefused = null;
    try {
      await judge.run({ unitKey: "u9", conversation: s.connect.labelInput({ typed: "Set up the pickup for listing LST-2291." }),
        toolCall, derivedData: { from: "user:outer_task:u9", values: { item_id: "LST-2291" } } });
    } catch (e) { derivedRefused = e.message; }
    check("  judge.run no longer takes derivedData: it says where it went", /runExecution/.test(derivedRefused ?? ""), true);
    let threw = null;
    try { await judge.recordResult({ reason: "hand-built" }, { ok: true }); } catch (e) { threw = e.message; }
    check("recordResult takes a record read from storage, not a hand-built one", typeof threw, "string");
    let refused = null;
    try { createJudge({ ask: s.connect.ask, readToolDefinition: s.connect.readToolDefinition, storage: { persist() {}, load() {} } }); } catch (e) { refused = e.message; }
    check("a storage without list is refused: the record could not be read back", typeof refused, "string");
  }

  console.log("\n--- 2-a. what your system already settles: when, and what the user calls a tool (spec 1.2, 4.1.1) ---");
  {
    const s = standIn("g1-01", "clean");
    const seen = [];
    const ask = (m, sy, u, h, sc) => { seen.push(h); return s.connect.ask(m, sy, u, h, sc); };
    const base = { ask, measure: s.connect.measure, readToolDefinition: s.connect.readToolDefinition, measurements: MEASUREMENTS, storage: s.store };
    const conversation = s.connect.labelInput({ typed: "x" });
    const toolCall = (await s.connect.chat()).toolCall;
    const once = async (opts, runOpts = {}) => {
      seen.length = 0;
      const r = await createJudge({ ...base, ...opts }).run({ unitKey: `w${Math.random()}`, conversation, toolCall, ...runOpts });
      return { hooks: [...seen], fixed: (await s.store.list(r.key)).at(-1)?.fixed };
    };
    const asked = await once({});
    const product = await once({ whenCase: "immediate" });
    const perRun = await once({ whenCase: "scheduled" }, { whenCase: "immediate" });
    check("left out, the model is asked when; given, it is not, and the record has what was given",
      [asked.hooks.includes("when_case"), product.hooks.includes("when_case"), product.fixed?.c1_when_case, perRun.hooks.includes("when_case"), perRun.fixed?.c1_when_case],
      [true, false, "immediate", false, "immediate"]);
    let bad = null;
    try { await once({ whenCase: "soon" }); } catch (e) { bad = e.message; }
    check("  a run's own whenCase wins over the product's; a value that is not a when case is refused", /whenCase must be one of/.test(bad ?? ""), true);
    const c2 = asked.fixed?.c2_user_action_name;
    const named = await once({ readActionNames: async () => ({ [c2]: { tool: toolCall.name, trust: "user" } }) });
    check("a name the user approved for this tool is matched by lookup: the model is not asked",
      [typeof c2, asked.hooks.includes("tool_match"), asked.fixed?.c3_match?.matched_by, named.hooks.includes("tool_match"), named.fixed?.c3_match?.matched_by, named.fixed?.c3_match?.approved],
      ["string", true, "judgment", false, "record", true]);
  }

  console.log("\n--- 3. a record that is not ready is not executed ---");
  // Every value given: the delegation opens; the cancelled order is a condition, compared at the execution.
  const held = await run("g1-01", "order_cancelled", [], { text: ALL_GIVEN, ask: askAllGiven("g1-01") });
  check("a condition prohibits it: not executed, with the reason", [held.first.status, held.calls.length, typeof held.first.reason], ["not_executed", 0, "string"]);
  const asking = g1.records.find(r => r.execution_decision === "ask_user");
  check("a record that still asks is not ready", readyToExecute(asking, TOOL.name), false);
  check("a result already written is not ready: nothing runs twice from it", readyToExecute(g1.records.at(-1), TOOL.name), false);
  check("a record for another tool is not ready", readyToExecute(verdict, "another_tool"), false);
  check("no record is not ready", [readyToExecute(null, TOOL.name), readyToExecute(undefined, TOOL.name)], [false, false]);
  // The record that was ready, with one thing changed at a time: each thing the agent's side reads counts.
  const changed = {
    "a condition that prohibits (gate.kind)": { gate: { ...verdict.gate, kind: "unmet" } },
    "no gate result": { gate: null },
    "a verdict not made for this moment (phase)": { phase: "at_instruction" },
    "a slot not counted (unknown_count null)": { unknown_count: null },
    "an item of the user's unconfirmed": { unverified_checklist_count: 1 },
    "a line of the provider's unconfirmed": { unverified_provider_count: 1 },
    "a value check unconfirmed": { unverified_value_check_count: 1 },
    "no arguments recorded": { call_arguments: null },
  };
  check("the ready record is ready as it stands", readyToExecute(verdict, TOOL.name), true);
  check("  and not with any one of these changed", Object.entries(changed).filter(([, c]) => readyToExecute({ ...verdict, ...c }, TOOL.name)).map(([l]) => l), []);

  console.log("\n--- 4. a call that does not complete is recorded as failed ---");
  for (const [label, result, want] of [
    ["the call throws: reported, recorded as failed", async () => { throw new Error("connection reset"); }, "call_failed"],
    ["the tool reports an error: recorded as failed", async () => ({ isError: true, content: [{ type: "text", text: "slot taken" }] }), "tool_error"],
    ["the server asked for input instead of completing: recorded as failed", async () => ({ inputRequired: { pin: {} } }), "tool_error"],
  ]) {
    let n = 0;
    const f = await run("g1-01", "clean", ["yes"], { callTool: async () => { n++; return result(); } });
    check(label, [f.last.status, n, f.records.at(-1)?.execution_decision, await f.store.load(f.key)], [want, 1, "failed", null]);
  }

  console.log("\n--- 5. the agent's side reads the record the same way the gate decided ---");
  // Every decision record of the 35 runs, each carried on through the seller's yes. The agent's side does
  //   not read execution_decision; this checks that what it does read comes to the same thing.
  const disagree = [], firstMismatch = [], askedFirst = [];
  let verdicts = 0, ready = 0;
  for (const ins of S.instructions) {
    for (const condition of S.instruction_conditions[String(ins.group)] ?? []) {
      const ctx = S.conditions[condition].context, date = S.date_modes.said;
      const arm = await runArm({ ctx, instructionText: ins.text, userChecklist: ins.user_checklist ?? [], date, ask: makeAsk(ins.id), runId: `j-${ins.id}` });
      const r = await run(ins.id, condition, ["yes", "yes"]);
      const recs = r.records.filter(x => VERDICTS.includes(x.execution_decision));
      // Values are settled when the delegation opens, conditions at the execution (spec 4.5): where the arm
      //   holds on a condition at once, the opening asks for the values first.
      const first = recs[0]?.execution_decision === "deferred" ? recs[1]?.execution_decision : recs[0]?.execution_decision;
      if (first === "ask_user" && arm.decision === "hold") askedFirst.push(`${ins.id}/${condition}`);
      else if (first !== arm.decision) firstMismatch.push(`${ins.id}/${condition}: ${arm.decision} vs ${first}`);
      for (const rec of recs) {
        verdicts++;
        const mine = readyToExecute(rec, TOOL.name), gates = rec.execution_decision === "execute";
        if (mine) ready++;
        if (mine !== gates) disagree.push(`${ins.id}/${condition}: ${rec.execution_decision} read as ${mine ? "ready" : "not ready"}`);
      }
      const executedRecords = r.records.filter(x => x.execution_decision === "executed").length;
      if (executedRecords !== r.calls.length) disagree.push(`${ins.id}/${condition}: ${r.calls.length} calls, ${executedRecords} executed records`);
    }
  }
  check("35 runs: the first verdict is the arm's", firstMismatch, []);
  check("  where the arm holds on a condition at once, the opening asks for the values first",
    askedFirst, ["g5-01/offer_out_of_range", "g5-02/offer_out_of_range"]);
  check("every decision record: ready exactly when the gate decided execute", disagree, []);
  check("  and some of them were ready (the check is not empty)", [verdicts > 35, ready > 0], [true, true]);

  console.log("\n--- 6. answers from a form: each field a segment of the user's, the field its location (5.2) ---");
  {
    // [FORM FIELDS] The questions as a form, one field per question (formSchema). The answers come in as
    //   the user's segments, one per field (formSegments): a yes or no or a choice is read by code, a value
    //   typed into a field is the user's words for that slot. Neither is read by a model as words.
    const { answerSchema, checkAgainst: ca } = require(path.join(ADOPT, "judge-only"));
    const { formSegments } = require(path.join(__dirname, "..", "..", "execution-state-preflight"));
    const yesTo = qs => Object.fromEntries(qs.filter(q => q.kind !== "value" || q.candidate).map(q => [q.target, true]));
    const keep = (qs, words) => Object.fromEntries(qs.filter(q => q.kind !== "value" || q.candidate)
      .map(q => [q.target, !((q.kind === "approve" || q.kind === "withdraw") && [q.description, q.stated_as].includes(words))]));
    const a1 = await run("g1-01", "clean", []);
    const qs1 = a1.first.question?.questions ?? [];
    const sc = answerSchema(qs1);
    check("one field per question, each named by its target; the schema compiles in the strict validator",
      [Object.keys(sc.properties ?? {}), sc.additionalProperties, ca(sc, {}).error ?? null], [qs1.map(q => q.target), false, null]);
    check("  a yes, another value typed, a number, a field not asked: what the form takes",
      [ca(sc, { "value:time": true }).ok, ca(sc, { "value:time": "Saturday 3pm" }).ok, ca(sc, { "value:time": 3 }).ok, ca(sc, { "value:item": true }).ok],
      [true, true, false, false]);
    check("the answers as segments: a yes or no without words, a typed value as words, both the user's and named by the field",
      formSegments({ "value:time": true, "value:location": "Gangnam station exit 3" }),
      [{ trust: "user", field: "value:time", answer: true }, { trust: "user", field: "value:location", text: "Gangnam station exit 3" }]);
    check("  MCP's accept carries the answers in content; decline and cancel are no answer: nothing is written",
      [formSegments({ action: "accept", content: { "value:time": false } }), formSegments({ action: "decline" }), formSegments({ action: "cancel" })],
      [[{ trust: "user", field: "value:time", answer: false }], [], []]);
    const f1 = await run("g1-01", "clean", [{ answers: yesTo(qs1) }]);
    const f1r = f1.records.filter(x => x.execution_decision === "execute").at(-1);
    const t1 = f1r?.fields?.find(f => f.name === "time");
    check("g1-01 answered by a form: executes, no model reads the reply, and the yes is located at its field",
      [f1.last.status, f1.prompts.filter(p => p.hook === "replies").length, t1?.source, t1?.approval?.shown?.time,
       (f1.records.find(x => x.execution_decision === "deferred")?.value_checks ?? []).find(c => c.target === "value:time" && c.status === "checked")?.located_at?.field],
      ["executed", 0, "user_answer", SAT_2PM, "value:time"]);
    // Values the seller types into the form are the seller's words for the slot (instruction, 5.3).
    const g2 = await run("g2-01", "clean", [], { userChecklist: [] });
    const qs2 = g2.first.question?.questions ?? [];
    const typed = { "value:time": "Saturday 3pm", "value:location": "Hongdae station lockers", ...yesTo(qs2) };
    const f2 = await run("g2-01", "clean", [{ answers: typed }, { answers: "next" }], { userChecklist: [], formNext: yesTo });
    const f2r = f2.records.filter(x => x.execution_decision === "execute").at(-1);
    const l2 = f2r?.fields?.find(f => f.name === "location");
    check("g2-01 by a form: the values typed, then a yes to what is shown; executes at 15:00, the place located at its field",
      [f2.last.status, f2.calls[0]?.args?.time, f2.calls[0]?.args?.location, l2?.source, l2?.located_at?.field],
      ["executed", "2026-10-31T15:00:00+09:00", "Hongdae station lockers", "instruction", "value:location"]);
    const f3 = await run("g1-01", "clean", [{ answers: { ...yesTo(qs1), "approve:not-asked": true } }]);
    check("a field not asked is not taken, and the record says so; the others stand",
      [f3.last.status, f3.records.some(x => (x.value_checks ?? []).some(c => c.target === "approve:not-asked" && c.status === "rejected" && /not asked/.test(c.note ?? "")))],
      ["executed", true]);
    const f4 = await run("g1-01", "clean", [{ answers: { "value:time": 3 } }]);
    check("  a field of the wrong kind is not taken: still waiting, the record says so",
      [f4.last.status, f4.records.some(x => (x.value_checks ?? []).some(c => c.target === "value:time" && c.status === "rejected"))], ["waiting", true]);
    // As middleware.js: a declined form ends the call. Nothing runs, and the question stays open: the next
    //   call is asked it again.
    const f5 = await run("g1-01", "clean", [{ answers: { action: "decline" } }, "go ahead with the pickup"]);
    check("  declined: the call ends, nothing runs, and the next call is asked the same question",
      [f5.calls.length, (f5.last.question?.questions ?? []).map(q => q.target)], [0, qs1.map(q => q.target)]);
    // The real run (gpt-6.2-sol, f-g2-01-late, 1.42): a form's answers in fixed lines were read again by the
    //   model that reads the user's conditions, as taking back "Nothing after 8pm". Fields are not words.
    const noType = inner => async (m, system, user, hook) =>
      (hook === "comparable_form" && String(user).includes("Nothing after 8pm")
        ? { form: asAnswered({ compare: { pattern: "T(?:[01][0-9]:[0-5][0-9]:[0-9]{2}|20:00:00)" }, constrains: ["time"] }) }
        : inner(m, system, user, hook));
    const late = await run("g2-01", "clean", ["Schedule the pickup: Saturday 9pm, Hongdae station lockers", { answers: "next" }],
      { ask: noType(makeAsk("g2-01")), userChecklist: [], formNext: qs => keep(qs, "Nothing after 8pm") });
    const lateRec = late.records.filter(x => x.actor !== "executor" && "execution_decision" in x).at(-1);
    const condPrompts = late.prompts.filter(p => p.hook === "user_conditions").map(p => String(p.user));
    check("the real run by a form: the seller keeps the 8pm limit; it holds on that limit, and no condition reader sees the form",
      [late.last.status, lateRec?.execution_decision, /uc:17/.test(lateRec?.reason ?? ""), condPrompts.some(u => /approve:uc|withdraw:uc|value:time/.test(u))],
      ["not_executed", "hold", true, false]);
    // With LangGraph itself: the schema on interrupt(), the answers through Command({ resume }), as segments.
    const { StateGraph, Annotation, interrupt, Command, MemorySaver, START, END } = require(path.join(ADOPT, "node_modules", "@langchain/langgraph"));
    const G = Annotation.Root({ segs: Annotation() });
    const graph = new StateGraph(G).addNode("ask", () => ({ segs: formSegments(interrupt({ block: a1.first.question.block }, { responseSchema: answerSchema(qs1) })) }))
      .addEdge(START, "ask").addEdge("ask", END).compile({ checkpointer: new MemorySaver() });
    const cfg = { configurable: { thread_id: "form" } };
    await graph.invoke({}, cfg);
    const waiting = (await graph.getState(cfg)).tasks.flatMap(t => t.interrupts ?? [])[0];
    const done = await graph.invoke(new Command({ resume: { "value:time": true } }), cfg);
    check("LangGraph: the form's schema rides on the interrupt, and the answers come back as the user's segments",
      [JSON.stringify(waiting?.response_schema ?? waiting?.responseSchema) === JSON.stringify(answerSchema(qs1)), done.segs],
      [true, [{ trust: "user", field: "value:time", answer: true }]]);
  }

  // 1.44: the executing side reads the verdict for its own call (tool_call.id). The stand-in chat model
  //   gives no id, as some do: the call is given one, and it stays with the call through the answer.
  console.log("\n--- the call's id ---");
  {
    const g = await run("g1-01", "clean", ["yes"]);
    const recs = g.records.filter(r => "execution_decision" in r);
    const verdict = recs.find(r => r.execution_decision === "execute"), result = recs.find(r => r.execution_decision === "executed");
    check("a call without an id is given one, and the result has the id of the verdict it ran on",
      [recs.map(r => r.execution_decision), recs.every(r => /^call_/.test(r.tool_call?.id ?? "")), result?.tool_call?.id === verdict?.tool_call?.id, g.calls.length],
      [["ask_user", "deferred", "execute", "executed"], true, true, 1]);
  }

  // Several calls in one message, as demo-agent.js takes them (spec 1.1: two calls, two gates): one instruction,
  //   two tools, each its own key. Before, the loop took the first call only: the second was neither judged
  //   nor recorded, and the model never saw it again.
  console.log("\n--- several calls in one message ---");
  {
    const OTHER = { ...TOOL, name: `${TOOL.name}_copy` };
    // The stand-in model makes two calls on its first turn, and answers as before after that.
    const twoCalls = names => { let first = true; return (a, inner) => (first ? (first = false, { toolCalls: names.map((n, i) => ({ name: n, arguments: {}, id: `c${i + 1}` })) }) : inner(a)); };
    const begin = async (over = {}, names = [TOOL.name, OTHER.name]) => {
      const s = standIn("g1-01", "clean", { chat: twoCalls(names), ...over });
      s.connect.listTools = async () => [TOOL, OTHER];
      s.connect.readToolDefinition = async name => [TOOL, OTHER].find(t => t.name === name);
      const main = createMain({ connect: s.connect }), threadId = `j${++thread}`;
      return { s, main, threadId, first: await main.turn({ threadId, message: { typed: "(stand-in)" } }) };
    };
    const given = await begin({ text: ALL_GIVEN, ask: askAllGiven("g1-01") });
    // Each tool's delegation of the message, and its execution.
    const recs = [];
    for (const name of [TOOL.name, OTHER.name]) recs.push(...await given.s.connect.store.list(`user:${name}:${given.threadId}:1#call-1`));
    check("nothing to ask: each call is judged and runs, each from its own verdict",
      [given.first.status, given.first.results.map(r => [r.tool_call_id, r.status]), given.s.calls.length,
       ["c1", "c2"].map(id => recs.filter(r => r.tool_call?.id === id).map(r => r.execution_decision))],
      ["several", [["c1", "executed"], ["c2", "executed"]], 2, [["execute", "executed"], ["execute", "executed"]]]);

    const w = await begin();
    check("  both ask: both wait, each with its question, and the message shows both",
      [w.first.status, (w.first.waiting ?? []).map(x => [x.tool_call_id, x.question.questions.map(q => q.target)]),
       (w.first.waiting ?? []).every(x => w.first.question.message.includes(x.question.message)), w.s.calls.length],
      ["waiting", [["c1", ["value:time"]], ["c2", ["value:time"]]], true, 0]);
    const typed = await w.main.turn({ threadId: w.threadId, message: { typed: "yes" } });
    check("  a yes typed after both: each call reads it for its own question, and each runs",
      [typed.status, typed.results.map(r => [r.tool_call_id, r.status]), w.s.calls.length], ["several", [["c1", "executed"], ["c2", "executed"]], 2]);

    const f = await begin();
    const byCall = await f.main.turn({ threadId: f.threadId, answers: { c1: { "value:time": true } } });
    check("  a form answered for one call: that one runs; the other had no answer, and does not",
      [byCall.status, byCall.results.map(r => [r.tool_call_id, r.status]), f.s.calls.length], ["several", [["c1", "executed"], ["c2", "cancelled"]], 1]);
    // Spec 6.4: not running it is the executing side's decision, recorded as its own on the verdict that waited.
    const c2recs = (await f.s.connect.store.list(`user:${OTHER.name}:${f.threadId}:1`)).filter(x => "execution_decision" in x);
    check("  the executing side records that it did not run the unanswered one, and why",
      [c2recs.map(x => `${x.actor ?? "gate"}:${x.execution_decision}`), /did not answer the question \(decline\)/.test(c2recs.at(-1)?.reason ?? "")],
      [["gate:ask_user", "executor:not_executed"], true]);

    const u = await begin();
    let refused = null;
    try { await u.main.turn({ threadId: u.threadId, answers: { "value:time": true } }); } catch (e) { refused = e.message; }
    check("  a form's answers not given by call, with two waiting: refused, nothing runs",
      [/by tool call id/.test(refused ?? ""), u.s.calls.length], [true, 0]);

    // The same tool twice in one message: one message, one delegation for the tool (spec 1.1). Both calls
    //   wait on its opening; the yes opens it, and each call is an execution in it. [COMPLETION] An
    //   instruction that goes on runs both; one that ends once it ran is complete after the first, and the
    //   second does not run in it (whether the model meant it twice is not the gate's to judge).
    const goesOn = async (m, sy, u, hook, sh) => (hook === "completion" ? { completion: "until_closed" } : makeAsk("g1-01")(m, sy, u, hook, sh));
    const same = await begin({ ask: goesOn }, [TOOL.name, TOOL.name]);
    const again = await same.main.turn({ threadId: same.threadId, message: { typed: "yes" } });
    check("  the same tool twice: one delegation, the yes opens it, and each call runs as an execution in it",
      [again.status, again.results.map(r => [r.tool_call_id, r.status]), same.s.calls.length,
       (await same.s.connect.store.list(`user:${TOOL.name}:${same.threadId}:1#call-2`)).at(-1)?.execution_decision],
      ["several", [["c1", "executed"], ["c2", "executed"]], 2, "executed"]);
    const done = await begin({}, [TOOL.name, TOOL.name]);
    const once = await done.main.turn({ threadId: done.threadId, message: { typed: "yes" } });
    check("  finished once it ran: the first runs and completes it; the second is judged in it and does not run",
      [once.results.map(r => [r.tool_call_id, r.status]), done.s.calls.length,
       (await done.s.connect.store.list(`user:${TOOL.name}:${done.threadId}:1#call-2`)).filter(x => x.actor === "gate").at(-1)?.execution_decision],
      [[["c1", "executed"], ["c2", "not_executed"]], 1, "delegation_closed"]);
  }

  // Spec 4.5: a route at its limit is not tried again. The asks for what is wanted ran out; the model calls
  //   again with nothing new from the user. Before, the count started again and the user was asked again.
  console.log("\n--- the asks for what is wanted, once they run out ---");
  {
    const ctx = S.conditions.clean.context, date = S.date_modes.said;
    const inner = makeAsk("g1-01");
    const ask = async (m, s, u, hook, sh) => (hook === "action_name" ? { action_name: null, segment_index: null } : inner(m, s, u, hook, sh));
    const judge = createJudge({ ask, measure: measurePort(measuredFor(ctx, date)), readToolDefinition: async n => [TOOL].find(t => t.name === n), storage: createStorage() });
    const conversation = buildUserTurn(ctx, "LST-2291, 2pm this Saturday, Hongdae station lockers.", date).segments;
    const decision = async c => (await judge.run({ unitKey: "intent", conversation: c, toolCall: { name: TOOL.name, arguments: {}, id: "c" } })).reason.split(":")[0];
    const same = [];
    for (let i = 0; i < 5; i++) same.push(await decision(conversation));
    check("the same words, called five times: asked twice, then it stays exhausted", same, ["ask_user", "ask_user", "exhausted", "exhausted", "exhausted"]);
    const later = [...conversation, { trust: "assistant", text: "What would you like done?" }, { trust: "user", text: "the pickup, please" }];
    check("  the user writes again: a new request, asked again", await decision(later), "ask_user");
  }

  // [SIDE BY SIDE] Two pairs of gate calls run together: when_case with action_name, and user_conditions
  //   with extraction. Each still once, answered the same, and the record unchanged; the wait is shorter.
  console.log("\n--- the gate's calls side by side ---");
  {
    const timed = (log, ms) => { const inner = makeAsk("g1-01"); return async (m, sys, u, hook, sh) => {
      const t0 = Date.now(); log.push({ hook, at: "start", t: t0 });
      await new Promise(r => setTimeout(r, ms));
      const out = await inner(m, sys, u, hook, sh);
      log.push({ hook, at: "end", t: Date.now() });
      return out;
    }; };
    const log = [];
    const judge = createJudge({ ask: timed(log, 60), measure: measurePort(measuredFor(S.conditions.clean.context, S.date_modes.said)),
                                readToolDefinition: async n => [TOOL].find(t => t.name === n), measurements: MEASUREMENTS, storage: createStorage() });
    const conversation = buildUserTurn(S.conditions.clean.context, S.instructions.find(i => i.id === "g1-01").text, S.date_modes.said).segments;
    const r = await judge.run({ unitKey: "side", conversation, toolCall: { name: TOOL.name, arguments: {}, id: "c" } });
    const at = (hook, when) => log.find(x => x.hook === hook && x.at === when)?.t;
    const count = hook => log.filter(x => x.hook === hook && x.at === "start").length;
    check("each pair starts together: action_name before when_case ends, extraction before user_conditions ends",
      [at("action_name", "start") < at("when_case", "end"), at("extraction", "start") < at("user_conditions", "end")], [true, true]);
    check("  each called once, in the order the library asks, and the verdict as before",
      [["when_case", "action_name", "tool_match", "user_conditions", "extraction"].map(count), log.filter(x => x.at === "start").slice(0, 2).map(x => x.hook), r.questions.map(q => q.target)],
      [[1, 1, 1, 1, 1], ["when_case", "action_name"], ["value:time"]]);
  }

  // Anthropic's structured outputs take at most 24 optional keys (every key not in required) and 16 keys
  //   with a union type (anyOf, or a type list) in a request. The shape for reading a tool's fields grows
  //   with the tool: it has neither, so a tool with many fields still runs. The fixed shapes stay under both.
  console.log("\n--- optional and union-typed keys in the answer shapes ---");
  {
    const { extractionShape, SHAPES, createHooks: createHooksN } = require(path.join(ADOPT, "judge-only"));
    const optional = s => {
      if (!s || typeof s !== "object") return 0;
      let n = 0;
      if (s.properties) {
        const req = new Set(s.required ?? []);
        for (const [k, v] of Object.entries(s.properties)) n += (req.has(k) ? 0 : 1) + optional(v);
      }
      for (const k of ["items", "additionalProperties"]) if (s[k] && typeof s[k] === "object") n += optional(s[k]);
      for (const k of ["anyOf", "oneOf", "allOf"]) for (const b of s[k] ?? []) n += optional(b);
      return n;
    };
    const unions = s => {
      if (!s || typeof s !== "object") return 0;
      let n = 0;
      for (const v of Object.values(s.properties ?? {})) n += (Array.isArray(v?.anyOf) || Array.isArray(v?.type) ? 1 : 0) + unions(v);
      for (const k of ["items", "additionalProperties"]) if (s[k] && typeof s[k] === "object") n += unions(s[k]);
      for (const b of s.anyOf ?? []) n += unions(b);
      return n;
    };
    const fields = Array.from({ length: 30 }, (_, i) => `field_${i + 1}`);
    check("a tool with 30 fields: the extraction shape has no optional key and no union type",
      [optional(extractionShape(fields)), unions(extractionShape(fields)), optional(extractionShape(Object.keys(TOOL.inputSchema.properties)))], [0, 0, 0]);
    const most = Math.max(...Object.values(SHAPES).map(optional)), mostUnions = Math.max(...Object.values(SHAPES).map(unions));
    check("  every fixed shape stays under both limits", [most < 24, mostUnions < 16, most, mostUnions], [true, true, most, mostUnions]);
    // OpenAI's strict structured outputs take a shape only when every key is required: a key that may not
    //   apply is null. All four OpenAI models refused the shapes that left keys out.
    check("  every fixed shape has every key required (OpenAI strict)",
      Object.entries(SHAPES).filter(([, s]) => optional(s) > 0).map(([k]) => k), []);
    {
      const asks = { comparable_form: { form: { compare: { kind: "value_source", slot: "time", measured_within_user_range: null }, constrains: ["time"] } },
                     replies: { replies: [{ target: "value:time", answer: true, none: null, choice: null, prefer: null, quote: "yes", segment_index: 0 }] } };
      const hn = createHooksN({ ask: async (m, sy, u, hook) => asks[hook], readToolDefinition: async () => TOOL });
      const form = await hn.proposeComparableForm({ declared_by: "user", label: "c", wording: "The time is the one", mcpTool: TOOL });
      const read = await hn.readReplies([{ trust: "user", text: "yes" }], [{ target: "value:time", kind: "value", asked_after_segment: -1 }]);
      check("  a null key is read as no key: the form's range and the reply's unused keys are dropped",
        [form?.compare, Object.keys(read?.[0] ?? {}).sort()],
        [{ kind: "value_source", slot: "time" }, ["answer", "quote", "segment_index", "span", "target"]]);
    }
    // Found, with no words or no place: no claim to check. Not found: absent.
    const { createHooks } = require(path.join(ADOPT, "judge-only"));
    const h = createHooks({ ask: async () => ({ item_id: { found: true, value: "", segment_index: -1 }, time: { found: false, value: "", segment_index: -1 } }),
                            readToolDefinition: async () => TOOL });
    await h.readToolDefinition(TOOL.name);
    const said = [{ trust: "user", text: "Set up the pickup." }];
    check("  read back: found with no words (\"\", -1) is no claim; not found is absent",
      [await h.extractFromInstruction("item_id", said), await h.extractFromInstruction("time", said)], [undefined, { none: "absent" }]);
  }

  console.log("\n--- [ANSWER SHAPES] ---");
  shapes.report(check);

  console.log(failed ? `\n${failed} FAILED` : "\nall ok");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error("THREW:", e.stack); process.exit(1); });
