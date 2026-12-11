"use strict";

/**
 * The gate as LangChain middleware: createAgent({ model, tools, checkpointer, middleware: [preflightMiddleware()] }).
 *
 * It has the shape of LangChain's own human-in-the-loop middleware in its per_call mode: each tool call
 * is caught in wrapToolCall, judged by judge-only.js, and paused with interrupt() when the user has to
 * answer. The call waits there for the answer, so the model does not have to call again after it.
 *
 * One message of the user opens one delegation for each tool it calls (spec 1.1):
 *   open      the first call of the tool after the message: judged at instruction time, asking the user
 *             what it has to (interrupt). The notices are told then.
 *   execute   that call, and every later call of the tool while it is open: judged in code against what
 *             was settled when it opened. No model is called. A question then is asked in a form: words
 *             typed are not read.
 *   end       when the instruction is complete (spec 3.3). One that ends once it ran is closed by the gate
 *             when it ran; for one that goes on, the model says so (complete_instruction), or your system
 *             does (endDelegation with reason "completed", how "system"). Before that, a call of the tool
 *             after a new message of the user is a new instruction: the one open ends (replaced). A message
 *             alone ends nothing. The user's file is brought up to date when it ends (endDelegation).
 *   later     when the gate's timing is not "immediate", it opens and waits: nothing runs when it opens.
 *             Your scheduler starts a run when it is due, with context: { trigger: true, delegationKey }
 *             and a message of its own (humanMessage, trust "system"): the model is told to call the tool
 *             again then, and that call is its execution, the user not there to be asked. The delegation is
 *             found by its key in the records, not in the conversation's state.
 *
 *   ready     the tool runs with the record's call_arguments, not the model's arguments (spec 3.5)
 *   not ready the user is told why, as the call's result with status "error"
 *   either    the result starts with what the user was asked and answered in the call (withExchange)
 *
 * Resume with Command({ resume }): the form's answers ({ "value:time": true }), MCP elicitation's
 * { action, content }, or words typed ({ typed: "yes" }, when the delegation opens). Declined, cancelled
 * or empty: no answer. The call ends without running.
 *
 * The agent needs a checkpointer: interrupt() does not run without one.
 */

const { createMiddleware, ToolMessage, HumanMessage, AIMessage, tool } = require("langchain");
const { interrupt, Command } = require("@langchain/langgraph");
const { withLangGraph } = require("@langchain/langgraph/zod");
const { z } = require("zod");
const { createJudge, writeQuestion, writeStop, answerSchema, afterCall, messagesFor, toolsForModel, endDelegation, stopFacts, stopText, linesText, COMPLETE_TOOL } = require("./judge-only");
const { whyNotReady, systemPrompt } = require("./judge-only-example");   // the executing side's own reading of the record
const defaultConnect = require("./connect");

const textOf = m => (typeof m?.content === "string" ? m.content
  : Array.isArray(m?.content) ? m.content.map(c => (typeof c === "string" ? c : c?.type === "text" ? c.text : "")).join("") : "");

// Who wrote each part, read from the kind of message (rule 1 of judge-only-example.js): a HumanMessage is
//   the user's, the assistant's words are its own, and another tool's result is not the user's. Words of
//   someone else inside a HumanMessage are yours to label when they come in: either put the segments on
//   the message (additional_kwargs.preflight_segments, as labelInput gives them; humanMessage below), or
//   pass labelMessage(message, index), which returns the segments for one HumanMessage.
const userSegments = m => (Array.isArray(m?.additional_kwargs?.preflight_segments)
  ? m.additional_kwargs.preflight_segments : [{ trust: "user", text: textOf(m) }]);
// A HumanMessage from labelled segments: the model reads someone else's words marked as such, and the
//   gate reads the segments. trust "system": your system's own word, such as your scheduler's that a
//   delegation set up for later is due. It tells the model when, never a value: the gate takes values only
//   from the user's words and your data, so it is no more the user's words to the gate than any other part.
function humanMessage(segments, fields = {}) {
  const content = segments.map(s => (s.trust === "user" ? s.text : s.trust === "system" ? `[system] ${s.text}`
    : `[context, not the user's words] ${s.text}`)).join("\n\n");
  return new HumanMessage({ ...fields, content, additional_kwargs: { ...(fields.additional_kwargs ?? {}), preflight_segments: segments } });
}

