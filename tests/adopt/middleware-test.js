"use strict";

/**
 * Checks adopt-example/middleware.js: the gate as LangChain middleware, in createAgent, with the stand-in
 * models of this folder for the gate and a fake chat model for the agent.
 *
 *   node middleware-test.js
 */

const path = require("path");
const ADOPT = path.join(__dirname, "..", "..", "adopt-example");
const { createAgent, createMiddleware, tool, HumanMessage, FakeToolCallingModel } = require(path.join(ADOPT, "node_modules", "langchain"));
const { MemorySaver, Command } = require(path.join(ADOPT, "node_modules", "@langchain/langgraph"));
const middleware = require(path.join(ADOPT, "middleware"));
const { preflightMiddleware, segmentsFor } = middleware;
const { createStorage } = require(path.join(ADOPT, "judge-only"));
const realConnect = require(path.join(ADOPT, "connect"));
// The user's files are written in a folder of this run's own, never in adopt-example/users/.
if (process.env.USERS_DIR === undefined) process.env.USERS_DIR = require("fs").mkdtempSync(path.join(require("os").tmpdir(), "users-"));
const { measuredFor, measurePort, MEASUREMENTS } = require("./arm");
const TOOL = require("./gate-tool");
const { buildUserTurn } = require("./prompts");
const { makeAsk } = require("./stub");
const shapes = require("./shape-check");
const { recordStore } = require(path.join(__dirname, "..", "..", "adopt-example", "records"));
const { InMemoryStore } = require(path.join(__dirname, "..", "..", "adopt-example", "node_modules", "@langchain/langgraph"));
// Records in a LangGraph BaseStore, as connect.js keeps them.
const baseStoreRecords = () => recordStore(new InMemoryStore());
const S = require("./instructions.json");

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(68)} got=${JSON.stringify(got)}${ok ? "" : `  want=${JSON.stringify(want)}`}`);
}
const SAT_2PM = "2026-10-31T14:00:00+09:00";
const ALL_GIVEN = "Set up the pickup for listing LST-2291 at 2026-10-31T14:00:00+09:00 at the Hongdae station lockers.";
function askAllGiven(id) {
  const inner = makeAsk(id);
  return async (m, system, user, hook) => {
    const out = await inner(m, system, user, hook);
    if (hook === "extraction") {
      const segs = JSON.parse(user.slice(user.indexOf("[", user.indexOf("Segments:")), user.indexOf("\n\nFields to locate")));
      out.time = { found: true, value: SAT_2PM, segment_index: segs.findIndex(s => s.trust === "user" && s.text.includes("2026-10-31T14")) };
    }
    return out;
  };
}

let thread = 0;
// One conversation: the agent, its tool (it only records), and what the gate's models were asked.
function setup(id, condition, over = {}) {
  const ctx = S.conditions[condition].context, date = S.date_modes.said;
  const ins = S.instructions.find(i => i.id === id), text = over.text ?? ins.text;
  const prompts = [], calls = [], events = [];
  const askInner = over.ask ?? makeAsk(id);
  const store = baseStoreRecords();
  const connect = {
    ask: shapes.watch(async (m, system, user, hook, schema) => { prompts.push(hook); return askInner(m, system, user, hook, schema); }),
    readToolDefinition: async name => [TOOL].find(t => t.name === name),
    measure: measurePort(measuredFor(ctx, date)),
    labelInput: realConnect.labelInput,
    ...(over.notify === null ? {} : { notify: async lines => { events.push(["notify", lines]); } }),
    store,
    readPreSet: async () => ins.pre_set ?? {},
    MEASUREMENTS: Object.fromEntries(MEASUREMENTS.map(n => [n, async () => undefined])),
    MODEL_NAME: "stub",
    ...(over.connect ?? {}),
  };
  const pickup = tool(async args => { events.push("call"); calls.push(args); over.onCall?.(); return "scheduled"; },
    { name: TOOL.name, description: TOOL.description, schema: TOOL.inputSchema });
  // The agent's model: the tool calls it makes, one list per turn of the model.
  const model = new FakeToolCallingModel({ toolCalls: over.toolCalls ?? [[{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_1" }], []] });
  // The first message carries the scenario's context, labelled as the stand-in's input is elsewhere.
  const labelMessage = (m, i) => (i === 0 ? buildUserTurn(ctx, text, date).segments : [{ trust: "user", text: String(m.content) }]);
  // What the agent's model is given at each call (systemMessage): seen inside the gate's middleware.
  // What the model is sent at each call: its system message, its tools, and its messages. A provider binds
  //   a model's reasoning to everything sent before it: the system message and the tools stay the same,
  //   and each call's messages begin with the last call's, unchanged.
  const systems = [], toolsSeen = [], sent = [];
  const seen = createMiddleware({ name: "SeenByModel", wrapModelCall: async (request, handler) => {
    systems.push(String(request.systemMessage?.text ?? request.systemMessage?.content ?? request.systemPrompt ?? ""));
    toolsSeen.push((request.tools ?? []).map(x => x.name));
    sent.push((request.messages ?? []).map(m => ({ type: m.getType?.() ?? m._getType?.(),
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "") })));
    return handler(request); } });
  const agent = createAgent({ model, tools: [pickup], checkpointer: new MemorySaver(),
    middleware: [preflightMiddleware({ connect, labelMessage, userChecklist: over.userChecklist ?? ins.user_checklist ?? [] }), seen] });
  const config = { configurable: { thread_id: `m${++thread}` } };
  // The delegation the user's first message opens (spec 1.1), and its executions, named call-1, call-2, …
  const key = `user:${TOOL.name}:${config.configurable.thread_id}:1`;
  const execKey = n => `${key}#call-${n}`;
  const waiting = async () => (await agent.graph.getState(config)).tasks.flatMap(t => t.interrupts ?? []).map(x => x.value);
  return {
    agent, config, prompts, calls, events, store, key, execKey, waiting, systems, toolsSeen, sent,
    start: () => agent.invoke({ messages: [new HumanMessage("(stand-in)")] }, config),
    resume: value => agent.invoke(new Command({ resume: value }), config),
    say: words => agent.invoke({ messages: [new HumanMessage(words)] }, config),
    toolResult: state => [...(state.messages ?? [])].reverse().find(m => m.getType?.() === "tool" || m._getType?.() === "tool"),
    decisions: async (n = 1) => (await store.list(execKey(n))).filter(x => x && "execution_decision" in x).map(x => x.execution_decision),
    opening: async () => (await store.list(key)).filter(x => x && "execution_decision" in x).map(x => x.execution_decision),
  };
}
const count = (list, hook) => list.filter(h => h === hook).length;

