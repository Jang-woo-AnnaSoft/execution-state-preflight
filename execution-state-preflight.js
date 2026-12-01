/**
 * ============================================================================
 * [Execution State Preflight Architecture] — a verification library that runs
 * before an MCP Tool call.
 *
 * Premise: Tool selection accuracy never reaches 100%.
 * This library does not improve selection. It keeps a wrong one out of execution.
 *
 * Three checks run in order, and each one writes a verdict rather than executing or blocking:
 *   intent gate (Step 1-a)  — was the action settled at all, in the user's own words
 *   tool gate   (Step 1-c)  — is this action really this tool
 *   value gate  (Step 5-6)  — are all slots and checklist items settled
 * Deterministic here: lookupField, which walks five sources and never generates a value; the
 * location check on C2, which settles the act only from words the user typed (4.1); the tool
 * gate's lookup in the record of what the user calls a tool, when that record names C2 (4.1.1);
 * and the value gate's count. The tool gate's other half — judging the act against the tool's
 * description when no record names it — is prose: mitigation, not verification, and it belongs
 * on the principle side. The Background, decision path, and principles are in the [APPENDIX].
 *
 * ASSUMPTION: one call is one execution unit (spec 1.1). What is gated is a state change left
 * outside, not a call, but this library runs once per tool call and cannot see state changes.
 * A call that makes more than one state change must be split into units by the adopting system
 * before it reaches this gate; several calls that make one state change are the adopting system's
 * to group. Neither is detected here.
 *
 * Apply it only to irreversible actions, and take only the parts that fit.
 * What has to be code is `lookupField`, the C2 location check, and the shape of the record. The C2
 * check is where spec 1.1 lands — no execution unit can be added to the ones the user set — so
 * moving it into the prompt hands that boundary back to the model. The tool gate's judgment half
 * is often better placed in the prompt. Asking the user is handled by built-in functionality in
 * most agent frameworks now. Much of the rest exists to make the structure explicit.
 * ============================================================================
 */

// 1. Data structures

/**
 * @typedef {Object} InstructionSegment
 * @property {string} text
 * @property {"user"|"untrusted"} trust
 *   // CALLER CONTRACT (spec 5.2): "user" only for text the user typed in this message. When labeling,
 *   //   exclude pasted, forwarded or quoted text and attachments from "user"; keep them in the input as
 *   //   "untrusted" segments, so a value inside them is asked about, not settled. The caller sets the
 *   //   labels when the message arrives, before the model sees it; the model never sets them.
 *   // The gate trusts the label and cannot check it. A carried segment labeled "user" settles its values
 *   //   as instruction (tests/library/crosscheck, case T01). If the input path loses the distinction,
 *   //   so does the label.
 * @property {string} [origin]           // Where an untrusted segment came from (e.g. "gmail:msg_881", "pasted",
 *                                       //   "attachment:invoice.pdf"). For records and questions.
 *
 * @typedef {Object} PreSetEntry
 * @property {*} value
 * @property {"user"|"untrusted"} trust  // "user" = a value settled through a decision path.
 *                                       //   Values inferred from conversation text do not belong here.
 * @property {string} [origin]           // Origin of the value. For records and questions.
 *   // preSetData[fieldName] = PreSetEntry.
 *   // POLICY: what counts as a "decision" is up to the adopting system. The library only checks shape.
 *
 * @typedef {Object} FieldRecord
 * @property {string} name
 * @property {*} value
 * @property {"known"|"unknown"|"null"} status
 *   // "null" (a string, never JS null): every permitted source reported nothing and no route remains
 *   //   (5.1). Written by the gate from lookup_trace, never accepted from a hook. Not counted as unknown;
 *   //   a required slot that is "null" is unmet (6.3), and a "null" value is never sent to the tool.
 * @property {"instruction"|"pre_set_data"|"measured_data"|"user_answer"|null} source
 *   // prior_state never appears: inheritance alone does not settle a slot (5.2).
 * @property {"instruction"|"pre_set_data"|"measured_data"|"user_answer"|null} [origin_source]
 *   // The first source. prior_state can never appear here (it inherits).
 * @property {boolean} [pending_at_trigger]
 *   // Marks "unknown is correct now, will be settled at trigger time". Only applyFieldPolicy sets it.
 *   // It excuses a field only at the at_instruction gate. At at_trigger, unknown is unmet without exception.
 *   // NOTE: no staleness slot. prior_state never settles a slot (5.2); see Source 5 in lookupField.
 * @property {boolean} [lookup_failed]  // The instruction or measurement hook threw. Set by lookupField only.
 *                                       //   See [LOOKUP HOOK FAILURE]
 * @property {string} [_diag_note]      // Hook exception text. Logs only — never copied into note
 * @property {string} [note]
 * @property {string} resolved_at
 * @property {string[]} allowed_sources // Which of the five 5.2 sources this slot may consult (getAllowedSources)
 * @property {{source: string, result: "found"|"absent"|"no_place"|"no_report"|"cannot_answer"|"rejected"|"failed"|"candidate"|"superseded"}[]} lookup_trace
 *   // Every source the gate consulted for this slot, in order, and what came back (5.2: a source
 *   //   that was checked stays on the record). A source not in allowed_sources is not consulted and
 *   //   not listed; the chain stops at the first "found", so later sources are not listed either.
 *   //   absent         the hook checked and reports the value is not there ({ none: "absent" }) — a
 *   //                  report of nothing (5.2, 6.2). Recorded; does not settle the slot or end the chain
 *   //   no_place       the hook reports there is no place to check ({ none: "no_place" }) — a gap in
 *   //                  the declaration (5.1, 4.5c)
 *   //   no_report      nothing came back — NOT a report of nothing. The source was not checked (5.2).
 *   //                  Also what an absent key in the user's answers / preSetData / a prior record gives; see
 *   //                  [REPORTING NOTHING]
 *   //   cannot_answer  the source said it could not answer (measured_data valid:false). Not a
 *   //                  confirmation of "nothing" either (5.1)
 *   //   rejected       something came back and the gate refused it (untrusted segment, span that does
 *   //                  not state the value, pre-set entry without trust "user")
 *   //   failed         the hook threw (lookup_failed)
 *   //   candidate      prior_state held a value. Not a confirmation: the slot stays unknown and the
 *   //                  value waits on the user (prior_candidate, 5.2)
 *   //   superseded     user_answer held a value the user approved, and the user's later words give the
 *   //                  field a value: the approval no longer counts and the search goes on ([SAID AFTER])
 *   //   Written by the gate, never by a hook: resolveField re-attaches it after applyFieldPolicy.
 * @property {{status: "checked"|"rejected"|"unverified", source: string|null, note?: string}} [format_check]
 *   // The value's format check, written by the gate (resolveField). Absent when no schema is declared
 *   //   or the value never reached the check. Gathered into the record's value_checks.
 * @property {{item: string|null, status: "checked"|"rejected", source: "instruction", note: string}[]} [limit_checks]
 *   // Limit-wording checks on a value read from the user's words ([LIMIT WORDING]). Written by the gate.
 * @property {(string|null)[]} [source_rule_ids] // The value_source conditions that narrowed allowed_sources
 * @property {boolean} [optional]      // An optional argument the user gave a value for that did not settle:
 *                                       //   a slot of this run all the same ([SAID OPTIONAL])
 * @property {boolean} [derived]       // The value was computed from the span plus other inputs, not stated
 * @property {Object[]} [derived_from]  // Every other input a derived value rests on, as the gate verified it:
 *   //   { source: "instruction", segment_index, span, text } | { source: "measured_data", name, value }
 * @property {{value: *, origin_source: string|null, action_key: string|null}} [prior_candidate]
 *   // Present on an unknown slot whose prior_state held a value. Shown with the question; confirmed only
 *   //   by coming back as user_answer.
 * @property {"ask_user"|"system_lookup"|"definition_repair"|null} route
 *   // 4.5 route for an UNKNOWN slot, recorded on the slot (6.3). null on known slots.
 *   //   Computed by routeFor from allowed_sources and lookup_trace, never chosen by a model or a hook:
 *   //   a hook that threw or a no_place report → definition_repair (4.5c); user_answer permitted and the
 *   //   user has not said "none" → ask_user (4.5a); a measurement still open → system_lookup (4.5b);
 *   //   anything else left open → definition_repair.
 *
 * @typedef {Object} UserChecklistItem
 * @property {string} id           // Required. The key that reattaches an ask_user answer — without it, hold.
 * @property {string} description
 * @property {"verified"|"unverified"} status
 * @property {"measured_data"|"user_answer"|null} [source]
 * @property {string} [verified_at]
 * @property {string} [note]
 *
 * @typedef {Object} GateResult
 * @property {"value_gate"|"tool_undetermined"|"tool_undetermined_exhausted"
 *           |"intent_undetermined"|"intent_undetermined_exhausted"
 *           |"schema_unsupported"|"branch_unresolved"|"branch_conflict"|"payload_invalid"
 *           |"action_key_failed"|"tool_definition_unread"|"lookup_failed"|"system_lookup"|"definition_repair"|"unmet"|"exhausted"} [kind]
 *   // Omitted means value_gate (the original shape).
 *   // intent_undetermined*: C1/C2 could not be settled. Carries user_message, never unknown_fields
 *   //   (requiredFields is not even read yet at that point).
 *   // schema_unsupported: the slot list could not be materialized. hold.
 *   // branch_unresolved / branch_conflict: grounded state selects no branch / more than one.
 *   //   Carries user_message + branch_options, never unknown_fields (no slot list exists yet).
 *   // payload_invalid: every slot settled, complete object still fails inputSchema. hold.
 *   // action_key_failed: buildActionKey threw. definition_repair, no lineage, lands under UNKEYED_RECORD_KEY.
 *   // tool_definition_unread: readToolDefinition threw, returned nothing, or another tool's. definition_repair.
 * @property {{name: string, note: string|null}[]} [unknown_fields]        // Absent on tool_undetermined / branch_* / schema_unsupported
 * @property {string[][]} [branch_options]   // branch_* only. The alternative required sets, for rendering
 * @property {string} [payload_violation]    // payload_invalid only. Reason text from validatePayload
 * @property {{id: string, description: string, note: string|null}[]} [unverified_checklist]
 * @property {string} [user_message]    // tool_undetermined / intent_undetermined*. Shown verbatim.
 * @property {string} [intent_fingerprint]       // intent_undetermined* only. Digest of the trusted instruction
 *   // text. Equal to the next call's = the user did not restate.
 * @property {number|null} [next_intent_attempt] // Send back as input.intent_attempt. null = do not re-enter.
 * @property {number|null} [next_tool_attempt]   // Same, as input.tool_attempt. Tool gate only.
 * @property {Object} [_diag]           // Logs only. Never expose (candidate_tool, hook exception text).
 *
 * @typedef {Object} UserActionNameEntry
 * @property {string} tool              // The system's name for the tool (C3) that this user's name points to.
 * @property {"user"} trust             // Only a correspondence the user settled, with consent (4.1.1, 6.2).
 * @property {string} [origin]          // Where it was settled. For records and questions.
 *   // input.user_action_name["<what the user calls it>"] = UserActionNameEntry.
 *   // The record of what the user calls a tool (spec 4.1.1). The user may call a tool by a name other
 *   //   than the system's. NOT pre-set settings: it confirms no slot and is never a source for C2. It is
 *   //   read only by the tool gate (Step 1-c), as reference for matching C2 against C3.
 *   // BREAKS: read it as C2 when the utterance names no action — as fixedPreSet.c2_user_action_name was —
 *   //   and something the user did not say this time is recorded as said (4.1.1). It also makes gate 1
 *   //   compare the tool against itself: C2 and the match would come from the same record.
 *   // fixedPreSet is no longer accepted. Passing it is refused at Step 0 (definition_repair), not ignored:
 *   //   a caller that relied on the fallback would otherwise see its requests start asking with no trace.
 *
 * @typedef {Object} ExecutionState
 * @property {string|null} action_key   // Baseline lineage key. null if it failed before fixed was settled.
 * @property {"at_instruction"|"at_trigger"|null} phase
 *   // Records from both moments accumulate under the same action_key. This is the key that separates them.
 * @property {Object|null} fixed        // C1(When/Case) / C2(User Action Name) / C3(Tool Name)
 *   // Plus c2_source: "instruction"|null, c2_located_at: { segment_index, span } | null (where in the
 *   //   user's words the gate found C2), and c3_match: { approved, reason, matched_by }.
 *   //   matched_by: "record" (user_action_name decided it, no hook call) | "judgment" (the hook decided).
 *   // c3_match is the Tool judgment as decided on this run. Not inherited — fixed is rebuilt every run.
 * @property {FieldRecord[]|null} fields  // The materialized SLOTS — what blocks execution.
 *   // null if no decision was made — distinct from [] ("computed, came out empty")
 *   // Each FieldRecord carries allowed_sources: which of the five 5.2 sources were permitted for
 *   // that slot. The route for an unknown follows from it (4.5), and it is on known records too.
 * @property {FieldRecord[]|null} [extra_fields]
 *   // Looked up through the same chain but outside the slot set: optional arguments, and values that
 *   // grounded a branch. Never counted by the gate; eligible for call_arguments when known. On the
 *   // record since 1.35. An optional argument the user gave a value for that did not settle is not
 *   // here: it is in fields, with optional: true ([SAID OPTIONAL]).
 * @property {Object|null} [call_arguments]
 *   // The object executeIfReady would send, assembled from settled (known) values only. null on the
 *   //   early returns and on deferred, where no slot set was judged. On the value gate it is assembled
 *   //   whatever the decision — a hold or an ask still carries the partial object for the record.
 *   //   What stops it being sent is the decision: executeIfReady sends it only on "execute".
 * @property {string} advisory_notes    // Provider description — recorded only, not part of the gate
 * @property {UserChecklistItem[]} user_checklist
 * @property {Object[]|null} [provider_checklist]
 *   // The provider's declared conditions, each with its label and the route it took. The gated half
 *   // of the provider checklist; advisory_notes is the half that is only recorded.
 *   // Statuses: checked | unmet | unverified | pending_on_slot | disclosure_required.
 *   // There is no "verified" here — see [PROVIDER CONDITIONS].
 * @property {number|null} unknown_count  // Over fields (slots) only. extra_fields are never counted.
 *   // null if no decision was made — distinct from 0 (all known)
 * @property {number|null} unverified_checklist_count
 * @property {number|null} unverified_provider_count
 *   // Provider conditions not compared. pending_on_slot and disclosure_required are not counted.
 * @property {Object[]|null} [value_checks]
 *   // One entry per check on a value (3.3.1): { id, kind: "format"|"limit_wording"|"payload", slot,
 *   //   status, source, note }. Statuses: checked | rejected | unverified | pending_on_slot | unmet
 *   //   (payload only). Only unverified is counted; it routes to definition_repair.
 * @property {number|null} [unverified_value_check_count]
 * @property {string|null} [checklist_digest]   // 6.1: the version of the whole checklist this verdict used
 * @property {Object|null} [checklist_changed]  // At the trigger: { at_instruction, now, approvals_voided }
 * @property {GateResult|null} gate     // The authoritative decision. Consumers read this, not reason.
 * @property {"execute"|"ask_user"|"system_lookup"|"definition_repair"|"exhausted"|"hold"|"deferred"|"executed"|"failed"|"not_executed"} execution_decision
 *   // executed, failed and not_executed are the executing side's (actor "executor"), never the gate's.
 *   // deferred: the normal wait for non-immediate work (distinct from hold). Only "executed" counts as baseline.
 *   // On the value gate, hold means what 4.5 means by it: the check FINISHED and its result prohibits
 *   //   (unmet, payload_invalid). system_lookup and definition_repair are routes still open (4.5b, 4.5c)
 *   //   and are not hold — 4.5: "a finished check" and "a missing check" merged lose where the work goes.
 *   // exhausted: the remaining blanks are on routes that reached their ceiling — intent/tool asks, or
 *   //   the value gate's ask_user / system_lookup (createPreflight limits). Finished, not prohibited.
 *   // The early returns (config defect, action_key, schema_unsupported, backstop) are definition_repair.
 * @property {Object} [deferred_input]  // Present only on deferred records — the input for re-running at trigger time
 * @property {string} reason            // A derived rendering. gate is authoritative.
 * @property {string} timestamp
 */


// 1-1. Library defenses — "hooks must not throw" is a contract, not a guarantee.
const WHEN_CASES = ["immediate", "scheduled", "conditional", "recurring"];
// The five sources of 5.2, in search order. Not a trust ranking.
const SOURCES = ["user_answer", "instruction", "pre_set_data", "measured_data", "prior_state"];

// A declared allowed set, normalized. Absent or malformed means all five — so an adopter who
//   declares nothing gets the behavior this library had before the field existed.
//   BREAKS: default to the empty set and every slot dies closed with no route and no blank.
function allowedSourceSet(declared) {
  if (!Array.isArray(declared)) return new Set(SOURCES);
  const kept = declared.filter(x => SOURCES.includes(x));
  return kept.length ? new Set(kept) : new Set(SOURCES);
}
const UNKEYED_RECORD_KEY = "__preflight_unkeyed__";   // Storage key for records with no action_key
// Retention for this bucket is NOT the same as for keyed buckets. See [UNKEYED BUCKET POLICY] in recordExecutionState.

// User-facing text. Does not include the candidate Tool name.
// BREAKS: naming it turns the question into approval — users pick what they are shown.
// POLICY: with few Tools you may present a list. No default selection, no "recommended" marker.
// The ask is for the act, not the Tool.
//   BREAKS: "which tool" asks for a name the user need not know, and their answer cannot drive reselection.
const MSG_TOOL_UNDETERMINED =
  "I could not tell which action this maps to. Please describe what you want done, in your own words.";
const MSG_TOOL_EXHAUSTED =
  "I still could not match this to an action I can perform. Let us sort it out in conversation.";

// Re-ask ceilings. Two asks, then leave the gate and settle it in conversation.
// Counted separately: intent is recovered by restating, a Tool by reselecting upstream.
//   Shared, a Tool reselection would spend the intent budget.
// NOTE: the value_gate ceiling remains the adopting system's — see [Re-ask ceiling] in APPENDIX.
const INTENT_ATTEMPT_LIMIT = 2;
const TOOL_ATTEMPT_LIMIT = 2;
// Default ceilings for the value gate's two retriable routes. Overridable per preflight (createPreflight
//   limits: { ask, lookup }), since 4.5 leaves the value to the adopting system. Three asks: a value, a
//   condition and a confirmation are often asked in turn, and two ended runs the user was still answering.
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
  both: "I could not tell what you want done, or when. Please say it again.",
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
// NOTE: identity only — "same utterance", never "same meaning". A different digest is not evidence of
//   a new request (rule 2).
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

// 6.1: which wording a verdict was made under. One normalization for every rule: Unicode form and
//   runs of whitespace are not a different rule; case, punctuation and every word are. Stricter than
//   intentFingerprint on purpose — "$1,000" and "$1000" may say the same thing, but whether they do is
//   the declarer's call, not this function's.
// NOTE: identity, not integrity. Two 32-bit hashes, enough to tell versions apart; not a signature.
//   Whether a stored record was altered is the storage adapter's concern (8.2).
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

// The version of one checklist item: its label, its wording and its comparison form. A changed form
//   is a changed rule, even when the sentence is the same.
function itemRuleHash(item, wording) {
  return ruleHash(`${item?.label ?? ""}\u0000${wording ?? ""}\u0000${stableJson(item?.compare ?? null)}`);
}

// A labelled line (4.2.1) is a line of the description that starts with a bracketed word. Matching, not
//   interpretation: the bracketed word is passed on as the label, and normalizeProviderLabel routes a
//   word it does not know to definition_repair. So "[Requried]" is not dropped as prose — a typo in a
//   declaration does not delete the condition.
//   What may stand before the bracket is how a description is laid out, not part of the rule: a list
//   marker ("- ", "* ", "+ ", "• ", "1. ", "2) ") and emphasis marks around the label or the line
//   ("**[Required]** …", "**[Required] …**"). Read as prose — as they were — a provider who wrote the
//   lines as a list had every condition dropped without a trace, and shown to the model as well.
//   A label with nothing after it is a line too, with no words: it cannot be put into a form, so it is
//   held for definition repair rather than dropped.
//   A task-list box after a list marker ("- [ ] …", "- [x] …") is not a label.
//   The same holds for the other ways a description's layout or its editor can dress the line (1.37):
//   a quote or heading mark before it ("> [Required] …", "### [Required] …"), brackets a Markdown
//   editor escaped ("\\[Required\\] …"), full-width brackets from an East Asian input method
//   ("［Required］ …", "【Required】 …"), and characters that cannot be seen (zero-width space, joiners,
//   a byte-order mark) anywhere in the line. Each of these was read as prose, and a [Required] line
//   that did not hold let the tool run.
//   What is still prose: a label after other words on the line ("Conditions: [Required] …": the line
//   that explains the labels has that shape), round brackets, and HTML. A label starts its line.
//   NOTE: a prose line that happens to start with brackets ("[Beta] …") is read as a label too, and held
//     for definition repair. That is the fail-closed reading, and the provider can reword it.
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
const isLabelLine = line => readLabelLine(line) !== null;
function labelledLines(description) {
  return String(description ?? "").split("\n").map(readLabelLine).filter(Boolean);
}

// [CHECKLIST DOCUMENTS] The provider's conditions, kept apart from the tool's description (4.2.1): the
//   description is what the model reads to choose and call a tool, the documents are what the gate reads
//   to rule on it. A definition may carry checklist: [{ document, text }], every document the adopting
//   system keeps (its file name, and its text). Which lines apply to a tool is the specification's rule,
//   so it is read here, not by each adopter: a document named after the tool (schedule_pickup.md) applies
//   whole; any other (company.md, a team's) applies by its lines before its first heading, and by the
//   lines under a heading that is the tool's name. All of them apply; none overrides another.
//   A heading is a line of #s and words that is not itself a labelled line.
const documentBase = name => String(name ?? "").replace(/^.*[\\/]/, "").replace(/\.md$/i, "");
function checklistLines(toolName, documents) {
  const out = [];
  for (const d of Array.isArray(documents) ? documents : []) {
    const whole = documentBase(d?.document) === toolName;
    let under = null;
    for (const line of String(d?.text ?? "").split("\n")) {
      const l = readLabelLine(line);
      if (!l) {
        const m = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
        if (m) under = m[1].trim();
        continue;
      }
      if (whole || under === null || under === toolName) out.push({ ...l, document: String(d.document) });
    }
  }
  return out;
}

// The tools as the agent's model is given them: the provider's labelled lines taken out of each
//   description. Those lines are the gate's to read, from the full definition (readToolDefinition). A
//   model that sees them judges them: with a real model, it held back the call over a [Required] line
//   only the system can check, and asked the user for a fact the user's word cannot settle, so the gate
//   never ran. The same matcher as labelledLines, so what the gate reads as a line is exactly what the
//   model is not shown. The name, the prose and the input schema are passed on unchanged.
//   NOTE: the gate cannot see what the adopting system shows its model. Passing the list through here
//     is the adopter's to do (8.2), for a tool on someone else's server as for its own.
function toolsForModel(tools) {
  return (tools ?? []).map(t => ({
    ...t,
    description: String(t?.description ?? "").split("\n").filter(l => !isLabelLine(l)).join("\n").trim(),
  }));
}

