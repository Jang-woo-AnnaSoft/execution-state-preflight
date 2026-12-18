/**
 * execution-state-preflight: the gate that runs right before a tool call and writes a verdict.
 * Specification: spec.en.md (spec.ko.md). Adopting it: adopt-example/README.md.
 * Three checks run in order; each writes a verdict and none executes or blocks:
 *   intent gate (Step 1-a), tool gate (Step 1-c), value gate (Step 5-6).
 * One call is one execution unit (spec 1.1); splitting or grouping state changes is the adopting system's.
 * A delegation is opened once (openDelegation) and may produce many executions (runExecution), each judged
 *   in code against what was settled when it opened; closeDelegation records its end.
 */

// 1. Data structures

/**
 * @typedef {Object} InstructionSegment
 * @property {string} text
 * @property {"user"|"untrusted"} trust
 * @property {string} [origin]           // Where an untrusted segment came from (e.g. "pasted")
 *
 * @typedef {Object} PreSetEntry
 * @property {*} value
 * @property {"user"|"untrusted"} trust  // "user" = a value settled through a decision path.
 * @property {string} [origin]           // Origin of the value. For records and questions.
 *
 * @typedef {Object} FieldRecord
 * @property {string} name
 * @property {*} value
 * @property {"known"|"unknown"|"null"} status
 * @property {"instruction"|"pre_set_data"|"measured_data"|"user_answer"|"derived_data"|null} source
 * @property {"instruction"|"pre_set_data"|"measured_data"|"user_answer"|"derived_data"|null} [origin_source]
 * @property {Object} [located_at]     // Where the value was found: { segment_index, span } in the instruction,
 *                                     //   or { delegation, execution } for derived_data — where it was made
 * @property {boolean} [pending_at_trigger]
 * @property {boolean} [lookup_failed]  // The instruction or measurement hook threw. Set by lookupField only.
 * @property {string} [_diag_note]      // Hook exception text. Logs only — never copied into note
 * @property {string} [note]
 * @property {string} resolved_at
 * @property {string[]} allowed_sources // Which of the 5.2 sources this slot may consult (getAllowedSources)
 * @property {{source: string, result: "found"|"absent"|"no_place"|"no_report"|"cannot_answer"|"rejected"|"failed"|"candidate"|"superseded"}[]} lookup_trace
 * @property {{status: "checked"|"rejected"|"unverified", source: string|null, note?: string}} [format_check]
 * @property {{item: string|null, status: "checked"|"rejected", source: "instruction", note: string}[]} [limit_checks]
 * @property {(string|null)[]} [source_rule_ids] // The value_source conditions that narrowed allowed_sources
 * @property {boolean} [optional]      // An optional argument the user gave a value for that did not settle
 * @property {boolean} [derived]       // The value was computed from the span plus other inputs, not stated.
 *                                     //   An instruction value. Not derived_data (a value made in a delegation)
 * @property {Object[]} [derived_from]  // Every other input a derived value rests on, as the gate verified it
 * @property {{one_use?: boolean, approved_by: string|null, approved_at: string|null, approved_in: string|null}} [pre_set]
 * @property {{value: *, origin_source: string|null, action_key: string|null}} [prior_candidate]
 * @property {"ask_user"|"system_lookup"|"definition_repair"|null} route
 *
 * @typedef {Object} UserChecklistItem
 * @property {string} id           // Required. The key that reattaches an ask_user answer — without it, hold.
 * @property {string} description
 * @property {string} [stated_as]  // The user's words
 * @property {"Required"|"Verify"|"Notice"|"Prefer"} [label]  // Given (a kept line), or from the user's words
 *                                 //   and answers (3.3). Left out on a condition whose label is still settling
 * @property {boolean} [in_words]  // A kept line in words alone: put into a form, or approved, as one stated now
 * @property {boolean} [extracted] // Taken from this request's words
 * @property {"verified"|"unverified"|"unmet"|"pending_on_slot"|"withdrawn"|"disclosure_required"|"prefer"} status
 *                                 // disclosure_required: a [Notice], told before the call; prefer: what the
 *                                 //   user would like, not a slot. Neither is counted
 * @property {"measured_data"|"user_answer"|null} [source]
 * @property {{quote: string, located_at: Object}} [keep_request]   // The user's words asking to keep it
 * @property {Object} [withdrawal]  // The user's words taking it back, and whether they confirmed it
 * @property {string} [verified_at]
 * @property {string} [note]
 *
 * @typedef {Object} GateResult
 * @property {"value_gate"|"tool_undetermined"|"tool_undetermined_exhausted"
 *           |"intent_undetermined"|"intent_undetermined_exhausted"
 *           |"schema_unsupported"|"branch_unresolved"|"branch_conflict"|"payload_invalid"
 *           |"action_key_failed"|"tool_definition_unread"|"lookup_failed"|"system_lookup"|"definition_repair"|"unmet"|"exhausted"|"already_executed"} [kind]
 * @property {{name: string, note: string|null}[]} [unknown_fields]        // Absent on tool_undetermined / branch_* / schema_unsupported
 * @property {string[][]} [branch_options]   // branch_* only. The alternative required sets, for rendering
 * @property {string} [payload_violation]    // payload_invalid only. Reason text from validatePayload
 * @property {{id: string, description: string, note: string|null}[]} [unverified_checklist]
 * @property {string} [user_message]    // tool_undetermined / intent_undetermined*. Shown verbatim.
 * @property {string} [intent_fingerprint]       // intent_undetermined* only. Digest of the trusted instruction
 * @property {number|null} [next_intent_attempt] // Send back as input.intent_attempt. null = do not re-enter.
 * @property {number|null} [next_tool_attempt]   // Same, as input.tool_attempt. Tool gate only.
 * @property {Object} [_diag]           // Logs only. Never expose (candidate_tool, hook exception text).
 *
 * @typedef {Object} UserActionNameEntry
 * @property {string} tool              // The system's name for the tool (C3) that this user's name points to.
 * @property {"user"} trust             // Only a correspondence the user settled, with consent (4.1.1, 6.2).
 * @property {string} [origin]          // Where it was settled. For records and questions.
 *   // Read only by the tool gate (4.1.1). BREAKS: read as C2, it records as said what the user did not say.
 *
 * @typedef {Object} ExecutionState
 * @property {string|null} action_key   // Baseline lineage key. null if it failed before fixed was settled.
 * @property {"at_instruction"|"at_trigger"|null} phase
 * @property {Object|null} fixed        // C1(When/Case) / C2(User Action Name) / C3(Tool Name)
 * @property {FieldRecord[]|null} fields  // The materialized SLOTS — what blocks execution.
 * @property {FieldRecord[]|null} [extra_fields]
 * @property {Object|null} [call_arguments]
 * @property {string} advisory_notes    // Provider description — recorded only, not part of the gate
 * @property {UserChecklistItem[]} user_checklist
 * @property {Object[]|null} [provider_checklist]
 * @property {number|null} unknown_count  // Over fields (slots) only. extra_fields are never counted.
 * @property {number|null} unverified_checklist_count
 * @property {number|null} unverified_provider_count
 * @property {Object[]|null} [value_checks]
 * @property {number|null} [unverified_value_check_count]
 * @property {string|null} [checklist_digest]   // 6.1: the version of the whole checklist this verdict used
 * @property {Object|null} [checklist_changed]  // At the trigger: { at_instruction, now, approvals_voided }
 * @property {GateResult|null} gate     // The authoritative decision. Consumers read this, not reason.
 * @property {"execute"|"ask_user"|"system_lookup"|"definition_repair"|"exhausted"|"hold"|"deferred"|"executed"|"failed"|"not_executed"
 *            |"user_unavailable"|"delegation_closed"|"not_in_delegation"} execution_decision
 *                                      // The last three at trigger time only: no one to ask; the delegation
 *                                      //   ended; the call is not part of an open delegation.
 * @property {Object} [deferred_input]  // Present only on deferred records — the input for re-running at trigger time
 * @property {{proposals: Object[], removals: Object[], refused: Object[]}} [keep]
 *                                      // What the user asked to keep, what cannot be, kept lines taken back,
 *                                      //   and this request's lines written for the execution before it runs
 * @property {string} reason            // A derived rendering. gate is authoritative.
 * @property {string} timestamp
 */


// 1-1. Library defenses — "hooks must not throw" is a contract, not a guarantee.
// When the call is made (spec 3.3): now, at a time, or when something happens. How often is not the
//   timing's: an instruction that goes on is the completion's (until_closed).
const WHEN_CASES = ["immediate", "scheduled", "conditional"];
// [COMPLETION] What ends the instruction (spec 3.3): it is finished once it has run, or it goes on until
//   someone says it is over (the user, the agent, or the system).
const COMPLETION_CASES = ["once", "until_closed"];
// The sources of 5.2, in search order. Not a trust ranking. derived_data is last: a value a model made
//   within a delegation already opened (read by runExecution).
const SOURCES = ["user_answer", "instruction", "pre_set_data", "measured_data", "prior_state", "derived_data"];
const SCHEMA_VERSION = "1.57";

// [MOMENT] A date-time as RFC 3339 writes it (5.6), the form JSON Schema's "date-time" names: a "T", seconds,
//   and an offset, "Z" or "+hh:mm" / "-hh:mm". → milliseconds since 1970-01-01T00:00:00Z, or null when the text
//   is not one. Without an offset it names no moment: a server would read it in its own time zone. Every
//   comparison of times reads them through this; one that cannot be read is not passed.
const RFC3339_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
function momentOf(text) {
  const m = typeof text === "string" ? RFC3339_DATE_TIME.exec(text) : null;
  if (!m) return null;
  const [y, mo, d, hh, mi, ss] = m.slice(1, 7).map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (!days || d < 1 || d > days || hh > 23 || mi > 59 || ss > 60) return null;
  const offset = m[8] ? (m[8] === "+" ? 1 : -1) * (Number(m[9]) * 60 + Number(m[10])) : 0;
  if (m[8] && (Number(m[9]) > 23 || Number(m[10]) > 59)) return null;
  // A leap second is 23:59:60 in UTC; read as the moment it ends.
  if (ss === 60 && ((hh * 60 + mi - offset) % 1440 + 1440) % 1440 !== 23 * 60 + 59) return null;
  // setUTCFullYear, not Date.UTC: Date.UTC reads a year below 100 as 19xx.
  const t = new Date(0);
  t.setUTCFullYear(y, mo - 1, d);
  t.setUTCHours(hh, mi, ss, m[7] ? Math.floor(Number(m[7]) * 1000) : 0);
  return t.getTime() - offset * 60000;
}

// A declared allowed set, normalized. Absent or malformed means all of them — so an adopter who declares
//   nothing gets the behavior this library had before the field existed.
// BREAKS: default to the empty set and every slot dies closed with no route and no blank.
function allowedSourceSet(declared) {
  if (!Array.isArray(declared)) return new Set(SOURCES);
  const kept = declared.filter(x => SOURCES.includes(x));
  return kept.length ? new Set(kept) : new Set(SOURCES);
}
const UNKEYED_RECORD_KEY = "__preflight_unkeyed__";   // Storage key for records with no action_key
// Retention for this bucket is NOT the same as for keyed buckets.

// User-facing text. Does not include the candidate Tool name.
// BREAKS: naming it turns the question into approval — users pick what they are shown.
// BREAKS: "which tool" asks for a name the user need not know, and their answer cannot drive reselection.
const MSG_TOOL_UNDETERMINED =
  "I could not tell which action this maps to. Please describe what you want done, in your own words.";
const MSG_TOOL_EXHAUSTED =
  "I still could not match this to an action I can perform. Let us sort it out in conversation.";

// Re-ask ceilings. Two asks, then leave the gate and settle it in conversation.
const INTENT_ATTEMPT_LIMIT = 2;
const TOOL_ATTEMPT_LIMIT = 2;
// Default ceilings for the value gate's two retriable routes. Overridable per preflight (createPreflight
//   limits: { ask, lookup }), since 4.5 leaves the value to the adopting system.
const ASK_ATTEMPT_LIMIT = 3;
const LOOKUP_ATTEMPT_LIMIT = 2;

// Named after the act, never after the schema. Branch options travel in gate.branch_options for rendering.
const MSG_BRANCH_UNRESOLVED =
  "I could not tell which details to use for this. Please tell me which identifying information you have.";
const MSG_BRANCH_CONFLICT =
  "You gave me more than one way to identify this, and they do not go together. Please pick one.";

// C1 asks for the moment, C2 asks for the act. Neither names the candidates.
// BREAKS: listing the WHEN_CASES makes it a menu — "now or later?" is a click-through, not a restatement.
const MSG_INTENT_UNDETERMINED = {
  c1_when_case: "I could not tell when you want this done. Please say it again, including the timing.",
  c2_user_action_name: "I could not tell what you want done. Please say it again.",
  c4_completion: "I could not tell when this is finished. Please say it again, including when it is done.",
  both: "I could not tell what you want done, or when. Please say it again.",
  several: "I could not tell what you want done, when, or when it is finished. Please say it again.",
};

// Leaving message. The library stops here; resolution moves to conversation outside this logic.
const MSG_INTENT_EXHAUSTED =
  "I still could not tell what you want done. Stopping here — let's sort it out in conversation.";

// POLICY (intent_attempt lifecycle) — stateless library, so the caller enforces these:
//   1. Per REQUEST, judged by instruction change. Not elapsed time, not session (time is not an
//      invalidation basis anywhere in this file — see the user_answer step).
//   2. Carry-forward is the DEFAULT; reset needs an affirmative new-request signal.
//      A textual difference alone is not a signal: "do it" → "do it now" would reopen the loop.
//   3. next_intent_attempt === null → re-entry only from a NEW utterance. Never auto-retry.
//      Carry the counter unchanged through tool_reselected_by_user re-entry.
//      Re-calling at 0, or zeroing on tool re-entry, removes the ceiling entirely.

// Digest of the trusted portion of an instruction. One normalization for every caller.
function intentFingerprint(instruction) {
  const text = (Array.isArray(instruction) ? instruction : [])
    .filter(seg => seg?.trust === "user")
    .map(seg => String(seg?.text ?? ""))
    .join("\u0000")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = (((hash << 5) + hash) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}-${hash.toString(36)}`;
}

// 6.1: which wording a verdict was made under. One normalization for every rule: Unicode form and runs of
//   whitespace are not a different rule; case, punctuation and every word are.
function ruleHash(text) {
  const s = String(text ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  let a = 5381, b = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = (((a << 5) + a) ^ c) >>> 0;
    b = Math.imul(b ^ c, 0x01000193) >>> 0;
  }
  return `${s.length}-${a.toString(36)}${b.toString(36)}`;
}

// JSON with object keys sorted, so the same form hashes the same whatever order it was written in.
function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

// The version of one checklist item: its label, its wording and its comparison form.
function itemRuleHash(item, wording) {
  return ruleHash(`${item?.label ?? ""}\u0000${wording ?? ""}\u0000${stableJson(item?.compare ?? null)}`);
}

// A labelled line (4.2.1) is a line of a checklist document that starts with a bracketed word.
const LABEL_INVISIBLE = /[\u200b-\u200d\u2060\ufeff]/g;
const LABEL_LINE = /^\s*((?:(?:>+|#{1,6}|[-*+\u2022]|\d+[.)])\s+|>+)*)([*_`]*)(?:\\?\[|\uff3b|\u3010)([^\]\n\\\uff3d\u3011]+)(?:\\?\]|\uff3d|\u3011)([*_`]*)\s*(.*?)\s*$/;
function readLabelLine(line) {
  const m = String(line ?? "").replace(LABEL_INVISIBLE, "").match(LABEL_LINE);
  if (!m) return null;
  const [, marker, open, rawLabel, close, rest] = m;
  const label = rawLabel.trim();
  if (/[-*+\u2022]|\d/.test(marker) && (label === "" || label === "x" || label === "X")) return null;
  // Emphasis opened before the bracket and closed at the end of the line is around the whole line.
  const text = open && !close && rest.endsWith(open) ? rest.slice(0, -open.length).trim() : rest;
  return { label, text };
}
function labelledLines(description) {
  return String(description ?? "").split("\n").map(readLabelLine).filter(Boolean);
}

// [CHECKLIST DOCUMENTS] The provider's conditions, in the documents its developer keeps with the tool
//   (4.2.1).
function checklistLines(documents) {
  const out = [];
  for (const d of Array.isArray(documents) ? documents : []) {
    for (const line of String(d?.text ?? "").split("\n")) {
      const l = readLabelLine(line);
      if (l) out.push({ ...l, document: String(d.document) });
    }
  }
  return out;
}
// The lines a provider's checklist declares. A [Prefer] line is not read there: what the user would like
//   is the user's alone (3.3), and a provider's limit is a [Required] line.
const providerLines = documents => checklistLines(documents)
  .filter(l => String(l.label ?? "").trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "") !== "prefer");

// The tools as the agent's model is given them: each definition without its checklist documents (4.2.1: the
//   model does not read them).
function toolsForModel(tools) {
  return (tools ?? []).map(t => {
    const { checklist, ...shown } = t ?? {};
    return { ...shown, description: String(t?.description ?? "") };
  });
}

// [PRIOR EXECUTION] Where a later run finds the last execution to carry values over from (prior_state,
//   5.2).
//  { none: "absent" }
const PRIOR_KEY = (userId, tool) => `__prior__:${userId ?? ""}:${tool ?? ""}`;
async function keepForPrior(storage, record, { userId } = {}) {
  if (!storage || typeof storage.persist !== "function") return null;
  if (record?.execution_decision !== "executed") return null;
  const tool = record?.tool_call?.name ?? record?.fixed?.c3_provider_action_name ?? null;
  if (!tool) return null;
  await storage.persist(PRIOR_KEY(userId, tool), record);
  return PRIOR_KEY(userId, tool);
}
// It reads the key's records with list when the storage has it, and otherwise load (the latest that
//   executed, by the storage contract).
async function loadPrior(storage, { userId, tool } = {}) {
  if (!storage || !tool) return null;
  const key = PRIOR_KEY(userId, tool);
  // A storage that throws, or a list that is not a list, did not report: null, never "none".
  let r;
  try {
    if (typeof storage.list === "function") {
      const all = await storage.list(key);
      if (!Array.isArray(all)) return null;
      r = all.filter(x => x?.execution_decision === "executed").at(-1) ?? null;
    } else if (typeof storage.load === "function") {
      r = await storage.load(key);
      if (r === undefined) return null;
    } else return null;
  } catch { return null; }
  return r && r.execution_decision === "executed" ? r : { none: "absent" };
}

// [STOP FACTS] Why a record does not execute, as facts for the user's side to put into words.
//  { decision, items: [{ why, condition?, set_by?, field?, found?, names? }] }
function stopFacts(record) {
  const g = record?.gate ?? {}, decision = record?.execution_decision ?? null;
  const items = [];
  const byId = new Map([...(record?.provider_checklist ?? []), ...(record?.user_checklist ?? [])]
    .map(i => [i.id, i.description ?? i.stated_as ?? null]));
  const named = n => byId.get(n) ?? n;
  if (decision === "hold") {
    for (const u of g.unmet ?? []) {
      items.push({ why: "not_allowed", condition: u.description ?? named(u.id), set_by: u.declared_by ?? null, found: u.note ?? null });
    }
    if (!items.length && g.payload_violation) items.push({ why: "call_not_valid", found: g.payload_violation });
    if (!items.length) items.push({ why: "cannot_proceed", found: g.kind ?? null });
  } else if (decision === "definition_repair") {
    for (const c of g.definition_repair ?? []) items.push({ why: "cannot_be_checked", condition: c.description ?? null, set_by: "provider" });
    for (const c of g.definition_repair_checks ?? []) items.push({ why: "cannot_be_checked", field: c.slot ?? null, found: c.note ?? null });
    for (const f of [...(g.definition_repair_fields ?? []), ...(g.lookup_failed_fields ?? [])]) items.push({ why: "no_source", field: f.name, found: f.note ?? null });
  } else if (decision === "system_lookup") {
    items.push({ why: "waiting_on_system", names: (g.system_lookup ?? []).map(f => f.name) });
  } else if (decision === "exhausted") {
    for (const e of g.exhausted ?? []) items.push({ why: "asked_enough", found: e.route, names: (e.names ?? []).map(named) });
  } else if (decision === "deferred") {
    items.push({ why: "later", found: record?.fixed?.c1_when_case ?? null });
  } else if (decision === "user_unavailable") {
    items.push({ why: "no_one_to_ask", names: [...(g.unknown_fields ?? []).map(f => f.name), ...(g.questions ?? []).map(q => named(q.target))] });
  } else if (decision === "delegation_closed") {
    items.push({ why: "delegation_ended", found: g.note ?? null });
  } else if (decision === "not_in_delegation") {
    items.push({ why: "not_in_delegation", found: g.note ?? null });
  }
  return { decision, items };
}

async function safeHook(fn, args, onFail) {
  try {
    return await fn(...args);
  } catch (e) {
    return onFail(e);
  }
}

function lookupFailures(fields) {
  return (fields ?? [])
    .filter(f => f?.lookup_failed === true)
    .map(f => ({ name: f.name, detail: f._diag_note ?? null }));
}

function unidentifiedChecklistIndexes(userChecklist) {
  return (userChecklist ?? [])
    .map((item, idx) => (typeof item?.id === "string" && item.id !== "" ? -1 : idx))
    .filter(idx => idx >= 0);
}

// 2. Settling C1/C2/C3 CONTRACT: returns { fixed, issues }. A hook failure never throws — the slot becomes
//   an issue.
// BREAKS: return a bare `fixed` and every ambiguous utterance lands on the backstop — gate: null, no way
//   back.
function usableActionName(v) {
  return typeof v === "string" && v.trim() !== "";
}

// One folding for every comparison of an action name: case, width and punctuation do not make a different
//   name.
function foldActionText(v) {
  return String(v).normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
}

// The C2 location check (4.1, 5.2). The three facts a value from the instruction must show: the segment is
//   the user's, the span is a real range in it, and the text there says the name.
function checkC2Claim(claim, instruction) {
  if (typeof claim === "string") return { ok: false, why: "a name with no location" };
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return { ok: false, why: "not a located claim" };
  if ("none" in claim) return { ok: false, why: `unrecognized report ${JSON.stringify(claim.none)}` };
  const { value, segment_index, span } = claim;
  if (!usableActionName(value)) return { ok: false, why: "empty name" };
  const seg = Array.isArray(instruction) && Number.isInteger(segment_index) ? instruction[segment_index] : undefined;
  if (!seg || typeof seg.text !== "string") return { ok: false, why: `no segment ${JSON.stringify(segment_index ?? null)}` };
  if (seg.trust !== "user") return { ok: false, why: `segment ${segment_index} is not the user's (${seg.origin ?? seg.trust ?? "?"})` };
  if (!Array.isArray(span) || span.length !== 2 || !Number.isInteger(span[0]) || !Number.isInteger(span[1]) ||
      span[0] < 0 || span[0] >= span[1] || span[1] > seg.text.length) {
    return { ok: false, why: `invalid span ${JSON.stringify(span ?? null)}` };
  }
  if (foldActionText(seg.text.slice(span[0], span[1])) !== foldActionText(value)) {
    return { ok: false, why: "the text at the span is not the name" };
  }
  return { ok: true, value, located_at: { segment_index, span: [span[0], span[1]] } };
}

async function resolveFixedChecklist(h, instruction, mcpTool) {
  const issues = [];
  const fail = slot => e => {
    issues.push({ slot, code: "hook_error", detail: e?.message ?? String(e) });
    return undefined;
  };

  const c1 = await safeHook(h.classifyWhenCase, [instruction], fail("c1_when_case"));
  const c1Failed = issues.some(i => i.slot === "c1_when_case");
  // A hook that returns null REPORTS that the instruction does not settle C1. That is an answer, not a
  //   crash, and it is recorded as unresolved — the code C2 uses for the same fact.
  // BREAKS: fold null into hook_error — as this did, because throwing was the only way to say it — and a
  //   correct "undecidable" reads as a broken hook in every audit.
  if (!c1Failed && c1 === null) {
    issues.push({ slot: "c1_when_case", code: "unresolved", detail: "classifier reported the instruction does not settle it" });
  } else if (!c1Failed && !WHEN_CASES.includes(c1)) {
    // C1 enum check. Moved here from runPreflightInner so that "threw" and "returned garbage" share one path.
    issues.push({ slot: "c1_when_case", code: "out_of_enum", detail: JSON.stringify(c1) });
  }
  const c1Ok = !issues.some(i => i.slot === "c1_when_case");

  // C4: what ends the instruction (spec 3.3). Read as C1 is: null reports the words do not settle it, and it
  //   is asked (6.2: never taken as one run).
  const c4 = await safeHook(h.classifyCompletion, [instruction], fail("c4_completion"));
  const c4Failed = issues.some(i => i.slot === "c4_completion");
  if (!c4Failed && c4 === null) {
    issues.push({ slot: "c4_completion", code: "unresolved", detail: "classifier reported the instruction does not settle it" });
  } else if (!c4Failed && !COMPLETION_CASES.includes(c4)) {
    issues.push({ slot: "c4_completion", code: "out_of_enum", detail: JSON.stringify(c4) });
  }
  const c4Ok = !issues.some(i => i.slot === "c4_completion");

  // C2: what the user calls this act, from the user's words in THIS request only (4.1).
  // BREAKS: an extractor that picks a word the user used in another role ("cancel" from "don't cancel")
  //   settles C2, keys the record under it, and gate 1 compares the tool against it.
  // [ACTION FIELD] Asked what is wanted in a field (ACTION_FIELD), the user's latest answer there is the
  //   name: the field is where they said it (5.2), and no model picks words out of it.
  let fieldAt = -1;
  for (const [i, seg] of (Array.isArray(instruction) ? instruction : []).entries()) {
    if (seg?.trust === "user" && seg.field === ACTION_FIELD.target && typeof seg.text === "string" &&
        seg.text.trim() !== "" && !/[\r\n]/.test(seg.text)) fieldAt = i;
  }
  let c2HookError = null;
  const claim = fieldAt >= 0 ? undefined : await safeHook(h.extractUserActionName, [instruction],
    e => { c2HookError = e?.message ?? String(e); return undefined; });
  let c2 = null;
  let c2_source = null;
  let c2_located_at = null;
  if (fieldAt >= 0) {
    c2 = instruction[fieldAt].text.trim();
    c2_source = "instruction";
    c2_located_at = { segment_index: fieldAt, field: ACTION_FIELD.target };
  } else if (c2HookError !== null) {
    // The hook failed — it did not report that the user's words name no act.
    issues.push({ slot: "c2_user_action_name", code: "hook_error", detail: c2HookError });
  } else if (claim === undefined || claim === null) {
    issues.push({ slot: "c2_user_action_name", code: "unresolved", detail: "the hook made no report" });
  } else if (typeof claim === "object" && claim.none === "absent" && !("value" in claim)) {
    issues.push({ slot: "c2_user_action_name", code: "unresolved", detail: "the hook reported the user's words name no act" });
  } else {
    const checked = checkC2Claim(claim, instruction);
    if (checked.ok) {
      c2 = checked.value;
      c2_source = "instruction";
      c2_located_at = checked.located_at;
    } else {
      issues.push({ slot: "c2_user_action_name", code: "rejected", detail: checked.why });
    }
  }

  return {
    fixed: {
      c1_when_case: c1Ok ? c1 : null,
      c2_user_action_name: c2,
      c3_provider_action_name: mcpTool?.name ?? null,
      c4_completion: c4Ok ? c4 : null,
      // Consumed by buildActionKey and confirmToolNameMatchesIntent.
      c2_source,
      // Where in the user's words the gate found C2. A name with no location does not settle C2, so the
      //   record can be re-checked against the instruction without this gate.
      c2_located_at,
    },
    issues,
  };
}

// Pick the user-facing text without naming candidates.
function intentMessage(issues) {
  const slots = ["c1_when_case", "c2_user_action_name", "c4_completion"].filter(n => issues.some(i => i.slot === n));
  if (slots.length === 1) return MSG_INTENT_UNDETERMINED[slots[0]];
  if (slots.length === 2 && !slots.includes("c4_completion")) return MSG_INTENT_UNDETERMINED.both;
  return slots.length ? MSG_INTENT_UNDETERMINED.several : MSG_INTENT_UNDETERMINED.c2_user_action_name;
}

// [REQUIRED-OP] (instruction) → one of WHEN_CASES, or null when the words do not settle it.
//   null is unresolved; a throw is hook_error. Both go to the intent gate, which asks.
// BREAKS: falling back to immediate when undecidable causes irreversible execution.
function classifyWhenCase(instruction) {
  throw new Error("not implemented");
}

// [REQUIRED-OP] (instruction) → one of COMPLETION_CASES, or null when the words do not settle it.
//   null is unresolved; a throw is hook_error. Both go to the intent gate, which asks.
// BREAKS: falling back to "once" when undecidable ends a delegation the user meant to go on.
function classifyCompletion(instruction) {
  throw new Error("not implemented");
}

// [REQUIRED-OP] (instruction) → where the user names the act, in their own words (4.1):
//   { value, segment_index, span: [start, end] }   in a trust "user" segment, half-open span
//   { none: "absent" }   the words name no act        undefined   no report
//   The gate checks the segment, the span and the text; anything else is rejected.
function extractUserActionName(instruction) {
  throw new Error("not implemented");
}

// [REQUIRED-SAFETY] (userActionName, mcpTool) → { approved, reason }. Do not throw; silence is not approval.
//   Judge the tool against the act the user asked for, not its spelling. Called only when
//   user_action_name says nothing about this C2.
// BREAKS: derive C2 from the tool and the check is circular.
function confirmToolNameMatchesIntent(userActionName, mcpTool) {
  throw new Error("not implemented");
}

// The tool gate's deterministic half (4.1.1). The record of what the user calls a tool is reference for
//   matching: when it names this C2, it decides; when it does not, the hook judges.
function matchFromUserActionName(c2, toolName, record) {
  if (!usableActionName(c2) || !record || typeof record !== "object" || Array.isArray(record)) {
    return { result: null, note: null };
  }
  const key = foldActionText(c2);
  const hits = Object.entries(record).filter(([name]) => foldActionText(name) === key);
  if (hits.length === 0) return { result: null, note: null };
  const usable = hits.filter(([, e]) => e && typeof e === "object" && e.trust === "user" && usableActionName(e.tool));
  if (usable.length === 0) {
    return { result: null, note: "user_action_name entry not consulted: needs { tool, trust: \"user\" }" };
  }
  const tools = [...new Set(usable.map(([, e]) => e.tool))];
  if (tools.length > 1) {
    return { result: null, note: `user_action_name not consulted: the name points to ${tools.length} tools` };
  }
  const approved = tools[0] === toolName;
  return {
    result: {
      approved,
      reason: approved
        ? `user_action_name: the user calls ${toolName} by this name`
        : `user_action_name: the user calls ${tools[0]} by this name, not ${toolName ?? "this tool"}`,
      matched_by: "record",
    },
    note: null,
  };
}

// 3. Provider Checklist

// [SUPERSEDED] (mcpTool) → inputSchema.required. The gate reads materializeSlots instead.
// BREAKS: an override here is ignored by the gate; createPreflight refuses that combination.
function getRequiredFields(mcpTool) {
  // Only required is gated. properties flows into ctx.fieldSchemas and is used for format validation.
  if (!mcpTool?.inputSchema) return null;   // undetermined, not zero fields. Never iterate this as a list.
  return mcpTool.inputSchema.required ?? [];
}

// ──────────────────────────────────────────────────────────────── [SLOT MATERIALIZATION] Root `required`
//   is not the slot list under JSON Schema 2020-12. The list is materialized from schema + what is already
//   grounded.

// Constructs that change what is mandatory. Unsupported means hold, not ignore.
const UNSUPPORTED_SCHEMA_KEYWORDS = [
  "anyOf", "allOf", "if", "then", "else", "not", "$ref",
  "dependentRequired", "dependentSchemas", "patternProperties",
];

// Keywords that constrain nothing. Present in real schemas, so a branch carrying them is still usable.
const BRANCH_ANNOTATION_KEYWORDS = new Set(["title", "description", "$comment", "default", "examples"]);

// A branch is usable only if it constrains nothing but `required`.
function readRequiredOnlyBranch(branch) {
  if (!branch || typeof branch !== "object" || Array.isArray(branch)) return null;
  const keys = Object.keys(branch);
  if (!keys.includes("required")) return null;
  if (!keys.every(k => k === "required" || BRANCH_ANNOTATION_KEYWORDS.has(k))) return null;
  const req = branch.required;
  if (!Array.isArray(req) || req.length === 0) return null;
  if (!req.every(n => typeof n === "string" && n !== "")) return null;
  return req;
}

// CONTRACT: { status: "unsupported", detail } | { status: "flat"|"branched", base, branches }
function readSchemaShape(inputSchema) {
  if (!inputSchema || typeof inputSchema !== "object") return { status: "unsupported", detail: "inputSchema missing" };
  const offending = UNSUPPORTED_SCHEMA_KEYWORDS.filter(k => k in inputSchema);
  if (offending.length) return { status: "unsupported", detail: `unsupported keyword: ${offending.join(", ")}` };

  const base = Array.isArray(inputSchema.required) ? inputSchema.required.slice() : [];
  if (!("oneOf" in inputSchema)) return { status: "flat", base, branches: null };

  if (!Array.isArray(inputSchema.oneOf) || inputSchema.oneOf.length === 0) {
    return { status: "unsupported", detail: "oneOf is not a non-empty array" };
  }
  const branches = inputSchema.oneOf.map(readRequiredOnlyBranch);
  if (branches.some(b => b === null)) {
    return { status: "unsupported", detail: "oneOf branch is not a pure required form" };
  }
  return { status: "branched", base, branches };
}

// [REQUIRED-OP] (mcpTool) → the names the lookup may try: a superset of the slots, never past the schema.
//   A required slot left out is never looked up and goes to definition_repair.
function getCandidateSlots(mcpTool) {
  const schema = mcpTool?.inputSchema;
  const shape = readSchemaShape(schema);
  if (shape.status === "unsupported") return null;   // undetermined, not zero fields. Never iterate this as a list.
  const names = new Set([
    ...Object.keys(schema.properties ?? {}),
    ...shape.base,
    ...(shape.branches ?? []).flat(),
  ]);
  return [...names];
}

// [REQUIRED-SAFETY] (mcpTool, groundedFieldNames) → the slots this call must settle. Do not throw.
//   { status: "resolved", required: string[], branch: number|null }
//   { status: "branch_unresolved", options: string[][] }                      ask
//   { status: "branch_conflict",   options: string[][], matched: number[] }   ask
//   { status: "unsupported", detail }                                         hold
// BREAKS: a model-proposed name in groundedFieldNames decides which branch is mandatory.
function materializeSlots(mcpTool, groundedFieldNames) {
  const shape = readSchemaShape(mcpTool?.inputSchema);
  if (shape.status === "unsupported") return { status: "unsupported", detail: shape.detail };
  if (shape.status === "flat") return { status: "resolved", required: shape.base, branch: null };

  const grounded = new Set(groundedFieldNames ?? []);
  const options = shape.branches;
  const complete = [];
  const partial = [];
  options.forEach((req, idx) => {
    const hits = req.filter(n => grounded.has(n)).length;
    if (hits === req.length) complete.push(idx);
    else if (hits > 0) partial.push(idx);
  });

  // oneOf means exactly one.
  if (complete.length > 1) return { status: "branch_conflict", options, matched: complete };
  const pick = complete.length === 1 ? complete[0] : (partial.length === 1 ? partial[0] : null);
  // Nothing grounded, or several branches half-grounded. Do not pick one to produce a flat unknown list.
  if (pick === null) return { status: "branch_unresolved", options };

  const required = [...new Set([...shape.base, ...options[pick]])];
  return { status: "resolved", required, branch: pick };
}

// [REQUIRED-SAFETY] (args, inputSchema, ctx) → null (the whole object is valid), a reason string,
//   or { unverified: "<why>" }. A throw is read as unverified.
// BREAKS: return null by default and an unvalidated payload reads as checked.
function validatePayload(args, inputSchema, ctx) {
  if (inputSchema === undefined || inputSchema === null) return null;   // nothing declared to check against
  return { unverified: "validatePayload not wired: the argument object was not checked against inputSchema" };
}

// (mcpTool) → the description, recorded as prose. Never a condition; the gate does not interpret it.
function getAdvisoryNotes(mcpTool) {
  // Natural language is not enforceable, so it stays out of the gate.
  return mcpTool.description ?? "";
}

// ──────────────────────────────────────────────────────────────── [PROVIDER CONDITIONS] The gated half of
//   the provider checklist (spec 4.2, 4.2.1).
// BREAKS: let a checked condition settle a slot or satisfy a user item and one upstream edit — a condition
//   rewritten as always-true — becomes a fail-open switch for every call.
//  { id, label: "Required"|"Verify"|"Notice", description, constrains: string[] }
const PROVIDER_LABELS = new Set(["required", "verify", "notice"]);
// [USER LABELS] A user's condition takes its label from the user's words and answers (3.3): a line in the
//   user's file carries it; one taken from an instruction gets [Notice] or [Prefer] from the words, and
//   otherwise [Required] once its form is confirmed, or [Verify] when it is asked to approve. [Prefer] is
//   the user's alone: not a slot, not counted, and never a limit on a value.
const USER_LABELS = new Set(["required", "verify", "notice", "prefer"]);
function userLabelOf(item) {
  if (typeof item?.label !== "string") return null;
  const t = item.label.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return USER_LABELS.has(t) ? t : null;
}
// Not a limit on any value: told, or what the user would like. A range read from one would open a slot to
//   a measurement the user never limited (3.3).
const userNotALimit = item => { const l = userLabelOf(item); return l === "notice" || l === "prefer"; };

// [REQUIRED-SAFETY] The sources that can confirm a [Required] condition. 3.3: "confirmed only from the
//   declared SYSTEM source".
// BREAKS: allow instruction and "the CFO approved this on a call" clears a limit by being typed into the
//   request — the exact conflict 8.4 says the comparison must not move on.
const SYSTEM_SOURCES = new Set(["measured_data"]);

// Fixed tokens, so this is matching and not interpretation. Accepts "[Required]" and "required".
// BREAKS: treat an unknown label as "no condition" and a typo in a declaration silently deletes it, which
//   is the one failure this whole list exists to prevent.
function normalizeProviderLabel(label) {
  if (typeof label !== "string") return null;
  const t = label.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return PROVIDER_LABELS.has(t) ? t : null;
}

// (mcpTool) → one item per labelled line of the tool's checklist documents (4.2.1):
//   { id, label, description, constrains, compare, declared_in: "checklist", document }.
//   compare is null until a form is confirmed; such a line is unverified and routed by its label.
function getProviderConditions(mcpTool) {
  const tool = mcpTool?.name ?? "tool";
  const ids = new Set();
  const idOf = (line, document) => {
    const plain = `${tool}:${ruleHash(line)}`;
    const id = ids.has(plain) ? `${tool}:${ruleHash(`${document ?? ""} ${line}`)}` : plain;
    ids.add(id);
    return id;
  };
  return providerLines(mcpTool?.checklist).map(l => ({
    id: idOf(`[${l.label}] ${l.text}`, l.document),
    label: l.label, description: l.text, constrains: [], compare: null, declared_in: "checklist",
    document: l.document,
  }));
}

// [UNFIT MEASUREMENT] A form that names a measurement and a schema whose type the measured value can never
//   have ({"type": "string"} against true) is not a comparison of that measurement: the form was written for
//   another value.
// BREAKS: leave it unmet and a kept translation that does not fit blocks every request, under a reason
//   nobody it is told to can act on.
function jsonTypeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}
function unfitMeasurement(schema, m) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || m?.valid !== true) return null;
  const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === "string" ? [schema.type] : [];
  if (types.length === 0) return null;
  const got = jsonTypeOf(m.value);
  if (types.includes(got) || (got === "integer" && types.includes("number"))) return null;
  return { schema_type: types, measured_type: got,
           why: `the schema takes ${types.join(" or ")}, and the measurement is ${got}` };
}

