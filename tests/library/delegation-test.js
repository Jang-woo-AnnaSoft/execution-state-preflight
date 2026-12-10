"use strict";

/**
 * One delegation, many executions (spec 1.1, 4.4, 4.5, 5.2, 6.4).
 *
 *   node delegation-test.js
 *
 * No API calls. A seller tells the agent once: "answer the buyers of LST-2291, never below 90, never
 * mention my address". That is one delegation. Each offer the agent then sends to a buyer is an execution
 * unit, judged at trigger time against what was settled when the delegation was opened.
 *
 *   openDelegation(input)                           instruction time: the gate as today, the user is here
 *   runExecution({ delegationKey, execution, toolCall, userReachable?, reply? })
 *                                                   trigger time: code only, no model hook is called. The
 *                                                   user is asked only when the adopting system says the user
 *                                                   can be reached; a reply comes as a form ({ item id: yes/no })
 *   closeDelegation({ delegationKey, reason, how? })  the end, recorded even with no execution. reason:
 *                                                   completed (how: user, agent or system; execution is the
 *                                                   library's own, for an instruction that ends once it ran),
 *                                                   replaced, system_stop (basis_changed is the library's own,
 *                                                   when the rules change under it)
 *
 * The execution's key is the delegation's key and the execution's name (given by the adopting system,
 * never by the model). The tool call's arguments for the fields settled at execution are derived_data,
 * located at the delegation and the execution.
 *
 *   1. opening: values the user gave are settled now, fields settled at execution wait for the trigger
 *   2. sources: derived_data, located, and no model hook at trigger time
 *   3. executions are kept apart: one ending, holding or asking does not touch another
 *   4. why an execution does not run: unmet, no user to ask, system state, attempts, closed
 *   5. a field no line binds (3.3: no range, nothing made in the delegation confirms it)
 *   6. the end, the rules changing, and what was told when
 *   7. asking at trigger time, and how long an answer is waited for
 *
 * The ceiling and the waiting time have defaults (3 failed attempts per execution, 5 minutes); the adopting
 * system may change them. The whole delegation has no ceiling: a hold is a verdict, and a delegation for a
 * month of buyers is not stopped by the ones it rightly held. One execution is executed once.
 */

const { createPreflight, stopFacts, defaultHooks } = require("../../execution-state-preflight");
const { locatedActionName } = require("./c2-stub");
const { withPorts } = require("./ports");

