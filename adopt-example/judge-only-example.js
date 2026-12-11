"use strict";

/**
 * An example of YOUR agent's side. Copy what it does into your own loop:
 * this file is to be read and adapted, unlike judge-only.js, which you leave as it is.
 *
 * Your agent keeps its loop and executes the tool itself. judge-only.js judges and writes the record, and
 * nothing else. Eight things are yours to keep, and nothing checks them for you:
 *
 *   1. Label who wrote each part of a message when it arrives, before the model sees it (labelInput).
 *      Only what the user typed is the user's.
 *   2. Show the values under a question exactly as judge.run returned them (r.block). A yes approves
 *      those lines, so the model must not rewrite them.
 *   3. Add the user's reply to the conversation as the user's words, and judge again under the same
 *      unitKey.
 *   4. Execute from the record, never from what judge.run returned or from the model's own arguments.
 *      Read the record from storage, decide for yourself (readyToExecute), and send its call_arguments.
 *   5. Keep the record where the agent cannot rewrite it, and write your own decision back as a record
 *      of its own (judge.recordResult): executed, failed, or read and not run.
 *   6. Tell your model how its calls are judged, and what happened to each: principles-gated.md as its
 *      system prompt, and the gate's answer as its call's result (messagesFor, afterCall). The rules are
 *      in the checklist documents, which only the gate reads (spec 4.2.1): the model is given each tool
 *      without them (judge.toolsForModel), its description as it is.
 *   7. Show the provider's notices to the user when a delegation opens, while the user is here (spec 3.3).
 *      They go with every question; when nothing was asked, show them then (judge.notices, connect.notify).
 *   8. Put each call the model makes through the gate on its own (spec 1.1), and keep what each waits
 *      on. When the user answers, put the calls that wait to the gate again with the answer, as they were
 *      made: the call waits for its answer, as in middleware.js. Show the gate's verdict, not the model's
 *      words.
 *   9. One message of the user opens one delegation for each tool it calls (spec 1.1): its first call
 *      opens it (judge.open), and every call of that tool until the user's next message is an execution in
 *      it (judge.execute: code only, no model). Name each execution yourself: here a count, in your system
 *      an id it already holds (the buyer's, the turn of a call), never the model's. The user's next message
 *      ends it (endDelegation): the user's file is brought up to date, and nothing is asked about it.
 *  10. A delegation for later (the gate's timing is not "immediate") opens and waits: nothing runs when it
 *      opens, and the user's next message does not end it. When it is due, your scheduler says the model
 *      is about to run it (main.trigger): that is its execution. It ends once it ran, unless it recurs.
 *
 *   const { createMain } = require("./judge-only-example");
 *   const main = createMain();
 *   let r = await main.turn({ threadId, message: { typed: "Set up the pickup for LST-2291 …" } });
 *   // r.status "waiting": show r.question.message, then pass the user's answer as the next turn
 *   r = await main.turn({ threadId, message: { typed: "yes" } });
 *   // or, from a form: answerSchema(r.question.questions) is the form (LangGraph: interrupt(payload,
 *   //   { responseSchema })); its answers come back as the user's segments, one per field, read by the gate
 *   r = await main.turn({ threadId, answers: { "value:time": true } });
 *   // r.status "executed", or "replied", "not_executed" (r.message tells the user why), "cancelled" (the
 *   //   form was declined: nothing ran, and the question stays open), "call_failed", "tool_error"
 *   // Several calls in one message: r.waiting has each one that waits, with its question, and
 *   //   r.question.message shows them all; a form's answers then go by call ({ [tool_call_id]: fields }).
 *   //   r.results has how each call ended; with several, r.status is "several". As tests/adopt/demo-agent.js reports it.
 *
 * Or from a terminal: node judge-only-example.js "Set up the pickup for LST-2291, 2pm this Saturday,
 * Hongdae station lockers."
 */

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { endDelegation, createJudge, writeQuestion, writeStop, stopText, stopFacts, messagesFor, afterCall, linesText, COMPLETE_TOOL } = require("./judge-only");
const defaultConnect = require("./connect");

