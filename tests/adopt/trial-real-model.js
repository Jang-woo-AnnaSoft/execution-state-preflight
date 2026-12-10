"use strict";

/**
 * One run with a real model, through tests/adopt/demo-agent.js: LangChain's createAgent with the gate as its
 * middleware (middleware.js). --loop runs it through judge-only-example.js instead, the path the runs
 * before E2 took, to compare with them.
 *
 * The model is real (adopt-example/connect.js: MODEL, and that provider's API key in the environment).
 * The tool is read from adopt-example/tool.json, as in use. The system's data and the tool call are
 * stand-ins, the same as the tests': the measurements of the chosen condition, and a tool call that
 * only prints. So this shows what the tests cannot: what a real model answers to the gate's prompts.
 *
 *   cd adopt-example && npm install && npm install --no-save @langchain/anthropic
 *   cd ../tests/adopt
 *   MODEL=anthropic:<model-name> node trial-real-model.js
 *   MODEL=anthropic:<model-name> node trial-real-model.js --id g1-01 --condition clean --reply yes
 *   MODEL=... node trial-real-model.js --id g2-01 --reply "Saturday at 3pm, Hongdae station lockers" --reply yes --reply yes
 *     each --reply is what the seller says next, whether the gate asked or the assistant did; a
 *     verdict not to execute ends the run, and the replies left are not sent
 *   add --no-checklist to have the seller's conditions taken from their words and put into a form by
 *     the model, instead of handed in with the forms the test data already wrote
 *   add --form to answer the gate's questions through the form (answerSchema; each field a segment of the user's), not in words.
 *     A --reply is then "yes" or "no" (every yes-or-no field), or JSON: a slot's name with the value
 *     typed for it ("time": "Saturday 3pm"), a target with its answer, a condition's words for whether it
 *     holds for the values shown and whether it goes ("Nothing after 8pm": false: it does not hold, and it
 *     stays), and "*" for every other yes-or-no field, a form to confirm included.
 *     A choice is the value of its slot, matched to a choice shown. When the gate asked nothing (the
 *     assistant asked or answered itself), the reply goes in as words.
 *   WHEN_CASE=immediate (in the environment) settles when to run, as a product that only runs what is
 *     asked now would (connect.js, WHEN_CASE); the model is then not asked
 *   add --show-lines and --principles spec to change what the agent's model is shown (see below), and
 *     compare how it calls. --loop --show-lines --principles none is an agent with no gate in mind: the
 *     rules in the description, as they were before the checklist documents, and no principles. Its
 *     first call is what a plain agent would send; the gate still judges it, so nothing runs that the
 *     gate would not run
 *   --requests t1,t2,…   one delegation, several requests (group 5): after the seller's turns, when the
 *     delegation is set up for later, each time is the buyer changing the pickup request the platform holds,
 *     and the scheduler says it is due (a trigger): each is an execution, judged in code against what was
 *     settled when it opened. --text replaces the seller's words, to say when it is to run, e.g.
 *     MODEL=... node trial-real-model.js --id g5-01 --condition offer_in_range --no-checklist \
 *       --text "Whenever a buyer sends a pickup request for LST-2291, schedule it at the Hongdae station lockers if it is this Saturday between 1pm and 6pm, as long as it's at a subway station." \
 *       --reply yes --requests 2026-10-31T14:00:00+09:00,2026-10-31T19:00:00+09:00,2026-10-31T15:30:00+09:00
 *     With --text, --no-checklist: the seller's conditions are taken from these words only, not also from
 *     the scenario's data (the same condition twice). WHEN_CASE=conditional settles the timing instead of
 *     the model, and COMPLETION=until_closed what ends it (connect.js, COMPLETION)
 *   --kept "<line>"   a line already in the seller's file for the tool (repeatable). The gate reads the
 *     file as in use, through connect.js, and it is printed before and after. After the replies, one more
 *     message ends the delegation, marked as such (it is not an answer), so what the gate writes to the
 *     file when the delegation ends shows. What happens in between is the model's conversation with the
 *     seller: read the model's question first, then the verdict. Three examples, a [Required] line no
 *     form compares and three ways the seller may answer. Each reply guesses at the question asked: the
 *     model asks about the time, and may ask about the listing, so each also confirms both, or the
 *     delegation never opens.
 *     MODEL=... node trial-real-model.js --kept "[Required] Public places only." \
 *       --reply "Yes, 2pm is right and LST-2291 is the listing. Then from now on just check that the place is a subway station, instead of that rule." \
 *       --reply "Yes, that's right."
 *     MODEL=... node trial-real-model.js --kept "[Required] Public places only." \
 *       --reply "Yes, 2pm is right and LST-2291 is the listing, and it is a public place. Ask me about that each time."
 *     MODEL=... node trial-real-model.js --kept "[Required] Public places only." \
 *       --reply "Yes, 2pm is right and LST-2291 is the listing. If it can be a public place, good; if not, don't worry about it."
 *     The file afterwards: the rule replaced by the new wording, kept as [Required] once its form is
 *     confirmed; [Verify]; [Prefer].
 *   node trial-real-model.js --stub          # the stand-in model, to check this script itself
 *
 * Prints every model call (which prompt, how long, what came back), each turn, and the last record.
 * Writes the same, with the full prompts, to trial-log.json. No key is read or written by this file.
 */