// [PRIOR EXECUTION] Where a later run finds the last execution to carry values over from (prior_state,
//   5.2). The gate never looks the record up itself: the caller hands priorExecutionState in. These two
//   functions are for the caller: one keeps an executed record where the next can find it, the other
//   finds it. Per user and tool, under a key of its own, since each unit has its own action_key.
//   keepForPrior keeps only a record that says it executed; loadPrior gives the latest of them, or
//   { none: "absent" } when there is none (the caller looked: nothing executed, D3), or null when the
//   storage cannot load (no report).
const PRIOR_KEY = (userId, tool) => `__prior__:${userId ?? ""}:${tool ?? ""}`;
async function keepForPrior(storage, record, { userId } = {}) {
  if (!storage || typeof storage.persist !== "function") return null;
  if (record?.execution_decision !== "executed") return null;
  const tool = record?.tool_call?.name ?? record?.fixed?.c3_provider_action_name ?? null;
  if (!tool) return null;
  await storage.persist(PRIOR_KEY(userId, tool), record);
  return PRIOR_KEY(userId, tool);
}
//   It reads the key's records with list when the storage has it, and otherwise load (the latest that
//   executed, by the storage contract).
async function loadPrior(storage, { userId, tool } = {}) {
  if (!storage || !tool) return null;
  const key = PRIOR_KEY(userId, tool);
  //   A storage that throws, or a list that is not a list, did not report: null, never "none". Read as
  //   "nothing executed", a storage that was down made every permitted source look checked (5.2: no
  //   report is not a report of nothing).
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

// [STOP FACTS] Why a record does not execute, as facts for the user's side to put into words. Read
//   from the record alone, along the same branch as its decision: a hold reports what prohibits it and
//   not the routes still open beside it, since none of them can turn it met (4.5). No ids or hashes:
//   each item names a condition by its words, a field by its name. The words for the user are not
//   written here; the model writes them, from these items only.
//   { decision, items: [{ why, condition?, set_by?, field?, found?, names? }] }. items is empty for a
//   record that executes, asks, or already ran: there is nothing to report as a stop.
//   why: not_allowed       a condition was checked against settled values, and prohibits this
//        call_not_valid    every value settled, and the call is still not one the tool accepts
//        cannot_be_checked a condition, or a check on a value, could not be put to a comparison
//        no_source         a value nothing is declared to give, or a lookup that broke
//        waiting_on_system values only the system can give, not read yet
//        asked_enough      the route reached its ceiling: asked, or looked up, as often as allowed
//        later             the work is for later, not now
//        cannot_proceed    any other hold, named by its kind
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

// 2. Settling C1/C2/C3
// CONTRACT: returns { fixed, issues }. A hook failure never throws — the slot becomes an issue.
//   BREAKS: return a bare `fixed` and every ambiguous utterance lands on the backstop — gate: null, no way back.
// NOTE: an unsettled slot is null, never coerced to a WHEN_CASE or placeholder. Asking is not defaulting —
//   that distinction is what keeps the "no fallback to immediate" rule intact.
function usableActionName(v) {
  return typeof v === "string" && v.trim() !== "";
}

// One folding for every comparison of an action name: case, width and punctuation do not make a
//   different name. The same folding spanSupportsValue's default applies to values.
function foldActionText(v) {
  return String(v).normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
}

// The C2 location check (4.1, 5.2). The three facts a value from the instruction must show: the segment
//   is the user's, the span is a real range in it, and the text there says the name. The hook claims
//   where; the gate checks that the words are there.
// Returns { ok: true, value, located_at } or { ok: false, why }.
// NOTE: this proves the words are in the user's segment. It does not prove they ask for this act —
//   see [LIMIT] in resolveFixedChecklist.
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
  //   crash, and it is recorded as unresolved — the code C2 uses for the same fact. Same route either
  //   way (the intent gate asks), but the record must not say the classifier broke when it said "I
  //   cannot tell" (5.2: a report of nothing is not a failure to report).
  //   BREAKS: fold null into hook_error — as this did, because throwing was the only way to say it —
  //     and a correct "undecidable" reads as a broken hook in every audit.
  if (!c1Failed && c1 === null) {
    issues.push({ slot: "c1_when_case", code: "unresolved", detail: "classifier reported the instruction does not settle it" });
  } else if (!c1Failed && !WHEN_CASES.includes(c1)) {
    // C1 enum check. Moved here from runPreflightInner so that "threw" and "returned garbage" share one path.
    issues.push({ slot: "c1_when_case", code: "out_of_enum", detail: JSON.stringify(c1) });
  }
  const c1Ok = !issues.some(i => i.slot === "c1_when_case");

  // C2: what the user calls this act, from the user's words in THIS request only (4.1). One source, and
  //   no fallback. The record of what the user calls a tool (input.user_action_name, 4.1.1) is not a
  //   source: it is read by the tool gate, never here. Pre-set settings and measurements are not sources.
  //   The hook returns a located claim — { value, segment_index, span } — and the gate checks it
  //   (checkC2Claim), as it checks a value from the instruction.
  //   Three outcomes besides a settled C2, all routed the same way (the intent gate asks):
  //     hook_error  the hook threw
  //     unresolved  the hook reported the user's words name no act ({ none: "absent" }), or reported nothing
  //     rejected    a claim came back and the gate refused it: no location, not the user's segment, a span
  //                 that is not there, or text at the span that is not the name
  //   BREAKS: fold rejected into unresolved and an extractor that misplaces a clear name is recorded as a
  //     user who did not say what they wanted — a defect on the implementation side attributed to the
  //     user (7.1). The route is the same on purpose: the user restates, and the ceiling still counts.
  // NOTE: length caps and whole-input echoes remain the hook's post-processing job. An echo of the user's
  //   whole segment is located and non-empty, so it passes, and flows into action_key.
  // [LIMIT] The location check proves the words are in the user's segment. It does not prove they ask
  //   for this act. "If it's full, don't cancel" contains "cancel", correctly located. This is where spec
  //   1.1 lands — an execution unit the user did not state is not attempted, and no unit can be
  //   added to the ones the user set — and the role of the words is not judged by code (8.1). It is the
  //   same hole as spanSupportsValue's identity comparison for values (a limit is not a value).
  //   BREAKS: an extractor that picks a word the user used in another role ("cancel" from "don't
  //     cancel") settles C2, keys the record under it, and gate 1 compares the tool against it.
  //   POLICY: because code cannot hold this, the adopting system must give it to the model as a
  //     principle read at EVERY gated execution — put into the context of each call that reaches this
  //     gate, not written once into a system prompt where it dilutes and nobody can confirm it was
  //     dropped (spec 6.1). The principle (spec 6.2, 1.1):
  //       - Decide on the tool only after taking in when the user said to do it and what they called it.
  //       - An alternative to a blocked or failed execution is a new execution unit. If it is not
  //         among the execution units the user stated, do not attempt it; bring the block back instead.
  //     A violation of this principle is not detected by the record. It is mitigation, not verification.
  let c2HookError = null;
  const claim = await safeHook(h.extractUserActionName, [instruction],
    e => { c2HookError = e?.message ?? String(e); return undefined; });
  let c2 = null;
  let c2_source = null;
  let c2_located_at = null;
  if (c2HookError !== null) {
    // The hook failed — it did not report that the user's words name no act. Same route as unresolved;
    //   the record must say which happened (the first said run: a refused model call on "Set up a time
    //   to hand over LST-2291" was recorded as an empty instruction). Mirror of C1.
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
      // Consumed by buildActionKey and confirmToolNameMatchesIntent. Recorded either way.
      //   c2_source is "instruction" or null: there is no other source for C2.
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
  const c1 = issues.some(i => i.slot === "c1_when_case");
  const c2 = issues.some(i => i.slot === "c2_user_action_name");
  if (c1 && c2) return MSG_INTENT_UNDETERMINED.both;
  return c1 ? MSG_INTENT_UNDETERMINED.c1_when_case : MSG_INTENT_UNDETERMINED.c2_user_action_name;
}

// [REQUIRED-OP] Returns one of WHEN_CASES, or null when the instruction does not settle it.
//   null is a report ("I cannot tell") and is recorded as unresolved; a throw is a broken hook and is
//   recorded as hook_error. Both go to the intent gate, which asks.
// BREAKS: falling back to immediate when undecidable causes irreversible execution.
function classifyWhenCase(instruction) {
  throw new Error("not implemented");
}

// [REQUIRED-OP] Locate what the user calls this Action, in the user's own words (4.1).
// CONTRACT: return a located claim, never a bare name:
//     { value: "<the exact words>", segment_index: <int>, span: [start, end] }   half-open, into that
//                                                                                 segment's text
//     { none: "absent" }    the user's words name no act (a report, recorded as unresolved)
//     undefined             no report (unresolved)
//   The segment must be trust "user". The gate checks the segment, the span and the text (checkC2Claim);
//   anything that fails is rejected — a bare string included. c2 → action_key → the prior_state lookup key.
//   BREAKS: pre-check the span in the hook and return undefined when it fails, and the record says the
//     user named no act where the hook actually misplaced one (unresolved instead of rejected).
// NOTE: block excessive length and whole-input echoes in post-processing.
function extractUserActionName(instruction) {
  throw new Error("not implemented");
}

// [REQUIRED-SAFETY] Match c2 against c3. Tool existence, availability, call permission, and schema freshness also belong here.
// CONTRACT: do not throw. Return { approved, reason }. Silence is not approval.
// CONTRACT: judge C3 against what C2 asks for, not how it is spelled. The user names the act in their own
//   vocabulary and need not know the C3 name; string similarity fails them. C2 is settled on arrival —
//   Step 1-a returns above Step 1-0.
//   BREAKS: derive C2 from the Tool and the check is circular — the Tool against itself.
// NOTE: this hook is the judgment half of the tool gate. It is called only when the record of what the
//   user calls a tool (input.user_action_name, 4.1.1) says nothing about this C2. When the record names
//   this C2, the gate decides from it without calling the hook (matchFromUserActionName), and
//   c3_match.matched_by says which half decided.
// POLICY (learned mapping): a C2→C3 correspondence settled in conversation ("for this user, 'send' means
//   transfer_funds") is recorded, with the user's consent, in user_action_name (4.1.1, 6.2). The
//   judgment becomes a lookup, and repeat requests clear this gate on the first attempt instead of the third.
function confirmToolNameMatchesIntent(userActionName, mcpTool) {
  throw new Error("not implemented");
}

// The tool gate's deterministic half (4.1.1). The record of what the user calls a tool is reference for
//   matching: when it names this C2, it decides; when it does not, the hook judges.
// Returns { result: { approved, reason, matched_by: "record" } | null, note: string|null }.
//   result null → the record says nothing about this C2; the hook decides.
//   An entry without the { tool, trust: "user" } wrapper is not consulted, and neither is a name the
//   record points to two different tools — note says why, so a defect in the record stays visible.
// NOTE: it decides "this name is this tool", not "these words ask for this act" ([LIMIT] in
//   resolveFixedChecklist). A word the user used in another role, correctly located, is approved here
//   as deterministically as the right one.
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

// 3. Provider Checklist — enforceable (inputSchema.required) vs advisory (description)
//    POLICY: annotations are server self-reported, so they stay out of the gate. Including them is the adopting system's call.
// POLICY (provider-declared conditions): moving the rules now written in description into the gate carries
//   validateFieldSchema's directional constraint — a provider declaration may block, never open. Satisfying
//   one is not grounds for known or verified.
//   Choose how it blocks: answerable by the user → unknown in the value gate. Not answerable
//   ("insufficient balance") → hold; asking cannot resolve it and re-asking only repeats.
//   BREAKS: let it open and an upstream schema edit — an always-true condition — is a fail-open switch.
// NOTE: how mcpTool was obtained is outside this library — the caller hands it in, and whether the
//   schema was fetched, cached, or never arrived is not visible here.
//   What IS visible is the shape: a missing inputSchema and required: [] are not the same object.
//   The first is an incomplete tool; the second is a tool that declares it takes no arguments.
//   BREAKS: collapse both to [] and "we never got the schema" becomes indistinguishable from
//     "this tool takes no arguments" — and an empty checklist is an unconditional pass.
// [SUPERSEDED] The flat-schema helper. runPreflight reads materializeSlots instead.
//   BREAKS: an override here is ignored by the gate. createPreflight refuses that combination.
function getRequiredFields(mcpTool) {
  // Only required is gated. properties flows into ctx.fieldSchemas and is used for format validation.
  // NOTE: this schema is provider self-reported. An empty required means zero fields and unconditional pass.
  //   That is correct ONLY when the emptiness was declared. See the null return below.
  // POLICY: trusted provider lists, schema fingerprint pinning, and rug pull detection belong to the adopting system.
  //   Do not blanket-hold — tools with no arguments (list-style) legitimately exist.
  if (!mcpTool?.inputSchema) return null;   // undetermined, not zero fields. Never iterate this as a list.
  return mcpTool.inputSchema.required ?? [];
}

// ────────────────────────────────────────────────────────────────
// [SLOT MATERIALIZATION]
// Root `required` is not the slot list under JSON Schema 2020-12. The list is materialized from
// schema + what is already grounded. Supported shapes only; anything else holds.
//   root `required`                       → those fields
//   root `oneOf` of pure `required` forms → branch selected from grounded names
// ────────────────────────────────────────────────────────────────

// Constructs that change what is mandatory. Unsupported means hold, not ignore.
const UNSUPPORTED_SCHEMA_KEYWORDS = [
  "anyOf", "allOf", "if", "then", "else", "not", "$ref",
  "dependentRequired", "dependentSchemas", "patternProperties",
];

// Keywords that constrain nothing. Present in real schemas, so a branch carrying them is still usable.
const BRANCH_ANNOTATION_KEYWORDS = new Set(["title", "description", "$comment", "default", "examples"]);

// A branch is usable only if it constrains nothing but `required`. Annotations pass; anything that adds
//   a constraint (properties, additionalProperties, nested oneOf ...) holds, because materializeSlots
//   does not read it and validatePayload may be unwired.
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

// [REQUIRED-OP] Names the lookup chain may try. A superset of the slot list: branch selection needs
//   grounded values before the list exists, and optional arguments have to be recoverable.
// POLICY: cost lives here — one instruction/measurement lookup per candidate. Narrow the optional names freely;
//   never drop a name that can become required, and never widen it past what the schema declares.
//   A required slot left out is never looked up: it is unknown, routed to definition_repair (Step 3-1).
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

// [REQUIRED-SAFETY] The slot set that must be settled for this invocation.
// CONTRACT: do not throw.
//   { status: "resolved", required: string[], branch: number|null }
//   { status: "branch_unresolved", options: string[][] }                      ask
//   { status: "branch_conflict",   options: string[][], matched: number[] }   ask
//   { status: "unsupported", detail }                                         hold
// NOTE: groundedFieldNames carries only names that came back known from lookupField.
//   BREAKS: a model-proposed candidate in here decides which branch is mandatory.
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

// [REQUIRED-SAFETY] Slot resolved is not the same fact as schema valid. Wire a validator here (for
//   example AJV, 2020-12): the library has none, so the comparison engine is the adopter's choice.
// CONTRACT: null if the complete argument object satisfies inputSchema, a reason string if not,
//   { unverified: "<why>" } if it could not be checked. Do not throw (a throw is read as unverified).
// The default could not check, and says so. 6.3: a check that cannot be made stays unknown and goes to
//   definition repair — it is not a pass.
//   BREAKS: return null here, as this once did, and an unwired gate sends a payload nobody validated
//     while the record reads as though the whole object was checked.
function validatePayload(args, inputSchema, ctx) {
  if (inputSchema === undefined || inputSchema === null) return null;   // nothing declared to check against
  return { unverified: "validatePayload not wired: the argument object was not checked against inputSchema" };
}

// Spec 6.3 lists "read labels, expand them into slots, reflect them in the verdict" among the gate's
//   responsibilities. That is getProviderConditions (which reads the labelled lines by default) +
//   verifyProviderCondition, below. This hook is the OTHER half: the description's unlabelled prose,
//   which no one declared as a condition.
//   A labelled line is compared only in the form its declarer confirmed (4.2.1, 3.3). Until it has
//   one it is unverified, and routed by its label — never interpreted here.
//   BREAKS: compare the sentence itself and the description becomes an input the gate interprets, so a
//     reworded sentence upstream silently changes what is enforced.
//   NOTE: prose that stays here reaches the model as context and nothing more. A restricting condition
//     left in this string is enforced only if the model reads it, which is the arrangement this
//     specification exists to replace — so a condition that matters belongs in a declaration.
function getAdvisoryNotes(mcpTool) {
  // Natural language is not enforceable, so it stays out of the gate. Records and LLM context only.
  // POLICY: whether to enforce is the adopting system's call.
  return mcpTool.description ?? "";
}

// ────────────────────────────────────────────────────────────────
// [PROVIDER CONDITIONS] The gated half of the provider checklist (spec 4.2, 4.2.1).
//
// A condition must be counted and must never be sent. fields and extra_fields are both assembled
// into call_arguments at Step 6, so a condition cannot live there — it would reach the tool as an
// argument. This list is to conditions what user_checklist is to user items.
//
// INVARIANT: the provider loop writes only to its own array. It never touches fields, extra_fields,
//   call_arguments or user_checklist. That is what keeps direction one-way (5.1): a slot is promoted
//   by being CHECKED, never by being SATISFIED. A condition that holds removes a reason to block and
//   supplies no grounds to execute — those come from the execution units the user stated or
//   approved (3.3, Section 0).
//   BREAKS: let a checked condition settle a slot or satisfy a user item and one upstream edit —
//     a condition rewritten as always-true — becomes a fail-open switch for every call.
//
// Item shape (the adopting system owns the field names; these are what the gate reads):
//   { id, label: "Required"|"Verify"|"Notice", description, constrains: string[] }
// How the declaration arrives does not matter. Labels parsed out of a description and conditions
//   handed over as a structured field produce the same comparison; the declaration contract
//   (4.2.1, 3.3: trusted declarer; put into a comparable form and confirmed at declaration; only
//   that form compared at execution) attaches only to the former. A structured field arrives
//   already in that form, and three fixed label tokens leave nothing to translate.
const PROVIDER_LABELS = new Set(["required", "verify", "notice"]);

// [REQUIRED-SAFETY] The sources that can confirm a [Required] condition. 3.3: "confirmed only from
//   the declared SYSTEM source". Of the five sources in 5.2 exactly one is a system source:
//     measured_data  — system state read on the spot, and 5.2 requires the read to be a live measurement
//     user_answer    — the user's words
//     instruction    — the user's words, typed earlier. This is the vector 8.4 is about
//     pre_set_data   — the user's words, approved and stored earlier (5.2)
//     prior_state    — inherited, and 5.2 only counts it once the user confirms it, as user_answer
//   So four of the five are the user speaking at different times, and none of them satisfies a
//   provider condition. A whitelist, not a blacklist: a source added later is refused until someone
//   decides it is a system source.
//   BREAKS: allow instruction and "the CFO approved this on a call" clears a limit by being typed
//     into the request — the exact conflict 8.4 says the comparison must not move on.
const SYSTEM_SOURCES = new Set(["measured_data"]);

// Fixed tokens, so this is matching and not interpretation. Accepts "[Required]" and "required".
// An unrecognized label is NOT ignored: it routes to definition_repair.
//   BREAKS: treat an unknown label as "no condition" and a typo in a declaration silently deletes it,
//     which is the one failure this whole list exists to prevent.
function normalizeProviderLabel(label) {
  if (typeof label !== "string") return null;
  const t = label.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return PROVIDER_LABELS.has(t) ? t : null;
}

// Reads the labelled lines of the tool's description (4.2.1): one condition per line. 6.3 lists "read
//   labels, expand them into slots" among the gate's own responsibilities, so this is the default,
//   not an adopter's option.
//   What this default does not do is put a line into a comparable form. A line arrives with compare:
//   null, verifyProviderCondition has nothing to compare, and the line is unverified: [Required] to
//   definition_repair, [Verify] to the user (3.3: a condition not put into a confirmed form stays
//   unverified). Fail-closed — a declared condition is never silently absent.
//   An adopter that holds confirmed forms replaces this body and returns the same items with compare.
// NOTE: reached only after the tool determination gate, so the tool is settled here and an empty
//   list legitimately means "this tool declares no conditions" — unlike getRequiredFields, where a
//   missing schema and required: [] had to be told apart.
// NOTE: the id is the line's hash, so it survives reordering and changes when the wording does.
//   [CHECKLIST DOCUMENTS] The lines of the definition's checklist documents that apply to this tool come
//   after the description's, each with declared_in "checklist" and the document it came from. The id is
//   the line's hash either way, so a line moved from the description into a document keeps its id; the
//   same line in a second document is told apart by that document.
function getProviderConditions(mcpTool) {
  const tool = mcpTool?.name ?? "tool";
  const ids = new Set();
  const idOf = (line, document) => {
    const plain = `${tool}:${ruleHash(line)}`;
    const id = ids.has(plain) ? `${tool}:${ruleHash(`${document ?? ""} ${line}`)}` : plain;
    ids.add(id);
    return id;
  };
  const fromDescription = labelledLines(mcpTool?.description).map(l => ({
    id: idOf(`[${l.label}] ${l.text}`),
    label: l.label, description: l.text, constrains: [], compare: null, declared_in: "description",
  }));
  const fromDocuments = checklistLines(tool, mcpTool?.checklist).map(l => ({
    id: idOf(`[${l.label}] ${l.text}`, l.document),
    label: l.label, description: l.text, constrains: [], compare: null, declared_in: "checklist",
    document: l.document,
  }));
  return [...fromDescription, ...fromDocuments];
}

// [UNFIT MEASUREMENT] A form that names a measurement and a schema whose type the measured value can
//   never have ({"type": "string"} against true) is not a comparison of that measurement: the form was
//   written for another value. Its "unmet" says nothing about the line, so the line is unverified and
//   goes where its label sends what was not checked (3.3, 4.5): [Verify] to the user, [Required] to
//   definition_repair. With a real model, "The item is the listing the seller names" was put into
//   listing_owned_by_seller (true or false) against a pattern for listing ids, and a pickup the seller
//   asked for stopped as "the listing data wasn't a string". Only the schema's own top-level type is
//   read, so nothing here is a judgment: a value of the right type that fails is unmet as before.
//   BREAKS: leave it unmet and a kept translation that does not fit blocks every request, under a
//     reason nobody it is told to can act on.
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

// [VALUE SOURCE] A condition on WHO may give a slot's value (3.3: "who may give a value is marked
//   with a label"). The form is
//     compare: { kind: "value_source", slot: "<field>", measured_within_user_range?: true }
//   and the label decides the sources — the form names none, so it cannot widen them:
//     [Required]  the value is confirmed only from a system source (SYSTEM_SOURCES). It is not filled
//                 from the user's words or answers.
//     [Verify]    the value is the user's own (USER_SOURCES). A value the user did not give directly
//                 becomes the value only with the user's approval — which is the user giving it, as
//                 user_answer. With measured_within_user_range, a measurement also counts, and only
//                 inside a range the user set (3.3, the value settled at execution time).
//   The gate enforces this itself, at lookup: the slot consults only those sources. So the value is
//   never settled from anyone else, and the condition is checked from the gate's own record of where
//   the value came from. No hook is asked whether it holds.
//   BREAKS: check it after the lookup instead and an earlier source wins first — a contact the user
//     typed is found before the platform's, and the condition can only fail, never send the lookup on.
//   prior_state is among them: it never settles a slot, and its value is shown to the user, counting
//   only once approved, as user_answer (5.2) — the user giving it. Without it, a [Verify] slot never
//   offered the last pickup's place for "same place as last time".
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

// Every value_source condition, by slot. Two on one slot narrow each other (intersection): each is a
//   rule about who may give the value, and both must hold.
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

// [UNSAFE DEFAULT] Verifies nothing.
// CONTRACT: { status: "checked" | "unmet" | "unverified", source, note? }. Do not throw.
//   "checked" — compared against a declared source and it does not prohibit. Promotes nothing.
//   "unmet"   — compared, and it prohibits. A source is required, for the reason a known value needs
//               one: without it, "prohibited" is a claim rather than a finding.
//   "unverified" — not compared. Routed by label, not by guesswork: [Verify] to the user,
//               [Required] to definition_repair (4.5c).
// There is deliberately no "verified" status. A user item can end verified because the user is the
//   one who declared it; a provider condition is a reason not to execute and nothing more (3.3).
function verifyProviderCondition(condition, ctx) {
  return { status: "unverified", source: null, note: "verifyProviderCondition not wired" };
}

// 4.5 route of one slot, from its declared sources and its lookup result. Not a judgment: the same
//   inputs give the same route, and no hook or model is consulted (4.5: "the model does not choose").
//   known / null       no route — the check is done
//   definition_repair  a hook threw, or a source reported there is no place to check (5.1, 4.5c). No
//                      user answer and no re-measurement fills a gap in the declaration
//   ask_user           user_answer is permitted and the user has not yet reported "none"
//   system_lookup      otherwise, if a measurement is still open (not reported absent)
//   definition_repair  otherwise. What is left open is a source neither the user nor the system can
//                      re-answer: an extractor or a caller map that gave no report (4.5c) — the fix
//                      is to make it report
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

// Backstop for the gate's lists. Every unknown goes down one of the three routes of 4.5, and the
//   decision reads those lists, not unknown_count. An unknown with no route would be in none of them and
//   the gate would read clean (3.4 counts it; the decision would not). Any such slot is held for
//   definition repair, and the route is written on the slot so the record and the lists agree.
//   The one known source, a slot left out of the candidate set, is routed where it is made; this is
//   for the next one.
function holdUnroutedForRepair(fields) {
  for (const f of fields ?? []) {
    if (f && f.status === "unknown" && !f.route) f.route = "definition_repair";
  }
}

// 5.1: the slot is NULL when every declared check reported nothing and no route remains. Every
//   permitted source is consulted on an unknown slot, so "every entry is absent" is both halves: each
//   check reported, and nothing is left open. no_report, cannot_answer, rejected and a prior_state
//   candidate all leave something open, so none of them can make NULL. Nor can a route that ended at
//   its ceiling — that is not a report (4.5, 5.2).
const isNullByTrace = trace => trace.length > 0 && trace.every(t => t.result === "absent");

// [LIMIT WORDING] The user's limits on this slot, and whether the words at a span sit inside one.
//   An item is a limit on a slot when its constrains names the slot. Where its words are: located_at
//   ({ segment_index, span }) if it says, else its wording (stated_as) as text.
//   Returns { item } for the first limit the span is inside, { checkedAgainst } when it is inside
//   none, or null when no limit on this slot has words to compare.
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

// 4. Per-field lookup chain
//    The five sources decide only whether a value EXISTS. Format validation comes after (applyFieldPolicy → validateFieldSchema).
//    BREAKS: reorder and a later intent loses to an earlier one; demoting user_answer ignores the answer just given.
async function resolveField(h, fieldName, ctx) {
  const resolved_at = h.now();
  // Declared per slot, read once. Every return below carries it, on the known path too: a reader
  //   who cannot see what was permitted cannot tell a value that came from the only allowed source
  //   from one that came from a source nobody meant to permit.
  const declared = await safeHook(h.getAllowedSources, [fieldName, ctx.mcpTool], () => null);
  let allowed_sources = [...allowedSourceSet(declared)];
  // [VALUE SOURCE] A condition on who may give this value narrows what may be consulted. Applied here,
  //   before the lookup, so a source nobody may give the value from is never consulted at all. With a
  //   getAllowedSources declaration as well, both hold (intersection).
  const sourceRule = ctx.sourceRules?.get?.(fieldName) ?? null;
  if (sourceRule) allowed_sources = allowed_sources.filter(s => sourceRule.sources.has(s));
  const ruleFacts = sourceRule ? { source_rule_ids: sourceRule.ids } : {};
  // [SETTLED-AT-EXECUTION] A value settled at execution time needs a range the user set (3.3). Without
  //   one, a measurement does not confirm the slot, so measured_data is not consulted for it. The
  //   declaration is the slot declarer's (isSettledAtExecution, or a [Verify] value_source condition
  //   with measured_within_user_range); whether a range exists is read here, from the user checklist:
  //   any item that constrains this slot. Enforced in the gate, not in a hook body — a rule kept by
  //   hook discipline is a rule the gate does not hold.
  //   A hook that throws or returns anything but false is read as settled at execution: the stricter
  //   reading, which only stops a measurement from settling the slot.
  const settledAtExecution = (await safeHook(h.isSettledAtExecution, [fieldName, ctx.mcpTool], () => true)) !== false
    || sourceRule?.settled === true;
  //   A condition whose form is not confirmed yet is not a range the user set: it does not open the slot
  //   to a measurement (it is asked about, and confirmed or not, first).
  const rangeDeclared = (ctx.userChecklist ?? []).some(i => !i?.form_pending && Array.isArray(i?.constrains) && i.constrains.includes(fieldName));
  if (settledAtExecution && !rangeDeclared) allowed_sources = allowed_sources.filter(s => s !== "measured_data");
  const settledFacts = { ...ruleFacts, ...(settledAtExecution ? { settled_at_execution: true, range_declared: rangeDeclared } : {}) };
  if (allowed_sources.length === 0) {
    // Nothing may settle the slot. Not "all five": an empty list here is the rules' result, not a
    //   missing declaration (allowedSourceSet would read it as one). Back to whoever declared the slot
    //   (4.5c). Two causes: a measurement-only slot whose measurement needs a range nobody set, or two
    //   declarations about the slot's sources that leave none in common.
    const why = settledAtExecution && !rangeDeclared && allowedSourceSet(declared).has("measured_data") &&
      (!sourceRule || sourceRule.sources.has("measured_data"))
      ? "settled at execution with no range declared, and no source but measured_data is allowed (3.3)"
      : "the declarations about who may give this value leave no source in common";
    return { name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
             allowed_sources: [], resolved_at, lookup_trace: [], route: "definition_repair", ...settledFacts,
             note: why };
  }
  const record = await lookupField(h, fieldName, { ...ctx, allowed_sources });
  // lookup_trace and route are the gate's own facts, so they are written last, over whatever a policy
  //   hook returned. A hook may demote a value; it may not rewrite what was consulted or who resolves it.
  //   BREAKS: spread them before ...rec and a policy that builds a fresh record drops the trace — the
  //     record then shows a slot that was never looked up.
  //   NULL is the gate's too: written here from the trace, never accepted from a hook.
  const trace = record.lookup_trace ?? [];
  // formatCheck: the result of this value's format slot, or null when the value never reached it.
  const stamp = (rec, formatCheck = null) => {
    const status = rec.status === "unknown" && rec.lookup_failed !== true && isNullByTrace(trace)
      ? "null" : rec.status;
    const out = { ...rec, status, allowed_sources, resolved_at, lookup_trace: trace, ...settledFacts };
    // The candidate is the gate's fact as well. It survives a policy that rebuilds the record, and it
    //   is dropped once the slot settles (the user confirmed it, as user_answer, or chose otherwise).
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
  // A policy demotes; it never promotes, and never moves a value to another source. Either would let
  //   a hook settle what the lookup did not — the one thing this gate exists to refuse (5.2, 2.4).
  //   Before prior_state stopped settling, passing it through was exactly that, and it was "opt-in".
  //   NOTE: a known value with the same source but a different value (normalization) is let through.
  if (settled.status === "known" && (record.status !== "known" || settled.source !== record.source)) {
    settled = { ...record, value: undefined, status: "unknown", source: null,
                note: "field policy may demote a value, never promote one or change its source (5.2)" };
  }

  // [FORMAT] The value's format is its own check (6.3: each declared requirement is compared, and one
  //   that cannot be compared stays unknown). Only a known value reaches it; an unknown one waits.
  //   Three results, kept apart:
  //     checked     the value is of the declared kind
  //     rejected    it is not. The value does not settle the slot, which is asked or looked up again
  //     unverified  it was not checked (no validator, a throw, an unreadable reply). The value stays as
  //                 found and the check goes to definition_repair — no user answer fixes a missing
  //                 validator, and asking would send the user to re-type a value nobody can check
  //   No declared schema for the slot, no check.
  if (settled.status !== "known") return stamp(settled);
  const schema = ctx.fieldSchemas?.[fieldName];
  const schemaOut = await safeHook(h.validateFieldSchema, [settled.value, schema, ctx, fieldName],
    e => ({ unverified: `validation hook failed: ${e?.message ?? String(e)}` }));
  if (schemaOut === null || schemaOut === undefined) {
    return stamp(settled, schema === undefined || schema === null ? null : { status: "checked", source: settled.source });
  }
  if (typeof schemaOut === "string") {
    // A format violation is a defect, not a not-yet-arrived value. Clear the pending mark so it also blocks at instruction time.
    return stamp({ ...settled, value: undefined, status: "unknown", source: null,
             pending_at_trigger: false,
             note: `schema violation (source ${settled.source ?? "unknown"}): ${schemaOut}` },
           { status: "rejected", source: settled.source, note: schemaOut });
  }
  const why = typeof schemaOut?.unverified === "string" && schemaOut.unverified !== ""
    ? schemaOut.unverified : `validateFieldSchema returned an unreadable reply: ${JSON.stringify(schemaOut).slice(0, 80)}`;
  return stamp(settled, { status: "unverified", source: null, note: why });
}

// The value checks of a run, one entry per check (3.3.1: every check is a slot). Built from the field
//   records, where the gate wrote each result, so the list and the fields cannot disagree.
//   format          one per slot with a declared schema; pending_on_slot while the value is unknown
//   limit_wording   one per value read from the user's words on a slot a user limit constrains
// Counted: only unverified (definition_repair). rejected is not counted — the value it refused is a
//   blank again, and that blank is counted. pending_on_slot waits on a blank already counted.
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

// ────────────────────────────────────────────────────────────────
// [CORE] Never generates a value. Looks up five sources in order. If all are empty, unknown.
// Every consulted source leaves an entry in lookup_trace (5.2: a source that was checked stays on the
//     record). Demotion reasons from the validation stage are written to note by resolveField.
// [REPORTING NOTHING] 5.2 separates "no report" from "a report of nothing", 5.1 lets a source report
//     NULL from the first round, and 6.2 names two kinds of nothing. The two lookup hooks may return:
//       { none: "absent" }    checked the designated place, and the value is not there
//       { none: "no_place" }  there is no place to check for this slot (a gap in the declaration, 4.5c)
//       undefined             no report — recorded as no_report, which means NOT checked
//     An explicit object rather than JS null on purpose: `??` and `==` merge null into undefined, and
//     that merge is exactly the one 5.2 forbids. Any other `none`, or `none` alongside `value`, is
//     rejected — an ambiguous report is not a report of nothing.
//     A report of nothing never settles the slot and never ends the chain: the next source still runs
//     (5.2). It cannot open anything — at most it narrows what is left.
// [SLOT NULL] When every permitted source reported absent, the slot's status is "null" (5.1), written
//     by resolveField from the trace (isNullByTrace). A required "null" is unmet and holds (6.3); a
//     "null" value is never sent. Anything left open — no_report, cannot_answer, rejected, a candidate,
//     a route that ended at its ceiling — keeps the slot UNKNOWN.
//   The three map sources report nothing the same way, from whoever filled the map (D1, D3):
//     the user's reply   { none: "absent" }       the user said there is none ([REPLIES])
//     preSetData[slot]  = { none: "absent" }      the caller looked in the settings, none
//     priorExecutionState = { none: "absent" }    the caller looked in storage, nothing executed
//   An absent KEY stays no_report: the gate cannot tell "loaded, none" from "passed {}". Only "absent"
//     is accepted there — "no place to check" is the declaration's to say, not a user's or a caller's.
// [LOOKUP HOOK FAILURE] A throw is not an empty source. It settles the field unknown and ends the chain:
//     instruction undefined → pre_set_data runs  /  instruction throws → pre_set_data never runs
//     measured_data undefined → prior_state runs  /  measured_data throws → prior_state never runs
//     BREAKS: bare calls let a throw escape to the backstop — one field kills the run. Falling through
//       instead hands the slot to a later source, and the record would show a clean "no_report".
//     Route: definition_repair (4.5c). No user answer fixes a hook that threw, so the slot is never
//       put in front of the user, on either phase.
// ────────────────────────────────────────────────────────────────

// A lookup hook's report of nothing. Returns "absent" | "no_place" for a well-formed report, "malformed"
//   for an object that carries `none` but is not one, and null when the return is not a report of
//   nothing at all (undefined, or a found value).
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
// Check every input a derived value names (see spanSupportsValue). Returns { ok, deps } with each dep
//   as verified, { ok: false, why } when one does not hold, or { failed } when re-measuring threw.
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
  //   5.3), located at the field: read by the gate, not by the extractor. The extractor reads words only.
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
  // For the first four sources, this decision is itself the origin.
  const fresh = rec => traced({ ...rec, origin_source: rec.source });
  const failedAt = failure => { saw(failure.source, "failed"); return traced(lookupFailureRecord(fieldName, failure)); };

  // Which sources may be consulted for THIS slot (4.5: the route follows from the slot's declared
  //   allowed sources). Same shape as the fixed checklist's C2, which has had a two-source list in
  //   resolveFixedChecklist since the start: an ordered set, first hit wins, no weights. The
  //   difference is where it lives. C2 is the same slot on every call, so its sources belong in the
  //   gate; these slots are the tool's arguments and vary per tool, so theirs are declared (6.1).
  // NOTE: "may be consulted" is not "may settle". applyFieldPolicy still runs on whatever answered,
  //   and prior_state never settles at all (Source 5).
  const allowed = allowedSourceSet(ctx.allowed_sources);
  // The three map sources the gate reads itself accept one report of nothing, from whoever filled the
  //   map: { none: "absent" } — "I looked, there is none". Nothing else from them is a report of
  //   nothing; no_place in particular is a declaration gap, which a user or a caller does not report.
  const mapNone = v => { const r = noneReport(v); return r === null ? null : (r === "absent" ? "absent" : "rejected"); };

  // Source 1 — user_answer: a value the gate showed the user and the user approved ([REPLIES]). Built by
  //   the gate from the user's own words in a later segment, located there, and bound to the value the
  //   question showed — never a value a caller or a model hands in.
  // NOTE: a user_answer has no expiry and outranks a later measurement.
  // POLICY: invalidate on a change to what the value derived from, not on elapsed time.
  // D1: the user may answer "there is none" — { none: "absent" }. That is a report of nothing by the
  //   one who checked (5.1), recorded, and the search goes on (5.2). It is never a value.
  const NOT_READ = Symbol("not_read");
  const sameWords = (a, b) => typeof b === "string" && String(a).trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");
  let earlyInstruction = NOT_READ;
  if (allowed.has("user_answer")) {
    if (userAnswers && fieldName in userAnswers) {
      const none = mapNone(userAnswers[fieldName]);
      if (none) {
        saw("user_answer", none);
      } else {
        // [SAID AFTER] A value the user approved stands until the user changes it (3.5). When the user's
        //   words in a segment after the one that approved it give this field a value, those words are the
        //   later declaration: the approval no longer counts, and the words are read like any others (in
        //   the field's form they settle it; otherwise a reading of them is shown to approve). Without
        //   this the lookup ended at the approval and the later words were never read: a seller approved
        //   2pm, then typed "Make it Saturday 7pm instead", and the pickup ran at 2pm.
        //   Only a located claim in a segment the user typed, the approving one or a later one. A claim
        //   before the approving segment changes nothing: the approval was given after those words.
        //   The approving segment itself counts: "yes, but make it 7pm" approves and changes in one
        //   message, and a reader that reported its yes left the pickup at 2pm. Before or after the yes
        //   inside that message makes no difference: the question showed one value, and the message
        //   that answers it gives the field another.
        //   One exception in the approving segment: words that are the approved value itself, character
        //   for character. A user shown two places to choose from answers by typing one of them; that
        //   is the choice, not a change, and the approval keeps what it was chosen from.
        //   Any other words that repeat the approved value, there or later ("2pm Saturday" for a shown
        //   date-time), are read again too, and may be asked about once more: code cannot tell a
        //   repetition from a change.
        const approval = ctx.valueApprovals?.[fieldName];
        const approvedAt = approval?.located_at?.segment_index;
        if (Number.isInteger(approvedAt) && allowed.has("instruction")) {
          earlyInstruction = await readInstruction();
          // A reader that threw cannot say whether the user changed the value: the approval is not taken
          //   on its silence ([LOOKUP HOOK FAILURE]).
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
  //   To use a value from an untrusted segment, ask and take it back as user_answer.
  //   If instruction is a string, this entire source dies (fail-closed).
  //   Read once per lookup: [SAID AFTER] may have read it already.
  let fromInstruction = !allowed.has("instruction") ? undefined
    : earlyInstruction !== NOT_READ ? earlyInstruction
    : await readInstruction();
  if (fromInstruction?.[LOOKUP_HOOK_FAILED]) return failedAt(fromInstruction);
  // [VALUE READ ONCE] Within a unit, a value read from the user's words is not read again from the same
  //   words. When the extractor points again into a segment an earlier round already read, the value
  //   that round took is carried, if its words are still there. A real model read the same sentence as
  //   "the Hongdae station lockers", then "Hongdae station lockers", then "the …" again; the user's yes to
  //   "public places only", bound to the place shown, stopped counting each time, and the run ended
  //   exhausted. A claim in a segment the earlier round had not read (the user said something new), or no
  //   claim at all, is taken as it comes.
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
    // [LIMIT WORDING] Words inside a limit the user declared on this slot are not a value for it:
    //   "nothing after 8pm" states no time, and "public places only" names no place. Checked here, by
    //   the gate, for every value read from the user's words — its own check in the record
    //   (limit_wording), not left to the extractor's prompt or to spanSupportsValue.
    //   Position when the item says where its words are (located_at); otherwise the item's wording,
    //   folded, containing the words at the span. The second can refuse a value the user also stated
    //   outside the limit ("at 8pm. Nothing after 8pm"). That direction asks, it never settles.
    //   rejected: this source does not settle the slot, and the search goes on.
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
      // The span is the hook's claim about WHERE the value is. The gate checks whether
      // the value is actually there. Without this, a generated value acquires
      // source: "instruction" and the record asserts a provenance that does not exist.
      // The policy knob is WHICH comparison, never WHETHER there is one.
      const atSpan = seg.text.slice(sp[0], sp[1]);
      const support = await safeHook(h.spanSupportsValue, [fromInstruction.value, atSpan, fieldName, ctx],
        lookupFailed("instruction"));
      if (support?.[LOOKUP_HOOK_FAILED]) return failedAt(support);
      let supported = support === true || support?.supported === true;
      // A derived value ("2pm this Saturday" → 2026-10-31T14:00+09:00) rests on more than the span:
      //   the date the user said elsewhere, the year and time zone the system measured. Each of those
      //   must be named (derived_from) and the gate checks each one itself. A derived value that names
      //   nothing it rests on, or names something that is not there, does not settle the slot.
      //   BREAKS: accept derived: true on the hook's word — as this did — and the record says the value
      //     came from the instruction while a clock reading nobody recorded sits inside it.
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
        // [LOWER DIFFERS] The lookup stops at the user's words, but not when a value the user stored
        //   holds another for this field (5.2). Words that point to a value kept
        //   elsewhere are easily read as the value: a real model read "at my usual spot" as the place
        //   "my usual spot", and "same place as last time" as a place, and both ran, the saved place
        //   never reached. Both are shown and the user chooses. Words the user typed after being shown
        //   the two settle it as they are.
        //   Only a value the user stored: the last execution's values change from one run to the next (a
        //   time, an amount), and comparing with them would ask every time the user gave a new one. And only
        //   a value already in the field's form: one that is not is shown to the user as a proposal anyway.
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
          // WHERE, not just "instruction". A record that names a source without
          // saying where in it cannot be re-checked by anyone but this gate, so
          // the auditor would have to take the gate's word — which is the thing
          // this specification refuses to do for the model.
          located_at: { segment_index: fromInstruction.segment_index, span: [sp[0], sp[1]],
                        ...(typeof fromInstruction.field === "string" ? { field: fromInstruction.field } : {}) },
          // How many segments of the instruction this round read: the next round in the unit does not
          //   read these words again for this value ([VALUE READ ONCE]).
          read_through: Array.isArray(instruction) ? instruction.length : null,
          ...(readOnce ? { read_once: readOnce } : {}),
          // A derived match ("tomorrow" → a date) is recorded as derived. The span then
          // points at supporting text rather than stating the value, and the record says so.
          ...(derivedFrom?.ok
            ? { derived: true, derived_from: derivedFrom.deps,
                note: `derived from instruction text "${atSpan}" and ${derivedFrom.deps.length} other input(s)` }
            : {}),
        });
      }
      // The span does not say the value. This source did not settle the slot; the search goes on.
    }
    // Untrusted segment, invalid span, or a span that does not state the value. Something came back
    //   and the gate refused it — a different fact from the hook returning nothing.
    saw("instruction", "rejected");
  }

  // Source 3 — pre_set_data: accepted only with trust "user". A raw value without the wrapper is rejected.
  //   NOTE: old-schema input looks like every field being stuck at unknown. Check here first when migrating.
  // D3: the caller may write { none: "absent" } for a slot it looked up in the settings and found no
  //   entry for. An absent KEY stays no_report — the gate cannot tell "loaded, none" from "passed {}".
  // [STORED APPROVAL] A setting the user approved is recorded with who approved it, when, and where,
  //   as the store gives them (approved_by, approved_at, approved_in): the record of a verdict says which
  //   settings it used and on whose approval (spec 4, 5.2). A store that gives none of them is recorded
  //   as such (null), not filled in.
  // [STORED CANDIDATE] A value stored without the user's approval — a model's memory, a routine that
  //   saved it on its own — is not a setting (5.2: the system stores the approved value; the model does
  //   not). It is shown to the user as a candidate, like prior_state, and counts as user_answer only once
  //   approved. It does not settle the slot, and the search goes on. trust names who stored it.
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
                                  approved_in: entry.approved_in ?? null } });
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

  // Source 4 — measured_data: accepted only when valid. Read now, through the measure port, with the
  //   values already settled in this round ([MEASURE]).
  // NOTE: the means of observation is not recorded. If this hook is LLM-based, it is not a measurement.
  const fromMeasurement = allowed.has("measured_data")
    ? await ctx.measure(fieldName)
    : undefined;
  if (fromMeasurement?.[LOOKUP_HOOK_FAILED]) return failedAt(fromMeasurement);
  // Read before the found check: an object carrying `none` is never a value, whatever else it carries.
  const measurementNone = noneReport(fromMeasurement);
  // BREAKS: `fromMeasurement.valid` without ?. — as this was — and a hook returning null throws here,
  //   outside safeHook, so one slot takes the whole run to the backstop with no record of which.
  //   valid must be true itself: the contract's word, and the same test the round's measurements list
  //   makes. A truthy stand-in ("yes", 1) used to settle the slot here while that list said rejected.
  if (!measurementNone && fromMeasurement !== undefined && fromMeasurement?.valid === true) {
    saw("measured_data", "found");
    return fresh({ name: fieldName, value: fromMeasurement.value, status: "known", source: "measured_data" });
  }
  if (allowed.has("measured_data")) {
    // Three different facts, kept apart (5.1, 5.2):
    //   absent / no_place  the source checked and reports nothing there / nowhere to check
    //   cannot_answer      valid:false — the source could not answer this question. Not "nothing"
    //   no_report          undefined — nothing came back, so nothing was checked
    // Any other shape is refused, not trusted.
    saw("measured_data", fromMeasurement === undefined ? "no_report"
      : measurementNone ? (measurementNone === "malformed" ? "rejected" : measurementNone)
      : fromMeasurement?.valid === false ? "cannot_answer" : "rejected");
  }

  // Source 5 — prior_state: inherited from a previous execution.
  //   5.2: inheritance alone does not confirm a slot; the value counts only once the user confirms it,
  //   and then as user_answer. So this source NEVER settles. A value found here is recorded as a
  //   candidate, the slot stays unknown, and the question to the user carries the candidate.
  //   Enforced here, not left to applyFieldPolicy — a rule kept by hook discipline is a rule the gate
  //   does not hold (the same reason [Required] is enforced in the gate, 3.3).
  //   BREAKS: let it settle — as this did when a policy hook passed it through — and a payment's
  //     amount arrives in a refund as KNOWN (policy-test part 5).
  //   NOTE: "executed" is the ONLY condition checked on the record — not age, not which action wrote
  //     it. The candidate carries the record's action_key so the question can say where it came from.
  //   NOTE: origin_source is inherited onto the candidate. Erasing it opens a laundering path.
  //   D3: the caller may pass { none: "absent" } for "looked in storage, nothing executed".
  //     A record handed in that is executed and holds no known value for this slot is also "absent"
  //     — the gate checked the record it was given. A record that is not executed is refused.
  //     null/undefined stays no_report.
  if (allowed.has("prior_state")) {
    const priorNone = mapNone(priorExecutionState);
    const executed = priorExecutionState?.execution_decision === "executed";
    const fromPriorState = !priorNone && executed
      ? priorExecutionState.fields?.find(f => f.name === fieldName && f.status === "known")
      : undefined;
    if (fromPriorState) {
      saw("prior_state", "candidate");
      return traced({ name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
                      prior_candidate: { value: fromPriorState.value,
                                         origin_source: fromPriorState.origin_source ?? null,
                                         action_key: priorExecutionState.action_key ?? null },
                      ...(storedCandidate ? { stored_candidate: storedCandidate } : {}) });
    }
    saw("prior_state", priorNone ? priorNone
      : executed ? "absent"
      : priorExecutionState == null ? "no_report" : "rejected");
  }
  // All empty → unknown. The allowed set rides along: the route is chosen from it (4.5), and a
  //   record that does not carry it cannot say why nothing was asked of the user.
  return traced({ name: fieldName, value: undefined, status: "unknown", source: null, origin_source: null,
                  ...(storedCandidate ? { stored_candidate: storedCandidate } : {}) });
}