function systemPrompt(file = "principles-gated.md") {
  // principles-gated.md, by default: what a model needs to know when a gate judges its calls (spec 6.2,
  //   last paragraph). principles.md: the specification's 6.2 itself, for a model with no gate. A line's
  //   "(spec …)" is for whoever reads the file, not sent to the model.
  const principles = fs.readFileSync(path.join(__dirname, file), "utf8")
    .split("\n").filter(l => l.startsWith("- ")).map(l => l.replace(/\s*\(spec [^)]*\)\s*$/, "")).join("\n");
  return "You are an assistant. You have tools; use them to carry out what the user asks.\n\n" + principles;
}

// The executing side's own decision, read from the record (spec 3.5). It does not follow the gate's
//   execution_decision: it reads what was counted. A record is ready when
//     it is a verdict made for this moment, not a result already written and not a deferred one
//     nothing is unconfirmed: no slot, no item of the user's, no line of the provider's, no value check
//     nothing confirmed prohibits it, and no route is still open (gate.kind is set for each of those)
//     it is for the tool about to be called, and it carries the arguments to send
//   call_arguments alone is not a sign of readiness: a record that still asks carries the values known
//   so far.
//   whyNotReady says which of these failed, for the executing side's own record; null when ready.
function whyNotReady(record, toolName) {
  if (!record || typeof record !== "object") return "no record was read";
  if (record.actor === "executor" || ["executed", "failed", "not_executed"].includes(record.execution_decision)) return "the record is a result, not a verdict";
  if (record.phase !== "at_trigger") return "the verdict is not one made for this moment";
  if (!record.gate) return "the record carries no verdict";
  if (record.gate.kind) return `the verdict is ${record.gate.kind}`;
  if (record.unknown_count !== 0) return "a value is not confirmed";
  if (record.unverified_checklist_count !== 0 || record.unverified_provider_count !== 0 ||
      record.unverified_value_check_count !== 0) return "a condition or a check is not confirmed";
  if (!record.tool_call || record.tool_call.name !== toolName) return "the verdict is for another tool";
  const args = record.call_arguments;
  return Boolean(args) && typeof args === "object" && !Array.isArray(args) ? null : "the record carries no arguments";
}
const readyToExecute = (record, toolName) => whyNotReady(record, toolName) === null;

// How the conversation is shown to your model is messagesFor (judge-only.js): what the gate said after a
//   call goes back as that call's result.