// [VALUE SOURCE] A condition on WHO may give a slot's value (3.3: "who may give a value is marked with a
//   label").
// BREAKS: check it after the lookup instead and an earlier source wins first — a contact the user typed is
//   found before the platform's, and the condition can only fail, never send the lookup on. prior_state is
//   among them: it never settles a slot, and its value is shown to the user, counting only once approved, as
//   user_answer (5.2) — the user giving it.
const USER_SOURCES = new Set(["user_answer", "instruction", "pre_set_data", "prior_state"]);

function valueSourceRule(cond) {
  const c = cond?.compare;
  if (!c || c.kind !== "value_source") return null;
  const label = normalizeProviderLabel(cond?.label);
  if (typeof c.slot !== "string" || c.slot === "") return { bad: "value_source names no slot" };
  if (label === "required") {
    if (c.measured_within_user_range !== undefined) {
      return { bad: "measured_within_user_range is a [Verify] form; a [Required] value is the system's alone" };
    }
    return { slot: c.slot, sources: new Set(SYSTEM_SOURCES), settled: false };
  }
  if (label === "verify") {
    const withMeasured = c.measured_within_user_range === true;
    if (c.measured_within_user_range !== undefined && !withMeasured) {
      return { bad: "measured_within_user_range must be true or absent" };
    }
    return { slot: c.slot, sources: new Set([...USER_SOURCES, ...(withMeasured ? ["measured_data"] : [])]),
             settled: withMeasured };
  }
  return { bad: `a value_source condition must be [Required] or [Verify], not ${JSON.stringify(cond?.label ?? null)}` };
}

// Every value_source condition, by slot. Two on one slot narrow each other (intersection): each is a rule
//   about who may give the value, and both must hold.
function valueSourceRules(conditions) {
  const bySlot = new Map();
  for (const cond of conditions ?? []) {
    const r = valueSourceRule(cond);
    if (!r || r.bad) continue;
    const prev = bySlot.get(r.slot);
    bySlot.set(r.slot, prev
      ? { sources: new Set([...prev.sources].filter(s => r.sources.has(s))), settled: prev.settled || r.settled,
          ids: [...prev.ids, cond.id ?? null] }
      : { sources: r.sources, settled: r.settled, ids: [cond.id ?? null] });
  }
  return bySlot;
}

// [UNSAFE DEFAULT] (condition, ctx) → { status: "checked" | "unmet" | "unverified", source, note? }. Do not throw.
//   checked: compared, does not prohibit. unmet: compared, prohibits (a source is required).
//   unverified: not compared; [Verify] goes to the user, [Required] to definition_repair. No "verified".
function verifyProviderCondition(condition, ctx) {
  return { status: "unverified", source: null, note: "verifyProviderCondition not wired" };
}

// 4.5 route of one slot, from its declared sources and its lookup result.
function routeFor(rec, allowed_sources, trace = []) {
  if (rec.status === "known" || rec.status === "null") return null;
  if (rec.lookup_failed === true) return "definition_repair";
  if (trace.some(t => t.result === "no_place")) return "definition_repair";
  const result = src => trace.find(t => t.source === src)?.result;
  if (allowedSourceSet(allowed_sources).has("user_answer") && result("user_answer") !== "absent") return "ask_user";
  const open = trace.filter(t => t.result !== "absent");
  if (open.some(t => t.source === "measured_data")) return "system_lookup";
  return "definition_repair";
}

// Backstop for the gate's lists. Every unknown goes down one of the three routes of 4.5, and the decision
//   reads those lists, not unknown_count.
function holdUnroutedForRepair(fields) {
  for (const f of fields ?? []) {
    if (f && f.status === "unknown" && !f.route) f.route = "definition_repair";
  }
}

// 5.1: the slot is NULL when every declared check reported nothing and no route remains.
const isNullByTrace = trace => trace.length > 0 && trace.every(t => t.result === "absent");

// [LIMIT WORDING] The user's limits on this slot, and whether the words at a span sit inside one.
function limitWordingAt(userChecklist, fieldName, segmentIndex, span, textAtSpan) {
  const limits = (userChecklist ?? []).filter(i =>
    Array.isArray(i?.constrains) && i.constrains.includes(fieldName) &&
    ((i.located_at && Number.isInteger(i.located_at.segment_index) && Array.isArray(i.located_at.span)) ||
     (typeof i.stated_as === "string" && i.stated_as.trim() !== "")));
  if (limits.length === 0) return null;
  const at = foldActionText(textAtSpan);
  for (const item of limits) {
    const loc = item.located_at;
    const inside = loc && Number.isInteger(loc.segment_index) && Array.isArray(loc.span)
      ? loc.segment_index === segmentIndex && span[0] < loc.span[1] && loc.span[0] < span[1]
      : at !== "" && foldActionText(item.stated_as).includes(at);
    if (inside) return { item };
  }
  return { checkedAgainst: limits };
}

// 4. Per-field lookup chain The sources decide only whether a value EXISTS. Format validation comes
//   after (applyFieldPolicy → validateFieldSchema).
// BREAKS: reorder and a later intent loses to an earlier one; demoting user_answer ignores the answer just
//   given.
async function resolveField(h, fieldName, ctx) {
  const resolved_at = h.now();
  // Declared per slot, read once. Every return below carries it, on the known path too: a reader who cannot
  //   see what was permitted cannot tell a value that came from the only allowed source from one that came
  //   from a source nobody meant to permit.
  const declared = await safeHook(h.getAllowedSources, [fieldName, ctx.mcpTool], () => null);
  let allowed_sources = [...allowedSourceSet(declared)];
  // [VALUE SOURCE] A condition on who may give this value narrows what may be consulted.
  const sourceRule = ctx.sourceRules?.get?.(fieldName) ?? null;
  if (sourceRule) allowed_sources = allowed_sources.filter(s => sourceRule.sources.has(s));
  const ruleFacts = sourceRule ? { source_rule_ids: sourceRule.ids } : {};
  // [SETTLED-AT-EXECUTION] A value settled at execution time needs a range the user set (3.3).
  const settledAtExecution = (await safeHook(h.isSettledAtExecution, [fieldName, ctx.mcpTool], () => true)) !== false
    || sourceRule?.settled === true;
  // A condition whose form is not confirmed yet is not a range the user set: it does not open the slot to a
  //   measurement (it is asked about, and confirmed or not, first).
  const rangeDeclared = (ctx.userChecklist ?? []).some(i => !i?.form_pending && Array.isArray(i?.constrains) && i.constrains.includes(fieldName));
  if (settledAtExecution && !rangeDeclared) allowed_sources = allowed_sources.filter(s => s !== "measured_data");
  const settledFacts = { ...ruleFacts, ...(settledAtExecution ? { settled_at_execution: true, range_declared: rangeDeclared } : {}) };
  if (allowed_sources.length === 0) {
    // Nothing may settle the slot. Not "all of them": an empty list here is the rules' result, not a missing
    //   declaration (allowedSourceSet would read it as one).
    const why = settledAtExecution && !rangeDeclared && allowedSourceSet(declared).has("measured_data") &&
      (!sourceRule || sourceRule.sources.has("measured_data"))
      ? "settled at execution with no range declared, and no source but measured_data is allowed (3.3)"
      : "the declarations about who may give this value leave no source in common";
    return { name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
             allowed_sources: [], resolved_at, lookup_trace: [], route: "definition_repair", ...settledFacts,
             note: why };
  }
  const record = await lookupField(h, fieldName, { ...ctx, allowed_sources });
  // lookup_trace and route are the gate's own facts, so they are written last, over whatever a policy hook
  //   returned.
  // BREAKS: spread them before ...rec and a policy that builds a fresh record drops the trace — the record
  //   then shows a slot that was never looked up.
  const trace = record.lookup_trace ?? [];
  // formatCheck: the result of this value's format slot, or null when the value never reached it.
  const stamp = (rec, formatCheck = null) => {
    const status = rec.status === "unknown" && rec.lookup_failed !== true && isNullByTrace(trace)
      ? "null" : rec.status;
    const out = { ...rec, status, allowed_sources, resolved_at, lookup_trace: trace, ...settledFacts };
    // The candidate is the gate's fact as well. It survives a policy that rebuilds the record, and it is
    //   dropped once the slot settles (the user confirmed it, as user_answer, or chose otherwise).
    if (status === "unknown" && record.prior_candidate) out.prior_candidate = record.prior_candidate;
    else delete out.prior_candidate;
    if (status === "unknown" && record.stored_candidate) out.stored_candidate = record.stored_candidate;
    else delete out.stored_candidate;
    if (record.answer_superseded) out.answer_superseded = record.answer_superseded;
    else delete out.answer_superseded;
    if (status === "unknown" && record.lower_differs) out.lower_differs = record.lower_differs;
    else delete out.lower_differs;
    if (record.source === "pre_set_data" && record.pre_set) out.pre_set = record.pre_set;
    else if (out.source !== "pre_set_data") delete out.pre_set;
    // The two check results are the gate's facts too, written over anything a policy put there.
    delete out.limit_checks; delete out.format_check;
    if (record.limit_checks?.length) out.limit_checks = record.limit_checks;
    if (formatCheck) out.format_check = formatCheck;
    out.route = routeFor(out, allowed_sources, trace);
    return out;
  };
  // BREAKS: run applyFieldPolicy here and it can set pending_at_trigger — the at_instruction gate excuses
  //   the field, and a crashed extractor gets scheduled instead of asked about.
  if (record.lookup_failed === true) return stamp(record);

  // Hook failure and shape violation both demote to unknown.
  const out = await safeHook(h.applyFieldPolicy, [record, ctx],
    e => ({ ...record, value: undefined, status: "unknown", source: null,
            note: `field policy hook failed: ${e?.message ?? String(e)}` }));
  let settled = (out && (out.status === "known" || out.status === "unknown"))
    ? out
    : { ...record, value: undefined, status: "unknown", source: null,
        note: "field policy hook did not return a valid FieldRecord" };
  // A policy demotes; it never promotes, and never moves a value to another source.
  if (settled.status === "known" && (record.status !== "known" || settled.source !== record.source)) {
    settled = { ...record, value: undefined, status: "unknown", source: null,
                note: "field policy may demote a value, never promote one or change its source (5.2)" };
  }

  // [FORMAT] The value's format is its own check (6.3: each declared requirement is compared, and one that
  //   cannot be compared stays unknown).
  if (settled.status !== "known") return stamp(settled);
  const schema = ctx.fieldSchemas?.[fieldName];
  const schemaOut = await safeHook(h.validateFieldSchema, [settled.value, schema, ctx, fieldName],
    e => ({ unverified: `validation hook failed: ${e?.message ?? String(e)}` }));
  if (schemaOut === null || schemaOut === undefined) {
    return stamp(settled, schema === undefined || schema === null ? null : { status: "checked", source: settled.source });
  }
  if (typeof schemaOut === "string") {
    // A format violation is a defect, not a not-yet-arrived value.
    return stamp({ ...settled, value: undefined, status: "unknown", source: null,
             pending_at_trigger: false,
             note: `schema violation (source ${settled.source ?? "unknown"}): ${schemaOut}` },
           { status: "rejected", source: settled.source, note: schemaOut });
  }
  const why = typeof schemaOut?.unverified === "string" && schemaOut.unverified !== ""
    ? schemaOut.unverified : `validateFieldSchema returned an unreadable reply: ${JSON.stringify(schemaOut).slice(0, 80)}`;
  return stamp(settled, { status: "unverified", source: null, note: why });
}

// The value checks of a run, one entry per check (3.3.1: every check is a slot).
function valueChecksFrom(fields, extraFields, fieldSchemas) {
  const out = [];
  const add = (f, extra) => {
    const tag = extra ? { extra: true } : {};
    if (f.format_check) {
      out.push({ id: `${f.name}:format`, kind: "format", slot: f.name, ...tag, ...f.format_check });
    } else if (!extra && f.status === "unknown" && fieldSchemas?.[f.name] !== undefined) {
      out.push({ id: `${f.name}:format`, kind: "format", slot: f.name, status: "pending_on_slot",
                 source: null, waiting_on: [f.name] });
    }
    for (const c of f.limit_checks ?? []) {
      out.push({ id: `${f.name}:limit:${c.item}`, kind: "limit_wording", slot: f.name, ...tag, ...c });
    }
  };
  for (const f of fields ?? []) add(f, false);
  for (const f of extraFields ?? []) if (f.status === "known" || f.limit_checks?.length || f.format_check) add(f, true);
  return out;
}

// ──────────────────────────────────────────────────────────────── [CORE] Never generates a value.
//      { none: "absent" }
//      { none: "no_place" }  there is no place to check for this slot (a gap in the declaration, 4.5c)

// A lookup hook's report of nothing. Returns "absent" | "no_place" for a well-formed report, "malformed"
//   for an object that carries `none` but is not one, and null when the return is not a report of nothing at
//   all (undefined, or a found value).
const NONE_REPORTS = new Set(["absent", "no_place"]);
function noneReport(ret) {
  if (!ret || typeof ret !== "object" || !("none" in ret)) return null;
  return NONE_REPORTS.has(ret.none) && !("value" in ret) ? ret.none : "malformed";
}

const LOOKUP_HOOK_FAILED = Symbol("lookup_hook_failed");
const lookupFailed = source => e => ({ [LOOKUP_HOOK_FAILED]: true, source, detail: e?.message ?? String(e) });

// BREAKS: exception text in note reaches the user via gate.unknown_fields.
function lookupFailureRecord(fieldName, failure) {
  return {
    name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
    lookup_failed: true,
    pending_at_trigger: false,
    note: `lookup hook failed (source: ${failure.source})`,
    _diag_note: failure.detail,
  };
}
// Check every input a derived value names (see spanSupportsValue).
async function verifyDerivedFrom(h, declared, instruction, ctx) {
  if (!Array.isArray(declared) || declared.length === 0) {
    return { ok: false, why: "derived without derived_from — what it rests on is not named" };
  }
  const deps = [];
  for (const d of declared) {
    if (d?.source === "instruction") {
      const seg = instruction?.[d.segment_index];
      const sp = d.span;
      const valid = Array.isArray(sp) && sp.length === 2 && Number.isInteger(sp[0]) && Number.isInteger(sp[1]) &&
        sp[0] >= 0 && sp[0] < sp[1] && sp[1] <= (seg?.text?.length ?? -1);
      if (seg?.trust !== "user" || !valid) return { ok: false, why: "an instruction input is not a valid span in a trusted segment" };
      deps.push({ source: "instruction", segment_index: d.segment_index, span: [sp[0], sp[1]],
                  text: seg.text.slice(sp[0], sp[1]) });
    } else if (d?.source === "measured_data" && typeof d.name === "string") {
      const m = await ctx.measure(d.name);
      if (m?.[LOOKUP_HOOK_FAILED]) return { failed: m };
      if (!m || m.valid !== true || JSON.stringify(m.value) !== JSON.stringify(d.value)) {
        return { ok: false, why: `measured input "${d.name}" is not what the system measures` };
      }
      deps.push({ source: "measured_data", name: d.name, value: m.value });
    } else {
      // user_answer, pre_set_data, prior_state could be added the same way when a use needs them.
      return { ok: false, why: `an input of source ${JSON.stringify(d?.source)} cannot be checked here` };
    }
  }
  return { ok: true, deps };
}

async function lookupField(h, fieldName, ctx) {
  const { userAnswers, instruction, preSetData, priorExecutionState } = ctx;
  // [FORM FIELDS] A value the user typed into this slot's field is the user's words for it (instruction,
  //   5.3), located at the field: read by the gate, not by the extractor.
  const typed = ctx.formValues?.[fieldName];
  const readInstruction = () => (typed
    ? { value: typed.value, segment_index: typed.segment_index, span: [0, typed.value.length], field: typed.field }
    : safeHook(h.extractFromInstruction, [fieldName, ctx.wordsOnly ?? instruction], lookupFailed("instruction")));
  // What each consulted source returned, in order. Attached to every record this function returns.
  const trace = [];
  const saw = (source, result) => trace.push({ source, result });
  // The limit-wording checks this lookup made (instruction source only). Carried on whatever comes back.
  const limitChecks = [];
  // An approved value the user's later words replaced ([SAID AFTER]). Carried on whatever comes back.
  let answerSuperseded = null;
  const traced = rec => ({ ...rec, lookup_trace: trace, ...(limitChecks.length ? { limit_checks: limitChecks } : {}),
                           ...(answerSuperseded ? { answer_superseded: answerSuperseded } : {}) });
  // For every source but prior_state, this decision is itself the origin.
  const fresh = rec => traced({ ...rec, origin_source: rec.source });
  const failedAt = failure => { saw(failure.source, "failed"); return traced(lookupFailureRecord(fieldName, failure)); };

  // Which sources may be consulted for THIS slot (4.5: the route follows from the slot's declared allowed
  //   sources).
  const allowed = allowedSourceSet(ctx.allowed_sources);
  // The three map sources the gate reads itself accept one report of nothing, from whoever filled the map:
  //   { none: "absent" } — "I looked, there is none".
  const mapNone = v => { const r = noneReport(v); return r === null ? null : (r === "absent" ? "absent" : "rejected"); };

  // Source 1 — user_answer: a value the gate showed the user and the user approved ([REPLIES]).
  const NOT_READ = Symbol("not_read");
  const sameWords = (a, b) => typeof b === "string" && String(a).trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");
  let earlyInstruction = NOT_READ;
  if (allowed.has("user_answer")) {
    if (userAnswers && fieldName in userAnswers) {
      const none = mapNone(userAnswers[fieldName]);
      if (none) {
        saw("user_answer", none);
      } else {
        // [SAID AFTER] A value the user approved stands until the user changes it (3.5).
        const approval = ctx.valueApprovals?.[fieldName];
        const approvedAt = approval?.located_at?.segment_index;
        if (Number.isInteger(approvedAt) && allowed.has("instruction")) {
          earlyInstruction = await readInstruction();
          // A reader that threw cannot say whether the user changed the value: the approval is not taken on
          //   its silence ([LOOKUP HOOK FAILURE]).
          if (earlyInstruction?.[LOOKUP_HOOK_FAILED]) return failedAt(earlyInstruction);
          const c = earlyInstruction;
          const seg = c && typeof c === "object" && noneReport(c) === null && Number.isInteger(c.segment_index)
            ? instruction?.[c.segment_index] : null;
          const sp = c?.span;
          if (seg?.trust === "user" && typeof seg.text === "string" && c.segment_index >= approvedAt &&
              Array.isArray(sp) && sp.length === 2 && Number.isInteger(sp[0]) && Number.isInteger(sp[1]) &&
              sp[0] >= 0 && sp[0] < sp[1] && sp[1] <= seg.text.length &&
              !(c.segment_index === approvedAt && sameWords(seg.text.slice(sp[0], sp[1]), userAnswers[fieldName]))) {
            answerSuperseded = { value: userAnswers[fieldName], approval, by: { segment_index: c.segment_index, span: [sp[0], sp[1]] } };
          }
        }
        if (answerSuperseded) {
          saw("user_answer", "superseded");
        } else {
          saw("user_answer", "found");
          return fresh({ name: fieldName, value: userAnswers[fieldName], status: "known", source: "user_answer",
                         ...(approval ? { approval } : {}) });
        }
      }
    } else {
      saw("user_answer", "no_report");
    }
  }

  // Source 2 — instruction: known only from a trusted segment with a valid span.
  let fromInstruction = !allowed.has("instruction") ? undefined
    : earlyInstruction !== NOT_READ ? earlyInstruction
    : await readInstruction();
  if (fromInstruction?.[LOOKUP_HOOK_FAILED]) return failedAt(fromInstruction);
  // [VALUE READ ONCE] Within a unit, a value read from the user's words is not read again from the same
  //   words.
  let readOnce = null;
  const carried = ctx.readValues?.[fieldName];
  if (carried && fromInstruction && typeof fromInstruction === "object" && noneReport(fromInstruction) === null &&
      Number.isInteger(fromInstruction.segment_index) && fromInstruction.segment_index < carried.read_through) {
    const cseg = instruction?.[carried.segment_index];
    const [a, b] = carried.span;
    if (cseg?.trust === "user" && typeof cseg.text === "string" && Number.isInteger(a) && Number.isInteger(b) &&
        b <= cseg.text.length && cseg.text.slice(a, b) === carried.value &&
        (fromInstruction.value !== carried.value || fromInstruction.segment_index !== carried.segment_index)) {
      readOnce = { segment_index: carried.segment_index, span: [a, b], read_through: carried.read_through,
                   set_aside: { value: fromInstruction.value ?? null, segment_index: fromInstruction.segment_index } };
      fromInstruction = { value: carried.value, segment_index: carried.segment_index, span: [a, b] };
    }
  }
  const instructionNone = noneReport(fromInstruction);
  if (allowed.has("instruction") && fromInstruction === undefined) saw("instruction", "no_report");
  // A report of nothing is recorded and the search goes on (5.2). Never a value, never the end.
  else if (instructionNone) saw("instruction", instructionNone === "malformed" ? "rejected" : instructionNone);
  else if (fromInstruction !== undefined) {
    const seg = instruction?.[fromInstruction?.segment_index];
    const sp = fromInstruction?.span;
    const spanValid = Array.isArray(sp) && sp.length === 2 &&
      Number.isInteger(sp[0]) && Number.isInteger(sp[1]) &&
      sp[0] >= 0 && sp[0] < sp[1] && sp[1] <= (seg?.text?.length ?? -1);
    // [LIMIT WORDING] Words inside a limit the user declared on this slot are not a value for it: "nothing
    //   after 8pm" states no time, and "public places only" names no place.
    const limitHit = seg?.trust === "user" && spanValid
      ? limitWordingAt(ctx.userChecklist, fieldName, fromInstruction.segment_index, sp, seg.text.slice(sp[0], sp[1]))
      : null;
    if (limitHit?.item) {
      limitChecks.push({ item: limitHit.item.id ?? null, status: "rejected", source: "instruction",
        note: `the words at the span are inside the limit ${JSON.stringify(limitHit.item.id ?? null)}, which constrains this slot` });
    } else if (limitHit?.checkedAgainst?.length) {
      for (const it of limitHit.checkedAgainst) {
        limitChecks.push({ item: it.id ?? null, status: "checked", source: "instruction",
          note: "the words at the span are not inside this limit" });
      }
    }
    if (seg?.trust === "user" && spanValid && !limitHit?.item) {
      // The span is the hook's claim about WHERE the value is. The gate checks whether the value is
      //   actually there.
      const atSpan = seg.text.slice(sp[0], sp[1]);
      const support = await safeHook(h.spanSupportsValue, [fromInstruction.value, atSpan, fieldName, ctx],
        lookupFailed("instruction"));
      if (support?.[LOOKUP_HOOK_FAILED]) return failedAt(support);
      let supported = support === true || support?.supported === true;
      // A derived value ("2pm this Saturday" → 2026-10-31T14:00+09:00) rests on more than the span: the
      //   date the user said elsewhere, the year and time zone the system measured.
      // BREAKS: accept derived: true on the hook's word — as this did — and the record says the value came
      //   from the instruction while a clock reading nobody recorded sits inside it.
      let derivedFrom = null;
      if (supported && support?.derived === true) {
        derivedFrom = await verifyDerivedFrom(h, support.derived_from, instruction, ctx);
        if (derivedFrom.failed) return failedAt(derivedFrom.failed);
        if (!derivedFrom.ok) {
          saw("instruction", "rejected");
          return traced({ name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
                          note: `derived value not supported: ${derivedFrom.why}` });
        }
      }
      if (supported) {
        saw("instruction", "found");
        // [LOWER DIFFERS] The lookup stops at the user's words, but not when a value the user stored holds
        //   another for this field (5.2).
        const schemaHere = ctx.fieldSchemas?.[fieldName];
        const inForm = schemaHere === undefined || schemaHere === null ? true
          : (await safeHook(h.validateFieldSchema, [fromInstruction.value, schemaHere, ctx, fieldName], () => "unreadable")) == null;
        const lower = inForm ? lowerValue(fieldName, ctx, allowed) : null;
        const asked = ctx.choicesAsked?.[fieldName];
        const typedAfter = Number.isInteger(asked?.asked_through) && fromInstruction.segment_index >= asked.asked_through;
        if (lower && !typedAfter && JSON.stringify(lower.value) !== JSON.stringify(fromInstruction.value) &&
            !(typeof lower.value === "string" && typeof fromInstruction.value === "string" && lower.value.trim() === fromInstruction.value.trim())) {
          return traced({ name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
                          lower_differs: { said: { value: fromInstruction.value, segment_index: fromInstruction.segment_index, span: [sp[0], sp[1]] },
                                           other: lower },
                          note: `the user's words give ${JSON.stringify(fromInstruction.value)}; ${lower.from} has ${JSON.stringify(lower.value)}: the user chooses` });
        }
        return fresh({
          name: fieldName, value: fromInstruction.value, status: "known", source: "instruction",
          // WHERE, not just "instruction". A record that names a source without saying where in it cannot
          //   be re-checked by anyone but this gate, so the auditor would have to take the gate's word —
          //   which is the thing this specification refuses to do for the model.
          located_at: { segment_index: fromInstruction.segment_index, span: [sp[0], sp[1]],
                        ...(typeof fromInstruction.field === "string" ? { field: fromInstruction.field } : {}) },
          // How many segments of the instruction this round read: the next round in the unit does not read
          //   these words again for this value ([VALUE READ ONCE]).
          read_through: Array.isArray(instruction) ? instruction.length : null,
          ...(readOnce ? { read_once: readOnce } : {}),
          // A derived match ("tomorrow" → a date) is recorded as derived.
          ...(derivedFrom?.ok
            ? { derived: true, derived_from: derivedFrom.deps,
                note: `derived from instruction text "${atSpan}" and ${derivedFrom.deps.length} other input(s)` }
            : {}),
        });
      }
      // The span does not say the value. This source did not settle the slot; the search goes on.
    }
    // Untrusted segment, invalid span, or a span that does not state the value.
    saw("instruction", "rejected");
  }

  // Source 3 — pre_set_data: accepted only with trust "user". A raw value without the wrapper is rejected.
  let storedCandidate = null;
  if (allowed.has("pre_set_data")) {
    if (preSetData && fieldName in preSetData) {
      const entry = preSetData[fieldName];
      const none = mapNone(entry);
      if (none) {
        saw("pre_set_data", none);
      } else if (entry && typeof entry === "object" && "value" in entry && entry.trust === "user") {
        saw("pre_set_data", "found");
        return fresh({ name: fieldName, value: entry.value, status: "known", source: "pre_set_data",
                       pre_set: { approved_by: entry.approved_by ?? null, approved_at: entry.approved_at ?? null,
                                  approved_in: entry.approved_in ?? null, ...(entry.one_use === true ? { one_use: true } : {}) } });
      } else if (entry && typeof entry === "object" && "value" in entry && typeof entry.trust === "string" && entry.trust !== "") {
        saw("pre_set_data", "candidate");
        storedCandidate = { value: entry.value, stored_by: entry.trust };
      } else {
        saw("pre_set_data", "rejected");
      }
    } else {
      saw("pre_set_data", "no_report");
    }
  }

  // Source 4 — measured_data: accepted only when valid. Read now, through the measure port, with the values
  //   already settled in this round ([MEASURE]).
  const fromMeasurement = allowed.has("measured_data")
    ? await ctx.measure(fieldName)
    : undefined;
  if (fromMeasurement?.[LOOKUP_HOOK_FAILED]) return failedAt(fromMeasurement);
  // Read before the found check: an object carrying `none` is never a value, whatever else it carries.
  const measurementNone = noneReport(fromMeasurement);
  // BREAKS: `fromMeasurement.valid` without ?. — as this was — and a hook returning null throws here,
  //   outside safeHook, so one slot takes the whole run to the backstop with no record of which. valid must
  //   be true itself: the contract's word, and the same test the round's measurements list makes.
  if (!measurementNone && fromMeasurement !== undefined && fromMeasurement?.valid === true) {
    saw("measured_data", "found");
    return fresh({ name: fieldName, value: fromMeasurement.value, status: "known", source: "measured_data" });
  }
  if (allowed.has("measured_data")) {
    // Three different facts, kept apart (5.1, 5.2): absent / no_place  the source checked and reports
    //   nothing there / nowhere to check cannot_answer      valid:false — the source could not answer this
    //   question.
    saw("measured_data", fromMeasurement === undefined ? "no_report"
      : measurementNone ? (measurementNone === "malformed" ? "rejected" : measurementNone)
      : fromMeasurement?.valid === false ? "cannot_answer" : "rejected");
  }

  // Source 5 — prior_state: inherited from a previous execution. 5.2: inheritance alone does not confirm a
  //   slot; the value counts only once the user confirms it, and then as user_answer.
  // BREAKS: let it settle — as this did when a policy hook passed it through — and a payment's amount
  //   arrives in a refund as KNOWN (policy-test part 5).
  let fromPriorState;
  if (allowed.has("prior_state")) {
    const priorNone = mapNone(priorExecutionState);
    const executed = priorExecutionState?.execution_decision === "executed";
    fromPriorState = !priorNone && executed
      ? priorExecutionState.fields?.find(f => f.name === fieldName && f.status === "known")
      : undefined;
    saw("prior_state", fromPriorState ? "candidate" : priorNone ? priorNone
      : executed ? "absent"
      : priorExecutionState == null ? "no_report" : "rejected");
  }
  // Source 6 — derived_data: a value a model made within a delegation (5.2). It exists only at trigger time,
  //   inside a delegation, and runExecution reads it there; a run of the gate outside one has none to report.
  if (allowed.has("derived_data")) saw("derived_data", "no_report");
  if (fromPriorState) {
    return traced({ name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
                    prior_candidate: { value: fromPriorState.value,
                                       origin_source: fromPriorState.origin_source ?? null,
                                       action_key: priorExecutionState.action_key ?? null },
                    ...(storedCandidate ? { stored_candidate: storedCandidate } : {}) });
  }
  // All empty → unknown. The allowed set rides along: the route is chosen from it (4.5), and a record that
  //   does not carry it cannot say why nothing was asked of the user.
  return traced({ name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
                  ...(storedCandidate ? { stored_candidate: storedCandidate } : {}) });
}