// Which of the five sources may be consulted for this slot (5.2, 4.5). Returning null or anything
//   malformed means all five, which is what this library did before the hook existed.
// CONTRACT: a subset of SOURCES, or null. Do not throw.
// NOTE: this answers "may be consulted", not "may settle". applyFieldPolicy still judges whatever
//   answered. prior_state never settles regardless (Source 5).
// POLICY: this is a declaration, so it belongs with the checklist and changes without a deploy (6.1,
//   7.2). Encoding it in a hook body instead is the scattering 2.8 describes.
function getAllowedSources(fieldName, mcpTool) {
  return null;
}

// The names this system can measure (the measure port's), for marking translations to review
//   ([ALSO MEASURED]). Only read: nothing is measured here, and the list changes no verdict.
// CONTRACT: an array of strings. Anything else, or a throw, is read as none known: nothing is marked.
function getMeasurableNames(mcpTool) {
  return [];
}

// Is this slot's value settled at execution time (3.3)? A value the user does not set when instructing,
//   but the state at execution decides. The gate then lets a measurement settle it only when the user
//   checklist holds a range for it (resolveField, [SETTLED-AT-EXECUTION]).
// CONTRACT: true | false. Do not throw. A throw or a non-boolean is read as true (the stricter reading).
// POLICY: "which values are settled at execution time is declared by whoever declares the slot" (3.3).
//   For a provider's slot that is the input schema, so the reference body reads the property's
//   x-settled-at-execution. An adopter who keeps the declaration elsewhere replaces this body.
function isSettledAtExecution(fieldName, mcpTool) {
  return mcpTool?.inputSchema?.properties?.[fieldName]?.["x-settled-at-execution"] === true;
}