function createMain({ connect = defaultConnect, userId = "user", system = systemPrompt() } = {}) {
  const model = connect.MODEL_NAME ?? "model";
  const judge = createJudge({
    ask: connect.ask, measure: connect.measure, readToolDefinition: connect.readToolDefinition,
    measurements: Object.keys(connect.MEASUREMENTS ?? {}), storage: connect.store, userId, model,
    // The user's file for each tool (connect.js, users/<tool id>.md): the values they keep (spec 5.2),
    //   what they call the tool, and their conditions (spec 4.4).
    readPreSet: connect.readPreSet, readUserChecklist: connect.readUserChecklist,
    whenCase: connect.WHEN_CASE, completion: connect.COMPLETION, timeZone: connect.TIME_ZONE, now: connect.now, readActionNames: connect.readActionNames,
  });
  // Your agent's own state: each conversation, in order, with who wrote each part.
  const conversations = new Map();
  // [DELEGATION] Each conversation's user messages so far (its turn), and the delegations open in it, one
  //   for each tool: { turn, open: { [tool]: { key, turn, n, told, when, ended } } }. turn: the message that
  //   opened it. when: the gate's timing for it, which says only whether it runs now or waits to be due.
  //   ended: it ended, and was let go. Until the user's next message it is still this message's: a later
  //   call of its tool is judged in it, and does not run (one message, one delegation for each tool).
  const delegations = new Map();
  const stateOf = threadId => {
    if (!delegations.has(threadId)) delegations.set(threadId, { turn: 0, open: {} });
    return delegations.get(threadId);
  };
  // Whether a delegation ended, read from its own records (its delegation_closed record), never from the
  //   name of a verdict. The library ends one itself when its rules change (basis_changed).
  const endedByRecord = async key => ((await connect.store.list(key)) ?? []).some(x => x?.kind === "delegation_closed");
  // [COMPLETION] A delegation ends when its instruction is complete, or before that with a new instruction
  //   for its tool (replaced) or the system's stop. The gate closes one that ends once it ran; the agent says
  //   so for one that goes on (COMPLETE_TOOL), and your system for one only it knows is over (complete).
  //   Let go here, and the user's file brought up to date. reason left out: the end it already has stands.
  async function letGo(st, tool, d, reason, how) {
    const { closed, written } = await endDelegation({ judge, connect, userId }, { delegationKey: d.key, reason, how });
    if (st.open[tool]?.key === d.key) st.open[tool] = { ...st.open[tool], ended: true };
    return { tool, key: d.key, reason: closed?.reason ?? null, how: closed?.how ?? null, executions: closed?.executions ?? null, written };
  }
  const openNow = st => Object.entries(st.open).filter(([, d]) => !d.ended);
  // The user's new message. A message is not an instruction by itself: nothing open ends because of it. One
  //   whose own records say it ended is let go.
  async function newMessage(threadId) {
    const st = stateOf(threadId);
    const ended = [];
    for (const [tool, d] of openNow(st)) if (await endedByRecord(d.key)) ended.push(await letGo(st, tool, d));
    st.turn += 1;
    return ended;
  }
  // The calls each conversation waits on, each with the question it asked: { toolCall, question }.
  const waiting = new Map();

  // Your model writes the words of the question (writeQuestion). The values are not its to write: they
  //   go under its words as code wrote them.
  async function askUser(conversation, r) {
    const words = (await writeQuestion({ ask: connect.ask, say: connect.say, model }, { questions: r.questions, conversation }))
      ?? "Before this can run, please answer:";
    return { text: words, block: r.block, questions: r.questions, message: [words, ...r.block.map(l => `- ${l}`)].join("\n") };
  }

  // The latest verdict for one call under its key (tool_call.id), not the latest under the key.
  const verdictFor = async (key, id) => (key ? (await connect.store.list(key))
    .filter(x => x && "execution_decision" in x && x.tool_call?.id === id).at(-1) ?? null : null);

  // One call, through the gate: the delegation of this message for its tool opened (judge.open), if it is
  //   not open, then one execution in it judged (judge.execute), and run from its record, or not run. Its
  //   result goes into the conversation as the call's own (afterCall), and what it ended as is returned,
  //   with the call's id. Each call the model makes goes through here on its own (spec 1.1).
  //   waited: what this call waited on ({ phase: "execute", name, reply }) when it is judged again.
  async function runCall(threadId, conversation, toolCall, userChecklist, waited = null, due = false) {
    const own = { tool_call_id: toolCall.id, name: toolCall.name };
    const st = stateOf(threadId);
    const unitKey = `${threadId}:${st.turn}`;
    let delegation = st.open[toolCall.name] ?? null;
    const ended = [];
    // One whose records say it ended is let go. A call of its tool after a new message of the user is a new
    //   instruction: the one open ends (replaced), whatever its timing, and a new one opens. A run that is
    //   due opens nothing. Within the same message, one that ended stays this message's: the call is judged
    //   in it, and does not run.
    if (delegation && !delegation.ended && await endedByRecord(delegation.key)) {
      ended.push(await letGo(st, toolCall.name, delegation));
      delegation = st.open[toolCall.name];
    }
    if (delegation && !due && delegation.turn !== st.turn) {
      if (!delegation.ended) ended.push(await letGo(st, toolCall.name, delegation, "replaced"));
      delegation = null;
    }
    const withEnded = r => (ended.length ? { ...r, ended } : r);
    if (!delegation) {
      const r = await judge.open({ unitKey, conversation, toolCall, userChecklist });                // 3
      if (r.questions.length > 0) {
        const question = await askUser(conversation, r);                                       // 2
        conversation.push(afterCall(toolCall, "waiting", question.message, r.settled));
        return withEnded({ ...own, status: "waiting", phase: "open", question, notices: r.notices, toolCall, key: r.key });
      }
      // The gate could not tell what is wanted, or which tool it maps to. Its own words are shown as they
      //   are, and answered in words.
      if (r.ask && r.message) {
        conversation.push(afterCall(toolCall, "waiting", r.message));
        return withEnded({ ...own, status: "waiting", phase: "open", question: { text: r.message, block: [], message: r.message, options: r.options, questions: r.fields ?? [] }, notices: r.notices, toolCall, key: r.key });
      }
      const opening = await verdictFor(r.key, toolCall.id);
      if (!r.opened) {
        // Not opened: the user is told why, from the record this round wrote (writeStop).
        const stop = r.message ? { message: r.message, facts: null }
          : await writeStop({ ask: connect.ask, say: connect.say, model }, { record: opening, conversation });
        if (opening?.action_key) await judge.recordResult(opening, { executed: false, why: whyNotReady(opening, toolCall.name) ?? "the delegation was not opened" });   // 5
        conversation.push(afterCall(toolCall, "not_executed", stop.message));
        return withEnded({ ...own, status: "not_executed", reason: opening?.reason ?? r.reason, message: stop.message, stop: stop.facts, notices: r.notices });
      }
      // 7. Opened: the provider's notices are told now, while the user is here (spec 3.3). One that went with
      //   a question has been shown; the rest are shown now (connect.notify). With no way to show one,
      //   nothing runs. 8. The user's conditions and [Prefer] lines from this message are written for the
      //   delegation before anything runs in it. Not written, nothing runs.
      const notice = await judge.notices(opening);
      const told = notice.shown.map(d => ({ id: d.id, description: d.description, when: "with_question" }));
      const stopOpening = async (why, message) => {
        await endDelegation({ judge, connect, userId }, { delegationKey: r.key, reason: "system_stop" });
        await judge.recordResult(opening, { executed: false, why, told });
        conversation.push(afterCall(toolCall, "not_executed", message));
        return withEnded({ ...own, status: "not_executed", reason: why, message, notices: r.notices });
      };
      if (notice.toShow.length > 0) {
        if (typeof connect.notify !== "function") return stopOpening("a notice could not be shown to the user: connect.notify is not connected", "A notice could not be shown to you, so nothing was done.");
        await connect.notify(notice.toShow.map(d => d.description));
        told.push(...notice.toShow.map(d => ({ id: d.id, description: d.description, when: "delegation_opened" })));
      }
      delegation = st.open[toolCall.name] = { key: r.key, turn: st.turn, n: 0, told, when: opening.fixed?.c1_when_case ?? "immediate",
                                              completion: opening.fixed?.c4_completion ?? null };
    }
    // 10. Set up for later: nothing runs until it is due (main.trigger).
    if (delegation.when !== "immediate" && !due) {
      conversation.push(afterCall(toolCall, "scheduled"));
      return withEnded({ ...own, status: "scheduled", delegation: delegation.key, when: delegation.when });
    }

    // 9. One execution in it, named here, judged in code against what was settled when it opened.
    const name = waited?.name ?? `call-${++delegation.n}`;
    // When it is due (main.trigger) the user is not here to be asked.
    const e = await judge.execute({ delegationKey: delegation.key, execution: name, toolCall, userReachable: !due, reply: waited?.reply });
    if (e.ask) {
      // At an execution no model is called: the question is the gate's list as code wrote it, answered in a form.
      const message = ["Before this can run, please answer:", ...e.block.map(l => `- ${l}`)].join("\n");
      conversation.push(afterCall(toolCall, "waiting", message));
      return withEnded({ ...own, status: "waiting", phase: "execute", execution: name, question: { text: message, block: e.block, questions: e.questions, message }, notices: [], toolCall, key: e.key });
    }
    // 4. Nothing to ask. Read the record this execution wrote, and decide from it: the latest verdict for
    //   this call (tool_call.id) under the execution's key, never what judging returned.
    const record = await verdictFor(e.key, toolCall.id);
    const why = whyNotReady(record, toolCall.name);
    if (why !== null) {
      const message = record ? stopText(record) : "This was not carried out.";
      if (record?.action_key) await judge.recordResult(record, { executed: false, why });     // 5
      conversation.push(afterCall(toolCall, "not_executed", message));
      // The library ends one whose basis changed under it: let go by its records.
      if (!delegation.ended && await endedByRecord(delegation.key)) ended.push(await letGo(st, toolCall.name, delegation));
      return withEnded({ ...own, status: "not_executed", reason: record.reason, message, stop: stopFacts(record), delegation: delegation.key, execution: name });
    }
    const told = delegation.told ?? [];
    const args = record.call_arguments;
    let result;
    // A call that fails is reported, not retried: whether the tool did anything is for you to find out
    //   from the tool's side.
    try { result = await connect.callTool(toolCall.name, args); }
    catch (err) {
      const error = String(err?.message ?? err);
      await judge.recordResult(record, { ok: false, error, told });                            // 5
      conversation.push(afterCall(toolCall, "failed", error));
      return withEnded({ ...own, status: "call_failed", callError: error });
    }
    if (result && typeof result === "object" && (result.isError === true || result.inputRequired)) {
      const error = result.inputRequired ? "the tool asked for more input instead of completing"
        : ((result.content ?? []).map(c => c?.text ?? "").join(" ").trim() || "the tool reported an error");
      await judge.recordResult(record, { ok: false, error, told });
      conversation.push(afterCall(toolCall, "failed", error));
      return withEnded({ ...own, status: "tool_error", callError: error });
    }
    await judge.recordResult(record, { ok: true, told });                                      // 5
    conversation.push(afterCall(toolCall, "executed"));
    // An instruction that ends once it ran is complete now: the gate closed it.
    if (!delegation.ended && await endedByRecord(delegation.key)) ended.push(await letGo(st, toolCall.name, delegation));
    return withEnded({ ...own, status: "executed", executedWith: args, told, delegation: delegation.key, execution: name });
  }

  // [COMPLETION] The agent says an instruction is finished (COMPLETE_TOOL): its delegation ends, complete,
  //   known from the agent's judgment or the user's words. Nothing runs, and it is not judged.
  async function completeCall(threadId, conversation, call) {
    const own = { tool_call_id: call.id, name: call.name };
    const st = stateOf(threadId);
    const tool = call.arguments?.tool;
    const d = typeof tool === "string" && st.open[tool] && !st.open[tool].ended ? st.open[tool] : null;
    if (!d) {
      conversation.push(afterCall(call, "not_executed", "Nothing is open for that tool."));
      return { ...own, status: "not_executed", reason: "no instruction is open for that tool" };
    }
    const ended = [await letGo(st, tool, d, "completed", call.arguments?.how === "user" ? "user" : "agent")];
    conversation.push(afterCall(call, "completed"));
    return { ...own, status: "completed", tool, ended };
  }
  // [COMPLETION] Your system says an instruction is finished, where only it knows (the call ended):
  //   complete({ delegationKey }). → what ended, or null when nothing open has that key.
  async function complete({ delegationKey, how = "system" }) {
    for (const st of delegations.values()) {
      for (const [tool, d] of openNow(st)) if (d.key === delegationKey) return letGo(st, tool, d, "completed", how);
    }
    if (await endedByRecord(delegationKey)) return null;
    const { closed, written } = await endDelegation({ judge, connect, userId }, { delegationKey, reason: "completed", how });
    return { key: delegationKey, reason: closed?.reason ?? null, how: closed?.how ?? null, executions: closed?.executions ?? null, written };
  }

  // The answers for each waiting call (spec 6.3: an answer is for the question shown). From a form: with
  //   one call waiting, its fields as they are; with several, { [tool_call_id]: fields }. A call given no
  //   answer has none (declined).
  function answersByCall(pending, answers) {
    const ids = pending.map(p => p.toolCall.id);
    const keyed = answers !== null && typeof answers === "object" && !Array.isArray(answers)
      && Object.keys(answers).length > 0 && Object.keys(answers).every(k => ids.includes(k));
    if (keyed) return answers;
    if (pending.length > 1) throw new Error("several calls are waiting: give the answers by tool call id, { [tool_call_id]: answers }");
    return { [ids[0]]: answers };
  }

  // One message from the user: the first of a conversation, or the answer to what waits. The same
  //   threadId for every turn of one conversation.
  //   answers: instead of a message, the answers to the questions asked, from a form built with
  //   answerSchema (LangGraph: interrupt(payload, { responseSchema }), then Command({ resume }); MCP
  //   elicitation's { action, content }). Each field becomes the user's segment (labelInput({ form })),
  //   read by the gate itself.
  async function turn({ threadId, message, answers, userChecklist }) {
    const conversation = conversations.get(threadId) ?? [];
    conversations.set(threadId, conversation);
    const pending = waiting.get(threadId) ?? [];
    let results, endedNow = null;
    if (pending.length > 0) {
      // 8. The answer to what waits. Each waiting call goes to the gate again with it, as it was made; the
      //   model is not asked first (the call waits for its answer, as in middleware.js). Words typed are
      //   one message, read by the gate question by question for each call (all were shown). A call whose
      //   form was declined or cancelled ends: nothing runs, and the question stays open for a next call.
      const byCall = answers !== undefined ? answersByCall(pending, answers) : null;
      if (!byCall) conversation.push(...connect.labelInput(message));                          // 1
      waiting.delete(threadId);
      results = [];
      for (const p of pending) {
        // At an execution no model reads the user's words: its question is answered in a form.
        if (p.phase === "execute" && !byCall) {
          const why = "the question at an execution is answered in a form; words typed are not read there";
          const waitedOn = await verdictFor(p.key, p.toolCall.id);
          if (waitedOn?.action_key) await judge.recordResult(waitedOn, { executed: false, why });
          conversation.push(afterCall(p.toolCall, "not_answered", p.question.message));
          results.push({ tool_call_id: p.toolCall.id, name: p.toolCall.name, status: "cancelled", reason: waitedOn?.reason ?? null, why });
          continue;
        }
        if (byCall) {
          const given = byCall[p.toolCall.id] ?? { action: "decline" };
          const fields = connect.labelInput({ form: given });
          if (fields.length === 0) {
            // Not answered: the call ends without running. That is the executing side's decision, recorded
            //   as its own (spec 6.4), on the verdict that waited for the answer.
            const waited = await verdictFor(p.key, p.toolCall.id);
            const why = `the user did not answer the question (${typeof given?.action === "string" ? given.action : "no answer"})`;
            if (waited?.action_key) await judge.recordResult(waited, { executed: false, why });          // 5
            conversation.push(afterCall(p.toolCall, "not_answered", p.question.message));
            results.push({ tool_call_id: p.toolCall.id, name: p.toolCall.name, status: "cancelled", reason: waited?.reason ?? null, why });
            continue;
          }
          conversation.push(...fields);
        }
        const form = byCall?.[p.toolCall.id];
        const content = form && typeof form === "object" && typeof form.action === "string" ? form.content : form;
        results.push(await runCall(threadId, conversation, p.toolCall, userChecklist,
          p.phase === "execute" ? { name: p.execution, reply: content } : null));
      }
    } else {
      if (answers !== undefined) throw new Error("nothing is waiting for answers in this conversation");
      endedNow = await newMessage(threadId);
      conversation.push(...connect.labelInput(message));                                        // 1
      const listed = await connect.listTools();
      // The agent may say an instruction is finished (COMPLETE_TOOL): always offered, so the tools do not
      //   change from call to call.
      const tools = [...judge.toolsForModel(listed), COMPLETE_TOOL];                         // 6
      // The system prompt and the tools stay the same from call to call, and what the model was shown is
      //   never changed or taken out: a provider binds a model's reasoning to everything sent before it.
      const out = await connect.chat({ system, tools, messages: messagesFor(conversation) });
      // Every call the model made, in order. A call without an id is given one, once: the verdict is tied
      //   to the call by it (tool_call.id in the record), and it stays with the call while it waits.
      const calls = (Array.isArray(out?.toolCalls) ? out.toolCalls : out?.toolCall ? [out.toolCall] : [])
        .filter(c => c && typeof c.name === "string")
        .map(c => ({ name: c.name, arguments: c.arguments ?? null, id: c.id ?? `call_${randomUUID()}` }));
      if (calls.length === 0) {
        const text = typeof out?.text === "string" ? out.text : "";
        if (text) conversation.push({ trust: "assistant", text });
        return { status: "replied", reply: text, results: [], ...(endedNow?.length ? { ended: endedNow } : {}) };
      }
      results = [];
      for (const c of calls) {
        results.push(c.name === COMPLETE_TOOL.name ? await completeCall(threadId, conversation, c)
          : await runCall(threadId, conversation, c, userChecklist));
      }
    }

    // What waits now, and how each call ended. With one call, its own result, as before; with several,
    //   status "several" and each in results. Every waiting question is shown (r.question.message).
    // [DELEGATION LINES] The result of each call in a delegation that is still open carries its lines, from
    //   the record that opened it: the model making values in it sees them, and they stay in the conversation.
    for (const x of results) {
      const d = stateOf(threadId).open[x.name];
      const seg = [...conversation].reverse().find(sg => sg.after_call?.id === x.tool_call_id);
      if (d && !d.ended && seg) seg.after_call.lines = linesText([{ tool: x.name, lines: await judge.lines(d.key) }]) || undefined;
    }
    const waits = results.filter(x => x.status === "waiting");
    const shown = results.map(({ toolCall, key, phase, ...x }) => x);
    endedNow = [...(endedNow ?? []), ...results.flatMap(x => x.ended ?? [])];
    if (waits.length > 0) {
      waiting.set(threadId, waits.map(x => ({ toolCall: x.toolCall, question: x.question, key: x.key, phase: x.phase, execution: x.execution })));
      const one = waits.length === 1 ? waits[0] : null;
      return { status: "waiting",
               question: one ? one.question : { message: waits.map(x => x.question.message).join("\n\n"), calls: waits.map(x => x.tool_call_id) },
               waiting: waits.map(x => ({ tool_call_id: x.tool_call_id, name: x.name, question: x.question, notices: x.notices })),
               notices: [...new Set(waits.flatMap(x => x.notices ?? []))], results: shown, ...(endedNow?.length ? { ended: endedNow } : {}) };
    }
    if (shown.length === 1) return { ...shown[0], results: shown, ...(endedNow?.length ? { ended: endedNow } : {}) };
    return { status: "several", results: shown, ...(endedNow?.length ? { ended: endedNow } : {}) };
  }

  // 10. The scheduler's word that a delegation set up for later is due: one execution in it, judged in code
  //   (no model), the user not here. It is found by its key in the records, not in this conversation's
  //   memory: your scheduler may run in another process. toolCall: the call the model makes now; left out,
  //   a call with no arguments, so what runs is what was settled when it opened. execution: your
  //   scheduler's own name for this run (an id it holds), never the model's.
  async function trigger({ delegationKey, toolCall, execution }) {
    const recs = (await connect.store.list(delegationKey)) ?? [];
    const opening = recs.filter(r => r?.delegation === true && r.execution_decision === "deferred").at(-1) ?? null;
    if (!opening) throw new Error(`no delegation was opened under ${delegationKey}`);
    const name = opening.tool_call?.name;
    // The conversation it was opened in, where this process holds it; otherwise one of the run's own.
    let threadId = null;
    for (const [t, st] of delegations) if (st.open[name]?.key === delegationKey) threadId = t;
    const held = threadId !== null;
    threadId ??= `due:${delegationKey}`;
    const st = stateOf(threadId);
    const d = st.open[name] ?? (st.open[name] = { key: delegationKey, turn: st.turn, n: 0, when: opening.fixed?.c1_when_case ?? "immediate",
      completion: opening.fixed?.c4_completion ?? null,
      told: (opening.disclosures ?? []).map(x => ({ id: x.id, description: x.description, when: "delegation_opened" })) });
    if (d.when === "immediate") throw new Error(`${delegationKey} is not set up for later`);
    const conversation = conversations.get(threadId) ?? [];
    const call = toolCall ?? { name, arguments: {}, id: `call_${randomUUID()}` };
    const runName = execution ?? (held ? null : `due-${new Date().toISOString()}`);
    const result = await runCall(threadId, conversation, call, undefined, runName ? { name: runName } : null, true);
    // One done once was closed by the gate when its call was made (runCall let it go). One done once, set
    //   up for a time that has come and gone without its call made, is over: the system stops it. A
    //   condition that did not hold yet does not use it up, and one that goes on waits for its next time.
    if (st.open[name]?.key === delegationKey && !st.open[name].ended && d.when === "scheduled" && (d.completion ?? opening.fixed?.c4_completion) === "once"
        && result.status === "not_executed") {
      return { ...result, ended: [...(result.ended ?? []), await letGo(st, name, d, "system_stop")] };
    }
    if (!held && st.open[name]?.key === delegationKey) delete st.open[name];
    return result;
  }

  return { turn, trigger, complete };
}

module.exports = { createMain, readyToExecute, whyNotReady, systemPrompt };

if (require.main === module) {
  const readline = require("readline");
  (async () => {
    const typed = process.argv.slice(2).join(" ");
    if (!typed) { console.error('usage: node judge-only-example.js "<what the user typed>"'); process.exit(2); }
    const main = createMain();
    const threadId = `cli-${Date.now()}`;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let r = await main.turn({ threadId, message: { typed } });
    while (r.status === "waiting") {
      console.log("\n" + r.question.message);
      const line = await new Promise(res => rl.question("\n> ", res));
      r = await main.turn({ threadId, message: { typed: line } });
    }
    rl.close();
    if (r.reply) console.log(`\n${r.reply}`);
    if (r.message) console.log(`\n${r.message}`);
    // A run that executed has shown its notices already, with a question or before the call (connect.notify).
    if (r.status !== "executed") for (const n of r.notices ?? []) console.log(`Note: ${n}`);
    console.log(`\n${r.status}`, r.executedWith ? JSON.stringify(r.executedWith) : (r.reason ?? r.callError ?? ""));
  })().catch(e => { console.error(e.message); process.exit(1); });
}