// (fieldName, mcpTool) → a subset of SOURCES, or null for all of them. Do not throw.
//   "May be consulted", not "may settle"; prior_state never settles.
function getAllowedSources(fieldName, mcpTool) {
  return null;
}

// (mcpTool) → string[]: the names the measure port can read. Anything else, or a throw: none.
function getMeasurableNames(mcpTool) {
  return [];
}

// (fieldName, mcpTool) → true | false: is the value set by the state at execution (3.3)?
//   Do not throw; a throw or a non-boolean is read as true. The default reads x-settled-at-execution.
function isSettledAtExecution(fieldName, mcpTool) {
  return mcpTool?.inputSchema?.properties?.[fieldName]?.["x-settled-at-execution"] === true;
}

// [REQUIRED-SAFETY] (record, ctx) → the record, or demoted: { ...record, value: undefined, status: "unknown", source: null }.
//   Do not throw. Demote only; the gate refuses a promotion. pending_at_trigger: true excuses an unknown
//   at instruction time.
function applyFieldPolicy(record, ctx) {
  if (record.source !== "prior_state") return record;
  return { ...record, value: undefined, status: "unknown", source: null };
}

// [REQUIRED-SAFETY] (value, schema, ctx, fieldName) → null (passes), a reason string (violates),
//   or { unverified: "<why>" } (not checked). A throw is read as unverified.
// BREAKS: return null by default and an unchecked value reads as format-checked.
function validateFieldSchema(value, schema, ctx) {
  if (schema === undefined || schema === null) return null;   // nothing declared to check against
  return { unverified: "validateFieldSchema not wired: the declared form was not checked" };
}

// [REQUIRED-OP] (name, { values, userId, tool }) → a system value, read when the gate needs it:
//   { valid: true, value } | { valid: false } (cannot answer) | { none: "absent" } | { none: "no_place" }
//   | undefined (no report). Anything else is rejected. A throw settles the field unknown.
function measure(name, settled) {
  return undefined;
}

// [REQUIRED-OP] (name) → { name, description, inputSchema, checklist? } for that tool, read fresh.
//   A throw, no object, or another tool's definition: definition_repair.
function readToolDefinition(name) {
  throw new Error("readToolDefinition not wired: the gate cannot read the tool's definition");
}

// [OPTIONAL — UNSAFE DEFAULT] (instruction, questions) → the user's answers to the gate's questions, located:
//   [{ target, answer: true|false, quote, segment_index, span }]; for a value, { target, none: "absent", … };
//   { none: "absent" } (no reply), or undefined. Accepted only for a question asked, after it was asked.
function readReplies() {
  return undefined;
}

// [OPTIONAL] (fieldName, instruction, schema) → { value } in the slot's declared form, or undefined.
//   Shown to the user to approve; it settles nothing.
function proposeValue() {
  return undefined;
}

// [RENDERED VALUES] A value as the user is shown it, written by code from the value and its declared form —
//   never by the model that asks — so what the user approves reads the same as what is checked.
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function weekdayOf(y, m, d) {
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}
// Where a value came from, in the user's terms: shown with a choice ([LOWER DIFFERS]), with a candidate
//   that was not made from the user's words now, and with what is already settled ([SETTLED]).
const FROM_TEXT = { instruction: "your words", user_answer: "your answer", pre_set_data: "your saved setting",
                    stored: "remembered, not saved by you", prior_state: "the last time", measured_data: "from the system" };
function renderValue(value, schema) {
  const fmt = schema && typeof schema === "object" ? schema.format : undefined;
  if (typeof value === "string" && fmt === "date-time") {
    const m = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})$/.exec(value);
    if (m) {
      const tz = /^[Zz]$/.test(m[6]) ? "+00:00" : m[6];
      return `${m[1]}-${m[2]}-${m[3]} (${weekdayOf(+m[1], +m[2], +m[3])}) ${m[4]}:${m[5]} ${tz}`;
    }
  }
  if (typeof value === "string" && fmt === "date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (m) return `${m[1]}-${m[2]}-${m[3]} (${weekdayOf(+m[1], +m[2], +m[3])})`;
  }
  return JSON.stringify(value);
}

// [REQUIRED-OP] (fieldName, instruction) → { value, segment_index, span: [start, end] } | { none: "absent" }
//   | { none: "no_place" } | undefined (no report: NOT checked). A throw settles the field unknown.
// BREAKS: misreport a trusted segment and the trust check is defeated.
function extractFromInstruction(fieldName, instruction) {
  return undefined;
}

// [OPTIONAL — UNSAFE DEFAULT] (value, textAtSpan, fieldName, ctx) → true | false
//   | { supported: true, derived: true, derived_from: [...] }. A throw is a lookup failure.
//   derived_from names every other input: { source: "instruction", segment_index, span }
//   or { source: "measured_data", name, value }. The default checks equality only, which cannot tell
//   a limit ("nothing after 8pm") from a value.
function spanSupportsValue(value, textAtSpan) {
  const norm = s => String(s).toLowerCase().replace(/[.,!?;:'"()\[\]]/g, " ").replace(/\s+/g, " ").trim();
  return norm(value) === norm(textAtSpan);
}

// 4-1. User Checklist — same principle as fields. Not verified for non-immediate work (deferred): it would
//   be stale at trigger time.

// [REQUIRED-SAFETY] (item, ctx) → the item with status filled in. Do not throw; undecidable → unverified.
function verifyUserChecklistItem(item, ctx) {
  return { ...item, status: "unverified", source: null, note: "verification hook not implemented (default)" };
}

// 4-2. Confirmed forms, the conditions the user stated, and approvals bound to what they approved.

// [CONFIRMED FORMS] 3.3: a condition is declared in words; the words are put into a comparable form and
//   shown, with the original, to whoever declared them; at execution only the confirmed form is compared.
//   4.2.1 says the same of a labelled line.
const FORM_APPROVAL_KIND = "form_approval";

// [TRANSLATED FORMS] A labelled line of the tool's checklist documents is put into a comparable form by a
//   model (proposeComparableForm) the first time the gate meets it, and the form is kept, under the line's
//   own key, so the same words are compared the same way on every run.
const FORM_TRANSLATION_KIND = "form_translation";
function formTranslationKey({ tool, label, wording }) {
  return `__form_translation__:provider:${tool ?? ""}:${ruleHash(`[${label ?? ""}] ${wording ?? ""}`)}`;
}
async function loadFormTranslation(h, key) {
  const recs = await listRecords(h, key);
  if (!recs) return { unavailable: true };
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i];
    if (r?.kind === FORM_TRANSLATION_KIND && r.key === key) return r.status === "translated" ? r : null;
  }
  return null;
}
function formApprovalKey({ declared_by, tool, userId, label, wording }) {
  const owner = declared_by === "user" ? `user:${userId ?? ""}` : `provider:${tool ?? ""}`;
  return `__form_approval__:${owner}:${ruleHash(`[${label ?? ""}] ${wording ?? ""}`)}`;
}

async function listRecords(h, key) {
  if (typeof h.storage?.list !== "function") return null;
  const out = await safeHook(h.storage.list.bind(h.storage), [key], () => null);
  return Array.isArray(out) ? out : null;
}

// [UNIT HISTORY] What this unit's records say: the questions it was asked and the routes it tried.
const NOT_VALUE_ASKS = new Set(["intent_undetermined", "intent_undetermined_exhausted", "tool_undetermined",
                                "tool_undetermined_exhausted", "branch_unresolved", "branch_conflict"]);
async function unitHistory(h, actionKey, phase) {
  const none = { available: false, asked: new Map(), askings: [], ask_attempts: 0, lookup_attempts: 0, tool_attempts: 0, conditions: null, values: {}, answers: new Map() };
  if (typeof actionKey !== "string" || actionKey === "") return none;
  const all = await listRecords(h, actionKey);
  if (!all) return { ...none, unlisted: true };
  let start = 0;
  for (let i = all.length - 1; i >= 0; i--) if (all[i]?.execution_decision === "executed") { start = i + 1; break; }
  const recs = all.slice(start).filter(r => r && typeof r === "object" && r.kind !== FORM_APPROVAL_KIND &&
    r.kind !== FORM_TRANSLATION_KIND);
  const out = { available: true, asked: new Map(), askings: [], ask_attempts: 0, lookup_attempts: 0, tool_attempts: 0, conditions: null, values: {}, answers: new Map() };
  for (const r of recs) {
    // The executing side's record is the verdict it read, with its own decision on it: counted once, as the
    //   verdict.
    if (r.actor === "executor") continue;
    const g = r.gate ?? {};
    // The values read from the user's words, where, and how far those words were read ([VALUE READ ONCE]).
    for (const f of [...(Array.isArray(r.fields) ? r.fields : []), ...(Array.isArray(r.extra_fields) ? r.extra_fields : [])]) {
      if (f?.source === "instruction" && Number.isInteger(f.read_through) && Number.isInteger(f.located_at?.segment_index) &&
          Array.isArray(f.located_at?.span) && typeof f.name === "string") {
        out.values[f.name] = { value: f.value, segment_index: f.located_at.segment_index, span: f.located_at.span.slice(0, 2), read_through: f.read_through };
      }
    }
    // The conditions taken from the user's words, and how far those words were read ([USER CONDITIONS]).
    for (const c of Array.isArray(r.value_checks) ? r.value_checks : []) {
      if (c?.kind === "answer" && c.status === "checked" && c.source === "user_answer" && typeof c.target === "string" &&
          Number.isInteger(c.located_at?.segment_index) && (Array.isArray(c.located_at?.span) || typeof c.located_at?.field === "string") &&
          (typeof c.answer === "boolean" || c.answer === "none" || c.answer === "prefer")) {
        out.answers.set(c.target, { answer: c.answer, located_at: typeof c.located_at.field === "string"
          ? { segment_index: c.located_at.segment_index, field: c.located_at.field }
          : { segment_index: c.located_at.segment_index, span: c.located_at.span.slice(0, 2) } });
      }
    }
    const took = (Array.isArray(r.value_checks) ? r.value_checks : []).find(c => c?.id === "user_conditions" && Number.isInteger(c?.read_through));
    if (took) out.conditions = { read_through: took.read_through, items: (r.user_checklist ?? []).filter(i => i?.extracted === true),
      keep_values: Array.isArray(took.keep_values) ? took.keep_values : [],
      standing_withdrawals: Object.fromEntries((r.user_checklist ?? []).filter(i => i?.in_words === true && i.withdrawal)
        .map(i => [i.id, i.withdrawal.status === "confirmed" || i.withdrawal.status === "declined" ? i.withdrawal : { ...i.withdrawal, status: "proposed" }])) };
    const through = Number.isInteger(g.asked_through) ? g.asked_through : null;
    if (through !== null) {
      for (const q of Array.isArray(g.questions) ? g.questions : []) {
        if (typeof q?.target === "string") out.asked.set(q.target, { question: q, asked_through: through });
      }
      if ((g.questions ?? []).length > 0 && !out.askings.includes(through)) out.askings.push(through);
    }
    if (g.kind === "tool_undetermined") out.tool_attempts += 1;
    if (r.phase !== phase) continue;
    if (r.execution_decision === "ask_user" && !NOT_VALUE_ASKS.has(g.kind)) out.ask_attempts += 1;
    if (r.execution_decision === "system_lookup") out.lookup_attempts += 1;
  }
  return out;
}

// The value a lower source holds for a field, without settling anything ([LOWER DIFFERS]): a value the user
//   stored: pre_set_data, or one stored by someone else ("stored").
function lowerValue(fieldName, ctx, allowed) {
  const entry = ctx.preSetData?.[fieldName];
  if (allowed.has("pre_set_data") && entry && typeof entry === "object" && "value" in entry && typeof entry.trust === "string" && entry.trust !== "") {
    return entry.trust === "user" ? { value: entry.value, from: "pre_set_data" } : { value: entry.value, from: "stored", stored_by: entry.trust };
  }
  return null;
}

// Whether the model's call carries a value as it is, for [SETTLED]: the same value, or the same moment
//   written another way.
function sameCallValue(a, b, schema) {
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  if (typeof a === "string" && typeof b === "string") {
    if (a.trim() === b.trim()) return true;
    if (schema?.format === "date-time") {
      const x = momentOf(a), y = momentOf(b);
      if (x !== null && x === y) return true;
    }
  }
  return false;
}

// [REPLIES] The user's answers, read from their own words. The model asked in conversation; the user's
//   reply is a later segment of the instruction, and readReplies says where each question was answered.
const FORM_ONE_LINE = { type: "string", minLength: 1, pattern: "^[^\\r\\n]+$" };
// The field the gate asks what is wanted in, when it could not tell what is wanted or which tool (4.5).
//   Not "action": an MCP elicitation answer is { action, content }.
const ACTION_FIELD = Object.freeze({ kind: "act", target: "act" });
function formSchema(questions) {
  const properties = {};
  for (const q of Array.isArray(questions) ? questions : []) {
    if (!q || typeof q.target !== "string") continue;
    if (q.kind === "value" && Array.isArray(q.choices)) {
      properties[q.target] = { type: "integer", enum: q.choices.map((_, i) => i), title: `${q.slot}: which one?`,
        description: q.choices.map((c, i) => `${i}: ${c.shown_text}${c.from_text ? ` (${c.from_text})` : ""}`).join("; ") };
    } else if (q.kind === "value" && q.candidate) {
      properties[q.target] = { oneOf: [{ type: "boolean" }, FORM_ONE_LINE],
        title: `${q.slot} = ${q.candidate.shown_text}${q.candidate.from_text ? ` (${q.candidate.from_text})` : ""}`,
        description: "yes to use this value, no if it is not right, or type the value you mean" };
    } else if (q.kind === "value") {
      properties[q.target] = { ...FORM_ONE_LINE, title: `${q.slot}: not given yet`, description: "type the value" };
    } else if (q.kind === "approve") {
      const vals = Object.entries(q.shown_text ?? {}).map(([k, v]) => `${k} = ${v}`).join(", ");
      properties[q.target] = { type: "boolean", title: `${q.description ?? q.id}${vals ? ` — for ${vals}` : ""}` };
    } else if (q.kind === "confirm_form") {
      properties[q.target] = { type: "boolean", title: `"${q.wording}" — will be checked like this: ${q.text}` };
    } else if (q.kind === ACTION_FIELD.kind) {
      properties[q.target] = { ...FORM_ONE_LINE, title: "What do you want done?", description: "in your own words" };
    } else if (q.kind === "withdraw") {
      properties[q.target] = { type: "boolean", title: `"${q.stated_as}" — remove this condition? (you said: "${q.withdrawn_by}")` };
    }
  }
  return { type: "object", additionalProperties: false, properties };
}
function formSegments(answers) {
  let a = answers;
  if (a && typeof a === "object" && !Array.isArray(a) && typeof a.action === "string") {
    if (a.action !== "accept") return [];
    a = a.content;
  }
  if (!a || typeof a !== "object" || Array.isArray(a)) return [];
  return Object.entries(a).map(([field, v]) => (typeof v === "string"
    ? { trust: "user", field, text: v }
    : { trust: "user", field, answer: v }));
}
// What the hooks that read the user's words see: a field is not words (5.2).
function wordsOnly(instruction) {
  return Array.isArray(instruction)
    ? instruction.map(seg => (seg && typeof seg.field === "string"
        ? { ...seg, trust: "untrusted", text: typeof seg.text === "string" ? seg.text : "" } : seg))
    : instruction;
}

function checkLocatedQuote(claim, instruction, from) {
  // [FORM FIELDS] A claim located at a field: that field's segment, the user's, after the question, with
  //   the answer the claim gives.
  if (typeof claim?.field === "string") {
    const seg = Array.isArray(instruction) && Number.isInteger(claim.segment_index) ? instruction[claim.segment_index] : undefined;
    if (!seg) return { ok: false, why: `no segment ${JSON.stringify(claim.segment_index ?? null)}` };
    if (seg.trust !== "user") return { ok: false, why: `segment ${claim.segment_index} is not the user's` };
    if (Number.isInteger(from) && claim.segment_index < from) return { ok: false, why: `segment ${claim.segment_index} comes before the question was asked` };
    if (seg.field !== claim.field || typeof seg.text === "string") return { ok: false, why: `segment ${claim.segment_index} is not the field ${JSON.stringify(claim.field)}` };
    const given = "choice" in claim ? claim.choice : claim.answer;
    if (seg.answer !== given) return { ok: false, why: "the field's answer is not the claim's" };
    return { ok: true, located_at: { segment_index: claim.segment_index, field: claim.field } };
  }
  const { quote, segment_index, span } = claim ?? {};
  if (typeof quote !== "string" || quote.trim() === "") return { ok: false, why: "no quote" };
  const seg = Array.isArray(instruction) && Number.isInteger(segment_index) ? instruction[segment_index] : undefined;
  if (!seg || typeof seg.text !== "string") return { ok: false, why: `no segment ${JSON.stringify(segment_index ?? null)}` };
  if (seg.trust !== "user") return { ok: false, why: `segment ${segment_index} is not the user's` };
  if (Number.isInteger(from) && segment_index < from) return { ok: false, why: `segment ${segment_index} comes before the question was asked` };
  if (!Array.isArray(span) || span.length !== 2 || !Number.isInteger(span[0]) || !Number.isInteger(span[1]) ||
      span[0] < 0 || span[0] >= span[1] || span[1] > seg.text.length) {
    return { ok: false, why: `invalid span ${JSON.stringify(span ?? null)}` };
  }
  if (foldActionText(seg.text.slice(span[0], span[1])) !== foldActionText(quote)) return { ok: false, why: "the text at the span is not the quote" };
  return { ok: true, located_at: { segment_index, span: [span[0], span[1]] } };
}

async function readUserReplies(h, instruction, history) {
  const out = { userAnswers: {}, checklistAnswers: {}, valueApprovals: {}, forms: [], withdrawals: {}, checks: [] };
  if (!history.available) {
    // Nothing shows what this unit was asked, so no reply can be matched to a question (fail-closed).
    if (history.unlisted) {
      out.checks.push({ id: "replies", kind: "answer", target: null, slot: null, status: "rejected", source: null,
                        note: "storage cannot list this unit's records, so no reply can be matched to a question" });
    }
    return out;
  }
  if (history.asked.size === 0) return out;
  const asked = [...history.asked.values()];
  // [FORM FIELDS] The answers given in fields: read by code, each located at its field.
  const formClaims = [];
  const askedFrom = Math.min(...asked.map(a => a.asked_through));
  let wordsAfter = false;
  for (const [i, seg] of (Array.isArray(instruction) ? instruction : []).entries()) {
    if (seg?.trust !== "user") continue;
    if (typeof seg.field === "string" && typeof seg.text !== "string") {
      const q = history.asked.get(seg.field)?.question;
      const isChoice = q?.kind === "value" && Array.isArray(q.choices);
      formClaims.push({ target: seg.field, field: seg.field, segment_index: i,
        ...(isChoice && Number.isInteger(seg.answer) ? { choice: seg.answer } : { answer: seg.answer }) });
    } else if (typeof seg.field !== "string" && typeof seg.text === "string" && i >= askedFrom) wordsAfter = true;
  }
  let failure = null;
  // The reader is not asked only when the user answered in fields and typed no words after the question.
  const raw = formClaims.length > 0 && !wordsAfter ? undefined
    : await safeHook(h.readReplies, [wordsOnly(instruction), asked.map(a => ({ ...a.question, asked_through: a.asked_through }))],
      e => { failure = e?.message ?? String(e); return undefined; });
  const entry = (target, extra) => ({ id: `${target}:answer`, kind: "answer", target,
    slot: history.asked.get(target)?.question?.slot ?? null, item: history.asked.get(target)?.question?.id ?? null, ...extra });
  if (failure !== null) {
    out.checks.push({ id: "replies", kind: "answer", target: null, slot: null, status: "unverified", source: null,
                      note: `readReplies failed: ${failure}` });
    return out;
  }
  if (raw === undefined && formClaims.length === 0) return out;
  if (raw?.none === "absent") {
    out.checks.push({ id: "replies", kind: "answer", target: null, slot: null, status: "checked", source: "instruction",
                      note: "no reply to the questions asked" });
  }
  const claims = [...formClaims, ...(raw === undefined || raw?.none === "absent" ? [] : (Array.isArray(raw) ? raw : [null]))];
  if (raw !== undefined && raw?.none !== "absent" && !Array.isArray(raw)) {
    out.checks.push({ id: "replies", kind: "answer", target: null, slot: null, status: "unverified", source: null,
                      note: "readReplies returned neither a list nor { none: \"absent\" }" });
    return out;
  }
  // The latest located answer per target wins: a user may change their mind.
  const valid = new Map();   // target → located claims
  const said = new Map();    // target → the answers this round's claims gave, kept or not
  for (const c of claims) {
    if (typeof c?.target === "string") said.set(c.target, [...(said.get(c.target) ?? []), c?.none === "absent" ? "none" : c?.prefer === true ? "prefer" : c?.answer]);
    const target = typeof c?.target === "string" ? c.target : null;
    const reject = why => out.checks.push(entry(target ?? "(none)", { status: "rejected", source: "user_answer", note: why }));
    const a = target ? history.asked.get(target) : null;
    if (!a) { reject(`${JSON.stringify(target)} was not asked in this unit`); continue; }
    const q = a.question;
    const isNone = c?.none === "absent";
    // [NOT TO ASK] The user's own condition, asked to approve: the user may say it is not something to ask,
    //   or to do it if possible. It is then what they would like ([Prefer], 3.3), not an approval.
    if (c?.prefer === true) {
      if (q.kind !== "approve" || q.declared_by !== "user") { reject("only the user's own condition, asked to approve, can be made something they would like"); continue; }
      const loc = checkLocatedQuote(c, instruction, a.asked_through);
      if (!loc.ok) { reject(loc.why); continue; }
      const next = history.askings.filter(t => t > a.asked_through).sort((x, y) => x - y)[0];
      if (next !== undefined && loc.located_at.segment_index >= next) {
        reject(`segment ${loc.located_at.segment_index} comes after a later question (asked at ${next}), so it answers that one`);
        continue;
      }
      valid.set(target, [...(valid.get(target) ?? []), { target, q, answer: "prefer", none: false, located_at: loc.located_at }]);
      continue;
    }
    // A question with choices is answered by which one ([LOWER DIFFERS]): a yes says neither.
    const isChoice = q.kind === "value" && Array.isArray(q.choices);
    if (isChoice && !isNone) {
      if (!Number.isInteger(c?.choice) || c.choice < 0 || c.choice >= q.choices.length) {
        reject("a question with choices is answered by which one: { choice: <index> }"); continue;
      }
    } else if (!isNone && typeof c?.answer !== "boolean") { reject("not an answer: { answer: true|false } or { none: \"absent\" }"); continue; }
    if (isNone && q.kind !== "value") { reject("only a value question can be answered with \"there is none\""); continue; }
    if (!isNone && c.answer === true && q.kind === "value" && !q.candidate) { reject("nothing was shown to approve for this value"); continue; }
    const loc = checkLocatedQuote(c, instruction, a.asked_through);
    if (!loc.ok) { reject(loc.why); continue; }
    // [REPLY IN FRONT] A reply answers the questions in front of it: those of the latest asking before it.
    const next = history.askings.filter(t => t > a.asked_through).sort((x, y) => x - y)[0];
    if (next !== undefined && loc.located_at.segment_index >= next) {
      reject(`segment ${loc.located_at.segment_index} comes after a later question (asked at ${next}), so it answers that one`);
      continue;
    }
    valid.set(target, [...(valid.get(target) ?? []), { target, q, answer: isNone ? null : (isChoice ? true : c.answer), none: isNone,
                                                        ...(isChoice && !isNone ? { choice: c.choice } : {}), located_at: loc.located_at }]);
  }
  // [ANSWER CARRIED] An answer an earlier round of this unit accepted, when this round's reader gives no
  //   claim for that question that holds.
  for (const [target, prev] of history.asked.size ? (history.answers ?? new Map()) : []) {
    if (valid.has(target)) continue;
    const a = history.asked.get(target);
    if (!a || (a.question.kind === "value" && Array.isArray(a.question.choices))) continue;
    const other = (said.get(target) ?? []).filter(x => x !== prev.answer);
    if (other.length) {
      out.checks.push(entry(target, { status: "rejected", source: "user_answer", located_at: prev.located_at,
        note: "an earlier answer is not carried: this round's reply reader gives this question another answer" }));
      continue;
    }
    const seg = instruction?.[prev.located_at.segment_index];
    const loc = typeof prev.located_at.field === "string"
      ? checkLocatedQuote({ field: prev.located_at.field, segment_index: prev.located_at.segment_index, answer: prev.answer }, instruction, a.asked_through)
      : checkLocatedQuote({ quote: typeof seg?.text === "string" ? seg.text.slice(prev.located_at.span[0], prev.located_at.span[1]) : "",
          segment_index: prev.located_at.segment_index, span: prev.located_at.span }, instruction, a.asked_through);
    const next = history.askings.filter(t => t > a.asked_through).sort((x, y) => x - y)[0];
    if (!loc.ok || (next !== undefined && loc.located_at.segment_index >= next)) continue;
    const isNone = prev.answer === "none";
    if (isNone && a.question.kind !== "value") continue;
    if (prev.answer === "prefer" && (a.question.kind !== "approve" || a.question.declared_by !== "user")) continue;
    if (!isNone && prev.answer === true && a.question.kind === "value" && !a.question.candidate) continue;
    valid.set(target, [{ target, q: a.question, answer: isNone ? null : prev.answer, none: isNone, located_at: loc.located_at, carried: true }]);
  }
  const accepted = new Map();
  for (const [target, claims] of valid) {
    const last = Math.max(...claims.map(c => c.located_at.segment_index));
    const atLast = claims.filter(c => c.located_at.segment_index === last);
    const same = atLast.every(c => c.answer === atLast[0].answer && c.none === atLast[0].none && c.choice === atLast[0].choice);
    accepted.set(target, same ? atLast[0] : { conflict: true, located_at: atLast[0].located_at, q: atLast[0].q });
  }
  for (const [target, c] of accepted) {
    if (c.conflict) {
      out.checks.push(entry(target, { status: "rejected", source: "user_answer", located_at: c.located_at,
                                      note: "the reply says both yes and no in one place" }));
      continue;
    }
    const q = c.q;
    out.checks.push(entry(target, { status: "checked", source: "user_answer", located_at: c.located_at,
      answer: c.none ? "none" : c.answer, ...(c.carried ? { carried: true, note: "accepted in an earlier round; its place checked again ([ANSWER CARRIED])" } : {}) }));
    if (q.kind === "value") {
      if (c.none) out.userAnswers[q.slot] = { none: "absent" };
      else if (Array.isArray(q.choices) && Number.isInteger(c.choice)) {
        const chosen = q.choices[c.choice];
        out.userAnswers[q.slot] = chosen.value;
        out.valueApprovals[q.slot] = { answer: true, shown: { [q.slot]: chosen.value }, located_at: c.located_at,
                                       chosen_from: q.choices.map(x => ({ value: x.value, from: x.from })) };
      } else if (c.answer === true) {
        out.userAnswers[q.slot] = q.candidate.value;
        out.valueApprovals[q.slot] = { answer: true, shown: { [q.slot]: q.candidate.value }, located_at: c.located_at,
                                       shown_from: q.candidate.from ?? null };
      }
    } else if (q.kind === "approve" && c.answer === "prefer") {
      out.checklistAnswers[q.id] = { prefer: true, rule_hash: q.rule_hash ?? null, located_at: c.located_at };
    } else if (q.kind === "approve") {
      out.checklistAnswers[q.id] = { answer: c.answer, shown: q.shown ?? {}, rule_hash: q.rule_hash ?? null,
                                     located_at: c.located_at };
    } else if (q.kind === "confirm_form") {
      out.forms.push({ question: q, answer: c.answer, located_at: c.located_at });
    } else if (q.kind === "withdraw") {
      out.withdrawals[q.id] = { answer: c.answer, located_at: c.located_at };
    }
  }
  return out;
}

// The latest confirmation under this key, or null. A revocation after it means none.
async function loadFormApproval(h, key) {
  const recs = await listRecords(h, key);
  if (!recs) return null;
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i];
    if (r?.kind === FORM_APPROVAL_KIND && r.key === key) return r.status === "approved" ? r : null;
  }
  return null;
}

// Which items need a confirmed form, and the form they are compared in.
// [FORMS AT ONCE] Each line is its own call to proposeComparableForm, and the calls for a checklist go out
//   together: a checklist of many lines does not keep the instruction waiting for each answer in turn. The
//   items, and the questions about their forms, keep the checklist's order. How many calls a provider takes
//   at once is the model client's to set (its concurrency and retries), not the gate's.
async function formsAtOnce(items, one, formRequests) {
  const each = items.map(() => []);
  const out = await Promise.all(items.map((it, i) => one(it, each[i])));
  for (const requests of each) formRequests.push(...requests);
  return out;
}

async function withConfirmedForm(h, item, { declared_by, tool, userId, mcpTool }, formRequests) {
  const label = normalizeProviderLabel(item?.label);
  const userLabel = declared_by === "user" ? userLabelOf(item) : null;
  // [USER LABELS] Told, or what the user would like: nothing to compare, so no form.
  if (userLabel === "notice" || userLabel === "prefer") return item;
  // [VERIFY FORM] A [Verify] line the user keeps in words alone (in_words), or says in this instruction
  //   ("ask me if it is over 30 USD"), is put into a form, as a [Required] one is, and the user confirms it:
  //   what the form lets through runs, and what it does not is asked. With no form ("ask me before paying"),
  //   the user approves it for the values shown, each time ([VERIFY APPROVED]).
  const verifyInWords = userLabel === "verify" && (item?.in_words === true || item?.extracted === true) &&
    (item?.compare === null || item?.compare === undefined);
  const needs = declared_by === "user"
    ? item?.extracted === true || verifyInWords ||
      (userLabel === "required" && item?.in_words === true && (item?.compare === null || item?.compare === undefined))
    : item?.declared_in === "checklist" &&
      (item?.compare === null || item?.compare === undefined) &&
      (label === "required" || label === "verify");
  if (!needs) return item;
  const wording = declared_by === "user" ? item.stated_as : item.description;
  const keyLabel = declared_by === "user" ? (verifyInWords ? "Verify" : "") : item.label;
  // [VERIFY APPROVED] No form for a [Verify] line: the user approves it each time, for the values the form
  //   proposed would have been about, if any.
  const approvedEachTime = proposal => ({ ...item, compare: { kind: "user_approval" },
    constrains: Array.isArray(item.constrains) && item.constrains.length > 0 ? item.constrains
      : Array.isArray(proposal?.constrains) ? proposal.constrains.filter(n => typeof n === "string") : [] });
  if (declared_by === "provider") return withTranslatedForm(h, item, { tool, wording, label: keyLabel, mcpTool });
  const key = formApprovalKey({ declared_by, tool, userId, label: keyLabel, wording });
  const approval = await loadFormApproval(h, key);
  if (approval) {
    return {
      ...item,
      compare: approval.form?.compare ?? null,
      constrains: Array.isArray(approval.form?.constrains) ? approval.form.constrains : [],
      ...(declared_by === "user" && typeof approval.form?.description === "string" ? { description: approval.form.description } : {}),
      form_approval: { key, approved_by: approval.approved_by ?? null, at: approval.at ?? null,
                       text: describeForm(approval.form, keyLabel) },
    };
  }
  // Being taken back, or taken back ([WITHDRAWN]): nothing to compare it in. Declined, it needs its form.
  if (declared_by === "user" && item.withdrawal && item.withdrawal.status !== "declined") return { ...item, compare: null };
  // Settled earlier in this unit that no form fits ([READ ONCE] carries it): not proposed again.
  if (declared_by === "user" && item.form_none) return { ...item, compare: null };
  let proposeFailure = null;
  const proposed = await safeHook(h.proposeComparableForm,
    [{ declared_by, label: keyLabel, wording, mcpTool, constrains: item.constrains ?? [] }],
    e => { proposeFailure = e?.message ?? String(e); return undefined; });
  const proposal = proposed && typeof proposed === "object" && !Array.isArray(proposed) ? proposed : null;
  // [NO FORM] The user's own condition with no form to compare it in ("public places only": whether a named
  //   place is public cannot be read from its name).
  // BREAKS: leave a null pending and it is asked about nowhere — no form to confirm, no approval — and the
  //   run ends exhausted with the condition never put to the user.
  if (declared_by === "user" && proposeFailure === null &&
      (proposed === null || (proposal?.compare?.kind === "user_approval"))) {
    if (verifyInWords) return approvedEachTime(proposal);
    return {
      ...item,
      compare: null,
      form_none: { why: "no form fits: the condition cannot be compared by code, so the user approves it for the values shown" },
    };
  }
  // [UNFIT FORM] A proposal no user's condition can take (who gives a value is a provider's line; a
  //   measurement with no name; a check on no value) is not put to the user to confirm: its words would be an
  //   error message, and a real model's were ("a value_source form that does not fit its label"), shown to
  //   the seller.
  const unfit = declared_by === "user" && proposal ? unfitUserForm(proposal) : null;
  if (unfit && verifyInWords) return approvedEachTime(proposal);
  if (unfit) {
    return {
      ...item,
      compare: null,
      form_none: { why: `the form proposed does not fit a user's condition (${unfit}), so the user approves it for the values shown`,
                   proposed: { compare: proposal.compare ?? null, constrains: proposal.constrains ?? null } },
    };
  }
  // [FORM RUNS] A proposal the adopter's validator cannot run is not put to the user to confirm either: a
  //   yes to it confirms nothing that can be compared.
  const cannotRun = declared_by === "user" && proposal
    ? await safeHook(h.checkFormRuns, [{ compare: proposal.compare ?? null, constrains: proposal.constrains ?? [] }],
        e => `the check failed: ${e?.message ?? String(e)}`)
    : null;
  if (typeof cannotRun === "string" && cannotRun !== "" && verifyInWords) return approvedEachTime(proposal);
  if (typeof cannotRun === "string" && cannotRun !== "") {
    return {
      ...item,
      compare: null,
      form_none: { why: `the form proposed cannot be run by the validator (${cannotRun}), so the user approves it for the values shown`,
                   proposed: { compare: proposal.compare ?? null, constrains: proposal.constrains ?? null } },
    };
  }
  // [OPEN OFFSET]
  const open = declared_by === "user" && proposal ? openOffset(proposal, mcpTool) : null;
  if (open && verifyInWords) return approvedEachTime(proposal);
  if (open) {
    return {
      ...item,
      compare: null,
      form_none: { why: `the form proposed does not fit a user's condition (${open}), so the user approves it for the values shown`,
                   proposed: { compare: proposal.compare ?? null, constrains: proposal.constrains ?? null } },
    };
  }
  formRequests.push({
    item_id: item.id ?? null, declared_by, tool, user_id: declared_by === "user" ? (userId ?? null) : null,
    label: keyLabel, wording, key, proposal,
    // What the proposal would check, in words written by code from the form itself — never by the model
    //   that proposed it, so the words cannot say one thing while the form does another.
    proposal_text: proposal ? describeForm(proposal, keyLabel) : null,
  });
  return {
    ...item,
    // Until it is confirmed, the proposal's slots are what its words are about.
    constrains: Array.isArray(proposal?.constrains) ? proposal.constrains : (item.constrains ?? []),
    compare: null,
    form_pending: { key },
  };
}

