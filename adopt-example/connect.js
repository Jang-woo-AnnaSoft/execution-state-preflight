"use strict";

/**
 * Where the gate meets your system. Fill in this file; nothing else in the folder needs code.
 *
 *   ask                 the model, for the gate's questions to it: told where to look, it reports where
 *                       the user's words are, and writes what it is asked to write as JSON
 *   chat                the agent's model: reads the conversation and the tools, and calls a tool
 *   listTools           the tools, as you declare them (tool.json); or as an MCP server lists them
 *   readToolDefinition  one tool's definition, from that list: the gate reads it itself
 *   measure             your system's values, read when the gate asks, with the values it has settled
 *   labelInput          who wrote each part of an incoming message
 *   notify              the provider's notices, shown to the user before the tool runs
 *   callTool            the real tool call: your own tool; or the MCP server's
 *   store               where decision records and kept translations go
 *   readPreSet, readUserChecklist, readActionNames   the user's file for each tool (users/<tool id>.md):
 *                       the values they keep, their conditions, what they call the tool. The gate reads
 *                       and writes the file through these (keepInUserFile, removeFromUserFile); here is
 *                       only where it is kept
 *   checkpointer        where a conversation waits while the user answers
 *
 * Keys and addresses come from the environment, never from this file:
 *   MODEL            "provider:model", e.g. "anthropic:<model-name>" or "openai:<model-name>".
 *                    Install that provider's package too (e.g. npm install @langchain/anthropic).
 *                    The provider package reads its own key from the environment
 *                    (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY).
 *   MODEL_OPTIONS    optional: a JSON object given to that package as it is, e.g. '{"useResponsesApi":true}'
 *                    for an OpenAI model that calls tools only through the Responses API
 *   TEMPERATURE      optional: sent only when set, e.g. TEMPERATURE=0
 *   TOOLS_FILE       your declaration of the tools: MCP tool definitions, one JSON file each,
 *                    separated by commas (default ./tool.json, beside this file)
 *   MCP_SERVER_URL   only with the MCP connection below, uncommented: the server that serves the tools
 *   USERS_DIR        optional: the folder of the user's files, one per tool (default ./users, beside this file)
 *
 * A function left unconnected fails closed: a measurement that is not connected is "not measured", so
 * a check that needs it is unverified and the run does not execute.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { MemorySaver, InMemoryStore } = require("@langchain/langgraph");
const { recordStore } = require("./records");

// ── the model ──────────────────────────────────────────────────────────────────────────────────
// The model is chosen once, at start, from MODEL. It is not chosen per request: what the gate is
//   given to read should not change with outside input. Changing the model changes how well words
//   are located, never what counts as checked.
// To use two models, split here. One model serves both places by default, and nothing requires two.
//   The gate's questions to the model go through ask and say; the agent's turns go through chat.
//   1. Make a second model() beside this one, from its own variable (e.g. GATE_MODEL), chosen once too.
//   2. Call it in ask and say, and leave chat on this one.
//   3. Set MODEL_NAME from that variable: it is the name recorded on each translation, and the gate's
//      model is the one that writes them.
//   Install the second provider's package if it differs. The gate's model decides how well words are
//   read and questions are put, so a smaller one may ask more often; what counts as checked is the same.
let modelPromise = null;
function model() {
  if (!modelPromise) {
    if (!process.env.MODEL) throw new Error("set MODEL, e.g. MODEL=anthropic:<model-name>");
    const { initChatModel } = require("langchain/chat_models/universal");
    modelPromise = initChatModel(process.env.MODEL, modelOptions());
  }
  return modelPromise;
}
// The provider's own settings, from MODEL_OPTIONS: a JSON object, given as it is. This file reads
//   nothing in it; which settings there are is the provider package's. Not a JSON object: an error,
//   before any model is called.
// No sampling setting is sent unless you set one: some models refuse a temperature other than their
//   default. TEMPERATURE=0 sends it, for a model that takes it, over one in MODEL_OPTIONS.
function modelOptions(env = process.env) {
  let options = {};
  if (env.MODEL_OPTIONS !== undefined && env.MODEL_OPTIONS !== "") {
    try { options = JSON.parse(env.MODEL_OPTIONS); } catch (e) { throw new Error(`MODEL_OPTIONS is not JSON (${e.message})`); }
    if (options === null || typeof options !== "object" || Array.isArray(options)) throw new Error("MODEL_OPTIONS must be a JSON object");
  }
  const temperature = env.TEMPERATURE;
  return temperature === undefined || temperature === "" ? options : { ...options, temperature: Number(temperature) };
}
const MODEL_NAME = process.env.MODEL ?? "model";
const textOf = res => (typeof res.content === "string" ? res.content
  : (res.content ?? []).map(p => (typeof p === "string" ? p : p?.text ?? "")).join(""));

// The gate's model calls. An answer not in the shape asked is an error: the gate treats a failed
//   extraction as "not found", never as a value.
async function ask(_model, system, user, hook, schema) {
  return askWith(await model(), system, user, hook, schema, structuredMethod());
}
// How the shape reaches the provider. Anthropic: its structured outputs (method "jsonSchema"), as it
//   recommends; Claude Opus 5.5 and Sonnet 5.5 refuse the forced tool call LangChain sends otherwise.
//   Another provider: LangChain's default for it.
function structuredMethod(env = process.env) {
  return String(env.MODEL ?? "").startsWith("anthropic:") ? "jsonSchema" : undefined;
}
// The answer's shape, given with each call (judge-only.js), is the model's to keep: LangChain's
//   withStructuredOutput hands it to the provider (structuredMethod, below) and reads the
//   answer back. Only the shape: what the values say is the gate's to check. An answer the provider
//   could not read in that shape is an error, with what the model wrote kept in it: the gate treats the
//   failure as unconfirmed, and the text says why.
async function askWith(m, system, user, hook, schema, method) {
  if (!schema || typeof schema !== "object") throw new Error(`no shape given for the model's answer (${hook ?? "ask"})`);
  const res = await m.withStructuredOutput(schema, { name: hook ?? "answer", includeRaw: true, ...(method ? { method } : {}) })
    .invoke([{ role: "system", content: system }, { role: "user", content: user }]);
  if (res?.parsed && typeof res.parsed === "object") return res.parsed;
  const t = (res?.raw ? textOf(res.raw) : "") || JSON.stringify(res?.raw?.tool_calls ?? null);
  const raw = JSON.stringify(t.length > 300 ? t.slice(0, 300) + " …" : t);
  throw new Error(`the model's answer was not in the shape asked${res?.parsingError ? ` (${res.parsingError.message ?? res.parsingError})` : ""}: ${raw}`);
}

// The model's plain text, for what is words and not data: the words of a question to the user.
async function say(_model, system, user) {
  const m = await model();
  const res = await m.invoke([{ role: "system", content: system }, { role: "user", content: user }]);
  return textOf(res);
}

// The agent's model, with the server's tools bound as they are listed: name, description, input
//   schema. → { toolCalls: [{ name, arguments, id }, …] }, every call the model made, or { text }. id is
//   the model's id for the call: its result goes back under it (messagesFor).
async function chat({ system, messages, tools }) {
  const m = await model();
  const bound = m.bindTools(tools.map(t => ({
    type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.inputSchema ?? { type: "object" } },
  })));
  const res = await bound.invoke([...(system ? [{ role: "system", content: system }] : []), ...messages]);
  const calls = (res.tool_calls ?? []).map(c => ({ name: c.name, arguments: c.args ?? null, id: c.id ?? null }));
  return calls.length > 0 ? { toolCalls: calls } : { text: textOf(res) };
}

// ── the tools: your declaration, and your call ─────────────────────────────────────────────────
// You build the agent and the tools together, so you are the tools' provider (spec 4.2), and a file
//   like tool.json is your declaration of each: an MCP tool definition (name, description, inputSchema),
//   as a provider registers it on an MCP server. The agent's model and the gate read the tools from it,
//   on every run. Build the tools from the same declaration: a tool that does something its declaration
//   does not say is the provider's gap, here as anywhere.
// The rules are in the tool's checklist documents (spec 4.2.1): md files you keep with the tool, in a
//   checklist folder beside its declaration. Every document there is that tool's, whatever its name.
//   Each line starts with its label ([Required], [Verify], [Notice]). The documents are only the
//   gate's: readToolDefinition hands them over, listTools does not.
function readToolFile(text) {
  const t = JSON.parse(text);
  if (!t || typeof t.name !== "string" || typeof t.description !== "string" || !t.inputSchema || typeof t.inputSchema !== "object") {
    throw new Error("tool file: not a tool definition (name, description, inputSchema)");
  }
  return t;
}
const toolFiles = () => (process.env.TOOLS_FILE ?? path.join(__dirname, "tool.json"))
  .split(",").map(f => f.trim()).filter(Boolean);

async function listTools() {
  return toolFiles().map(f => readToolFile(fs.readFileSync(f, "utf8")));
}

// Every document in a tool's checklist folder, as { document, text }. The folder is the one beside the
//   tool's file (./checklist for ./tool.json), or CHECKLIST_DIR, which is for one tool. No folder: no
//   documents. Their labelled lines are read by the library (checklistLines).
const checklistDirOf = file => process.env.CHECKLIST_DIR ?? path.join(path.dirname(file), "checklist");
function readChecklist(dir = checklistDirOf(path.join(__dirname, "tool.json"))) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(".md")).sort()
    .map(f => ({ document: f, text: fs.readFileSync(path.join(dir, f), "utf8") }));
}
// The definition as the gate reads it: the declaration, and the checklist documents beside it.
const withChecklist = (tool, dir) => ({ ...tool, checklist: readChecklist(dir) });

async function readToolDefinition(name) {
  for (const f of toolFiles()) {
    const tool = readToolFile(fs.readFileSync(f, "utf8"));
    if (tool.name === name) return withChecklist(tool, checklistDirOf(f));
  }
  throw new Error(`no tool named ${JSON.stringify(name)} is declared`);
}

// Your tools, by name: each takes the arguments in the gate's record and does the thing. Called only
//   with those, once the record reads as ready. A tool not connected here is not called: the run ends as
//   call_failed, and nothing happened.
const TOOLS = {
  // schedule_pickup: async args => pickups.create(args),
};

async function callTool(name, args) {
  const run = TOOLS[name];
  if (!run) throw new Error(`the tool ${JSON.stringify(name)} is not connected in connect.js`);
  return run(args);
}

// ── or: the tools on an MCP server, through LangChain's MCP connection ──────────────────────────
// When the tools are someone else's, served by an MCP server, read them from the server instead: set
//   MCP_SERVER_URL, uncomment this block, and use mcpListTools, mcpReadToolDefinition and mcpCallTool
//   as listTools, readToolDefinition and callTool (module.exports, at the end of this file). The
//   connection is LangChain's (@langchain/mcp-adapters).
//   How a server hands over its checklist documents is not set yet (spec 4.2.1): MCP's tool definition
//   has no place for them. Until it has, the rules for a server's tool are the ones you write in a
//   checklist folder you keep for that tool (CHECKLIST_DIR). That is a stopgap: you are doing the
//   provider's part. MCP needs a way for a server to send a tool's conditions with it; when it has one,
//   this changes. A labelled line the server writes in its description is prose, as the rest of it, and
//   no condition. Note that a [Required] line can only be checked if your system can measure what it
//   names — often data on the provider's side.
//
// elicitation: false. MCP 2026-07-28 lets a server answer tools/call with input_required: it asks the
//   user for more input before it completes the call. The adapter, by default, would gather that input
//   itself, with a LangGraph interrupt, and call again. Here it must not: input gathered that way
//   reaches the tool without going through the gate, and is in no decision record. With elicitation
//   off, the client does not declare it, the server cannot ask, and the call ends as failed, not
//   executed. If your tool needs that input, the provider declares it in the input schema, where the
//   gate asks for it and checks it. (The server's request itself does not come back: only that the
//   call did not complete.) Checked against a local server on 2026-07-28 with adapter 2.0.3.
// The definitions: the server's list is read again for each definition the gate reads, so the gate
//   reads what the server serves, and the record keeps a hash of the definition it read.
//
// let mcp = null;
// function mcpClient() {
//   if (!mcp) {
//     if (!process.env.MCP_SERVER_URL) throw new Error("set MCP_SERVER_URL");
//     const { MultiServerMCPClient } = require("@langchain/mcp-adapters");
//     mcp = new MultiServerMCPClient({
//       servers: { tools: { url: process.env.MCP_SERVER_URL, elicitation: false } },
//       prefixToolNameWithServerName: false,   // the tools keep the names their definitions have
//     });
//   }
//   return mcp;
// }
//
// // The definitions as the server lists them: name, description, inputSchema.
// async function mcpListTools() {
//   const client = await mcpClient().getClient("tools");
//   return (await client.listTools(undefined, { cacheMode: "refresh" })).tools;
// }
//
// async function mcpReadToolDefinition(name) {
//   const tool = (await mcpListTools()).find(t => t.name === name);
//   if (!tool) throw new Error(`the server lists no tool named ${JSON.stringify(name)}`);
//   return withChecklist(tool);
// }
//
// // Called only with the arguments in the gate's record, once the record reads as ready: the adapter's
// //   LangChain tool. A result the tool reports as an error comes back as one; a call that did not
// //   complete (it failed, or the server asked for input) is thrown.
// async function mcpCallTool(name, args) {
//   const tool = (await mcpClient().getTools()).find(t => t.name === name);
//   if (!tool) throw new Error(`the server lists no tool named ${JSON.stringify(name)}`);
//   try {
//     const content = await tool.invoke(args);
//     return { content: typeof content === "string" ? [{ type: "text", text: content }] : content };
//   } catch (e) {
//     if (e?.result?.isError) return e.result;
//     throw e;
//   }
// }

// ── measure: your system's values ──────────────────────────────────────────────────────────────
// One entry per measurement this system can read. The names are what a comparable form may name. The
//   gate calls measure(name, { values, userId }) when it needs one, with the values it has settled in
//   this round: "the order status of the listing the seller named" reads values.item_id. Return the
//   value as your system holds it. Do not take it from the conversation: a value the user or the buyer
//   typed is not a measurement.
//   For the pickup tool's lines:
const MEASUREMENTS = {
  // order_status: async ({ values }) => (await orders.byListing(values.item_id)).status,
  // listing_owned_by_seller: async ({ values, userId }) => (await listings.get(values.item_id)).ownerId === userId,
  // buyer_contact: async ({ values }) => (await orders.byListing(values.item_id)).buyer.contact,
  // time: async ({ values }) => (await pickupRequests.latest(values.item_id))?.time,   // a request the buyer sent in the app
};

async function measure(name, settled = {}) {
  const read = MEASUREMENTS[name];
  if (!read) return { valid: false };   // not connected: not measured
  const value = await read(settled);
  return value === undefined || value === null ? { valid: false } : { valid: true, value };
}

// ── labelInput: who wrote what ─────────────────────────────────────────────────────────────────
// Set on arrival, by your input path, never by the model (spec 5.2). Only what the user typed is
//   "user". A pasted, forwarded or quoted message, an attachment, another person's message or a
//   tool's output is "untrusted": the gate never settles a value or an act from it.
//   form: the answers from a form made from the gate's questions (answerSchema), as the user's segments,
//     one per field (5.2). Only what the user entered: never a field a model or the system filled in.
function labelInput({ typed, context = [], form }) {
  if (form !== undefined) return require("./judge-only").formSegments(form);
  return [
    ...context.map(c => ({ text: c.text, trust: "untrusted" })),
    { text: typed, trust: "user" },
  ];
}

// ── notify: the provider's notices ─────────────────────────────────────────────────────────────
// A [Notice] line is told to the user before the tool runs (spec 3.3). The notices go under every
//   question; when a run asks nothing, they are shown through here, and then the tool runs. Nothing is
//   waited for: a notice is told, not acknowledged. Put your own way to reach the user here. Without
//   this function, a run that has a notice to show and no question to show it with does not execute.
async function notify(lines) {
  for (const l of lines) console.log(`Note: ${l}`);
}

// ── store: decision records ────────────────────────────────────────────────────────────────────
// Append-only, in a LangGraph BaseStore (records.js). load returns the latest record that executed, for
//   the key (spec 5.2). list returns every record under the key, oldest first: the gate reads what a
//   conversation was asked, and the kept translations of the provider's lines, with it. steps: the
//   middleware's own judging steps, kept so that resuming does not judge again.
// InMemoryStore keeps the records only while this process runs. To keep them longer, change this one
//   line to a persistent store, for example PostgresStore:
//     const { PostgresStore } = require("@langchain/langgraph-checkpoint-postgres/store");
//     const baseStore = PostgresStore.fromConnString(process.env.DATABASE_URL);   // await baseStore.setup() once
// Keep it where the agent process cannot rewrite records (spec 8.2): not handed to the agent
//   (createAgent's store), where its tools and other middleware reach it.
const baseStore = new InMemoryStore();
const store = recordStore(baseStore);
const steps = recordStore(baseStore, "steps");

// ── the user's file for each tool: users/<tool id>.md ──────────────────────────────────────────
// What the user calls the tool, the values they keep for it, and their conditions, one file per tool,
//   under three headings: "What I call it", "Pre-set values", "Conditions". The gate reads it before
//   every run (readPreSet, readActionNames, readUserChecklist); a missing file, or one with nothing under its headings,
//   means nothing is set. The tool id is the tool's name; with tools from more than one server, give
//   each an id no other has, and name its file by it. A name that could leave the folder ("..", "/")
//   has no file.
// The folder is USERS_DIR, or ./users beside this file. It holds one user's files: keep a folder per
//   user and return it from usersDirOf.
// The gate keeps the file, not the user: a line goes in, changes or goes only through the gate, from the
//   user's own words (keepInUserFile, removeFromUserFile: the connection it writes through); neither the
//   model nor the user edits it by hand. Each line ends with who approved it, when, and where:
//   (approved by seller_1, 2026-11-20, in chat). The user takes a line back by saying so.
const usersDirOf = userId => process.env.USERS_DIR ?? path.join(__dirname, "users");
const APPROVED = /\s*\(approved by ([^,()]+),\s*([^,()]+),\s*in ([^()]+)\)\s*$/;
// A value kept for one use only ends with (one-use): the delegation that took it uses it up, and it is taken
//   out when that delegation ends.
const ONE_USE = /\s*\(one-use\)\s*$/;
// A condition written for one delegation only ends with (for <its delegation key>): written before anything
//   runs in it, so a tool's own model can read it, and taken out when it ends. The gate does not read these:
//   it reads this instruction's conditions from the instruction itself.
const FOR_RUN = /\s*\(for ([^()]+)\)\s*$/;
const userFileOf = (userId, toolId) => (typeof toolId === "string" && /^[A-Za-z0-9_.-]+$/.test(toolId) && !/^\.+$/.test(toolId)
  ? path.join(usersDirOf(userId), `${toolId}.md`) : null);
// A line's words, without who approved it and without (one-use): what a line is matched by.
const lineBody = raw => { const t = raw.trim(), m = t.match(APPROVED); return (m ? t.slice(0, m.index) : t).replace(ONE_USE, "").trim(); };
function readUserFile(userId, toolId) {
  const out = { names: [], preSet: {}, conditions: [] };
  const file = userFileOf(userId, toolId);
  if (!file || !fs.existsSync(file)) return out;
  let section = null;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const heading = raw.match(/^##\s+(.*?)\s*$/);
    if (heading) { section = heading[1].toLowerCase(); continue; }
    const line = raw.trim();
    if (line === "") continue;
    const m = line.match(APPROVED);
    const approved = { approved_by: m ? m[1].trim() : null, approved_at: m ? m[2].trim() : null, approved_in: m ? m[3].trim() : null };
    const withMark = m ? line.slice(0, m.index).trim() : line;
    const oneUse = ONE_USE.test(withMark);
    const body = withMark.replace(ONE_USE, "").trim();
    if (section === "what i call it") {
      for (const q of body.matchAll(/"([^"]+)"/g)) out.names.push({ words: q[1], ...approved });
    } else if (section === "pre-set values") {
      const i = body.indexOf(":");
      if (i > 0) out.preSet[body.slice(0, i).trim()] = { value: body.slice(i + 1).trim(), trust: "user", ...approved, ...(oneUse ? { one_use: true } : {}) };
    } else if (section === "conditions") {
      // One labelled line each, as in a provider's checklist; a line without a label is not a condition.
      const run = body.match(FOR_RUN);
      const words = run ? body.slice(0, run.index).trim() : body;
      const l = words.match(/^(?:[-*+]\s+)?\[([^\]]+)\]\s*(.*)$/);
      if (l && l[2].trim() !== "") out.conditions.push({ label: l[1].trim(), text: l[2].trim(), ...approved, ...(run ? { for: run[1].trim() } : {}) });
    }
  }
  return out;
}

// ── readPreSet: the user's settings for a tool ─────────────────────────────────────────────────
// (userId, toolId) → { field: { value, trust, approved_by, approved_at, approved_in } } (spec 5.2), from
//   "Pre-set values" in the tool's file, one "field: value" a line, the value as written. They are the
//   user's (trust "user"). A value only your system may give, such as the buyer's contact, is not one
//   the user can keep: the gate does not take it from here.
async function readPreSet(userId, toolId) {
  return readUserFile(userId, toolId).preSet;
}

// ── keepInUserFile, removeFromUserFile: writing the user's file, from the user's words ──────────
// What the user's words ask to keep (spec 7.2), or a change of label they said yes to: the line as it
//   was confirmed, under its heading, with who approved it, when and where. A value line replaces the line
//   for the same field; a condition already there is not written twice; a changed label (replaces) is
//   written in the old line's place. Taking back removes the line. The model never calls these: the gate
//   does, when a delegation ends (endDelegation).
const SECTION_TITLE = { "what i call it": "What I call it", "pre-set values": "Pre-set values", "conditions": "Conditions" };
function editUserFile(userId, toolId, section, edit) {
  const file = userFileOf(userId, toolId), title = SECTION_TITLE[section];
  if (!file || !title) return false;
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8")
    : `# ${toolId}\n\n## What I call it\n\n## Pre-set values\n\n## Conditions\n`;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let h = lines.findIndex(l => /^##\s+/.test(l) && l.replace(/^##\s+/, "").trim().toLowerCase() === section);
  if (h < 0) { if (lines.at(-1) !== "") lines.push(""); lines.push(`## ${title}`); h = lines.length - 1; }
  let end = lines.findIndex((l, i) => i > h && /^##\s+/.test(l));
  if (end < 0) end = lines.length;
  const changed = edit(lines, h, end);
  if (!changed) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n").replace(/\n*$/, "\n"));
  return true;
}
const fieldOf = body => { const i = body.indexOf(":"); return i > 0 ? body.slice(0, i).trim() : null; };
async function keepInUserFile(userId, toolId, { section, line, approved_by, approved_at, approved_in, replaces }) {
  const full = `${line}${approved_by ? ` (approved by ${approved_by}, ${approved_at ?? ""}, in ${approved_in ?? ""})` : ""}`;
  return editUserFile(userId, toolId, section, (lines, h, end) => {
    // A changed label: in the old line's place, so the user's order stays. Not there: nothing is written.
    if (replaces) {
      const at = lines.findIndex((l, i) => i > h && i < end && l.trim() !== "" && lineBody(l) === replaces);
      if (at < 0) return false;
      lines[at] = full;
      return true;
    }
    const same = i => i > h && i < end && lines[i].trim() !== "" && (section === "pre-set values"
      ? fieldOf(lineBody(lines[i])) === fieldOf(line) : lineBody(lines[i]) === line);
    const at = lines.findIndex((_, i) => same(i));
    if (at >= 0 && section !== "pre-set values") return false;
    if (at >= 0) { lines[at] = full; return true; }
    let last = h;
    for (let i = h + 1; i < end; i++) if (lines[i].trim() !== "") last = i;
    lines.splice(last + 1, 0, full);
    if (last === h && lines[last + 2] !== undefined && lines[last + 2] !== "" ) lines.splice(last + 2, 0, "");
    return true;
  });
}
async function removeFromUserFile(userId, toolId, { section, line, field }) {
  return editUserFile(userId, toolId, section, (lines, h, end) => {
    const at = lines.findIndex((l, i) => i > h && i < end && l.trim() !== "" &&
      (field ? fieldOf(lineBody(l)) === field : lineBody(l) === line));
    if (at < 0) return false;
    lines.splice(at, 1);
    return true;
  });
}

// ── readUserChecklist: the user's conditions for a tool ────────────────────────────────────────
// (userId, toolId) → the user checklist items from "Conditions" in the tool's file, one labelled line each
//   (spec 3.3, 4.4): [Required], [Verify], [Notice], [Prefer], in the user's words (in_words). A
//   [Required] line is put into a form the user confirms once, and compared by code from then on; a
//   [Verify] line is the user's to approve, for the values shown; a [Notice] line is told before the tool
//   runs; a [Prefer] line is what the user would like, never a reason to stop. Who approved each, when and
//   where, as the line says.
async function readUserChecklist(userId, toolId) {
  return readUserFile(userId, toolId).conditions.filter(c => !c.for).map(c => ({
    id: `uf:${crypto.createHash("sha256").update(`${c.label}\u0000${c.text}`).digest("hex").slice(0, 12)}`,
    label: c.label, stated_as: c.text, description: c.text, in_words: true, trust: "user",
    approved_by: c.approved_by, approved_at: c.approved_at, approved_in: c.approved_in,
  }));
}

// ── writeRunLines, removeRunLines, readForRun: the lines of one delegation ─────────────────────
// Before anything runs in a delegation, the user's conditions and [Prefer] lines from the instruction (the
//   opening record's keep.this_run) are written with (for <delegation key>), so a tool's own model can read
//   them before it works (spec 3.3); when the delegation ends they are taken out. readForRun is what such a
//   tool reads: the user's standing lines and the lines for its own delegation, never another's. How the
//   tool learns its delegation key is yours.
async function writeRunLines(userId, toolId, actionKey, lines) {
  if (!userFileOf(userId, toolId) || typeof actionKey !== "string" || /[()]/.test(actionKey)) return false;
  for (const l of lines ?? []) {
    if (typeof l?.line !== "string") continue;
    editUserFile(userId, toolId, "conditions", (rows, h, end) => {
      const full = `${l.line} (for ${actionKey})`;
      if (rows.some((r, i) => i > h && i < end && r.trim() === full)) return false;
      let last = h;
      for (let i = h + 1; i < end; i++) if (rows[i].trim() !== "") last = i;
      rows.splice(last + 1, 0, full);
      return true;
    });
  }
  return true;
}
async function removeRunLines(userId, toolId, actionKey) {
  return editUserFile(userId, toolId, "conditions", (rows, h, end) => {
    const before = rows.length;
    for (let i = end - 1; i > h; i--) {
      const m = rows[i].trim().match(FOR_RUN);
      if (m && m[1].trim() === actionKey) rows.splice(i, 1);
    }
    return rows.length !== before;
  });
}
async function readForRun(userId, toolId, actionKey) {
  return readUserFile(userId, toolId).conditions.filter(c => !c.for || c.for === actionKey)
    .map(c => ({ label: c.label, text: c.text, ...(c.for ? { for: c.for } : {}) }));
}

// ── WHEN_CASE, readActionNames: what your system already settles (spec 1.2, 4.1.1) ─────────────
// WHEN_CASE: "immediate" if your product only runs what is asked now; the gate then does not ask the
//   model when to run. Left null, the model reads it. A run your scheduler starts says so per run instead.
// readActionNames: (userId) → { "<their words>": { tool, trust: "user" } }, from "What I call it" in every
//   file in the user's folder, each name with the tool its file is for. A name in it is matched by
//   lookup. A name two files claim is left out: it does not tell which tool, and the model reads it.
const WHEN_CASE = null;
// TIME_ZONE: the user's time zone (an IANA name), as your system knows it (the account's region): the gate
//   tells the model writing a condition's form, so a time of day is written in the user's offset.
const TIME_ZONE = "Asia/Seoul";
// now: your system's clock. Today in TIME_ZONE is counted from it ("this Saturday").
const now = () => new Date();
async function readActionNames(userId) {
  const dir = usersDirOf(userId);
  if (!fs.existsSync(dir)) return {};
  const byName = new Map();
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".md")).sort()) {
    const tool = f.slice(0, -3);
    for (const n of readUserFile(userId, tool).names) {
      const seen = byName.get(n.words);
      byName.set(n.words, seen === undefined || seen?.tool === tool ? { tool, trust: "user" } : null);
    }
  }
  return Object.fromEntries([...byName].filter(([, v]) => v));
}

// ── checkpointer: where a conversation waits ───────────────────────────────────────────────────
// MemorySaver loses waiting conversations on restart. For a real system use a persistent one, for
//   example PostgresSaver from @langchain/langgraph-checkpoint-postgres.
const checkpointer = new MemorySaver();

// chatModel: the agent's model itself, for LangChain's createAgent (middleware.js); chat is the same model,
//   called one turn at a time (judge-only-example.js).
module.exports = { ask, say, chat, chatModel: model, listTools, readToolDefinition, readChecklist, withChecklist, measure, labelInput, notify, callTool, store, steps, readUserFile, readPreSet, readUserChecklist, readActionNames, keepInUserFile, removeFromUserFile, writeRunLines, removeRunLines, readForRun, WHEN_CASE, TIME_ZONE, now, checkpointer,
                   MEASUREMENTS, TOOLS, MODEL_NAME, readToolFile, askWith, structuredMethod, modelOptions };
// With the MCP connection above uncommented:
//   listTools: mcpListTools, readToolDefinition: mcpReadToolDefinition, callTool: mcpCallTool