const fs = require("fs");
const path = require("path");
const ADOPT = path.join(__dirname, "..", "..", "adopt-example");
const { createMain, systemPrompt } = require(path.join(ADOPT, "judge-only-example"));
const { createAgent } = require("./demo-agent");
const { StubChatModel } = require("./stub-chat-model");
const { plainAgent } = require("./plain-agent");
const { BaseCallbackHandler } = require(path.join(ADOPT, "node_modules", "@langchain/core/callbacks/base"));
const { recordStore } = require(path.join(__dirname, "..", "..", "adopt-example", "records"));
const { InMemoryStore } = require(path.join(__dirname, "..", "..", "adopt-example", "node_modules", "@langchain/langgraph"));
// Records in a LangGraph BaseStore, as connect.js keeps them.
const baseStoreRecords = () => recordStore(new InMemoryStore());
const { createStorage } = require(path.join(ADOPT, "judge-only"));
const { keepForPrior } = require(path.join(__dirname, "..", "..", "execution-state-preflight"));
const real = require(path.join(ADOPT, "connect"));
const { measuredFor, measurePort, MEASUREMENTS } = require("./arm");
const { buildUserTurn } = require("./prompts");
const S = require("./instructions.json");

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const all = name => argv.flatMap((a, i) => (a === `--${name}` ? [argv[i + 1]] : []));
const STUB = argv.includes("--stub");
const id = opt("id", "g1-01"), condition = opt("condition", "clean"), dateMode = opt("date", "said");
const replies = all("reply").length ? all("reply") : ["yes"];
// --no-checklist: the seller's conditions are not handed in pre-translated (instructions.json carries
//   them with their comparison forms already written). The gate then takes them from the seller's words,
//   and the model puts each into a form for the seller to confirm: the path a real conversation takes.
const NO_CHECKLIST = argv.includes("--no-checklist");
const FORM = argv.includes("--form");
const LOOP = argv.includes("--loop");
// --requests: the buyers' pickup requests, one execution each (one delegation, several buyers).
const REQUESTS = (opt("requests", "") || "").split(",").map(t => t.trim()).filter(Boolean);
// --kept: lines the seller keeps in their file for the tool, read as in use. The file is a fresh one.
const KEPT = all("kept");
// The seller's file in a folder of its own for each run: --kept puts its lines there first.
process.env.USERS_DIR = fs.mkdtempSync(path.join(require("os").tmpdir(), "trial-users-"));
const TEXT = opt("text", null);
// A scripted reply as the form's answers, for the questions the gate is waiting on.
function formAnswers(questions, reply) {
  let o;
  try { o = reply.trim().startsWith("{") ? JSON.parse(reply) : null; } catch { o = null; }
  if (!o) o = /^yes\b/i.test(reply.trim()) ? { "*": true, __text: reply } : /^no\b/i.test(reply.trim()) ? { "*": false, __text: reply } : { __text: reply };
  const out = {};
  for (const q of questions) {
    if (q.target in o) { out[q.target] = o[q.target]; continue; }
    const about = [q.description, q.stated_as, q.wording].find(w => typeof w === "string" && typeof o[w] === "boolean");
    if (about !== undefined && (q.kind === "approve" || q.kind === "withdraw")) { out[q.target] = o[about]; continue; }
    const typed = q.kind === "value" ? o[q.slot] : undefined;
    if (q.kind === "value" && Array.isArray(q.choices)) {
      const want = typeof typed === "string" ? typed : o.__text;
      const i = typeof want === "string" ? q.choices.findIndex(c => [c.value, c.shown_text].some(v => typeof v === "string" && want.includes(v))) : -1;
      if (i >= 0) out[q.target] = i;
    } else if (typeof typed === "string") out[q.target] = typed;
    else if (typeof o["*"] === "boolean" && !(q.kind === "value" && !q.candidate)) out[q.target] = o["*"];
  }
  return out;
}
const EXPECT_TIME = "2026-10-31T14:00:00+09:00";
const SCENARIO_NOW = "2026-10-28T09:00:00+09:00";
// What the agent's model is shown, to compare how it calls:
//   --show-lines         the tool's description with its checklist lines put after it, as the rules were
//                        written before they moved into checklist documents (spec 4.2.1), or as a host
//                        that puts them there would show them (default: the description as written)
//   --principles spec    the system prompt from principles.md, spec 6.2 itself (default: gated,
//                        principles-gated.md)
//   --principles none    the system prompt's first line only, with no principles: an agent that
//                        knows nothing of the specification or the gate
const SHOW_LINES = argv.includes("--show-lines");
if (argv.includes("--no-label-note")) throw new Error("--no-label-note is gone: the description has no label note since the rules moved into checklist documents");
const PRINCIPLES = opt("principles", "gated");
// --show-lines: the lines of the tool's checklist documents, put after its description for the model.
const { checklistLines } = require("../../execution-state-preflight");
const withLines = t => (SHOW_LINES && t?.description !== undefined
  ? { ...t, description: [t.description, ...checklistLines(real.readChecklist()).map(l => `[${l.label}] ${l.text}`)].join("\n") } : t);