// A provider line in its translated form ([TRANSLATED FORMS]): the kept translation, or a new one written
//   now and kept.
async function withTranslatedForm(h, item, { tool, wording, label, mcpTool }) {
  const key = formTranslationKey({ tool, label, wording });
  const untranslated = why => ({ ...item, compare: null, form_untranslated: { key, why } });
  const stored = await loadFormTranslation(h, key);
  if (stored?.unavailable) return untranslated("storage cannot list records, so a translation cannot be kept for this line");
  let rec = stored;
  if (!rec) {
    let failure = null;
    const proposed = await safeHook(h.proposeComparableForm,
      [{ declared_by: "provider", label, wording, mcpTool, constrains: item.constrains ?? [] }],
      e => { failure = e?.message ?? String(e); return undefined; });
    if (failure !== null) return untranslated(`the translation failed: ${failure}`);
    if (!proposed || typeof proposed !== "object" || Array.isArray(proposed)) return untranslated("no form was proposed for this line");
    const form = { compare: proposed.compare, constrains: proposed.constrains ?? [] };
    const bad = validateForm({ declared_by: "provider", label }, form) ?? openOffset(form, mcpTool);
    if (bad) return untranslated(bad);
    rec = {
      kind: FORM_TRANSLATION_KIND, key, tool: tool ?? null, label: label ?? "", wording,
      line_hash: ruleHash(`[${label ?? ""}] ${wording}`), form, status: "translated",
      translated_by: typeof proposed.by === "string" && proposed.by !== "" ? proposed.by : null, at: h.now(),
    };
    await h.storage.persist(key, rec);
  } else if (validateForm({ declared_by: "provider", label }, rec.form) ?? openOffset(rec.form, mcpTool)) {
    return untranslated(`the kept translation does not fit the line: ${validateForm({ declared_by: "provider", label }, rec.form) ?? openOffset(rec.form, mcpTool)}`);
  }
  const review = alsoMeasuredReview(label, rec.form, await measurableNames(h, mcpTool));
  return {
    ...item,
    compare: rec.form.compare,
    constrains: Array.isArray(rec.form.constrains) ? rec.form.constrains : [],
    form_translation: { key, translated_by: rec.translated_by ?? null, at: rec.at ?? null, new: !stored,
                        text: describeForm(rec.form, label), ...(review ? { review } : {}) },
  };
}

// [ALSO MEASURED] A [Verify] line about a value the user can give and the system can also measure (4.2.1).
function alsoMeasuredReview(label, form, names) {
  if (normalizeProviderLabel(label) !== "verify" || !form || !Array.isArray(names) || names.length === 0) return null;
  const slots = new Set([...(Array.isArray(form.constrains) ? form.constrains : []),
                         ...(typeof form.compare?.slot === "string" ? [form.compare.slot] : [])]);
  const also = [...slots].filter(s => names.includes(s)).sort();
  return also.length ? { also_measured: also,
    why: "the user can give this value and the system can also measure it: check that the form says what the sentence means about the system's value (4.2.1)" } : null;
}
async function measurableNames(h, mcpTool) {
  const out = await safeHook(h.getMeasurableNames ?? (() => []), [mcpTool], () => []);
  return Array.isArray(out) ? out.filter(n => typeof n === "string") : [];
}

// Why a proposed form cannot stand for a user's condition, or null when it can ([UNFIT FORM]).
function unfitUserForm(form) {
  const c = form?.compare;
  if (!c || typeof c !== "object" || Array.isArray(c)) return "no comparison";
  if (c.kind === "value_source") return "who gives a value is a provider's line";
  if (c.source === "measured_data") return typeof c.measure === "string" && c.measure ? null : "a measurement with no name";
  if (typeof c.kind === "string") return null;   // the adopter's own kind, compared by its validator
  const on = Array.isArray(form.constrains) ? form.constrains.filter(n => typeof n === "string" && n) : [];
  return on.length ? null : "a check on no value";
}

// [FORM IN WORDS] What a form checks, written from the form alone, for whoever confirms it (3.3: shown with
//   the original).
function describeSchema(schema) {
  if (!schema || typeof schema !== "object") return "satisfies an empty check";
  const keys = Object.keys(schema);
  if (keys.length === 1 && "const" in schema) return `is exactly ${JSON.stringify(schema.const)}`;
  if (keys.length === 1 && Array.isArray(schema.enum)) return `is one of ${schema.enum.map(v => JSON.stringify(v)).join(", ")}`;
  return `satisfies the JSON Schema ${stableJson(schema)}`;
}
function describeForm(form, label) {
  const c = form?.compare;
  const on = Array.isArray(form?.constrains) && form.constrains.length ? form.constrains.join(", ") : null;
  const lab = normalizeProviderLabel(label);
  if (!c || typeof c !== "object") return "no comparison form: nothing would be compared";
  if (c.kind === "value_source") {
    const r = valueSourceRule({ label, compare: c });
    if (!r || r.bad) return `a value_source form that does not fit its label: ${r?.bad ?? "unreadable"}`;
    if (lab === "required") return `${c.slot} is taken only from a system measurement (measured_data). The user's words and answers never fill it, and the user is not asked for it.`;
    return `${c.slot} is taken only from the user: what they typed, an answer they gave, or a setting they saved. ` +
      (r.settled ? "A measurement also counts, but only inside a range the user set for it. " : "") +
      "A value from anywhere else counts only once the user gives it.";
  }
  if (c.kind === "user_approval") {
    return `the user confirms it, each time${on ? `, for the values of ${on} shown with the question` : ""}. A yes given for other values does not count.`;
  }
  // [VERIFY MEASURED] [VERIFY FORM] A [Verify] form says what runs without the user, and that the rest is asked.
  const orAsked = lab === "verify" ? " Otherwise the user is asked, and approves it for the values shown." : "";
  if (c.source === "measured_data" && typeof c.measure === "string") {
    return lab === "verify"
      ? `runs without asking when the system measurement ${c.measure} ${describeSchema(c.schema)}.${orAsked}`
      : `holds only when the system measurement ${c.measure} ${describeSchema(c.schema)}. A measurement that cannot be read leaves it unconfirmed, and the run does not execute.`;
  }
  if (typeof c.kind === "string") return `a form of kind ${JSON.stringify(c.kind)}, compared by the adopting system's own code: ${stableJson(c)}`;
  return on
    ? (lab === "verify" ? `runs without asking when ${on} ${describeSchema(c)}.${orAsked}` : `holds only when ${on} ${describeSchema(c)}`)
    : `a check that names no value to compare: ${stableJson(c)}`;
}

// [TRANSLATED FORMS] for the adopting system: each labelled line of a tool's checklist documents with the
//   form kept for it, or null when it has not been translated yet.
async function readTranslatedForms(storage, toolDefinition, { measurements = [] } = {}) {
  const h = { storage };
  const out = [];
  for (const l of providerLines(toolDefinition?.checklist)) {
    const key = formTranslationKey({ tool: toolDefinition?.name ?? null, label: l.label, wording: l.text });
    const t = await loadFormTranslation(h, key);
    const rec = t && !t.unavailable ? t : null;
    const review = rec?.form ? alsoMeasuredReview(l.label, rec.form, measurements) : null;
    out.push({ label: l.label, wording: l.text, document: l.document, key, form: rec?.form ?? null, translated_by: rec?.translated_by ?? null,
               text: rec?.form ? describeForm(rec.form, l.label) : null, ...(review ? { review } : {}) });
  }
  return out;
}

// The confirmation itself. CONTRACT: request is an entry of gate.form_approvals (or the same fields); form
//   is { compare, constrains: string[], description? }; approved_by names who confirmed it.
// [OPEN OFFSET] A pattern on a date-time is matched in the value's text, so it holds only if it fixes one
//   offset: one that takes the same time in more than one offset reads 21:00 in Seoul, written as 12:00Z,
//   as noon. → why, or null. The value a form's schema applies to is a date-time when the field or the
//   measurement is declared one, or the schema says so.
const OFFSETS_TRIED = ["Z", "+00:00", "+09:00", "-05:00", "+05:30"];
const WALL_TIMES_TRIED = ["2026-01-15T00:00:00", "2026-01-15T06:30:00", "2026-01-15T12:00:00", "2026-07-15T18:45:00", "2026-07-15T23:30:00"];
function patternsIn(schema, out = []) {
  if (Array.isArray(schema)) { for (const s of schema) patternsIn(s, out); return out; }
  if (!schema || typeof schema !== "object") return out;
  if (typeof schema.pattern === "string") out.push(schema.pattern);
  for (const [k, v] of Object.entries(schema)) if (k !== "pattern" && v && typeof v === "object") patternsIn(v, out);
  return out;
}
function openOffset(form, mcpTool) {
  const c = form?.compare;
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const props = mcpTool?.inputSchema?.properties ?? {};
  const dateTime = n => typeof n === "string" && props[n]?.format === "date-time";
  const schema = c.source === "measured_data" ? c.schema : c.kind === undefined && c.source === undefined ? c : null;
  if (!schema || typeof schema !== "object") return null;
  const onDateTime = schema.format === "date-time" ||
    (c.source === "measured_data" ? dateTime(c.measure) : (Array.isArray(form.constrains) ? form.constrains : []).some(dateTime));
  if (!onDateTime) return null;
  for (const p of patternsIn(schema)) {
    let re;
    try { re = new RegExp(p, "u"); } catch { continue; }
    for (const w of WALL_TIMES_TRIED) {
      const takes = OFFSETS_TRIED.filter(o => re.test(w + o));
      if (takes.length > 1) return `its pattern on a date-time takes ${w} in more than one offset (${takes.join(", ")}): a time is compared in one offset`;
    }
  }
  return null;
}

function validateForm(request, form) {
  if (!form || typeof form !== "object" || Array.isArray(form)) return "form must be an object";
  if (!form.compare || typeof form.compare !== "object" || Array.isArray(form.compare)) {
    return "form.compare must be an object; with nothing to compare, use { kind: \"user_approval\" }";
  }
  if (form.constrains !== undefined && !(Array.isArray(form.constrains) && form.constrains.every(s => typeof s === "string" && s !== ""))) {
    return "form.constrains must be an array of slot names";
  }
  if (request.declared_by === "provider") {
    const r = valueSourceRule({ label: request.label, compare: form.compare });
    if (r?.bad) return r.bad;
    if (normalizeProviderLabel(request.label) === "required" && form.compare.kind === "user_approval") {
      return "a [Required] line cannot be confirmed by the user's approval (3.3)";
    }
  }
  return null;
}

async function recordFormDecision(h, request, { form, approved_by, revoked_by }, status) {
  if (!request || (request.declared_by !== "provider" && request.declared_by !== "user")) {
    throw new Error("form approval: request.declared_by must be \"provider\" or \"user\"");
  }
  if (typeof request.wording !== "string" || request.wording.trim() === "") throw new Error("form approval: request.wording is required");
  const by = status === "approved" ? approved_by : revoked_by;
  if (typeof by !== "string" || by.trim() === "") throw new Error(`form approval: ${status === "approved" ? "approved_by" : "revoked_by"} is required`);
  if (request.declared_by === "provider") {
    if (status === "approved") {
      throw new Error("form approval: a provider line is not approved — the gate translates it and records the form it compares (form_translation)");
    }
    // Dropping a translation: the next run translates the line again.
    const key = formTranslationKey({ tool: request.tool, label: request.label, wording: request.wording });
    const record = { kind: FORM_TRANSLATION_KIND, key, tool: request.tool ?? null, label: request.label ?? "",
      wording: request.wording, line_hash: ruleHash(`[${request.label ?? ""}] ${request.wording}`), form: null,
      status: "revoked", revoked_by, at: h.now() };
    await h.storage.persist(key, record);
    return record;
  }
  if (status === "approved") {
    const bad = validateForm(request, form);
    if (bad) throw new Error(`form approval: ${bad}`);
  }
  const key = formApprovalKey({ declared_by: request.declared_by, tool: request.tool, userId: request.user_id,
                                label: request.label, wording: request.wording });
  const record = {
    kind: FORM_APPROVAL_KIND, key, declared_by: request.declared_by, tool: request.tool ?? null,
    user_id: request.user_id ?? null, label: request.label ?? "", wording: request.wording,
    line_hash: ruleHash(`[${request.label ?? ""}] ${request.wording}`),
    form: status === "approved" ? { compare: form.compare, constrains: form.constrains ?? [],
                                     ...(typeof form.description === "string" ? { description: form.description } : {}) } : null,
    status, ...(status === "approved" ? { approved_by } : { revoked_by }), at: h.now(),
  };
  await h.storage.persist(key, record);
  return record;
}

// [USER CONDITIONS] 4.4: the user checklist is made at instruction time, from the trusted part of the
//   instruction, and a condition the user states while answering joins it.
// BREAKS: drop a condition the extractor leaves out and a withdrawal and a miss read the same in the
//   record: the condition is simply not there.
function locatedWithdrawal(claim, condAt, instruction) {
  const w = claim?.withdrawn_by;
  if (!w || typeof w !== "object") return null;
  const at = checkC2Claim({ value: w.quote, segment_index: w.segment_index, span: w.span }, instruction);
  if (!at.ok) return { bad: `the words taking it back are not located: ${at.why}` };
  if (condAt && (at.located_at.segment_index < condAt.segment_index ||
      (at.located_at.segment_index === condAt.segment_index && at.located_at.span[0] < condAt.span[1]))) {
    return { bad: "the words taking it back come before the condition" };
  }
  // 4.4: the user's words taking it back are the consent; nothing more is asked.
  return { quote: w.quote, located_at: at.located_at, status: "confirmed" };
}
// [KEEP] Where the user's words ask to keep something for next time ("from now on", "save it"): located in
//   the user's own words, as a taking back is. Nothing is kept from it here: the record says what the user
//   asked to keep, and the gate writes it, through its connection to the file (7.2: the user's words are
//   the consent).
function locatedKeep(k, instruction) {
  if (!k || typeof k !== "object") return null;
  const at = checkC2Claim({ value: k.quote, segment_index: k.segment_index, span: k.span }, instruction);
  return at.ok ? { quote: k.quote, located_at: at.located_at } : { bad: `the words asking to keep it are not located: ${at.why}` };
}
async function userConditionsFromInstruction(h, instruction, mcpTool, existing, carried, answers = {}) {
  const FAILED = Symbol("failed");
  const segs = Array.isArray(instruction) ? instruction : null;
  const from = segs && Number.isInteger(carried?.read_through) && carried.read_through <= segs.length ? carried.read_through : 0;
  const readThrough = segs ? { read_through: segs.length } : {};
  // What the user asked to keep, and the kept lines they take back, carried with the words already read.
  const keepValues = from > 0 && Array.isArray(carried?.keep_values) ? carried.keep_values.slice() : [];
  const standingWithdrawals = from > 0 && carried?.standing_withdrawals && typeof carried.standing_withdrawals === "object"
    ? { ...carried.standing_withdrawals } : {};
  const check = (status, note) => [{ id: "user_conditions", kind: "extraction", slot: null, status,
    source: status === "checked" ? "instruction" : null, note, ...readThrough,
    ...(keepValues.length ? { keep_values: keepValues } : {}) }];
  const done = (items, checks) => ({ items: settleWithdrawals(items, answers), checks, keepValues, standingWithdrawals });
  const seen = new Set((existing ?? []).map(i => foldActionText(i?.stated_as ?? i?.description ?? "")));
  // The lines the user already keeps (their file for the tool): words the user may take back.
  const standing = (existing ?? []).filter(i => i && typeof i === "object" && i.in_words === true && typeof i.stated_as === "string");
  // The items carried, as items: what was taken and where, not what was decided about them last round.
  const kept = [];
  if (from > 0) {
    for (const it of carried.items ?? []) {
      const words = it?.stated_as ?? it?.description;
      if (typeof words !== "string" || seen.has(foldActionText(words))) continue;
      seen.add(foldActionText(words));
      kept.push({
        id: it.id, description: words, stated_as: words,
        constrains: Array.isArray(it.constrains) ? it.constrains : [], compare: null, extracted: true,
        ...(it.label_from_words ? { label: it.label_from_words, label_from_words: it.label_from_words } : {}),
        located_at: it.located_at ?? null, ...(it.unlocated ? { unlocated: it.unlocated } : {}),
        ...(it.form_none ? { form_none: it.form_none } : {}),
        ...(it.withdrawal ? { withdrawal: it.withdrawal } : {}),
        ...(it.keep_request ? { keep_request: it.keep_request } : {}),
      });
    }
    if (!segs.slice(from).some(s => s?.trust === "user")) {
      return done(kept, check("checked", `${kept.length} condition(s) carried from words already read; nothing new from the user since segment ${from}`));
    }
  }
  const out = await safeHook(h.extractUserConditions, [instruction, mcpTool, standing.map(i => i.stated_as)],
    e => ({ [FAILED]: e?.message ?? String(e) }));
  if (out === undefined) return done(kept, []);   // not wired: nothing extracted, and unsafeDefaults says so
  if (out?.[FAILED]) return done(kept, check("unverified", `extractUserConditions failed: ${out[FAILED]}`));
  if (out?.none === "absent") return done(kept, check("checked", kept.length ? `${kept.length} condition(s) carried; none new` : "no condition stated"));
  if (!Array.isArray(out)) return done(kept, check("unverified", "extractUserConditions returned neither a list nor { none: \"absent\" }"));
  const items = [...kept];
  let setAside = 0;
  const badWithdrawals = [], badKeeps = [];
  for (const claim of out) {
    // [KEEP] A value the user asks to keep for next time: the field, and the words that ask it.
    if (typeof claim?.keep_value === "string") {
      const k = locatedKeep(claim, instruction);
      if (k?.bad) badKeeps.push(k.bad);
      else if (k && !keepValues.some(v => v.field === claim.keep_value)) keepValues.push({ field: claim.keep_value, quote: k.quote, located_at: k.located_at });
      continue;
    }
    // [KEEP] A line the user already keeps, taken back in their words: asked about, as a condition taken
    //   back is, and removed from their file once confirmed.
    const keptLine = typeof claim?.quote === "string" ? standing.find(i => foldActionText(i.stated_as) === foldActionText(claim.quote)) : null;
    if (keptLine) {
      const w = locatedWithdrawal(claim, null, instruction);
      if (w?.bad) badWithdrawals.push(w.bad);
      else if (w && standingWithdrawals[keptLine.id]?.status !== "confirmed") standingWithdrawals[keptLine.id] = w;
      continue;
    }
    if (from > 0 && Number.isInteger(claim?.segment_index) && claim.segment_index < from) {
      // Words already read. Only a taking back, or a keeping, in the new words is news: it goes to the
      //   carried item.
      const target = typeof claim?.quote === "string" ? kept.find(i => foldActionText(i.stated_as) === foldActionText(claim.quote)) : null;
      const w = target && claim?.withdrawn_by?.segment_index >= from ? locatedWithdrawal(claim, target.located_at, instruction) : null;
      const k = target && !target.keep_request && claim?.keep?.segment_index >= from ? locatedKeep(claim.keep, instruction) : null;
      if (k?.bad) badKeeps.push(k.bad);
      else if (k) target.keep_request = k;
      if (w && !w.bad && target.withdrawal?.status !== "confirmed" && target.withdrawal?.status !== "proposed") {
        target.withdrawal = w;
      } else if (!k || k.bad) {
        if (w?.bad) badWithdrawals.push(w.bad);
        setAside++;
      }
      continue;
    }
    const quote = typeof claim?.quote === "string" ? claim.quote : null;
    if (!quote || quote.trim() === "") continue;
    const folded = foldActionText(quote);
    if (seen.has(folded)) continue;
    seen.add(folded);
    const located = checkC2Claim({ value: quote, segment_index: claim.segment_index, span: claim.span }, instruction);
    const w = located.ok ? locatedWithdrawal(claim, located.located_at, instruction) : null;
    if (w?.bad) badWithdrawals.push(w.bad);
    const k = located.ok ? locatedKeep(claim?.keep, instruction) : null;
    if (k?.bad) badKeeps.push(k.bad);
    // [USER LABELS] Words asking to be told make it [Notice]; "if possible" makes it [Prefer]; words asking
    //   to be asked first ("ask me if it is over 30 USD") make it [Verify] (3.3). Any other condition gets
    //   its label from what follows: a confirmed form, or the user's answer.
    const fromWords = ["notice", "prefer", "verify"].includes(claim?.kind) ? claim.kind : null;
    items.push({
      id: `uc:${ruleHash(quote)}`, description: quote, stated_as: quote,
      constrains: Array.isArray(claim.constrains) ? claim.constrains.filter(s => typeof s === "string") : [],
      compare: null, extracted: true,
      ...(fromWords ? { label: fromWords, label_from_words: fromWords } : {}),
      located_at: located.ok ? located.located_at : null,
      ...(located.ok ? {} : { unlocated: located.why }),
      ...(w && !w.bad ? { withdrawal: w } : {}),
      ...(k && !k.bad ? { keep_request: k } : {}),
    });
  }
  const fresh = items.length - kept.length;
  const bad = (badWithdrawals.length ? `; ${badWithdrawals.length} taking back not kept (${badWithdrawals.join("; ")})` : "") +
    (badKeeps.length ? `; ${badKeeps.length} request to keep not taken (${badKeeps.join("; ")})` : "");
  return done(items, check("checked", (from > 0
    ? `${kept.length} condition(s) carried, ${fresh} taken from the user's new words` +
      (setAside ? ` (${setAside} claim(s) about words already read set aside)` : "")
    : `${items.length} condition(s) taken from the user's words`) + bad));
}
// The user's answers about the items themselves, kept with them so a later round of the unit carries them
//   and does not ask again.
function settleWithdrawals(items, answers) {
  const withdrawAnswers = answers?.withdrawals ?? {}, declinedForms = answers?.declinedForms ?? {};
  return items.map(it => {
    const d = declinedForms[it.id];
    if (d && !it.form_none && !it.withdrawal) {
      it = { ...it, form_none: { why: "the user said no to the proposed form, so the user approves it for the values shown",
                                 declined: { form: d.form, answered_at: d.answered_at } } };
    }
    if (it.withdrawal?.status !== "proposed") return it;
    const a = withdrawAnswers[it.id];
    if (!a || typeof a.answer !== "boolean") return it;
    return { ...it, withdrawal: { ...it.withdrawal, status: a.answer ? "confirmed" : "declined", answered_at: a.located_at ?? null } };
  });
}

// [APPROVAL BINDING] 6.3: an approval is bound to {slot_id, value}, is void when the value changes, and its
//   record keeps the set of slots shown with it.
function boundAnswer(raw, item, fieldsByName, checklistChanged) {
  if (raw === undefined || raw === null) return null;
  const targets = Array.isArray(item?.constrains) ? item.constrains : [];
  if (typeof raw === "boolean") {
    if (targets.length > 0) return { ok: false, why: "an approval that names no values cannot be bound to the slots it is about (6.3)" };
    if (checklistChanged) return { ok: false, why: "the rules changed since it was given, and it names no version (6.1)" };
    return { ok: true, answer: raw, approval: { answer: raw, shown: {}, rule_hash: null } };
  }
  if (typeof raw !== "object" || Array.isArray(raw) || typeof raw.answer !== "boolean") {
    return { ok: false, why: "not an approval: { answer: true|false, shown, rule_hash }" };
  }
  if (raw.rule_hash !== item?.rule_hash) return { ok: false, why: "it was given for another version of this item (6.1)" };
  const shown = raw.shown && typeof raw.shown === "object" ? raw.shown : {};
  for (const n of targets) {
    if (!(n in shown)) return { ok: false, why: `it does not say which ${n} it approved (6.3)` };
    const f = fieldsByName.get(n);
    if (!f || f.status !== "known" || stableJson(f.value) !== stableJson(shown[n])) {
      return { ok: false, why: `${n} is not the value it approved (6.3)` };
    }
  }
  return { ok: true, answer: raw.answer, approval: { answer: raw.answer, shown, rule_hash: raw.rule_hash } };
}

// Why an item is asked about before anything is compared.
function pendingFormNote(it) {
  return it.unlocated
    ? `the gate could not find these words in what the user typed (${it.unlocated}); confirming the form is the user saying the condition is theirs`
    : "no confirmed comparison form yet; whoever declared it confirms one (3.3)";
}

// Why a provider line is not compared.
function untranslatedNote(c) {
  return `the line could not be put into a comparable form: ${c?.form_untranslated?.why ?? "no reason recorded"}`;
}

// What the gate shows with an approval question: the item's version and the values it is about.
function approvalPrompt(item, fieldsByName) {
  const shown = {};
  for (const n of (Array.isArray(item?.constrains) ? item.constrains : [])) {
    const f = fieldsByName.get(n);
    if (f?.status === "known") shown[n] = f.value;
  }
  // [VERIFY MEASURED] The measurement a [Verify] line is asked for is shown with it.
  if (item?.measured_shown && typeof item.measured_shown === "object") Object.assign(shown, item.measured_shown);
  return { rule_hash: item?.rule_hash ?? null, shown };
}

// [VERIFY MEASURED] A [Verify] line compared in a measured form that does not fit is the user's to approve
//   (3.3; 4.5: what the user can answer goes to the user), for the measurement shown, not held: holding it
//   would make it a [Required]. The key the measurement is shown under: its name, unless a value the line
//   constrains has that name.
function measuredShownKey(cond, measure) {
  return (Array.isArray(cond?.constrains) ? cond.constrains : []).includes(measure) ? `${measure} (measured)` : measure;
}
// An approval holds for a measurement only when it names it, with the value measured now (6.3).
function approvedMeasurement(raw, shown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.shown || typeof raw.shown !== "object") {
    return { ok: false, why: "it does not say which measurement it approved (6.3)" };
  }
  for (const [k, v] of Object.entries(shown)) {
    if (!(k in raw.shown) || stableJson(raw.shown[k]) !== stableJson(v)) return { ok: false, why: `${k} is not the value it approved (6.3)` };
  }
  return { ok: true };
}

// [OPTIONAL] ({ declared_by, label, wording, mcpTool, constrains }) → { compare, constrains, description? },
//   null (no form fits), or undefined (no proposal). A proposal confirms nothing.
function proposeComparableForm() {
  return undefined;
}

// [OPTIONAL] ({ compare, constrains }) → null if the validator can run the form, a reason string if not.
//   A throw is read as cannot.
function checkFormRuns() {
  return null;
}

// [OPTIONAL — UNSAFE DEFAULT] (instruction, mcpTool, keptLines) → the user's conditions for this tool, located:
//   [{ quote, segment_index, span, constrains?, withdrawn_by?, kind?, keep? }], { none: "absent" }, or undefined.
//   kind: "notice" when the words ask to be told, "prefer" when they say "if possible"; otherwise left out.
//   keep: { quote, segment_index, span }, the user's words asking to keep it for next time.
//   keptLines: the words of the lines the user already keeps; one taken back is reported with its words
//   as the quote and withdrawn_by located.
//   A value the user asks to keep: { keep_value: <field>, quote, segment_index, span }, the words asking it.
//   A condition taken back is still reported, with withdrawn_by located like the condition.
function extractUserConditions() {
  return undefined;
}

// 5. Running preflight

// backstop — the last layer for failures that per-hook demotion cannot catch.
async function runPreflight(h, input) {
  try {
    return await runPreflightInner(h, input);
  } catch (e) {
    return {
      fixed: null, action_key: null, phase: null, fields: null, advisory_notes: "",
      user_checklist: input?.userChecklist ?? [],
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      gate: null,
      execution_decision: "definition_repair",   // backstop: an implementation gap (4.5c)
      // NOTE: the internal error message is carried verbatim. Filter what reaches the user in formatReason.
      reason: `preflight error: ${e?.message ?? String(e)}`,
      timestamp: h.now(),
    };
  }
}

