"use strict";

/**
 * Checklist documents (spec 4.2.1, library 1.48 and 1.49 [CHECKLIST DOCUMENTS]).
 *
 *   node checklist-documents-test.js
 *
 * The provider's conditions kept apart from the tool's description: definition.checklist holds every
 * document the adopting system keeps ({ document, text }). The library reads which lines apply to a
 * tool, records each line's document, and names the documents in tool_definition. The description is the
 * model's: a labelled line in it is no condition, and the model is shown no documents. No model takes part:
 * verifyProviderCondition is a stand-in that rules by the line's document.
 *
 * Optional argument: the path of an earlier library, to check that a definition without documents
 * hashes as it did there.
 */

const path = require("path");
const { createPreflight, checklistLines, ruleHash, toolsForModel, readTranslatedForms } = require("../../execution-state-preflight");
const { locatedActionName } = require("./c2-stub");
const OLD = process.argv[2] ? require(path.resolve(process.argv[2])) : null;

let failures = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(60)} ${ok ? "" : `got=${JSON.stringify(got)}  want=${JSON.stringify(want)}`}`);
}

const TOOL = {
  name: "send_wire",
  description: "Send a wire transfer. Funds leave immediately.",
  inputSchema: { type: "object", properties: { amount: { type: "number" }, recipient: { type: "string" } },
    required: ["amount", "recipient"] },
};
const DOCUMENTS = [
  { document: "send_wire.md", text: "# send_wire\n\n[Required] The account must be open.\n[Notice] Funds leave immediately." },
  { document: "company.md", text: "[Required] No wire over 10000 without the finance team.\n\n# other_tool\n[Required] Not for send_wire.\n\n# send_wire\n[Verify] The recipient is the one the user names." },
  { document: "Ateam.md", text: "# other_tool\n[Required] Only for other_tool." },
];

function hooksFor(definition, rule) {
  return {
    classifyWhenCase: () => "immediate",
    extractUserActionName: locatedActionName(),
    confirmToolNameMatchesIntent: () => ({ approved: true, reason: "single tool" }),
    extractFromInstruction: () => undefined,
    measure: name => ({ amount: 4200, recipient: "ACCT-77" }[name] !== undefined
      ? { valid: true, value: { amount: 4200, recipient: "ACCT-77" }[name] } : undefined),
    readToolDefinition: () => definition,
    buildActionKey: (userId, fixed) => `${userId}:${fixed?.c3_provider_action_name}:${Math.random()}`,
    validateFieldSchema: () => null,
    validatePayload: () => null,
    verifyProviderCondition: c => rule(c),
    // Every line is put into one form: the amount the system measured. Which form is not what this
    //   file is about; that a line from a document is put into a form at all is ([CHECKLIST DOCUMENTS]).
    proposeComparableForm: () => ({ compare: { source: "measured_data", measure: "amount", schema: { type: "number" } } }),
  };
}
function storage() {
  const m = new Map();
  return {
    async persist(k, r) { const a = m.get(k) ?? []; a.push(r); m.set(k, a); },
    async load(k) { const a = m.get(k) ?? []; return a.length ? a[a.length - 1] : null; },
    async list(k) { return m.get(k) ?? []; },
  };
}
const CHECKED = { status: "checked", source: "measured_data", note: "holds" };
const run = (definition, rule = () => CHECKED, lib = { createPreflight }) =>
  lib.createPreflight({ hooks: hooksFor(definition, rule), storage: storage() }).runPreflightAndRecord({
    userId: "u", instruction: [{ trust: "user", text: "send the wire" }], toolCall: { name: TOOL.name }, userChecklist: [],
  });

(async () => {
  console.log("\n--- which lines apply to a tool ---");
  const lines = checklistLines("send_wire", DOCUMENTS);
  check("the tool's own document applies whole", lines.filter(l => l.document === "send_wire.md").map(l => l.text),
    ["The account must be open.", "Funds leave immediately."]);
  check("another document: its lines before any heading, and under the tool's heading",
    lines.filter(l => l.document === "company.md").map(l => l.text),
    ["No wire over 10000 without the finance team.", "The recipient is the one the user names."]);
  check("a document with lines only for another tool adds none", lines.filter(l => l.document === "Ateam.md").length, 0);
  check("a heading that is a labelled line is a line, not a heading",
    checklistLines("t", [{ document: "c.md", text: "# [Required] Under no heading." }]).map(l => l.text), ["Under no heading."]);

  console.log("\n--- in the record ---");
  const withDocs = { ...TOOL, checklist: DOCUMENTS };
  const r = await run(withDocs);
  const items = r.provider_checklist ?? [];
  check("every applying line is a provider item", items.length, 4);
  check("each from a document is declared_in checklist, with its document",
    items.map(i => [i.declared_in, i.document]),
    [["checklist", "send_wire.md"], ["checklist", "send_wire.md"], ["checklist", "company.md"], ["checklist", "company.md"]]);
  check("tool_definition names the documents the lines came from", r.tool_definition?.documents, ["send_wire.md", "company.md"]);
  check("each line from a document is put into a form",
    items.filter(i => i.label !== "Notice").map(i => Boolean(i.form_translation)), [true, true, true]);

  const inDescription = await run({ ...TOOL, description: `${TOOL.description}\n[Required] The account must be open.` });
  check("a labelled line in the description is no condition: the description is the model's",
    [inDescription.provider_checklist?.length, inDescription.execution_decision], [0, "execute"]);
  const fromDocument = await run({ ...TOOL, checklist: [{ document: "send_wire.md", text: "[Required] The account must be open." }] });
  check("  in a document it is one, with the id a description line had: the tool and the line's hash",
    fromDocument.provider_checklist?.[0]?.id, `send_wire:${ruleHash("[Required] The account must be open.")}`);
  const twice = await run({ ...TOOL, checklist: [{ document: "a.md", text: "[Required] Same." }, { document: "b.md", text: "[Required] Same." }] });
  check("the same line in two documents is two items, told apart",
    new Set((twice.provider_checklist ?? []).map(i => i.id)).size, 2);

  const blocked = await run(withDocs, c => (c.document === "company.md" && c.label === "Required"
    ? { status: "unmet", source: "measured_data", note: "over 10000" } : CHECKED));
  check("a company line that does not hold stops the run", blocked.execution_decision, "hold");
  check("  and the record says which document it came from",
    (blocked.provider_checklist ?? []).filter(i => i.status === "unmet").map(i => i.document), ["company.md"]);

  console.log("\n--- what the model is shown, and the forms kept ---");
  const shown = toolsForModel([{ ...withDocs, description: `${TOOL.description}\n[Required] Prose here.` }])[0];
  check("toolsForModel: no checklist documents", "checklist" in shown, false);
  check("  and the description as it is, a labelled line included", shown.description, `${TOOL.description}\n[Required] Prose here.`);
  const forms = await readTranslatedForms({ async load() { return null; } }, withDocs);
  check("readTranslatedForms lists the document lines that apply, each with its document",
    forms.map(f => [f.document, f.wording]),
    items.map(i => [i.document, i.description]));

  console.log("\n--- the definition's hash ---");
  const changed = await run({ ...TOOL, checklist: [{ ...DOCUMENTS[0], text: DOCUMENTS[0].text.replace("open", "active") }, ...DOCUMENTS.slice(1)] });
  check("a changed line changes the hash", changed.tool_definition?.hash !== r.tool_definition?.hash, true);
  const otherToolOnly = await run({ ...TOOL, checklist: [...DOCUMENTS.slice(0, 2), { document: "Ateam.md", text: "# other_tool\n[Required] Changed." }] });
  check("a line for another tool does not", otherToolOnly.tool_definition?.hash, r.tool_definition?.hash);
  const plain = await run(TOOL);
  check("a definition without documents names none", plain.tool_definition?.documents, undefined);
  if (OLD) {
    const before = await run(TOOL, () => CHECKED, OLD);
    check("  and hashes as it did before documents", plain.tool_definition?.hash, before.tool_definition?.hash);
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})();