// The gate's conversation, from the agent's messages and what the gate asked and was answered inside
//   its own calls (state preflightCalls, by tool call id). Those go right after the message that made
//   the call: putting them into messages would come between a call and its result, which models refuse.
function segmentsFor(messages, calls, labelMessage) {
  const out = [];
  (messages ?? []).forEach((m, i) => {
    if (HumanMessage.isInstance(m)) out.push(...labelMessage(m, i));
    else if (AIMessage.isInstance(m)) {
      const t = textOf(m);
      if (t) out.push({ trust: "assistant", text: t });
      for (const tc of m.tool_calls ?? []) if (Array.isArray(calls[tc.id])) out.push(...calls[tc.id]);
    } else if (ToolMessage.isInstance(m)) {
      const own = m.tool_call_id in calls;
      const text = own && typeof m.additional_kwargs?.preflight_result === "string" ? m.additional_kwargs.preflight_result : textOf(m);
      out.push(own ? { trust: "assistant", text } : { trust: "untrusted", text });
    }
  });
  return out;
}

const NOT_ANSWERED = "Not run, and nothing has been sent: the user did not answer. The question stays open; " +
  "if the user still wants this, call the tool again and the system asks again. The user was shown:";
const NOT_RUN = "Not run. The user was told:";
const RAN_WITH = "Note: the system ran this call with the values recorded for it (what the user said or confirmed, " +
  "and the system's own data as read now), not the arguments in your message. Do not issue your original call again. Executed:";
// At an execution no model is called (spec 3.3, 4.5): the question is the gate's list as code wrote it.
const ASK_AT_EXECUTION = "Before this can run, please answer:";
const SCHEDULED = "Not run now, and nothing has been sent: it is set up for later. Each time the system says it is due, " +
  "call this tool again for it, even if you think it may not hold: that call is judged against what was settled now, " +
  "and runs only if it holds then. Whether it runs is judged there, not by you, and you are told what happened.";
const NOTHING_DUE = "Not run, and nothing has been sent: nothing set up for later is open for this.";
const COMPLETED = "Done: that instruction is finished, and no longer open.";
const NOTHING_OPEN = "Nothing is open for that tool.";

// What the user was asked and answered inside a call, put before the call's result. The agent's model does
//   not see these otherwise: a real model (Opus 5.5), told only "Executed: …", told the seller "You didn't
//   give me that time." Like LangChain's own middleware, which puts the reviewer's words in the result.
//   Answers are written as messagesFor writes them. A question left without an answer is the result's own.
//   The text without them is kept (preflight_result): the gate reads the answers from preflightCalls.
const ASKED = "The system asked the user:";
const ANSWERED = "The user answered:";
function withExchange(message, mine) {
  const said = [...mine];
  if (said.at(-1)?.after_call) said.pop();
  if (said.length === 0 || !ToolMessage.isInstance(message)) return message;
  const lines = said.map(s => (s.after_call ? `${ASKED}\n${s.text}` : `${ANSWERED} ${messagesFor([s])[0]?.content ?? ""}`));
  const result = textOf(message);
  const head = lines.join("\n");
  return new ToolMessage({ ...message,
    content: typeof message.content === "string" || !Array.isArray(message.content)
      ? `${head}\n\n${result}` : [{ type: "text", text: `${head}\n\n` }, ...message.content],
    additional_kwargs: { ...(message.additional_kwargs ?? {}), preflight_result: result } });
}

// The delegations open in a conversation, one for each tool: { [tool]: { key, turn, n, told, when } }. turn:
//   the user's message that opened it (how many messages of the user there were). n: how many executions
//   were named in it. when: the gate's timing for it. A tool set to null is no longer open.
function mergeDelegations(kept, update) {
  const out = { ...(kept ?? {}) };
  for (const [tool, d] of Object.entries(update ?? {})) {
    if (d === null) delete out[tool];
    else out[tool] = out[tool]?.key === d.key ? { ...d, n: Math.max(d.n ?? 0, out[tool].n ?? 0) } : d;
  }
  return out;
}