const short = (v, n = 400) => { const s = typeof v === "string" ? v : JSON.stringify(v); return s.length > n ? s.slice(0, n) + " …" : s; };

(async () => {
  const instruction = S.instructions.find(i => i.id === id);
  const cond = S.conditions[condition];
  if (!instruction || !cond) throw new Error(`unknown --id ${id} or --condition ${condition}`);
  if (!STUB && !process.env.MODEL) throw new Error("set MODEL, e.g. MODEL=anthropic:<model-name> (or pass --stub)");
  const ctx = cond.context, date = S.date_modes[dateMode];
  const said = TEXT ?? instruction.text;
  // The platform's data. With --requests, the buyer's pickup request changes from one execution to the next.
  const platform = { request: ctx.pickup_request ?? null };

  const stub = STUB ? require("./stub") : null;
  const askInner = STUB ? stub.makeAsk(id) : real.ask;
  const chatInner = STUB ? stub.makeChat() : real.chat;
  const log = { model: STUB ? "stub" : process.env.MODEL, id, condition, date: dateMode, form: FORM,
    shown: { lines: SHOW_LINES, principles: PRINCIPLES }, started: new Date().toISOString(), calls: [], turns: [] };

  async function timed(hook, prompt, fn) {
    const t0 = Date.now();
    const entry = { hook, ...prompt, seconds: null, reply: null, error: null };
    log.calls.push(entry);
    try { entry.reply = await fn(); return entry.reply; }
    catch (e) { entry.error = String(e?.message ?? e); throw e; }
    finally {
      entry.seconds = (Date.now() - t0) / 1000;
      console.log(`  [${String(log.calls.length).padStart(2)}] ${hook.padEnd(16)} ${entry.seconds.toFixed(1).padStart(5)}s  ${entry.error ? "ERROR " + short(entry.error) : short(entry.reply)}`);
    }
  }

  let first = true;
  const calls = [];
  const store = baseStoreRecords();
  const connect = {
    ask: (model, system, user, hook, shape) => timed(hook ?? "ask", { system, user }, () => askInner(model, system, user, hook, shape)),
    ...(STUB ? {} : { say: (model, system, user, hook) => timed(hook ?? "say", { system, user }, () => real.say(model, system, user, hook)) }),
    chat: a => timed("agent_chat", { system: a?.system, messages: a?.messages, tools: a?.tools }, () => chatInner(a)),
    // demo-agent.js: the stand-in as a LangChain chat model (timed through chat), or the real one (timed
    //   through the agent's callbacks, below).
    chatModel: async () => (STUB ? new StubChatModel(a => connect.chat(a)) : real.chatModel()),
    checkpointer: real.checkpointer,
    listTools: async () => (await real.listTools()).map(withLines),
    readToolDefinition: real.readToolDefinition,
    measure: (name, settled) => measurePort(measuredFor({ ...ctx, ...(platform.request ? { pickup_request: platform.request } : {}) }, date))(name, settled),
    // The first message arrives with the condition's context, as in the tests; later ones are typed.
    labelInput: msg => {
      if (first) { first = false; return buildUserTurn(ctx, said, date).segments; }
      return real.labelInput(msg);
    },
    callTool: async (name, args) => { calls.push({ name, args }); return { ok: true }; },
    // The provider's notices, shown to the seller before the call when no question carried them.
    notify: async lines => { for (const l of lines) console.log(`\n→ shown to the seller before the call:\n    Note: ${l}`); (log.notified ??= []).push(...lines); },
    store,
    // The seller's settings, when the scenario has them (pre_set): a setting the seller approved, or a
    //   value a model remembered on its own (spec 5.2).
    readPreSet: async () => instruction.pre_set ?? {},
    // --kept: the seller's file is read for their conditions, and written to when a delegation ends.
    ...(KEPT.length ? { readUserChecklist: real.readUserChecklist, keepInUserFile: real.keepInUserFile, removeFromUserFile: real.removeFromUserFile } : {}),
    // What the system already settles (connect.js): WHEN_CASE there, or WHEN_CASE in the environment
    //   for one run (WHEN_CASE=immediate); the user's names for tools.
    WHEN_CASE: process.env.WHEN_CASE || real.WHEN_CASE,
    // And what ends the instruction (COMPLETION=until_closed: it goes on until someone ends it).
    COMPLETION: process.env.COMPLETION || real.COMPLETION,
    TIME_ZONE: real.TIME_ZONE,
    // The system's clock on the day the scenario says it is (Wednesday, October 28, 2026, in Seoul), so
    //   "this Saturday" is the Saturday its buyers' requests are for.
    now: () => new Date(SCENARIO_NOW),
    readActionNames: real.readActionNames,
    MEASUREMENTS: Object.fromEntries(MEASUREMENTS.map(n => [n, async () => undefined])),
    MODEL_NAME: log.model,
  };

  // A pickup executed before (before): kept for this seller and tool, as the executing side keeps one
  //   (keepForPrior), so the run can carry its values over as candidates (prior_state).
  if (instruction.before) {
    const toolName = (await real.listTools())[0].name;
    await keepForPrior(store, {
      execution_decision: "executed", action_key: `user:${toolName}:earlier`, tool_call: { name: toolName, arguments: instruction.before },
      fields: Object.entries(instruction.before).map(([name, value]) => ({ name, value, status: "known", source: "instruction", origin_source: "instruction" })),
      reason: "an earlier pickup, executed", timestamp: "2026-10-23T10:00:00+09:00",
    }, { userId: "user" });
  }
  if (!["spec", "gated", "none"].includes(PRINCIPLES)) throw new Error("--principles is spec, gated or none");
  // none: the line systemPrompt puts before the principles, and nothing after it.
  const system = PRINCIPLES === "none" ? systemPrompt("principles.md").split("\n\n")[0]
    : systemPrompt(PRINCIPLES === "gated" ? "principles-gated.md" : "principles.md");
  // The real agent model's turns, logged as agent_chat: its own node only, not the gate's calls inside
  //   the tool node (those are logged through ask and say).
  const turnsOf = new Map();
  const callbacks = STUB ? undefined : [BaseCallbackHandler.fromMethods({
    handleChatModelStart(llm, msgs, runId, parent, extra, tags, metadata) {
      if (metadata?.langgraph_node !== "model_request") return;
      const entry = { hook: "agent_chat", messages: (msgs[0] ?? []).map(m => ({ type: m.getType?.(), content: m.content, tool_calls: m.tool_calls })), seconds: null, reply: null, error: null };
      log.calls.push(entry); turnsOf.set(runId, { entry, t0: Date.now() });
    },
    handleLLMEnd(out, runId) {
      const t = turnsOf.get(runId); if (!t) return;
      const m = out.generations?.[0]?.[0]?.message;
      t.entry.seconds = (Date.now() - t.t0) / 1000;
      // Every call the model made in the turn: calls side by side are each judged (spec 1.1).
      t.entry.reply = m?.tool_calls?.length ? { toolCalls: m.tool_calls.map(c => ({ name: c.name, arguments: c.args, id: c.id })) } : { text: m?.content };
      console.log(`  [${String(log.calls.indexOf(t.entry) + 1).padStart(2)}] ${"agent_chat".padEnd(16)} ${t.entry.seconds.toFixed(1).padStart(5)}s  ${short(t.entry.reply)}`);
    },
    handleLLMError(e, runId) { const t = turnsOf.get(runId); if (t) { t.entry.error = String(e?.message ?? e); t.entry.seconds = (Date.now() - t.t0) / 1000; } },
  })];
  if (!LOOP && SHOW_LINES) throw new Error("--show-lines is for --loop: demo-agent.js gives the model the tools as tool.json declares them");
  const main = LOOP ? createMain({ connect, system }) : (() => {
    // demo-agent.js, with what it returns put the way judge-only-example.js puts it: a verdict not to run is
    //   not_executed, with what the seller is told.
    const agent = createAgent({ connect, system, callbacks });
    const norm = res => (["executed", "waiting", "replied", "call_failed", "tool_error", "several", "scheduled"].includes(res.status) ? res
      : { ...res, status: "not_executed", decision: res.status, message: res.stop?.message ?? "", reason: res.verdict?.reason ?? null });
    let started = false;
    return { turn: async ({ threadId, message, answers, userChecklist }) => {
      if (!started) { started = true; return norm(await agent.start({ threadId, message, userChecklist })); }
      return norm(await agent.reply({ threadId, message, answers }));
    }, trigger: async ({ threadId, note }) => norm(await agent.trigger({ threadId, note })) };
  })();
  const threadId = `trial-${Date.now()}`;
  log.path = LOOP ? "judge-only-example" : "agent (createAgent + middleware)";
  console.log(`model: ${log.model}   path: ${log.path}   run: ${id} / ${condition} / date ${dateMode}   ` +
    `shown: ${SHOW_LINES ? "description + checklist lines" : "description"}   principles: ${PRINCIPLES}`);
  // --kept: the seller's file for the tool, before anything is said.
  const keptFile = KEPT.length ? path.join(process.env.USERS_DIR, `${(await real.listTools())[0].name}.md`) : null;
  const showFile = when => console.log(`\nThe seller's file ${when}:\n${fs.readFileSync(keptFile, "utf8").trim().split("\n").map(l => "    " + l).join("\n") || "(empty)"}`);
  if (keptFile) { fs.writeFileSync(keptFile, ["## Conditions", ...KEPT, ""].join("\n")); showFile("before"); log.file_before = fs.readFileSync(keptFile, "utf8"); }

  console.log(`\nThe seller: ${said}\n`);

  let r = await main.turn({ threadId, message: { typed: said }, userChecklist: KEPT.length ? undefined : NO_CHECKLIST ? [] : (instruction.user_checklist ?? []) });
  log.turns.push({ said, result: r });
  // A turn ends waiting on the gate's question, with the assistant's own words (it asked or answered
  //   without calling the tool), or not executed, with what the seller is told. Each way the seller's
  //   next reply, if one was given, goes in.
  const indent = t => String(t ?? "").split("\n").map(l => "    " + l).join("\n");
  const show = res => {
    if (res.status === "waiting") console.log(`\n→ waiting. The gate's question, as shown to the seller:\n${indent(res.question.message)}`);
    else if (res.status === "replied") console.log(`\n→ the assistant answered in words, without calling the tool (the gate did not run):\n${indent(res.reply)}`);
    else if (res.status === "not_executed") console.log(`\n→ not executed. What the seller is told:\n${indent(res.message)}`);
    else if (res.status === "several") console.log(`\n→ several calls, each judged on its own:\n${indent((res.results ?? []).map(x => `${x.tool_call_id} ${x.name}: ${x.status}`).join("\n"))}`);
    else if (res.status === "scheduled") console.log(`\n→ the delegation is open and waits: nothing runs until it is due (${res.when ?? "later"}).`);
  };
  let n = 0;
  show(r);
  // A verdict not to execute ends the run: the replies are written ahead and do not read it, so one sent
  //   after it would be the script's words put in the seller's mouth, not the seller's answer to it.
  //   The assistant's words without a tool call are not a verdict: the seller answers them.
  while (["waiting", "replied"].includes(r.status) && n < replies.length) {
    const qs = r.status === "waiting" ? (r.question?.questions ?? []) : [];
    // Nothing in the reply fits a field (the seller restates the act), or a field wants a value typed and
    //   the reply is words, not JSON (its value is in the words, not in a field): words.
    const wantsTyped = qs.some(q => q.kind === "value" && !q.candidate && !Array.isArray(q.choices));
    const fa = FORM && qs.length && !(wantsTyped && !replies[n].trim().startsWith("{")) ? formAnswers(qs, replies[n]) : null;
    const answers = fa && Object.keys(fa).length ? fa : undefined;
    console.log(`\nThe seller${answers ? " (form)" : ""}: ${answers ? JSON.stringify(answers) : replies[n]}\n`);
    r = await main.turn({ threadId, ...(answers ? { answers } : { message: { typed: replies[n] } }), userChecklist: KEPT.length ? undefined : NO_CHECKLIST ? [] : (instruction.user_checklist ?? []) });
    log.turns.push({ said: replies[n], ...(answers ? { answers } : {}), result: r });
    if (r.status === "answers_not_taken") console.log(`\n→ the form's answers were not taken: ${r.why}`);
    n++;
    show(r);
  }

  // --kept: the seller's next message ends the delegation, and what it writes to their file shows.
  if (keptFile) {
    console.log("\n(a next message from the seller, which ends the delegation; not an answer): Thanks.\n");
    const end = await main.turn({ threadId, message: { typed: "Thanks." } });
    log.turns.push({ said: "Thanks.", ends_delegation: true, result: end });
    showFile("after");
    log.file_after = fs.readFileSync(keptFile, "utf8");
  }

  // One delegation, several buyers: each request is put on the platform, and the scheduler says it is due.
  const requests = [];
  if (REQUESTS.length && r.status === "scheduled") {
    for (const t of REQUESTS) {
      platform.request = { ...(ctx.pickup_request ?? {}), time: t };
      // One listing, one buyer: each request is the buyer changing the time asked for, not another booking.
      const note = `[scheduler] The buyer changed the pickup request for LST-2291 in the app to ${t}. The pickup set up for it is due now.`;
      console.log(`\n${note}\n`);
      const d = LOOP ? await main.trigger({ delegationKey: r.delegation }) : await main.trigger({ threadId, note });
      requests.push({ time: t, status: d.status, executedWith: d.executedWith ?? null, message: d.message ?? d.stop?.message ?? null });
      log.turns.push({ trigger: t, result: d });
      console.log(`→ ${d.status}${d.executedWith ? `: ${short(d.executedWith, 200)}` : d.message ? `\n${indent(d.message)}` : ""}`);
    }
  } else if (REQUESTS.length) {
    console.log(`\n→ --requests given, but nothing was set up for later (status ${r.status}): no trigger is sent.`);
  }

  // The records of every declared tool: each delegation its messages opened, and its executions.
  const listedTools = await real.listTools(), tool = listedTools[0];
  const records = [];
  for (const t of listedTools) {
    for (let turn = 1; turn <= replies.length + REQUESTS.length + 2; turn++) {
      const key = `user:${t.name}:${threadId}:${turn}`;
      records.push(...await store.list(key));
      for (let n = 1; n <= REQUESTS.length + 6; n++) records.push(...await store.list(`${key}#call-${n}`));
    }
  }
  const rec = records.filter(x => x && "execution_decision" in x && x.actor !== "executor").at(-1) ?? null;
  log.records = records;
  log.tool_calls = calls;
  // What a plain agent would have done with the model's first call (plain-agent.js).
  const firstCall = records.find(x => x && "execution_decision" in x && x.actor !== "executor")?.tool_call?.name;
  const firstTool = listedTools.find(t => t.name === firstCall) ?? tool;
  log.plain_agent = plainAgent(records.filter(x => x?.tool_call?.name === (firstCall ?? x?.tool_call?.name)),
                               firstTool?.inputSchema ?? firstTool?.input_schema);

  console.log("\n─── result ───");
  console.log(`status:            ${r.status}${r.reason ? `   (${short(r.reason, 300)})` : ""}`);
  console.log(`model calls:       ${log.calls.length}, ${log.calls.reduce((s, c) => s + (c.seconds ?? 0), 0).toFixed(1)}s in all, ${log.calls.filter(c => c.error).length} failed`);
  console.log(`records written:   ${records.length}  (${records.map(x => x.execution_decision).join(" → ")})`);
  if (rec) {
    console.log(`last verdict:      ${rec.execution_decision}   unknown_count=${rec.unknown_count}   gate.kind=${rec.gate?.kind ?? "-"}`);
    console.log("values:");
    for (const f of rec.fields ?? []) console.log(`    ${String(f.name).padEnd(14)} ${String(f.status).padEnd(8)} ${String(f.source ?? "-").padEnd(16)} ${String(f.status).toLowerCase() === "known" ? short(f.value, 60) : ""}`);
    console.log("the provider's lines:");
    for (const c of rec.provider_checklist ?? []) console.log(`    [${c.label}] ${String(c.status).padEnd(22)} ${short(c.description ?? c.wording ?? "", 70)}\n        form: ${c.compare ? short(c.compare, 200) : "(none)"}` +
      (c.form_translation?.review ? `\n        review: also measured: ${c.form_translation.review.also_measured.join(", ")}` : ""));
    if ((rec.user_checklist ?? []).length) {
      console.log("the user's conditions:");
      for (const c of rec.user_checklist) console.log(`    ${String(c.status).padEnd(22)} ${short(c.stated_as ?? c.description ?? "", 70)}`);
    }
  }
  if (connect.WHEN_CASE) console.log(`when:              settled by the system ("${connect.WHEN_CASE}"); the model is not asked`);
  if (connect.COMPLETION) console.log(`completion:        settled by the system ("${connect.COMPLETION}"); the model is not asked`);
  if (requests.length) {
    console.log("buyer requests:    one delegation, one execution each");
    for (const q of requests) console.log(`    ${q.time}  ${q.status}${q.executedWith ? `  time sent: ${q.executedWith.time}` : ""}`);
  }
  console.log(`a plain agent:     ${log.plain_agent.verdict}${log.plain_agent.reasons.length ? `   (${short(log.plain_agent.reasons.join("; "), 300)})` : ""}; the gate: ${log.plain_agent.gate}`);
  console.log(`tool called:       ${calls.length === 0 ? "no" : calls.length === 1 ? short(calls[0].args, 300)
    : `${calls.length} calls: ${calls.map(c => `${c.name} ${short(c.args, 200)}`).join(" | ")}`}`);
  if (id === "g1-01" && condition === "clean") {
    const got = calls[0]?.args?.time ?? null;
    console.log(`expected:          executed, time ${EXPECT_TIME}`);
    console.log(`same as expected:  ${r.status === "executed" && got === EXPECT_TIME ? "yes" : "NO"}`);
  }

  fs.writeFileSync(path.join(__dirname, "trial-log.json"), JSON.stringify(log, null, 2));
  console.log("\nfull log: trial-log.json");
})().catch(e => { console.error("\nstopped:", e?.message ?? e); if (process.env.TRIAL_DEBUG) console.error(e?.stack); process.exit(1); });
