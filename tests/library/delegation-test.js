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
 *   runExecution({ delegationKey, execution, toolCall })
 *                                                   trigger time: code only, no model hook is called
 *   closeDelegation({ delegationKey, reason })      the end, recorded even with no execution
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
 */

const { createPreflight, stopFacts } = require("../../execution-state-preflight");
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
const MODEL_HOOKS = ["classifyWhenCase", "extractUserActionName", "confirmToolNameMatchesIntent", "extractFromInstruction",
                     "extractUserConditions", "readReplies", "proposeValue", "proposeComparableForm", "checkFormRuns",
                     "spanSupportsValue"];

function world({ conditions = [LISTED, NOTICE], tool = TOOL, extract } = {}) {
  const system = { listing_status: "active" };
  const rules = { conditions };
  const state = { executing: false, modelCallsAtTrigger: [] };
  const ex = extract ?? { listing_id: at(TEXT, "LST-2291") };
  const base = withPorts({
    classifyWhenCase: () => "immediate",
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
  }, { tool });
  const hooks = { ...base };
  for (const name of MODEL_HOOKS) {
    const fn = base[name];
    hooks[name] = (...args) => {
      if (state.executing) { state.modelCallsAtTrigger.push(name); throw new Error(`model hook ${name} called at trigger time`); }
      return fn ? fn(...args) : undefined;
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

const LIMITS = { execution: 3, delegation: 6 };
async function opened(opts = {}) {
  const w = world(opts);
  const storage = memStorage();
  const preflight = createPreflight({ hooks: w.hooks, storage, limits: opts.limits ?? LIMITS });
  const open = await preflight.openDelegation({ userId: "seller", instruction: SAID, toolCall: { name: w.tool.name },
                                                userChecklist: opts.userChecklist ?? [FLOOR, NO_ADDRESS] });
  const exec = async (execution, args) => {
    w.state.executing = true;
    try {
      return await preflight.runExecution({ delegationKey: open.action_key, execution, toolCall: { name: w.tool.name, arguments: args } });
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
  await attempt("opening, a field nobody may make", async () => {
    // "Send the report": who receives it is not declared as settled at execution. It is asked now (3.3), never
    //   left for a model to fill later.
    const RECIPIENT = { type: "object", properties: { listing_id: { type: "string" }, buyer: { type: "string" },
      price: SCHEMA.properties.price }, required: ["listing_id", "buyer", "price"] };
    const { open } = await opened({ tool: { ...TOOL, inputSchema: RECIPIENT }, userChecklist: [FLOOR] });
    check("a field not settled at execution, not given: asked when opening", [open.execution_decision, field(open, "buyer").route], ["ask_user", "ask_user"]);
  });

  heading("2. sources at trigger time");
  await attempt("sources", async () => {
    const { open, exec, w } = await opened();
    const r = await exec("buyer-17", { ...OK, listing_id: "LST-9999" });
    check("executes", r.execution_decision, "execute");
    check("  its key is the delegation's key and the execution's name", [r.action_key, r.delegation_key, r.execution],
      [`${open.action_key}#buyer-17`, open.action_key, "buyer-17"]);
    check("  a value made in the delegation is derived_data, located at the delegation and the execution",
      [field(r, "price").source, field(r, "price").located_at], ["derived_data", { delegation: open.action_key, execution: "buyer-17" }]);
    check("  never recorded as the user's words", field(r, "message").source, "derived_data");
    check("  a value settled when opening is not replaced by the call's argument", [field(r, "listing_id").value, r.call_arguments?.listing_id],
      ["LST-2291", "LST-2291"]);
    check("  no model hook was called", w.state.modelCallsAtTrigger, []);
    check("  the price slot looked in no source but derived_data (no prior_state)",
      (field(r, "price").lookup_trace ?? []).map(t => t.source), ["derived_data"]);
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
    for (const n of ["buyer-60", "buyer-61", "buyer-62"]) more.push((await exec(n, low)).execution_decision);
    check("and for the whole delegation: new names do not get around it", more, ["hold", "hold", "exhausted"]);
  });
  await attempt("no delegation ceiling", async () => {
    let refused = null;
    try {
      const w = world();
      const p = createPreflight({ hooks: w.hooks, storage: memStorage(), limits: { execution: 3 } });
      await p.runExecution({ delegationKey: "seller:send_offer:d1", execution: "b", toolCall: { name: TOOL.name, arguments: OK } });
    } catch (e) { refused = e.message; }
    check("the delegation's ceiling is the adopting system's to give: without it, runExecution is refused",
      /limits\.delegation/.test(refused ?? ""), true);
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
    const closed = await preflight.closeDelegation({ delegationKey: open.action_key, reason: "ended" });
    check("the end is recorded under the delegation, with the executions it ran", [closed.kind, closed.actor, closed.reason, closed.executions],
      ["delegation_closed", "executor", "ended", 1]);
    const after = await exec("buyer-23", OK);
    check("  a value after the end does not run", after.execution_decision, "delegation_closed");
    check("  the delegation's key holds the opening and the end only",
      storage.all.filter(e => e.key === open.action_key).map(e => e.record.kind ?? e.record.execution_decision), ["deferred", "delegation_closed"]);
  });
  await attempt("closing with none", async () => {
    const { preflight, open } = await opened();
    const closed = await preflight.closeDelegation({ delegationKey: open.action_key, reason: "replaced" });
    check("a delegation that ran nothing is recorded as ended too", [closed.reason, closed.executions], ["replaced", 0]);
  });
  await attempt("not opened", async () => {
    const w = world();
    const p = createPreflight({ hooks: w.hooks, storage: memStorage(), limits: LIMITS });
    const r = await p.runExecution({ delegationKey: "seller:send_offer:never", execution: "b", toolCall: { name: TOOL.name, arguments: OK } });
    check("an execution under a delegation that was never opened does not run", r.execution_decision, "delegation_closed");
  });
  await attempt("rules changed", async () => {
    const { exec, w } = await opened();
    w.rules.conditions = [LISTED, NOTICE,
      { id: "p_new", label: "Required", description: "Offers above 200 need a review.", constrains: ["price"] }];
    const r = await exec("buyer-17", OK);
    check("the provider's lines changed since opening: not run, the delegation must be opened again (6.1)",
      [r.execution_decision, r.checklist_changed !== null && r.checklist_changed !== undefined], ["delegation_closed", true]);
  });

  console.log(failures === 0 ? "\nall ok" : `\n${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
})();