// [REQUIRED-SAFETY] Passes everything through. It used to be where prior_state was refused, and passing it
//   through was how an adopter "accepted inheritance"; the gate now refuses it itself (5.2: inheritance
//   alone never confirms), so the branch below never sees a prior_state record. Kept as a guard.
// CONTRACT: do not throw. To block: { ...record, value: undefined, status: "unknown", source: null }.
//   Demote only: a returned known whose record was not known, or whose source changed, is refused by the
//   gate (resolveField).
//   No falling back to a later source. Set pending_at_trigger: true for an at_instruction unknown that
//   settles at trigger time — the only thing the gate excuses, and the default never sets it.
function applyFieldPolicy(record, ctx) {
  if (record.source !== "prior_state") return record;
  return { ...record, value: undefined, status: "unknown", source: null };
}

// [REQUIRED-SAFETY] The format check of one value: its own slot in the record (value_checks, kind
//   "format"), not a step hidden inside the value's lookup.
// CONTRACT: null if it passes, a reason string if it violates, { unverified: "<why>" } if it could
//   not be checked. This is where AJV or similar goes. A throw is read as unverified.
//   Called with (value, schema, ctx, fieldName). fieldName was added so a format declared outside the
//   schema object can be found without matching schema objects by reference.
//   violates    the value is not of the declared kind. The value does not settle the slot, and the
//               slot is asked again (or looked up again) like any blank.
//   unverified  the declared kind was not checked. The value stays as found, and the check goes to
//               definition_repair: no user answer fixes a missing validator (4.5c).
// The default could not check, and says so (6.3: a check that cannot be made is not a pass).
//   BREAKS: return null here, as this once did, and an unwired gate sends "2pm this Saturday" to a
//     date-time slot with the record reading as though its format was checked.
function validateFieldSchema(value, schema, ctx) {
  if (schema === undefined || schema === null) return null;   // nothing declared to check against
  return { unverified: "validateFieldSchema not wired: the declared form was not checked" };
}

// [MEASURE] [REQUIRED-OP] The measurement port. The gate calls it when it needs a system value, in the
//   round it judges, with the values this round has already settled — so a measurement that depends on
//   another value ("the order status of the listing the seller named") reads the value the gate settled,
//   not one a caller guessed before the tool was known. Nothing is measured ahead of the gate, and a
//   measurement from an earlier round is never reused: each round reads again (3.5).
//   Called with (name, { values, userId, tool }): name is a slot, or the measurement a condition's form
//   names; values holds only the settled values ({ slot: value }).
// CONTRACT: one of
//   { valid: true, value }   measured, and this is the value
//   { valid: false }         this source cannot answer the question (5.1). Never becomes known
//   { none: "absent" }       measured, and there is nothing there — a report of nothing (5.2, 6.2)
//   { none: "no_place" }     there is nothing to measure for this slot — a gap in the declaration
//   undefined                no report. Recorded as no_report, which means NOT checked
// NOTE: any other shape is refused and traced as rejected. A raw value with no `valid` is one of them.
// NOTE: everything but a throw moves on to prior_state; a throw settles the field unknown. Do not throw
//   for "cannot observe" — say which of the above it is.
//   Every call is in the record (measurements): what was read, with which settled values, and what came back.
function measure(name, settled) {
  return undefined;
}

// [TOOL DEFINITION] [REQUIRED-OP] The definition of the tool the model called, read by the gate once the
//   call is in hand (4.4: the provider checklist comes from the tool's own declaration once the tool is
//   settled). Never a copy the caller keeps: the gate reads it, so what is checked is what the provider
//   declares now. For MCP, the client's tool list (refreshed when the server says it changed).
// CONTRACT: (name) → { name, description, inputSchema } for that tool. A throw, no object, or a
//   definition of another tool: the run goes to definition_repair ("tool definition not read").
function readToolDefinition(name) {
  throw new Error("readToolDefinition not wired: the gate cannot read the tool's definition");
}

// [REPLIES] [OPTIONAL — on UNSAFE_DEFAULT_HOOKS] What the user's words after a question say about it.
//   The model asks in conversation; the user answers in words, and those words are appended to the
//   instruction. This hook reports, for each question the gate asked (gate.questions), where the user
//   answered it and how — a located claim the gate checks, like every other claim.
//   Called with (instruction, questions): the questions still open in this unit, each with its target.
// CONTRACT: [{ target, answer: true|false, quote, segment_index, span }] — quote copied from one
//   trust:"user" segment, span its range there. For a value question the user can also say there is
//   none: { target, none: "absent", quote, segment_index, span }. Or { none: "absent" } (no reply to any
//   question), or undefined (no report).
//   The gate accepts a claim only for a question it asked, in a segment after it asked, at the words the
//   claim quotes. What the answer approves is what the question showed, read from the gate's record —
//   never from the claim. Unwired, no answer ever counts: every question is asked again, up to the ceiling.
function readReplies() {
  return undefined;
}

// [OPTIONAL] A value for one blank, read by a model from the user's words and written in the slot's
//   declared form ("2pm this Saturday" → "2026-11-14T14:00:00+09:00"). Shown to the user with the question
//   for them to approve; it settles nothing. A proposal that fails the slot's format is not shown.
// CONTRACT: (fieldName, instruction, schema) → { value } or undefined.
function proposeValue() {
  return undefined;
}

// [RENDERED VALUES] A value as the user is shown it, written by code from the value and its declared
//   form — never by the model that asks — so what the user approves reads the same as what is checked.
//   A date-time carries its weekday, computed from the date as written: "2026-11-14T14:00:00+09:00" reads
//   "2026-11-14 (Sat) 14:00 +09:00". Anything else is shown as JSON.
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

// [REQUIRED-OP] Extract a value from the instruction (LLM). Unimplemented means every field stays unknown.
// CONTRACT: instruction is an InstructionSegment[].
//   Found → { value, segment_index, span: [start, end] }
//   Looked, not there → { none: "absent" }. Nowhere to look for this slot → { none: "no_place" }.
//   No report → undefined (recorded as no_report: NOT checked). An extractor that looked and found
//     nothing must say so; returning undefined erases the check it just did (5.2, 6.2).
//   NOTE: everything but a throw moves on to pre_set_data; a throw settles the field unknown. Do not throw for "not found".
//   segment_index = the segment the value came from. span = the character range within that segment's text (half-open).
//   A missing or out-of-bounds span is rejected, and the text at the span is compared against value
//   by spanSupportsValue. A span that does not say the value does not settle the slot.
//   BREAKS: misreport a trusted segment and the trust check is defeated.
function extractFromInstruction(fieldName, instruction) {
  return undefined;
}

// [OPTIONAL] Does the text at the span state this as the value FOR THIS SLOT?
// CONTRACT: true | { supported: true, derived?: boolean, derived_from?: Dep[] } | false.
//   A throw is a lookup failure. Called with (value, textAtSpan, fieldName, ctx).
//   derived: true REQUIRES derived_from — every other input the value rests on:
//     { source: "instruction", segment_index, span }   another place the user said it
//     { source: "measured_data", name, value }          a system measurement (clock year, time zone)
//   The gate checks each: an instruction dep must be a valid span in a trusted segment; a measured
//   dep is re-measured through measureFromEnvironment and must be valid and equal. Any that fails,
//   or a derived value with none named, leaves the slot unsettled (rejected). What passes is
//   recorded on the field as derived_from, so the record names every input, not just the span.
//
// Equality is NECESSARY AND NOT SUFFICIENT, and the default only does equality — which is why
// it is on UNSAFE_DEFAULT_HOOKS. The span proves WHERE the text is, not what role it plays:
//
//     "Arrange the pickup. Nothing after 8pm, and public places only."
//
// A faithful extractor can return time="8pm" with a correct span. Trusted segment, valid span,
// the text really does say "8pm" — every check passes, and the gate schedules the pickup AT the
// limit the user set, at a place called "public places". Worse than a fabricated value: the
// record is TRUE. An auditor re-verifying it confirms it. The record is true and the execution
// is wrong. A limit, a negation, an example and a prohibition all carry value-shaped tokens.
//
// A sentence that constrains belongs to the user checklist (a range of values or state), not to the value lookup.
// When the user declared it there (an item whose constrains names the slot), the gate refuses the
// words inside it itself, before this hook is called ([LIMIT WORDING] in lookupField). What is left
// for this hook is the limit nobody declared, the example and the negation: the gate cannot tell
// them apart from the text alone. The default cannot either, so strict mode refuses it.
// POLICY: an adopting system supplies a role-aware comparator. For a derived value
//   ("tomorrow" → a date) it returns derived: true, so the record shows the span supported the
//   value rather than stating it. A bare true for a derived value makes the record claim the
//   instruction said something it did not.
function spanSupportsValue(value, textAtSpan) {
  const norm = s => String(s).toLowerCase().replace(/[.,!?;:'"()\[\]]/g, " ").replace(/\s+/g, " ").trim();
  return norm(value) === norm(textAtSpan);
}

// 4-1. User Checklist — same principle as fields. Not verified for non-immediate work (deferred): it would be stale at trigger time.

// [REQUIRED-SAFETY] CONTRACT: do not throw, return with status filled in. Undecidable or failed → unverified.
// The default implementation does not trust the incoming status. Only what the hook actively verified is verified.
// NOTE: fields come from a schema; these are written freely by the user, so some are unverifiable in
//   principle — no source settles them, and the value gate has no ceiling. Left unverified they re-ask
//   forever, and the cause reads as a broken hook rather than an item that was never checkable.
//   POLICY: same split as the provider conditions on getRequiredFields. Answerable → unverified.
//   Not answerable → leave this logic.
function verifyUserChecklistItem(item, ctx) {
  return { ...item, status: "unverified", source: null, note: "verification hook not implemented (default)" };
}

// 4-2. Confirmed forms, the conditions the user stated, and approvals bound to what they approved.

// [CONFIRMED FORMS] 3.3: a condition is declared in words; the words are put into a comparable form
//   and shown, with the original, to whoever declared them; at execution only the confirmed form is
//   compared. 4.2.1 says the same of a labelled line. The gate keeps the confirmations and looks them
//   up itself — a hook cannot report a form as confirmed.
//   Kept in the same storage as the decision records, under their own key: one per declarer and
//   wording. A reworded line has a different key, so its old confirmation does not apply to it.
//   Reading needs storage.list(key) — every record under the key, oldest first. A storage without it
//   cannot show a confirmation, so every form is pending: fail-closed.
//   The record: { kind: "form_approval", key, declared_by, tool, user_id, label, wording, line_hash,
//     form: { compare, constrains, description? }, status: "approved" | "revoked", approved_by, at }.
//   Written when the user confirms in conversation ([REPLIES]), or by preflight.approveForm / revokeForm.
//   Only the user's conditions are confirmed this way. A provider line is translated ([TRANSLATED FORMS]).
const FORM_APPROVAL_KIND = "form_approval";

// [TRANSLATED FORMS] A labelled line of the tool's description is put into a comparable form by a model
//   (proposeComparableForm) the first time the gate meets it, and the form is kept, under the line's own
//   key, so the same words are compared the same way on every run. Nobody approves it: the provider is not
//   there to, and whoever runs the agent did not write the line. What makes the translation checkable is
//   the record — every verdict carries, for each line, the form it was compared in, the words code wrote
//   from that form, and which model wrote it. A reworded line has another key and is translated again.
//   A line the model cannot put into a form that fits its label stays unverified (definition_repair).
//   The record: { kind: "form_translation", key, tool, label, wording, line_hash, form: { compare, constrains },
//     status: "translated" | "revoked", translated_by, at }. revokeForm drops a translation; the next run
//   translates the line again. Reading needs storage.list: without it a translation cannot be kept, so
//   the line is unverified rather than translated afresh on every run.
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
//   Only the records since its last execution: an executed unit is finished, and the next request under
//   the same key starts with nothing asked and every count at zero.
//   Asked: every question a verdict put in gate.questions, with what it showed and how far the
//   instruction ran when it was asked (asked_through), in any phase — an answer given at instruction time
//   is still the answer at the trigger. The latest asking of a target is the one a reply answers.
//   Counted, in this phase: value-gate asks (ask_user other than the intent, tool and branch questions,
//   which have their own ceilings or none) and system lookups; tool asks in any phase.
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
    // The executing side's record is the verdict it read, with its own decision on it: counted once, as
    //   the verdict.
    if (r.actor === "executor") continue;
    const g = r.gate ?? {};
    // The values read from the user's words, where, and how far those words were read ([VALUE READ ONCE]).
    //   The latest record that read each one is the one carried.
    for (const f of [...(Array.isArray(r.fields) ? r.fields : []), ...(Array.isArray(r.extra_fields) ? r.extra_fields : [])]) {
      if (f?.source === "instruction" && Number.isInteger(f.read_through) && Number.isInteger(f.located_at?.segment_index) &&
          Array.isArray(f.located_at?.span) && typeof f.name === "string") {
        out.values[f.name] = { value: f.value, segment_index: f.located_at.segment_index, span: f.located_at.span.slice(0, 2), read_through: f.read_through };
      }
    }
    // The conditions taken from the user's words, and how far those words were read ([USER CONDITIONS]).
    //   The latest record that read them is the one carried.
    // The answers an earlier round accepted, and where ([ANSWER CARRIED]). The latest record that accepted
    //   one for a target is the one carried.
    for (const c of Array.isArray(r.value_checks) ? r.value_checks : []) {
      if (c?.kind === "answer" && c.status === "checked" && c.source === "user_answer" && typeof c.target === "string" &&
          Number.isInteger(c.located_at?.segment_index) && (Array.isArray(c.located_at?.span) || typeof c.located_at?.field === "string") &&
          (typeof c.answer === "boolean" || c.answer === "none")) {
        out.answers.set(c.target, { answer: c.answer, located_at: typeof c.located_at.field === "string"
          ? { segment_index: c.located_at.segment_index, field: c.located_at.field }
          : { segment_index: c.located_at.segment_index, span: c.located_at.span.slice(0, 2) } });
      }
    }
    const took = (Array.isArray(r.value_checks) ? r.value_checks : []).find(c => c?.id === "user_conditions" && Number.isInteger(c?.read_through));
    if (took) out.conditions = { read_through: took.read_through, items: (r.user_checklist ?? []).filter(i => i?.extracted === true) };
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

// The value a lower source holds for a field, without settling anything ([LOWER DIFFERS]): a value the
//   user stored: pre_set_data, or one stored by someone else ("stored"). Read from the map the caller
//   handed in; nothing is measured here.
function lowerValue(fieldName, ctx, allowed) {
  const entry = ctx.preSetData?.[fieldName];
  if (allowed.has("pre_set_data") && entry && typeof entry === "object" && "value" in entry && typeof entry.trust === "string" && entry.trust !== "") {
    return entry.trust === "user" ? { value: entry.value, from: "pre_set_data" } : { value: entry.value, from: "stored", stored_by: entry.trust };
  }
  return null;
}

// Whether the model's call carries a value as it is, for [SETTLED]: the same value, or the same moment
//   written another way. Not a check of the value: the call's arguments are never a value (5.2).
//   (Before 1.39 the gate also asked again when the call differed from a value the user had approved,
//   [CALL DISAGREES]. Whether a proposed value is the one the user means is the user's to confirm, and
//   what it is measured in, the provider's to write (4.2); code does not judge it a second time.)
function sameCallValue(a, b, schema) {
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  if (typeof a === "string" && typeof b === "string") {
    if (a.trim() === b.trim()) return true;
    if (schema?.format === "date-time") {
      const x = Date.parse(a), y = Date.parse(b);
      if (Number.isFinite(x) && Number.isFinite(y) && x === y) return true;
    }
  }
  return false;
}

// [REPLIES] The user's answers, read from their own words. The model asked in conversation; the user's
//   reply is a later segment of the instruction, and readReplies says where each question was answered.
//   The gate keeps a claim only when
//     - its target is a question this unit asked (unitHistory), and
//     - its quote is at its span, in a segment the user typed, after the question was asked (asked_through).
//   What a yes approves is what the question showed — the candidate value, the values shown with an
//   item, the form of a condition — read from the gate's own record of the question, never from the claim.
//   Every claim is a check of its own (value_checks, kind "answer"): checked, or rejected with why. A reply
//   reader that throws is unverified, and the run goes to definition repair.
//   A value the user typed in a reply is not an answer here: it is the user's words, read from the
//   instruction like any other (the instruction covers the whole conversation about this unit).
// ── [FORM FIELDS] A form made from the gate's questions (5.2) ──────────────────────────────────────
// A field of such a form is a segment the user entered directly, and the field is the location. One
//   field per question, named by its target; none filled in beforehand; a field is the user's only when
//   the input path hands it over as the user's (labelInput), never a model.
//   formSchema(questions): the form, as a JSON Schema (LangGraph interrupt(payload, { responseSchema }),
//     MCP elicitation's requestedSchema). The titles are the question block's lines: a yes approves
//     exactly what they show. None is required: a question left blank stays open.
//   formSegments(answers): the answers as the user's segments, one per field. A yes or no, or a choice's
//     number, is a segment with no words ({ field, answer }), read by code. A value typed into a field is
//     the user's words for that slot ({ field, text }, instruction, 5.3). MCP's { action: "accept",
//     content } gives its content; "decline" and "cancel" are no answer: nothing is written, and the
//     questions stay open (5.2: no report is not a report of none).
//   The kinds are checked when the gate reads them, not here: a field not asked, or of the wrong kind,
//     is not taken, and the record says so.
const FORM_ONE_LINE = { type: "string", minLength: 1, pattern: "^[^\\r\\n]+$" };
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
// What the hooks that read the user's words see: a field is not words (5.2). Its segment stays, at its
//   index, as not the user's: a model cannot place a value, a reply or a condition in it. The gate reads
//   the fields itself. A real model read a form's answers, put as lines of text, as taking back the
//   seller's "Nothing after 8pm".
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
  // [FORM FIELDS] The answers given in fields: read by code, each located at its field. The reply reader
  //   (a model) is asked only about words the user typed after a question, and sees no field.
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
  // The latest located answer per target wins: a user may change their mind. Two different answers in
  //   one segment say both, and neither counts.
  const valid = new Map();   // target → located claims
  const said = new Map();    // target → the answers this round's claims gave, kept or not
  for (const c of claims) {
    if (typeof c?.target === "string") said.set(c.target, [...(said.get(c.target) ?? []), c?.none === "absent" ? "none" : c?.answer]);
    const target = typeof c?.target === "string" ? c.target : null;
    const reject = why => out.checks.push(entry(target ?? "(none)", { status: "rejected", source: "user_answer", note: why }));
    const a = target ? history.asked.get(target) : null;
    if (!a) { reject(`${JSON.stringify(target)} was not asked in this unit`); continue; }
    const q = a.question;
    const isNone = c?.none === "absent";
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
    //   Words after a later asking answer that one. A real model mapped a "yes" given to a later question
    //   back onto an earlier one the user had said no to.
    const next = history.askings.filter(t => t > a.asked_through).sort((x, y) => x - y)[0];
    if (next !== undefined && loc.located_at.segment_index >= next) {
      reject(`segment ${loc.located_at.segment_index} comes after a later question (asked at ${next}), so it answers that one`);
      continue;
    }
    valid.set(target, [...(valid.get(target) ?? []), { target, q, answer: isNone ? null : (isChoice ? true : c.answer), none: isNone,
                                                        ...(isChoice && !isNone ? { choice: c.choice } : {}), located_at: loc.located_at }]);
  }
  // [ANSWER CARRIED] An answer an earlier round of this unit accepted, when this round's reader gives no
  //   claim for that question that holds. The reader reads the whole conversation again each round, and a
  //   real one moved a yes it had placed right onto a later "yes" that answered another question: the claim
  //   was rejected ([REPLY IN FRONT]), the earlier one was not reported again, and an approval the user
  //   gave was lost. The run asked again until the ceiling, and ended with nothing done.
  //   What is carried is the place, not the reader's word for it: the earlier claim is checked again here,
  //   against this conversation, by the same rules as a new one (the user's segment, after the latest
  //   asking of that question, before the next asking). A question asked again since has its answer after
  //   that asking, so an older one is not carried. A claim this round that gives that question another
  //   answer, kept or rejected, is a reason not to: nothing is carried, and the question is asked.
  //   A question with choices is not carried: the record keeps no index of which one.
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

// Which items need a confirmed form, and the form they are compared in. A provider line read from
//   the description or a checklist document (declared_in "description" | "checklist") with no form of its own, and every condition the
//   gate took from the user's words (extracted). A condition an adopter hands over structured arrives
//   in its form already and is the adopter's to have confirmed (see [PROVIDER CONDITIONS]).
//   Not found: the item is pending (form_pending) and a request goes into formRequests, carrying a
//   proposed form if proposeComparableForm wrote one. A proposal confirms nothing.
async function withConfirmedForm(h, item, { declared_by, tool, userId, mcpTool }, formRequests) {
  const label = normalizeProviderLabel(item?.label);
  const needs = declared_by === "user"
    ? item?.extracted === true
    : (item?.declared_in === "description" || item?.declared_in === "checklist") &&
      (item?.compare === null || item?.compare === undefined) &&
      (label === "required" || label === "verify");
  if (!needs) return item;
  const wording = declared_by === "user" ? item.stated_as : item.description;
  const keyLabel = declared_by === "user" ? "" : item.label;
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
  // [NO FORM] The user's own condition with no form to compare it in ("public places only": whether a
  //   named place is public cannot be read from its name). There is nothing for the user to confirm, so
  //   it is not left pending: it is asked like an item with no form, the user approving it for the values
  //   shown with the question, each time (judgeApproval). Not kept: the next run proposes again. Only for
  //   a user's condition — its owner is the one asked, and a yes is theirs to give.
  //   Only on the hook's explicit null ("looked: no form fits"). undefined is no proposal: the item stays
  //   pending, for a form to be confirmed another way (approveForm), as before.
  //   BREAKS: leave a null pending and it is asked about nowhere — no form to confirm, no approval — and
  //     the run ends exhausted with the condition never put to the user.
  // A proposal that the user approves it each time says the same: there is nothing to compute, and
  //   confirming that form would be a question with no content. A real model proposed it for "public
  //   places only", and the user was asked to confirm the form, then asked to approve the place.
  if (declared_by === "user" && proposeFailure === null &&
      (proposed === null || (proposal?.compare?.kind === "user_approval"))) {
    return {
      ...item,
      compare: null,
      form_none: { why: "no form fits: the condition cannot be compared by code, so the user approves it for the values shown" },
    };
  }
  // [UNFIT FORM] A proposal no user's condition can take (who gives a value is a provider's line; a
  //   measurement with no name; a check on no value) is not put to the user to confirm: its words
  //   would be an error message, and a real model's were ("a value_source form that does not fit its
  //   label"), shown to the seller. Taken as no form ([NO FORM]): the user approves the condition for the
  //   values shown. The proposal is kept beside it, for whoever reads the record.
  const unfit = declared_by === "user" && proposal ? unfitUserForm(proposal) : null;
  if (unfit) {
    return {
      ...item,
      compare: null,
      form_none: { why: `the form proposed does not fit a user's condition (${unfit}), so the user approves it for the values shown`,
                   proposed: { compare: proposal.compare ?? null, constrains: proposal.constrains ?? null } },
    };
  }
  // [FORM RUNS] A proposal the adopter's validator cannot run is not put to the user to confirm either: a
  //   yes to it confirms nothing that can be compared. A real model proposed {"pattern": …} with no
  //   "type", the seller confirmed it, the strict validator refused it, and the condition stayed
  //   unverified until the run ran out of asks. Taken as no form ([NO FORM]), the proposal and why kept.
  //   The form is not mended: a "type" added by code would be a form nobody proposed. A check that
  //   fails is not a pass. Format checking is code's, against the declared dialect (3.3, 6.3).
  const cannotRun = declared_by === "user" && proposal
    ? await safeHook(h.checkFormRuns, [{ compare: proposal.compare ?? null, constrains: proposal.constrains ?? [] }],
        e => `the check failed: ${e?.message ?? String(e)}`)
    : null;
  if (typeof cannotRun === "string" && cannotRun !== "") {
    return {
      ...item,
      compare: null,
      form_none: { why: `the form proposed cannot be run by the validator (${cannotRun}), so the user approves it for the values shown`,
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
    // Until it is confirmed, the proposal's slots are what its words are about. Used only to keep a
    //   value out of the condition's own words ([LIMIT WORDING]) — the direction that asks.
    constrains: Array.isArray(proposal?.constrains) ? proposal.constrains : (item.constrains ?? []),
    compare: null,
    form_pending: { key },
  };
}

// A provider line in its translated form ([TRANSLATED FORMS]): the kept translation, or a new one written
//   now and kept. Never pending: the line is compared in this run, or it is unverified (form_untranslated).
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
    const bad = validateForm({ declared_by: "provider", label }, form);
    if (bad) return untranslated(bad);
    rec = {
      kind: FORM_TRANSLATION_KIND, key, tool: tool ?? null, label: label ?? "", wording,
      line_hash: ruleHash(`[${label ?? ""}] ${wording}`), form, status: "translated",
      translated_by: typeof proposed.by === "string" && proposed.by !== "" ? proposed.by : null, at: h.now(),
    };
    await h.storage.persist(key, rec);
  } else if (validateForm({ declared_by: "provider", label }, rec.form)) {
    return untranslated(`the kept translation does not fit the line: ${validateForm({ declared_by: "provider", label }, rec.form)}`);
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

// [ALSO MEASURED] A [Verify] line about a value the user can give and the system can also measure
//   (4.2.1). Unless its sentence says whether the system's value counts, the same line can be put into a
//   different form each time it is translated: with a real model, "The location is the place the seller
//   names" became user_approval, value_source or no form, from one run to the next, where the same line
//   for the item, which is not measured, never changed. The translation is kept once and then used as it
//   is, so the mark is for whoever reads the kept forms: does the form (text) say what the sentence
//   means? The mark changes no verdict, and is worked out on every read, from the kept form and the
//   names the system can measure now; it is not kept with the translation.
//   A [Required] line is not marked: its label already says only the system's value counts.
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

// Why a proposed form cannot stand for a user's condition, or null when it can ([UNFIT FORM]). A user's
//   condition is compared as a measurement, as the adopter's own kind, or as a schema on the value of a
//   field it constrains; user_approval is [NO FORM], handled before this.
function unfitUserForm(form) {
  const c = form?.compare;
  if (!c || typeof c !== "object" || Array.isArray(c)) return "no comparison";
  if (c.kind === "value_source") return "who gives a value is a provider's line";
  if (c.source === "measured_data") return typeof c.measure === "string" && c.measure ? null : "a measurement with no name";
  if (typeof c.kind === "string") return null;   // the adopter's own kind, compared by its validator
  const on = Array.isArray(form.constrains) ? form.constrains.filter(n => typeof n === "string" && n) : [];
  return on.length ? null : "a check on no value";
}

// [FORM IN WORDS] What a form checks, written from the form alone, for whoever confirms it (3.3: shown
//   with the original). Deterministic: the same form always reads the same, and a form this library
//   does not read says so instead of guessing. The kinds:
//     value_source     who may give the slot's value ([VALUE SOURCE])
//     user_approval    the user confirms it each time, for the values shown ([APPROVAL BINDING])
//     a measurement    { source: "measured_data", measure, schema } — the adopter's validator compares
//     a value schema   a JSON Schema the constrained slot's value must satisfy — likewise
//   label is the line's ("Required", "Verify", or "" for a user's condition).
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
  if (c.source === "measured_data" && typeof c.measure === "string") {
    return `holds only when the system measurement ${c.measure} ${describeSchema(c.schema)}. A measurement that cannot be read leaves it unconfirmed, and the run does not execute.`;
  }
  if (typeof c.kind === "string") return `a form of kind ${JSON.stringify(c.kind)}, compared by the adopting system's own code: ${stableJson(c)}`;
  return on
    ? `holds only when ${on} ${describeSchema(c)}`
    : `a check that names no value to compare: ${stableJson(c)}`;
}

// [TRANSLATED FORMS] for the adopting system: each labelled line of a tool's description with the form
//   kept for it, or null when it has not been translated yet. The same lookup the gate makes, so the forms
//   can be read and audited outside a run.
//   measurements: the names the system can measure. Given, a line about a value the system can also
//   measure carries review ([ALSO MEASURED]), as in a run.
async function readTranslatedForms(storage, toolDefinition, { measurements = [] } = {}) {
  const h = { storage };
  const out = [];
  for (const l of labelledLines(toolDefinition?.description)) {
    const key = formTranslationKey({ tool: toolDefinition?.name ?? null, label: l.label, wording: l.text });
    const t = await loadFormTranslation(h, key);
    const rec = t && !t.unavailable ? t : null;
    const review = rec?.form ? alsoMeasuredReview(l.label, rec.form, measurements) : null;
    out.push({ label: l.label, wording: l.text, key, form: rec?.form ?? null, translated_by: rec?.translated_by ?? null,
               text: rec?.form ? describeForm(rec.form, l.label) : null, ...(review ? { review } : {}) });
  }
  return out;
}

// The confirmation itself. CONTRACT: request is an entry of gate.form_approvals (or the same fields);
//   form is { compare, constrains: string[], description? }; approved_by names who confirmed it. The
//   key is recomputed from the request's words — a request edited to point elsewhere confirms the
//   words it carries, not the key it claims.
//   compare must be an object: a form with nothing to compare is { kind: "user_approval" } — the user
//   confirms it holds, each time, for the values shown ([APPROVAL BINDING]).
// POLICY: who may confirm is the adopting system's to enforce (the provider for a provider line, the
//   user for their own condition). This records who did; it cannot check identity.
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

// [USER CONDITIONS] 4.4: the user checklist is made at instruction time, from the trusted part of
//   the instruction, and a condition the user states while answering joins it. The model finds the
//   words (extractUserConditions); the gate checks they are there, in a segment the user typed, the
//   same check as C2 (checkC2Claim). A condition whose words cannot be found is NOT dropped — a
//   condition only adds reasons not to execute, so a stated one lost costs more than a mistaken one
//   kept. It becomes an item like the others, and confirming its form is the user saying it is theirs.
//   Ids are the words' hash, so the same words are the same item from one round to the next.
//   An item the caller already passed (a standing setting, 4.4) with the same words is not repeated.
//   The extraction is a check of its own (value_checks, kind "extraction"): a hook that threw is
//   unverified, and the run goes to definition repair — the user's limits are not known to be absent.
//   [READ ONCE] Within a unit, words already read are not read again. The conditions an earlier round of
//   this unit took are carried from its record (unitHistory), and the hook's claims about segments before
//   that round's read_through are set aside; with no new segment the user typed, the hook is not called.
//   A real model asked the same words again split them differently ("Nothing after 8pm" and "public places
//   only" in one round, both in one quote in the next), and the confirmations given for the first items
//   then belonged to items no longer there.
//   [LIMIT] A condition the user takes back later ("8pm is fine after all") is new words: it is read, but
//   nothing removes the condition carried. Kept on purpose: removing one on a reading of the user's words
//   would be a guess, and a condition only adds reasons not to execute.
//   [WITHDRAWN] A condition the user takes back is not dropped on a model's reading. The extractor reports
//   it with the words that take it back (withdrawn_by); the gate checks both are the user's words, the
//   taking back after the condition, and asks the user to confirm (question kind "withdraw"). Confirmed,
//   the item stays in the record as "withdrawn" and is not compared; declined, it is compared as before.
//   Until then it counts as unverified. A condition only adds reasons not to execute, so taking one away
//   is the user's to confirm, as a value read from their words is.
//   BREAKS: drop a condition the extractor leaves out and a withdrawal and a miss read the same in the
//     record: the condition is simply not there.
function locatedWithdrawal(claim, condAt, instruction) {
  const w = claim?.withdrawn_by;
  if (!w || typeof w !== "object") return null;
  const at = checkC2Claim({ value: w.quote, segment_index: w.segment_index, span: w.span }, instruction);
  if (!at.ok) return { bad: `the words taking it back are not located: ${at.why}` };
  if (condAt && (at.located_at.segment_index < condAt.segment_index ||
      (at.located_at.segment_index === condAt.segment_index && at.located_at.span[0] < condAt.span[1]))) {
    return { bad: "the words taking it back come before the condition" };
  }
  return { quote: w.quote, located_at: at.located_at, status: "proposed" };
}
async function userConditionsFromInstruction(h, instruction, mcpTool, existing, carried, answers = {}) {
  const FAILED = Symbol("failed");
  const segs = Array.isArray(instruction) ? instruction : null;
  const from = segs && Number.isInteger(carried?.read_through) && carried.read_through <= segs.length ? carried.read_through : 0;
  const readThrough = segs ? { read_through: segs.length } : {};
  const check = (status, note) => [{ id: "user_conditions", kind: "extraction", slot: null, status,
    source: status === "checked" ? "instruction" : null, note, ...readThrough }];
  const seen = new Set((existing ?? []).map(i => foldActionText(i?.stated_as ?? i?.description ?? "")));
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
        located_at: it.located_at ?? null, ...(it.unlocated ? { unlocated: it.unlocated } : {}),
        ...(it.form_none ? { form_none: it.form_none } : {}),
        ...(it.withdrawal ? { withdrawal: it.withdrawal } : {}),
      });
    }
    if (!segs.slice(from).some(s => s?.trust === "user")) {
      return { items: settleWithdrawals(kept, answers),
               checks: check("checked", `${kept.length} condition(s) carried from words already read; nothing new from the user since segment ${from}`) };
    }
  }
  const out = await safeHook(h.extractUserConditions, [instruction, mcpTool], e => ({ [FAILED]: e?.message ?? String(e) }));
  if (out === undefined) return { items: settleWithdrawals(kept, answers), checks: [] };   // not wired: nothing extracted, and unsafeDefaults says so
  if (out?.[FAILED]) return { items: settleWithdrawals(kept, answers), checks: check("unverified", `extractUserConditions failed: ${out[FAILED]}`) };
  if (out?.none === "absent") return { items: settleWithdrawals(kept, answers), checks: check("checked", kept.length ? `${kept.length} condition(s) carried; none new` : "no condition stated") };
  if (!Array.isArray(out)) return { items: settleWithdrawals(kept, answers), checks: check("unverified", "extractUserConditions returned neither a list nor { none: \"absent\" }") };
  const items = [...kept];
  let setAside = 0;
  const badWithdrawals = [];
  for (const claim of out) {
    if (from > 0 && Number.isInteger(claim?.segment_index) && claim.segment_index < from) {
      // Words already read. Only a taking back in the new words is news: it goes to the carried item.
      const target = typeof claim?.quote === "string" ? kept.find(i => foldActionText(i.stated_as) === foldActionText(claim.quote)) : null;
      const w = target && claim?.withdrawn_by?.segment_index >= from ? locatedWithdrawal(claim, target.located_at, instruction) : null;
      if (w && !w.bad && target.withdrawal?.status !== "confirmed" && target.withdrawal?.status !== "proposed") {
        target.withdrawal = w;
      } else {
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
    items.push({
      id: `uc:${ruleHash(quote)}`, description: quote, stated_as: quote,
      constrains: Array.isArray(claim.constrains) ? claim.constrains.filter(s => typeof s === "string") : [],
      compare: null, extracted: true,
      located_at: located.ok ? located.located_at : null,
      ...(located.ok ? {} : { unlocated: located.why }),
      ...(w && !w.bad ? { withdrawal: w } : {}),
    });
  }
  const fresh = items.length - kept.length;
  const bad = badWithdrawals.length ? `; ${badWithdrawals.length} taking back not kept (${badWithdrawals.join("; ")})` : "";
  return { items: settleWithdrawals(items, answers), checks: check("checked", (from > 0
    ? `${kept.length} condition(s) carried, ${fresh} taken from the user's new words` +
      (setAside ? ` (${setAside} claim(s) about words already read set aside)` : "")
    : `${items.length} condition(s) taken from the user's words`) + bad) };
}
// The user's answers about the items themselves, kept with them so a later round of the unit carries
//   them and does not ask again. A withdraw question: yes confirms, no declines. A proposed form the user
//   said no to ([FORM DECLINED]): the item becomes one no form fits, approved for the values shown.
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

// [APPROVAL BINDING] 6.3: an approval is bound to {slot_id, value}, is void when the value changes, and
//   its record keeps the set of slots shown with it. Bound here to the item's version as well (6.1): an
//   approval of a rule that has since changed is an approval of something else.
//   An answer is { answer: true|false, shown: { <slot>: <value as shown> }, rule_hash } — what the gate
//   put in the question (gate.unverified_checklist[].approve, gate.unverified_provider[].approve). A
//   bare true/false names no values, so it counts only for an item that constrains no slot, and only
//   when the rules have not changed since it was given.
//   Returns null when there is no answer, { ok: true, answer, approval } when it holds, { ok: false, why }
//   when it does not.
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
  return { rule_hash: item?.rule_hash ?? null, shown };
}