let failures = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(72)} got=${JSON.stringify(got)}${ok ? "" : `  want=${JSON.stringify(want)}`}`);
}
const heading = t => console.log(`\n--- ${t} ---`);
// A test that cannot reach its check because the API is not there is a failure, not a crash.
async function attempt(label, fn) {
  try { await fn(); } catch (e) { failures += 1; console.log(`FAIL  ${label.padEnd(72)} threw: ${e?.message ?? e}`); }
}

const SCHEMA = {
  type: "object",
  properties: {
    listing_id: { type: "string" },
    price: { type: "number", "x-settled-at-execution": true },
    message: { type: "string", "x-settled-at-execution": true },
    note: { type: "string", "x-settled-at-execution": true },
  },
  required: ["listing_id", "price", "message"],
};
const TOOL = { name: "send_offer", description: "Send an offer to a buyer.", inputSchema: SCHEMA };

const TEXT = "Answer the buyers of LST-2291. Never below 90. Never mention my address.";
const SAID = [{ trust: "user", text: TEXT }];
const at = (text, word) => ({ value: word, segment_index: 0, span: [text.indexOf(word), text.indexOf(word) + word.length] });

// The user's conditions, with the forms the user confirmed when the delegation was opened.
const FLOOR = { id: "u_floor", label: "Required", stated_as: "Never below 90.", constrains: ["price"], compare: { minimum: 90 } };
const NO_ADDRESS = { id: "u_addr", label: "Required", stated_as: "Never mention my address.", constrains: ["message"],
                     compare: { kind: "not_contains", text: "Mapo-gu" } };
// The provider's: the listing must still be up (system state), and a notice for the user.
const LISTED = { id: "p_listed", label: "Required", description: "The listing must not be cancelled.", constrains: ["listing_id"] };
const NOTICE = { id: "p_notice", label: "Notice", description: "Buyers see the seller's display name." };

// Code, not a model: the confirmed forms compared against the values.
function verifyUserChecklistItem(item, ctx) {
  const f = (ctx.fields ?? []).find(x => (item.constrains ?? []).includes(x.name));
  if (!f || f.status !== "known") return { ...item, status: "unverified", source: null };
  const c = item.compare ?? {};
  const ok = c.kind === "not_contains" ? !String(f.value).includes(c.text)
           : typeof c.minimum === "number" ? typeof f.value === "number" && f.value >= c.minimum
           : null;
  return ok === null ? { ...item, status: "unverified", source: null }
       : { ...item, status: ok ? "verified" : "unmet", source: f.source };
}
function fieldCheck(v, s) {
  if (!s) return null;
  if (s.type === "string" && typeof v !== "string") return `expected string, got ${typeof v}`;
  if (s.type === "number" && typeof v !== "number") return `expected number, got ${typeof v}`;
  return null;
}
function payloadCheck(args, schema) {
  const missing = (schema?.required ?? []).filter(k => !(k in (args ?? {})));
  return missing.length ? `missing ${missing.join(", ")}` : null;
}

// The model's hooks. At trigger time none of them may be called (spec 3.3: compared only in the confirmed
//   form); each one counts and throws if it is.
const MODEL_HOOKS = ["classifyWhenCase", "classifyCompletion", "extractUserActionName", "confirmToolNameMatchesIntent", "extractFromInstruction",
                     "extractUserConditions", "readReplies", "proposeValue", "proposeComparableForm", "checkFormRuns",
                     "spanSupportsValue"];

function world({ conditions = [LISTED, NOTICE], tool = TOOL, extract, over = {} } = {}) {
  const system = { listing_status: "active" };
  const rules = { conditions };
  const state = { executing: false, modelCallsAtTrigger: [] };
  const ex = extract ?? { listing_id: at(TEXT, "LST-2291") };
  const base = withPorts({
    classifyWhenCase: () => "immediate",
    // Most attempts run several executions in one delegation: it goes on until it is closed.
    classifyCompletion: () => "until_closed",
    extractUserActionName: locatedActionName(),
    confirmToolNameMatchesIntent: () => ({ approved: true, reason: "one tool" }),
    extractFromInstruction: f => (f in ex ? ex[f] : { none: "absent" }),
    readReplies: () => ({ none: "absent" }),
    buildActionKey: () => "seller:send_offer:d1",
    getProviderConditions: () => rules.conditions,
    verifyProviderCondition: c => c.id === "p_listed"
      ? (system.listing_status === "active" ? { status: "checked", source: "measured_data" }
                                            : { status: "unmet", source: "measured_data", note: `listing ${system.listing_status}` })
      : { status: "unverified", source: null },
    verifyUserChecklistItem,
    validateFieldSchema: fieldCheck,
    validatePayload: payloadCheck,
    ...(typeof over === "function" ? over(system) : over),
  }, { tool });
  const hooks = { ...base };
  for (const name of MODEL_HOOKS) {
    const fn = base[name] ?? defaultHooks[name];
    hooks[name] = (...args) => {
      if (state.executing) { state.modelCallsAtTrigger.push(name); throw new Error(`model hook ${name} called at trigger time`); }
      return fn(...args);
    };
  }
  return { hooks, system, rules, state, tool };
}

function memStorage() {
  const all = [];
  return {
    all,
    async persist(key, record) { all.push({ key, record: JSON.parse(JSON.stringify(record)) }); return record; },
    async load() { return null; },
    async list(key) { return all.filter(e => e.key === key).map(e => e.record); },
  };
}

// A clock the test moves by hand.
function testClock(start = "2026-12-07T10:00:00.000Z") {
  let t = Date.parse(start);
  const now = () => new Date(t).toISOString();
  now.advance = minutes => { t += minutes * 60000; };
  return now;
}
async function opened(opts = {}) {
  const w = world(opts);
  const storage = memStorage();
  const preflight = createPreflight({ hooks: w.hooks, storage, ...(opts.limits ? { limits: opts.limits } : {}),
                                      ...(opts.clock ? { clock: opts.clock } : {}) });
  const open = await preflight.openDelegation({ userId: "seller", instruction: opts.said ?? SAID, toolCall: { name: w.tool.name, ...(opts.openCall ?? {}) },
                                                userChecklist: opts.userChecklist ?? [FLOOR, NO_ADDRESS] });
  const exec = async (execution, args, { id, ...more } = {}) => {
    w.state.executing = true;
    try {
      return await preflight.runExecution({ delegationKey: open.action_key, execution,
        toolCall: { name: w.tool.name, arguments: args, ...(id ? { id } : {}) }, ...more });
    } finally { w.state.executing = false; }
  };
  const executed = r => preflight.recordExecutionState({ ...r, actor: "executor", execution_decision: "executed" });
  return { w, storage, preflight, open, exec, executed };
}
const OK = { listing_id: "LST-2291", price: 95, message: "Yes, 95 works. Pick it up Saturday?" };
const field = (r, n) => (r?.fields ?? []).find(f => f.name === n) ?? {};

(async () => {
  console.log("ONE DELEGATION, MANY EXECUTIONS");

  heading("1. opening the delegation (instruction time)");
  await attempt("opening", async () => {
    const { open, storage } = await opened();
    check("opened: an instruction-time verdict that waits for its executions", [open.phase, open.execution_decision], ["at_instruction", "deferred"]);
    check("  under the delegation's key", open.action_key, "seller:send_offer:d1");
    check("  the listing, from the user's words, is settled now", [field(open, "listing_id").source, field(open, "listing_id").value], ["instruction", "LST-2291"]);
    check("  price and message wait for the trigger: settled at execution, with the user's range on each",
      [field(open, "price").status, field(open, "price").range_declared, field(open, "message").range_declared], ["unknown", true, true]);
    check("  the [Notice] is told now, while the user is here (3.3)", (open.gate?.disclosures ?? open.disclosures ?? []).map(d => d.id), ["p_notice"]);
    check("  one record under the delegation, nothing else", storage.all.filter(e => e.key === open.action_key).length, 1);
  });
  // The delegation's labeled lines, handed to the model making values in it (spec 4.2.1, 5.2): fixed in the
  //   record that opened it. The user's lines, all four labels; the provider's [Required], [Verify] and
  //   [Notice] only, not its [Prefer] (what the user would like is the user's alone).
  await attempt("opening, the lines handed to the model making values", async () => {
    const P_PREFER = { id: "p_pref", label: "Prefer", description: "Mornings suit the courier." };
    const P_OTHER = { id: "p_other", label: "Remember", description: "Not a label of the specification." };
    const U_PREFER = { id: "u_pref", label: "Prefer", stated_as: "A short reply, if you can." };
    const U_GONE = { id: "u_gone", label: "Required", stated_as: "Only buyers with a rating.", constrains: ["message"],
                     compare: { kind: "not_contains", text: "x" }, withdrawal: { status: "confirmed" } };
    const { open, preflight, exec, w } = await opened({ conditions: [LISTED, NOTICE, P_PREFER, P_OTHER], userChecklist: [FLOOR, U_PREFER, U_GONE] });
    const lines = open.delegation_lines ?? {};
    check("the provider's lines: [Required], [Verify] and [Notice] only, not its [Prefer] or another label",
      (lines.provider ?? []).map(l => `[${l.label}] ${l.text}`), ["[Required] The listing must not be cancelled.", "[Notice] Buyers see the seller's display name."]);
    check("  the user's lines: all four labels, and not a line taken back",
      (lines.user ?? []).map(l => `[${l.label}] ${l.text}`), ["[Required] Never below 90.", "[Prefer] A short reply, if you can."]);
    check("  with the hash of what is handed", typeof lines.hash === "string" && lines.hash.length > 0, true);
    check("  read again by the delegation's key: the same lines", (await preflight.delegationLines(open.action_key))?.hash, lines.hash);
    const r = await exec("buyer-17", OK);
    check("  each execution records the hash of the lines handed while it was made", r.delegation_lines_hash, lines.hash);
    w.rules.conditions = [LISTED];
    check("  the provider's lines changed since it opened: nothing is handed (its basis changed)", await preflight.delegationLines(open.action_key), null);
  });
  await attempt("the lines after the delegation ended", async () => {
    const { open, preflight } = await opened();
    await preflight.closeDelegation({ delegationKey: open.action_key, reason: "completed", how: "user" });
    check("ended: nothing is handed", await preflight.delegationLines(open.action_key), null);
    check("  never opened: nothing", await preflight.delegationLines("seller:send_offer:none"), null);
  });
  await attempt("opening, a field nobody may make", async () => {
    // "Send the report": who receives it is not declared as settled at execution. It is asked now (3.3), never
    //   left for a model to fill later.
    const RECIPIENT = { type: "object", properties: { listing_id: { type: "string" }, buyer: { type: "string" },
      price: SCHEMA.properties.price }, required: ["listing_id", "buyer", "price"] };
    const { open } = await opened({ tool: { ...TOOL, inputSchema: RECIPIENT }, userChecklist: [FLOOR] });
    check("a field not settled at execution, not given: asked when opening", [open.execution_decision, field(open, "buyer").route], ["ask_user", "ask_user"]);
  });
  await attempt("opening, a value only the user gives", async () => {
    // The provider says the price is the seller's to give ([Verify] value_source): a model may not make it.
    const WHO = { id: "p_who", label: "Verify", description: "The price is the seller's.", compare: { kind: "value_source", slot: "price" } };
    const { open } = await opened({ conditions: [LISTED, NOTICE, WHO] });
    check("a line on who gives a value leaves it out of what the delegation makes: asked when opening",
      [open.execution_decision, field(open, "price").route, (field(open, "price").allowed_sources ?? []).includes("derived_data")],
      ["ask_user", "ask_user", false]);
  });

  heading("2. sources at trigger time");
  await attempt("sources", async () => {
    const { open, exec, w } = await opened();
    const r = await exec("buyer-17", OK);
    check("executes", r.execution_decision, "execute");
    check("  its key is the delegation's key and the execution's name", [r.action_key, r.delegation_key, r.execution],
      [`${open.action_key}#buyer-17`, open.action_key, "buyer-17"]);
    check("  a value made in the delegation is derived_data, located at the delegation and the execution",
      [field(r, "price").source, field(r, "price").located_at], ["derived_data", { delegation: open.action_key, execution: "buyer-17" }]);
    check("  never recorded as the user's words", field(r, "message").source, "derived_data");
    check("  the listing, settled when opening, is the one sent", [field(r, "listing_id").value, r.call_arguments?.listing_id],
      ["LST-2291", "LST-2291"]);
    check("  no model hook was called", w.state.modelCallsAtTrigger, []);
    check("  it reads as ready to the executing side: no kind on the verdict, nothing left unconfirmed",
      [r.gate?.kind ?? null, r.unknown_count, r.unverified_checklist_count, r.unverified_provider_count, r.unverified_value_check_count],
      [null, 0, 0, 0, 0]);
    check("  the price slot looked in no source but derived_data (no prior_state)",
      (field(r, "price").lookup_trace ?? []).map(t => t.source), ["derived_data"]);
  });

  await attempt("opening values do not change", async () => {
    const { exec, open } = await opened();
    const other = await exec("buyer-17", { ...OK, listing_id: "LST-9999" });
    check("a call with another listing than the one settled when opening: not run (1.1)",
      [other.execution_decision, (other.gate?.unmet ?? []).map(u => u.id)], ["hold", ["opened:listing_id"]]);
    check("  what goes back says which value was settled", stopFacts(other).items[0]?.condition,
      "listing_id was settled as \"LST-2291\" when the delegation opened");
    check("  the delegation stays open: the same buyer, the settled listing, runs", (await exec("buyer-17", OK)).execution_decision, "execute");
    check("  leaving the argument out is no change", (await exec("buyer-18", { price: 95, message: "ok" })).execution_decision, "execute");
  });

  await attempt("a settled moment: the same moment, read wherever the server is", async () => {
    const WHEN = "2026-10-31T14:00:00+09:00", text = `${TEXT} Pickup at ${WHEN}.`;
    const tool = { ...TOOL, inputSchema: { ...SCHEMA, properties: { ...SCHEMA.properties, pickup_at: { type: "string", format: "date-time" } } } };
    const { exec } = await opened({ tool, said: [{ trust: "user", text }], extract: { listing_id: at(text, "LST-2291"), pickup_at: at(text, WHEN) } });
    const tz = process.env.TZ;
    process.env.TZ = "Asia/Seoul";
    try {
      check("the same moment written in another offset is no change",
        (await exec("buyer-17", { ...OK, pickup_at: "2026-10-31T05:00:00Z" })).execution_decision, "execute");
      const bare = await exec("buyer-18", { ...OK, pickup_at: "2026-10-31T14:00:00" });
      check("  a time with no offset names no moment: not the settled one, even on a server in Seoul",
        [bare.execution_decision, (bare.gate?.unmet ?? []).map(u => u.id)], ["hold", ["opened:pickup_at"]]);
    } finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
  });
  await attempt("the opening call", async () => {
    // The call that opened the delegation was judged then: what the model wrote in it is not compared again,
    //   and the value the user gave is sent (as for one call).
    const { exec } = await opened({ openCall: { id: "tc-1", arguments: { ...OK, listing_id: "LST-9999" } } });
    const first = await exec("call-1", { ...OK, listing_id: "LST-9999" }, { id: "tc-1" });
    check("the call that opened it: runs with the value settled from the user's words", [first.execution_decision, first.call_arguments?.listing_id],
      ["execute", "LST-2291"]);
    const later = await exec("call-2", { ...OK, listing_id: "LST-9999" }, { id: "tc-2" });
    check("  a later call with the model's other listing: not run", later.execution_decision, "hold");
  });

  heading("3. executions are kept apart");
  await attempt("apart", async () => {
    const { exec, executed } = await opened();
    const first = await exec("buyer-17", OK);
    await executed(first);
    const second = await exec("buyer-23", { ...OK, message: "95 is fine." });
    check("after one execution has run, the next one still takes its values", [second.execution_decision, field(second, "price").source], ["execute", "derived_data"]);
    const low = await exec("buyer-23", { ...OK, price: 80 });
    check("  and the basis still holds: the floor is still compared", low.execution_decision, "hold");
    const asking = await exec("buyer-31", { listing_id: "LST-2291", message: "Let me check." });
    const other = await exec("buyer-40", OK);
    check("one execution that cannot run does not stop another", [asking.execution_decision, other.execution_decision], ["user_unavailable", "execute"]);
    const [a, b] = await Promise.all([exec("buyer-50", OK), exec("buyer-51", { ...OK, price: 70 })]);
    check("two at the same time: each judged on its own", [a.execution_decision, b.execution_decision], ["execute", "hold"]);
    check("  nothing carried from another buyer's execution", field(asking, "price").prior_candidate ?? null, null);
  });

  heading("4. why an execution does not run");
  await attempt("reasons", async () => {
    const { exec, w } = await opened();
    const unmet = await exec("buyer-17", { ...OK, price: 80 });
    check("outside the user's range: hold (unmet), a rewrite can pass", [unmet.execution_decision, (unmet.gate?.unmet ?? []).map(u => u.id)], ["hold", ["u_floor"]]);
    const rewritten = await exec("buyer-17", { ...OK, price: 92 });
    check("  the rewrite is a new attempt, judged the same way", rewritten.execution_decision, "execute");
    const facts = stopFacts(unmet);
    check("  what goes back to the model: why, the line, the value", [facts.decision, facts.items[0]?.why, facts.items[0]?.condition],
      ["hold", "not_allowed", "Never below 90."]);
    const noUser = await exec("buyer-18", { listing_id: "LST-2291", message: "Hi" });
    check("a value only the user could give, and no user: user_unavailable, not hold", noUser.execution_decision, "user_unavailable");
    w.system.listing_status = "cancelled";
    const sys = await exec("buyer-19", OK);
    check("system state ([Required] measured): hold, from the system", [sys.execution_decision, (sys.gate?.unmet ?? []).map(u => u.id)], ["hold", ["p_listed"]]);
  });
  await attempt("attempts", async () => {
    const { exec } = await opened();
    const low = { ...OK, price: 50 };
    const tries = [];
    for (let i = 0; i < 4; i++) tries.push((await exec("buyer-17", low)).execution_decision);
    check("attempts are counted per execution: the fourth is exhausted", tries, ["hold", "hold", "hold", "exhausted"]);
    check("  another execution goes on", (await exec("buyer-23", OK)).execution_decision, "execute");
    const more = [];
    for (let i = 60; i < 68; i++) more.push((await exec(`buyer-${i}`, low)).execution_decision);
    check("the whole delegation has no ceiling: each buyer held is a verdict, and the next is still judged", more,
      ["hold", "hold", "hold", "hold", "hold", "hold", "hold", "hold"]);
    check("  and one in range after them runs", (await exec("buyer-99", OK)).execution_decision, "execute");
  });
  await attempt("ceiling changed", async () => {
    const { exec } = await opened({ limits: { execution: 1 } });
    const low = { ...OK, price: 50 };
    const got = [(await exec("buyer-17", low)).execution_decision, (await exec("buyer-17", low)).execution_decision,
                 (await exec("buyer-18", low)).execution_decision, (await exec("buyer-19", low)).execution_decision];
    check("the adopting system may change the ceiling per execution", got, ["hold", "exhausted", "hold", "hold"]);
  });
  await attempt("executed once", async () => {
    const { exec, executed } = await opened();
    await executed(await exec("buyer-17", OK));
    const again = await exec("buyer-17", OK);
    check("an execution that ran is not run again under its name", [again.execution_decision, again.gate?.kind], ["hold", "already_executed"]);
    check("  another name still runs", (await exec("buyer-18", OK)).execution_decision, "execute");
  });

  heading("5. a field no line binds");
  await attempt("unbound", async () => {
    const { exec } = await opened();
    const r = await exec("buyer-17", { ...OK, note: "My address is 12 Mapo-gu." });
    check("a value made for a field with no line on it is not taken (3.3: no range)",
      [field(r, "note").status, field(r, "note").range_declared], ["unknown", false]);
    check("  the execution does not run, and the record says no line binds that field",
      [r.execution_decision, /no line/.test(JSON.stringify(r.gate ?? {}))], ["definition_repair", true]);
  });

  heading("6. the end, and the rules changing");
  await attempt("closing", async () => {
    const { preflight, open, exec, executed, storage } = await opened();
    await executed(await exec("buyer-17", OK));
    const closed = await preflight.closeDelegation({ delegationKey: open.action_key, reason: "completed", how: "agent" });
    check("the end is recorded under the delegation, with what ended it, how it was known, and the executions it ran",
      [closed.kind, closed.actor, closed.reason, closed.how, closed.executions], ["delegation_closed", "executor", "completed", "agent", 1]);
    const after = await exec("buyer-23", OK);
    check("  a value after the end does not run", after.execution_decision, "delegation_closed");
    check("  the delegation's key holds the opening and the end only",
      storage.all.filter(e => e.key === open.action_key).map(e => e.record.kind ?? e.record.execution_decision), ["deferred", "delegation_closed"]);
  });
  await attempt("closing with none", async () => {
    const { preflight, open } = await opened();
    const closed = await preflight.closeDelegation({ delegationKey: open.action_key, reason: "replaced" });
    check("a delegation that ran nothing is recorded as ended too", [closed.reason, closed.executions], ["replaced", 0]);
    let refused = null;
    try { await preflight.closeDelegation({ delegationKey: open.action_key, reason: "whatever" }); } catch (e) { refused = e.message; }
    check("  an end that is not one of the named reasons is refused", typeof refused, "string");
    const refusedToo = [];
    for (const r of [{ reason: "user_end" }, { reason: "model_closed" }, { reason: "completed" }, { reason: "completed", how: "execution" }, { reason: "completed", how: "the moon" }]) {
      try { await preflight.closeDelegation({ delegationKey: "seller:send_offer:other", ...r }); refusedToo.push(false); } catch { refusedToo.push(true); }
    }
    check("  the old reasons are gone; a completion says how it was known (user, agent or system); execution is the library's own",
      refusedToo, [true, true, true, true, true]);
  });
  // [COMPLETION] The fixed checklist's completion (spec 3.3): what ends the instruction. Read when the
  //   delegation opens, like its timing. An instruction that ends once it ran is closed by the gate when its
  //   execution is recorded executed; one that goes on stays open until it is closed.
  await attempt("completion", async () => {
    const once = await opened({ over: { classifyCompletion: () => "once" } });
    check("read when the delegation opens, and fixed in its record", once.open.fixed?.c4_completion, "once");
    const r = await once.exec("buyer-17", OK);
    check("  before it ran, it is open", (await once.storage.list(once.open.action_key)).some(x => x.kind === "delegation_closed"), false);
    await once.executed(r);
    const end = (await once.storage.list(once.open.action_key)).find(x => x.kind === "delegation_closed") ?? {};
    check("  once it ran: closed by the gate, complete, known from the execution's result",
      [end.reason, end.how, end.closed_by, end.executions], ["completed", "execution", "gate", 1]);
    check("  a later call does not run in it", (await once.exec("buyer-18", OK)).execution_decision, "delegation_closed");
    const goesOn = await opened();
    await goesOn.executed(await goesOn.exec("buyer-17", OK));
    check("one that goes on stays open after it ran", (await goesOn.exec("buyer-18", OK)).execution_decision, "execute");
    const notRun = await opened({ over: { classifyCompletion: () => "once" } });
    await notRun.preflight.recordExecutionState({ ...(await notRun.exec("buyer-17", OK)), actor: "executor", execution_decision: "not_executed" });
    check("  a call that was not made does not complete it", (await notRun.exec("buyer-18", OK)).execution_decision, "execute");
    check("  the end says how the execution that completed it ended", end.outcome, "executed");
    // A call that was made and failed may still have had its effect on the provider's side: the one run is
    //   spent. Left open, the next trigger would run it again under a new name.
    const failed = await opened({ over: { classifyCompletion: () => "once" } });
    await failed.preflight.recordExecutionState({ ...(await failed.exec("buyer-17", OK)), actor: "executor", execution_decision: "failed" });
    const endF = (await failed.storage.list(failed.open.action_key)).find(x => x.kind === "delegation_closed") ?? {};
    check("  a call made that failed ends it too, and the end says it failed",
      [endF.reason, endF.how, endF.outcome, endF.executions, (await failed.exec("buyer-18", OK)).execution_decision], ["completed", "execution", "failed", 0, "delegation_closed"]);
    const goesOnFailed = await opened();
    await goesOnFailed.preflight.recordExecutionState({ ...(await goesOnFailed.exec("buyer-17", OK)), actor: "executor", execution_decision: "failed" });
    check("  one that goes on: a failed call ends that execution, not the delegation", (await goesOnFailed.exec("buyer-18", OK)).execution_decision, "execute");
  });
  // The timing says when the call is made, never how often (spec 3.3): repetition is the completion's.
  await attempt("timing", async () => {
    const w = world({ over: { classifyWhenCase: () => "recurring" } });
    const preflight = createPreflight({ hooks: w.hooks, storage: memStorage() });
    const r = await preflight.openDelegation({ userId: "seller", instruction: SAID, toolCall: { name: w.tool.name }, userChecklist: [FLOOR, NO_ADDRESS] });
    check("\"recurring\" is not a timing: the reply is not used, and it is asked", [r.execution_decision, /c1_when_case:out_of_enum/.test(r.reason ?? "")], ["ask_user", true]);
  });
  await attempt("completion unclear", async () => {
    const w = world({ over: { classifyCompletion: () => null } });
    const preflight = createPreflight({ hooks: w.hooks, storage: memStorage() });
    const r = await preflight.openDelegation({ userId: "seller", instruction: SAID, toolCall: { name: w.tool.name }, userChecklist: [FLOOR, NO_ADDRESS] });
    check("words that do not say when it is finished are asked, never taken as one run (6.2)",
      [r.execution_decision, /c4_completion:unresolved/.test(r.reason ?? ""), r.gate?.user_message ?? null],
      ["ask_user", true, "I could not tell when this is finished. Please say it again, including when it is done."]);
  });
  await attempt("not opened", async () => {
    const w = world();
    const p = createPreflight({ hooks: w.hooks, storage: memStorage() });
    const r = await p.runExecution({ delegationKey: "seller:send_offer:never", execution: "b", toolCall: { name: TOOL.name, arguments: OK } });
    check("an execution under a delegation that was never opened does not run, and is not called ended",
      r.execution_decision, "not_in_delegation");
  });
  await attempt("another tool", async () => {
    const { preflight, open, storage } = await opened();
    const r = await preflight.runExecution({ delegationKey: open.action_key, execution: "b", toolCall: { name: "other_tool", arguments: OK } });
    check("a call to another tool is not in the delegation; the delegation stays open",
      [r.execution_decision, storage.all.some(e => e.key === open.action_key && e.record.kind === "delegation_closed")], ["not_in_delegation", false]);
  });
  await attempt("records unreadable", async () => {
    const w = world();
    const p = createPreflight({ hooks: w.hooks, storage: { persist: async () => {}, load: async () => null, list: async () => { throw new Error("down"); } } });
    const r = await p.runExecution({ delegationKey: "seller:send_offer:d1", execution: "b", toolCall: { name: TOOL.name, arguments: OK } });
    check("the delegation's records cannot be read: held, not called ended", r.execution_decision, "hold");
  });
  await attempt("rules changed", async () => {
    const { exec, w, open, storage } = await opened();
    w.rules.conditions = [LISTED, NOTICE,
      { id: "p_new", label: "Required", description: "Offers above 200 need a review.", constrains: ["price"] }];
    const r = await exec("buyer-17", OK);
    check("the provider's lines changed since opening: not run, and the delegation ends (6.1)",
      [r.execution_decision, r.checklist_changed !== null && r.checklist_changed !== undefined], ["delegation_closed", true]);
    const end = storage.all.filter(e => e.key === open.action_key && e.record.kind === "delegation_closed").map(e => e.record);
    check("  its end is recorded: basis_changed, by the system", end.map(x => [x.reason, x.closed_by]), [["basis_changed", "system"]]);
    w.rules.conditions = [LISTED, NOTICE];
    check("  it stays ended, even when the lines go back", (await exec("buyer-18", OK)).execution_decision, "delegation_closed");
  });

  heading("7. asking at trigger time, and how long an answer is waited for");
  // "Ask me for any price under 100": a [Verify] line the user approves for the values shown.
  const ASK = { id: "u_ask", label: "Verify", stated_as: "Ask me for any price under 100.", constrains: ["price"],
                compare: { kind: "user_approval" } };
  const asking = async () => {
    const clock = testClock();
    const o = await opened({ clock, userChecklist: [FLOOR, NO_ADDRESS, ASK] });
    return { ...o, clock };
  };
  await attempt("not reachable", async () => {
    const { exec } = await asking();
    check("approval needed, and the user cannot be reached: user_unavailable", (await exec("buyer-17", OK)).execution_decision, "user_unavailable");
  });
  await attempt("answered in time", async () => {
    const { exec, clock } = await asking();
    const asked = await exec("buyer-17", OK, { userReachable: true });
    check("the user can be reached: asked, for the values shown", [asked.execution_decision, (asked.gate?.questions ?? []).map(q => q.target), asked.gate?.question_block],
      ["ask_user", ["u_ask"], ["Ask me for any price under 100. — for price = 95"]]);
    clock.advance(2);
    const yes = await exec("buyer-17", OK, { userReachable: true, reply: { u_ask: true } });
    check("  a yes within the waiting time: executes", [yes.execution_decision, (yes.user_checklist ?? []).find(i => i.id === "u_ask")?.source],
      ["execute", "user_answer"]);
  });
  await attempt("answered late", async () => {
    const { exec, clock } = await asking();
    await exec("buyer-17", OK, { userReachable: true });
    clock.advance(6);
    const late = await exec("buyer-17", OK, { userReachable: true, reply: { u_ask: true } });
    check("a yes after the waiting time (5 minutes by default): not used, as if no one was there",
      late.execution_decision, "user_unavailable");
  });
  await attempt("waiting time that cannot be read", async () => {
    const c = testClock();
    let broken = false;
    const clock = () => (broken ? "soon" : c());
    const { exec } = await opened({ clock, userChecklist: [FLOOR, NO_ADDRESS, ASK] });
    await exec("buyer-17", OK, { userReachable: true });
    broken = true;
    const r = await exec("buyer-17", OK, { userReachable: true, reply: { u_ask: true } });
    check("a yes when the time since asking cannot be read: not used, as if no one was there",
      r.execution_decision, "user_unavailable");
  });
  await attempt("answer for other values", async () => {
    const { exec } = await asking();
    await exec("buyer-17", OK, { userReachable: true });
    const other = await exec("buyer-17", { ...OK, price: 91 }, { userReachable: true, reply: { u_ask: true } });
    check("a yes given for 95 does not approve 91: asked again", other.execution_decision, "ask_user");
  });
  await attempt("a value asked at trigger time", async () => {
    const clock = testClock();
    const { exec } = await opened({ clock });
    const noPrice = { listing_id: "LST-2291", message: "Let me check." };
    const asked = await exec("buyer-17", noPrice, { userReachable: true });
    check("no price made, and the user can be reached: the user is asked for it", [asked.execution_decision, (asked.gate?.questions ?? []).map(q => q.target)],
      ["ask_user", ["value:price"]]);
    clock.advance(1);
    const given = await exec("buyer-17", noPrice, { userReachable: true, reply: { "value:price": 120 } });
    check("  the value from the user's form: user_answer, located at the form, and compared like any other",
      [given.execution_decision, field(given, "price").source, field(given, "price").located_at?.form], ["execute", "user_answer", "value:price"]);
  });
  await attempt("approved when opening", async () => {
    // "Ask me about the listing": the user approves it when the delegation opens, for the listing shown then.
    //   That approval (6.3: bound to the values shown) holds at the executions; nothing is asked again.
    const ABOUT = { id: "u_about", label: "Verify", stated_as: "Ask me which listing.", constrains: ["listing_id"],
                    compare: { kind: "user_approval" } };
    const yes = { trust: "user", text: "yes" };
    const w = world({ over: { readReplies: ins => (ins.length > 1
      ? [{ target: "approve:u_about", answer: true, quote: "yes", segment_index: ins.length - 1, span: [0, 3] }] : { none: "absent" }) } });
    const p = createPreflight({ hooks: w.hooks, storage: memStorage() });
    const input = { userId: "seller", toolCall: { name: TOOL.name }, userChecklist: [FLOOR, NO_ADDRESS, ABOUT] };
    const asked = await p.openDelegation({ ...input, instruction: SAID });
    check("opening asks the user to approve it, for the listing", [asked.execution_decision, (asked.gate?.questions ?? []).map(q => q.target)],
      ["ask_user", ["approve:u_about"]]);
    const open = await p.openDelegation({ ...input, instruction: [...SAID, { trust: "assistant", text: "Is LST-2291 right?" }, yes] });
    check("  the user's yes: opened", open.execution_decision, "deferred");
    w.state.executing = true;
    const r = await p.runExecution({ delegationKey: open.action_key, execution: "buyer-17", toolCall: { name: TOOL.name, arguments: OK } });
    w.state.executing = false;
    check("  at the execution the approval holds for the same listing: runs, nothing asked",
      [r.execution_decision, (r.user_checklist ?? []).find(i => i.id === "u_about")?.source], ["execute", "user_answer"]);
  });
  await attempt("closed while waiting", async () => {
    const { exec, preflight, open } = await asking();
    await exec("buyer-17", OK, { userReachable: true });
    await preflight.closeDelegation({ delegationKey: open.action_key, reason: "completed", how: "user" });
    const r = await exec("buyer-17", OK, { userReachable: true, reply: { u_ask: true } });
    check("the delegation ended while it waited: the answer is not used", r.execution_decision, "delegation_closed");
  });

  heading("8. what the system holds is measured again at trigger time (4.5)");
  await attempt("measured", async () => {
    // The buyer's contact is the platform's to give ([Required] value_source), and the listing's status is a
    //   measured form: both are read at each execution, never carried from the opening.
    const CONTACT_SCHEMA = { ...SCHEMA, properties: { ...SCHEMA.properties, buyer_contact: { type: "string" } },
      required: [...SCHEMA.required, "buyer_contact"] };
    const CONTACT = { id: "p_contact", label: "Required", description: "The buyer's contact is read from the platform.",
      compare: { kind: "value_source", slot: "buyer_contact" } };
    const STATUS = { id: "p_status", label: "Required", description: "The listing must be active.", constrains: ["listing_id"],
      compare: { source: "measured_data", measure: "listing_status", schema: { const: "active" } } };
    const measured = system => {
      system.values = { buyer_contact: "chat:@kim", listing_status: "active" };
      return {
        measure: name => (name in system.values ? { valid: true, value: system.values[name] } : { none: "absent" }),
        // As an adopting system compares a measured form: from what the gate measured (ctx.measurements).
        verifyProviderCondition: (c, ctx) => {
          const m = ctx.measurements?.[c.compare?.measure];
          if (!m?.valid) return { status: "unverified", source: null };
          return m.value === c.compare.schema.const ? { status: "checked", source: "measured_data" } : { status: "unmet", source: "measured_data", note: `${c.compare.measure} = ${m.value}` };
        },
      };
    };
    const { exec, open, w } = await opened({ tool: { ...TOOL, inputSchema: CONTACT_SCHEMA }, conditions: [CONTACT, STATUS], over: measured });
    check("opened, the contact measured then", [open.execution_decision, field(open, "buyer_contact").source], ["deferred", "measured_data"]);
    w.system.values.buyer_contact = "chat:@lee";
    const r = await exec("buyer-17", OK);
    check("at the execution the contact is measured again: the platform's value now",
      [r.execution_decision, r.call_arguments?.buyer_contact, (r.measurements ?? []).map(m => m.name)],
      ["execute", "chat:@lee", ["buyer_contact", "listing_status"]]);
    w.system.values.listing_status = "sold";
    const sold = await exec("buyer-18", OK);
    check("  the listing's status, measured for the form: sold, so held", [sold.execution_decision, (sold.gate?.unmet ?? []).map(u => u.id)], ["hold", ["p_status"]]);
    delete w.system.values.buyer_contact;
    w.system.values.listing_status = "active";
    const none = await exec("buyer-19", OK);
    check("  the platform holds no contact now: NULL, held", [field(none, "buyer_contact").status, none.execution_decision], ["null", "hold"]);
  });

  console.log(failures === 0 ? "\nall ok" : `\n${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
})();