// gated(name): which tools are judged. All of them, unless you say otherwise.
// userChecklist: left out, the user's conditions for each tool are read from their file
//   (connect.readUserChecklist, users/<tool id>.md, spec 4.4). Given here, or per run in the run's context
//   (invoke(input, { configurable, context: { userChecklist } })), it is what the run is judged by instead.
// whenCase: a run your scheduler starts at its trigger says so in its context: context: { whenCase: "immediate" }.
//
// [DELEGATION] One message of the user opens one delegation for each tool it calls (spec 1.1): the first call
//   of the tool after the message opens it, at instruction time, asking the user what it has to. Every call
//   of that tool while it is open is an execution in it, judged in code against what was settled when it
//   opened (no model is called). It ends when its instruction is complete, or with a new instruction for
//   its tool (replaced); then a one-use value it used is taken out, and what the user's words asked to keep
//   or take back is written to their file (spec 7.2: the words are the consent).
//   Each execution is named by a count of this middleware's own (call-1, call-2, …). In your system, name
//   it by an id your system already holds (the buyer's, the turn of a call), never by the model.
function preflightMiddleware({ connect = defaultConnect, userId = "user", gated = () => true, userChecklist,
                               labelMessage = userSegments, limits } = {}) {
  const model = connect.MODEL_NAME ?? "model";
  const store = connect.store;
  // Whether a delegation ended, read from its own records (its delegation_closed record), never from the
  //   name of a verdict.
  const endedByRecord = async key => ((await store.list(key)) ?? []).some(x => x?.kind === "delegation_closed");
  // A delegation let go: ended (reason left out: the end it already has stands), and the user's file
  //   brought up to date.
  const letGo = async (tool, d, reason, how) => {
    const { closed, written } = await endDelegation({ judge, connect, userId }, { delegationKey: d.key, reason, how });
    return { tool, key: d.key, reason: closed?.reason ?? null, how: closed?.how ?? null, executions: closed?.executions ?? null, written };
  };
  // [COMPLETION] The model's way to say an instruction is finished (judge-only.js COMPLETE_TOOL): always
  //   offered, so the tools do not change. The middleware takes the call; nothing runs.
  const completeTool = tool(async () => COMPLETED, { name: COMPLETE_TOOL.name, description: COMPLETE_TOOL.description, schema: COMPLETE_TOOL.inputSchema });
  const steps = connect.steps ?? connect.store;   // where the judging steps are kept (connect.js steps)
  const judge = createJudge({
    ask: connect.ask, measure: connect.measure, readToolDefinition: connect.readToolDefinition,
    measurements: Object.keys(connect.MEASUREMENTS ?? {}), storage: store, userId, model, readPreSet: connect.readPreSet,
    whenCase: connect.WHEN_CASE, completion: connect.COMPLETION, timeZone: connect.TIME_ZONE, now: connect.now, readActionNames: connect.readActionNames, readUserChecklist: connect.readUserChecklist, limits,
  });
  // The executions named in each delegation, counted here (calls made side by side are named apart).
  const named = new Map();
  const nextName = d => {
    const n = Math.max(named.get(d.key) ?? 0, d.n ?? 0) + 1;
    named.set(d.key, n);
    return `call-${n}`;
  };

  async function askUser(conversation, r) {
    const words = (await writeQuestion({ ask: connect.ask, say: connect.say, model }, { questions: r.questions, conversation }))
      ?? "Before this can run, please answer:";
    return { text: words, block: r.block, message: [words, ...r.block.map(l => `- ${l}`)].join("\n") };
  }
  const turnOf = messages => (messages ?? []).filter(m => HumanMessage.isInstance(m)).length;

  const middleware = createMiddleware({
    name: "PreflightMiddleware",
    tools: [completeTool],
    // preflightCalls: what the gate asked and was answered inside each call, by tool call id.
    // preflightLast: how the latest judged call ended, for the app (tests/adopt/demo-agent.js reports it). n counts them.
    // preflightResults: how each judged call ended, by tool call id: the app reads those of the model's
    //   last message, one for each call it made.
    // preflightDelegations: the delegations open in this conversation (mergeDelegations).
    // Calls the model makes in one message run side by side, and each writes these in the same step: they
    //   are merged, by call id, and the last one to end is kept. Without that, LangGraph refuses the
    //   step after the tools have run, and their results never reach the conversation.
    stateSchema: z.object({
      preflightCalls: withLangGraph(z.record(z.string(), z.array(z.any())).default({}),
                                    { reducer: { fn: (kept, update) => ({ ...(kept ?? {}), ...(update ?? {}) }) } }),
      preflightLast: withLangGraph(z.any().optional(),
                                   { reducer: { fn: (kept, update) => (update === undefined ? kept : update) } }),
      preflightResults: withLangGraph(z.record(z.string(), z.any()).default({}),
                                      { reducer: { fn: (kept, update) => ({ ...(kept ?? {}), ...(update ?? {}) }) } }),
      preflightDelegations: withLangGraph(z.record(z.string(), z.any()).default({}), { reducer: { fn: mergeDelegations } }),
    }),
    // [DELEGATION] A message of the user ends nothing by itself. One whose own records say it ended (the
    //   gate closed it complete; the library ended it when its rules changed: basis_changed) is let go at
    //   the next run: the end it has stands, and the user's file is brought up to date.
    beforeAgent: async state => {
      const open = [];
      for (const [tool, d] of Object.entries(state?.preflightDelegations ?? {})) {
        if (d?.key && !d.ended && await endedByRecord(d.key)) open.push([tool, d]);
      }
      if (open.length === 0) return undefined;
      const ended = [];
      for (const [tool, d] of open) ended.push(await letGo(tool, d));
      return { preflightDelegations: Object.fromEntries(open.map(([tool, d]) => [tool, { ...d, ended: true }])),
               preflightLast: { ...(state.preflightLast ?? {}), ended } };
    },
    // [DELEGATION LINES] While a delegation is open, the result of each call in it carries the delegation's
    //   lines, from the record that opened it (judge.lines), not from the user's file. Once it ended, not.
    //   The result stays in the conversation: what a model was shown is never changed or taken out later,
    //   and the system message and the tools stay the same (complete_instruction is always there). A
    //   provider binds a model's reasoning to everything sent before it, and refuses it when that changed.
    wrapToolCall: async (request, handler) => withLines(request, await judgeCall(request, handler)),
  });

  async function withLines(request, out) {
    const name = request.toolCall.name;
    if (!(out instanceof Command) || name === COMPLETE_TOOL.name) return out;
    const d = out.update?.preflightDelegations?.[name] !== undefined ? out.update.preflightDelegations[name] : request.state?.preflightDelegations?.[name];
    if (!d?.key || d.ended) return out;
    const text = linesText([{ tool: name, lines: await judge.lines(d.key) }]);
    if (!text) return out;
    const messages = (out.update?.messages ?? []).map(m => (ToolMessage.isInstance(m) && m.tool_call_id === request.toolCall.id
      ? new ToolMessage({ content: typeof m.content === "string" ? `${m.content}\n\n${text}` : [...m.content, { type: "text", text }],
                          name: m.name, tool_call_id: m.tool_call_id, status: m.status, additional_kwargs: m.additional_kwargs, artifact: m.artifact })
      : m));
    return new Command({ ...out, update: { ...out.update, messages } });
  }

  async function judgeCall(request, handler) {
      const { toolCall } = request;
      // [COMPLETION] The model says an instruction is finished: its delegation ends, complete, known from the
      //   model's judgment or the user's words. Not judged; nothing runs.
      if (toolCall.name === COMPLETE_TOOL.name) {
        const tool = toolCall.args?.tool;
        const d = typeof tool === "string" ? request.state?.preflightDelegations?.[tool] : null;
        const answer = (content, status) => new ToolMessage({ content, name: toolCall.name, tool_call_id: toolCall.id, status });
        if (!d?.key || d.ended) return answer(NOTHING_OPEN, "error");
        const e = await letGo(tool, d, "completed", toolCall.args?.how === "user" ? "user" : "agent");
        return new Command({ update: { messages: [answer(COMPLETED, "success")], preflightDelegations: { [tool]: { ...d, ended: true } },
                                       preflightLast: { ...(request.state?.preflightLast ?? {}), ended: [e] } } });
      }
      if (!gated(toolCall.name)) return handler(request);
      if (toolCall.id == null) throw new Error(`Tool call \`${toolCall.name}\` has no ID, so its result can't be matched to it.`);
      const thread = request.runtime?.configurable?.thread_id ?? "thread";
      const turn = turnOf(request.state?.messages);
      // One message of the user, one delegation for each tool (spec 1.1): keyed by the conversation and the message.
      const unitKey = `${thread}:${turn}`;
      const calls = request.state?.preflightCalls ?? {};
      const base = segmentsFor(request.state?.messages, calls, labelMessage);
      const call = { name: toolCall.name, arguments: toolCall.args ?? null, id: toolCall.id };
      const mine = [];
      const last = { n: (request.state?.preflightLast?.n ?? 0) + 1, tool_call_id: toolCall.id, name: toolCall.name };
      const ended = outcome => ({ preflightCalls: { ...calls, [toolCall.id]: mine }, preflightLast: { ...last, ...outcome },
                                  preflightResults: { [toolCall.id]: { ...last, ...outcome } } });
      const done = (message, outcome, extra = {}) => new Command({ update: { messages: [withExchange(message, mine)], ...ended(outcome), ...extra } });
      const reply = (content, status) => new ToolMessage({ content, name: toolCall.name, tool_call_id: toolCall.id, status });

      // LangGraph runs this node again from the top when it resumes. Each judging step is kept, in order,
      //   under the call's id, and taken from there on the way back: the gate's model calls are not made
      //   again, and no record is written twice. The answers come back in the same order.
      const stepsKey = `preflight-steps:${unitKey}:${toolCall.id}`;
      const kept = await steps.list(stepsKey);
      let k = 0;
      const step = async make => {
        let s = kept[k];
        if (!s) { s = { k, ...(await make()) }; await steps.persist(stepsKey, s); }
        k += 1;
        return s;
      };
      // The latest verdict for this call under a key (tool_call.id): another call shares the key.
      const verdictFor = async key => (key ? (await store.list(key))
        .filter(x => x && "execution_decision" in x && x.tool_call?.id === toolCall.id).at(-1) ?? null : null);
      // The call ends without running. That is the executing side's decision, recorded as its own (spec 6.4).
      const notRun = async (record, why, { stop, extra = {}, state = {} } = {}) => {
        if (record?.action_key) await judge.recordResult(record, { executed: false, why, ...extra });
        return done(reply(`${NOT_RUN}\n${stop.message}`, "error"),
          { status: "not_executed", decision: record?.execution_decision ?? null, reason: record?.reason ?? null, why,
            stop: { message: stop.message, facts: stop.facts ?? null } }, state);
      };
      const notAnswered = async (record, answer, message, state = {}) => {
        const why = `the user did not answer the question (${typeof answer?.action === "string" ? answer.action : "no answer"})`;
        if (record?.action_key) await judge.recordResult(record, { executed: false, why });
        return done(reply(`${NOT_ANSWERED}\n${message}`, "error"),
          { status: "cancelled", decision: record?.execution_decision ?? null, reason: record?.reason ?? null, why }, state);
      };

      // 1. The delegation open for this tool. A call of it after a new message of the user is a new
      //   instruction: the one open ends (replaced), whatever its timing, and a new one opens.
      const held = request.state?.preflightDelegations?.[toolCall.name];
      let delegation = held?.key ? held : null;
      // A run your scheduler started when a delegation set up for later is due: found by its key in the
      //   records (context.delegationKey), not in the conversation's state.
      const ctx = request.runtime?.context ?? {};
      const due = ctx.trigger === true;
      if (due && typeof ctx.delegationKey === "string" && delegation?.key !== ctx.delegationKey) {
        const op = ((await store.list(ctx.delegationKey)) ?? []).filter(x => x?.delegation === true && x.execution_decision === "deferred").at(-1);
        delegation = op && op.tool_call?.name === toolCall.name
          ? { key: ctx.delegationKey, turn, n: 0, when: op.fixed?.c1_when_case ?? "immediate", completion: op.fixed?.c4_completion ?? null,
              told: (op.disclosures ?? []).map(x => ({ id: x.id, description: x.description, when: "delegation_opened" })) }
          : null;
      }
      // One whose records say it ended is let go. A call of its tool after a new message of the user is a
      //   new instruction: the one open ends (replaced), whatever its timing. Within the same message, one
      //   that ended stays this message's: the call is judged in it, and does not run.
      // A run that is due finds nothing open in one that ended.
      if (due && delegation?.ended) delegation = null;
      const endedHere = [];
      if (delegation && !delegation.ended && await endedByRecord(delegation.key)) {
        const gone = delegation;
        endedHere.push((await step(async () => ({ phase: "let_go", e: await letGo(toolCall.name, gone) }))).e);
        delegation = { ...delegation, ended: true };
      }
      if (delegation && !due && delegation.turn !== turn) {
        const gone = delegation;
        if (!gone.ended) endedHere.push((await step(async () => ({ phase: "let_go", e: await letGo(toolCall.name, gone, "replaced") }))).e);
        delegation = null;
      }
      if (endedHere.length) last.ended = endedHere;
      // The scheduler's run opens nothing: its note is not the user's instruction.
      if (!delegation && due) return done(reply(NOTHING_DUE, "error"), { status: "not_executed", reason: "no delegation set up for later is open" });
      if (!delegation) {
        let r;
        for (;;) {
          const s = await step(async () => {
            const conversation = [...base, ...mine];
            const judged = await judge.open({ unitKey, conversation, toolCall: call,
                                              userChecklist: request.runtime?.context?.userChecklist ?? userChecklist,
                                              whenCase: request.runtime?.context?.whenCase });
            const question = judged.questions.length > 0 ? await askUser(conversation, judged)
              // The gate could not tell what is wanted, or which tool: its own words, to be answered in words.
              : judged.ask && judged.message ? { text: judged.message, block: [], message: judged.message, options: judged.options ?? null, fields: judged.fields ?? [] }
              : null;
            return { phase: "open", r: judged, question };
          });
          r = s.r;
          const q = s.question;
          if (!q) break;
          mine.push(afterCall(call, "waiting", q.message, r.settled));
          const answer = interrupt({
            type: "preflight_question", tool_call_id: toolCall.id, name: toolCall.name, record_key: r.key,
            message: q.message, text: q.text, block: q.block, questions: r.questions.length > 0 ? r.questions : (q.fields ?? []), notices: r.notices,
            ...(q.options ? { options: q.options } : {}),
          }, r.questions.length > 0 ? { responseSchema: answerSchema(r.questions) }
            : (q.fields ?? []).length > 0 ? { responseSchema: answerSchema(q.fields) } : undefined);
          const segments = answer && typeof answer === "object" && typeof answer.typed === "string"
            ? connect.labelInput({ typed: answer.typed }) : connect.labelInput({ form: answer });
          if (segments.length === 0) return notAnswered(await verdictFor(r.key), answer, q.message);
          mine.push(...segments);
        }
        const opening = await verdictFor(r.key);
        if (!r.opened) {
          const stop = r.message ? { message: r.message, facts: null }
            : await writeStop({ ask: connect.ask, say: connect.say, model }, { record: opening, conversation: [...base, ...mine] });
          return notRun(opening, whyNotReady(opening, toolCall.name) ?? "the delegation was not opened", { stop });
        }
        // Opened. The provider's notices are told now, while the user is here (spec 3.3): those not shown
        //   with a question. The user's lines for the delegation are written before anything runs in it.
        const notice = await judge.notices(opening);
        const told = notice.shown.map(d => ({ id: d.id, description: d.description, when: "with_question" }));
        if (notice.toShow.length > 0) {
          if (typeof connect.notify !== "function") {
            await endDelegation({ judge, connect, userId }, { delegationKey: r.key, reason: "system_stop" });
            return notRun(opening, "a notice could not be shown to the user: connect.notify is not connected",
              { stop: { message: "A notice could not be shown to you, so nothing was done.", facts: null }, extra: { told } });
          }
          await connect.notify(notice.toShow.map(d => d.description));
          told.push(...notice.toShow.map(d => ({ id: d.id, description: d.description, when: "delegation_opened" })));
        }
        delegation = { key: r.key, turn, n: 0, told, when: opening.fixed?.c1_when_case ?? "immediate", completion: opening.fixed?.c4_completion ?? null };
      }
      // Set up for later: nothing runs until it is due (a run with context: { trigger: true }).
      if ((delegation.when ?? "immediate") !== "immediate" && !due) {
        return done(reply(SCHEDULED, "success"), { status: "scheduled", delegation: delegation.key, when: delegation.when },
          { preflightDelegations: { [toolCall.name]: delegation } });
      }

      // 2. One execution in it: judged in code, against what was settled when it opened.
      const { name } = await step(async () => ({ phase: "name", name: typeof ctx.execution === "string" ? ctx.execution : nextName(delegation) }));
      const opened = { [toolCall.name]: { ...delegation, n: Math.max(delegation.n ?? 0, Number(name.slice(5)) || 0) } };
      let answers, e;
      for (;;) {
        const s = await step(async () => ({ phase: "execute",
          // When it is due the user is not there to be asked.
          e: await judge.execute({ delegationKey: delegation.key, execution: name, toolCall: call, userReachable: !due, reply: answers }) }));
        e = s.e;
        if (!e.ask) break;
        // Asked in a form: at an execution no model reads the user's words, so words typed are not an answer.
        const message = [ASK_AT_EXECUTION, ...e.block.map(l => `- ${l}`)].join("\n");
        mine.push(afterCall(call, "waiting", message));
        const answer = interrupt({ type: "preflight_question", tool_call_id: toolCall.id, name: toolCall.name, record_key: e.key,
          message, text: ASK_AT_EXECUTION, block: e.block, questions: e.questions, notices: [] }, { responseSchema: answerSchema(e.questions) });
        const form = answer && typeof answer === "object" && typeof answer.action === "string"
          ? (answer.action === "accept" ? answer.content : null)
          : answer && typeof answer === "object" && typeof answer.typed !== "string" ? answer : null;
        if (!form || typeof form !== "object" || Object.keys(form).length === 0) {
          return notAnswered(await verdictFor(e.key), answer, message, { preflightDelegations: opened });
        }
        mine.push(...connect.labelInput({ form }));
        answers = form;
      }
      // The executing side decides from the record as it was kept, never from what judging returned (spec 3.5).
      const record = await verdictFor(e.key);
      const why = whyNotReady(record, toolCall.name);
      // After the executing side's own record is written. One done once was closed by the gate when its
      //   call was made: it is let go. One done once, set up for a time that has come and gone without its
      //   call made, is over: the system stops it. A condition that did not hold yet does not use it up,
      //   and one that goes on waits for its next time.
      const after = async called => {
        if (delegation.ended) return opened;
        let e = null;
        if (await endedByRecord(delegation.key)) e = await letGo(toolCall.name, delegation);
        else if (due && (delegation.when ?? "immediate") === "scheduled" && delegation.completion === "once" && !called) e = await letGo(toolCall.name, delegation, "system_stop");
        if (!e) return opened;
        endedHere.push(e);
        last.ended = endedHere;
        return { [toolCall.name]: { ...opened[toolCall.name], ended: true } };
      };
      if (why !== null) {
        const stopped = await notRun(record, why, { stop: { message: record ? stopText(record) : "This was not carried out.", facts: record ? stopFacts(record) : null } });
        const still = await after(false);
        return new Command({ update: { ...stopped.update, preflightDelegations: still,
          ...(endedHere.length ? { preflightLast: { ...stopped.update.preflightLast, ended: endedHere } } : {}) } });
      }
      const args = record.call_arguments;
      let result;
      try { result = await handler({ ...request, toolCall: { ...toolCall, args } }); }
      // A call that fails is reported, not retried. A tool may say what kind of failure it was (e.kind:
      //   "tool_error", "input_required"); anything else is the call itself failing.
      catch (err) {
        const error = String(err?.message ?? err);
        await judge.recordResult(record, { ok: false, error, told: delegation.told ?? [] });
        return done(reply(`The call failed: ${error}`, "error"),
          { status: typeof err?.kind === "string" ? err.kind : "call_failed", decision: record.execution_decision, reason: record.reason ?? null,
            callError: error, ...(err?.serverRequests ? { serverRequests: err.serverRequests } : {}) }, { preflightDelegations: await after(true) });
      }
      const message = ToolMessage.isInstance(result) ? result
        : (result?.update?.messages ?? []).find(m => ToolMessage.isInstance(m) && m.tool_call_id === toolCall.id);
      const failedCall = message?.status === "error";
      if (failedCall) await judge.recordResult(record, { ok: false, error: textOf(message) || "the tool reported an error", told: delegation.told ?? [] });
      else await judge.recordResult(record, { ok: true, told: delegation.told ?? [] });
      const outcome = { decision: record.execution_decision, reason: record.reason ?? null, delegation: delegation.key, execution: name,
        ...(failedCall ? { status: "tool_error", callError: textOf(message) || "the tool reported an error" } : { status: "executed", executedWith: args, told: delegation.told ?? [] }) };
      const sameArgs = JSON.stringify(args) === JSON.stringify(toolCall.args ?? null);
      const shown = !message || sameArgs ? message
        : new ToolMessage({ ...message, content: `${RAN_WITH} ${toolCall.name} with arguments ${JSON.stringify(args)}.\n\nTool response:\n${textOf(message)}` });
      const stillOpen = await after(true);
      if (ToolMessage.isInstance(result)) return done(shown, outcome, { preflightDelegations: stillOpen });
      return new Command({ ...result, update: { ...result.update, ...ended(outcome), preflightDelegations: stillOpen,
        messages: (result.update?.messages ?? []).map(m => (m === message ? withExchange(shown, mine) : m)) } });
  }

  // [DELEGATION LINES] Your scheduler's note when a delegation set up for later is due, with the
  //   delegation's lines: the run may be in another process, where the conversation does not carry them.
  //   A message of the system (trust "system"), kept in the conversation like any other.
  middleware.dueMessage = async ({ text, delegationKey }) => {
    const op = ((await store.list(delegationKey)) ?? []).filter(x => x?.delegation === true && x.execution_decision === "deferred").at(-1);
    const held = op ? linesText([{ tool: op.tool_call?.name, lines: await judge.lines(delegationKey) }]) : "";
    return humanMessage([{ trust: "system", origin: "scheduler", text: held ? `${text}\n\n${held}` : text }]);
  };
  return middleware;
}