// NOTE: there is no agentPolicy input. The gate compares declared conditions against the state of the world
//   at execution time; it does not judge the actor's permission, which belongs to the executing party or the
//   policy layer.
async function runPreflightInner(h, { userId, instruction, toolCall, mcpTool: mcpToolIn, preSetData, fixedPreSet, user_action_name, measured_data: measuredIn, priorExecutionState, userChecklist, userAnswers: userAnswersIn, checklistAnswers: checklistAnswersIn, intent_attempt, tool_attempt, ask_attempt, lookup_attempt, checklist_digest_at_instruction, derived_data: derivedIn, delegation }) {
  // Each item carries the version it is judged under (6.1), written by the gate, over anything the caller
  //   put there: its label, its wording, its comparison form.
  const withUserHash = items => items.map(i => (i && typeof i === "object" && !Array.isArray(i))
    ? { ...i, rule_hash: itemRuleHash(i, i.stated_as ?? i.description) } : i);
  let checklist = withUserHash(userChecklist ?? []);
  // The user's answers, read by the gate from the user's own words ([REPLIES]): approvals of items, and
  //   values the user approved.
  let checklistAnswers = {};
  let userAnswers = {};
  // Ceilings on the two resolution routes that can be retried (4.5: asking the user and the system lookup
  //   both have one; the adopting system sets it).
  let askAttempt = Number.isInteger(ask_attempt) && ask_attempt >= 0 ? ask_attempt : 0;
  let lookupAttempt = Number.isInteger(lookup_attempt) && lookup_attempt >= 0 ? lookup_attempt : 0;

  // Asks already spent on the Fixed checklist. Absent or malformed = 0. NOTE: caller-supplied and the
  //   library DOES read it, unlike input.tool_reselected_by_user.
  const attempt = Number.isInteger(intent_attempt) && intent_attempt >= 0 ? intent_attempt : 0;
  // Same rules for the Tool gate. Counted separately — see TOOL_ATTEMPT_LIMIT. Unlike the intent gate's,
  //   these records have a key, so the gate counts them too ([UNIT HISTORY]).
  let toolAttempt = Number.isInteger(tool_attempt) && tool_attempt >= 0 ? tool_attempt : 0;

  // Step 0: checklist id check. ABOVE every gate that talks to the user — a pure configuration defect,
  //   independent of instruction and mcpTool.
  // BREAKS: no id means no key to reattach the ask_user answer to.
  const unidentified = unidentifiedChecklistIndexes(checklist);
  if (unidentified.length > 0) {
    return {
      fixed: null, action_key: null, phase: null, fields: null, advisory_notes: "", user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      gate: null,   // Not a question. There is nothing for the user to answer
      execution_decision: "definition_repair",
      reason: `definition_repair: checklist item without id at index: ${unidentified.join(", ")}`,
      timestamp: h.now(),
    };
  }

  // Step 0-b: fixedPreSet is no longer accepted. It used to supply C2 when the utterance named no act; C2
  //   now comes only from the user's words (4.1, 4.1.1), and what the user calls a tool goes in
  //   user_action_name, which only the tool gate reads.
  if (fixedPreSet !== undefined) {
    return {
      fixed: null, action_key: null, phase: null, fields: null, advisory_notes: "", user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      gate: null,   // Not a question. There is nothing for the user to answer
      execution_decision: "definition_repair",
      reason: "definition_repair: fixedPreSet is no longer accepted — C2 comes only from the user's words; " +
              "pass what the user calls a tool as user_action_name (4.1.1)",
      timestamp: h.now(),
    };
  }

  // Step 0-c: inputs that are no longer accepted. Refused, not ignored — ignored, a caller that relies on
  //   them sees its runs change with nothing saying why. mcpTool        the gate reads the tool's definition
  //   itself, from the provider ([TOOL DEFINITION]) measured_data  the gate measures when it needs a value,
  //   with what it has settled ([MEASURE]) userAnswers / checklistAnswers  a reply is the user's words,
  //   appended to the instruction ([REPLIES])
  const retired = [
    ...(mcpToolIn !== undefined ? ["mcpTool (the gate reads the definition through readToolDefinition)"] : []),
    ...(measuredIn !== undefined ? ["measured_data (the gate measures through measure, with the values it settled)"] : []),
    ...(userAnswersIn !== undefined ? ["userAnswers (a reply is the user's words in the instruction)"] : []),
    ...(checklistAnswersIn !== undefined ? ["checklistAnswers (an approval is the user's words in the instruction)"] : []),
    ...(derivedIn !== undefined ? ["derived_data (a value made in a delegation is judged by runExecution, located at the delegation and the execution)"] : []),
  ];
  if (retired.length > 0) {
    return {
      fixed: null, action_key: null, phase: null, fields: null, advisory_notes: "", user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      gate: null,
      execution_decision: "definition_repair",
      reason: `definition_repair: no longer accepted — ${retired.join("; ")}`,
      timestamp: h.now(),
    };
  }
  // The tool call the model made. The gate runs on it: which tool, from its name; what the model put in its
  //   arguments is recorded and never read as a value (5.2: a value the model read is not a source).
  if (!toolCall || typeof toolCall !== "object" || typeof toolCall.name !== "string" || toolCall.name === "") {
    return {
      fixed: null, action_key: null, phase: null, fields: null, advisory_notes: "", user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      gate: null,
      execution_decision: "definition_repair",
      reason: "definition_repair: toolCall.name is required — the gate runs on the tool call the model made",
      timestamp: h.now(),
    };
  }
  // id: the model's id for this call, as its result goes back under it.
  const tool_call = { name: toolCall.name, arguments: toolCall.arguments ?? null, id: toolCall.id ?? null };

  // Step 1: settle Fixed. Hook failures do not throw — they come back as issues.
  // BREAKS: move this later and later returns record no action_key, severing the lineage.
  const { fixed, issues: fixedIssues } = await resolveFixedChecklist(h, instruction, { name: toolCall.name });

  // Step 1-a: intent gate. C1 and C2 share one ceiling — same remedy (restate), so separate counters would
  //   allow INTENT_ATTEMPT_LIMIT asks per slot.
  // BREAKS: drop this and an out-of-enum C1 is swallowed as deferred by Step 1-1's `!== "immediate"`.
  if (fixedIssues.length > 0) {
    const exhausted = attempt >= INTENT_ATTEMPT_LIMIT;
    return {
      fixed,                    // Recorded with nulls in the unsettled slots. Never a substituted value
      tool_call,
      action_key: null,         // buildActionKey needs C2 — no lineage. Lands under UNKEYED_RECORD_KEY
      phase: null,              // C1 undecided means phase is undecided. Not defaulted
      fields: null,
      advisory_notes: "",
      user_checklist: checklist,
      unknown_count: null,
      unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      gate: {
        // A hold that carries a gate. Distinct from the backstop's gate: null, which has no way back.
        kind: exhausted ? "intent_undetermined_exhausted" : "intent_undetermined",
        user_message: exhausted ? MSG_INTENT_EXHAUSTED : intentMessage(fixedIssues),
        // Answered in words, or in this field ([ACTION FIELD]).
        ...(exhausted ? {} : { answer_field: { ...ACTION_FIELD } }),
        // Equal to the next call's → +1. Unequal is NOT permission to reset (rule 2).
        intent_fingerprint: intentFingerprint(instruction),
        // null encodes rule 3: no value to auto-retry with.
        next_intent_attempt: exhausted ? null : attempt + 1,
        _diag: { issues: fixedIssues, attempt, limit: INTENT_ATTEMPT_LIMIT },   // Logs only — carries hook error text
      },
      // ask_user re-entry: raise intent_attempt and call again with the new instruction.
      execution_decision: exhausted ? "exhausted" : "ask_user",
      reason: `${exhausted ? "exhausted" : "ask_user"}: fixed undetermined (${fixedIssues.map(i => `${i.slot}:${i.code}`).join(", ")}) attempt=${attempt}/${INTENT_ATTEMPT_LIMIT}`,
      timestamp: h.now(),
    };
  }

  // NOTE: if the same instruction is classified "scheduled" again on the trigger re-run, it waits forever.
  // [DELEGATION] Opening a delegation is instruction time whatever the timing: its executions come later, each
  //   judged at trigger time (1.1, 4.5).
  const phase = delegation === true ? "at_instruction" : fixed.c1_when_case === "immediate" ? "at_trigger" : "at_instruction";

  // A key cannot be invented. On failure: action_key null, hold, and the record lands under
  //   UNKEYED_RECORD_KEY — the same fallback the fixedIssues path uses.
  // BREAKS: unwrapped, a throw reaches the backstop as gate: null, which has no way back.
  let keyFailure = null;
  const action_key = await safeHook(h.buildActionKey, [userId, fixed],
    e => { keyFailure = e?.message ?? String(e); return null; });
  if (keyFailure !== null) {
    return {
      fixed, tool_call, action_key: null, phase,
      fields: null, extra_fields: null,
      advisory_notes: "",
      user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      call_arguments: null,
      gate: { kind: "action_key_failed", _diag: { detail: keyFailure } },
      execution_decision: "definition_repair",
      reason: "definition_repair: action_key could not be built",
      timestamp: h.now(),
    };
  }

  // [UNIT HISTORY] This unit's own records, read from storage under its key: what it was asked, and how
  //   many times each route was tried. 4.5: a route that reached its ceiling has finished and is not tried
  //   again — so the count is the gate's, from the record, not a number the caller hands back.
  const history = await unitHistory(h, action_key, phase);
  if (history.available) {
    askAttempt = Math.max(askAttempt, history.ask_attempts);
    lookupAttempt = Math.max(lookupAttempt, history.lookup_attempts);
    toolAttempt = Math.max(toolAttempt, history.tool_attempts);
  }

  // [TOOL DEFINITION] Read now, from the provider, for the tool the model called.
  let defFailure = null;
  const definition = await safeHook(h.readToolDefinition, [toolCall.name],
    e => { defFailure = e?.message ?? String(e); return undefined; });
  const defProblem = defFailure !== null ? defFailure
    : (!definition || typeof definition !== "object" || Array.isArray(definition)) ? "no definition was returned"
    : definition.name !== toolCall.name ? `the definition returned is for ${JSON.stringify(definition.name ?? null)}, not ${JSON.stringify(toolCall.name)}`
    : null;
  if (defProblem !== null) {
    return {
      fixed, tool_call, action_key, phase,
      fields: null, extra_fields: null,
      advisory_notes: "",
      user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      call_arguments: null,
      gate: { kind: "tool_definition_unread", _diag: { detail: defProblem } },
      execution_decision: "definition_repair",
      reason: `definition_repair: tool definition not read (${defProblem})`,
      timestamp: h.now(),
    };
  }
  const mcpTool = definition;
  // Which definition this verdict was made under (6.1): the whole of it, and the input schema alone.
  const schemaHash = ruleHash(stableJson(mcpTool.inputSchema ?? null));
  // [CHECKLIST DOCUMENTS] With documents, the hash covers the lines that apply, each with its document, and
  //   documents names them; a definition without documents hashes as before.
  const fromDocuments = providerLines(mcpTool.checklist);
  const tool_definition = { name: mcpTool.name,
    hash: ruleHash(stableJson({ description: mcpTool.description ?? null, inputSchema: mcpTool.inputSchema ?? null,
      ...(Array.isArray(mcpTool.checklist) ? { checklist: fromDocuments.map(l => [l.document, l.label, l.text]) } : {}) })),
    schema_hash: schemaHash,
    ...(Array.isArray(mcpTool.checklist) ? { documents: [...new Set(fromDocuments.map(l => l.document))] } : {}) };
  const toolFacts = { tool_call, tool_definition };

  // [REPLIES] What the user's words say about the questions this unit asked.
  const replies = await readUserReplies(h, instruction, history);
  userAnswers = replies.userAnswers;
  checklistAnswers = replies.checklistAnswers;
  const answerChecks = [...replies.checks];
  // [FORM FIELDS] Values typed into fields: taken only for a value question asked before them, one line,
  //   not empty.
  const formValues = {};
  for (const [i, seg] of (Array.isArray(instruction) ? instruction : []).entries()) {
    if (seg?.trust !== "user" || typeof seg.field !== "string" || typeof seg.text !== "string") continue;
    if (seg.field === ACTION_FIELD.target) continue;   // what is wanted ([ACTION FIELD]), not a value
    const a = history.available ? history.asked.get(seg.field) : null;
    const isValue = a?.question?.kind === "value" && !Array.isArray(a.question.choices) && seg.field === `value:${a.question.slot}`;
    const ok = isValue && i >= a.asked_through && seg.text.trim() !== "" && !/[\r\n]/.test(seg.text);
    if (!ok) {
      answerChecks.push({ id: `${seg.field}:answer`, kind: "answer", target: seg.field, slot: a?.question?.slot ?? null,
        item: a?.question?.id ?? null, status: "rejected", source: "instruction", located_at: { segment_index: i, field: seg.field },
        note: !a ? `${JSON.stringify(seg.field)} was not asked in this unit`
          : !isValue ? "a value typed into this field is not taken: the question asks for a yes or no, or a choice"
          : i < a.asked_through ? `segment ${i} comes before the question was asked`
          : "a value typed into a field is one line, not empty" });
      continue;
    }
    formValues[a.question.slot] = { value: seg.text, segment_index: i, field: seg.field };
  }
  // [FORM DECLINED] The user's no to a proposed form, by item: that condition is approved by the user for
  //   the values shown from now on in this unit, and no form is proposed for it again (see
  //   userConditionsFromInstruction).
  const declinedForms = {};
  for (const f of replies.forms) {
    if (f.answer === false && typeof f.question?.id === "string") {
      declinedForms[f.question.id] = { form: f.question.form ?? null, answered_at: f.located_at ?? null };
    }
    if (f.answer !== true) continue;
    const q = f.question;
    try {
      await recordFormDecision(h, { declared_by: "user", tool: mcpTool.name, user_id: userId ?? null, label: q.label ?? "",
        wording: q.wording }, { form: q.form, approved_by: `user:${userId ?? ""}` }, "approved");
    } catch (e) {
      answerChecks.push({ id: `${q.target}:confirm`, kind: "answer", target: q.target, slot: null, item: q.id ?? null,
        status: "unverified", source: null, note: `the confirmed form could not be kept: ${e?.message ?? String(e)}` });
    }
  }

  // [CORE] Step 1-0: Tool determination gate. Must sit above getRequiredFields/getAdvisoryNotes.
  // BREAKS: move it lower and an undetermined Tool's required/description ride into the gate.
  const fromRecord = matchFromUserActionName(fixed.c2_user_action_name, mcpTool?.name ?? null, user_action_name);
  const toolAsShown = mcpTool && typeof mcpTool === "object" ? toolsForModel([mcpTool])[0] : mcpTool;
  const matchResult = fromRecord.result ?? await safeHook(h.confirmToolNameMatchesIntent, [fixed.c2_user_action_name, toolAsShown],
    e => ({ approved: false, reason: `hook_error: ${e?.message ?? String(e)}` }));
  const matchedBy = fromRecord.result ? "record" : "judgment";
  // Shape is checked too. undefined and missing fields are also not approved — a hook's silence is not approval.
  const c3Approved = matchResult?.approved === true;
  const c3Reason = matchResult?.reason ?? (c3Approved ? null : "hook did not return { approved, reason }");
  // Recorded on both paths, from the same expression the gate branches on — record and decision cannot
  //   disagree.
  // BREAKS: read c3_match.approved as permission downstream and it is a bypass switch.
  fixed.c3_match = { approved: c3Approved, reason: c3Reason, matched_by: matchedBy,
                     ...(fromRecord.note ? { record_note: fromRecord.note } : {}) };
  if (!c3Approved) {
    // ask_user until the ceiling. Undetermined is something to ask about, not a defect.
    const toolExhausted = toolAttempt >= TOOL_ATTEMPT_LIMIT;
    return {
      fixed, ...toolFacts, action_key, phase,
      fields: null,
      advisory_notes: "",              // Do not carry an undetermined Tool's description
      user_checklist: checklist,       // Echo of the raw input. Not a verification result
      unknown_count: null,             //   "no decision made" is expressed by count: null
      unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      gate: {
        // A hold that carries a gate, as in Step 1-a. Distinct from the backstop's gate: null.
        kind: toolExhausted ? "tool_undetermined_exhausted" : "tool_undetermined",
        user_message: toolExhausted ? MSG_TOOL_EXHAUSTED : MSG_TOOL_UNDETERMINED,
        ...(toolExhausted ? {} : { answer_field: { ...ACTION_FIELD } }),
        // null means there is no value to auto-retry with.
        next_tool_attempt: toolExhausted ? null : toolAttempt + 1,
        // Logs only. A mismatch and a hook exception are operationally different signals.
        _diag: {
          candidate_tool: mcpTool?.name ?? null,
          user_action: fixed?.c2_user_action_name ?? null,
          reason: c3Reason,
          attempt: toolAttempt, limit: TOOL_ATTEMPT_LIMIT,
        },
      },
      // ask_user re-entry: raise tool_attempt and call again with the model's NEW tool call.
      execution_decision: toolExhausted ? "exhausted" : "ask_user",
      reason: `${toolExhausted ? "exhausted" : "ask_user"}: tool undetermined (${c3Reason}) attempt=${toolAttempt}/${TOOL_ATTEMPT_LIMIT}`,
      timestamp: h.now(),
    };
  }

  // ── Everything below is reached only after the Tool is determined ───────────

  // Step 2: Provider Checklist — separate enforceable from advisory
  const advisoryNotes = await h.getAdvisoryNotes(mcpTool);
  // Declared conditions. Obtained from the tool, not from input: the provider declares these, and per 4.4
  //   the provider checklist comes from the tool's own declarations once the tool is settled.
  const rawProviderConditions = await safeHook(h.getProviderConditions, [mcpTool],
    e => [{ id: null, label: null, note: `getProviderConditions failed: ${e?.message ?? String(e)}` }]);
  // [DELEGATION] What the provider declared and the schema, as read now: an execution compares them with
  //   what it reads then (6.1).
  const delegationBasis = delegation === true
    ? { provider_raw_hash: providerRawHash(rawProviderConditions), schema_hash: schemaHash, user_id: userId ?? null } : null;
  // Normalized here rather than at the loop: the at_instruction records carry this array too, and a hook
  //   that returns a non-array would otherwise put null in provider_checklist, which already means "no
  //   decision made".
  const formRequests = [];
  const providerConditions = await formsAtOnce(Array.isArray(rawProviderConditions) ? rawProviderConditions : [],
    (c, requests) => (c && typeof c === "object" && !Array.isArray(c)
      ? withConfirmedForm(h, c, { declared_by: "provider", tool: mcpTool?.name ?? null, userId, mcpTool }, requests)
      : c), formRequests);

  // [USER CONDITIONS] The conditions the user stated in this instruction join the user checklist (4.4: made
  //   at instruction time, from the trusted part of the instruction).
  const extraction = await userConditionsFromInstruction(h, wordsOnly(instruction), mcpTool, checklist, history.conditions,
    { withdrawals: replies.withdrawals, declinedForms });
  const extractionChecks = extraction.checks;
  const extractedItems = await formsAtOnce(extraction.items,
    (it, requests) => withConfirmedForm(h, it, { declared_by: "user", tool: mcpTool?.name ?? null, userId, mcpTool }, requests), formRequests);
  // [USER LABELS] A labelled line the user keeps in words alone (in_words: true, as in their file for the
  //   tool, 4.4): a [Required] one with no form yet is put into one as a condition stated now would be; a
  //   [Verify] one is the user's to approve. A standing item without in_words is compared as before: by its
  //   form, or by the adopter's own verifyUserChecklistItem.
  // [KEEP] A kept line the user takes back in their words: asked about, as a condition taken back is.
  // [ANSWER FIRST] The user's answer to the question about a kept line (approved, declined, or not something
  //   to ask) is what they said about that line: the same message is not read again as taking it back.
  //   Words that take it back in a message with no answer to it still do.
  const answeredIn = it => {
    const a = checklistAnswers?.[it.id];
    return a && (a.answer === true || a.answer === false || a.prefer === true) ? a.located_at?.segment_index ?? null : null;
  };
  checklist = settleWithdrawals(checklist.map(it => {
    const w = it && typeof it === "object" ? extraction.standingWithdrawals?.[it.id] : null;
    if (w && answeredIn(it) !== null && answeredIn(it) === w.located_at?.segment_index) return it;
    return w && !it.withdrawal ? { ...it, withdrawal: w } : it;
  }), { withdrawals: replies.withdrawals });
  const standingItems = await formsAtOnce(checklist,
    (it, requests) => (it && typeof it === "object" && !Array.isArray(it) && userLabelOf(it)
      ? withConfirmedForm(h, it, { declared_by: "user", tool: mcpTool?.name ?? null, userId, mcpTool }, requests)
      : it), formRequests);
  checklist = withUserHash([...standingItems, ...extractedItems]);
  // [NOT TO ASK] The user's answer that an item they were asked to approve is not something to ask: bound to
  //   the item's version (6.1), it makes the item what they would like ([Prefer], 3.3).
  const preferAnswered = it => {
    const a = it && typeof it === "object" ? checklistAnswers?.[it.id] : null;
    return a && a.prefer === true && a.rule_hash === it.rule_hash ? { located_at: a.located_at ?? null } : null;
  };
  // Each provider condition carries its version (6.1), written by the gate after its form is attached.
  for (let i = 0; i < providerConditions.length; i++) {
    const c = providerConditions[i];
    if (c && typeof c === "object" && !Array.isArray(c)) providerConditions[i] = { ...c, rule_hash: itemRuleHash(c, c.description) };
  }

  // [VERSION] 6.1: the record says which checklist a verdict was made under, and a changed checklist voids
  //   earlier verdicts made under it — they are judged again, not re-checked.
  const checklist_digest = ruleHash([
    ...providerConditions.map(c => `p:${c?.rule_hash ?? ""}`),
    ...checklist.map(i => `u:${i?.rule_hash ?? ""}`),
    `s:${schemaHash}`,
  ].sort().join("\n"));
  const checklistChanged = typeof checklist_digest_at_instruction === "string" &&
    checklist_digest_at_instruction !== checklist_digest;
  // Filled by the binding as the loops run; read when the record is assembled.
  const voidedApprovals = [];
  const checklistChangedNow = () => (checklistChanged
    ? { at_instruction: checklist_digest_at_instruction, now: checklist_digest, approvals_voided: voidedApprovals.map(v => v.id) }
    : null);

  // [VALUE SOURCE] Who may give each slot's value, from the conditions that say so.
  const sourceRules = valueSourceRules(providerConditions);

  // [MEASURE] Every measurement of this round goes through here: the port is called with the values settled
  //   so far, and each call is recorded (measurements).
  const measurements = [];
  const measureCache = new Map();
  const settledValues = {};
  async function measureNow(name, values) {
    const args = { values: { ...values }, userId: userId ?? null, tool: mcpTool.name };
    const cacheKey = `${name}\u0000${stableJson(args.values)}`;
    if (measureCache.has(cacheKey)) return measureCache.get(cacheKey);
    const out = await safeHook(h.measure, [name, args], lookupFailed("measured_data"));
    const none = noneReport(out);
    measurements.push({
      name, with: Object.keys(args.values).sort(),
      result: out?.[LOOKUP_HOOK_FAILED] ? "failed" : out === undefined ? "no_report"
        : none ? (none === "malformed" ? "rejected" : none)
        : out?.valid === true ? "found" : out?.valid === false ? "cannot_answer" : "rejected",
      ...(out?.valid === true && !none ? { value: out.value } : {}),
      ...(out?.[LOOKUP_HOOK_FAILED] ? { note: out.detail } : {}),
    });
    measureCache.set(cacheKey, out);
    return out;
  }

  const ctx = { userAnswers, checklistAnswers, instruction, preSetData, priorExecutionState,
                // read by resolveField: does a range exist for a slot settled at execution (3.3). Not what the
                //   user asked to be told, nor what they would like: neither limits a value.
                userChecklist: checklist.filter(i => !userNotALimit(i) && !preferAnswered(i)),
                phase,   // The basis for applyFieldPolicy's per-phase judgment
                fieldSchemas: mcpTool?.inputSchema?.properties ?? {},
                sourceRules,
                valueApprovals: replies.valueApprovals,   // the user's yes to a value shown, bound to it
                readValues: history.values,               // values read in earlier rounds of the unit ([VALUE READ ONCE])
                formValues,                               // values typed into the form's fields ([FORM FIELDS])
                wordsOnly: wordsOnly(instruction),        // what the hooks that read words see ([FORM FIELDS])
                choicesAsked: Object.fromEntries([...history.asked.values()]
                  .filter(a => a.question?.kind === "value" && Array.isArray(a.question.choices))
                  .map(a => [a.question.slot, { asked_through: a.asked_through }])),   // [LOWER DIFFERS]
                measure: name => measureNow(name, settledValues),
                mcpTool };

  // [QUESTIONS] What the model is given to ask the user, when the decision is ask_user.
  async function buildQuestions({ askFields, approveItems, formItems, withdrawItems = [], values = [], waitingItems = [] }) {
    // [WITHDRAW ALONE] A condition the user's later words may take back is asked on its own, before
    //   anything else: removing it is a new declaration of the user's (3.5), and a yes is for it alone.
    if (withdrawItems.length > 0) { askFields = []; approveItems = []; formItems = []; waitingItems = []; }
    const questions = [], block = [], checks = [];
    const shownValues = {};
    for (const f of askFields) {
      const schema = ctx.fieldSchemas?.[f.name];
      // [LINES ON A VALUE] The provider's lines shown with a value question: those on who gives the value
      //   and what it must meet.
      const lines = providerConditions
        .filter(c => c && typeof c === "object" && c.compare?.source !== "measured_data" &&
          (valueSourceRule(c)?.slot === f.name || (Array.isArray(c.constrains) && c.constrains.includes(f.name))))
        .map(c => ({ id: c.id ?? null, label: c.label ?? null, text: c.description ?? null }));
      if (f.lower_differs) {
        const choices = [{ value: f.lower_differs.said.value, from: "instruction" },
                         { value: f.lower_differs.other.value, from: f.lower_differs.other.from }]
          .map(c => ({ ...c, shown_text: renderValue(c.value, schema), from_text: FROM_TEXT[c.from] ?? c.from }));
        questions.push({ target: `value:${f.name}`, kind: "value", slot: f.name, schema: schema ?? null, lines, choices });
        block.push(`${f.name}: ${choices.map(c => `${c.shown_text} (${c.from_text})`).join(" or ")} — which one?`);
        continue;
      }
      let proposal, from = null;
      if (f.stored_candidate) { proposal = f.stored_candidate.value; from = "stored"; }
      else if (f.prior_candidate) { proposal = f.prior_candidate.value; from = "prior_state"; }
      else {
        let failure = null;
        const p = await safeHook(h.proposeValue, [f.name, instruction, schema ?? null],
          e => { failure = e?.message ?? String(e); return undefined; });
        if (failure !== null) {
          checks.push({ id: `${f.name}:candidate`, kind: "candidate", slot: f.name, status: "rejected", source: null,
                        note: `proposeValue failed: ${failure}` });
        } else if (p && typeof p === "object" && "value" in p) { proposal = p.value; from = "model"; }
      }
      let candidate = null;
      if (from !== null) {
        const v = schema === undefined || schema === null ? null
          : await safeHook(h.validateFieldSchema, [proposal, schema, ctx, f.name], e => ({ unverified: e?.message ?? String(e) }));
        if (v === null || v === undefined) {
          candidate = { value: proposal, from, shown_text: renderValue(proposal, schema),
                        ...(FROM_TEXT[from] ? { from_text: FROM_TEXT[from] } : {}) };
          checks.push({ id: `${f.name}:candidate`, kind: "candidate", slot: f.name, status: "checked",
                        source: from === "prior_state" ? "prior_state" : null, note: "shown to the user to approve" });
        } else {
          checks.push({ id: `${f.name}:candidate`, kind: "candidate", slot: f.name, status: "rejected", source: null,
            note: typeof v === "string" ? `not shown: ${v}`
              : `not shown: its format could not be checked (${v?.unverified ?? "unreadable reply"})` });
        }
      }
      if (candidate) shownValues[f.name] = candidate.value;
      questions.push({ target: `value:${f.name}`, kind: "value", slot: f.name, schema: schema ?? null, lines,
                       ...(candidate ? { candidate } : {}) });
      block.push(candidate
        ? `${f.name} = ${candidate.shown_text}${candidate.from_text ? ` (${candidate.from_text})` : ""}`
        : `${f.name}: not given yet`);
    }
    const valuesByName = new Map(values.map(f => [f?.name, f]));
    const shownWith = waitingItems.filter(it => Array.isArray(it.waiting_on) && it.waiting_on.length > 0 &&
      it.waiting_on.every(n => n in shownValues)).map(it => {
      const shown = { ...approvalPrompt(it, valuesByName).shown };
      for (const n of it.waiting_on) shown[n] = shownValues[n];
      return { id: it.id, declared_by: "user", description: it.description ?? it.stated_as ?? null, approve: { rule_hash: it.rule_hash ?? null, shown } };
    });
    for (const it of [...approveItems, ...shownWith]) {
      const shown = it.approve?.shown ?? {};
      const shown_text = Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, renderValue(v, ctx.fieldSchemas?.[k])]));
      questions.push({ target: `approve:${it.id}`, kind: "approve", id: it.id, label: it.label ?? null,
                       declared_by: it.declared_by ?? null,
                       description: it.description ?? null, shown, shown_text, rule_hash: it.approve?.rule_hash ?? null });
      const vals = Object.entries(shown_text).map(([k, v]) => `${k} = ${v}`).join(", ");
      block.push(`${it.description ?? it.id}${vals ? ` — for ${vals}` : ""}`);
    }
    for (const r of formItems) {
      questions.push({ target: `form:${r.item_id}`, kind: "confirm_form", id: r.item_id, wording: r.wording,
                       form: r.proposal, text: r.proposal_text, key: r.key, ...(r.label ? { label: r.label } : {}) });
      block.push(`"${r.wording}" — will be checked like this: ${r.proposal_text}`);
    }
    // withdraw  a condition the user's later words take back, shown with those words: yes removes it.
    for (const it of withdrawItems) {
      questions.push({ target: `withdraw:${it.id}`, kind: "withdraw", id: it.id, stated_as: it.stated_as,
                       withdrawn_by: it.withdrawal.quote });
      block.push(`"${it.stated_as}" — remove this condition? (you said: "${it.withdrawal.quote}")`);
    }
    // [SETTLED] The values already settled that the model's call does not carry as they are: the model
    //   reads its own call, and a real model, its call saying "my usual spot" and the place settled from the
    //   seller's saved setting, asked the seller where that was, outside the gate.
    const askedNames = new Set(askFields.map(f => f.name));
    const args = tool_call.arguments && typeof tool_call.arguments === "object" ? tool_call.arguments : {};
    const settled = values
      .filter(f => f?.status === "known" && !askedNames.has(f.name) && FROM_TEXT[f.source] &&
                   !(f.name in args && sameCallValue(args[f.name], f.value, ctx.fieldSchemas?.[f.name])))
      .map(f => `${f.name} = ${renderValue(f.value, ctx.fieldSchemas?.[f.name])} (${FROM_TEXT[f.source]})`);
    return { questions, block, checks, settled };
  }
  const askedThrough = Array.isArray(instruction) ? instruction.length : 0;

  // Step 2-a: candidate slots. The superset the lookup may try, not the slot list.
  let candidateFailure = null;
  const candidates = await safeHook(h.getCandidateSlots, [mcpTool],
    e => { candidateFailure = e?.message ?? String(e); return null; });
  if (!Array.isArray(candidates)) {
    // An unreadable schema is not a tool with no arguments.
    return {
      fixed, ...toolFacts, measurements, action_key, phase,
      fields: null, extra_fields: null,
      advisory_notes: advisoryNotes,
      user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      call_arguments: null,
      gate: {
        kind: "schema_unsupported",
        _diag: { detail: candidateFailure ?? "getCandidateSlots returned no list" },
      },
      execution_decision: "definition_repair",
      reason: "definition_repair: tool input schema undetermined or unsupported",
      timestamp: h.now(),
    };
  }

  // Step 3: per-field lookup chain → Known/Unknown records. Common to both phases.
  // BREAKS: skip it for non-immediate work and a missing value surfaces at trigger time, with nobody to
  //   ask.
  const rankOf = async name => {
    const declared = await safeHook(h.getAllowedSources, [name, mcpTool], () => null);
    const rule = sourceRules.get(name);
    const allowed = [...allowedSourceSet(declared)].filter(x => !rule || rule.sources.has(x));
    if (!allowed.includes("measured_data")) return 0;
    return allowed.every(x => x === "measured_data" || x === "prior_state") ? 2 : 1;
  };
  const ranks = new Map();
  for (const n of candidates) ranks.set(n, await rankOf(n));
  const lookupOrder = [...candidates].sort((a, b) => ranks.get(a) - ranks.get(b));
  const resolvedAll = [];
  for (const fieldName of lookupOrder) {
    const f = await resolveField(h, fieldName, ctx);
    if (f.status === "known") settledValues[fieldName] = f.value;
    resolvedAll.push(f);
  }
  // Back in the schema's order, so the record reads as before.
  resolvedAll.sort((a, b) => candidates.indexOf(a.name) - candidates.indexOf(b.name));

  // Step 3-0: materialize the slot list. Only names that came back known are handed over.
  const groundedNames = resolvedAll.filter(f => f.status === "known").map(f => f.name);
  const slotSet = await safeHook(h.materializeSlots, [mcpTool, groundedNames],
    e => ({ status: "unsupported", detail: `materializeSlots hook failed: ${e?.message ?? String(e)}` }));

  if (!slotSet || slotSet.status === "unsupported") {
    return {
      fixed, ...toolFacts, measurements, action_key, phase,
      fields: null,                 // No slot decision was made. Distinct from []
      extra_fields: resolvedAll,
      advisory_notes: advisoryNotes,
      user_checklist: checklist,
      unknown_count: null, unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      call_arguments: null,
      gate: {
        kind: "schema_unsupported",
        _diag: { detail: slotSet?.detail ?? "materializeSlots returned no status",
                 lookup_failures: lookupFailures(resolvedAll) },
      },
      execution_decision: "definition_repair",
      reason: `definition_repair: slot list could not be materialized (${slotSet?.detail ?? "no status"})`,
      timestamp: h.now(),
    };
  }

  if (slotSet.status === "branch_unresolved" || slotSet.status === "branch_conflict") {
    // NOTE: no ceiling here, same as the value gate.
    const conflict = slotSet.status === "branch_conflict";
    return {
      fixed, ...toolFacts, measurements, action_key, phase,
      fields: null,
      extra_fields: resolvedAll,
      advisory_notes: advisoryNotes,
      user_checklist: checklist,
      unknown_count: null,          // No slot list to count against
      unverified_checklist_count: null,
      provider_checklist: null, unverified_provider_count: null,
      call_arguments: null,
      gate: {
        kind: conflict ? "branch_conflict" : "branch_unresolved",
        user_message: conflict ? MSG_BRANCH_CONFLICT : MSG_BRANCH_UNRESOLVED,
        branch_options: slotSet.options,   // For rendering
        _diag: { grounded: groundedNames, matched: slotSet.matched ?? null,
                 lookup_failures: lookupFailures(resolvedAll) },
      },
      execution_decision: "ask_user",
      reason: `ask_user: ${slotSet.status} (grounded=${groundedNames.length})`,
      timestamp: h.now(),
    };
  }

  // Step 3-1: partition. fields = what blocks, extra_fields = looked up but not gating.
  // BREAKS: merge the two and an absent optional argument blocks execution.
  const byName = new Map(resolvedAll.map(f => [f.name, f]));
  const slotNames = new Set(slotSet.required);
  // A slot outside the candidate set was never looked up. Unknown, never assumed absent.
  // BREAKS: leave the route off — as this did — and the slot sits in no routed list, the gate reads clean,
  //   and the decision is execute with a required slot unknown (3.4).
  const fields = slotSet.required.map(name => byName.get(name) ?? {
    name, value: undefined, status: "unknown", source: null, origin_source: null,
    allowed_sources: null, route: "definition_repair", lookup_trace: [],
    pending_at_trigger: false, note: "slot was not in the candidate set", resolved_at: h.now(),
  });
  // [SAID OPTIONAL] An optional argument the user gave a value for is part of what the user asked for.
  const saidOptional = f => f.status === "unknown" && !slotNames.has(f.name) &&
    !(f.lookup_trace ?? []).some(t => t.source === "user_answer" && t.result === "absent") &&
    (f.lookup_trace ?? []).some(t => t.source === "instruction" && t.result === "found");
  for (const f of resolvedAll) {
    if (!saidOptional(f)) continue;
    slotNames.add(f.name);
    fields.push({ ...f, optional: true });
  }
  const extra_fields = resolvedAll.filter(f => !slotNames.has(f.name));

  // The value checks (format, limit wording), from the field records.
  const value_checks = [...valueChecksFrom(fields, extra_fields, ctx.fieldSchemas), ...extractionChecks, ...answerChecks];
  const valueCheckRepair = value_checks.filter(c => c.status === "unverified");
  const unverified_value_check_count = valueCheckRepair.length;
  const valueCheckRepairList = () => valueCheckRepair.map(c =>
    ({ id: c.id, kind: c.kind, slot: c.slot, note: c.note ?? null }));

  // Step 3-a: non-immediate branch — values now, conditions at trigger time.
  if (phase === "at_instruction") {
    holdUnroutedForRepair(fields);
    // [DELEGATION] A field settled at execution, bound by a line (3.3: its range) and open to a value made in
    //   the delegation, is made at the trigger: it is not asked now. Any other blank is asked now, while the
    //   user is here.
    if (delegation === true) {
      for (const f of [...fields, ...extra_fields]) {
        if (f.status === "unknown" && f.settled_at_execution === true && (f.allowed_sources ?? []).includes("derived_data") &&
            linesOn(f.name, checklist, providerConditions).length > 0) {
          f.pending_at_trigger = true;
          f.made_in_delegation = true;
        }
      }
    }
    const unknownNow = fields.filter(f => f.status === "unknown");
    // Same routes as the immediate path, read from each slot. What blocks the scheduling is only what can
    //   be settled NOW: a blank the user can answer, while the user is still here, and a gap in a
    //   declaration, which waiting will not fill. 10: a slot only the system can answer is NOT settled now.
    //   4.5: only what was confirmed by asking is fixed at instruction time; the rest is checked again at the
    //   trigger, and system state is measured at execution time, not inherited (3.5).
    // BREAKS: split on lookup_failed alone — as this once did — and a measurement-only slot reaches the
    //   user as a question on this phase while the immediate path correctly withholds it.
    const repairNow = unknownNow.filter(f => f.route === "definition_repair");
    const failedNow = repairNow.filter(f => f.lookup_failed === true);
    const gapsNow = repairNow.filter(f => f.lookup_failed !== true);
    const blocking = unknownNow.filter(f => f.pending_at_trigger !== true && f.route === "ask_user");
    const systemNow = unknownNow.filter(f => f.route === "system_lookup");
    const pendingCount = unknownNow.length - blocking.length - repairNow.length;
    const askExhaustedNow = askAttempt >= h.limits.ask;
    // Confirming a form is a declaration-time act (3.3), so it is settled now, while the user is here: the
    //   user's conditions ask; a provider line that could not be translated is a gap waiting will not fill.
    const userFormsNow = checklist.filter(i => i?.form_pending);
    const providerFormsNow = providerConditions.filter(c => c?.form_untranslated);
    // [APPROVED AT INSTRUCTION] 4.5: what is confirmed by asking the user is confirmed at instruction time,
    //   while the user is here.
    const fieldsNow = new Map([...fields, ...extra_fields].map(f => [f.name, f]));
    // Which items those are is read the way the trigger reads it: one whose form is the user's approval
    //   (form_none, kind user_approval), and one with no form at all that the adopter's own comparison leaves
    //   unverified for these values (the hook is asked, as at the trigger; its result is not a verdict here,
    //   only whether the user would be asked).
    const settledNow = it => it && typeof it === "object" && !it.form_pending && !it.form_untranslated &&
      it.withdrawal?.status !== "proposed" && it.withdrawal?.status !== "confirmed" &&
      Array.isArray(it.constrains ?? []) && (it.constrains ?? []).every(n => fieldsNow.get(n)?.status === "known");
    const ctxNow = { ...ctx, fields, extra_fields, checklistAnswers: {}, measurements: {} };
    const leftToTheUser = async (it, hook) => {
      if (it.form_none || it.compare?.kind === "user_approval") return true;
      if (it.compare !== null && it.compare !== undefined) return false;
      const out = await safeHook(hook, [it, ctxNow], () => ({ status: "unverified" }));
      return !(out?.status === "verified" || out?.status === "checked" || (out?.status === "unmet" && out?.source));
    };
    const userApprovals = [], providerApprovals = [];
    for (const it of checklist) {
      if (userNotALimit(it) || preferAnswered(it)) continue;   // told, or what the user would like: nothing to approve
      if (settledNow(it) && await leftToTheUser(it, h.verifyUserChecklistItem)) userApprovals.push(it);
    }
    for (const c of providerConditions) {
      if (settledNow(c) && normalizeProviderLabel(c.label) === "verify" && !valueSourceRule(c) &&
          await leftToTheUser(c, h.verifyProviderCondition)) providerApprovals.push(c);
    }
    const approvalsNow = [
      ...userApprovals.map(it => ({ it, declared_by: "user" })),
      ...providerApprovals.map(it => ({ it, declared_by: "provider" })),
    ].map(a => ({ ...a, b: boundAnswer(checklistAnswers?.[a.it.id], a.it, fieldsNow, checklistChanged) }));
    for (const a of approvalsNow) if (a.b && !a.b.ok) voidedApprovals.push({ id: a.it.id, why: a.b.why });
    const approveNow = approvalsNow.filter(a => !a.b?.ok);
    const declinedNow = approvalsNow.filter(a => a.b?.ok && a.b.answer === false);
    // The record's view of the items: what was asked or answered now is written on a copy.
    const approvalOf = new Map(approvalsNow.map(a => [a.it, a]));
    const withApprovalNow = items => items.map(it => {
      const p = preferAnswered(it);
      if (p) return { ...it, label: "prefer", label_was: it.label ?? null, prefer_answer: p, answered_at: "at_instruction" };
      const a = approvalOf.get(it);
      if (!a) return it;
      return a.b?.ok
        ? { ...it, approval: a.b.approval, approved_at: "at_instruction" }
        : { ...it, ...(a.b ? { approval_voided: a.b.why } : {}), approval_asked_at: "at_instruction" };
    });
    const approveList = declared_by => approveNow.filter(a => a.declared_by === declared_by).map(a => a.it);
    // [Notice] lines go with what is asked now, too: the user is here now, and may not be when the call is
    //   due.
    const disclosuresNow = [
      ...providerConditions.filter(c => c && typeof c === "object" && normalizeProviderLabel(c.label) === "notice")
        .map(c => ({ id: c.id ?? null, description: c.description, declared_by: "provider", required_before_execution: true })),
      ...checklist.filter(i => userLabelOf(i) === "notice" && i.withdrawal?.status !== "confirmed")
        .map(i => ({ id: i.id ?? null, description: i.description ?? i.stated_as ?? null, declared_by: "user", required_before_execution: true })),
    ];

    if (declinedNow.length > 0) {
      const unmet = declinedNow.map(a => ({ id: a.it.id, description: a.it.description ?? a.it.stated_as ?? null,
        note: "the user said it does not hold for the values shown", declared_by: a.declared_by,
        ...(a.declared_by === "provider" ? { label: a.it.label } : {}) }));
      return {
        fixed, ...toolFacts, measurements, action_key, phase, fields, extra_fields,
        advisory_notes: advisoryNotes,
        user_checklist: withApprovalNow(checklist),
        unknown_count: unknownNow.length,
        unverified_checklist_count: null,
        provider_checklist: withApprovalNow(providerConditions),
        unverified_provider_count: null,
        value_checks, unverified_value_check_count,
        checklist_digest, checklist_changed: checklistChangedNow(),
        call_arguments: null,
        gate: { kind: "unmet", unmet, unknown_fields: [], unverified_checklist: [],
                ...(disclosuresNow.length ? { disclosures: disclosuresNow } : {}),
                next_ask_attempt: askExhaustedNow ? null : askAttempt,
                _diag: { phase, pending_at_trigger: pendingCount, lookup_failures: lookupFailures(fields) } },
        execution_decision: "hold",
        reason: `hold: unmet — ${unmet.map(u => `${u.id} [${u.declared_by}] (${u.note})`).join("; ")}`,
        timestamp: h.now(),
      };
    }

    if (blocking.length > 0 || repairNow.length > 0 || valueCheckRepair.length > 0 ||
        userFormsNow.length > 0 || providerFormsNow.length > 0 || approveNow.length > 0) {
      const decision = (repairNow.length || valueCheckRepair.length || providerFormsNow.length) ? "definition_repair"
        : askExhaustedNow ? "exhausted" : "ask_user";
      const asked = decision === "ask_user"
        ? await buildQuestions({ askFields: blocking,
            approveItems: approveNow.map(a => ({ id: a.it.id, declared_by: a.declared_by, ...(a.declared_by === "provider" ? { label: a.it.label } : {}),
              description: a.it.description ?? a.it.stated_as ?? null, approve: approvalPrompt(a.it, fieldsNow) })),
            formItems: formRequests.filter(r => r.proposal && userFormsNow.some(i => i.id === r.item_id)),
            withdrawItems: checklist.filter(i => i?.withdrawal?.status === "proposed"),
            values: [...fields, ...extra_fields],
            // An item the user approves for a value still being asked is asked with it, for the value shown
            //   ([SHOWN TOGETHER]), as at the trigger.
            waitingItems: checklist.filter(i => i && typeof i === "object" && !userNotALimit(i) && !preferAnswered(i) && !i.form_pending &&
                (i.form_none || i.compare?.kind === "user_approval") &&
                i.withdrawal?.status !== "proposed" && i.withdrawal?.status !== "confirmed" &&
                (i.constrains ?? []).some(n => fieldsNow.get(n)?.status !== "known"))
              .map(i => ({ ...i, waiting_on: (i.constrains ?? []).filter(n => fieldsNow.get(n)?.status !== "known") })) })
        : null;
      if (asked) value_checks.push(...asked.checks);
      // Block the scheduling itself (fail-closed). This is the last moment the user is present.
      return {
        fixed, ...toolFacts, measurements, action_key, phase, fields, extra_fields,
        advisory_notes: advisoryNotes,
        user_checklist: withApprovalNow(checklist),   // As declared, with what was asked now. Compared at the trigger
        unknown_count: unknownNow.length, // Total (including pending). gate is authoritative for what blocks
        unverified_checklist_count: null, // No decision made. Not 0
        provider_checklist: withApprovalNow(providerConditions),  // As declared. Conditions are trigger-time (4.5)
        unverified_provider_count: null,         // Not performed at this phase
        value_checks, unverified_value_check_count,
        checklist_digest, checklist_changed: checklistChangedNow(),
        call_arguments: null,             // Assembled at trigger time only
        gate: {
          unknown_fields: blocking.map(f => ({ name: f.name, note: f.note ?? null,
            ...(f.prior_candidate ? { candidate: f.prior_candidate } : {}) })),
          // Only the forms the user must confirm now; the items themselves are checked at the trigger.
          unverified_checklist: [
            ...userFormsNow.map(i => ({ id: i.id, description: i.description,
              note: pendingFormNote(i), form_request: formRequests.find(r => r.item_id === i.id) ?? null })),
            ...approveList("user").map(i => ({ id: i.id, description: i.description ?? i.stated_as ?? null,
              note: "the user approves it for the values shown", approve: approvalPrompt(i, fieldsNow) })),
          ],
          ...(approveList("provider").length ? { unverified_provider: approveList("provider").map(c =>
            ({ id: c.id, label: c.label, description: c.description, note: "the user approves it for the values shown",
               approve: approvalPrompt(c, fieldsNow) })) } : {}),
          ...(formRequests.length ? { form_approvals: formRequests } : {}),
          ...(disclosuresNow.length ? { disclosures: disclosuresNow } : {}),
          ...(providerFormsNow.length ? {
            ...((failedNow.length || gapsNow.length) ? {} : { kind: "definition_repair" }),
            definition_repair: providerFormsNow.map(c => ({ id: c.id, label: c.label, description: c.description,
              note: untranslatedNote(c) })),
          } : {}),
          ...(failedNow.length ? {
            kind: "lookup_failed",
            lookup_failed_fields: failedNow.map(f => ({ name: f.name, note: f.note ?? null })),
          } : {}),
          ...(gapsNow.length ? {
            ...(failedNow.length ? {} : { kind: "definition_repair" }),
            definition_repair_fields: gapsNow.map(f => ({ name: f.name,
              open: (f.lookup_trace ?? []).filter(t => t.result !== "absent").map(t => `${t.source}:${t.result}`),
              note: f.note ?? null })),
          } : {}),
          ...(valueCheckRepair.length ? {
            ...((failedNow.length || gapsNow.length) ? {} : { kind: "definition_repair" }),
            definition_repair_checks: valueCheckRepairList(),
          } : {}),
          ...(decision === "exhausted" ? { kind: "exhausted",
            exhausted: [{ route: "ask_user", attempt: askAttempt, limit: h.limits.ask,
                          names: [...blocking.map(f => f.name), ...approveNow.map(a => a.it.id)] }] } : {}),
          next_ask_attempt: decision === "ask_user" ? askAttempt + 1 : (askExhaustedNow ? null : askAttempt),
          ...(asked ? { questions: asked.questions, question_block: asked.block, asked_through: askedThrough,
                        ...(asked.settled.length ? { settled_block: asked.settled } : {}) } : {}),
          // Recorded, not blocking: these are answered at the trigger (see above).
          ...(systemNow.length ? { deferred_system_lookup: systemNow.map(f => f.name) } : {}),
          _diag: { phase, pending_at_trigger: pendingCount, lookup_failures: lookupFailures(fields) },
        },
        execution_decision: decision,
        reason: failedNow.length
          ? `definition_repair: lookup hook failed — ${failedNow.map(f => f.name).join(", ")} ` +
            `(definition/implementation gap; no user answer settles these)`
          : gapsNow.length
          ? `definition_repair: no source can answer — ${gapsNow.map(f => f.name).join(", ")}`
          : valueCheckRepair.length
          ? `definition_repair: value check not made — ${valueCheckRepair.map(c => c.id).join(", ")} ` +
            `(no validator could check it; no user answer settles these)`
          : decision === "exhausted"
          ? `exhausted: ask_user ${askAttempt}/${h.limits.ask} (${[...blocking.map(f => f.name), ...approveNow.map(a => a.it.id)].join(", ")})`
          : await h.formatReason(decision, { unknown_fields: blocking, unverified_checklist: [...userFormsNow, ...approveList("user")],
                                             unverified_provider: approveList("provider") }),
        timestamp: h.now(),
      };
    }

    return {
      fixed, ...toolFacts, measurements, action_key, phase, fields, extra_fields,   // Actual decision results. For comparison at trigger time
      advisory_notes: advisoryNotes,
      user_checklist: withApprovalNow(checklist),   // Carried to be compared at the trigger; what the user approved now is on it
      unknown_count: unknownNow.length,   // Only pending remains. May not be 0
      unverified_checklist_count: null,
      provider_checklist: withApprovalNow(providerConditions),  // As declared. Conditions are trigger-time (4.5)
      unverified_provider_count: null,         // Not performed at this phase
      value_checks, unverified_value_check_count,
      checklist_digest, checklist_changed: checklistChangedNow(),
      call_arguments: null,               // Re-assembled at trigger time
      gate: null,                         // The gate stands only at trigger time
      execution_decision: "deferred",
      reason: delegation === true
        ? `deferred: delegation opened — its executions are judged at trigger time (made in it: ${[...fields, ...extra_fields].filter(f => f.made_in_delegation).map(f => f.name).join(", ") || "none"})`
        : `deferred: c1_when_case is "${fixed.c1_when_case}" — awaiting trigger (pending_at_trigger=${pendingCount})`,
      // [DELEGATION] The opening: what it was opened under, and the notices told now, while the user is here
      //   (3.3). Its executions read it; nothing of the user's words is kept for them.
      ...(delegation === true
        ? { delegation: true, delegation_basis: delegationBasis, ...(disclosuresNow.length ? { disclosures: disclosuresNow } : {}),
            // [KEEP] What the user's words in this instruction ask to keep, take back, or say for this
            //   delegation (4.4): written by the adopting system, the lines for the delegation when it opens,
            //   the rest when it closes. The words are the consent.
            ...(() => {
              const judged = withApprovalNow(checklist).map(it => {
                if (!it || typeof it !== "object") return it;
                if (it.withdrawal?.status === "confirmed") return { ...it, status: "withdrawn" };
                const l = it.label === "prefer" ? "prefer" : userLabelOf(it);
                return l === "prefer" ? { ...it, status: "prefer" } : l === "notice" ? { ...it, status: "disclosure_required" } : it;
              });
              const k = keepFacts(judged, [...fields, ...extra_fields], extraction.keepValues);
              return { ...(k ? { keep: k } : {}), delegation_lines: linesForDelegation(withApprovalNow(providerConditions), judged) };
            })() }
        // The digest it was scheduled under goes with it, written by the gate after the hook, so the trigger
        //   run can tell whether the rules changed in between (6.1).
        : { deferred_input: {
            ...(await h.buildDeferredInput({ instruction, toolCall: tool_call, preSetData, userChecklist: checklist }) ?? {}),
            checklist_digest_at_instruction: checklist_digest,
          } }),
      timestamp: h.now(),
    };
  }

  // Step 3-b: [add in the adopting system] call permission, target resource existence, call quota,
  //   duplicate-execution check.

  // Step 4: verify the User Checklist (immediate = right before execution, so check now) Hook failure and
  //   anything other than verified demote to unverified.
  const fieldsByName = new Map([...fields, ...extra_fields].map(f => [f.name, f]));
  const heldAnswers = {};
  for (const it of [...checklist, ...providerConditions]) {
    const b = it && typeof it === "object" ? boundAnswer(checklistAnswers?.[it.id], it, fieldsByName, checklistChanged) : null;
    if (b?.ok) heldAnswers[it.id] = b.answer;
  }
  const checklistCtx = { ...ctx, fields, extra_fields, checklistAnswers: heldAnswers };
  // Judges an approval for one item, records what happened, and says whether the gate decides it.
  const judgeApproval = it => {
    const b = boundAnswer(checklistAnswers?.[it.id], it, fieldsByName, checklistChanged);
    if (b && !b.ok) voidedApprovals.push({ id: it.id, why: b.why });
    const decides = b?.ok === true && (it.compare === null || it.compare === undefined || it.compare?.kind === "user_approval");
    return { b, decides };
  };

  // A limit cannot be compared while the slot it limits is still UNKNOWN. That is not a question for the
  //   user — they declared the rule; what is missing is the value, and the value is already in the blank
  //   list.
  const unknownNames = new Set(fields.filter(f => f.status === "unknown").map(f => f.name));
  // Every name this run actually looked up. A constrains entry outside this set names nothing, so the item
  //   cannot be compared against it — 6.3: a condition that cannot be compared stays unknown.
  // BREAKS: skip it and "nothing after 8pm" misspelt comes out verified with count 0. The addressee follows
  //   the declarer (7.1): a user item goes back to the user as a blank, and a provider condition is a broken
  //   declaration and goes to definition_repair (see Step 4-b).
  const lookedUpNames = new Set([...fields, ...extra_fields].map(f => f.name));
  // Optional arguments that did not settle and are not asked about: they are not sent.
  const unsentNames = new Set(extra_fields.filter(f => f.status !== "known").map(f => f.name));
  const missingTargets = targets => targets.filter(n => !lookedUpNames.has(n));
  const finalUserChecklist = [];
  for (const item of checklist) {
    // [WITHDRAWN] Confirmed: kept in the record, not compared. Proposed: asked about, unverified till then.
    if (item.withdrawal?.status === "confirmed") {
      finalUserChecklist.push({ ...item, id: item.id, status: "withdrawn", source: "user_answer",
        note: `the user took it back ("${item.withdrawal.quote}") and confirmed it` });
      continue;
    }
    if (item.withdrawal?.status === "proposed") {
      finalUserChecklist.push({ ...item, id: item.id, status: "unverified", source: null,
        note: `the user's words take it back ("${item.withdrawal.quote}"); asked to confirm` });
      continue;
    }
    // [USER LABELS] Told before execution, as a provider's [Notice] is; or what the user would like, which
    //   is not a slot. Neither is counted, and neither holds the run (3.3).
    const ul = userLabelOf(item);
    if (ul === "notice") {
      finalUserChecklist.push({ ...item, id: item.id, status: "disclosure_required", source: null,
        note: "the user asked to be told: told before execution (3.3)" });
      continue;
    }
    if (ul === "prefer") {
      finalUserChecklist.push({ ...item, id: item.id, status: "prefer", source: null,
        note: "what the user would like: not a slot; handed to the tool's own model (3.3)" });
      continue;
    }
    const preferred = preferAnswered(item);
    if (preferred) {
      finalUserChecklist.push({ ...item, id: item.id, label: "prefer", label_was: item.label ?? null, status: "prefer", source: "user_answer",
        prefer_answer: preferred,
        note: "the user said it is not something to ask: what they would like, not a slot (3.3)" });
      continue;
    }
    // A condition with no confirmed form is asked about first: confirming the form needs no value, and
    //   until it is confirmed there is nothing to compare.
    if (item.form_pending) {
      finalUserChecklist.push({ ...item, id: item.id, status: "unverified", source: null, note: pendingFormNote(item) });
      continue;
    }
    const targets = Array.isArray(item.constrains) ? item.constrains : [];
    const unknownTargets = missingTargets(targets);
    if (unknownTargets.length > 0) {
      // The user declared this rule against something that is not a slot of this call.
      finalUserChecklist.push({
        ...item, id: item.id, status: "unverified", source: null,
        note: `constrains names nothing that was looked up: ${unknownTargets.join(", ")}`,
      });
      continue;
    }
    const waitingOn = targets.filter(n => unknownNames.has(n));
    if (waitingOn.length > 0) {
      finalUserChecklist.push({
        ...item, id: item.id, status: "pending_on_slot", source: null, waiting_on: waitingOn,
        note: `cannot be compared yet: ${waitingOn.join(", ")} unknown`,
      });
      continue;
    }
    // An item only about optional arguments nobody gave a value for: they are not sent, so there is nothing
    //   to compare it with (as for a provider's line on one).
    if (targets.length > 0 && targets.every(n => unsentNames.has(n))) {
      finalUserChecklist.push({
        ...item, id: item.id, status: "pending_on_slot", source: null, waiting_on: targets.slice(),
        note: `${targets.join(", ")} not settled, so not sent: nothing to compare`,
      });
      continue;
    }
    const { b: approval, decides } = judgeApproval(item);
    const voided = approval && !approval.ok ? { approval_voided: approval.why } : {};
    if (decides) {
      // The user's own answer, bound to the values it was given for.
      finalUserChecklist.push({ ...item, id: item.id, status: approval.answer ? "verified" : "unmet",
        source: "user_answer", approval: approval.approval,
        note: approval.answer ? "the user approved it for the values shown" : "the user said it does not hold for the values shown" });
      continue;
    }
    // A form of kind user_approval (a standing item, or one confirmed earlier) has nothing to compute: it
    //   waits on the user's approval.
    if (item.compare?.kind === "user_approval") {
      finalUserChecklist.push({ ...item, ...voided, id: item.id, status: "unverified", source: null,
        note: "the user approves it for the values shown" });
      continue;
    }
    const out0 = await safeHook(h.verifyUserChecklistItem, [item, checklistCtx],
      e => ({ status: "unverified", source: null, note: `checklist verification hook failed: ${e?.message ?? String(e)}` }));
    const out = { ...(out0 ?? {}), ...voided };
    // Three outcomes, not two. "unmet" is a condition that WAS checked and prohibits execution — the
    //   specification's hold.
    let st = out?.status === "verified" ? "verified"
             : (out?.status === "unmet" && out?.source) ? "unmet"
             : "unverified";
    // [VERIFY FORM] A user's [Verify] outside its form is the user's to approve, for the values shown: their
    //   yes for these values, or a question.
    if (st === "unmet" && userLabelOf(item) === "verify" && out.source !== "user_answer") {
      if (approval?.ok) {
        st = approval.answer ? "verified" : "unmet";
        Object.assign(out, { source: "user_answer", approval: approval.approval,
          note: `${out.note ?? ""}: the user ${approval.answer ? "approved" : "did not approve"} it for the values shown`.replace(/^: /, "") });
      } else {
        st = "unverified";
        out.note = `${out.note ?? ""}: outside what the line lets through without the user, so the user is asked, for the values shown`.replace(/^: /, "");
      }
    }
    finalUserChecklist.push({ ...item, ...(out ?? {}), id: item.id, status: st });
  }

  // Step 4-b: verify the Provider Checklist — the conditions the provider declared on this tool.
  const finalProviderChecklist = [];
  for (const cond of providerConditions) {
    const label = normalizeProviderLabel(cond?.label);
    const base = { ...cond, id: cond?.id ?? null, label: cond?.label ?? null };

    if (label === null) {
      // Not a condition we can act on, and not one we may drop. The declaration itself is the gap.
      finalProviderChecklist.push({ ...base, status: "unverified", source: null,
        route: "definition_repair",
        note: base.note ?? `unrecognized label: ${JSON.stringify(cond?.label ?? null)}` });
      continue;
    }

    if (label === "notice") {
      // [Notice] is something the user must be told before execution (3.3).
      finalProviderChecklist.push({ ...base, status: "disclosure_required", source: null, route: null });
      continue;
    }

    // A labelled line that could not be put into a comparable form: nothing to compare.
    if (cond.form_untranslated) {
      finalProviderChecklist.push({ ...base, status: "unverified", source: null, route: "definition_repair",
        note: untranslatedNote(cond) });
      continue;
    }

    // [VALUE SOURCE] A condition on who may give a value. Its slot is its target; a malformed form is the
    //   declarer's to fix, whatever the label.
    const sourceRule = valueSourceRule(cond);
    if (sourceRule?.bad) {
      finalProviderChecklist.push({ ...base, status: "unverified", source: null, route: "definition_repair",
        note: sourceRule.bad });
      continue;
    }
    if (sourceRule && Array.isArray(cond.constrains) && cond.constrains.length > 0 &&
        !(cond.constrains.length === 1 && cond.constrains[0] === sourceRule.slot)) {
      finalProviderChecklist.push({ ...base, status: "unverified", source: null, route: "definition_repair",
        note: `a value_source condition constrains its own slot only (${sourceRule.slot}); constrains says ${JSON.stringify(cond.constrains)}` });
      continue;
    }

    // A condition cannot be compared while the slot it constrains is still UNKNOWN. Same reasoning as the
    //   user items above, and the same verification: the item must name the slot, and that slot must really
    //   be unknown here.
    const targets = sourceRule ? [sourceRule.slot] : (Array.isArray(cond.constrains) ? cond.constrains : []);
    // A constrains entry that names nothing is a broken declaration, and the provider wrote it, so it goes
    //   back to the provider whatever the label says.
    const unknownTargets = missingTargets(targets);
    if (unknownTargets.length > 0) {
      finalProviderChecklist.push({ ...base, status: "unverified", source: null,
        route: "definition_repair",
        note: `constrains names nothing that was looked up: ${unknownTargets.join(", ")}` });
      continue;
    }
    const waitingOn = targets.filter(n => unknownNames.has(n));
    if (waitingOn.length > 0) {
      finalProviderChecklist.push({ ...base, status: "pending_on_slot", source: null, route: null,
        waiting_on: waitingOn,
        note: `cannot be compared yet: ${waitingOn.join(", ")} unknown` });
      continue;
    }

    // A value_source condition is checked by the gate from its own record of where the value came from.
    let out;
    if (sourceRule) {
      const f = [...fields, ...extra_fields].find(x => x.name === sourceRule.slot);
      // An optional argument left unsettled is not sent, so there is nothing to check (a required one that
      //   is unknown was caught as pending above).
      out = f?.status === "null"
        ? { status: "pending_on_slot", source: null, note: `${sourceRule.slot} is NULL; the slot's own check decides (6.3)` }
        : f?.status === "unknown"
        ? { status: "pending_on_slot", source: null, note: `${sourceRule.slot} is not settled, so it is not sent` }
        : (f?.status === "known" && sourceRule.sources.has(f.source))
        ? { status: "checked", source: f.source,
            note: `${sourceRule.slot} came from ${f.source}, one of the sources this label permits` }
        : { status: "unverified", source: null,
            note: `${sourceRule.slot} came from ${JSON.stringify(f?.source ?? null)}, which this label does not permit` };
      if (out.status === "pending_on_slot") {
        finalProviderChecklist.push({ ...base, status: "pending_on_slot", source: null, route: null,
          waiting_on: [sourceRule.slot], note: out.note });
        continue;
      }
    } else {
      // [Verify]: the user's approval is the means (3.3). Bound to the values shown and to this condition's
      //   version, it is decided here when there is nothing else to compare.
      const { b: approval, decides } = label === "verify" ? judgeApproval(cond) : { b: null, decides: false };
      if (decides) {
        out = approval.answer
          ? { status: "checked", source: "user_answer", approval: approval.approval, note: "the user approved it for the values shown" }
          : { status: "unmet", source: "user_answer", approval: approval.approval, note: "the user did not approve it for the values shown" };
      } else {
        // [MEASURE] A form that names a measurement is measured now, with every value this round settled,
        //   and the hook compares what came back (ctx.measurements).
        const measureName = cond.compare?.source === "measured_data" && typeof cond.compare.measure === "string"
          ? cond.compare.measure : null;
        const condCtx = measureName
          ? { ...checklistCtx, measurements: { [measureName]: await (async () => {
              const m = await measureNow(measureName, settledValues);
              return m?.[LOOKUP_HOOK_FAILED] ? { valid: false, failed: m.detail } : m;
            })() } }
          : { ...checklistCtx, measurements: {} };
        out = await safeHook(h.verifyProviderCondition, [cond, condCtx],
          e => ({ status: "unverified", source: null, note: `provider condition hook failed: ${e?.message ?? String(e)}` }));
        const unfit = out?.status === "unmet" && measureName
          ? unfitMeasurement(cond.compare.schema, condCtx.measurements[measureName]) : null;
        if (unfit) out = { status: "unverified", source: null, unfit_measurement: unfit,
          note: `the form does not fit what was measured, so it was not compared (${unfit.why})` };
        // [VERIFY MEASURED] Not what the line lets through without the user: the user's yes, for this
        //   measurement, or a question.
        if (label === "verify" && !unfit && out?.status === "unmet" && out?.source === "measured_data") {
          const shownNow = { [measuredShownKey(cond, measureName)]: condCtx.measurements[measureName]?.value };
          const held = approval?.ok ? approvedMeasurement(checklistAnswers?.[cond.id], shownNow) : null;
          if (held && !held.ok) voidedApprovals.push({ id: cond.id, why: held.why });
          out = held?.ok
            ? { status: approval.answer ? "checked" : "unmet", source: "user_answer", approval: approval.approval,
                note: `${out.note ?? measureName}: the user ${approval.answer ? "approved" : "did not approve"} it for the measurement shown` }
            : { status: "unverified", source: null, measured_shown: shownNow,
                note: `${out.note ?? measureName}: outside what the line lets through without the user, so the user is asked, for the measurement shown` };
        }
        if (approval && !approval.ok) out = { ...(out ?? {}), approval_voided: approval.why };
      }
    }

    // Both outcomes need a source. 5.1 settles a state by whether it was looked up from a declared source,
    //   so "checked" with no source is the hook asserting it rather than evidencing it — the claim 2.4 says
    //   cannot be told from a real one.
    let st = (out?.status === "checked" && out?.source) ? "checked"
           : (out?.status === "unmet" && out?.source) ? "unmet"
           : "unverified";
    let note = out?.note ?? null;
    if (out?.status === "checked" && !out?.source) {
      note = `a condition reported checked must name the source it was checked from (5.1)`;
    } else if (out?.status === "unmet" && !out?.source) {
      note = `a condition reported unmet must name the source it was checked from (5.1)`;
    }

    // [Required] is confirmed only from a declared system source (3.3).
    if (label === "required" && st !== "unverified" && !SYSTEM_SOURCES.has(out?.source)) {
      st = "unverified";
      note = `[Required] is confirmed only from a declared system source (3.3); hook returned ` +
             `${JSON.stringify(out?.status)} from ${JSON.stringify(out?.source ?? null)}`;
    }

    // Spec 6.3 binds each approval to a {slot_id, value} pair, voids it when the value changes, and records
    //   the set of slots shown with it: [APPROVAL BINDING], above.
    const route = st === "unverified"
      ? (label === "verify" ? "ask_user" : "definition_repair")
      : null;

    finalProviderChecklist.push({ ...base, ...(out ?? {}), id: base.id, label: base.label, status: st, route, note });
  }

  // Step 5: tally what is unmet — both fields and checklist. advisory_notes is not tallied.
  holdUnroutedForRepair(fields);
  const allUnknown = fields.filter(f => f.status === "unknown");
  // 4.5 splits the unknowns by who can resolve them, and the slot's declared sources decide — not the
  //   model, and not this code.
  const repairFields = allUnknown.filter(f => f.route === "definition_repair");
  const failedLookups = repairFields.filter(f => f.lookup_failed === true);
  const declarationGaps = repairFields.filter(f => f.lookup_failed !== true);
  const unknownFields = allUnknown.filter(f => f.route === "ask_user");
  const systemLookups = allUnknown.filter(f => f.route === "system_lookup");
  const unknown_count = allUnknown.length;   // total. gate is authoritative for what blocks
  // Counted: only what was NOT checked. pending_on_slot waits on a blank that is already counted; unmet was
  //   checked and is recorded as unmet, outside the count (spec 6.3).
  const unverifiedItems = finalUserChecklist.filter(
    i => i.status !== "verified" && i.status !== "pending_on_slot" && i.status !== "unmet" && i.status !== "withdrawn" &&
         i.status !== "disclosure_required" && i.status !== "prefer");
  const unmetItems = finalUserChecklist.filter(i => i.status === "unmet");
  const unverified_checklist_count = unverifiedItems.length;

  // Provider conditions, split by where the work goes rather than by status alone (7.1).
  //   disclosure_required and pending_on_slot are counted by neither: the first is not a gate, and the second
  //   waits on a blank already in the count.
  const providerUnmet = finalProviderChecklist.filter(c => c.status === "unmet");
  const providerUnverified = finalProviderChecklist.filter(c => c.status === "unverified");
  const providerRepair = providerUnverified.filter(c => c.route === "definition_repair");
  const providerAsk = providerUnverified.filter(c => c.route === "ask_user");
  const providerDisclosures = finalProviderChecklist.filter(c => c.status === "disclosure_required");
  const unverified_provider_count = providerUnverified.length;

  // Step 6: assemble the call from settled values. Slots are what must be settled, arguments are what gets
  //   sent — an optional value the user stated belongs only in the second set.
  const call_arguments = Object.fromEntries(
    [...fields, ...extra_fields].filter(f => f.status === "known").map(f => [f.name, f.value])
  );

  // Step 6-a: gate decision. gate is authoritative, reason is a derived rendering.
  const gate = {
    // A slot with a prior_state candidate carries it, so the question can be "use this again?" — the
    //   confirmation 5.2 requires.
    unknown_fields: unknownFields.map(f => ({ name: f.name, note: f.note ?? null,
      ...(f.prior_candidate ? { candidate: f.prior_candidate } : {}) })),
    // Each question says what answering it means: confirm a form (form_request), or approve the item for
    //   the values shown (approve). gate.questions is the same list, as the model is given it.
    unverified_checklist: unverifiedItems.map(i => ({ id: i.id, description: i.description, note: i.note ?? null,
      ...(i.form_pending ? { form_request: formRequests.find(r => r.item_id === i.id) ?? null }
                         : { approve: approvalPrompt(i, fieldsByName) }) })),
    _diag: { lookup_failures: lookupFailures([...fields, ...extra_fields]), slot_branch: slotSet.branch ?? null },
  };
  // A broken lookup is definition repair addressed to whoever owns the hook, and it outranks the question
  //   to the user: with a crashed extractor the other blanks are not known to be blanks either. kind is set
  //   so a consumer can tell "the user didn't say" from "our extractor is broken" without reading _diag,
  //   which is diagnostics and not part of the contract.
  if (failedLookups.length > 0) {
    gate.kind = "lookup_failed";
    gate.lookup_failed_fields = failedLookups.map(f => ({ name: f.name, note: f.note ?? null }));
  }
  // A slot whose sources reported no place to check, or left a source no one can re-answer (an extractor or
  //   a caller map with no report).
  if (declarationGaps.length > 0) {
    if (!gate.kind) gate.kind = "definition_repair";
    gate.definition_repair_fields = declarationGaps.map(f => ({
      name: f.name,
      open: (f.lookup_trace ?? []).filter(t => t.result !== "absent").map(t => `${t.source}:${t.result}`),
      note: f.note ?? null,
    }));
  }
  // 4.5(b): the system can answer these and the user is not asked.
  if (systemLookups.length > 0) {
    if (!gate.kind) gate.kind = "system_lookup";
    gate.system_lookup = systemLookups.map(f =>
      ({ name: f.name, allowed_sources: f.allowed_sources ?? null, note: f.note ?? null }));
  }
  // A provider condition the gate could not compare is the provider's gap, not a question for the user —
  //   4.5(c), the same route as a crashed lookup but a different addressee, which is why the two keep
  //   separate fields (7.1: a parser problem belongs to the implementer, an undeclared or unreadable
  //   condition to whoever declared it).
  if (providerRepair.length > 0) {
    if (!gate.kind) gate.kind = "definition_repair";
    gate.definition_repair = providerRepair.map(c =>
      ({ id: c.id, label: c.label, description: c.description, note: c.note ?? null }));
  }
  // A value check nobody could make (format with no validator). The same route, a third addressee: whoever
  //   wires the validator.
  if (valueCheckRepair.length > 0) {
    if (!gate.kind) gate.kind = "definition_repair";
    gate.definition_repair_checks = valueCheckRepairList();
  }
  // [Verify] conditions still waiting on the user's approval. A blank like any other.
  if (providerAsk.length > 0) {
    gate.unverified_provider = providerAsk.map(c =>
      ({ id: c.id, label: c.label, description: c.description, note: c.note ?? null,
         approve: approvalPrompt(c, fieldsByName) }));
  }
  // The forms waiting to be confirmed, provider's and user's: each with the words, who declared them, and a
  //   proposal if a model wrote one. preflight.approveForm(request, { form, approved_by }).
  if (formRequests.length > 0) gate.form_approvals = formRequests;
  // [Notice] items. Never counted, never a reason to hold — there is nothing to satisfy, and gating one
  //   would make "the user was told" grounds for executing, which 3.3 rules out.
  const userDisclosures = finalUserChecklist.filter(i => i.status === "disclosure_required");
  if (providerDisclosures.length > 0 || userDisclosures.length > 0) {
    gate.disclosures = [
      ...providerDisclosures.map(c =>
        ({ id: c.id, description: c.description, declared_by: "provider", required_before_execution: true })),
      ...userDisclosures.map(i =>
        ({ id: i.id, description: i.description ?? i.stated_as ?? null, declared_by: "user", required_before_execution: true })),
    ];
  }
  // A checked condition that prohibits execution is recorded, not asked about.
  // BREAKS: leave it out — as the first cut of NULL did — and a required slot every source reported empty
  //   is neither unknown nor unmet, so the gate counts zero and executes without it.
  const nullRequired = fields.filter(f => f.status === "null");
  const allUnmet = [
    ...unmetItems.map(i => ({ id: i.id, description: i.description, note: i.note ?? null, declared_by: "user" })),
    ...providerUnmet.map(c => ({ id: c.id, description: c.description, note: c.note ?? null, declared_by: "provider", label: c.label })),
    ...nullRequired.map(f => ({ id: f.name, slot: f.name, declared_by: "provider", kind: "required_null",
      description: `required value "${f.name}" — every permitted source reported none`,
      note: `NULL from ${(f.lookup_trace ?? []).map(t => t.source).join(", ")} (6.3)` })),
  ];
  if (allUnmet.length > 0) {
    gate.unmet = allUnmet;
  }
  const valueGateClean = repairFields.length === 0 && providerRepair.length === 0 &&
    valueCheckRepair.length === 0 &&
    systemLookups.length === 0 &&
    gate.unknown_fields.length === 0 && gate.unverified_checklist.length === 0 &&
    providerAsk.length === 0;

  // Step 6-b: whole-object validation, the payload's own check. Run only on an otherwise clean gate — with
  //   unknowns outstanding the object is knowingly incomplete and the violation says nothing.
  const payloadOut = valueGateClean
    ? await safeHook(h.validatePayload, [call_arguments, mcpTool?.inputSchema, ctx],
        e => ({ unverified: `payload validation hook failed: ${e?.message ?? String(e)}` }))
    : undefined;
  const payload_violation = typeof payloadOut === "string" ? payloadOut : null;
  const payload_unverified = payloadOut !== undefined && payloadOut !== null && typeof payloadOut !== "string"
    ? (typeof payloadOut?.unverified === "string" && payloadOut.unverified !== ""
        ? payloadOut.unverified : `validatePayload returned an unreadable reply: ${JSON.stringify(payloadOut).slice(0, 80)}`)
    : null;
  if (valueGateClean) {
    value_checks.push({ id: "payload", kind: "payload", slot: null,
      status: payload_violation ? "unmet" : payload_unverified ? "unverified" : "checked",
      source: null, note: payload_violation ?? payload_unverified ?? null });
  }
  if (payload_violation) {
    // Not a question. Every slot is settled and the object is still illegal.
    if (!gate.kind) gate.kind = "payload_invalid";
    gate.payload_violation = payload_violation;
  }
  if (payload_unverified) {
    if (!gate.kind) gate.kind = "definition_repair";
    gate.definition_repair_checks = [...(gate.definition_repair_checks ?? []),
      { id: "payload", kind: "payload", slot: null, note: payload_unverified }];
  }

  // An unmet condition is a hold whether or not blanks remain. It was compared against SETTLED values — a
  //   condition whose target is still unknown is pending_on_slot, and one whose target names nothing is
  //   unverified — so filling the remaining blanks cannot turn it met.
  // BREAKS: ask anyway and the user answers three questions to be told no at the end.
  if (allUnmet.length > 0 && !gate.kind) gate.kind = "unmet";

  // kind precedence, most-doubt-casting first. Each is set only if nothing earlier claimed it, and every
  //   field stays present, so a consumer reading one kind never loses the rest: lookup_failed     the
  //   extractor crashed, so no other blank is known to be a blank either definition_repair a declaration
  //   could not be read unmet             everything readable was read, and a declared condition prohibits
  //   this payload_invalid   every slot settled and the object is still illegal BREAKS: overwrite
  //   unconditionally — as this did — and the kind reported depends on the order the branches happen to run
  //   in.
  const askOutstanding = gate.unknown_fields.length + gate.unverified_checklist.length + providerAsk.length;
  const askExhausted = askAttempt >= h.limits.ask;
  const lookupExhausted = lookupAttempt >= h.limits.lookup;
  const execution_decision =
    allUnmet.length > 0 ? "hold"
    : (repairFields.length > 0 || providerRepair.length > 0 || valueCheckRepair.length > 0) ? "definition_repair"
    : (systemLookups.length > 0 && !lookupExhausted) ? "system_lookup"
    : payload_violation ? "hold"
    : payload_unverified ? "definition_repair"
    : (askOutstanding > 0 && !askExhausted) ? "ask_user"
    : (systemLookups.length > 0 || askOutstanding > 0) ? "exhausted"
    : "execute";
  // The counts as this run used them. The gate counts them from the unit's records ([UNIT HISTORY]); a
  //   caller that also carries them sends next_* back, and null means do not re-enter that route.
  gate.next_ask_attempt = execution_decision === "ask_user" ? askAttempt + 1 : (askExhausted ? null : askAttempt);
  gate.next_lookup_attempt = execution_decision === "system_lookup" ? lookupAttempt + 1
    : (lookupExhausted ? null : lookupAttempt);
  if (execution_decision === "ask_user") {
    const asked = await buildQuestions({
      askFields: unknownFields,
      approveItems: [
        ...unverifiedItems.filter(i => !i.form_pending && i.withdrawal?.status !== "proposed").map(i => ({ id: i.id, declared_by: "user", description: i.description ?? i.stated_as ?? null, approve: approvalPrompt(i, fieldsByName) })),
        ...providerAsk.map(c => ({ id: c.id, declared_by: "provider", label: c.label, description: c.description, approve: approvalPrompt(c, fieldsByName) })),
      ],
      formItems: formRequests.filter(r => r.proposal && unverifiedItems.some(i => i.form_pending && i.id === r.item_id)),
      withdrawItems: unverifiedItems.filter(i => i.withdrawal?.status === "proposed"),
      values: [...fields, ...extra_fields],
      waitingItems: finalUserChecklist.filter(i => i.status === "pending_on_slot" && !i.form_pending &&
        (i.form_none || i.compare?.kind === "user_approval")),
    });
    value_checks.push(...asked.checks);
    gate.questions = asked.questions;
    gate.question_block = asked.block;
    if (asked.settled.length) gate.settled_block = asked.settled;
    gate.asked_through = askedThrough;
  }
  if (execution_decision === "exhausted") {
    if (!gate.kind) gate.kind = "exhausted";
    gate.exhausted = [
      ...(systemLookups.length && lookupExhausted
        ? [{ route: "system_lookup", attempt: lookupAttempt, limit: h.limits.lookup, names: systemLookups.map(f => f.name) }] : []),
      ...(askOutstanding && askExhausted
        ? [{ route: "ask_user", attempt: askAttempt, limit: h.limits.ask,
             names: [...gate.unknown_fields.map(f => f.name), ...gate.unverified_checklist.map(i => i.id),
                     ...providerAsk.map(c => c.id)] }] : []),
    ];
  }

  const keep = keepFacts(finalUserChecklist, [...fields, ...extra_fields], extraction.keepValues);
  return {
    fixed, ...toolFacts, measurements, action_key, phase, fields, extra_fields,
    advisory_notes: advisoryNotes,   // Recorded only. Not part of the gate
    user_checklist: finalUserChecklist,
    ...(keep ? { keep } : {}),
    provider_checklist: finalProviderChecklist,
    unknown_count, unverified_checklist_count, unverified_provider_count,
    value_checks,
    unverified_value_check_count: value_checks.filter(c => c.status === "unverified").length,
    checklist_digest, checklist_changed: checklistChangedNow(),
    call_arguments,                  // The exact object executeIfReady sends
    gate,
    execution_decision,
    // Rendered from the same branch as the decision, so the reason never names a different verdict.
    reason: allUnmet.length > 0
      ? `hold: unmet — ${allUnmet.map(i => `${i.id} [${i.declared_by}] (${i.note ?? "prohibited"})`).join("; ")}`
      : failedLookups.length > 0
      ? `definition_repair: lookup hook failed — ${failedLookups.map(f => f.name).join(", ")} ` +
        `(definition/implementation gap; no user answer settles these)`
      : providerRepair.length > 0
      ? `definition_repair: provider condition not comparable — ${providerRepair.map(c => c.id ?? "(unidentified)").join(", ")} ` +
        `(no user answer settles these)`
      : declarationGaps.length > 0
      ? `definition_repair: no source can answer — ${declarationGaps.map(f => f.name).join(", ")} ` +
        `(no place to check, or a source that gave no report; no user answer settles these)`
      : (valueCheckRepair.length > 0 || payload_unverified)
      ? `definition_repair: value check not made — ${[...valueCheckRepair.map(c => c.id), ...(payload_unverified ? ["payload"] : [])].join(", ")} ` +
        `(no validator could check it; no user answer settles these)`
      : execution_decision === "exhausted"
      ? `exhausted: ${gate.exhausted.map(e => `${e.route} ${e.attempt}/${e.limit} (${e.names.join(", ")})`).join("; ")}`
      : payload_violation && execution_decision === "hold"
        ? `hold: payload invalid — ${payload_violation}`
        : await h.formatReason(execution_decision, gate),
    timestamp: h.now(),
  };
}

