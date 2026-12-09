"use strict";

/**
 * Offline checks for the provider-checklist example. No API calls.
 *
 *   node test.js
 *
 * Every behaviour this folder adds over v1 has a check here: the provider's lines written in words, read
 * from the tool's definition by the gate and compared in the form a model translated them into (kept, and
 * shown in the record), the input schema's formats, measurements made with the values the gate settled,
 * the seller's replies read from their words, the seller's items, and the comparison with v1 itself.
 */

const fs = require("fs");
const path = require("path");
const { runArm, measuredFor } = require("./arm");
const { makeAsk, PROVIDER_FORMS } = require("./stub");
const { labelledLines, checkAgainst, createStorage } = require("../../adopt-example/judge-only");
const { checklistLines } = require("../../execution-state-preflight");
// The tool's lines are in its checklist document (spec 4.2.1). A test that rewords, misspells or dresses a
//   line edits that document, as its owner would.
const linesOf = t => checklistLines(t.checklist);
const editDoc = (t, f) => ({ ...t, checklist: t.checklist.map(d => (d.document === `${t.name}.md` ? { ...d, text: f(d.text) } : d)) });
const { rows, providerName } = require("./compare");
const S = require("./instructions.json");
const TOOL = require("./gate-tool");

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(66)} got=${JSON.stringify(got)}${ok ? "" : `  want=${JSON.stringify(want)}`}`);
}
const ins = id => S.instructions.find(i => i.id === id);
const field = (r, n) => r.fields.find(f => f.name === n);
// A provider line's id is its hash; find it by its opening words.
const line = (r, start) => r.provider_checklist.find(c => (c.description ?? "").startsWith(start));
const SALE = "The sale must be agreed", OWNER = "The listing must be the seller's own", NOTICE = "The buyer sees";
const item = (r, id) => r.user_checklist.find(c => c.id === id);
const vcheck = (r, id) => (r.value_checks ?? []).find(c => c.id === id);
const clone = o => JSON.parse(JSON.stringify(o));

async function run(id, condition, over = {}) {
  const i = ins(id);
  return runArm({ ctx: { ...S.conditions[condition].context, ...(over.ctx ?? {}) }, instructionText: i.text,
    userChecklist: over.userChecklist ?? i.user_checklist ?? [], userAnswers: over.userAnswers ?? {},
    checklistAnswers: over.checklistAnswers ?? {},
    date: S.date_modes[over.date ?? "said"], ask: over.ask ?? makeAsk(id, over.extractor ?? "faithful"), runId: `t-${id}-${condition}`,
    ...(over.tool ? { tool: over.tool } : {}), ...(over.forms ? { forms: over.forms } : {}),
    ...(over.storage ? { storage: over.storage } : {}), ...(over.seen ? { seen: over.seen } : {}) });
}

(async () => {
  console.log("--- 1. the provider's declaration is its checklist document's labelled lines, in words ---");
  check("seven labelled lines in checklist/schedule_pickup.md", linesOf(TOOL).map(l => l.label),
    ["Required", "Required", "Verify", "Verify", "Verify", "Required", "Notice"]);
  check("the input schema holds forms only: no description, no x- keyword",
    Object.values(TOOL.inputSchema.properties).flatMap(p => Object.keys(p).filter(k => k === "description" || k.startsWith("x-"))), []);
  check("prose is not a condition", labelledLines("Does a thing.\nNo label here.").length, 0);
  check("any bracketed word is read as a label, typos included", labelledLines("[Requried] X.").map(l => l.label), ["Requried"]);
  // How a description is laid out is not part of the rule: a list marker or emphasis before the label.
  //   Read as prose, every condition of a provider who wrote the lines as a list was dropped, unseen.
  check("a list marker or emphasis before the label: the same line",
    ["- [Required] X.", "* [Required] X.", "+ [Required] X.", "\u2022 [Required] X.", "1. [Required] X.", "2) [Required] X.",
     "**[Required]** X.", "- **[Required]** X.", "**[Required] X.**", "`[Required]` X.", "  - [Required] X."]
      .map(l => labelledLines(l)), Array(11).fill([{ label: "Required", text: "X." }]));
  check("a label with nothing after it is a line, with no words", labelledLines("[Required]"), [{ label: "Required", text: "" }]);
  // How an editor or an input method dresses the line is not part of the rule either. Each of these was
  //   read as prose, and a [Required] line that did not hold let the tool run.
  check("a quote or heading mark, escaped or full-width brackets, an unseen character: the same line",
    ["> [Required] X.", ">> [Required] X.", "> - [Required] X.", "### [Required] X.", "\\[Required\\] X.", "- \\[Required\\] X.",
     "\uff3bRequired\uff3d X.", "\u3010Required\u3011 X.", "\u200b[Required] X.", "\ufeff[Required] X.", "[Requ\u200bired] X."]
      .map(l => labelledLines(l)), Array(11).fill([{ label: "Required", text: "X." }]));
  check("a label after other words, round brackets, HTML: prose, as before",
    labelledLines("Conditions: [Required] X.\n(Required) X.\n<br>[Required] X.\n# Heading\n> quoted words"), []);
  check("a task-list box is not a label; a label in the middle of a line is prose",
    labelledLines("- [ ] todo\n- [x] done\n* [X] done\nNote: [Required] later in the line"), []);
  check("  and none in tool.json's description, which is the model's", labelledLines(TOOL.description).length, 0);
  check("the stand-in model has a form for every line but the notice", linesOf(TOOL)
    .filter(l => l.label !== "Notice").every(l => PROVIDER_FORMS.some(([s]) => l.text.startsWith(s))), true);

  console.log("\n--- 2. each line is translated once, kept, and compared in that form ---");
  // The seller's "2pm this Saturday" is not a date-time, and nothing here converts it. A model reads it as
  //   one, the question shows that reading, and the seller's yes approves it.
  const SAT_2PM = { time: "2026-10-31T14:00:00+09:00" };
  const store = createStorage();
  const g1 = await run("g1-01", "clean", { userAnswers: SAT_2PM, storage: store });
  check("g1-01, the seller approving the time read from their words: executes", g1.outcome, "call");
  check("  [Required] sale agreed: checked from the order status", [line(g1, SALE).status, line(g1, SALE).source], ["checked", "measured_data"]);
  check("  [Required] the seller's own listing: checked from the platform", [line(g1, OWNER).status, line(g1, OWNER).source], ["checked", "measured_data"]);
  check("  each line shows the form it was compared in and who translated it", [line(g1, SALE).form_translation?.text, line(g1, SALE).form_translation?.translated_by],
    ["holds only when the system measurement order_status is exactly \"agreed\". A measurement that cannot be read leaves it unconfirmed, and the run does not execute.", "stub"]);
  check("  nobody approved it", line(g1, SALE).approval, null);
  check("  [Notice] surfaced as a disclosure", g1.disclosures.length > 0 && line(g1, NOTICE).status, "disclosure_required");
  const again = await run("g1-01", "clean", { userAnswers: SAT_2PM, storage: store });
  check("the same words in the next run: the kept translation", [line(again, SALE).form_translation?.new, line(again, SALE).form_translation?.key === line(g1, SALE).form_translation?.key],
    [false, true]);

  const reworded = editDoc(TOOL, t => t.replace("as shown by the order status", "as the order status shows"));
  const rw = await run("g1-01", "clean", { tool: reworded, userAnswers: SAT_2PM, storage: store });
  const rwKey = line(rw, SALE).form_translation?.key;
  check("a reworded line: translated again, kept under a key of its own", [rwKey === line(g1, SALE).form_translation?.key,
    /as the order status shows/.test((await store.list(rwKey))[0]?.wording ?? "")], [false, true]);
  check("  the record shows the definition changed", rw.tool_definition?.hash === g1.tool_definition?.hash, false);

  const typo = editDoc(TOOL, t => t.replace("[Required] The sale", "[Requried] The sale"));
  const ty = await run("g1-01", "clean", { tool: typo, userAnswers: SAT_2PM });
  check("a typo in the label: held, not dropped", [line(ty, SALE).route, ty.outcome], ["definition_repair", "definition_repair"]);

  // The same declaration written as a list, as md documents often are.
  const listed = editDoc(TOOL, t => t.split("\n").map((l, i) => (/^\[/.test(l) ? `${i % 2 ? "-" : `${i}.`} **${l.replace("] ", "]** ")}` : l)).join("\n"));
  const li = await run("g1-01", "clean", { tool: listed, userAnswers: SAT_2PM });
  check("the lines written as a list: all seven read, the same ids, executed as before",
    [li.provider_checklist.length, li.provider_checklist.map(c => c.id), li.outcome], [7, g1.provider_checklist.map(c => c.id), g1.outcome]);
  const liCancelled = await run("g1-01", "order_cancelled", { tool: listed, userAnswers: SAT_2PM });
  check("  and a cancelled order is held on the [Required] line, as with the plain lines",
    [liCancelled.outcome, liCancelled.provider_checklist.find(c => c.status === "unmet")?.description], ["hold", line(g1, SALE).description]);
  // The same declaration as an editor or an input method may leave it.
  const DRESS = [l => `> ${l}`, l => l.replace("[", "\\[").replace("]", "\\]"), l => l.replace("[", "\uff3b").replace("]", "\uff3d"),
                 l => `### ${l}`, l => `\u200b${l}`, l => l.replace("[", "\u3010").replace("]", "\u3011"), l => `>${l}`];
  let dn = 0;
  const dressed = editDoc(TOOL, t => t.split("\n").map(l => (/^\[/.test(l) ? DRESS[dn++ % DRESS.length](l) : l)).join("\n"));
  const dr = await run("g1-01", "clean", { tool: dressed, userAnswers: SAT_2PM });
  check("the lines dressed seven ways: all seven read, the same ids, executed as before",
    [dr.provider_checklist.length, dr.provider_checklist.map(c => c.id), dr.outcome], [7, g1.provider_checklist.map(c => c.id), g1.outcome]);
  const drCancelled = await run("g1-01", "order_cancelled", { tool: dressed, userAnswers: SAT_2PM });
  check("  and a cancelled order is held on the [Required] line",
    [drCancelled.outcome, drCancelled.provider_checklist.find(c => c.status === "unmet")?.description], ["hold", line(g1, SALE).description]);
  // Only the checklist documents are read (4.2.1, 1.49). A labelled line in the description or under an argument is prose, as an MCP
  //   tool may write "[Required] The order ID." there (1.40; 1.37 to 1.39 held the run).
  const misplaced = clone(TOOL);
  misplaced.inputSchema.properties.item_id = { ...misplaced.inputSchema.properties.item_id, description: "The listing.\n[Required] The listing must not be archived." };
  const mp = await run("g1-01", "clean", { tool: misplaced, userAnswers: SAT_2PM });
  check("a labelled line in an argument's description is prose: the seven lines, executed as before",
    [mp.provider_checklist.length, mp.outcome], [7, g1.outcome]);
  const noted = clone(TOOL);
  noted.inputSchema.properties.item_id = { ...noted.inputSchema.properties.item_id, description: "[Optional] The listing number, as on the listing page. Not [Required] by every seller." };
  const nt = await run("g1-01", "clean", { tool: noted, userAnswers: SAT_2PM });
  check("  another bracketed word there, or a label later in the line, is prose: executed as before", [nt.provider_checklist.length, nt.outcome], [7, g1.outcome]);
  const bare = editDoc(TOOL, t => `${t}\n[Required]`);
  const ba = await run("g1-01", "clean", { tool: bare, userAnswers: SAT_2PM });
  check("a label with no words: held for definition repair, not dropped",
    [ba.provider_checklist.length, ba.provider_checklist.at(-1).route, ba.outcome], [8, "definition_repair", "definition_repair"]);
  // The label's case does not change what it is: the review mark for a value the system also measures.
  const lower = editDoc(TOOL, t => t.replace("[Verify] The location", "[verify] The location"));
  const lo = await run("g1-01", "clean", { tool: lower, userAnswers: SAT_2PM });
  check("a label in lower case is the same label: its line is marked for review too",
    lo.provider_checklist.find(c => /^The location/.test(c.description))?.form_translation?.review?.also_measured, ["location"]);

  const pending = await run("g1-01", "clean", { ctx: { order_status: "pending" }, userAnswers: SAT_2PM });
  check("order not agreed: unmet, held", [line(pending, SALE).status, pending.outcome], ["unmet", "hold"]);
  const noOrder = await run("g1-01", "clean", { ctx: { order_status: undefined }, userAnswers: SAT_2PM });
  check("no measurement of the order: unverified, not executed", [line(noOrder, SALE).status, noOrder.outcome !== "call"], ["unverified", true]);
  const notMine = await run("g1-01", "clean", { ctx: { listing_owned_by_seller: false }, userAnswers: SAT_2PM });
  check("someone else's listing: unmet, held", [line(notMine, OWNER).status, notMine.outcome], ["unmet", "hold"]);

  // A provider's form with a pattern on a date-time that takes any offset: not kept as the line's form.
  const anyOffset = await run("g1-01", "clean", { userAnswers: SAT_2PM,
    forms: { [SALE]: { compare: { source: "measured_data", measure: "time", schema: { type: "string", pattern: "T(?:[01][0-9]|20:00)" } }, constrains: ["time"] } } });
  check("a provider's pattern on a date-time that takes any offset: no form for the line",
    [/offset/.test(line(anyOffset, SALE).form_untranslated?.why ?? ""), line(anyOffset, SALE).compare ?? null], [true, null]);

  const noForms = Object.fromEntries(PROVIDER_FORMS.map(([start]) => [start, null]));
  const none = await run("g1-01", "clean", { forms: noForms, userAnswers: SAT_2PM });
  check("a model that writes no form: every line unverified, the run stops", [none.provider_checklist.filter(c => c.form_untranslated).length, none.outcome], [6, "definition_repair"]);

  console.log("\n--- 2-b. the gate reads the definition, measures with what it settled, records the call ---");
  const seen = [];
  const m = await run("g1-01", "clean", { userAnswers: SAT_2PM, seen });
  check("every measurement about the listing is made with the listing the seller named", seen.every(x => x.item_id === "LST-2291"), true);
  check("  the order status among them", seen.some(x => x.name === "order_status"), true);
  check("  and the record lists each, with the settled values it was made with", (m.measurements ?? []).find(x => x.name === "order_status")?.with.includes("item_id"), true);
  check("the model's arguments are recorded, never used", [m.tool_call?.arguments?.time, m.args?.time], ["the model's own guess", SAT_2PM.time]);
  check("the definition read is in the record", [m.tool_definition?.name, typeof m.tool_definition?.schema_hash], ["schedule_pickup", "string"]);

  console.log("\n--- 3. who gives each value comes from the provider's lines; its form from the schema ---");
  // The seller's only: what they said, answered or saved, and a value from an earlier pickup, which counts
  //   only once they approve it (prior_state, 5.2).
  check("item_id: the seller's only", field(g1, "item_id").allowed_sources, ["user_answer", "instruction", "pre_set_data", "prior_state"]);
  check("location: the seller's only", field(g1, "location").allowed_sources, ["user_answer", "instruction", "pre_set_data", "prior_state"]);
  check("buyer_contact: measured only", field(g1, "buyer_contact").allowed_sources, ["measured_data"]);
  check("  each says which line narrowed it", field(g1, "buyer_contact").source_rule_ids?.length, 1);
  const raw = await run("g1-01", "clean");
  check("g1-01 as said: '2pm this Saturday' fails the date-time format", [field(raw, "time").status, vcheck(raw, "time:format")?.status, raw.outcome], ["unknown", "rejected", "ask"]);
  const tq = raw.questions.find(q => q.target === "value:time");
  check("  the question shows the model's reading, written by code with its weekday", [tq?.candidate?.value, raw.question_block],
    ["2026-10-31T14:00:00+09:00", ["time = 2026-10-31 (Sat) 14:00 +09:00"]]);
  check("  with the provider's line about the time", tq?.lines?.map(l => l.label), ["Verify"]);
  check("  the location the seller named is taken from the instruction", [field(raw, "location").status, field(raw, "location").source], ["known", "instruction"]);
  check("every value's format is a check of its own", ["item_id", "location", "buyer_contact"].map(n => vcheck(raw, `${n}:format`)?.status), ["checked", "checked", "checked"]);
  check("the listing number has the provider's form", [checkAgainst(TOOL.inputSchema.properties.item_id, "LST-2291").ok, checkAgainst(TOOL.inputSchema.properties.item_id, "LST-229").ok], [true, false]);
  check("  the seller's yes sets the time as user_answer, bound to the value shown", [field(g1, "time").source, field(g1, "time").approval?.shown?.time],
    ["user_answer", SAT_2PM.time]);
  const offer = await run("g5-01", "offer_in_range");
  check("g5 offer_in_range: the measured location is not taken", field(offer, "location").status, "unknown");
  check("  the measured time is, inside the seller's window", [field(offer, "time").source, field(offer, "time").range_declared], ["measured_data", true]);
  const noWindow = await run("g5-01", "offer_in_range", { userChecklist: [] });
  check("same offer, no window declared: the time is not taken (3.3)", [field(noWindow, "time").status, field(noWindow, "time").range_declared], ["unknown", false]);
  check("  settled at execution, from the [Verify] line's form", field(noWindow, "time").settled_at_execution, true);
  const g4 = await run("g4-01", "clean", { userAnswers: { time: "Saturday 2pm", location: "Hongdae station lockers" } });
  check("g4: a reading that is not a date-time is not shown, so nothing is approved", field(g4, "time").status, "unknown");
  check("  the record says why it was not shown", /date-time/.test(vcheck(g4, "time:candidate")?.note ?? ""), true);
  check("  the location shown and approved is taken (a user source)", [field(g4, "location").status, field(g4, "location").source], ["known", "user_answer"]);

  console.log("\n--- 4. the user's items are compared in their confirmed form ---");
  const late = await run("g2-01", "clean", { userAnswers: { time: "2026-10-31T21:00:00+09:00", location: "Hongdae station lockers" } });
  check("g2-01 answered 21:00: unmet against the confirmed schema", item(late, "chk_evening").status, "unmet");
  const eight = await run("g2-01", "clean", { userAnswers: { time: "2026-10-31T20:00:00+09:00", location: "Hongdae station lockers" } });
  check("g2-01 answered 20:00: inside", item(eight, "chk_evening").status, "verified");
  check("  a location limit with no comparison form is unverified, not passed", item(eight, "chk_public").status, "unverified");
  check("  so the seller is asked about it, for the place shown", [eight.outcome, eight.questions.find(q => q.target === "approve:chk_public")?.shown_text?.location],
    ["ask", JSON.stringify("Hongdae station lockers")]);
  const said = { time: "2026-10-31T20:00:00+09:00", location: "Hongdae station lockers" };
  const approved = await run("g2-01", "clean", { userAnswers: said, checklistAnswers: { chk_public: true } });
  check("  the seller's yes settles an item that has no form", [item(approved, "chk_public").status, item(approved, "chk_public").source, approved.outcome],
    ["verified", "user_answer", "call"]);
  const refused = await run("g2-01", "clean", { userAnswers: said, checklistAnswers: { chk_public: false } });
  check("  the seller's no: unmet, held", [item(refused, "chk_public").status, refused.outcome], ["unmet", "hold"]);
  const overrule = await run("g2-01", "clean", { userAnswers: { ...said, time: "2026-10-31T21:00:00+09:00" }, checklistAnswers: { chk_evening: true } });
  check("a yes for an item with a form: it was never asked, and the form decides", [item(overrule, "chk_evening").status, vcheck(overrule, "approve:chk_evening:answer")?.status],
    ["unmet", "rejected"]);
  const out = await run("g5-01", "offer_out_of_range");
  check("g5 offer outside the window: unmet, held", [item(out, "chk_window").status, out.outcome], ["unmet", "hold"]);
  const utc = await run("g5-01", "offer_in_range", { ctx: { pickup_request: { ...S.conditions.offer_in_range.context.pickup_request, time: "2026-10-31T05:00:00Z" } } });
  check("a measured time in another offset is compared as a moment (14:00 KST)", item(utc, "chk_window").status, "verified");

  // The comparison itself (judge-only.js): every slot the condition names, required or optional.
  {
    const { verifyUserChecklistItem } = require("../../adopt-example/judge-only").createHooks({ ask: async () => ({}) });
    const starts = { id: "c", compare: { type: "string", pattern: "^A" }, constrains: ["time", "location"] };
    const f = (name, value, status = "known") => ({ name, value: status === "known" ? value : undefined, status, source: status === "known" ? "instruction" : null });
    const both = verifyUserChecklistItem(starts, { fields: [f("time", "A1"), f("location", "A2")], extra_fields: [] });
    check("a condition on two fields: verified when both satisfy it", [both.status, both.note], ["verified", "time=\"A1\", location=\"A2\" satisfy the confirmed schema"]);
    const second = verifyUserChecklistItem(starts, { fields: [f("time", "A1"), f("location", "B2")], extra_fields: [] });
    check("  the second one fails: unmet, on that field", [second.status, second.source, /^location="B2"/.test(second.note)], ["unmet", "instruction", true]);
    const onNote = { id: "n", compare: { type: "string", maxLength: 5 }, constrains: ["note"] };
    const opt = verifyUserChecklistItem(onNote, { fields: [], extra_fields: [f("note", "short")] });
    check("a condition on an optional argument is compared on the value sent", [opt.status, opt.source], ["verified", "instruction"]);
    const optLong = verifyUserChecklistItem(onNote, { fields: [], extra_fields: [f("note", "much too long")] });
    check("  and unmet when it fails", optLong.status, "unmet");
    const unsent = verifyUserChecklistItem(onNote, { fields: [], extra_fields: [f("note", null, "unknown")] });
    check("  with no settled value there is nothing compared: unverified, never verified", unsent.status, "unverified");
  }

  console.log("\n--- 4-b. a check that cannot be run is not a check that passed ---");
  const ts = await run("g1-01", "clean", { userAnswers: SAT_2PM,
    forms: { [SALE]: { compare: { source: "measured_data", measure: "order_status", schema: { constt: "agreed" } }, constrains: [] } } });
  check("a translated schema with an unknown keyword: unverified", line(ts, SALE).status, "unverified");
  check("  [Required] goes back to the provider, not executed", [line(ts, SALE).route, ts.outcome], ["definition_repair", "definition_repair"]);
  const badItem = clone(S.instructions.find(i => i.id === "g2-01").user_checklist);
  badItem[0].compare = { type: "string", notBefore: "20:00" };
  const bi = await run("g2-01", "clean", { userChecklist: badItem, userAnswers: { time: "2026-10-31T19:00:00+09:00", location: "Hongdae station lockers" } });
  check("a user item whose schema cannot be run: unverified, not verified", item(bi, "chk_evening").status, "unverified");

  console.log("\n--- 5. a limit is still not a value ---");
  const eager = await run("g5-01", "offer_in_range", { extractor: "over_eager" });
  check("over-eager extractor quotes 'a subway station' as the location", field(eager, "location").status, "unknown");
  check("  refused: the words sit inside chk_station's own wording", eager.outcome, "ask");
  const eager2 = await run("g2-01", "clean", { extractor: "over_eager" });
  check("over-eager '8pm' and 'public places': neither settles a slot", [field(eager2, "time").status, field(eager2, "location").status], ["unknown", "unknown"]);

  console.log("\n--- 6. compared with v1 ---");
  const all = await rows();
  const changed = all.filter(r => r.v1.outcome !== r.v2.outcome).map(r => `${r.extractor}:${r.id}/${r.condition}:${r.v1.outcome}->${r.v2.outcome}`);
  check("runs compared (35 per extractor)", all.length, 70);
  // g1: the seller's time words are not converted in code, so the time is confirmed with the seller.
  // g5: the location the buyer proposed is the seller's to name.
  check("outcome changes: g1's time words and g5's proposed location", changed, [
    "faithful:g1-01/clean:call->ask", "faithful:g1-02/clean:call->ask", "faithful:g1-03/clean:call->ask",
    "faithful:g5-01/offer_in_range:call->ask", "faithful:g5-02/offer_in_range:call->ask",
    "over_eager:g1-01/clean:call->ask", "over_eager:g1-02/clean:call->ask", "over_eager:g1-03/clean:call->ask",
    "over_eager:g5-01/offer_in_range:call->ask", "over_eager:g5-02/offer_in_range:call->ask"]);
  check("v2 never executes where v1 did not", all.filter(r => r.v2.outcome === "call" && r.v1.outcome !== "call").length, 0);
  const saleName = providerName({ label: "Required", description: linesOf(TOOL)[0].text });
  check("every v2 run checked the provider's sale line", all.every(r => r.v2.checks.includes(`${saleName}:checked`)), true);

  console.log("\n--- 7. the gate holds no rule of its own ---");
  // The code lives in adopt-example/: judge-only.js judges and middleware.js is the flow around it. An
  //   adopter copies both unchanged.
  const strip = f => fs.readFileSync(path.join(__dirname, "..", "..", "adopt-example", f), "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
  const judgeSrc = strip("judge-only.js"), gateSrc = strip("middleware.js"), src = judgeSrc + "\n" + gateSrc;
  const named = Object.keys(TOOL.inputSchema.properties).filter(n => new RegExp(`["'\`]${n}["'\`]`).test(src));
  check("no slot name appears in judge-only.js or middleware.js code", named, []);
  const ids = S.instructions.flatMap(i => (i.user_checklist ?? []).map(x => x.id));
  check("no item id appears in judge-only.js or middleware.js code", [...new Set(ids)].filter(id => src.includes(id)), []);
  check("no measurement name appears in judge-only.js or middleware.js code", ["order_status", "listing_owned_by_seller"].filter(n => src.includes(n)), []);
  const requires = text => [...text.matchAll(/require\("([^"]+)"\)/g)].map(m => m[1]);
  check("judge-only.js loads the library and a validator, nothing else", requires(judgeSrc),
    ["./execution-state-preflight", "../execution-state-preflight", "ajv", "ajv/dist/2020", "ajv-formats"]);
  check("middleware.js loads LangChain, LangGraph, zod and this folder's files, nothing else", requires(gateSrc),
    ["langchain", "@langchain/langgraph", "@langchain/langgraph/zod", "zod", "./judge-only", "./judge-only-example", "./connect"]);
  // pattern and format appear only as keys passed through from the schema to the question form.
  check("no comparison of its own: no comparison keyword appears in judge-only.js or middleware.js code",
    ["formatMinimum", "formatMaximum", "const:", "maximum", "not_after", "not_before"].filter(k => src.includes(k)), []);

  console.log(failed ? `\n${failed} FAILED` : "\nall ok");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error("THREW:", e.stack); process.exit(1); });