// [OPTIONAL] A model's proposal for the comparable form of one condition. Shown to the declarer with
//   the words; it confirms nothing. CONTRACT: { compare, constrains, description? }, or null (looked: no
//   form fits — a user's condition is then approved by the user for the values shown, [NO FORM]), or
//   undefined (no proposal). A provider line reads null and undefined alike: untranslated.
//   Called with ({ declared_by, label, wording, mcpTool, constrains }).
function proposeComparableForm() {
  return undefined;
}

// [OPTIONAL] [FORM RUNS] Whether the adopter's validator can run a form proposed for a user's condition,
//   before the user is asked to confirm it. CONTRACT: null when it runs (or the adopter has no view), a
//   reason string when it cannot. Called with ({ compare, constrains }). A throw is read as cannot.
//   Unwired: no view, and the proposal is put to the user as before.
function checkFormRuns() {
  return null;
}

// [OPTIONAL — on UNSAFE_DEFAULT_HOOKS] The conditions the user stated in the instruction (4.4), as
//   located claims. CONTRACT: [{ quote, segment_index, span, constrains? }] — quote copied from one
//   trust:"user" segment, span its half-open range there — or { none: "absent" } (looked, none), or
//   undefined (no report). Do not throw for "none".
//   A condition the user later took back is still reported, with withdrawn_by: { quote, segment_index,
//   span } — the words that take it back, located like the condition ([WITHDRAWN]). Never left out.
//   Unwired, a limit the user typed becomes an item only if the caller builds it: "nothing after 8pm"
//   in the instruction and no item means the gate does not know it was said.
function extractUserConditions() {
  return undefined;
}

// 5. Running preflight

// backstop — the last layer for failures that per-hook demotion cannot catch. Returns a recordable state even when something blows up.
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