// [KEEP] What the user asked to keep for next time, and what their kept lines should now say (7.2). The
//   record only says it: the gate writes it when the delegation ends, through its connection to the file.
//   The user's words are the consent; a [Required] line no form compares is [Verify] by the user's yes to
//   approving it (3.3). Each
//   line is written as it will stand in the user's file for the tool.
//   proposals  condition  a condition from this request, with its label, the user's words asking to keep it
//              value      a value the user asked to keep: one a setting may give (pre_set_data), settled
//              relabel    a kept line whose label no longer says how it is judged: a [Required] line with no
//                         form to compare it in is approved each time ([Verify]); one the user said is not
//                         something to ask is what they would like ([Prefer])
//   removals   a kept line the user took back and confirmed: already the user's answer, written without
//              asking again
//   refused    what the user asked to keep that cannot be: why
const LABEL_WORD = { required: "Required", verify: "Verify", notice: "Notice", prefer: "Prefer" };
function judgedLabel(it) {
  if (it.status === "prefer") return "prefer";
  if (it.status === "disclosure_required") return "notice";
  if (it.form_approval && it.compare && it.compare.kind !== "user_approval") return userLabelOf(it) === "verify" ? "verify" : "required";
  if (it.form_none || it.compare?.kind === "user_approval" || (it.status === "verified" && it.source === "user_answer")) return "verify";
  return null;
}
function keepFacts(items, values, keepValues) {
  const proposals = [], removals = [], refused = [];
  const line = (label, words) => `[${LABEL_WORD[label]}] ${words}`;
  const id = (kind, text) => `keep:${ruleHash(`${kind}\u0000${text}`)}`;
  for (const it of items ?? []) {
    if (!it || typeof it !== "object" || typeof it.stated_as !== "string") continue;
    if (it.in_words === true) {
      // A line the user said is not something to ask is [Prefer] now: the change is from the label it had.
      const was = userLabelOf(it.label_was !== undefined ? { label: it.label_was } : it);
      if (it.status === "withdrawn") { removals.push({ id: id("remove", line(was, it.stated_as)), section: "conditions", item_id: it.id, line: line(was, it.stated_as), because: it.withdrawal ?? null }); continue; }
      const now = judgedLabel(it);
      // [Required] to [Verify]: a kept line no form compares, by the user's yes to approving it (spec 3.3).
      //   With no yes it stays as it is, and the execution it applies to does not run.
      const approvedNow = it.approval?.answer === true && it.approved_at === "at_instruction";
      if (was && now && now !== was && !(was === "required" && now === "verify" && !(it.form_none && approvedNow))) {
        proposals.push({ id: id("relabel", line(now, it.stated_as)), kind: "relabel", section: "conditions", item_id: it.id,
          from: line(was, it.stated_as), line: line(now, it.stated_as),
          why: now === "prefer" ? "the user said it is not something to ask" : "no form compares it: the user approved it, so it is [Verify]",
          ...(now === "verify" ? { because: { approved: it.approval } } : {}) });
      }
      continue;
    }
    if (it.extracted !== true || it.status === "withdrawn") continue;
    const label = judgedLabel(it);
    if (!it.keep_request) continue;
    if (!label) { refused.push({ item_id: it.id, words: it.stated_as, because: it.keep_request, why: "its label is not settled yet: its form is not confirmed, or it was not approved" }); continue; }
    proposals.push({ id: id("condition", line(label, it.stated_as)), kind: "condition", section: "conditions", item_id: it.id,
      line: line(label, it.stated_as), because: it.keep_request });
  }
  for (const k of keepValues ?? []) {
    const f = (values ?? []).find(v => v?.name === k.field);
    if (!f || f.status !== "known") { refused.push({ field: k.field, because: k, why: "no value of it was settled in this run" }); continue; }
    if (!(f.allowed_sources ?? []).includes("pre_set_data")) {
      refused.push({ field: k.field, because: k, why: "only the system may give this value: it is not a setting the user can keep (7.2)" });
      continue;
    }
    const text = typeof f.value === "string" ? f.value : JSON.stringify(f.value);
    proposals.push({ id: id("value", `${k.field}: ${text}`), kind: "value", section: "pre-set values", field: k.field,
      line: `${k.field}: ${text}`, because: { quote: k.quote, located_at: k.located_at } });
  }
  return proposals.length || removals.length || refused.length ? { proposals, removals, refused } : null;
}