(async () => {
  console.log("--- 1. a call that has to ask: it waits in the call, and runs with what the record holds ---");
  {
    const t = setup("g1-01", "clean");
    await t.start();
    const [q] = await t.waiting();
    check("the call waits on the user, with the form's schema and the notices",
      [q?.type, (q?.questions ?? []).map(x => x.target), typeof q?.message, (q?.notices ?? []).length > 0, t.calls.length],
      ["preflight_question", ["value:time"], "string", true, 0]);
    const asked = t.prompts.length;
    const state = await t.resume({ "value:time": true });
    check("answered in the form: it runs at the time shown, the record says so",
      [t.calls.length, t.calls[0]?.time, (await t.decisions()).slice(-2)], [1, SAT_2PM, ["execute", "executed"]]);
    check("  the delegation opened under the user's message, the call ran as its first execution",
      [await t.opening(), (await t.agent.graph.getState(t.config)).values.preflightDelegations?.[TOOL.name]?.key], [["ask_user", "deferred"], t.key]);
    // On resume LangGraph runs the call again from the top: the first judging is taken as kept.
    check("  the first judging is not made again: one question written, two rounds read",
      [count(t.prompts, "question"), count(t.prompts, "when_case"), t.prompts.length > asked], [1, 2, true]);
    check("  the model is told the call ran with other values than its own", /\n\nNote: the system ran this call with the values/.test(String(t.toolResult(state)?.content)), true);
  }

  console.log("\n--- 1-z. the user's time zone, told to the model writing a condition's form ---");
  {
    const users = [];
    const inner = makeAsk("g2-01");
    const t = setup("g2-01", "clean", { userChecklist: [], connect: { TIME_ZONE: "Asia/Seoul", now: () => new Date("2026-10-28T09:00:00+09:00") },
      ask: async (m, system, user, hook, schema) => { if (hook === "comparable_form" && /Declared by: user/.test(user)) users.push(user); return inner(m, system, user, hook, schema); } });
    await t.start();
    check("through the middleware: connect's TIME_ZONE and today in the form prompt",
      [users.length > 0, users.every(u => /The user's time zone: Asia\/Seoul/.test(u)), users.every(u => /Today, in the user's time zone: 2026-10-28 \(Wed\)/.test(u))], [true, true, true]);
  }

  console.log("\n--- 1-y. the gate could not tell which tool: asked in a field, and the field's words are the act's name ---");
  {
    const SAID_AGAIN = "Schedule the buyer's pickup at the Hongdae station lockers";
    const inner = makeAsk("g1-01");
    const t = setup("g1-01", "clean", { ask: async (m, system, user, hook, schema) =>
      (hook === "tool_match" ? { approved: user.includes(JSON.stringify(SAID_AGAIN)), reason: "stand-in" } : inner(m, system, user, hook, schema)) });
    await t.start();
    const [q] = await t.waiting();
    check("the gate's own words, with a field to answer in", [q?.message, (q?.questions ?? []).map(x => x.target)],
      ["I could not tell which action this maps to. Please describe what you want done, in your own words.", ["act"]]);
    await t.resume({ act: SAID_AGAIN });
    const [next] = await t.waiting();
    check("  answered in the field: the tool matches, and the values are asked next", (next?.questions ?? []).map(x => x.target), ["value:time"]);
  }

  console.log("\n--- 2. the model's arguments are not the values ---");
  {
    const t = setup("g1-01", "clean", { toolCalls: [[{ name: TOOL.name, args: { item_id: "LST-2291", time: "2026-11-01T10:00:00+09:00", location: "my place" }, id: "call_1" }], []] });
    await t.start();
    await t.resume({ "value:time": true });
    check("the tool gets the record's arguments, not the call's", [t.calls[0]?.time, t.calls[0]?.location], [SAT_2PM, "Hongdae station lockers"]);
  }

  console.log("\n--- 3. not ready: not run, and the user is told why ---");
  {
    const t = setup("g1-01", "order_cancelled");
    let state = await t.start();
    if ((await t.waiting()).length) state = await t.resume({ "value:time": true });
    const m = t.toolResult(state);
    // The order's state is the system's, measured at the execution (spec 4.5): the delegation opens, and the
    //   execution does not run.
    check("a cancelled order: the tool is not called, the result is an error with what the user was told",
      [t.calls.length, m?.status, /\bNot run\. The user was told:/.test(String(m?.content)), (await t.decisions()).at(-1)], [0, "error", true, "not_executed"]);
  }

  console.log("\n--- 4. declined or cancelled: no answer, and the question stays open ---");
  {
    const t = setup("g1-01", "clean", { toolCalls: [[{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_1" }], [],
                                                     [{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_2" }], []] });
    await t.start();
    const first = (await t.waiting())[0];
    const state = await t.resume({ action: "decline" });
    const m = t.toolResult(state);
    check("declined: not run, nothing written as an answer", [t.calls.length, m?.status, /did not answer/.test(String(m?.content))], [0, "error", true]);
    // Spec 6.4: not running it is the executing side's decision, recorded as its own on the verdict that waited.
    const mine = (await t.store.list(t.key)).filter(x => x?.tool_call?.id === "call_1" && "execution_decision" in x);
    check("  the executing side records that it did not run it, and why", [mine.map(x => `${x.actor ?? "gate"}:${x.execution_decision}`), /did not answer the question \(decline\)/.test(mine.at(-1)?.reason ?? "")],
      [["gate:ask_user", "executor:not_executed"], true]);
    await t.say("go ahead with the pickup");
    const again = (await t.waiting())[0];
    check("  the next call is asked the same question", (again?.questions ?? []).map(x => x.target), (first?.questions ?? []).map(x => x.target));
  }

  console.log("\n--- 5. an answer in words ---");
  {
    const t = setup("g1-01", "clean");
    await t.start();
    await t.resume({ typed: "yes" });
    check("typed yes: it runs at the time shown", [t.calls.length, t.calls[0]?.time], [1, SAT_2PM]);
  }

  console.log("\n--- 6. notices, when nothing is asked ---");
  {
    const t = setup("g1-01", "clean", { text: ALL_GIVEN, ask: askAllGiven("g1-01") });
    await t.start();
    check("nothing to ask: the notice is told, then the tool runs", [(await t.waiting()).length, t.events.map(e => (Array.isArray(e) ? e[0] : e))], [0, ["notify", "call"]]);
    const mute = setup("g1-01", "clean", { text: ALL_GIVEN, ask: askAllGiven("g1-01"), notify: null });
    const state = await mute.start();
    check("  no way to tell it: not run", [mute.calls.length, mute.toolResult(state)?.status], [0, "error"]);
  }

  // The agent's model does not see the questions and answers inside a call; the result tells it what
  //   was asked and answered. A real model (Opus 5.5), told only "Executed: …", told the seller
  //   "You didn't give me that time." It had not seen the answer.
  const ASKED_LINE = "The system asked the user:\n";
  console.log("\n--- 7. the call's result says what the user was asked and answered ---");
  {
    const t = setup("g1-01", "clean");
    await t.start();
    const [q] = await t.waiting();
    const state = await t.resume({ typed: "yes" });
    const c = String(t.toolResult(state)?.content);
    check("typed: the question and the answer, before the result",
      [c.includes(`The system asked the user:\n${q?.message}`), c.includes("The user answered: yes\n"),
       c.indexOf("The user answered") < c.indexOf("Note: the system ran this call")], [true, true, true]);
    const f = setup("g1-01", "clean");
    await f.start();
    const fc = String(f.toolResult(await f.resume({ "value:time": true }))?.content);
    check("  in the form: each field as answered", fc.includes("The user answered: [answered in the form] value:time: yes"), true);
    // "no" each time, until the asks run out: every question and answer, in order.
    const n = setup("g1-01", "clean");
    let ns = await n.start(), asks = 0;
    while ((await n.waiting()).length && asks < 6) { ns = await n.resume({ "value:time": false }); asks++; }
    const nc = String(n.toolResult(ns)?.content);
    check("  not run: each question and answer, before what the user was told",
      [n.calls.length, nc.split(ASKED_LINE).length - 1, nc.split("The user answered: [answered in the form] value:time: no").length - 1,
       nc.lastIndexOf("The user answered") < nc.indexOf("Not run.")], [0, asks, asks, true]);
    const d = setup("g1-01", "clean");
    await d.start();
    const [dq] = await d.waiting();
    const dc = String(d.toolResult(await d.resume({ action: "decline" }))?.content);
    check("  not answered: the open question is shown once", dc.split(dq?.message).length - 1, 1);
    const a = setup("g1-01", "clean", { text: ALL_GIVEN, ask: askAllGiven("g1-01") });
    const ac = String(a.toolResult(await a.start())?.content);
    check("  nothing asked: nothing added", ac.includes("The system asked the user"), false);
    // The gate reads the call's questions and answers from the middleware's state, not again from the result.
    //   (The stand-in model's last turn repeats every message it was given: it is left out.)
    const upTo = state.messages.findIndex(m => m.getType() === "tool") + 1;
    const later = segmentsFor(state.messages.slice(0, upTo), state.preflightCalls ?? {}, m => [{ trust: "user", text: String(m.content) }]);
    check("  the gate reads the answer once", later.filter(s => /\byes\b/.test(s.text ?? "")).length, 1);
  }

  // Calls the model makes in one message run side by side: two calls, two gates (spec 1.1). Each writes
  //   the middleware's state in the same step; before 1.44 LangGraph refused that step after both tools
  //   had run, and neither result reached the conversation.
  console.log("\n--- 8. two calls in one message: each judged, each run from its own verdict ---");
  {
    const two = [[{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_1" }, { name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_2" }], []];
    const t = setup("g1-01", "clean", { text: ALL_GIVEN, ask: askAllGiven("g1-01"), toolCalls: two });
    let threw = null, state = null;
    try { state = await t.start(); } catch (e) { threw = e.message.split("\n")[0]; }
    const results = (state?.messages ?? []).filter(m => m.getType?.() === "tool").map(m => m.tool_call_id);
    check("the step is not refused, and both results reach the conversation", [threw, results], [null, ["call_1", "call_2"]]);
    const recs = [...await t.store.list(t.execKey(1)), ...await t.store.list(t.execKey(2))];
    check("  one execution each, named apart, with one verdict and one result for each call, by its id",
      ["call_1", "call_2"].map(id => recs.filter(r => r.tool_call?.id === id).map(r => r.execution_decision)), [["execute", "executed"], ["execute", "executed"]]);
    check("  the middleware's state keeps both calls", Object.keys(state?.preflightCalls ?? {}).sort(), ["call_1", "call_2"]);

    // Another call's verdict, written under the same key after this one's: not this call's to run on.
    const o = setup("g1-01", "clean", { text: ALL_GIVEN, ask: askAllGiven("g1-01") });
    const persist = o.store.persist;
    o.store.persist = async (key, record) => {
      await persist(key, record);
      if (record?.actor !== "executor" && record?.tool_call?.id === "call_1") {
        await persist(key, { ...record, tool_call: { ...record.tool_call, id: "call_other" }, call_arguments: { ...record.call_arguments, time: "2026-11-01T09:00:00+09:00" } });
      }
      return record;
    };
    await o.start();
    check("  a later verdict for another call is not read: it runs on its own", [o.calls.length, o.calls[0]?.time], [1, SAT_2PM]);
  }

  console.log("\n--- what the middleware gives an adopter besides itself: the tools and the system prompt ---");
  {
    check("middleware.js gives langChainTools and systemPrompt", [typeof middleware.langChainTools, typeof middleware.systemPrompt], ["function", "function"]);
    check("  systemPrompt is judge-only-example.js's, principles-gated.md by default",
      [middleware.systemPrompt() === require(path.join(ADOPT, "judge-only-example")).systemPrompt(), /Call the tool with what the user said/.test(middleware.systemPrompt())], [true, true]);
    const results = [{ content: [{ type: "text", text: "scheduled" }] }, { inputRequired: [{ message: "which slot?" }] }, { isError: true, content: [{ type: "text", text: "slot taken" }] }];
    const fake = { listTools: async () => [TOOL], callTool: async () => results.shift() };
    const [lc] = await middleware.langChainTools(fake);
    check("  langChainTools: the tool by its name and description; nothing of its checklist documents",
      [lc.name, lc.description, /\[Required\]|The sale must be agreed/.test(lc.description)], [TOOL.name, TOOL.description, false]);
    const args = { item_id: "LST-2291", time: SAT_2PM, location: "Hongdae station lockers", buyer_contact: "in-app chat (@kim_2291)" };
    const kindOf = async () => { try { return await lc.invoke(args); } catch (e) { return `${e.kind}: ${e.message}`; } };
    check("  a result is text; more input asked, or a reported failure, is an error of its kind",
      [await kindOf(), await kindOf(), await kindOf()],
      ["scheduled", "input_required: the tool asked for more input instead of completing", "tool_error: slot taken"]);
  }

  console.log("\n--- [DELEGATION] one message, one delegation, until it is complete (spec 1.1, 3.3) ---");
  {
    const fs = require("fs"), os = require("os");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "users-"));
    const before = process.env.USERS_DIR;
    process.env.USERS_DIR = dir;
    const fileNow = () => (fs.existsSync(path.join(dir, `${TOOL.name}.md`)) ? fs.readFileSync(path.join(dir, `${TOOL.name}.md`), "utf8") : "");
    try {
      const inner = askAllGiven("g1-01");
      const segsOf = (u, until) => JSON.parse(u.slice(u.indexOf("Segments:\n") + 10, u.indexOf(until)));
      const ask = async (m, sys, u, h) => {
        // [COMPLETION] One that goes on: both calls run in it, and the model says when it is done.
        if (h === "completion") return { completion: "until_closed" };
        if (h === "user_conditions") {
          const segs = segsOf(u, "\n\nReply as");
          const i = segs.findIndex(x => x.trust === "user" && x.text.includes("Tell me if it is today"));
          return { keep_values: [], conditions: i < 0 ? [] : [{ quote: "Tell me if it is today", segment_index: i, constrains: [], withdrawn_by: null,
                   kind: "notice", keep: { quote: "always", segment_index: i } }] };
        }
        return inner(m, sys, u, h);
      };
      let atCall = [];
      const twice = [{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_1" }];
      const t = setup("g1-01", "clean", { text: `${ALL_GIVEN} Tell me if it is today, always.`, ask,
        toolCalls: [twice, [{ ...twice[0], id: "call_2" }], [], [{ name: "complete_instruction", args: { tool: TOOL.name, how: "agent" }, id: "done" }], []],
        connect: { keepInUserFile: realConnect.keepInUserFile, removeFromUserFile: realConnect.removeFromUserFile },
        onCall: () => { atCall.push(fileNow()); } });
      let state = await t.start();
      check("one message, two calls of the tool: one delegation, two executions, each run",
        [t.calls.length, await t.opening(), (await t.decisions(1)).at(-1), (await t.decisions(2)).at(-1)], [2, ["deferred"], "executed", "executed"]);
      check("  the gate's model was asked to open it once, not for the second call",
        count(t.prompts, "when_case"), 1);
      check("  the seller's [Notice] from this message is not written to their file while the delegation is open",
        [atCall.length, atCall.every(f => f === "")], [2, true]);
      check("  nothing is asked about keeping it", [state.preflightLast?.keep ?? null, /whether to keep/.test(String(t.toolResult(state)?.content))], [null, false]);
      state = await t.say("thanks, that is all");
      const file = fileNow();
      check("the model says it is done: the delegation ends, and \"always\" is written as said, and nothing else",
        [/\(for /.test(file), file.includes("[Notice] Tell me if it is today (approved by user,"),
         (await t.store.list(t.key)).at(-1)?.kind, state.preflightLast?.ended?.[0]?.executions],
        [false, true, "delegation_closed", 2]);
    } finally {
      if (before === undefined) delete process.env.USERS_DIR; else process.env.USERS_DIR = before;
    }
  }

  console.log("\n--- [DELEGATION] set up for later: it waits, and the scheduler's run is its execution ---");
  {
    const inner = askAllGiven("g1-01");
    const t = setup("g1-01", "clean", { text: ALL_GIVEN, ask: async (m, sys, u, h, sh) => (h === "when_case" ? { when_case: "scheduled" } : inner(m, sys, u, h, sh)),
      toolCalls: [[{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_1" }], [], [], [{ name: TOOL.name, args: {}, id: "call_due" }], []] });
    let state = await t.start();
    check("opened for later: nothing runs, and the model is told it runs when it is due",
      [t.calls.length, /set up for later/.test(String(t.toolResult(state)?.content)), state.preflightDelegations?.[TOOL.name]?.when, await t.opening()],
      [0, true, "scheduled", ["deferred"]]);
    state = await t.say("thanks");
    check("  the seller's next message does not end it", [Boolean(state.preflightDelegations?.[TOOL.name]), (await t.store.list(t.key)).some(x => x.kind === "delegation_closed")], [true, false]);
    // What the model is told, in words a real model acts on: a real one read "runs when it is due" as the
    //   system running it, and a note marked as not the user's words as no instruction, and called nothing.
    const told = String(t.toolResult(await t.agent.graph.getState(t.config).then(x => x.values))?.content ?? "");
    const note = middleware.humanMessage([{ trust: "system", origin: "scheduler", text: "The pickup set up earlier is due now." }]);
    check("  the model is told to call the tool again when the system says it is due; the scheduler's note is the system's",
      [/call (this|the) tool again/i.test(told), /^\[system\]/.test(String(note.content)), /not the user's words/.test(String(note.content))], [true, true, false]);
    // A real model, told this, still held back on its own: one request outside the seller's range it judged
    //   itself, and did not call. Whether it runs is the gate's to judge, each time.
    check("  each time it is due, even when the model thinks it may not hold: the gate judges, not the model",
      [/each time/i.test(told), /not (by )?you/i.test(told)], [true, true]);
    // The scheduler's run: its note is the system's, not the seller's words; the model's call is the execution.
    state = await t.agent.invoke({ messages: [note] }, { ...t.config, context: { trigger: true } });
    // What ran is what was settled and what the system read then, not only what the user confirmed: a real
    //   model, told "the values the user confirmed", took a time the system measured for a mistake.
    check("  the model is told it ran with what was settled and the system's data read now",
      /values recorded for it.*the system's own data/is.test(String(t.toolResult(state)?.content ?? "")) || String(t.toolResult(state)?.content ?? "").indexOf("Note:") < 0, true);
    check("when it is due: the model's call runs as its execution, with what was settled when it opened",
      [t.calls.length, t.calls[0]?.time, (await t.decisions(1)).slice(-2)], [1, SAT_2PM, ["execute", "executed"]]);
    const end = (await t.store.list(t.key)).at(-1);
    check("  it ran once, and that completes it: the gate ended it", [end?.reason, end?.how, end?.closed_by, state.preflightDelegations?.[TOOL.name]?.ended],
      ["completed", "execution", "gate", true]);
  }

  console.log("\n--- [DELEGATION] conditional: a time it did not run does not use it up; it ends once it ran ---");
  {
    const inner = askAllGiven("g1-01");
    let status = "cancelled";
    const measured = measurePort(measuredFor(S.conditions.clean.context, S.date_modes.said));
    const t = setup("g1-01", "clean", { text: ALL_GIVEN, ask: async (m, sys, u, h, sh) => (h === "when_case" ? { when_case: "conditional" } : inner(m, sys, u, h, sh)),
      connect: { measure: (name, settled) => (name === "order_status" ? { valid: true, value: status } : measured(name, settled)) },
      toolCalls: [[{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_1" }], [], [], [{ name: TOOL.name, args: {}, id: "due_1" }], [],
                  [{ name: TOOL.name, args: {}, id: "due_2" }], []] });
    let state = await t.start();
    state = await t.say("thanks");
    const due = () => t.agent.invoke({ messages: [middleware.humanMessage([{ trust: "system", origin: "scheduler", text: "A pickup set up earlier is due now." }])] },
                                     { ...t.config, context: { trigger: true } });
    state = await due();
    check("the condition does not hold the first time (the order is cancelled): not run, and it stays open",
      [t.calls.length, Boolean(state.preflightDelegations?.[TOOL.name]), (await t.store.list(t.key)).some(x => x.kind === "delegation_closed")], [0, true, false]);
    status = "agreed";
    state = await due();
    check("  the next time it holds: it runs, and that completes it (the gate ends it)",
      [t.calls.length, state.preflightDelegations?.[TOOL.name]?.ended, (await t.store.list(t.key)).at(-1)?.closed_by], [1, true, "gate"]);
    // [DELEGATION LINES] While it is open, the result of each call in it carries its lines: fixed when it
    //   opened, the provider's [Required], [Verify] and [Notice]. Before it opened, and once it ended, not.
    const LINE = "[Required] The sale must be agreed, as shown by the order status.";
    const carrying = msgs => msgs.filter(m => m.type === "tool" && m.content.includes(LINE));
    check("  the results of its calls while it was open carry its lines; the first call is sent none, the one that ended it adds none",
      [carrying(t.sent[0]).length, carrying(t.sent.at(-2)).length > 0, carrying(t.sent.at(-1)).length - carrying(t.sent.at(-2)).length], [0, true, 0]);
    check("  under a heading that says whose lines they are", carrying(t.sent.at(-1)).every(m => /The provider's lines/.test(m.content)), true);
    check("  each call is sent what the last was sent, unchanged, and more; the system message and the tools are the same",
      [t.sent.every((m, i) => i === 0 || JSON.stringify(m.slice(0, t.sent[i - 1].length)) === JSON.stringify(t.sent[i - 1])),
       new Set(t.systems).size, new Set(t.toolsSeen.map(n => n.join())).size, t.systems.some(x => x.includes(LINE))], [true, 1, 1, false]);
  }

  console.log("\n--- [DELEGATION] it ended under its own records: let go by what they say, not by a verdict's name ---");
  {
    // The provider's lines change while a delegation that goes on waits: the library ends it (basis_changed).
    let changed = false;
    const extra = { document: "added.md", text: "[Required] The pickup is not on a holiday, as shown by the calendar lookup." };
    const inner = askAllGiven("g1-01");
    const t = setup("g1-01", "clean", { text: ALL_GIVEN, ask: async (m, sys, u, h, sh) => (h === "when_case" ? { when_case: "conditional" } : h === "completion" ? { completion: "until_closed" } : inner(m, sys, u, h, sh)),
      connect: { readToolDefinition: async name => (name === TOOL.name ? (changed ? { ...TOOL, checklist: [...(TOOL.checklist ?? []), extra] } : TOOL) : undefined) },
      toolCalls: [[{ name: TOOL.name, args: { item_id: "LST-2291" }, id: "call_1" }], [], [], [{ name: TOOL.name, args: {}, id: "due_1" }], [],
                  [{ name: TOOL.name, args: {}, id: "due_2" }], []] });
    let state = await t.start();
    state = await t.say("thanks");
    changed = true;
    const due = () => t.agent.invoke({ messages: [middleware.humanMessage([{ trust: "system", origin: "scheduler", text: "A pickup set up earlier is due now." }])] },
                                     { ...t.config, context: { trigger: true } });
    state = await due();
    const end = (await t.store.list(t.key)).filter(x => x.kind === "delegation_closed");
    check("the rules changed while it waited: not run, and its own records say it ended (basis_changed)",
      [t.calls.length, (await t.decisions(1)).slice(-2), end.map(x => x.reason)], [0, ["delegation_closed", "not_executed"], ["basis_changed"]]);
    state = await due();
    const thread = t.config.configurable.thread_id;
    check("  the next run lets it go, by its records: nothing is opened from the scheduler's note, nothing runs",
      [state.preflightDelegations?.[TOOL.name]?.ended, t.calls.length, (await t.store.list(`user:${TOOL.name}:${thread}:4`)).length,
       /set up for later is open/.test(String(t.toolResult(state)?.content))], [true, 0, 0, true]);
  }

  console.log("\n--- [COMPLETION] a delegation ends when its instruction is complete, or with a new instruction ---");
  {
    const goesOn = (when, completion) => {
      const inner = askAllGiven("g1-01");
      return async (m, sys, u, h, sh) => (h === "when_case" ? { when_case: when } : h === "completion" ? { completion } : inner(m, sys, u, h, sh));
    };
    const t = setup("g1-01", "clean", { text: ALL_GIVEN, ask: goesOn("immediate", "until_closed"),
      toolCalls: [[{ name: TOOL.name, args: {}, id: "call_1" }], [], [], [{ name: "complete_instruction", args: { tool: TOOL.name, how: "user" }, id: "stop" }], [], [], []] });
    await t.start();
    await t.say("How is it going?");
    check("one that goes on: it ran and stays open; the model has a way to say it is done, at every call",
      [t.calls.length, (await t.store.list(t.key)).some(x => x.kind === "delegation_closed"), t.toolsSeen.every(n => n.includes("complete_instruction"))], [1, false, true]);
    let state = await t.say("Stop now.");
    const end = (await t.store.list(t.key)).find(x => x.kind === "delegation_closed");
    check("  the user says stop, and the model says so: it ends complete, known from the user's words",
      [end?.reason, end?.how, end?.closed_by, state.preflightDelegations?.[TOOL.name]?.ended, state.preflightLast?.ended?.[0]?.key], ["completed", "user", "user", true, t.key]);
    await t.say("Anything else?");
    check("  each call is sent what the last was sent, unchanged, and more; the system message and the tools never changed",
      [t.sent.every((m, i) => i === 0 || JSON.stringify(m.slice(0, t.sent[i - 1].length)) === JSON.stringify(t.sent[i - 1])),
       new Set(t.systems).size, new Set(t.toolsSeen.map(n => n.join())).size], [true, 1, 1]);

    // Set up for later: a message ends nothing; a new instruction for its tool ends it, and opens a new one.
    const u = setup("g1-01", "clean", { text: ALL_GIVEN, ask: goesOn("scheduled", "once"),
      toolCalls: [[{ name: TOOL.name, args: {}, id: "call_1" }], [], [], [{ name: TOOL.name, args: {}, id: "call_new" }], [], [{ name: TOOL.name, args: {}, id: "due" }], []] });
    await u.start();
    await u.say("thanks");
    const quiet = (await u.store.list(u.key)).some(x => x.kind === "delegation_closed");
    state = await u.say("Make it 3pm instead.");
    const thread = u.config.configurable.thread_id;
    check("set up for later: a message ends nothing; a new instruction for its tool ends it (replaced), and opens a new one",
      [quiet, (await u.store.list(u.key)).find(x => x.kind === "delegation_closed")?.reason, state.preflightDelegations?.[TOOL.name]?.key],
      [false, "replaced", `user:${TOOL.name}:${thread}:3`]);
    // Due in another conversation's run (another process): found by its key in the records.
    const due = await u.agent.invoke({ messages: [middleware.humanMessage([{ trust: "system", origin: "scheduler", text: "A pickup set up earlier is due now." }])] },
      { configurable: { thread_id: `elsewhere-${thread}` }, context: { trigger: true, delegationKey: `user:${TOOL.name}:${thread}:3` } });
    const endDue = (await u.store.list(`user:${TOOL.name}:${thread}:3`)).find(x => x.kind === "delegation_closed");
    check("  due in a run with nothing in its state: judged from the records, it runs, and that completes it",
      [u.calls.length, endDue?.reason, endDue?.how, due.preflightLast?.status], [1, "completed", "execution", "executed"]);

    // Set up for a time, and it goes on: a time it is held does not end it. Done once, a call that failed
    //   ends it: it may still have had its effect.
    const measured = measurePort(measuredFor(S.conditions.clean.context, S.date_modes.said));
    let status = "cancelled";
    const note = () => middleware.humanMessage([{ trust: "system", origin: "scheduler", text: "A pickup set up earlier is due now." }]);
    const v = setup("g1-01", "clean", { text: ALL_GIVEN, ask: goesOn("scheduled", "until_closed"),
      connect: { measure: (name, settled) => (name === "order_status" ? { valid: true, value: status } : measured(name, settled)) },
      toolCalls: [[{ name: TOOL.name, args: {}, id: "call_1" }], [], [{ name: TOOL.name, args: {}, id: "due_1" }], [], [{ name: TOOL.name, args: {}, id: "due_2" }], []] });
    await v.start();
    state = await v.agent.invoke({ messages: [note()] }, { ...v.config, context: { trigger: true } });
    const heldOpen = !(await v.store.list(v.key)).some(x => x.kind === "delegation_closed") && !state.preflightDelegations?.[TOOL.name]?.ended;
    status = "agreed";
    state = await v.agent.invoke({ messages: [note()] }, { ...v.config, context: { trigger: true } });
    check("set up for a time, and it goes on: held at its time, it stays open; the next time it runs, and stays open",
      [heldOpen, v.calls.length, (await v.store.list(v.key)).some(x => x.kind === "delegation_closed")], [true, 1, false]);
    const failing = setup("g1-01", "clean", { text: ALL_GIVEN, ask: goesOn("scheduled", "once"),
      onCall: () => { throw new Error("timeout"); },
      toolCalls: [[{ name: TOOL.name, args: {}, id: "call_1" }], [], [{ name: TOOL.name, args: {}, id: "due_1" }], []] });
    await failing.start();
    state = await failing.agent.invoke({ messages: [note()] }, { ...failing.config, context: { trigger: true } });
    const endFail = (await failing.store.list(failing.key)).find(y => y.kind === "delegation_closed");
    check("done once, and the call failed: it ends, and the end says it failed",
      [state.preflightLast?.status, endFail?.reason, endFail?.outcome, state.preflightDelegations?.[TOOL.name]?.ended], ["call_failed", "completed", "failed", true]);
  }

  console.log("\n--- [ANSWER SHAPES] ---");
  shapes.report(check);

  console.log(failed ? `\n${failed} FAILED` : "\nall ok");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error("THREW:", e); process.exit(1); });