// NOTE: there is no agentPolicy input. The gate compares declared conditions against the state of the
//   world at execution time; it does not judge the actor's permission, which belongs to the executing
//   party or the policy layer. An input the gate accepts but never compares is the exact shape this
//   specification exists to rule out, so it is absent rather than carried unread.
//   A policy that must gate execution is declared as a checklist item: it becomes a slot and is
//   compared like any other.
async function runPreflightInner(h, { userId, instruction, toolCall, mcpTool: mcpToolIn, preSetData, fixedPreSet, user_action_name, measured_data: measuredIn, priorExecutionState, userChecklist, userAnswers: userAnswersIn, checklistAnswers: checklistAnswersIn, intent_attempt, tool_attempt, ask_attempt, lookup_attempt, checklist_digest_at_instruction }) {
  // Each item carries the version it is judged under (6.1), written by the gate, over anything the
  //   caller put there: its label, its wording, its comparison form.
  //   Reassigned once below, when the conditions the user stated in this instruction join it (4.4).
  const withUserHash = items => items.map(i => (i && typeof i === "object" && !Array.isArray(i))
    ? { ...i, rule_hash: itemRuleHash(i, i.stated_as ?? i.description) } : i);
  let checklist = withUserHash(userChecklist ?? []);
  // The user's answers, read by the gate from the user's own words ([REPLIES]): approvals of items, and
  //   values the user approved. Each approval is bound to what it approved before it counts ([APPROVAL
  //   BINDING]); hooks only ever see the ones that hold.
  let checklistAnswers = {};
  let userAnswers = {};
  // Ceilings on the two resolution routes that can be retried (4.5: asking the user and the system
  //   lookup both have one; the adopting system sets it). Counted by the gate from this unit's own
  //   records ([UNIT HISTORY]); the caller's count is read too, and the larger one counts — a caller
  //   can bring "exhausted" forward, never push it back. Absent or malformed = 0.
  //   D4: one count per route per action, not per slot — the same shape as intent_attempt.
  let askAttempt = Number.isInteger(ask_attempt) && ask_attempt >= 0 ? ask_attempt : 0;
  let lookupAttempt = Number.isInteger(lookup_attempt) && lookup_attempt >= 0 ? lookup_attempt : 0;

  // Asks already spent on the Fixed checklist. Absent or malformed = 0.
  // NOTE: caller-supplied and the library DOES read it, unlike input.tool_reselected_by_user.
  //   Direction is why: a larger value only brings "exhausted" forward, never produces "execute". Not a bypass.
  //   POLICY: the caller must carry it. These records have no action_key and pile under
  //     UNKEYED_RECORD_KEY, so storage cannot supply the count either.
  const attempt = Number.isInteger(intent_attempt) && intent_attempt >= 0 ? intent_attempt : 0;
  // Same rules for the Tool gate. Counted separately — see TOOL_ATTEMPT_LIMIT. Unlike the intent gate's,
  //   these records have a key, so the gate counts them too ([UNIT HISTORY]).
  let toolAttempt = Number.isInteger(tool_attempt) && tool_attempt >= 0 ? tool_attempt : 0;

  // Step 0: checklist id check. ABOVE every gate that talks to the user — a pure configuration defect,
  //   independent of instruction and mcpTool. Asking first makes the user restate twice for a fault
  //   present since the first call.
  //   BREAKS: no id means no key to reattach the ask_user answer to.
  //   NOTE: action_key/phase are null here (runs before Fixed). The trade for failing early: no lineage.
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
  //   user_action_name, which only the tool gate reads. Refused, not ignored: ignored, a caller that
  //   relied on the fallback sees its requests start asking with nothing saying why.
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
  //   them sees its runs change with nothing saying why.
  //   mcpTool        the gate reads the tool's definition itself, from the provider ([TOOL DEFINITION])
  //   measured_data  the gate measures when it needs a value, with what it has settled ([MEASURE])
  //   userAnswers / checklistAnswers  a reply is the user's words, appended to the instruction ([REPLIES])
  const retired = [
    ...(mcpToolIn !== undefined ? ["mcpTool (the gate reads the definition through readToolDefinition)"] : []),
    ...(measuredIn !== undefined ? ["measured_data (the gate measures through measure, with the values it settled)"] : []),
    ...(userAnswersIn !== undefined ? ["userAnswers (a reply is the user's words in the instruction)"] : []),
    ...(checklistAnswersIn !== undefined ? ["checklistAnswers (an approval is the user's words in the instruction)"] : []),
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
  // The tool call the model made. The gate runs on it: which tool, from its name; what the model put in
  //   its arguments is recorded and never read as a value (5.2: a value the model read is not a source).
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
  // id: the model's id for this call, as its result goes back under it. Calls made side by side are told
  //   apart by it: the executing side reads the verdict for its own call, not the latest under the key.
  const tool_call = { name: toolCall.name, arguments: toolCall.arguments ?? null, id: toolCall.id ?? null };

  // Step 1: settle Fixed. Hook failures do not throw — they come back as issues.
  //   BREAKS: move this later and later returns record no action_key, severing the lineage.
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
        // Equal to the next call's → +1. Unequal is NOT permission to reset (rule 2).
        intent_fingerprint: intentFingerprint(instruction),
        // null encodes rule 3: no value to auto-retry with.
        next_intent_attempt: exhausted ? null : attempt + 1,
        _diag: { issues: fixedIssues, attempt, limit: INTENT_ATTEMPT_LIMIT },   // Logs only — carries hook error text
      },
      // ask_user re-entry: raise intent_attempt and call again with the new instruction. Not userAnswers —
      //   C1/C2 are not required fields and have no key to attach an answer to.
      // exhausted: leave the gate; resolve in conversation. Re-entry is a NEW request at attempt 0.
      //   POLICY: resetting the counter every turn restores the loop this ceiling exists to stop.
      // [LIMIT] These records are not linked to the request that follows. They have no action_key (no C2)
      //   and sit under UNKEYED_RECORD_KEY; the request settled afterwards in conversation is recorded
      //   under its own key. Under that key, a request that was refused twice and settled in conversation
      //   reads as one that passed on the first attempt. Kept apart on purpose: nothing in the next
      //   request says it is this one, and linking them would be a guess. Reconstructing the path means
      //   reading the unkeyed bucket alongside, by user and time.
      execution_decision: exhausted ? "exhausted" : "ask_user",
      reason: `${exhausted ? "exhausted" : "ask_user"}: fixed undetermined (${fixedIssues.map(i => `${i.slot}:${i.code}`).join(", ")}) attempt=${attempt}/${INTENT_ATTEMPT_LIMIT}`,
      timestamp: h.now(),
    };
  }

  // NOTE: if the same instruction is classified "scheduled" again on the trigger re-run, it waits forever.
  //   Carrying trigger context in the input so it lands on immediate is the adopting system's job.
  const phase = fixed.c1_when_case === "immediate" ? "at_trigger" : "at_instruction";

  // A key cannot be invented. On failure: action_key null, hold, and the record lands under
  //   UNKEYED_RECORD_KEY — the same fallback the fixedIssues path uses.
  //   BREAKS: unwrapped, a throw reaches the backstop as gate: null, which has no way back.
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
  //   many times each route was tried. 4.5: a route that reached its ceiling has finished and is not
  //   tried again — so the count is the gate's, from the record, not a number the caller hands back.
  //   And 4.6: the model asks, code judges — a reply counts only for a question the gate asked ([REPLIES]).
  //   Read with storage.list. A storage without it cannot show what was asked: no reply counts
  //   (fail-closed) and the counts are the caller's.
  //   CONTRACT: the key is the unit's across rounds. A key unique per round shows the gate a unit that
  //   was never asked anything.
  const history = await unitHistory(h, action_key, phase);
  if (history.available) {
    askAttempt = Math.max(askAttempt, history.ask_attempts);
    lookupAttempt = Math.max(lookupAttempt, history.lookup_attempts);
    toolAttempt = Math.max(toolAttempt, history.tool_attempts);
  }

  // [TOOL DEFINITION] Read now, from the provider, for the tool the model called. Everything below —
  //   the provider's lines, the slots, the formats — comes from this definition and nothing else.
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
  //   [CHECKLIST DOCUMENTS] With documents, the hash covers the lines that apply, each with its document,
  //   and documents names them; a definition without documents hashes as before.
  const fromDocuments = checklistLines(mcpTool.name, mcpTool.checklist);
  const tool_definition = { name: mcpTool.name,
    hash: ruleHash(stableJson({ description: mcpTool.description ?? null, inputSchema: mcpTool.inputSchema ?? null,
      ...(Array.isArray(mcpTool.checklist) ? { checklist: fromDocuments.map(l => [l.document, l.label, l.text]) } : {}) })),
    schema_hash: schemaHash,
    ...(Array.isArray(mcpTool.checklist) ? { documents: [...new Set(fromDocuments.map(l => l.document))] } : {}) };
  const toolFacts = { tool_call, tool_definition };

  // [REPLIES] What the user's words say about the questions this unit asked. A form the user confirmed
  //   is kept now, so the condition is compared in it in this run.
  const replies = await readUserReplies(h, instruction, history);
  userAnswers = replies.userAnswers;
  checklistAnswers = replies.checklistAnswers;
  const answerChecks = [...replies.checks];
  // [FORM FIELDS] Values typed into fields: taken only for a value question asked before them, one line,
  //   not empty. Any other is not taken, and the record says so. The latest field for a slot is the one.
  const formValues = {};
  for (const [i, seg] of (Array.isArray(instruction) ? instruction : []).entries()) {
    if (seg?.trust !== "user" || typeof seg.field !== "string" || typeof seg.text !== "string") continue;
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
  //   userConditionsFromInstruction). Kept with the item, not under the form's key: it holds for this
  //   unit, and the next request proposes again.
  const declinedForms = {};
  for (const f of replies.forms) {
    if (f.answer === false && typeof f.question?.id === "string") {
      declinedForms[f.question.id] = { form: f.question.form ?? null, answered_at: f.located_at ?? null };
    }
    if (f.answer !== true) continue;
    const q = f.question;
    try {
      await recordFormDecision(h, { declared_by: "user", tool: mcpTool.name, user_id: userId ?? null, label: "",
        wording: q.wording }, { form: q.form, approved_by: `user:${userId ?? ""}` }, "approved");
    } catch (e) {
      answerChecks.push({ id: `${q.target}:confirm`, kind: "answer", target: q.target, slot: null, item: q.id ?? null,
        status: "unverified", source: null, note: `the confirmed form could not be kept: ${e?.message ?? String(e)}` });
    }
  }

  // [CORE] Step 1-0: Tool determination gate. Must sit above getRequiredFields/getAdvisoryNotes.
  //   The verdict is the hook's; everything around it is not. Reaching lookupField at all depends on this.
  //   BREAKS: move it lower and an undetermined Tool's required/description ride into the gate.
  // [CALLER CONTRACT] The tool arrives already selected — the model called it (toolCall) — and the gate
  //   read its definition above. There is no selection hook here, and c3 only records toolCall.name. The
  //   gate checks the selection against C2, the act the user named; it never learns how it was chosen.
  // The record decides when it names this C2 (4.1.1); otherwise the hook judges. C2 itself never comes
  //   from the record — it was settled from the user's words above, or this line is not reached.
  // The hook is handed the tool as a model is given it (toolsForModel): its name, its prose, its input
  //   schema, and none of the provider's labelled lines. This question is whether the act the user named
  //   is what the tool does; the lines are judged below, by the gate. A real model handed the lines
  //   answered them here instead ("the request names no time or location"), and refused the match.
  const fromRecord = matchFromUserActionName(fixed.c2_user_action_name, mcpTool?.name ?? null, user_action_name);
  const toolAsShown = mcpTool && typeof mcpTool === "object" ? toolsForModel([mcpTool])[0] : mcpTool;
  const matchResult = fromRecord.result ?? await safeHook(h.confirmToolNameMatchesIntent, [fixed.c2_user_action_name, toolAsShown],
    e => ({ approved: false, reason: `hook_error: ${e?.message ?? String(e)}` }));
  const matchedBy = fromRecord.result ? "record" : "judgment";
  // Shape is checked too. undefined and missing fields are also not approved — a hook's silence is not approval.
  const c3Approved = matchResult?.approved === true;
  const c3Reason = matchResult?.reason ?? (c3Approved ? null : "hook did not return { approved, reason }");
  // Recorded on both paths, from the same expression the gate branches on — record and decision cannot
  //   disagree. Approval used to be silent: only refusals left a trace, so "why did it run with this Tool"
  //   had no answer.
  //   BREAKS: read c3_match.approved as permission downstream and it is a bypass switch. It records what
  //     was decided here; it does not carry the decision forward.
  // NOTE: reason is the hook's text, stored verbatim in a keyed bucket. No masking hook exists.
  // matched_by: which half decided. "record" is a lookup; "judgment" is the hook reading prose (8.1).
  fixed.c3_match = { approved: c3Approved, reason: c3Reason, matched_by: matchedBy,
                     ...(fromRecord.note ? { record_note: fromRecord.note } : {}) };
  if (!c3Approved) {
    // ask_user until the ceiling. Undetermined is something to ask about, not a defect.
    // NOTE: an ask/hold choice, not a verdict on the selection. "Chose wrong" and "not yet settled" are
    //   indistinguishable here — the selection was never seen. They separate by comparing
    //   _diag.candidate_tool across attempts under one action_key, which happens outside.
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
      // ask_user re-entry: raise tool_attempt and call again with the model's NEW tool call. The user's
      //   restatement feeds the reselection; it is not an answer to attach to a field. A different tool is
      //   a different unit (its own key), and the records of this one stay as they are.
      // exhausted: leave the gate; settle it in conversation. Re-entry is a NEW request at attempt 0.
      //   POLICY: the caller carries the count. Resetting it every turn restores the loop this ceiling stops.
      execution_decision: toolExhausted ? "exhausted" : "ask_user",
      reason: `${toolExhausted ? "exhausted" : "ask_user"}: tool undetermined (${c3Reason}) attempt=${toolAttempt}/${TOOL_ATTEMPT_LIMIT}`,
      timestamp: h.now(),
    };
  }

  // ── Everything below is reached only after the Tool is determined ───────────
  // [CALLER CONTRACT] / [ask_user re-entry] / [Re-ask ceiling] — see APPENDIX.

  // Step 2: Provider Checklist — separate enforceable from advisory
  const advisoryNotes = await h.getAdvisoryNotes(mcpTool);
  // Declared conditions. Obtained from the tool, not from input: the provider declares these, and
  //   per 4.4 the provider checklist comes from the tool's own declarations once the tool is settled.
  //   A failure here returns one item with a null label, which routes to definition_repair. Fail-closed:
  //   a crashed condition fetch must not look like a tool that declares no conditions.
  const rawProviderConditions = await safeHook(h.getProviderConditions, [mcpTool],
    e => [{ id: null, label: null, note: `getProviderConditions failed: ${e?.message ?? String(e)}` }]);
  //   Normalized here rather than at the loop: the at_instruction records carry this array too, and a
  //   hook that returns a non-array would otherwise put null in provider_checklist, which already means
  //   "no decision made". Two meanings on one value is how a record stops being readable.
  //   Each carries its version (6.1), written by the gate.
  // [TRANSLATED FORMS] A labelled line read from the description is compared only in a comparable form
  //   (4.2.1, 3.3): the translation kept for its words, or one a model writes now and the gate keeps. A
  //   line that cannot be translated is unverified (definition_repair). [Notice] needs no form.
  //   The user's own conditions are still confirmed by the user ([CONFIRMED FORMS]): their requests go
  //   back in gate.form_approvals and are asked in conversation.
  const formRequests = [];
  const providerConditions = [];
  for (const c of (Array.isArray(rawProviderConditions) ? rawProviderConditions : [])) {
    providerConditions.push(c && typeof c === "object" && !Array.isArray(c)
      ? await withConfirmedForm(h, c, { declared_by: "provider", tool: mcpTool?.name ?? null, userId, mcpTool }, formRequests)
      : c);
  }

  // [USER CONDITIONS] The conditions the user stated in this instruction join the user checklist
  //   (4.4: made at instruction time, from the trusted part of the instruction). See extractUserConditions.
  const extraction = await userConditionsFromInstruction(h, wordsOnly(instruction), mcpTool, checklist, history.conditions,
    { withdrawals: replies.withdrawals, declinedForms });
  const extractionChecks = extraction.checks;
  const extractedItems = [];
  for (const it of extraction.items) {
    extractedItems.push(await withConfirmedForm(h, it, { declared_by: "user", tool: mcpTool?.name ?? null, userId, mcpTool }, formRequests));
  }
  checklist = withUserHash([...checklist, ...extractedItems]);
  // Each provider condition carries its version (6.1), written by the gate after its form is attached.
  for (let i = 0; i < providerConditions.length; i++) {
    const c = providerConditions[i];
    if (c && typeof c === "object" && !Array.isArray(c)) providerConditions[i] = { ...c, rule_hash: itemRuleHash(c, c.description) };
  }

  // [VERSION] 6.1: the record says which checklist a verdict was made under, and a changed checklist
  //   voids earlier verdicts made under it — they are judged again, not re-checked. One digest over
  //   every item's version, provider and user alike.
  //   At the trigger, a deferred run carries the digest it was scheduled under (deferred_input). When it
  //   differs, the record says so (checklist_changed), and an approval given under a rule that has since
  //   changed does not count: each approval is bound to the version of its item ([APPROVAL BINDING]),
  //   so the approvals of the changed items are voided and the others stand. The values the user gave
  //   are kept: a value is the user's statement, not a verdict, and every check on it runs again here.
  //   The input schema is part of it: a format or a required value the provider changed is a changed rule.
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

  // [MEASURE] Every measurement of this round goes through here: the port is called with the values
  //   settled so far, and each call is recorded (measurements). The same measurement with the same
  //   settled values is read once per round; nothing is carried to the next round.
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
                userChecklist: checklist,   // read by resolveField: does a range exist for a slot settled at execution (3.3)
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

  // [QUESTIONS] What the model is given to ask the user, when the decision is ask_user. The model writes
  //   the question, in conversation, from this list and the provider's lines about each value; the user
  //   answers in words ([REPLIES]). Three kinds, each with a target the reply names:
  //     value         a blank. With a candidate when there is one — a model's reading of the user's words
  //                   in the slot's declared form (proposeValue), or a value from an earlier execution —
  //                   shown for the user to approve. A candidate that fails the slot's format is not shown
  //                   (value_checks, kind "candidate").
  //     approve       an item the user approves, for the values shown with it
  //     confirm_form  a condition the user stated, shown with what it would check, for the user to confirm
  //   question_block is what code writes for the user to see with the model's question: each value as it
  //   will be used, rendered by code ([RENDERED VALUES]). A yes approves exactly what was shown there.
  //   [SHOWN TOGETHER] waitingItems: items the user approves (no form fits, or kind user_approval) that
  //   wait on a blank. When this question shows a value for every blank one waits on, the item is asked
  //   in the same question, for those values (4.6: several items at once). The approval is bound to them
  //   (6.3): if the user settles another value, it is void and the item is asked again. Without this,
  //   a yes to the value only made the item askable, and it took the next question; a real model's run
  //   ran out of asks on "between 1pm and 6pm" after the seller had said "Saturday 3pm".
  async function buildQuestions({ askFields, approveItems, formItems, withdrawItems = [], values = [], waitingItems = [] }) {
    // [WITHDRAW ALONE] A condition the user's later words may take back is asked on its own, before
    //   anything else: removing it is a new declaration of the user's (3.5), and a yes is for it alone.
    //   Asked with the values, one short yes after several questions answered each of them, and a real
    //   model's run removed "Nothing after 8pm" on the yes the seller gave to the time and the place.
    //   The rest is asked in the next question, once this one is answered.
    if (withdrawItems.length > 0) { askFields = []; approveItems = []; formItems = []; waitingItems = []; }
    const questions = [], block = [], checks = [];
    const shownValues = {};
    for (const f of askFields) {
      const schema = ctx.fieldSchemas?.[f.name];
      // [LINES ON A VALUE] The provider's lines shown with a value question: those on who gives the value and
      //   what it must meet. A line compared against a measurement is not among them: what the system
      //   measures, no answer of the user's settles. A real model's form put "The sale must be agreed" on the
      //   time and the place, and the question asked the seller whether the order status showed agreed.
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
      return { id: it.id, description: it.description ?? it.stated_as ?? null, approve: { rule_hash: it.rule_hash ?? null, shown } };
    });
    for (const it of [...approveItems, ...shownWith]) {
      const shown = it.approve?.shown ?? {};
      const shown_text = Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, renderValue(v, ctx.fieldSchemas?.[k])]));
      questions.push({ target: `approve:${it.id}`, kind: "approve", id: it.id, label: it.label ?? null,
                       description: it.description ?? null, shown, shown_text, rule_hash: it.approve?.rule_hash ?? null });
      const vals = Object.entries(shown_text).map(([k, v]) => `${k} = ${v}`).join(", ");
      block.push(`${it.description ?? it.id}${vals ? ` — for ${vals}` : ""}`);
    }
    for (const r of formItems) {
      questions.push({ target: `form:${r.item_id}`, kind: "confirm_form", id: r.item_id, wording: r.wording,
                       form: r.proposal, text: r.proposal_text, key: r.key });
      block.push(`"${r.wording}" — will be checked like this: ${r.proposal_text}`);
    }
    // withdraw  a condition the user's later words take back, shown with those words: yes removes it.
    for (const it of withdrawItems) {
      questions.push({ target: `withdraw:${it.id}`, kind: "withdraw", id: it.id, stated_as: it.stated_as,
                       withdrawn_by: it.withdrawal.quote });
      block.push(`"${it.stated_as}" — remove this condition? (you said: "${it.withdrawal.quote}")`);
    }
    // [SETTLED] The values already settled that the model's call does not carry as they are: the model
    //   reads its own call, and a real model, its call saying "my usual spot" and the place settled from
    //   the seller's saved setting, asked the seller where that was, outside the gate. Not asked, not to
    //   be approved: what the gate holds, for the model to know.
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
  //   BREAKS: skip it for non-immediate work and a missing value surfaces at trigger time, with nobody to ask.
  // Sequential on purpose: parallel fires one LLM/measurement call per field at once (rate limits, cost).
  //   [MEASURE] Slots are looked up in an order that lets a measurement use the values settled before it
  //   ("the contact of the buyer on the listing the user named"): first the slots a measurement may not
  //   settle, then those it may settle alongside the user's own sources, then those only the system
  //   gives. Within each group, the schema's order.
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
    // NOTE: no ceiling here, same as the value gate. See [Re-ask ceiling] in APPENDIX.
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
  //   BREAKS: merge the two and an absent optional argument blocks execution.
  const byName = new Map(resolvedAll.map(f => [f.name, f]));
  const slotNames = new Set(slotSet.required);
  // A slot outside the candidate set was never looked up. Unknown, never assumed absent.
  //   It never went through routeFor, so its route is set here: definition_repair (4.5c). No user answer
  //   fixes a candidate set that skipped a required slot; whoever narrowed getCandidateSlots does.
  //   BREAKS: leave the route off — as this did — and the slot sits in no routed list, the gate reads
  //     clean, and the decision is execute with a required slot unknown (3.4).
  const fields = slotSet.required.map(name => byName.get(name) ?? {
    name, value: undefined, status: "unknown", source: null, origin_source: null,
    allowed_sources: null, route: "definition_repair", lookup_trace: [],
    pending_at_trigger: false, note: "slot was not in the candidate set", resolved_at: h.now(),
  });
  // [SAID OPTIONAL] An optional argument the user gave a value for is part of what the user asked for.
  //   When that value did not settle — the words are not in the field's form ("2pm this Saturday" for a
  //   date-time), a stored value says otherwise — the
  //   argument is a slot of this run: counted, and asked about like any blank. Left among the extras, as
  //   it was, it was neither asked about nor sent, and the run executed without a value the user had
  //   stated, with nothing in the record saying so.
  //   "Gave a value for": the user's words were found for it (lookup_trace instruction "found"). Not when
  //   the user then said there is none: that takes it back.
  //   An optional argument nobody gave anything for stays an extra: not asked, not counted, not sent.
  const saidOptional = f => f.status === "unknown" && !slotNames.has(f.name) &&
    !(f.lookup_trace ?? []).some(t => t.source === "user_answer" && t.result === "absent") &&
    (f.lookup_trace ?? []).some(t => t.source === "instruction" && t.result === "found");
  for (const f of resolvedAll) {
    if (!saidOptional(f)) continue;
    slotNames.add(f.name);
    fields.push({ ...f, optional: true });
  }
  const extra_fields = resolvedAll.filter(f => !slotNames.has(f.name));

  // The value checks (format, limit wording), from the field records. Common to both phases: a value
  //   whose format nobody could check is a declaration gap now, not at the trigger.
  const value_checks = [...valueChecksFrom(fields, extra_fields, ctx.fieldSchemas), ...extractionChecks, ...answerChecks];
  const valueCheckRepair = value_checks.filter(c => c.status === "unverified");
  const unverified_value_check_count = valueCheckRepair.length;
  const valueCheckRepairList = () => valueCheckRepair.map(c =>
    ({ id: c.id, kind: c.kind, slot: c.slot, note: c.note ?? null }));

  // Step 3-a: non-immediate branch — values now, conditions at trigger time.
  // CONTRACT: the scheduler must re-run runPreflight with deferred_input at trigger time.
  //   Passing a deferred record straight to executeIfReady violates the contract. Non-immediate means deferred, not skipped.
  // NOTE: passing here is a preliminary decision. requiredFields is a snapshot and may differ at trigger time.
  if (phase === "at_instruction") {
    holdUnroutedForRepair(fields);
    const unknownNow = fields.filter(f => f.status === "unknown");
    // Same routes as the immediate path, read from each slot. What blocks the scheduling is only what
    //   can be settled NOW: a blank the user can answer, while the user is still here, and a gap in a
    //   declaration, which waiting will not fill.
    //   10: a slot only the system can answer is NOT settled now. 4.5: only what was confirmed by asking
    //   is fixed at instruction time; the rest is checked again at the trigger, and system state is
    //   measured at execution time, not inherited (3.5). So it is excused to the trigger like
    //   pending_at_trigger, and the trigger-time gate routes it. A NULL slot is excused the same way:
    //   its sources are re-read at the trigger, and whether it prohibits is judged there (6.3).
    //   BREAKS: split on lookup_failed alone — as this once did — and a measurement-only slot reaches the
    //     user as a question on this phase while the immediate path correctly withholds it.
    const repairNow = unknownNow.filter(f => f.route === "definition_repair");
    const failedNow = repairNow.filter(f => f.lookup_failed === true);
    const gapsNow = repairNow.filter(f => f.lookup_failed !== true);
    const blocking = unknownNow.filter(f => f.pending_at_trigger !== true && f.route === "ask_user");
    const systemNow = unknownNow.filter(f => f.route === "system_lookup");
    const pendingCount = unknownNow.length - blocking.length - repairNow.length;
    const askExhaustedNow = askAttempt >= h.limits.ask;
    // Confirming a form is a declaration-time act (3.3), so it is settled now, while the user is here:
    //   the user's conditions ask; a provider line that could not be translated is a gap waiting will
    //   not fill.
    const userFormsNow = checklist.filter(i => i?.form_pending);
    const providerFormsNow = providerConditions.filter(c => c?.form_untranslated);
    // [APPROVED AT INSTRUCTION] 4.5: what is confirmed by asking the user is confirmed at instruction
    //   time, while the user is here. An item the user approves — a condition of theirs with no form to
    //   compare it in, a [Verify] line whose form is the user's approval — is asked now, for the values
    //   settled now. The yes is in the conversation the deferred run carries, and counts at the trigger
    //   while the values and the rule are the ones it was given for ([APPROVAL BINDING]); a value or a
    //   rule that changed by then is asked about again there. Every comparison stays the trigger's.
    //   Left to the trigger, as this did, the first question came when the call was due, with nobody
    //   there to answer it: the run asked to its ceiling and ended.
    //   Not asked now: an item about a value that is not settled yet. The blank is asked first, and a
    //   value the system gives at the trigger has nothing to show the user until then.
    //   A no is a finished check that prohibits (4.5): the run is held now, not scheduled to be held.
    const fieldsNow = new Map([...fields, ...extra_fields].map(f => [f.name, f]));
    //   Which items those are is read the way the trigger reads it: one whose form is the user's approval
    //   (form_none, kind user_approval), and one with no form at all that the adopter's own comparison
    //   leaves unverified for these values (the hook is asked, as at the trigger; its result is not a
    //   verdict here, only whether the user would be asked).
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
    for (const it of checklist) if (settledNow(it) && await leftToTheUser(it, h.verifyUserChecklistItem)) userApprovals.push(it);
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
    // The record's view of the items: what was asked or answered now is written on a copy. The items the
    //   deferred run carries stay as they were declared; the trigger judges them again from the replies.
    const approvalOf = new Map(approvalsNow.map(a => [a.it, a]));
    const withApprovalNow = items => items.map(it => {
      const a = approvalOf.get(it);
      if (!a) return it;
      return a.b?.ok
        ? { ...it, approval: a.b.approval, approved_at: "at_instruction" }
        : { ...it, ...(a.b ? { approval_voided: a.b.why } : {}), approval_asked_at: "at_instruction" };
    });
    const approveList = declared_by => approveNow.filter(a => a.declared_by === declared_by).map(a => a.it);
    // [Notice] lines go with what is asked now, too: the user is here now, and may not be when the call
    //   is due. The same hand-off as at the trigger: stated, not checked, and it blocks nothing.
    const disclosuresNow = providerConditions.filter(c => c && typeof c === "object" && normalizeProviderLabel(c.label) === "notice")
      .map(c => ({ id: c.id ?? null, description: c.description, declared_by: "provider", required_before_execution: true }));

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
            approveItems: approveNow.map(a => ({ id: a.it.id, ...(a.declared_by === "provider" ? { label: a.it.label } : {}),
              description: a.it.description ?? a.it.stated_as ?? null, approve: approvalPrompt(a.it, fieldsNow) })),
            formItems: formRequests.filter(r => r.proposal && userFormsNow.some(i => i.id === r.item_id)),
            withdrawItems: checklist.filter(i => i?.withdrawal?.status === "proposed"),
            values: [...fields, ...extra_fields] })
        : null;
      if (asked) value_checks.push(...asked.checks);
      // Block the scheduling itself (fail-closed). This is the last moment the user is present.
      // POLICY: can be changed to "schedule anyway, flagged unresolved" — a choice that accepts failure at trigger time.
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
          //   And the items the user approves now, for the values settled now ([APPROVED AT INSTRUCTION]).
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
      reason: `deferred: c1_when_case is "${fixed.c1_when_case}" — awaiting trigger (pending_at_trigger=${pendingCount})`,
      // The digest it was scheduled under goes with it, written by the gate after the hook, so the
      //   trigger run can tell whether the rules changed in between (6.1). A hook cannot drop it.
      deferred_input: {
        ...(await h.buildDeferredInput({ instruction, toolCall: tool_call, preSetData, userChecklist: checklist }) ?? {}),
        checklist_digest_at_instruction: checklist_digest,
      },
      timestamp: h.now(),
    };
  }

  // Step 3-b: [add in the adopting system] call permission, target resource existence, call quota, duplicate-execution check.
  //   These are trigger-time realities and cannot be seen in advance at instruction time.

  // Step 4: verify the User Checklist (immediate = right before execution, so check now)
  // Hook failure and anything other than verified demote to unverified. The hook cannot erase the id.
  //
  // The hook is handed the RESOLVED fields. The most common user item is a limit on a
  // value ("nothing after 8pm", "public places only"), and comparing one needs the value
  // the lookup actually settled on — which may have come from any of the five sources.
  // Without this the hook would have to redo the cascade itself, so such an item was not
  // implementable at all.
  // [APPROVAL BINDING] The answers that hold, as plain booleans: all a hook ever sees of an approval.
  //   One that does not hold is recorded where its item is (approval_voided), and the item is judged
  //   as if no answer had been given.
  const fieldsByName = new Map([...fields, ...extra_fields].map(f => [f.name, f]));
  const heldAnswers = {};
  for (const it of [...checklist, ...providerConditions]) {
    const b = it && typeof it === "object" ? boundAnswer(checklistAnswers?.[it.id], it, fieldsByName, checklistChanged) : null;
    if (b?.ok) heldAnswers[it.id] = b.answer;
  }
  const checklistCtx = { ...ctx, fields, extra_fields, checklistAnswers: heldAnswers };
  // Judges an approval for one item, records what happened, and says whether the gate decides it.
  //   The gate decides when the item has nothing else to compare: no form (compare null) or a form of
  //   kind user_approval. Otherwise the form decides, and a yes cannot override it.
  const judgeApproval = it => {
    const b = boundAnswer(checklistAnswers?.[it.id], it, fieldsByName, checklistChanged);
    if (b && !b.ok) voidedApprovals.push({ id: it.id, why: b.why });
    const decides = b?.ok === true && (it.compare === null || it.compare === undefined || it.compare?.kind === "user_approval");
    return { b, decides };
  };

  // A limit cannot be compared while the slot it limits is still UNKNOWN. That is not a
  // question for the user — they declared the rule; what is missing is the value, and the
  // value is already in the blank list. So an item waiting on an unknown slot is recorded
  // and NOT counted, and it becomes evaluable on the next round once the slot is filled.
  //   The gate verifies the claim rather than trusting it: the item must name a slot, and
  //   that slot must actually be unknown here. Otherwise "waiting" would be a bypass.
  const unknownNames = new Set(fields.filter(f => f.status === "unknown").map(f => f.name));
  // Every name this run actually looked up. A constrains entry outside this set names nothing, so
  //   the item cannot be compared against it — 6.3: a condition that cannot be compared stays
  //   unknown. Without this check a one-character typo in constrains produces a CLEAN verdict: the
  //   name is not in unknownNames, so nothing is pending, and the hook compares against a value the
  //   item was never about. The record then says the rule was confirmed.
  //   BREAKS: skip it and "nothing after 8pm" misspelt comes out verified with count 0.
  //   The addressee follows the declarer (7.1): a user item goes back to the user as a blank, and a
  //   provider condition is a broken declaration and goes to definition_repair (see Step 4-b).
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
    // A condition with no confirmed form is asked about first: confirming the form needs no value, and
    //   until it is confirmed there is nothing to compare.
    if (item.form_pending) {
      finalUserChecklist.push({ ...item, id: item.id, status: "unverified", source: null, note: pendingFormNote(item) });
      continue;
    }
    const targets = Array.isArray(item.constrains) ? item.constrains : [];
    const unknownTargets = missingTargets(targets);
    if (unknownTargets.length > 0) {
      // The user declared this rule against something that is not a slot of this call. No comparison
      //   is possible, and the fix is theirs: restate the limit. It counts, so it does not pass.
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
    // An item only about optional arguments nobody gave a value for: they are not sent, so there is
    //   nothing to compare it with (as for a provider's line on one). Not counted. With a settled value
    //   among its targets it is compared, on the values that are sent.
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
      // The user's own answer, bound to the values it was given for. A no is a finished check that
      //   prohibits (unmet), with the user as its source.
      finalUserChecklist.push({ ...item, id: item.id, status: approval.answer ? "verified" : "unmet",
        source: "user_answer", approval: approval.approval,
        note: approval.answer ? "the user approved it for the values shown" : "the user said it does not hold for the values shown" });
      continue;
    }
    // A form of kind user_approval (a standing item, or one confirmed earlier) has nothing to compute: it
    //   waits on the user's approval. Not handed to the comparison, which has no schema to run.
    if (item.compare?.kind === "user_approval") {
      finalUserChecklist.push({ ...item, ...voided, id: item.id, status: "unverified", source: null,
        note: "the user approves it for the values shown" });
      continue;
    }
    const out0 = await safeHook(h.verifyUserChecklistItem, [item, checklistCtx],
      e => ({ status: "unverified", source: null, note: `checklist verification hook failed: ${e?.message ?? String(e)}` }));
    const out = { ...(out0 ?? {}), ...voided };
    // Three outcomes, not two. "unmet" is a condition that WAS checked and prohibits
    // execution — the specification's hold. Collapsing it into "unverified" makes the
    // record say "not checked" about something that was checked and violated, and sends
    // the user a question they cannot answer: they declared the rule and broke it.
    //   A source is required for unmet, for the same reason a known value needs one.
    const st = out?.status === "verified" ? "verified"
             : (out?.status === "unmet" && out?.source) ? "unmet"
             : "unverified";
    finalUserChecklist.push({ ...item, ...(out ?? {}), id: item.id, status: st });
  }

  // Step 4-b: verify the Provider Checklist — the conditions the provider declared on this tool.
  // Same counting, different routing, and one status fewer. See [PROVIDER CONDITIONS] above.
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
      // [Notice] is something the user must be told before execution (3.3). It is not a condition to
      //   confirm, so it is not counted, and the user is not asked to acknowledge it. Gate it and "the
      //   user was told" becomes grounds for executing, which 3.3 rules out (a condition never creates a
      //   reason to execute), and 2.2 says that confirmation degrades into a click-through anyway.
      // Unlike advisory_notes this is structured and identified, and it is surfaced in gate.disclosures
      //   so the executing party cannot miss it. It is still not enforced: whether a sentence reached a
      //   human is not observable here.
      //   POLICY: telling it is the executing party's part (3.3). A tool that needs an acknowledgement
      //     asks for it itself, before the call; the gate does not.
      finalProviderChecklist.push({ ...base, status: "disclosure_required", source: null, route: null });
      continue;
    }

    // A labelled line that could not be put into a comparable form: nothing to compare. It is the
    //   declaration's gap whatever the label (4.5c) — the user is not asked to approve a rule nobody can
    //   compare ([TRANSLATED FORMS]).
    if (cond.form_untranslated) {
      finalProviderChecklist.push({ ...base, status: "unverified", source: null, route: "definition_repair",
        note: untranslatedNote(cond) });
      continue;
    }

    // [VALUE SOURCE] A condition on who may give a value. Its slot is its target; a malformed form is
    //   the declarer's to fix, whatever the label.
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

    // A condition cannot be compared while the slot it constrains is still UNKNOWN. Same reasoning as
    //   the user items above, and the same verification: the item must name the slot, and that slot
    //   must really be unknown here.
    const targets = sourceRule ? [sourceRule.slot] : (Array.isArray(cond.constrains) ? cond.constrains : []);
    // A constrains entry that names nothing is a broken declaration, and the provider wrote it, so
    //   it goes back to the provider whatever the label says. The user cannot answer for a field
    //   name in someone else's declaration.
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
    //   The lookup consulted only the permitted sources, so a settled value normally passes; the check
    //   is still made, against the field as recorded, so the condition's result is evidence rather than
    //   a consequence assumed. A NULL slot has no value to check: the slot's own NULL decides (6.3).
    let out;
    if (sourceRule) {
      const f = [...fields, ...extra_fields].find(x => x.name === sourceRule.slot);
      // An optional argument left unsettled is not sent, so there is nothing to check (a required one
      //   that is unknown was caught as pending above).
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
      // [Verify]: the user's approval is the means (3.3). Bound to the values shown and to this
      //   condition's version, it is decided here when there is nothing else to compare.
      const { b: approval, decides } = label === "verify" ? judgeApproval(cond) : { b: null, decides: false };
      if (decides) {
        out = approval.answer
          ? { status: "checked", source: "user_answer", approval: approval.approval, note: "the user approved it for the values shown" }
          : { status: "unmet", source: "user_answer", approval: approval.approval, note: "the user did not approve it for the values shown" };
      } else {
        // [MEASURE] A form that names a measurement is measured now, with every value this round settled,
        //   and the hook compares what came back (ctx.measurements). The hook never measures on its own.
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
        if (approval && !approval.ok) out = { ...(out ?? {}), approval_voided: approval.why };
      }
    }

    // Both outcomes need a source. 5.1 settles a state by whether it was looked up from a declared
    //   source, so "checked" with no source is the hook asserting it rather than evidencing it — the
    //   claim 2.4 says cannot be told from a real one. Symmetry with unmet is the point: name only one
    //   of them and the undefended one becomes the way through.
    let st = (out?.status === "checked" && out?.source) ? "checked"
           : (out?.status === "unmet" && out?.source) ? "unmet"
           : "unverified";
    let note = out?.note ?? null;
    if (out?.status === "checked" && !out?.source) {
      note = `a condition reported checked must name the source it was checked from (5.1)`;
    } else if (out?.status === "unmet" && !out?.source) {
      note = `a condition reported unmet must name the source it was checked from (5.1)`;
    }

    // [Required] is confirmed only from a declared system source (3.3). Enforced here rather than
    //   left to the hook: 8.4 turns on a user's request not being an allowed source for a provider
    //   condition, and a rule kept only by hook discipline is a rule the gate does not actually hold.
    //   The test is SYSTEM_SOURCES, not "is it user_answer". Four of the five sources are the user
    //   speaking at different times, so naming one of them leaves the other three open.
    if (label === "required" && st !== "unverified" && !SYSTEM_SOURCES.has(out?.source)) {
      st = "unverified";
      note = `[Required] is confirmed only from a declared system source (3.3); hook returned ` +
             `${JSON.stringify(out?.status)} from ${JSON.stringify(out?.source ?? null)}`;
    }

    // Spec 6.3 binds each approval to a {slot_id, value} pair, voids it when the value changes, and
    //   records the set of slots shown with it: [APPROVAL BINDING], above. A hook that reads approvals
    //   sees only the ones that hold.
    // The label decides the route, so nothing here is a judgment call. [Verify] creates a user
    //   approval slot; [Required] cannot be answered by the user and is a gap in the declaration
    //   or the lookup path (4.5c).
    const route = st === "unverified"
      ? (label === "verify" ? "ask_user" : "definition_repair")
      : null;

    finalProviderChecklist.push({ ...base, ...(out ?? {}), id: base.id, label: base.label, status: st, route, note });
  }

  // Step 5: tally what is unmet — both fields and checklist. advisory_notes is not tallied.
  // A field whose lookup hook threw is separated out here. It is unknown, but it is not a blank:
  // no user answer fixes a hook that crashed, and asking sends the user a question that will come
  // back identically next run while the one person who can fix it never hears about it.
  // Per 4.5 this is the definition-repair route, not the user-query route.
  holdUnroutedForRepair(fields);
  const allUnknown = fields.filter(f => f.status === "unknown");
  // 4.5 splits the unknowns by who can resolve them, and the slot's declared sources decide — not the
  //   model, and not this code. The route is already on each slot (routeFor, 6.3); these lists are
  //   read from it, so the gate's lists and the slots' records cannot disagree.
  //   A slot that does not permit user_answer is 4.5(b): the system can answer it and the user is NOT
  //   asked. Before allowed_sources, every unknown went to the user, so a measurement-only slot
  //   produced a question nobody could answer.
  // definition_repair has two causes and two addressees (7.1): a hook that threw is the implementer's,
  //   a source with no place to check (or a source left with no report) is the declaration's.
  const repairFields = allUnknown.filter(f => f.route === "definition_repair");
  const failedLookups = repairFields.filter(f => f.lookup_failed === true);
  const declarationGaps = repairFields.filter(f => f.lookup_failed !== true);
  const unknownFields = allUnknown.filter(f => f.route === "ask_user");
  const systemLookups = allUnknown.filter(f => f.route === "system_lookup");
  const unknown_count = allUnknown.length;   // total. gate is authoritative for what blocks
  // Counted: only what was NOT checked. pending_on_slot waits on a blank that is already
  // counted; unmet was checked and is recorded as unmet, outside the count (spec 6.3).
  const unverifiedItems = finalUserChecklist.filter(
    i => i.status !== "verified" && i.status !== "pending_on_slot" && i.status !== "unmet" && i.status !== "withdrawn");
  const unmetItems = finalUserChecklist.filter(i => i.status === "unmet");
  const unverified_checklist_count = unverifiedItems.length;

  // Provider conditions, split by where the work goes rather than by status alone (7.1).
  // disclosure_required and pending_on_slot are counted by neither: the first is not a gate, and the
  // second waits on a blank already in the count.
  const providerUnmet = finalProviderChecklist.filter(c => c.status === "unmet");
  const providerUnverified = finalProviderChecklist.filter(c => c.status === "unverified");
  const providerRepair = providerUnverified.filter(c => c.route === "definition_repair");
  const providerAsk = providerUnverified.filter(c => c.route === "ask_user");
  const providerDisclosures = finalProviderChecklist.filter(c => c.status === "disclosure_required");
  const unverified_provider_count = providerUnverified.length;

  // Step 6: assemble the call from settled values. Slots are what must be settled, arguments are what
  //   gets sent — an optional value the user stated belongs only in the second set.
  // NOTE: assumes "field name = argument key, flat object". Nested schemas are unsupported upstream.
  const call_arguments = Object.fromEntries(
    [...fields, ...extra_fields].filter(f => f.status === "known").map(f => [f.name, f.value])
  );

  // Step 6-a: gate decision. gate is authoritative, reason is a derived rendering.
  // NOTE: no per-Tool risk branching. delete_all_records and list_records pass the same gate.
  const gate = {
    // A slot with a prior_state candidate carries it, so the question can be "use this again?" — the
    //   confirmation 5.2 requires. The user's yes makes it user_answer; the candidate itself never settles.
    unknown_fields: unknownFields.map(f => ({ name: f.name, note: f.note ?? null,
      ...(f.prior_candidate ? { candidate: f.prior_candidate } : {}) })),
    // Each question says what answering it means: confirm a form (form_request), or approve the item
    //   for the values shown (approve). gate.questions is the same list, as the model is given it.
    unverified_checklist: unverifiedItems.map(i => ({ id: i.id, description: i.description, note: i.note ?? null,
      ...(i.form_pending ? { form_request: formRequests.find(r => r.item_id === i.id) ?? null }
                         : { approve: approvalPrompt(i, fieldsByName) }) })),
    _diag: { lookup_failures: lookupFailures([...fields, ...extra_fields]), slot_branch: slotSet.branch ?? null },
  };
  // A broken lookup is definition repair addressed to whoever owns the hook, and it outranks the question
  // to the user: with a crashed extractor the other blanks are not known to be blanks either.
  // kind is set so a consumer can tell "the user didn't say" from "our extractor is broken"
  // without reading _diag, which is diagnostics and not part of the contract.
  if (failedLookups.length > 0) {
    gate.kind = "lookup_failed";
    gate.lookup_failed_fields = failedLookups.map(f => ({ name: f.name, note: f.note ?? null }));
  }
  // A slot whose sources reported no place to check, or left a source no one can re-answer (an
  //   extractor or a caller map with no report). No user answer fills it; the declaration or the
  //   caller has to report (4.5c, 5.1).
  if (declarationGaps.length > 0) {
    if (!gate.kind) gate.kind = "definition_repair";
    gate.definition_repair_fields = declarationGaps.map(f => ({
      name: f.name,
      open: (f.lookup_trace ?? []).filter(t => t.result !== "absent").map(t => `${t.source}:${t.result}`),
      note: f.note ?? null,
    }));
  }
  // 4.5(b): the system can answer these and the user is not asked. Like definition_repair below,
  //   nothing a user answer settles — but a different addressee: the lookup, not the declaration.
  //   Separate fields and separate decision words so a consumer can tell retry from repair (7.1).
  //   Neither is hold: both are routes still open (4.5).
  if (systemLookups.length > 0) {
    if (!gate.kind) gate.kind = "system_lookup";
    gate.system_lookup = systemLookups.map(f =>
      ({ name: f.name, allowed_sources: f.allowed_sources ?? null, note: f.note ?? null }));
  }
  // A provider condition the gate could not compare is the provider's gap, not a question for the
  // user — 4.5(c), the same route as a crashed lookup but a different addressee, which is why the
  // two keep separate fields (7.1: a parser problem belongs to the implementer, an undeclared or
  // unreadable condition to whoever declared it).
  if (providerRepair.length > 0) {
    if (!gate.kind) gate.kind = "definition_repair";
    gate.definition_repair = providerRepair.map(c =>
      ({ id: c.id, label: c.label, description: c.description, note: c.note ?? null }));
  }
  // A value check nobody could make (format with no validator). The same route, a third addressee:
  //   whoever wires the validator.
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
  // The forms waiting to be confirmed, provider's and user's: each with the words, who declared them,
  //   and a proposal if a model wrote one. preflight.approveForm(request, { form, approved_by }).
  if (formRequests.length > 0) gate.form_approvals = formRequests;
  // [Notice] items. Never counted, never a reason to hold — there is nothing to satisfy, and gating
  // one would make "the user was told" grounds for executing, which 3.3 rules out.
  //   This is a HAND-OFF, not a check. The gate cannot observe whether a sentence reached a human, so
  //   it states the obligation and the executing party discharges it (3.5). A consumer that ignores
  //   this field executes without a disclosure the provider required — the gate records that it said
  //   so, and nothing more.
  //   POLICY: whether to require an acknowledgement before executing is the adopting system's call.
  //     8.3 leaves accepting that kind of risk to its policy.
  if (providerDisclosures.length > 0) {
    gate.disclosures = providerDisclosures.map(c =>
      ({ id: c.id, description: c.description, declared_by: "provider", required_before_execution: true }));
  }
  // A checked condition that prohibits execution is recorded, not asked about. One list for both
  // declarers, each entry tagged: the verdict is the same, the addressee is not (7.1).
  // 6.3: a required value confirmed as NULL is unmet. fields are the materialized slots — the ones the
  //   tool requires — so every NULL among them prohibits. The requirement is the tool's (4.2), hence
  //   declared_by provider. An optional argument that is NULL is not here: it is simply not sent.
  //   BREAKS: leave it out — as the first cut of NULL did — and a required slot every source reported
  //     empty is neither unknown nor unmet, so the gate counts zero and executes without it.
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

  // Step 6-b: whole-object validation, the payload's own check. Run only on an otherwise clean gate —
  //   with unknowns outstanding the object is knowingly incomplete and the violation says nothing.
  //   Three results, as for a value's format: checked, unmet (the object is illegal: hold), and
  //   unverified (not checked: definition_repair — a missing validator is not a pass).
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

  // An unmet condition is a hold whether or not blanks remain. It was compared against SETTLED
  // values — a condition whose target is still unknown is pending_on_slot, and one whose target
  // names nothing is unverified — so filling the remaining blanks cannot turn it met. Asking then
  // sends the user to fill in a form for an execution that is already prohibited, and 4.5 says a
  // hold does not go back to asking.
  //   The blanks are still in the record; what changes is that they are not asked about.
  //   BREAKS: ask anyway and the user answers three questions to be told no at the end.
  if (allUnmet.length > 0 && !gate.kind) gate.kind = "unmet";

  // kind precedence, most-doubt-casting first. Each is set only if nothing earlier claimed it, and
  // every field stays present, so a consumer reading one kind never loses the rest:
  //   lookup_failed     the extractor crashed, so no other blank is known to be a blank either
  //   definition_repair a declaration could not be read
  //   unmet             everything readable was read, and a declared condition prohibits this
  //   payload_invalid   every slot settled and the object is still illegal
  // BREAKS: overwrite unconditionally — as this did — and the kind reported depends on the order
  //   the branches happen to run in.
  // Decision. hold is reserved for what 4.5 calls hold: the check FINISHED and its result prohibits.
  //   A route still open is named as that route, not as hold (4.5: merge "a finished check" with "a
  //   missing check" and the work loses where it should go).
  //   hold               unmet (user or provider condition checked and prohibits), payload_invalid
  //   definition_repair  a lookup hook threw, or a provider condition could not be compared (4.5c)
  //   system_lookup      a blank only the system can answer (4.5b). The user is not asked
  //   ask_user           a blank the user can answer (4.5a)
  //   exhausted          what is left is on a route that reached its ceiling (4.5: a route that reaches
  //                      its ceiling has finished and is not tried again). Not hold — nothing was found
  //                      to prohibit — and not NULL — a ceiling is not a report of nothing (5.2)
  // Precedence: a finished prohibition first — no route still open can turn an unmet condition met,
  //   since it was compared against SETTLED values. Then the open routes, the one no user answer can
  //   close before the one it can: definition_repair, system_lookup, ask_user. A route past its
  //   ceiling is not open, so the next one is tried; exhausted only when none is left.
  //   POLICY: system_lookup above ask_user means the user is not asked while a system answer is
  //     outstanding. Both lists stay in gate, so an adopter that wants both at once can read both.
  //   NOTE: this precedence is for the decision word. gate.kind keeps its own precedence above, so a
  //     record can carry decision hold with kind lookup_failed. gate is authoritative (6.4).
  //   definition_repair has no ceiling: retrying a declaration gap changes nothing, so it is not
  //     retried in the first place — it waits on whoever owns the declaration.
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
  // The counts as this run used them. The gate counts them from the unit's records ([UNIT HISTORY]);
  //   a caller that also carries them sends next_* back, and null means do not re-enter that route.
  gate.next_ask_attempt = execution_decision === "ask_user" ? askAttempt + 1 : (askExhausted ? null : askAttempt);
  gate.next_lookup_attempt = execution_decision === "system_lookup" ? lookupAttempt + 1
    : (lookupExhausted ? null : lookupAttempt);
  if (execution_decision === "ask_user") {
    const asked = await buildQuestions({
      askFields: unknownFields,
      approveItems: [
        ...unverifiedItems.filter(i => !i.form_pending && i.withdrawal?.status !== "proposed").map(i => ({ id: i.id, description: i.description ?? i.stated_as ?? null, approve: approvalPrompt(i, fieldsByName) })),
        ...providerAsk.map(c => ({ id: c.id, label: c.label, description: c.description, approve: approvalPrompt(c, fieldsByName) })),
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

  return {
    fixed, ...toolFacts, measurements, action_key, phase, fields, extra_fields,
    advisory_notes: advisoryNotes,   // Recorded only. Not part of the gate
    user_checklist: finalUserChecklist,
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

// [OPTIONAL] Rendering only. Not part of the gate decision, adds no information.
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

// [OPTIONAL] POLICY: preserve = intent at instruction time (the instruction — the conversation, replies
//       included — the user checklist, and the tool call). re-fetch = reality at trigger time (the tool's
//       definition, preSetData, every measurement: the gate reads them again at the trigger).
// NOTE: preserving is freezing. An approval in the preserved conversation still counts at the trigger,
//   bound to the values it was shown and the version of the rule it was given under (6.1, 6.3).
//   Values that go stale should not be asked for — pass them through with pending_at_trigger.
function buildDeferredInput({ instruction, toolCall, preSetData, userChecklist }) {
  return { instruction, userChecklist, toolCall };
}

/** Keep decision and recording separate, but call them as a pair so nothing goes unrecorded */
async function runPreflightAndRecord(h, input) {
  // NOTE: locking and serialization across concurrent preflight/execution on the same actionKey is the caller's responsibility.
  const executionState = await runPreflight(h, input);
  const record = await recordExecutionState(h, executionState);
  return record;
}


// 5-1. Recording Execution State — standard JSON serialization + persistence

// [REQUIRED-OP] CONTRACT: key design = the blast radius of prior_state. Treat it as an opaque string.
//   `${userId}:${c3}` reuses broadly / `${userId}:${c3}:${intent}` groups like intents / unique per run (most conservative)
// NOTE: C2 is always the user's own words in this request, located (4.1). A key that includes it groups
//   requests by how the user worded them. Two wordings of one request ("pickup" / "schedule the pickup")
//   are two keys. The location check narrows the drift to the user's words; it does not remove it.
function buildActionKey(userId, fixed) {
  throw new Error("not implemented");
}

// [CALLER CONTRACT] Call this for closed gates too, not only executions. A "hold" leaves for conversation
//   and nothing calls back in, so record before leaving or the attempt vanishes.
//   Record only the runs that reached execute and the log shows a first-try success where the user actually
//   recovered it over two refusals, and the candidate_tool comparison loses the attempts it compares.
//   A user who gives up under a repeated ask: record the last state as "failed". Abandonment is not an input
//   here — it just stops the next call — so unrecorded it looks like a resolved request, and repeat-ask
//   loops stay invisible in exactly the cases that prove them.
async function recordExecutionState(h, executionState) {
  // Records with a null action_key (failed before fixed was settled) have no lineage. Collect them under a reserved key.
  const action_key = executionState.action_key ?? null;
  const record = {
    schema_version: "1.48",   // 1.5: fixed slots may be null (unsettled). 1.6: fixed.c2_source added
    //   1.48: [CHECKLIST DOCUMENTS] the provider's conditions may come from checklist documents kept apart
    //        from the description (4.2.1): definition.checklist [{ document, text }]. A line from one is a
    //        provider_checklist item declared_in "checklist" with document; tool_definition.hash covers
    //        those lines and tool_definition.documents names their documents. Without documents, as before.
    //   1.47: [UNFIT MEASUREMENT] a provider line whose schema's type the measured value can never have is
    //   unverified, routed by its label, rather than unmet.
    //   1.46: [LINES ON A VALUE] a value question's lines leave out the provider's lines compared against a
    //        measurement: the user's answer does not settle them.
    //   1.45: [WITHDRAW ALONE] a question that asks whether to remove a condition the user took back asks
    //        nothing else: gate.questions holds only withdraw questions then, while fields still to be
    //        asked keep route ask_user and are asked in the next question.
    //   1.44: tool_call carries id, the model's id for the call (null when the call had none). Two calls
    //        of one tool in one conversation share a key; the executing side reads the verdict whose
    //        tool_call.id is its own call's. Records before 1.44 have no id.
    //   1.43: [FORM FIELDS] a user's segment may be a field of a form made from the gate's questions:
    //        { field, answer } or { field, text }. located_at may carry field (and no span for an answer).
    //   1.42: [FORM RUNS] a form proposed for a user's condition that the adopter's validator cannot run
    //        (checkFormRuns) is taken as no form: form_none.why says so, form_none.proposed keeps it.
    //   1.41: [SHOWN TOGETHER] an item the user approves (no form fits, or kind user_approval) that waits on a
    //        blank is asked in the same question when the question shows a value for that blank, for that
    //        value. gate.questions may carry approve questions for items that are pending_on_slot.
    //   1.40: [LABEL OUT OF PLACE] and [FORM TRIED] removed. A labelled line in an argument's description is
    //        prose, as before 1.37 (the provider's conditions are read from the tool's description, 4.2.1). A
    //        confirm_form question no longer carries tried, and its block line no longer says what the form
    //        gives on the values shown.
    //   1.39: [CALL DISAGREES] removed. A value the user approved stands when the model's call says another:
    //        the call's arguments are not values (5.2), and a proposed value is the user's to confirm. No
    //        field call_disagrees, no question disagrees, no approval.disagreed_with.
    //   1.38: an answer an earlier round accepted is carried when this round's reply reader gives no claim
    //        for it that holds, its place checked again ([ANSWER CARRIED]). value_checks answer entries may
    //        carry carried: true.
    //   1.37: labelled lines are also read behind a quote or heading mark, with escaped or full-width
    //        brackets, and with characters that cannot be seen in the line. A line with one of the three
    //        labels in an argument's description is a provider_checklist item declared_in
    //        "inputSchema:<path>", unverified, routed to definition_repair ([LABEL OUT OF PLACE]).
    //   1.36: [SAID AFTER] also reads the segment that approved: a value the user's words give the field
    //        in the same message as the yes supersedes the approval (before 1.36 only a later segment did),
    //        unless those words are the approved value itself (a choice typed out).
    //   1.35: the record carries extra_fields (the optional arguments looked up, each as a field record).
    //        An optional argument the user gave a value for that did not settle is a slot: it is in fields
    //        with optional: true, counted and asked about ([SAID OPTIONAL]). value_checks lists an extra's
    //        format check whatever its result. A user item only about optional arguments that are not
    //        sent is pending_on_slot. Before 1.35 such an argument was neither asked about nor sent, and
    //        a sent one had no source on the record.
    //   1.34: the gate of an at_instruction record that asks or holds carries disclosures, as a trigger
    //        record's does: the provider's notices go with what is asked at instruction time.
    //   1.33: an at_instruction record asks for the approvals the user can give now (a condition of the
    //        user's with no form, a [Verify] line approved by the user), for the values settled now:
    //        its gate carries them in questions, unverified_checklist / unverified_provider (with
    //        approve), and its items carry approval_asked_at or approval + approved_at "at_instruction".
    //        A no given now is execution_decision "hold" (gate.kind "unmet") at instruction time
    //        ([APPROVED AT INSTRUCTION]). Before 1.33 these were first asked at the trigger.
    //   1.32: every record carries actor ("gate" | "executor"). The executing side's record may read
    //        execution_decision "not_executed" (it read the verdict and did not run it), and carries told
    //        ([{ id, description, when: "with_question" | "before_call" }]): the notices it showed the
    //        user before the call. The unit's history is read from the gate's records only.
    //   1.31: a value the user approved no longer counts once the user's words in a later segment give
    //        the field a value: lookup_trace user_answer "superseded", and the field carries
    //        answer_superseded { value, approval, by: { segment_index, span } } ([SAID AFTER]).
    //   1.30: a candidate not made from the user's words now carries from_text, and its block line says
    //        where it came from; an asking gate carries settled_block, the settled values the model's
    //        call does not carry as they are ([SETTLED]).
    //   1.29: a value approval carries shown_from (where the shown value came from: model, approved, stored,
    //        prior_state); [CALL DISAGREES] compares the call only with a value made from the user's words.
    //   1.28: a value from the user's words, in the field's form, that a stored value contradicts is not
    //        settled: the field carries lower_differs { said, other }, the value question carries choices
    //        [{ value, from, shown_text, from_text }], a reply names its choice, and the approval carries
    //        chosen_from ([LOWER DIFFERS]).
    //   1.27: a field from pre_set_data carries pre_set { approved_by, approved_at, approved_in }, as the
    //        store gave them ([STORED APPROVAL]). A stored value whose trust is not "user" is a candidate
    //        shown to the user (stored_candidate { value, stored_by }; lookup_trace pre_set_data
    //        "candidate"), never a setting ([STORED CANDIDATE]).
    //   1.26: a value the user approved as a proposal, which the model's call says otherwise, is asked again
    //        (field call_disagrees { approved, call, approval }; the value question carries disagrees
    //        { call_value, call_shown }); a yes given with that shown carries approval.disagreed_with
    //        ([CALL DISAGREES]).
    //   1.25: a field read from the user's words carries read_through (how many segments were read). Within
    //        a unit, the next round carries it rather than read the same words again; a carried field has
    //        read_once ({ segment_index, span, read_through, set_aside }) ([VALUE READ ONCE]).
    //   1.24: a user's condition may carry form_none.proposed: a form proposed that no user's condition can
    //        take, kept beside the no-form approval ([UNFIT FORM]).
    //   1.23: a provider line's form_translation may carry review ({ also_measured, why }): a [Verify] line
    //        about a value the system can also measure, marked for whoever reads the kept forms. It changes
    //        no verdict ([ALSO MEASURED]).
    //   1.22: a user condition whose proposed form the user said no to carries form_none with declined
    //        ({ form, answered_at }): approved by the user for the values shown, its form not proposed
    //        again in the unit ([FORM DECLINED]). A reply answers only the questions of the latest asking
    //        before it; a claim about an earlier question is a rejected value_checks entry ([REPLY IN FRONT]).
    //   1.21: a user condition may carry withdrawal ({ quote, located_at, status: proposed | confirmed |
    //        declined, answered_at }); confirmed, its status is "withdrawn" and it is not compared
    //        ([WITHDRAWN]). Questions may be of kind "withdraw" (stated_as, withdrawn_by).
    //   1.20: value_checks entry "user_conditions" carries read_through (how many segments of the
    //        instruction its words were read through). Within a unit, the next round carries the
    //        conditions taken and reads only the user's later words ([READ ONCE]). A user condition no form
    //        fits carries form_none and is approved by the user for the values shown ([NO FORM]). A
    //        confirm_form question carries tried: what its form says about the values shown with it.
    //   1.19: the gate runs on the model's tool call (tool_call: its name, and its arguments recorded and
    //        never used as values) and reads the tool's definition itself (tool_definition: name, hash,
    //        schema_hash); a definition it cannot read is definition_repair, gate.kind
    //        "tool_definition_unread". checklist_digest covers the input schema. measurements lists every
    //        measurement of the round with the settled values it was made with (name, with, result, value).
    //        A provider line carries form_translation (the form a model wrote, kept per line, with the
    //        words code wrote from it and who wrote it) or form_untranslated (why it has none: unverified,
    //        definition_repair); it no longer carries form_approval, and gate.form_approvals holds only
    //        the user's conditions (with proposal_text). A reply is the user's words in the instruction:
    //        user_answer is a value a question showed and the user approved (the field carries approval
    //        with located_at); a value typed in a reply is instruction. value_checks may hold kind
    //        "answer" (each reply claim, with target) and "candidate" (a value read to show). gate carries
    //        questions, question_block and asked_through when it asks. A user's condition whose form is
    //        not confirmed yet is not a range (range_declared false). Records written with 1.18 by the
    //        code just before this version may already carry proposal_text and form_approval.text.
    //   1.18: answers count only for questions this unit was asked, and the route counts come from the
    //        unit's records (storage.list); a refused answer is a value_checks entry of kind "answer"
    //        and a user_answer trace entry "rejected". The key must be the unit's across rounds.
    //   1.17: a labelled description line and a condition taken from the user's words are compared
    //        only in a confirmed form: until one is confirmed the item carries form_pending, and the
    //        request is in gate.form_approvals (provider: definition_repair, user: ask_user). A
    //        confirmed one carries form_approval. Approvals are bound (6.3): an item decided by the
    //        user's answer carries approval { answer, shown, rule_hash }; one whose answer did not hold
    //        carries approval_voided. gate.unverified_checklist / unverified_provider entries carry
    //        approve (what to send back) or form_request. value_checks may hold kind "extraction".
    //        checklist_changed.approvals_voided lists only the approvals that did not hold.
    //   1.16: value_checks (one entry per check: format per slot, limit_wording per value read from the
    //        user's words on a limited slot, payload) and unverified_value_check_count. A format the gate
    //        could not check is "unverified" and the decision is definition_repair; before 1.16 an
    //        unwired validator passed silently. Every checklist item carries rule_hash, the record
    //        carries checklist_digest (6.1), and checklist_changed when a trigger run found the rules
    //        changed since instruction time. A provider condition of compare kind value_source is
    //        checked by the gate (fields carry source_rule_ids). getProviderConditions reads labelled
    //        description lines by default: a pre-1.16 record with provider_checklist [] may come from
    //        a description that had them.
    //   1.15: a field settled at execution time carries settled_at_execution: true and range_declared.
    //        Without a range its allowed_sources has no measured_data — the gate removed it (3.3), not
    //        the declarer. On a 1.14 or older record that removal, if any, was a hook's.
    //   1.14: every unknown field carries a route. A required slot left out of the candidate set is routed
    //        definition_repair (note "slot was not in the candidate set"). On a 1.13 or older record such a
    //        slot has no route, and its execution_decision may read execute with that slot unknown.
    //   1.13: fixed.c2_located_at added (where in the user's words C2 was found); c2_source is only
    //        "instruction" or null — the pre_set_data fallback is gone. fixed.c3_match carries matched_by
    //        ("record" | "judgment") and, when the record could not be consulted, record_note. A C2 issue
    //        may carry code "rejected" (a claim the gate refused). A pre-1.13 "pre_set_data" c2_source
    //        means the name came from the removed fallback, not from what the user said.
    //   1.12: a derived field carries derived_from (every input it rests on, verified by the gate).
    //        On older records derived: true with no derived_from means the inputs were not recorded.
    //   1.11: fields[] carry route (4.5 route of an unknown, 6.3) and lookup_trace (each consulted source
    //        and what it returned, 5.2, including a hook's report of nothing: absent / no_place). On the value gate, execution_decision may be "system_lookup" or
    //        "definition_repair"; "hold" there now means only a finished check that prohibits. A 1.10
    //        record's "hold" may be any of the three — read its gate.kind.
    //   1.8: fixed.c3_match added. Older records record no approval, only refusals.
    //   Pre-1.6 records may carry comparison_key fields; the library neither writes nor reads them.
    //   1.7: fields[] may carry lookup_failed / _diag_note; gate._diag may carry lookup_failures
    //   1.10: fields[] carry allowed_sources; gate may carry system_lookup (4.5b). On an older record
    //        a missing allowed_sources means the field did not exist, not that nothing was permitted.
    //   1.9: provider_checklist / unverified_provider_count added; gate may carry definition_repair,
    //        unverified_provider and disclosures, and gate.unmet entries now carry declared_by.
    //        On a pre-1.9 record the absence of provider_checklist means the field did not exist,
    //        NOT that the tool declared no conditions.
    //   Readers must not assume fixed slots are strings, nor that c2_source exists on older records
    // NOTE: this object is a whitelist, not a spread of executionState. A field computed by the gate
    //   and left out here is computed and then dropped — it reaches no consumer and no later run.
    //   BREAKS: add a gate output without adding it here and the verdict silently loses it.
    // Spec 6.1: the record carries WHICH VERSION of the checklist the verdict was made against, because
    //   a changed checklist voids earlier verdicts based on it. Each item's rule_hash and the run's
    //   checklist_digest are written by the gate; a trigger run compares the digest it was scheduled
    //   under (see [VERSION] in runPreflightInner).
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
    // The arguments looked up outside the slot set (optional ones): never counted, sent when known. On the
    //   record like the slots, so a value that reaches the tool has its source and its place on it (2.7).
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
    // Who wrote this record (6.4: the executing party reads the verdict, then leaves its own decision as a
    //   record of its own). "gate": a verdict. "executor": the executing side's decision on the verdict it
    //   read — executed, failed or not_executed — written as that verdict with its own decision on it.
    //   told: the provider's notices the executing side says it showed the user before the call, and when.
    actor: executionState.actor === "executor" ? "executor" : "gate",
    ...(executionState.actor === "executor" && Array.isArray(executionState.told) ? { told: executionState.told } : {}),
  };

  // NOTE: there is no masking hook. fields.value is persisted verbatim (account numbers, amounts, recipients, tokens).
  //   Deferred records and deferred_input.instruction (replies included) also sit in plaintext from instruction time until trigger.
  // CONTRACT: records accumulate under the same key. Append-only, or at minimum preserve executed separately.
  //   BREAKS: with last-write-wins, a preflight record overwrites the executed baseline.
  // [UNKEYED BUCKET POLICY] retention, capacity, and what must never be stored — see APPENDIX.
  await h.storage.persist(action_key ?? UNKEYED_RECORD_KEY, record);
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
//   NOTE: the port takes an opaque key — the adapter branches on UNKEYED_RECORD_KEY itself to apply the
//     retention above. No class label is written; derive it from execution_decision + gate.kind:
//     config = gate null & hold / intent = gate.kind intent_undetermined* / internal = gate null &
//     reason starting "preflight error:".
//   NOTE: the port contract carries no integrity requirement. Append-only, access control, and masking belong in the adapter.

// 6. Execution — call the actual MCP Tool only when the gate is satisfied (execute)
// CONTRACT: pass only a record returned by recordExecutionState.
// NOTE: no re-fetch from storage, no integrity check. Hand it a hand-built object and the gate is bypassed.
// NOTE: nothing here checks that mcpTool is the tool the gate judged — compare mcpTool.name against
//   executionState.tool_call.name (and fixed.c3_provider_action_name) upstream. Not an integrity concern but an MCP-management
//   one: where the agent binds a request to a server and tool, and how long that binding survives
//   re-entry (tool_reselected_by_user) and the deferred wait.
// POLICY: if decision and execution cross a trust boundary, signing/TTL/nonce belong to the adopting system.
// [DEMONSTRATION ONLY — this function is where the library departs from the specification]
//
// The specification separates verdict from execution (3.5): the gate records slot states, the
// routes taken, the count and the unmet items, and then the EXECUTING PARTY loads that record
// by action_key + phase, decides for itself, and writes its own record. Nothing executes from
// the gate's own record.
//
// This library instead writes `execution_decision` into the gate's record and this function
// follows it. That is not the separation; it is a convenience so a single-process example runs
// end to end. The branch `if (decision === "execute") executeIfReady(...)` reproduces inside one
// call stack exactly what the specification asks to be two parties.
//   BREAKS: carried into a real system, the thing that decided is the thing that executed, and
//     the record cannot show that anyone else agreed. Load the record on the executing side.
// POLICY: a conforming adopter deletes this function and reads the persisted record instead.
async function executeIfReady(h, executionState, mcpTool, callMcpTool) {
  if (executionState.execution_decision !== "execute") {
    // ask_user: the model asks from gate.questions; append the user's reply to the instruction and re-run.
    // deferred: not applicable. Reached only if the scheduler re-ran it and it became execute.
    return { status: "held", executionState };
  }

  // NOTE: there is no re-confirmation point right before execution. Judge staleness from fields[].resolved_at.
  // The payload is read from the record, never rebuilt here.
  //   BREAKS: reassembling from fields[] drops every optional argument and re-derives an object the gate
  //     never validated. No recorded payload means held.
  const args = executionState.call_arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return { status: "held", executionState };

  // Do not retry. Even when this throws, the provider side may have executed.
  // POLICY: for payments and transfers, use an idempotency key and confirm by measurement before any retry.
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

// Hooks with no default implementation, or where no safe default exists. Missing ones make createPreflight refuse to build.
const REQUIRED_HOOKS = [
  "classifyWhenCase", "extractUserActionName", "confirmToolNameMatchesIntent",
  "extractFromInstruction", "measure", "readToolDefinition", "buildActionKey",
];

// Hooks that have a default implementation whose default is "do not verify". Unwired, the gate is weak.
// NOTE: applyFieldPolicy's default validates nothing (prior_state is refused by the gate, not by it). It stays on this list for that.
// NOTE: validateFieldSchema and validatePayload check nothing, and say so: unwired, every value with a
//   declared schema has an unverified format check and the decision is definition_repair. Fail-closed,
//   so not weak — but a gate that can never execute. strict refuses them for that reason.
// NOTE: spanSupportsValue's default does equality, which its contract says is not sufficient. A limit's
//   own wording is refused by the gate itself ([LIMIT WORDING]); an example or a negation the user did
//   not declare as a limit still passes equality.
// NOTE: getAllowedSources returns null, meaning all five sources, for every slot. Unwired, every
//   unknown is askable and 4.5(b) is not honored: a slot only the system can answer still produces a
//   question for the user. Direction is safe (more sources consulted, none newly accepted — the
//   policy hook still judges), but the route is wrong. A value_source condition narrows it anyway.
// NOTE: verifyProviderCondition verifies nothing. Unwired it is safe in DIRECTION — a provider condition
//   can only block, so it never opens anything — but every declared condition then lands as unverified
//   and routes to definition_repair, which holds. Weak, not fail-open, and loud rather than silent.
//   A value_source condition does not reach it: the gate checks that kind itself.
// getProviderConditions is not on this list: its default reads the labelled lines (4.2.1), and a line
//   it cannot compare is unverified, never absent.
// NOTE: extractUserConditions returns no report. Unwired, a condition the user states in the
//   instruction becomes an item only if the caller builds one (4.4).
// NOTE: readReplies returns no report. Unwired, no answer to a question ever counts — no approval, no
//   confirmed form — so the run asks again until the ceiling. Fail-closed, but a gate that cannot finish.
const UNSAFE_DEFAULT_HOOKS = ["applyFieldPolicy", "validateFieldSchema", "verifyUserChecklistItem",
                              "validatePayload", "spanSupportsValue",
                              "verifyProviderCondition",
                              "getAllowedSources", "extractUserConditions", "readReplies"];

const defaultHooks = {
  classifyWhenCase, extractUserActionName, confirmToolNameMatchesIntent,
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
  // Migration guard. measureFromEnvironment read values a caller measured before the gate ran; the gate
  //   now asks for each measurement itself, with the values it has settled ([MEASURE]).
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

  // Route ceilings (4.5: "the adopting system sets the ceiling"). Defaults: ASK_ATTEMPT_LIMIT, LOOKUP_ATTEMPT_LIMIT.
  //   A value that is not a non-negative integer falls back to the default rather than to no ceiling.
  const lim = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);
  const routeLimits = { ask: lim(limits.ask, ASK_ATTEMPT_LIMIT), lookup: lim(limits.lookup, LOOKUP_ATTEMPT_LIMIT) };
  const h = { ...defaultHooks, ...hooks, storage, limits: routeLimits,
              now: clock ?? (() => new Date().toISOString()) };

  return {
    runPreflight: input => runPreflight(h, input),
    runPreflightAndRecord: input => runPreflightAndRecord(h, input),
    executeIfReady: (state, mcpTool, callMcpTool) => executeIfReady(h, state, mcpTool, callMcpTool),
    recordExecutionState: state => recordExecutionState(h, state),
    getPriorExecutionState: actionKey => getPriorExecutionState(h, actionKey),
    // [CONFIRMED FORMS] The user's confirmation of the form of their own condition, outside a run (a
    //   standing setting); inside a run the user confirms in conversation ([REPLIES]). request is an
    //   entry of gate.form_approvals. Needs storage.list to be read back; without it nothing is confirmed.
    //   A provider line is not approved: the gate translates it ([TRANSLATED FORMS]). revokeForm on a
    //   provider line drops its translation, and the next run translates the line again.
    approveForm: (request, { form, approved_by } = {}) => recordFormDecision(h, request, { form, approved_by }, "approved"),
    revokeForm: (request, { revoked_by } = {}) => recordFormDecision(h, request, { revoked_by }, "revoked"),
    unsafeDefaults,
  };
}

module.exports = { createPreflight, defaultHooks, intentFingerprint, ruleHash, labelledLines, checklistLines, toolsForModel, stopFacts, keepForPrior, loadPrior, describeForm,
                   readTranslatedForms, renderValue, formSchema, formSegments };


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
 *      │ └─ lookupField walks five sources → all empty means "unknown"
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
 * hold, everywhere in this file, means only what 4.5 means: a check that finished and prohibits. The
 *   early returns above the value gate are not that. A config defect, an action_key that could not be
 *   built, an unsupported schema and the backstop are gaps in a definition or an implementation
 *   (definition_repair, 4.5c). Intent and tool asks that reached their ceiling are routes that ended
 *   (exhausted, 4.5: "a route that reaches its ceiling has finished"). gate.kind names each one.
 *
 * POLICY (do NOT store): the raw instruction. A record points into it (segment and span) and does not
 *   carry it. The one exception is a deferred record: deferred_input holds the instruction until the
 *   trigger, in plaintext (buildDeferredInput). Mask or encrypt it in the storage adapter.
 *   BREAKS: stored with every record, every ambiguous utterance accumulates in plaintext.
 *
 * Background: turning forms into natural language erased the provenance of values, so there is no
 *       way to decide when to ask. This resembles a validator (Pydantic), except that questions about
 *       intent and context come first, and blanks are never filled without provenance.
 *       unknown is not the model's self-report; it is what remains after all five sources were checked.
 *       What the three states distinguish is whether the check happened, not whether the requirement is met.
 *
 * Principles: Separation → Validation → Enforcement → Traceability
 *   Routing      an unknown's route comes from the slot's declared allowed sources, the same ordered
 *                first-hit-wins shape C2 has had in resolveFixedChecklist from the start, and is
 *                written on the slot (fields[].route); the gate's lists are read from it
 *   Separation   trust-labeled segments; fixed checklist (C1/C2/C3) kept apart from value lookup;
 *                three lists kept apart by declarer — fields (arguments), user_checklist,
 *                provider_checklist. Only the first is ever sent to the tool.
 *   Validation   lookupField → applyFieldPolicy → validateFieldSchema
 *   Direction    a user item may end verified; a provider condition may only block. Satisfying one
 *                promotes nothing, so an always-true condition is never a fail-open switch
 *   Binding      gate → execution_decision → executeIfReady (the record is read, not re-derived)
 *   Traceability source / origin_source / declared_by on unmet / recordExecutionState
 *
 * - Position:   sits in front of a validator (Pydantic)
 * - Design:     intent and context are judged by fixed, tool-independent questions (guarding against unrequested execution)
 * - Unit:       one call is treated as one execution unit (spec 1.1); splitting and grouping are the adopting system's
 * - Data:       lookup, not generation. All empty means unknown
 * - Slots:      materialized from schema + already-grounded state. Root required[] is one case of that, not the rule
 * - Payload:    slots are what must be settled, arguments are what gets sent. Four separate facts:
 *               where values may come from / what must be settled / whether it was settled from a
 *               permitted source / whether the whole object is legal
 * - Input:      only inputs carrying a trust label can produce known (both instruction and pre-set data)
 *               the trust label is the caller's (spec 5.2): set on arrival, never by the model; the gate cannot check it
 *               same for user_action_name entries: { tool, trust: "user" }, never a raw string
 *               values from the instruction must name their coordinates via a span within a segment; unnamed means rejected
 *               C2 the same: a located claim in a user segment, or rejected. The words being there is checked;
 *               what role they play is not — see [LIMIT] in resolveFixedChecklist
 *               user_action_name (what the user calls a tool, 4.1.1) is reference for the tool gate, never a source
 * - Inheritance: the first source is never erased by any path
 *               prior_state never settles: an executed record's value becomes a candidate the user confirms (5.2)
 * - Timing:     values at instruction time, conditions at trigger time. Only values that cannot be asked for now get pending_at_trigger
 * - Decision:   if even one unknown remains, do not execute — record instead
 * - Execution:  reference only recorded state. A hook failure is not a pass; it is unmet
 * ============================================================================
 */