// Your declared tools (MCP tool definitions) as LangChain tools, one line each: tool(fn, { name,
//   description, schema: inputSchema }): the declaration, never its checklist documents, which only the
//   gate reads (spec 4.2.1; toolsForModel). The description goes as it is: a labelled line in it is
//   prose, no condition. Each calls connect.callTool with the
//   arguments the middleware hands it, which are the record's. A server's request for more input, or a
//   tool's reported failure, is not a result: nothing ran as asked.
async function langChainTools(connect) {
  const listed = await connect.listTools();
  return toolsForModel(listed).map(t => tool(async args => {
    const result = await connect.callTool(t.name, args);
    if (result && typeof result === "object" && result.inputRequired) {
      throw Object.assign(new Error("the tool asked for more input instead of completing"), { kind: "input_required", serverRequests: result.inputRequired });
    }
    if (result && typeof result === "object" && result.isError === true) {
      throw Object.assign(new Error((result.content ?? []).map(c => c?.text ?? "").join(" ").trim() || "the tool reported an error"), { kind: "tool_error" });
    }
    const text = Array.isArray(result?.content) ? result.content.map(c => c?.text ?? "").join("\n").trim() : "";
    return text || JSON.stringify(result ?? null);
  }, { name: t.name, description: t.description ?? "", schema: t.inputSchema ?? { type: "object", properties: {} } }));
}

/**
 * @param userChecklist  (on start) the user's conditions, judged by instead of their file for each tool
 *                       (users/<tool id>.md, spec 3.3, 4.4). Left out, the file is read. See README.
 * @param callbacks      LangChain callbacks for every run, to watch the model's turns (optional)
 */

// systemPrompt (judge-only-example.js): an assistant that uses its tools, and principles-gated.md, for
//   createAgent's systemPrompt.
module.exports = { preflightMiddleware, segmentsFor, humanMessage, langChainTools, systemPrompt };