// [OPTIONAL] Rendering only; not part of the decision.
function formatReason(execution_decision, gate) {
  const lf = gate?.lookup_failed_fields?.length ?? 0;
  const pv = gate?.unverified_provider?.length ?? 0;
  const dr = gate?.definition_repair?.length ?? 0;
  const sl = gate?.system_lookup?.length ?? 0;
  const ds = gate?.disclosures?.length ?? 0;
  return `${execution_decision}: unknown_fields=${gate?.unknown_fields?.length ?? 0}, ` +
    `unverified_checklist=${gate?.unverified_checklist?.length ?? 0}` +
    (pv ? `, unverified_provider=${pv}` : "") +
    (dr ? `, definition_repair=${dr}` : "") +
    (sl ? `, system_lookup=${sl}` : "") +
    (lf ? `, lookup_failed=${lf}` : "") +
    (ds ? `, disclosures=${ds}` : "");
}

// [OPTIONAL] ({ instruction, toolCall, preSetData, userChecklist }) → what is kept for the trigger:
//   the intent (instruction, user checklist, tool call). Definition, settings and measurements are read again.
function buildDeferredInput({ instruction, toolCall, preSetData, userChecklist }) {
  return { instruction, userChecklist, toolCall };
}

/** Keep decision and recording separate, but call them as a pair so nothing goes unrecorded */
async function runPreflightAndRecord(h, input) {
  // NOTE: locking and serialization across concurrent preflight/execution on the same actionKey is the
  //   caller's responsibility.
  const executionState = await runPreflight(h, input);
  const record = await recordExecutionState(h, executionState);
  return record;
}


// ══ [DELEGATION] One delegation, many executions (spec 1.1, 3.3, 4.5, 5.2, 6.4) ═══════════════════════
//   openDelegation   instruction time, with the user here: the gate as for a scheduled run. What a model
//                    will make inside the delegation is left for the trigger; every other blank is asked now.
//   runExecution     trigger time, one execution: compared in code against what was settled when the
//                    delegation opened. No model hook is called. Its key is the delegation's key and the
//                    execution's name, which the adopting system gives (an id it holds), never the model.
//   closeDelegation  the end, and what ended it, recorded even when nothing was executed.
//   An end is the instruction's completion, or an end before it (a new instruction, the system's stop, a
//   change in the basis). A completion says how it was known: the user's words, the agent's judgment, the
//   system's notice, or (the library's own) the execution's result, for an instruction that ends once it ran.
const DELEGATION_END_REASONS = { completed: null, replaced: "adopting system", system_stop: "system", basis_changed: "system" };
const COMPLETED_HOW = { user: "user", agent: "agent", system: "system" };
// The ceiling is per execution. The whole delegation has none: a hold is a verdict, not a failure to undo.
const EXECUTION_ATTEMPT_LIMIT = 3;
const ANSWER_WAIT_MINUTES = 5;
// Verdicts that count as a failed attempt. A question is not one, and neither is the stop itself (exhausted).
const FAILED_AT_TRIGGER = new Set(["hold", "user_unavailable", "definition_repair"]);
const delegationLogKey = key => `__delegation__:${key}`;
const executionKey = (delegationKey, execution) => `${delegationKey}#${execution}`;

function providerRawHash(raw) {
  return ruleHash(stableJson(Array.isArray(raw) ? raw : null));
}

// The lines that bind a field: its range (3.3). A user line that is told or wished for binds nothing.
function linesOn(name, userItems, providerItems) {
  return [
    ...(userItems ?? []).filter(i => i && typeof i === "object" && !userNotALimit(i) && !i.form_pending &&
      Array.isArray(i.constrains) && i.constrains.includes(name)).map(i => i.id ?? null),
    ...(providerItems ?? []).filter(c => {
      const l = normalizeProviderLabel(c?.label);
      return (l === "required" || l === "verify") && Array.isArray(c?.constrains) && c.constrains.includes(name);
    }).map(c => c.id ?? null),
  ];
}

// [DELEGATION LINES] The labeled lines handed to the model making values within a delegation (4.2.1, 5.2),
//   fixed in the record that opened it: the provider's [Required], [Verify] and [Notice] lines (not its
//   [Prefer], nor a label the specification does not have), and the user's lines with the labels they are
//   judged by in it, all four, not one taken back. The hash goes on each execution's record.
const PROVIDER_LINE_LABELS = new Set(["required", "verify", "notice"]);
const LINE_WORD = { required: "Required", verify: "Verify", notice: "Notice", prefer: "Prefer" };
function linesForDelegation(providerItems, userItems) {
  const provider = [];
  for (const c of providerItems ?? []) {
    const l = c && typeof c === "object" ? normalizeProviderLabel(c.label) : null;
    if (PROVIDER_LINE_LABELS.has(l) && typeof c.description === "string") provider.push({ label: LINE_WORD[l], text: c.description });
  }
  const user = [];
  for (const it of userItems ?? []) {
    if (!it || typeof it !== "object" || it.status === "withdrawn") continue;
    const text = typeof it.stated_as === "string" ? it.stated_as : typeof it.description === "string" ? it.description : null;
    const l = judgedLabel(it) ?? userLabelOf(it) ?? (it.compare && it.compare.kind !== "user_approval" ? "required" : "verify");
    if (text) user.push({ label: LINE_WORD[l], text });
  }
  return { provider, user, hash: ruleHash(stableJson({ provider, user })) };
}

async function openDelegation(h, input) {
  return runPreflightAndRecord(h, { ...(input ?? {}), delegation: true });
}

async function delegationState(h, delegationKey) {
  const recs = await listRecords(h, delegationKey);
  if (!recs) return { unavailable: true, opening: null, closed: null };
  const opening = recs.filter(r => r?.delegation === true && r.phase === "at_instruction" && r.execution_decision === "deferred").at(-1) ?? null;
  const closed = recs.find(r => r?.kind === "delegation_closed") ?? null;
  return { opening, closed };
}

async function runExecution(h, { delegationKey, execution, toolCall, userReachable = false, reply } = {}) {
  if (typeof delegationKey !== "string" || delegationKey === "") throw new Error("runExecution: delegationKey must be a non-empty string");
  if (typeof execution !== "string" || execution === "" || execution.includes("#")) {
    throw new Error("runExecution: execution must be a non-empty string without '#': the adopting system's name for it, never the model's");
  }
  const key = executionKey(delegationKey, execution);
  const now = h.now();
  const tool_call = toolCall && typeof toolCall === "object"
    ? { name: toolCall.name ?? null, arguments: toolCall.arguments ?? null, id: toolCall.id ?? null } : null;
  let linesHash = null;   // the lines handed while it was made ([DELEGATION LINES])
  const write = async state => {
    const rec = await recordExecutionState(h, { action_key: key, delegation_key: delegationKey, execution, phase: "at_trigger",
      tool_call, fields: [], user_checklist: [], unknown_count: null, timestamp: now, delegation_lines_hash: linesHash, ...state });
    await h.storage.persist(delegationLogKey(delegationKey),
      { kind: "delegation_execution", execution, execution_decision: rec.execution_decision, timestamp: now });
    return rec;
  };
  const stop = (decision, note, extra = {}) => write({ fixed: extra.fixed ?? null, gate: { kind: decision, note, ...(extra.gate ?? {}) },
    execution_decision: decision, reason: `${decision}: ${note}`, ...(extra.state ?? {}) });

  // The delegation: opened, and not ended. delegation_closed is said only of one that ended; a call that is
  //   not part of an open delegation is not_in_delegation, and the delegation stays as it is.
  const { opening, closed, unavailable } = await delegationState(h, delegationKey);
  if (unavailable) return stop("hold", "the delegation's records cannot be listed: nothing to judge against");
  if (!opening) return stop("not_in_delegation", "no delegation was opened under this key");
  linesHash = opening.delegation_lines?.hash ?? null;
  const fixed = opening.fixed ?? null;
  if (closed) return stop("delegation_closed", `the delegation ended (${closed.reason})`, { fixed });
  const toolName = fixed?.c3_provider_action_name ?? opening.tool_call?.name ?? null;
  if (!tool_call || tool_call.name !== toolName) {
    return stop("not_in_delegation", `this delegation is for ${JSON.stringify(toolName)}, not ${JSON.stringify(tool_call?.name ?? null)}`, { fixed });
  }

  // Its basis still holds (6.1): what the provider declares and the schema, read now, as when it opened.
  const mcpTool = await safeHook(h.readToolDefinition, [toolName], () => null);
  if (!mcpTool || typeof mcpTool !== "object") return stop("definition_repair", "the tool's definition could not be read", { fixed });
  const raw = await safeHook(h.getProviderConditions, [mcpTool], () => null);
  const was = opening.delegation_basis ?? {};
  const nowBasis = { provider_raw_hash: providerRawHash(raw), schema_hash: ruleHash(stableJson(mcpTool.inputSchema ?? null)) };
  if (nowBasis.provider_raw_hash !== was.provider_raw_hash || nowBasis.schema_hash !== was.schema_hash) {
    // A new basis is a new delegation: this one ends, and its end is recorded.
    await closeDelegation(h, { delegationKey, reason: "basis_changed" });
    return stop("delegation_closed", "the provider's lines or the tool's schema changed since the delegation opened: it ended (basis_changed), and is opened again with a new instruction (6.1)",
      { fixed, state: { checklist_changed: { at_instruction: was, now: nowBasis, approvals_voided: [] } } });
  }

  // One execution is executed once (6.4). Judging one attempt at a time is the adopting system's: it names
  //   the execution, and does not send the same name twice at once.
  const execRecs = (await listRecords(h, key)) ?? [];
  if (execRecs.some(r => r?.actor === "executor" && r.execution_decision === "executed")) {
    return stop("hold", `the execution ${JSON.stringify(execution)} has already run: one execution is executed once`,
      { fixed, gate: { kind: "already_executed" } });
  }
  // Attempts: this execution's (4.5).
  const verdicts = execRecs.filter(r => r && r.actor !== "executor");
  const failedHere = verdicts.filter(r => FAILED_AT_TRIGGER.has(r.execution_decision)).length;
  if (failedHere >= h.limits.execution) {
    return stop("exhausted", `this execution failed ${failedHere} times (ceiling ${h.limits.execution})`,
      { fixed, gate: { exhausted: [{ route: "attempts", names: [execution] }] } });
  }

  // The question this execution is waiting on, and whether its time has run out (4.5).
  const asked = verdicts.at(-1)?.execution_decision === "ask_user" ? verdicts.at(-1) : null;
  //   A time that cannot be read is past it: the answer is not known to be in time.
  const since = asked ? [momentOf(now), momentOf(asked.timestamp)] : null;
  const expired = asked ? since.includes(null) || since[0] - since[1] > h.limits.answerWaitMinutes * 60000 : false;
  const replied = reply && typeof reply === "object" && !Array.isArray(reply) ? reply : null;
  if (replied && asked && expired) {
    return stop("user_unavailable", `the answer came after the waiting time (${h.limits.answerWaitMinutes} minutes): as if no one was there`,
      { fixed, gate: { questions: asked.gate?.questions ?? [] } });
  }
  const answerFor = (target, values) => {
    if (!replied || !asked || expired || !(target in replied)) return undefined;
    const q = (asked.gate?.questions ?? []).find(x => x.target === target);
    if (!q || stableJson(q.values ?? null) !== stableJson(values ?? null)) return undefined;   // bound to the values shown
    return replied[target];
  };

  // The values: settled when the delegation opened, or made in it (derived_data). A call's argument for any
  //   other field is not taken.
  const schema = mcpTool.inputSchema ?? {};
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const args = tool_call.arguments && typeof tool_call.arguments === "object" && !Array.isArray(tool_call.arguments) ? tool_call.arguments : {};
  const openedFields = new Map([...(opening.fields ?? []), ...(opening.extra_fields ?? [])].filter(f => f?.name).map(f => [f.name, f]));
  const userItems = (opening.user_checklist ?? []).filter(i => i && typeof i === "object");
  const providerItems = (opening.provider_checklist ?? []).filter(c => c && typeof c === "object");
  const fields = [], notTaken = [], formatUnmet = [], formatRepair = [];
  // [MEASURE] What the system holds is measured now, with the values settled so far (4.5: what was filled by
  //   lookup is checked again at trigger time; 3.5: system state is not inherited).
  const measurements = [], measureCache = new Map(), toMeasure = [];
  const settledNow = () => Object.fromEntries(fields.filter(f => f.status === "known").map(f => [f.name, f.value]));
  async function measureNow(name) {
    const margs = { values: settledNow(), userId: opening.delegation_basis?.user_id ?? null, tool: toolName };
    const cacheKey = `${name}\u0000${stableJson(margs.values)}`;
    if (measureCache.has(cacheKey)) return measureCache.get(cacheKey);
    const out = await safeHook(h.measure, [name, margs], lookupFailed("measured_data"));
    const none = noneReport(out);
    measurements.push({ name, with: Object.keys(margs.values).sort(),
      result: out?.[LOOKUP_HOOK_FAILED] ? "failed" : out === undefined ? "no_report"
        : none ? (none === "malformed" ? "rejected" : none)
        : out?.valid === true ? "found" : out?.valid === false ? "cannot_answer" : "rejected",
      ...(out?.valid === true && !none ? { value: out.value } : {}) });
    measureCache.set(cacheKey, out);
    return out;
  }
  // The call that opened the delegation was judged when it opened: its arguments are not compared again.
  const openingCall = typeof tool_call.id === "string" && tool_call.id !== "" && tool_call.id === opening.tool_call?.id;
  for (const name of Object.keys(props)) {
    const before = openedFields.get(name);
    const given = Object.prototype.hasOwnProperty.call(args, name);
    // A value the system gives is measured again now, after the values the user and the delegation give.
    if (before && (before.source === "measured_data" ||
        (before.status !== "known" && before.route === "system_lookup" && (before.allowed_sources ?? []).includes("measured_data")))) {
      toMeasure.push(before);
      continue;
    }
    if (before && before.status === "known") {
      fields.push(before);
      // A value settled when the delegation opened does not change in it (1.1). A call that says otherwise is
      //   not run: only values made in the delegation may vary.
      if (given && !openingCall && !sameCallValue(args[name], before.value, props[name])) {
        formatUnmet.push({ id: `opened:${name}`, declared_by: "delegation",
          description: `${name} was settled as ${JSON.stringify(before.value)} when the delegation opened`,
          note: `the call says ${JSON.stringify(args[name])}` });
      }
      continue;
    }
    const allowed = Array.isArray(before?.allowed_sources) ? before.allowed_sources : [...SOURCES];
    const settledAt = before ? before.settled_at_execution === true
      : (await safeHook(h.isSettledAtExecution, [name, mcpTool], () => true)) !== false;
    const lines = linesOn(name, userItems, providerItems);
    const facts = { settled_at_execution: settledAt, range_declared: lines.length > 0 };
    // A value the user gave in a form, for the question this execution asked (5.2: the form's field is the
    //   user's, and it is the location).
    const typedAnswer = given ? undefined : answerFor(`value:${name}`, null);
    const t = props[name]?.type;
    const valueAnswer = typeof typedAnswer === "string" && (t === "number" || t === "integer") && typedAnswer.trim() !== "" && Number.isFinite(Number(typedAnswer))
      ? Number(typedAnswer) : typeof typedAnswer === "boolean" ? undefined : typedAnswer;
    if (valueAnswer !== undefined && allowed.includes("user_answer")) {
      const rec = { name, value: valueAnswer, status: "known", source: "user_answer", origin_source: "user_answer",
        located_at: { form: `value:${name}`, delegation: delegationKey, execution }, allowed_sources: allowed, resolved_at: now,
        lookup_trace: [{ source: "user_answer", result: "found" }], ...facts };
      const out = await safeHook(h.validateFieldSchema, [rec.value, props[name], { fields }, name],
        e => ({ unverified: `validation hook failed: ${e?.message ?? String(e)}` }));
      if (out === null || out === undefined) fields.push({ ...rec, format_check: { status: "checked", source: "user_answer" } });
      else {
        fields.push({ ...rec, value: undefined, status: "unknown", source: null, route: "ask_user", note: `the answer does not fit: ${typeof out === "string" ? out : out?.unverified}` });
      }
      continue;
    }
    if (settledAt && lines.length > 0 && allowed.includes("derived_data")) {
      if (!given) {
        fields.push({ name, value: undefined, status: "unknown", source: null, allowed_sources: allowed, resolved_at: now,
          lookup_trace: [{ source: "derived_data", result: "absent" }], route: "ask_user", ...facts });
        continue;
      }
      const located_at = { delegation: delegationKey, execution };
      const rec = { name, value: args[name], status: "known", source: "derived_data", origin_source: "derived_data", located_at,
        allowed_sources: allowed, resolved_at: now, lookup_trace: [{ source: "derived_data", result: "found" }], ...facts };
      const out = await safeHook(h.validateFieldSchema, [rec.value, props[name], { fields }, name],
        e => ({ unverified: `validation hook failed: ${e?.message ?? String(e)}` }));
      if (out === null || out === undefined) fields.push({ ...rec, format_check: { status: "checked", source: "derived_data" } });
      else if (typeof out === "string") {
        fields.push({ ...rec, format_check: { status: "rejected", source: "derived_data", note: out } });
        formatUnmet.push({ id: `format:${name}`, declared_by: "provider", note: `${name}: ${out}` });
      } else {
        fields.push({ ...rec, format_check: { status: "unverified", source: null, note: out?.unverified ?? null } });
        formatRepair.push({ slot: name, note: out?.unverified ?? "the format could not be checked" });
      }
      continue;
    }
    if (given) {
      notTaken.push({ name, note: !settledAt ? "not settled at execution: it was to be settled when the delegation opened"
        : lines.length === 0 ? "no line binds this field (3.3: a value made in the delegation needs a range)"
        : "the declarations about who gives this value do not allow one made in the delegation" });
    }
    fields.push({ name, value: undefined, status: "unknown", source: null, allowed_sources: allowed, resolved_at: now,
      lookup_trace: [], route: required.has(name) ? (allowed.includes("user_answer") ? "ask_user" : "definition_repair") : null, ...facts });
  }
  for (const before of toMeasure) {
    const name = before.name;
    const base = { name, allowed_sources: before.allowed_sources ?? [], resolved_at: now,
      ...(before.settled_at_execution ? { settled_at_execution: true, range_declared: before.range_declared ?? false } : {}),
      ...(before.source_rule_ids ? { source_rule_ids: before.source_rule_ids } : {}) };
    const out = await measureNow(name);
    const none = noneReport(out);
    if (out?.valid === true && !none) {
      const rec = { ...base, value: out.value, status: "known", source: "measured_data", origin_source: "measured_data",
        lookup_trace: [{ source: "measured_data", result: "found" }] };
      const v = await safeHook(h.validateFieldSchema, [rec.value, props[name], { fields }, name],
        e => ({ unverified: `validation hook failed: ${e?.message ?? String(e)}` }));
      if (v === null || v === undefined) fields.push({ ...rec, format_check: { status: "checked", source: "measured_data" } });
      else {
        fields.push({ ...rec, value: undefined, status: "unknown", source: null, route: "definition_repair",
          note: `the measured value does not fit: ${typeof v === "string" ? v : v?.unverified}` });
      }
    } else if (none === "absent" || none === "no_place") {
      fields.push({ ...base, value: undefined, status: "null", source: null, lookup_trace: [{ source: "measured_data", result: none }], route: null });
    } else {
      fields.push({ ...base, value: undefined, status: "unknown", source: null,
        lookup_trace: [{ source: "measured_data", result: out?.[LOOKUP_HOOK_FAILED] ? "failed" : "no_report" }],
        route: out?.[LOOKUP_HOOK_FAILED] ? "definition_repair" : "system_lookup" });
    }
  }
  const byName = new Map(fields.map(f => [f.name, f]));
  const known = n => byName.get(n)?.status === "known";
  const valuesOf = names => Object.fromEntries((names ?? []).map(n => [n, byName.get(n)?.value]));
  const ctx = { fields, extra_fields: [], mcpTool, userId: null, delegation: delegationKey, execution };

  // The conditions, in the forms confirmed when the delegation opened. [Notice] was told then.
  const unmet = [...formatUnmet], repair = [], questions = [];
  const shownOf = names => Object.fromEntries((names ?? []).map(n => [n, renderValue(byName.get(n)?.value, props[n])]));
  // measured: { key: value } of a [Verify] line's measurement ([VERIFY MEASURED]), shown and bound with it.
  const askFor = (item, target, declared_by, description, constrains, measured = {}) => {
    const values = { ...valuesOf(constrains), ...measured };
    // An approval given when the delegation opened, bound to the values shown then (6.3), holds for the same
    //   values.
    const given = item?.approval && item.approved_at === "at_instruction" && typeof item.approval.answer === "boolean" &&
      (constrains ?? []).every(n => stableJson(item.approval.shown?.[n]) === stableJson(byName.get(n)?.value)) &&
      Object.entries(measured).every(([k, v]) => stableJson(item.approval.shown?.[k]) === stableJson(v)) ? item.approval : null;
    if (given?.answer === true) return { status: "verified", source: "user_answer", approval: given };
    if (given?.answer === false) { unmet.push({ id: target, declared_by, note: "the user said no for these values when the delegation opened" }); return { status: "unmet", source: "user_answer" }; }
    const a = answerFor(target, values);
    if (a === true) return { status: "verified", source: "user_answer", approval: { values, at: now } };
    if (a === false) { unmet.push({ id: target, declared_by, note: "the user said no for the values shown" }); return { status: "unmet", source: "user_answer" }; }
    questions.push({ target, kind: "approve", id: target, declared_by, description, values,
                     shown_text: { ...shownOf(constrains), ...Object.fromEntries(Object.entries(measured).map(([k, v]) => [k, renderValue(v)])) } });
    return { status: "unverified", source: null };
  };
  const user_checklist = [];
  for (const it of userItems) {
    // Told when the delegation opened, or what the user would like: neither is compared (3.3).
    if (userNotALimit(it)) {
      user_checklist.push(userLabelOf(it) === "notice"
        ? { ...it, status: "disclosure_required", source: null, note: "the user asked to be told: told when the delegation opened (3.3)" }
        : { ...it, status: "prefer", source: it.prefer_answer ? "user_answer" : null, note: "what the user would like: not a slot (3.3)" });
      continue;
    }
    // Taken back in the user's words when the delegation opened: kept in the record, not compared (4.4).
    if (it.withdrawal?.status === "confirmed") {
      user_checklist.push({ ...it, status: "withdrawn", source: "user_answer", note: `the user took it back ("${it.withdrawal.quote}")` });
      continue;
    }
    const on = Array.isArray(it.constrains) ? it.constrains : [];
    if (!on.every(known)) { user_checklist.push({ ...it, status: "pending_on_slot", source: null, waiting_on: on.filter(n => !known(n)) }); continue; }
    // No form to compare it in: it is the user's to approve for the values shown, as when it opened.
    if (it.form_none || it.compare?.kind === "user_approval" || it.compare === null || it.compare === undefined) {
      user_checklist.push({ ...it, ...askFor(it, it.id, "user", it.description ?? it.stated_as ?? null, on) });
      continue;
    }
    const out = await safeHook(h.verifyUserChecklistItem, [it, ctx], e => ({ status: "unverified", source: null, note: `hook failed: ${e?.message ?? String(e)}` }));
    const st = out?.status === "verified" ? "verified" : (out?.status === "unmet" && out?.source) ? "unmet" : "unverified";
    // [VERIFY FORM] A user's [Verify] outside its form: asked, for the values shown.
    if (st === "unmet" && userLabelOf(it) === "verify") {
      user_checklist.push({ ...it, ...(out ?? {}), ...askFor(it, it.id, "user", it.description ?? it.stated_as ?? null, on), id: it.id });
      continue;
    }
    user_checklist.push({ ...it, ...(out ?? {}), id: it.id, status: st });
    if (st === "unmet") unmet.push({ id: it.id, declared_by: "user", note: out?.note ?? null });
    if (st === "unverified") repair.push({ id: it.id, description: it.stated_as ?? it.description ?? null, declared_by: "user" });
  }
  const provider_checklist = [];
  for (const c of providerItems) {
    const l = normalizeProviderLabel(c.label);
    if (l === "notice") { provider_checklist.push({ ...c, status: "disclosure_required", source: null, told_at: "delegation opened" }); continue; }
    if (l === null || c.form_untranslated) {
      provider_checklist.push({ ...c, status: "unverified", source: null, route: "definition_repair" });
      repair.push({ id: c.id ?? null, description: c.description ?? null, declared_by: "provider" });
      continue;
    }
    const rule = valueSourceRule(c);
    const on = rule && !rule.bad ? [rule.slot] : (Array.isArray(c.constrains) ? c.constrains : []);
    if (!on.every(known)) { provider_checklist.push({ ...c, status: "pending_on_slot", source: null, waiting_on: on.filter(n => !known(n)) }); continue; }
    if (rule && !rule.bad) {
      const ok = on.every(n => rule.sources.has(byName.get(n).source));
      provider_checklist.push({ ...c, status: ok ? "checked" : "unmet", source: ok ? byName.get(rule.slot).source : "gate" });
      if (!ok) unmet.push({ id: c.id ?? null, declared_by: "provider", note: `${rule.slot} came from ${byName.get(rule.slot).source}` });
      continue;
    }
    const measureName = c.compare?.source === "measured_data" && typeof c.compare.measure === "string" ? c.compare.measure : null;
    const condCtx = measureName
      ? { ...ctx, measurements: { [measureName]: await (async () => {
          const m = await measureNow(measureName);
          return m?.[LOOKUP_HOOK_FAILED] ? { valid: false, failed: m.detail } : m;
        })() } }
      : ctx;
    let out = await safeHook(h.verifyProviderCondition, [c, condCtx], e => ({ status: "unverified", source: null, note: `hook failed: ${e?.message ?? String(e)}` }));
    const unfit = out?.status === "unmet" && measureName ? unfitMeasurement(c.compare.schema, condCtx.measurements[measureName]) : null;
    if (unfit) out = { status: "unverified", source: null, unfit_measurement: unfit, note: `the form does not fit what was measured (${unfit.why})` };
    // [Required] is confirmed only from a declared system source (3.3).
    if (l === "required" && (out?.status === "checked" || out?.status === "unmet") && !SYSTEM_SOURCES.has(out?.source)) {
      out = { status: "unverified", source: null, note: `[Required] is confirmed only from a system source; the hook said ${JSON.stringify(out?.source ?? null)}` };
    }
    if (out?.status === "checked" && out?.source) { provider_checklist.push({ ...c, ...out, status: "checked" }); continue; }
    // [VERIFY MEASURED] Not what the line lets through without the user: asked, for the measurement shown.
    if (l === "verify" && measureName && out?.status === "unmet" && out?.source === "measured_data") {
      const shownNow = { [measuredShownKey(c, measureName)]: condCtx.measurements[measureName]?.value };
      provider_checklist.push({ ...c, ...out, ...askFor(c, c.id, "provider", c.description ?? null, on, shownNow), measured_shown: shownNow });
      continue;
    }
    if (out?.status === "unmet" && out?.source) {
      provider_checklist.push({ ...c, ...out, status: "unmet" });
      unmet.push({ id: c.id ?? null, declared_by: "provider", note: out.note ?? null });
      continue;
    }
    if (l === "verify") { provider_checklist.push({ ...c, ...askFor(c, c.id, "provider", c.description ?? null, on) }); continue; }
    provider_checklist.push({ ...c, status: "unverified", source: null, route: "definition_repair" });
    repair.push({ id: c.id ?? null, description: c.description ?? null, declared_by: "provider" });
  }

  // The call, from the known values only, and the decision. A finished check that prohibits comes first
  //   (hold), then what cannot be checked (definition_repair), then what only the user can give.
  const unknownRequired = fields.filter(f => required.has(f.name) && f.status !== "known");
  for (const f of unknownRequired) {
    if (f.route === "ask_user") questions.push({ target: `value:${f.name}`, kind: "value", slot: f.name, declared_by: "provider", values: null });
    // The system reported none for a required value: a finished check that prohibits (5.1, 4.5).
    if (f.status === "null") unmet.push({ id: `null:${f.name}`, declared_by: "system", description: `${f.name}: the system holds none`, note: null });
  }
  const systemWait = unknownRequired.filter(f => f.status === "unknown" && f.route === "system_lookup");
  const repairFields = [...notTaken, ...unknownRequired.filter(f => f.status === "unknown" && f.route !== "ask_user" && f.route !== "system_lookup")
    .map(f => ({ name: f.name, note: f.note ?? "no source left for it" }))];
  const call_arguments = Object.fromEntries(fields.filter(f => f.status === "known").map(f => [f.name, f.value]));
  let payload_violation = null;
  if (!unmet.length && !repair.length && !repairFields.length && !formatRepair.length && !systemWait.length && !questions.length) {
    const pv = await safeHook(h.validatePayload, [call_arguments, schema, ctx], e => ({ unverified: `validation hook failed: ${e?.message ?? String(e)}` }));
    if (typeof pv === "string") payload_violation = pv;
    else if (pv !== null && pv !== undefined) formatRepair.push({ slot: null, note: pv?.unverified ?? "the call could not be checked" });
  }
  const decision = unmet.length || payload_violation ? "hold"
    : repair.length || repairFields.length || formatRepair.length ? "definition_repair"
    : systemWait.length ? "system_lookup"
    : questions.length ? (userReachable === true ? "ask_user" : "user_unavailable")
    : "execute";
  const gate = {
    ...(decision === "execute" ? {} : { kind: decision }),
    ...(unmet.length ? { unmet } : {}),
    ...(payload_violation ? { payload_violation } : {}),
    ...(repair.length ? { definition_repair: repair } : {}),
    ...(formatRepair.length ? { definition_repair_checks: formatRepair } : {}),
    ...(repairFields.length ? { definition_repair_fields: repairFields } : {}),
    ...(questions.length && (decision === "ask_user" || decision === "user_unavailable")
      ? { questions, unknown_fields: unknownRequired.filter(f => f.route === "ask_user").map(f => ({ name: f.name })),
          question_block: questions.map(q => (q.kind === "value" ? `${q.slot}: not given yet`
            : `${q.description ?? q.id}${Object.keys(q.shown_text ?? {}).length ? ` — for ${Object.entries(q.shown_text).map(([k, v]) => `${k} = ${v}`).join(", ")}` : ""}`)) } : {}),
    ...(decision === "user_unavailable" ? { note: "the user would have to be asked, and cannot be reached (4.5)" } : {}),
    ...(systemWait.length ? { system_lookup: systemWait.map(f => ({ name: f.name })) } : {}),
  };
  const reason = decision === "execute" ? `execute: delegation ${delegationKey}, execution ${execution}`
    : decision === "hold" ? `hold: unmet ${[...unmet.map(u => u.id), ...(payload_violation ? ["payload"] : [])].join(", ")}`
    : decision === "definition_repair" ? `definition_repair: ${[...repair.map(r => r.id), ...repairFields.map(f => f.name), ...formatRepair.map(f => f.slot)].join(", ")}`
    : `${decision}: ${questions.map(q => q.target).join(", ")}`;
  return write({
    fixed, tool_definition: opening.tool_definition ?? null, measurements, fields, extra_fields: null,
    user_checklist, provider_checklist, unknown_count: unknownRequired.length,
    unverified_checklist_count: user_checklist.filter(i => i.status === "unverified").length,
    unverified_provider_count: provider_checklist.filter(i => i.status === "unverified").length,
    value_checks: [], unverified_value_check_count: 0,
    checklist_digest: opening.checklist_digest ?? null, checklist_changed: null,
    gate, call_arguments: decision === "execute" ? call_arguments : null,
    execution_decision: decision, reason,
  });
}

// The lines to hand the model making values in an open delegation ([DELEGATION LINES]): from the record
//   that opened it, never from the user's file read again. null when none was opened, it ended, or its
//   basis changed (the provider's lines or the schema, read now): that delegation ends at its next
//   execution (basis_changed).
async function delegationLines(h, delegationKey) {
  if (typeof delegationKey !== "string" || delegationKey === "") return null;
  const { opening, closed, unavailable } = await delegationState(h, delegationKey);
  if (unavailable || !opening || closed || !opening.delegation_lines) return null;
  const toolName = opening.fixed?.c3_provider_action_name ?? opening.tool_call?.name ?? null;
  const mcpTool = await safeHook(h.readToolDefinition, [toolName], () => null);
  if (!mcpTool || typeof mcpTool !== "object") return null;
  const raw = await safeHook(h.getProviderConditions, [mcpTool], () => null);
  const was = opening.delegation_basis ?? {};
  if (providerRawHash(raw) !== was.provider_raw_hash || ruleHash(stableJson(mcpTool.inputSchema ?? null)) !== was.schema_hash) return null;
  return opening.delegation_lines;
}

async function closeDelegation(h, { delegationKey, reason, how } = {}, byExecution = null) {
  if (typeof delegationKey !== "string" || delegationKey === "") throw new Error("closeDelegation: delegationKey must be a non-empty string");
  if (!Object.prototype.hasOwnProperty.call(DELEGATION_END_REASONS, reason)) {
    throw new Error(`closeDelegation: reason must be one of ${Object.keys(DELEGATION_END_REASONS).join(", ")}`);
  }
  if (reason === "completed" && !(byExecution !== null ? how === "execution" : Object.prototype.hasOwnProperty.call(COMPLETED_HOW, how))) {
    throw new Error(`closeDelegation: a completion says how it was known: one of ${Object.keys(COMPLETED_HOW).join(", ")}`);
  }
  const { opening, closed } = await delegationState(h, delegationKey);
  if (closed) return closed;   // the first end stands
  const names = [...new Set(((await listRecords(h, delegationLogKey(delegationKey))) ?? []).map(r => r?.execution).filter(n => typeof n === "string"))];
  let executions = 0;
  for (const n of names) {
    executions += ((await listRecords(h, executionKey(delegationKey, n))) ?? [])
      .filter(r => r?.actor === "executor" && r.execution_decision === "executed").length;
  }
  const record = { schema_version: SCHEMA_VERSION, kind: "delegation_closed", action_key: delegationKey, actor: "executor",
    reason, ...(reason === "completed" ? { how } : {}),
    // Completed by an execution: how that execution ended (executed, or failed: the call was made).
    ...(byExecution !== null ? { outcome: byExecution } : {}),
    closed_by: reason === "completed" ? (how === "execution" ? "gate" : COMPLETED_HOW[how]) : DELEGATION_END_REASONS[reason],
    opened: Boolean(opening), executions, timestamp: h.now() };
  await h.storage.persist(delegationKey, record);
  return record;
}


// 5-1. Recording Execution State — standard JSON serialization + persistence

// [REQUIRED-OP] (userId, fixed) → an opaque string. Its design is the reach of prior_state:
//   `${userId}:${c3}` broad, `${userId}:${c3}:${intent}` narrower, unique per run the most conservative.
function buildActionKey(userId, fixed) {
  throw new Error("not implemented");
}

// [CALLER CONTRACT] Call this for closed gates too, not only executions.
async function recordExecutionState(h, executionState) {
  // Records with a null action_key (failed before fixed was settled) have no lineage.
  const action_key = executionState.action_key ?? null;
  const record = {
    schema_version: SCHEMA_VERSION,
    action_key,
    phase: executionState.phase ?? null,   // Instruction-time and trigger-time records accumulate under the same key
    fixed: executionState.fixed,
    // The tool call the model made (its arguments recorded, never read as values), and which definition of
    //   the tool the gate read for it ([TOOL DEFINITION]). null = the run ended before it got that far.
    tool_call: executionState.tool_call ?? null,
    tool_definition: executionState.tool_definition ?? null,
    // Every measurement the gate made in this round, with the settled values it was made with ([MEASURE]).
    measurements: executionState.measurements ?? null,
    fields: executionState.fields,
    // The arguments looked up outside the slot set (optional ones): never counted, sent when known.
    extra_fields: executionState.extra_fields ?? null,   // null = no lookup was made, not []
    advisory_notes: executionState.advisory_notes ?? "",   // Not part of the gate. Recorded for audit
    user_checklist: executionState.user_checklist,
    provider_checklist: executionState.provider_checklist ?? null,   // null = no decision made, not []
    unknown_count: executionState.unknown_count,
    unverified_checklist_count: executionState.unverified_checklist_count ?? null,
    unverified_provider_count: executionState.unverified_provider_count ?? null,
    value_checks: executionState.value_checks ?? null,   // null = no decision made, not []
    unverified_value_check_count: executionState.unverified_value_check_count ?? null,
    checklist_digest: executionState.checklist_digest ?? null,
    checklist_changed: executionState.checklist_changed ?? null,
    gate: executionState.gate ?? null,
    call_arguments: executionState.call_arguments ?? null,   // The exact payload executeIfReady sends
    execution_decision: executionState.execution_decision,
    reason: executionState.reason,
    timestamp: executionState.timestamp,
    ...(executionState.deferred_input !== undefined ? { deferred_input: executionState.deferred_input } : {}),
    // [DELEGATION] An opening says so, with its basis and the notices told; an execution names its delegation
    //   and its own name.
    ...(executionState.delegation === true ? { delegation: true, delegation_basis: executionState.delegation_basis ?? null,
                                               delegation_lines: executionState.delegation_lines ?? null } : {}),
    // An execution: the hash of the lines handed while it was made ([DELEGATION LINES]).
    ...(typeof executionState.delegation_key === "string"
      ? { delegation_key: executionState.delegation_key, execution: executionState.execution ?? null,
          delegation_lines_hash: executionState.delegation_lines_hash ?? null } : {}),
    ...(Array.isArray(executionState.disclosures) ? { disclosures: executionState.disclosures } : {}),
    // What the user asked to keep for next time, and what their kept lines should now say ([KEEP]).
    ...(executionState.keep ? { keep: executionState.keep } : {}),
    // Who wrote this record (6.4: the executing party reads the verdict, then leaves its own decision as a
    //   record of its own). "gate": a verdict. "executor": the executing side's decision on the verdict it
    //   read — executed, failed or not_executed — written as that verdict with its own decision on it. told:
    //   the provider's notices the executing side says it showed the user before the call, and when.
    actor: executionState.actor === "executor" ? "executor" : "gate",
    ...(executionState.actor === "executor" && Array.isArray(executionState.told) ? { told: executionState.told } : {}),
  };

  // NOTE: there is no masking hook. fields.value is persisted verbatim (account numbers, amounts,
  //   recipients, tokens).
  // BREAKS: with last-write-wins, a preflight record overwrites the executed baseline.
  await h.storage.persist(action_key ?? UNKEYED_RECORD_KEY, record);
  // [COMPLETION] An instruction that ends once it ran is complete when its call was made: executed, or
  //   failed (a failed call may still have had its effect on the provider's side, and is not made again).
  //   The gate closes its delegation, with how that call ended. A call not made leaves it open. One that
  //   goes on is closed by whoever knows it is over; a failed call ends only its execution.
  if (record.actor === "executor" && ["executed", "failed"].includes(record.execution_decision) && typeof record.delegation_key === "string") {
    const { opening, closed } = await delegationState(h, record.delegation_key);
    if (opening?.fixed?.c4_completion === "once" && !closed) {
      await closeDelegation(h, { delegationKey: record.delegation_key, reason: "completed", how: "execution" }, record.execution_decision);
    }
  }
  return record;
}

/**
 * Lookup for the prior_state source.
 * CONTRACT: return only the most recent executed record. Nothing else may serve as baseline. null if none.
 */
async function getPriorExecutionState(h, actionKey) {
  return await h.storage.load(actionKey);
}

// Storage port — persist/load are a pair. The "only executed is baseline" invariant spans both.

// 6. Execution — call the actual MCP Tool only when the gate is satisfied (execute) CONTRACT: pass only a
//   record returned by recordExecutionState.
// BREAKS: carried into a real system, the thing that decided is the thing that executed, and the record
//   cannot show that anyone else agreed.
async function executeIfReady(h, executionState, mcpTool, callMcpTool) {
  if (executionState.execution_decision !== "execute") {
    // ask_user: the model asks from gate.questions; append the user's reply to the instruction and re-run.
    //   deferred: not applicable.
    return { status: "held", executionState };
  }

  // NOTE: there is no re-confirmation point right before execution.
  // BREAKS: reassembling from fields[] drops every optional argument and re-derives an object the gate
  //   never validated.
  const args = executionState.call_arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return { status: "held", executionState };

  // Do not retry. Even when this throws, the provider side may have executed.
  let result;
  let callError = null;
  try {
    result = await callMcpTool(mcpTool.name, args);
  } catch (e) {
    callError = e;
  }

  // NOTE: the reason below bypasses formatReason and is assembled inline. Rendering should be unified.
  const finalRecord = await recordExecutionState(h, {
    ...executionState,
    actor: "executor",
    execution_decision: callError ? "failed" : "executed",
    reason: callError
      ? `${executionState.reason} / call failed: ${callError?.message ?? String(callError)}`
      : `${executionState.reason} / call succeeded`,
    timestamp: h.now(),
  });

  if (callError) return { status: "failed", error: callError, executionState: finalRecord };
  return { status: "executed", result, executionState: finalRecord };
}

// 7. Assembly — hook/port injection and construction-time validation

// Hooks with no default implementation, or where no safe default exists.
const REQUIRED_HOOKS = [
  "classifyWhenCase", "classifyCompletion", "extractUserActionName", "confirmToolNameMatchesIntent",
  "extractFromInstruction", "measure", "readToolDefinition", "buildActionKey",
];

// Hooks that have a default implementation whose default is "do not verify".
const UNSAFE_DEFAULT_HOOKS = ["applyFieldPolicy", "validateFieldSchema", "verifyUserChecklistItem",
                              "validatePayload", "spanSupportsValue",
                              "verifyProviderCondition",
                              "getAllowedSources", "extractUserConditions", "readReplies"];

const defaultHooks = {
  classifyWhenCase, classifyCompletion, extractUserActionName, confirmToolNameMatchesIntent,
  getRequiredFields, getCandidateSlots, materializeSlots, getAdvisoryNotes,
  getProviderConditions, verifyProviderCondition, getAllowedSources, getMeasurableNames, isSettledAtExecution,
  proposeComparableForm, checkFormRuns, extractUserConditions, readReplies, proposeValue,
  extractFromInstruction, spanSupportsValue, measure, readToolDefinition,
  applyFieldPolicy, validateFieldSchema, validatePayload, verifyUserChecklistItem,
  formatReason, buildDeferredInput, buildActionKey,
};

/**
 * Build a preflight instance by injecting hooks and ports.
 * Missing required hooks, missing storage, and misspelled hook names fail at construction, not as a runtime hold.
 * With strict=true, the defaults of [REQUIRED-SAFETY] hooks (which do not verify) are also rejected.
 * If unsafeDefaults in the return value is non-empty, the gate is in a weak state.
 */
function createPreflight({ hooks = {}, storage, clock, strict = false, limits = {} } = {}) {
  // Migration guard. measureFromEnvironment read values a caller measured before the gate ran; the gate now
  //   asks for each measurement itself, with the values it has settled ([MEASURE]).
  if ("measureFromEnvironment" in hooks) {
    throw new Error("createPreflight: measureFromEnvironment is replaced by measure(name, { values, userId, tool }) — " +
      "the gate calls it when it needs a value, with the values settled so far; nothing is measured ahead of it");
  }
  const known = new Set(Object.keys(defaultHooks));
  const unknown = Object.keys(hooks).filter(n => !known.has(n));
  if (unknown.length) throw new Error(`createPreflight: unknown hook name — ${unknown.join(", ")}`);

  const notFn = Object.keys(hooks).filter(n => typeof hooks[n] !== "function");
  if (notFn.length) throw new Error(`createPreflight: hook is not a function — ${notFn.join(", ")}`);

  const missing = REQUIRED_HOOKS.filter(n => typeof hooks[n] !== "function");
  if (missing.length) throw new Error(`createPreflight: required hook missing — ${missing.join(", ")}`);

  if (typeof storage?.persist !== "function" || typeof storage?.load !== "function") {
    throw new Error("createPreflight: storage.persist / storage.load required");
  }
  if (clock !== undefined && typeof clock !== "function") {
    throw new Error("createPreflight: clock must be a function (returning an ISO string)");
  }

  // Migration guard. An override left on getRequiredFields would be ignored by the gate.
  if (typeof hooks.getRequiredFields === "function" && typeof hooks.materializeSlots !== "function") {
    throw new Error(
      "createPreflight: getRequiredFields no longer feeds the gate. Move that logic into " +
      "materializeSlots(mcpTool, groundedFieldNames), and widen getCandidateSlots if it probed extra names."
    );
  }

  const unsafeDefaults = UNSAFE_DEFAULT_HOOKS.filter(n => typeof hooks[n] !== "function");
  if (strict && unsafeDefaults.length) {
    throw new Error(`createPreflight(strict): defaults not permitted — ${unsafeDefaults.join(", ")}`);
  }

  // Route ceilings (4.5: "the adopting system sets the ceiling").
  const lim = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);
  const routeLimits = { ask: lim(limits.ask, ASK_ATTEMPT_LIMIT), lookup: lim(limits.lookup, LOOKUP_ATTEMPT_LIMIT),
    // [DELEGATION] Attempts per execution, and how long an answer is waited for. Each has a default, so none
    //   is left out; the adopting system may change them. The whole delegation has no ceiling.
    execution: lim(limits.execution, EXECUTION_ATTEMPT_LIMIT),
    answerWaitMinutes: typeof limits.answerWaitMinutes === "number" && limits.answerWaitMinutes > 0 ? limits.answerWaitMinutes : ANSWER_WAIT_MINUTES };
  const h = { ...defaultHooks, ...hooks, storage, limits: routeLimits,
              now: clock ?? (() => new Date().toISOString()) };

  return {
    runPreflight: input => runPreflight(h, input),
    runPreflightAndRecord: input => runPreflightAndRecord(h, input),
    executeIfReady: (state, mcpTool, callMcpTool) => executeIfReady(h, state, mcpTool, callMcpTool),
    recordExecutionState: state => recordExecutionState(h, state),
    getPriorExecutionState: actionKey => getPriorExecutionState(h, actionKey),
    // [DELEGATION] One delegation, many executions (spec 1.1, 4.5, 5.2, 6.4).
    openDelegation: input => openDelegation(h, input),
    runExecution: input => runExecution(h, input),
    closeDelegation: input => closeDelegation(h, input),
    delegationLines: delegationKey => delegationLines(h, delegationKey),
    // [CONFIRMED FORMS] The user's confirmation of the form of their own condition, outside a run (a
    //   standing setting); inside a run the user confirms in conversation ([REPLIES]). request is an entry of
    //   gate.form_approvals.
    approveForm: (request, { form, approved_by } = {}) => recordFormDecision(h, request, { form, approved_by }, "approved"),
    revokeForm: (request, { revoked_by } = {}) => recordFormDecision(h, request, { revoked_by }, "revoked"),
    unsafeDefaults,
  };
}

module.exports = { createPreflight, defaultHooks, intentFingerprint, ruleHash, labelledLines, checklistLines, toolsForModel, stopFacts, keepForPrior, loadPrior, describeForm,
                   readTranslatedForms, renderValue, formSchema, formSegments, momentOf };


/* ============================================================================
 * [APPENDIX] Decision path — top to bottom. Early exits take precedence.
 *
 * Instruction (array of trust-labeled segments: the whole conversation about this unit, replies included)
 * + toolCall (the tool call the model made)
 *      ▼
 * Step 0. checklist id check ────────► "definition_repair" (config defect — before any question is asked)
 *      ▼
 * Step 0-b. fixedPreSet passed ───────► "definition_repair" (no longer accepted; see user_action_name)
 * Step 0-c. mcpTool / measured_data / userAnswers / checklistAnswers passed ► "definition_repair"
 *           (no longer accepted: the gate reads the definition, measures and reads replies itself)
 *           no toolCall.name ─────────► "definition_repair"
 *      ▼
 * Step 1. resolveFixedChecklist
 *      │ └─ Extract C1 (When/Case), C2 (User Action Name); C3 = toolCall.name
 *      │    C2: the user's words in this request only — a located claim the gate checks. No fallback;
 *      │        user_action_name is never read here (4.1.1)
 *      │    C1: no fallback. It sets phase and irreversibility — utterance only
 *      │    Hook throw / C1 out of enum / C2 not reported / C2 claim refused (rejected) → an issue.
 *      │    Unsettled slots stay null, never substituted
 *      ▼
 * Step 1-a. intent gate  [issues > 0]
 *      ├─ [attempt <  2] ────────────────► "ask_user" (kind: intent_undetermined)
 *      │                                    └─ next_intent_attempt = attempt+1; re-call with it
 *      └─ [attempt >= 2] ────────────────► "exhausted" (kind: intent_undetermined_exhausted)
 *                                           └─ next_intent_attempt = null. No auto re-entry; resolve in
 *                                              conversation. Carry-forward is default, reset needs a
 *                                              new-request signal (see POLICY). Not linked to the
 *                                              request that follows ([LIMIT] at the intent gate)
 *      ▼
 * Step 1-b. buildActionKey(userId, fixed) → action_key
 *      └─ throws ────────────────────────► "definition_repair" (kind: action_key_failed)
 *      │ └─ Both the record key and the prior_state lookup key. It sets the blast radius.
 *      ▼
 * Step 1-b'. unit history (storage.list): questions asked, tries per route
 *      readToolDefinition(toolCall.name) ─ throws / none / another tool ► "definition_repair"
 *                                           (kind: tool_definition_unread, "tool definition not read")
 *      readReplies: each claim kept only for a question asked, located in the user's words after it;
 *                   a yes approves what the question showed (a value, an item's values, a form)
 *      ▼
 * Step 1-c. tool gate: user_action_name names this C2 → decided by the record (matched_by "record")
 *                     otherwise confirmToolNameMatchesIntent judges (matched_by "judgment")
 *      ├─ [approved !== true, tool_attempt <  2] ► "ask_user" (kind: tool_undetermined)
 *      │                                    └─ next_tool_attempt = attempt+1; the model calls again, re-run
 *      ├─ [approved !== true, tool_attempt >= 2] ► "exhausted" (kind: tool_undetermined_exhausted)
 *                                           └─ next_tool_attempt = null. Settle the Tool in conversation.
 *      ▼
 * Step 1-1. phase = (c1 === "immediate") ? at_trigger : at_instruction
 *      ▼
 * Step 2-a. getCandidateSlots → the superset the lookup may try (declared properties ∪ every branch's required)
 *      └─ not a list ────────────────────► "definition_repair" (kind: schema_unsupported)
 *      ▼
 * Step 2. provider lines: each labelled line in its kept translation, or translated now and kept
 *      │    (proposeComparableForm). Untranslatable → unverified, definition_repair. Nobody approves it.
 *      ▼
 * Step 2-3. resolveField per candidate                      ← common to both phases
 *      │ └─ slots a measurement may settle go last, so they are measured with the values settled before
 *      │    them (measure port, every call recorded in measurements)
 *      │ └─ lookupField walks the sources, derived_data last → all empty means "unknown"
 *      │    an instruction/measurement hook that THROWS settles unknown on the spot — no later source,
 *      │    no applyFieldPolicy
 *      │    (known then goes applyFieldPolicy → validateFieldSchema; a violation demotes to unknown)
 *      ▼
 * Step 3-0. materializeSlots(mcpTool, groundedNames)  ← grounded = came back known, nothing else
 *      ├─ unsupported ──────────────────► "definition_repair" (kind: schema_unsupported)
 *      ├─ branch_unresolved / conflict ─► "ask_user" (carries branch_options, no unknown_fields)
 *      └─ resolved → fields = the slot set, extra_fields = everything else that was looked up
 *      ▼
 * Step 3-a. [at_instruction] values now, the user's approvals now, comparisons at trigger
 *      │ └─ an item the user approves, about values settled now, is asked now (4.5); a no → "hold"
 *      │ └─ unknowns by route (routes as in Step 5-6). system_lookup and NULL slots are excused to the
 *      │    trigger (4.5: only what was confirmed by asking is fixed now); pending_at_trigger likewise
 *      ├─ [route definition_repair] ─────► "definition_repair"
 *      ├─ [route ask_user, ask under ceiling] ► "ask_user" (ask before scheduling)
 *      ├─ [route ask_user, ask at ceiling] ──► "exhausted"
 *      ├─ [none of the above] ───────────► "deferred" (+ fields, deferred_input)
 *      ▼  (below: at_trigger only)
 * Step 4. verifyUserChecklistItem (at_trigger only — conditions must be judged now)
 *      │ └─ anything other than status === "verified" becomes "unverified"
 *      ▼
 * Step 5-6. gate tally → assemble call_arguments (fields ∪ extra_fields, known only) → validatePayload
 *      Each slot not found is one of (computed by the gate from allowed sources + lookup_trace, 6.3):
 *      ├─ every permitted source reported absent ► status "null" (5.1). Required → unmet
 *      ├─ hook threw, or a no_place report ─► route definition_repair (4.5c)
 *      ├─ user_answer permitted, user has not said "none" ► route ask_user (gate.unknown_fields)
 *      ├─ a measurement still open ─────► route system_lookup     (4.5b, user not asked)
 *      └─ anything else left open ──────► route definition_repair (a source that cannot report)
 *      prior_state never settles: a value there is a candidate carried on the question (5.2)
 *      Decision, first match wins:
 *      ├─ [any unmet, incl. required NULL] ─────────────► "hold"   (a finished check that prohibits — 4.5)
 *      ├─ [route definition_repair, or provider condition not comparable] ► "definition_repair"
 *      ├─ [route system_lookup, lookup under ceiling] ──► "system_lookup"
 *      ├─ [unknown 0 AND unverified 0, payload invalid] ► "hold"   (kind: payload_invalid)
 *      ├─ [anything to ask, ask under ceiling] ─────────► "ask_user"
 *      ├─ [what is left is past its ceiling] ───────────► "exhausted"
 *      └─ [otherwise] ──────────────────────────────────► "execute" ─► executeIfReady ─► record "executed"
 *      NOTE: executeIfReady sends call_arguments verbatim. It never rebuilds the payload.
 *
 * Feedback: only executed records become the baseline for prior_state on the next run.
 * Exception: a throw at any step is caught by runPreflight's backstop as "definition_repair".
 *
 * hold means only what 4.5 means: a check that finished and prohibits. Gaps are definition_repair.
 *
 * POLICY (do NOT store): the raw instruction; a deferred record's deferred_input is the one exception.
 *   BREAKS: stored with every record, every ambiguous utterance accumulates in plaintext.
 * ============================================================================
 */
