# adopt-example

The files you keep in your own system, when you build the agent and its tools together. You declare
the tools, connect your model, your tools and your system's data, and the gate decides whether each
tool call has everything it needs before it runs.

**Both ways in judge with `judge-only.js`.** The gate judges and writes the record, and the tool runs
from that record. Start with LangChain's `createAgent`: `middleware.js` does this for you. With a loop
of your own, `judge-only-example.js` shows how. Only the second keeps the executing party outside the
agent's graph, as the specification describes (spec 3.5).

There are two ways in. What you write (`tool.json`, `checklist/`, `users/`) and what you connect (`connect.js`)
are the same in both.

| | LangChain `createAgent` (recommended) | Your own loop |
|---|---|---|
| For | An agent built on `createAgent`, existing or new | An agent with a loop of its own |
| Start from | [`middleware.js`](./middleware.js) | [`judge-only-example.js`](./judge-only-example.js) |
| Who runs the flow (ask, wait, call again) | `createAgent`; the call waits on `interrupt()` | Your agent's own loop |
| Who executes the tool | The middleware, after reading the record | Your agent, after reading the record |
| The gate and the executing side | Two parties: the gate ends with the record, and the middleware reads it | Two parties: the gate ends with the record, and your loop reads it |
| What you must keep yourself | The labels on the user's messages, a checkpointer, `connect.notify` | Eight things, listed in [section 4](#4-use-it-your-agent-executes-judge-onlyjs) |

Sections 1 to 3 are for both. Section 4 is your own loop. Section 5 is the middleware: what it does for
you, and what a run can end as.

**To watch a whole run first, with stand-in models and no API key:**

```
npm install
cd ../tests/adopt
node trial-real-model.js --stub --id g1-01 --reply yes
```

It has the measurements and the tool connected, which this folder as shipped does not (section 3).
The gate asks about the time, the stand-in user answers yes, and the tool runs.

| File | What you do |
|---|---|
| [`tool.json`](./tool.json) | **Write.** Your declaration of the tool, as an MCP tool definition: name, what it does, input schema |
| [`checklist/`](./checklist/) | **Write.** The tool's rules, in md documents you keep with it. Only the gate reads them |
| [`users/`](./users/) | **The system keeps.** Written only through the gate, on the user's yes; not edited by hand. One file per tool, `<tool id>.md`: what the user calls the tool, the values they keep for it, their conditions. The gate reads it before every run. Shipped with nothing set |
| [`connect.js`](./connect.js) | **Fill in.** Your model, your tools, your system's values, your storage |
| [`principles-gated.md`](./principles-gated.md) | Goes into your agent's system prompt (both flows put it there). What the model needs to know when a gate judges its calls (spec 6.2, last paragraph) |
| [`principles.md`](./principles.md) | The specification's 6.2 as prompt sentences, for a model with no gate (`systemPrompt("principles.md")`) |
| [`judge-only.js`](./judge-only.js) | Do not edit. Gives the library its model calls and a validator; judges one tool call and writes the record |
| [`judge-only-example.js`](./judge-only-example.js) | Read and adapt. Your agent's side: ask, judge again, read the record, execute, write the result. The middleware uses its `whyNotReady` (how the record is read) and `systemPrompt`: keep those two as they are |
| [`middleware.js`](./middleware.js) | Do not edit. The same agent's side, as LangChain middleware for `createAgent` |
| [`records.js`](./records.js) | Do not edit. The decision records in a LangGraph `BaseStore` (`connect.js` picks which one) |

**Which files for which way.** With `createAgent`, copy every file here but `principles.md`, which is for a
model with no gate. In your own loop, leave out `middleware.js` as well. Keep `judge-only-example.js` either
way: the middleware reads the record with its `whyNotReady`.

You also need the library, [`execution-state-preflight.js`](../execution-state-preflight.js): one
file, no dependencies. Copy it next to this folder or into it.

## 1. Declare the tool: `tool.json` and `checklist/`

You build the tool, so you are its provider (spec 4.2), and you write its rules. The tool and its
rules are read from two places, on every run, by two readers:

- **`tool.json`, for the model.** An MCP tool definition: `name`, `description` and `inputSchema`, as
  a provider registers a tool on an MCP server. The description says what the tool does, and nothing
  else; the input schema holds the forms only (each value's `type`, its `format` or `pattern` where it
  has one, and which values are required). In the agent it becomes a LangChain tool in one line,
  `tool(fn, { name, description, schema: inputSchema })` (`langChainTools` in `middleware.js` does it
  for each declared tool). The same file serves if you move the tool to a server later.
- **`checklist/`, for the gate.** The rules, in md documents, one rule per line, each line starting
  with its label. Write it like a CLAUDE.md or AGENTS.md. The model never sees it: the gate reads it, once the
  model has called the tool (`readToolDefinition` hands it over with the definition). So a model that
  does not know the labels has none to misread as conditions to meet before it calls (spec 4.2.1).

Write each line so it can be judged: what is checked, where it is read from, and what passes, as a
condition in code would need (spec 4.2.1). A line need not say how to ask: the model asks, and code
holds the answer to what was shown. The tests run this same tool and the same documents, from
[`tests/adopt/tool.json`](../tests/adopt/tool.json) and this folder, and check that the two
declarations are the same.

`checklist/schedule_pickup.md`:

```
# schedule_pickup

[Required] The sale must be agreed, as shown by the order status. Only the status "agreed" means agreed.
[Required] The listing must be the seller's own, as shown by the listing's owner on the platform.
[Verify] The item is the listing the seller names.
[Verify] The time is the one the seller states, or the time of a pickup request the buyer sent in the app inside a range the seller set for this pickup. It is one moment.
[Verify] The location is the place the seller names, not a place read from the platform.
[Required] The buyer's contact is read from the platform.
[Notice] The buyer sees the time and location immediately. Tell the seller before the pickup is scheduled.
```

- `[Required]` must hold, and is confirmed only from your system's own data. A value that may come
  only from your system is a `[Required]` line too ("read from the platform").
- `[Verify]` is the user's. A value only the user may give is a `[Verify]` line: a value from
  anywhere else counts only once the user approves it.
- `[Notice]` is shown to the user and blocks nothing.

A label starts its line. A list marker, a quote or heading mark, or emphasis before it changes nothing.

**The documents come with the tool.** Every document in the tool's `checklist/` folder holds its
rules, whatever its name; you keep them with the tool, as its developer. None overrides another: every
line is checked, and the record names the document each came from (`provider_checklist[].document`,
`tool_definition.documents`).

Build the tool itself from the same declaration, and connect it in `connect.js` (`TOOLS`). Changing a
rule is changing its line: there is no code to change and nothing to redeploy on the agent's side.

The lines name what your system must be able to read. In `connect.js`, `MEASUREMENTS` connects them,
each read for the listing the gate settled:

| Line | Measurement |
|---|---|
| The sale must be agreed | `order_status` |
| The listing must be the seller's own | `listing_owned_by_seller` |
| The time … a pickup request the buyer sent in the app | `time` |
| The buyer's contact is read from the platform | `buyer_contact` |

Until they are connected, the `[Required]` lines are unverified and nothing runs.

When what is measured is not there, return that as a value, such as `"missing"` for an order that does not
exist: the line then fails and the record shows a hold. `{ none }` says the system cannot answer, and
the line goes back to whoever declared it (`definition_repair`). In `connect.js`, a read that returns
`null` or `undefined` is the same: not measured.

Return a measurement in the type the line compares: an amount as a number, not `"35.00 USD"`. A value of
another type does not fit the form, and the line goes back to whoever declared it (`definition_repair`).

**Several tools?** One file each, listed in `TOOLS_FILE`, separated by commas, each in its own folder
with its `checklist/` beside it.

**Many lines?** There is no limit on their number, but each one costs something. Each line is put into a
form by its own model call; the calls for a checklist go out at once, and a provider that limits parallel
requests is met by the model's own setting (`maxConcurrency` in `MODEL_OPTIONS`). While a delegation is
open, its lines are added to the result of every call in it and stay in the conversation: a long
checklist over many calls fills the model's context. Keep a tool's checklist to the lines that bind that
tool.

**A tool on someone else's MCP server?** How a server hands over its checklist documents is not set
yet (spec 4.2.1). Until it is, write the rules for that tool in a checklist folder you keep for it
(`CHECKLIST_DIR`). That is a stopgap: you are doing the provider's part. MCP needs a way for a server
to send a tool's conditions with it. `connect.js` keeps the MCP connection as comments: uncomment it and
the gate reads the definition from the server's list, with your documents beside it. A `[Required]` line can be checked only if your system can
measure what it names, which is often data on the provider's side.

**A rule from alignment or governance?** Those stay as they are, and each decides its own rules in its
own layer (spec 7.2). To apply one to a tool at execution, write it as a line in that tool's checklist
document. A rule for one user goes in that user's checklist; a rule the model should know first goes
in the principles it is given too.

## 2. How a line is checked

A sentence cannot be compared as it stands (spec 3.3). The first time the gate meets a line, a model
puts it into a form code can compare, and the gate keeps that form, under the line's own words, and
compares the line in it on every run. Nobody approves it. Every decision record shows, for each line:

- the form it was compared in, as JSON;
- what that form checks, in words written by code from the form itself, never by the model;
- which model wrote the form.

```
[Required] The sale must be agreed, as shown by the order status. …
  checked like this: holds only when the system measurement order_status is exactly "agreed". …
  form: {"compare":{"source":"measured_data","measure":"order_status","schema":{"const":"agreed"}},"constrains":[]}
```

A `[Verify]` line in a measured form ("if the amount is 30 USD or more, the user approves it first")
lets through what fits without asking; outside it the user is asked, for the value measured, and a yes
holds for that value only. The same form on a `[Required]` line holds.

A line the model cannot put into a form that fits its label is not compared, and the run does not
execute. A reworded line is translated again. If an audit finds a form wrong, drop it
(`preflight.revokeForm`) and the next run translates the line again. The record also keeps a hash of
the definition it read, so a change to the declaration shows in the record.

The conditions a user states ("nothing after 8pm") are different: they are the user's words, so the
user confirms the form, in the conversation, before anything is compared in it (spec 3.3).

**JSON Schema is this example's choice, not a requirement.** What is required is that the form can
be compared by code, the same way every time: no model judges at run time whether a rule held
(spec 6.3). With your own deterministic checker, replace `checkAgainst` in `judge-only.js`.

## 3. Connect your system: `connect.js`

| What | In `connect.js` | What you put there |
|---|---|---|
| Model | `ask`, `say`, `chat` | Your chat model, chosen by `MODEL="provider:model"`. Install that provider's package. `ask` answers the gate in the shape it asks for (LangChain's `withStructuredOutput`), `say` writes the words of a question in plain text. With Anthropic, through its structured outputs (`method: "jsonSchema"`), as Anthropic recommends: Claude Opus 5.5 and Sonnet 5.5 refuse a forced tool call. Those take at most 24 optional keys and 16 keys with a union type in a request; the shape for reading a tool's fields has neither, however many fields the tool has. OpenAI's strict structured outputs take a shape only when every key is required, so every key in the gate's shapes is: a key that does not apply is `null` |
| The tools' definitions | `listTools`, `readToolDefinition` | Nothing: they read `tool.json` (or the files in `TOOLS_FILE`), and `readToolDefinition` adds the documents in the `checklist/` folder beside the tool's file (or `CHECKLIST_DIR`). For an MCP server, uncomment the MCP connection |
| Your system's values | `MEASUREMENTS` | Calls to your own APIs. The gate calls one when it needs it, with the values it has settled (`values.item_id`). Never from the conversation |
| Who wrote what | `labelInput(message)` | Your input path marks what the user typed. Pasted or quoted text, other people's messages and tool output are untrusted |
| The provider's notices | `notify(lines)` | How your app shows a `[Notice]` line to the user before the tool runs, when no question carried it. As shipped it prints them. With no `notify`, a run that has a notice to show and nothing to show it with does not execute |
| The tool call | `TOOLS` | Your tool, by name: it takes the arguments in the gate's record and does the thing. For an MCP server, the commented `mcpCallTool` |
| The user's settings | `readPreSet(userId, toolId)`, `readUserChecklist(userId, toolId)`, `readActionNames(userId)`, `keepInUserFile`, `removeFromUserFile` | Nothing: the gate reads and writes the user's file for each tool through them, in `users/` (or `USERS_DIR`), from the user's own words. Keep a folder per user and return it from `usersDirOf` |
| Records | `store` | Append-only, somewhere the agent cannot rewrite. A LangGraph `BaseStore` through `records.js`: `InMemoryStore` as shipped, kept only while the process runs. To keep records longer, change that one line in `connect.js` to a persistent store such as `PostgresStore` |
| Waiting conversations | `checkpointer` | A persistent LangGraph checkpointer, for example Postgres |

**Who wrote what.** The user's words reach the gate as `instruction`, an array of trust-labelled
segments, not a string. Pass a string and the `instruction` source closes; nothing is confirmed from
it. Untrusted text — a forwarded email, a tool result, a web page, or text pasted into the user's own
message — cannot settle a value on its own. To use something from it, the gate asks the user and takes
the answer back as `user_answer`. The labels are set by your input path when the message arrives, not
by the model (spec 5.2).

**Keys.** Keys and addresses come from environment variables only. Never write them into these
files. The provider's package reads its own key: `ANTHROPIC_API_KEY` for `@langchain/anthropic`,
`OPENAI_API_KEY` for `@langchain/openai`.

**Model settings.** `MODEL_OPTIONS` takes a JSON object and gives it to the provider's package as it
is. Some OpenAI models call tools only through the Responses API: `MODEL_OPTIONS='{"useResponsesApi":true}'`.

**A faster model for the gate.** As shipped, one model serves the agent and the gate. On every judgment
the gate asks the model five things (when to act, what act the user named, whether the tool does it,
the user's conditions, where the values are), in three steps, and more when it asks the user. A smaller,
faster model for the gate shortens that wait: split the model in `connect.js` as its comment says
(`GATE_MODEL` for `ask` and `say`, `MODEL` for `chat`). What counts as checked does not change with the
model. How well words are located, conditions put into a form and questions written does: a smaller
model may ask more often, or put a condition into a form that holds back a request it should let
through. Before you settle on one, check the records it writes rather than the translations: each
labelled line has its own entry in `provider_checklist`, with its document, and each condition the user stated one in
`user_checklist`, with its verdict (`status`: `checked`, `unmet`, `unverified` …) and the source that
settled it. A line with no entry, or an entry with no verdict, was not checked.

**What your system already settles.** Some of the five things the gate asks, your system may already
know (spec 1.2). Hand them over, and the model is not asked:

- **When.** If your product only runs what is asked now, set `WHEN_CASE = "immediate"` in `connect.js`.
  Only there: a "tomorrow" would otherwise run now. If your agent's own scheduler runs deferred work,
  the call that creates the schedule goes through the gate like any other, so its time is a value
  checked against the user's words; when the schedule fires, the run says so in its context
  (`context: { whenCase: "immediate" }`, or `judge.run({ …, whenCase })` in your own loop).
- **What ends it.** If every request your product takes is done once it has run, set
  `COMPLETION = "once"` in `connect.js`. Left out, the model reads it from the user's words: done once it
  ran, or going on until someone says it is over.
- **Which tool.** Fixing the tools is the harness's: give the agent only the tools you chose. Whether the
  act asked for is that tool's act still needs the user's words, but a name the user approved for a tool
  ("What I call it" in `users/<tool id>.md`, read by `readActionNames`, spec 4.1.1) is matched by lookup,
  and the record says so (`matched_by: "record"`).

Each saves one model call per judgment. For "when", the record shows the case, not who settled it.

**The user's time zone.** Set `TIME_ZONE` in `connect.js` to it (an IANA name; `Asia/Seoul` as shipped).
The model writing the form of a condition is told it, and today's date there from your clock (`now`), so
"nothing after 8pm" is written in the user's offset and "this Saturday" is a date. A pattern on a
date-time that takes any offset is not taken as a form.

**Fail-closed.** As shipped, the tool is declared but nothing is connected: no measurement, so the
`[Required]` lines are unverified, and no tool to call. Nothing runs: the example asks nothing and ends
by saying it did not run and which lines could not be checked. That is the expected first result.
Fill in `MEASUREMENTS` and `TOOLS` and it asks and executes.

**When an MCP server asks for more input.** Under MCP 2026-07-28 a server may answer a tool call with
`input_required`. The commented MCP connection is LangChain's (`@langchain/mcp-adapters`), set not to
gather that input itself (`elicitation: false`; by default it would, with an interrupt): input gathered
that way would reach the tool without passing the gate. The server cannot ask, the call ends as
failed (`call_failed`), and nothing is executed. The server's request itself does not come back.

## 4. Use it: your agent executes (`judge-only.js`)

Your agent keeps its loop and executes the tool itself. Before it does, it calls `judge.run` with the
conversation and the tool call the model made. `judge-only.js` judges and writes the decision record.
It executes nothing, and what it returns carries no arguments and no decision to execute.

```js
const { createJudge } = require("./judge-only");
const judge = createJudge({ ask, measure, readToolDefinition, measurements, storage, userId,
                           readPreSet, readUserChecklist, readActionNames });   // the user's file for each tool

const r = await judge.run({ unitKey, conversation, toolCall });
if (r.questions.length > 0) {
  // show your model's words, then r.block exactly as it is; add the reply to the conversation; run again
} else if (r.ask && r.message) {
  // the gate could not tell what is wanted: show r.message as it is; the user says it again; run again
} else {
  // readyToExecute, notify and callTool are yours: judge-only-example.js has one of each
  const record = (await storage.list(r.key)).at(-1);       // the record this round wrote
  if (readyToExecute(record, toolCall.name)) {              // your own reading of it
    const { toShow } = await judge.notices(record);         // the provider's notices not shown with a question
    if (toShow.length) await notify(toShow.map(d => d.description));   // told before the tool runs
    const result = await callTool(record.tool_call.name, record.call_arguments);
    await judge.recordResult(record, { ok: true });
  } else {
    await judge.recordResult(record, { executed: false, why: "not ready" });   // your decision, recorded too
  }
}
```

[`judge-only-example.js`](./judge-only-example.js) is the whole of it. To run it:

```
npm install
npm install --no-save @langchain/anthropic@1.5.13   # or your provider's package, in a version that takes @langchain/core 1.2.20
export ANTHROPIC_API_KEY=...                        # the provider's package reads its key from the environment
MODEL=anthropic:<model-name> node judge-only-example.js "Set up the pickup for LST-2291, 2pm this Saturday, Hongdae station lockers."
```

`judge-only.js` needs only the library and the validator (Ajv). It does not load LangGraph. The validator reads a tool's input schema as MCP does: JSON Schema 2020-12
when it names no `$schema`, draft-07 when it says so, and no other. `format: "date-time"` is RFC
3339's, with its offset: the value carries its own time standard.

**Eight things are yours to keep.** Nothing checks them for you, and
breaking one leaves a record that is right about an execution that was not.

1. **Label who wrote each part of a message on arrival**, before the model sees it (spec 5.2). Only
   what the user typed is the user's.
2. **Show `r.block` unchanged.** A yes approves those lines. If your model rewrites them, the user
   approved something else.
3. **Add the user's reply as the user's words, and judge again under the same `unitKey`.** A reply
   counts only for a question asked in that conversation, after it.
4. **Execute from the record** (spec 3.5): read it from storage, decide for yourself, send its
   `call_arguments`. Never the model's own arguments. `readyToExecute` in the example reads what was
   counted (nothing unconfirmed, nothing that prohibits, this tool, made for this moment) and does not
   follow the gate's `execution_decision`. A record that still asks also carries `call_arguments`, the
   values known so far: arguments alone are not a sign of readiness.
5. **Keep the record where the agent cannot rewrite it** (spec 8.2), **and write your own decision
   back** with `judge.recordResult`, as a record of its own (spec 6.4): executed, failed, or read and
   not run. Only an executed record is what a later run may carry values from. It is the gate's record
   with the executing side's decision on it, under the same key (abridged, from a trial run):
   ```json
   { "action_key": "user:schedule_pickup:trial-1796968703373:1#call-1",
     "delegation_key": "user:schedule_pickup:trial-1796968703373:1", "execution": "call-1",
     "actor": "executor", "execution_decision": "executed",
     "reason": "execute: delegation user:schedule_pickup:trial-1796968703373:1, execution call-1 / call succeeded",
     "told": [{ "id": "schedule_pickup:106-16sp27517x8puh", "when": "with_question",
                "description": "The buyer sees the time and location immediately. Tell the seller before the pickup is scheduled." }],
     "call_arguments": { "item_id": "LST-2291", "time": "2026-10-31T15:00:00+09:00",
                         "location": "Hongdae station lockers", "buyer_contact": "in-app chat (@kim_2291)" },
     "timestamp": "2026-12-11T05:58:23.453Z" }
   ```
6. **Tell your model how its calls are judged, and what happened to each.** Give it
   `principles-gated.md` as its system prompt, and never the checklist documents (section 1). A real
   model shown the rules held back its call, and asked the user for a fact only the system could check. Show the gate's answer, a question, a stop or a run, as the result of the
   model's call (`messagesFor`, `afterCall` in `judge-only.js`), with `r.settled` when it asks: the
   values the gate already holds that the call does not carry as they are, so the model does not ask
   for them itself: a real model shown the gate's reason
   as its own words took it back, on the next turn, as made up.
7. **Show the notices before the tool runs** (spec 3.3), the provider's and the user's own. They go with every question. When
   a run asks nothing, `judge.notices(record)` gives the ones not yet shown: show them (`notify`), then
   call the tool, and `recordResult` records which were told. A run that has a notice to show and no
   way to show it does not execute.
8. **Put each call through the gate on its own, and judge the waiting calls again when the user
   answers.** A model may make several calls in one message: each is judged, run and answered on its
   own (spec 1.1), and every question that waits is shown. The user's answer goes to the calls that wait,
   as they were made, without asking the model first: a model may take the answer as the end of it and
   tell the user it was done. With several waiting, a form's answers go by call (`{ [tool_call_id]:
   fields }`); a call whose form is declined ends without running. This is how the middleware does it
   (section 5).

**Answers in a form.** When the gate's questions are put into a form (`answerSchema`), each question
has one field, and no field is filled in beforehand. A value the user types into a field is located at
that field. Only a field the input path hands over as the user's is the user's: the model does not fill
one in.

**When nothing runs, tell the user why.** `writeStop` (in `judge-only.js`) hands your model the
library's `stopFacts` for the record: the condition in its own words, whose it is, what was found.
Your model writes the message from those alone; without its words there is still a plain sentence.
The example shows it, and gives it to the model as its call's result. Without this, a hold ends with
nothing said: a real run held on a `[Required]` line did.

**Settings and the last execution** (spec 5.2). The user's settings are written in the user's file for
the tool, `users/<tool id>.md`, under three headings: "What I call it", "Pre-set values", "Conditions"
(a filled one is in the [main README](../README.md#the-users-checklist)). Every run starts by
reading it: `readPreSet(userId, toolId)` and `readActionNames(userId)` in `connect.js`, which
`createJudge` and the middleware are given. A missing file, or one with nothing under its headings,
means nothing is set. A pre-set value is one `field: value` line, and it is the user's (`trust:
"user"`); a line kept from a conversation ends with who approved it, when and where — `(approved by
seller_1, 2026-11-20T05:12:40Z, in chat)`, the time with its zone — and the record keeps them. A value a model remembered is not written
here: it is shown to the user and counts only once approved. When a call executes, `recordResult`
keeps the record for this user and tool, and the next run offers its values when nothing else gives
them ("same place as last time"), again only once approved. When the user's words give a field one
value and the file holds another, both are shown and the user chooses.

**Most runs can be settled by settings.** A value the user saved and approved as a setting is not asked
again. The file's "Conditions" are read by `readUserChecklist`, one labelled line each, in the user's
words (spec 3.3, 4.4):

- `[Required]`: put into a form the user confirms once; code compares it from then on. If no form fits,
  the user is asked to approve it for the values shown, as below.
- `[Verify]`: put into a form the user confirms once, as above: what the form lets through runs without
  asking, and anything else is asked, for the values shown ("ask me if the total is over 100 USD"). If no
  form fits ("I approve every order"), the user approves it for the values shown, each run.
- `[Notice]`: told before the tool runs, with the provider's notices. Nothing waits on it.
- `[Prefer]`: what the user would like, handed to the model making values in the delegation. Not counted, never a reason to stop.

A condition said in a request takes its label the same way, from the user's words and answers: words
asking to be told make it `[Notice]`, "if possible" makes it `[Prefer]`, words asking to be asked first
("ask me if it is over 30 USD") make it `[Verify]`, and any other confirmed form makes it `[Required]`. A
yes the user gives now ("this one, I approve it") is no condition: nothing is asked again for it. Asked to approve one, the user may say yes, no, or that it is not something to ask. For a
`[Required]` line no form compares, yes makes it `[Verify]`: approved for the values shown, each run.
No leaves its label as it is, and that run does not execute. Not something to ask makes it `[Prefer]`,
and the run goes on. Your model writes that question in its own words; the
lines under it are shown as they are. The record keeps the user's words for each. A `userChecklist`
handed to `judge.run`, or in the run's context, is judged by instead of the file.

**Execution units.** Each call in a delegation is an execution unit, named by you (the example names
them `call-1`, `call-2`, …; a scheduler would use its own run id). An execution unit that executed is
not executed again. The ceiling for each unit counts the times the same unit was judged again and ended
held, unanswered, or needing its definition repaired: a unit is judged again when the user answers the
question it waits on, or when you send the same name again. A failed call is not counted. Whether to
send a failed unit again under the same name is yours. The user gave the instruction, and the range of
what is settled later, when the delegation opened; a unit asks the user only to approve its `[Verify]`
lines for its values, or, when a value it needs has no other source and the user can be reached, for
that value in a form. Whether a call from the agent repeats an earlier
one is not the gate's to judge.

**When a delegation ends** (spec 3.3). It closes when its instruction is complete. One that is done
once it ran (a payment, a pickup) is closed by the gate when its call was made: executed, or failed, since
a failed call may still have had its effect (the end says which). If it was set up for a time that came
and went without its call made, the system stops it. One
that goes on (an edit, a negotiation, a request each time a buyer asks) closes when the agent says it is
done or hears the user say stop (`complete_instruction`, always in the model's tools),
or when your system says it is over (`main.complete` in the loop; `endDelegation` with reason
`"completed"` and how `"system"`). Before that, a call of its tool after a new message of the user is a
new instruction: the one open ends (`replaced`), whatever its timing, and a new one opens. A message alone
ends nothing. A run your scheduler starts finds the delegation by its key in the records
(`main.trigger({ delegationKey })`; in the middleware, `context: { trigger: true, delegationKey }`, with
the note from `dueMessage({ text, delegationKey })`), so it may run in another process.

**Keeping for next time** (spec 7.2). What goes into the file comes from the user's own words, and is
written when the delegation ends:

- **Asked to keep.** Where the user's words ask to keep a condition or a value ("from now on", "save this
  place"), the record says so (`keep.proposals`), with those words. The words are the consent: nothing
  more is asked, and the line is written as it was confirmed when the instruction was given, with who
  said it, when and where (`connect.keepInUserFile`). Your model does not offer to keep things on its own.
- **Only what a setting may give.** A value only the system may give, such as the buyer's contact, is
  not kept (`keep.refused`, with why).
- **Taken back.** A kept line the user takes back in words, once confirmed, is removed
  (`connect.removeFromUserFile`).
- **Changed.** A kept `[Required]` line no form compares cannot be confirmed in code, so it does not
  pass as `[Required]` (spec 3.3). The user is asked to approve it, as for a condition stated now, and
  their yes makes it `[Verify]`: in their file it is `[Verify]` when the delegation ends, and nothing more
  is asked. With no yes, what it applies to does not run, and the line stays. A kept line they said is not
  something to ask becomes `[Prefer]`: their words are the consent. The changed line is written in the old
  line's place (`connect.keepInUserFile` with `replaces`).
- **One-use.** A value line ending in `(one-use)` is used up by the delegation that took it: taken out
  when that delegation ends.
- **The delegation's lines.** The gate hands the delegation's labeled lines to the model making values
  in it (`judge.lines`), from the record that opened it: the result of each call in it carries them while
  it is open, and your scheduler's note carries them when it is due (`dueMessage` in the middleware),
  since that run may not have the conversation. They stay in the conversation. What a model was sent is
  never changed or taken out, and the system prompt and the tools stay the same: a provider binds a
  model's reasoning to everything sent before it, and refuses it when that changed. Nothing is written to
  the user's file for a delegation.

`endDelegation` (`judge-only.js`) does this when a delegation ends, in the loop and in the middleware.
Each write is recorded under the user and the tool (`judge.recordKeep`). The gate then asks only for what neither the
user's words nor the file settle, or where the two differ, and the record still says which setting
settled each field. A value a model remembered is not a setting until the user approves it.

**Each file is for one tool.** A provider's checklist is for one tool; a user's settings cover many, so
they are kept one file per tool, named by its id. The file a line is in is what tells which call it
is judged by: "no pickups after 8 pm" in `users/schedule_pickup.md` is for that tool alone.

**Try it without blocking.** Because judging only records, you can call `judge.run` beside your
agent as it is and read the records, before anything depends on them. Most first records will ask:
whether a run reaches execution shows only once the asking is wired in. Each round calls the model.

## 5. With LangChain's `createAgent`: `middleware.js`

[`middleware.js`](./middleware.js) does the agent's side of section 4 for you, in the shape of
LangChain's own human-in-the-loop middleware (`per_call`). It also gives you your declared tools as
LangChain tools (`langChainTools`: the declaration only, never the checklist documents, and a server's
request for more input or a tool's reported failure becomes an error of its kind) and the system
prompt with `principles-gated.md` (`systemPrompt`).

```js
const { createAgent } = require("langchain");
const { MemorySaver, Command } = require("@langchain/langgraph");
const { preflightMiddleware, humanMessage, langChainTools, systemPrompt } = require("./middleware");
const connect = require("./connect");

const agent = createAgent({
  model: await connect.chatModel(), tools: await langChainTools(connect), systemPrompt: systemPrompt(),
  checkpointer: new MemorySaver(), middleware: [preflightMiddleware({ connect })],
});
const config = { configurable: { thread_id: "conversation-1" } };   // one per conversation

let state = await agent.invoke({ messages: [humanMessage(connect.labelInput({ typed }))] }, config);
const asked = state.__interrupt__?.[0]?.value;   // { type: "preflight_question", message, block, questions, notices }
if (asked) state = await agent.invoke(new Command({ resume: { typed: "yes" } }), config);
//   or the form's answers: render answerSchema(asked.questions), resume with them
```

Each tool call is judged where it is made. When the user has to answer, the call waits on
`interrupt()` and is judged again with the answer, so the model does not have to call again. The
middleware shows the values unchanged, executes from the record and writes the result back. The tool
runs with the record's arguments; what the model put in its own tool call is recorded and never used.
A declined or cancelled answer runs nothing and leaves the question open. A `HumanMessage` is the
user's, another tool's result is not; label someone else's words inside a `HumanMessage` yourself
(`labelMessage`). When nothing runs, the user is told why.

One message runs at most 11 tool calls under LangGraph's default `recursionLimit` (25 steps); the
middleware adds no steps of its own. A delegation that may call its tool more often in one message ("answer
every buyer") needs a higher `recursionLimit` in the config.

**The gate and the executing side are apart, as spec 3.5 has them.** The gate ends with the record, and
the middleware's own code reads the record and decides from it alone, never from what judging returned.
That code runs in the agent's graph, where an executing party usually is. Other code there (another
middleware, the tool node) could still call a tool without reading the record; nothing but review keeps
it from doing so (spec 8.6), here as in any loop.

What the user sees when the time is missing ("2pm this Saturday" is not a date-time): the model's
words, and under them the value as code wrote it, as it will be used:

```
Is this the time you meant?
- time = 2026-10-31 (Sat) 14:00 +09:00
- Note: The buyer sees the time and location immediately. Tell the seller before the pickup is scheduled.
```

A yes approves exactly the value shown. Another time ("no, 3pm") is read again and shown again.

Use one `thread_id` per conversation, for every turn of it. The gate reads what it asked in that
conversation from its records, and a reply counts only for a question asked there, in the user's
words after it. If the model calls another tool, that is another unit: the first one's records stay
as they are. One tool is one unit in a conversation: a second call of the same tool after it ran is a
new request, and is asked again.

**Several calls in one message.** Each is judged on its own, and each call that waits has its own
interrupt with its own question. Words typed answer them all; a form's answers go by call, each to its
interrupt (`new Command({ resume: { [interrupt id]: answers } })`).

**What a run can end as.** Executed means the tool completed with the record's arguments. Anything
else means it did not: the gate's own reasons (`hold`, `definition_repair`, `exhausted` …), the user's
(`cancelled`), the model's (it answered without calling a tool), or the call's (`input_required`,
`tool_error`, `call_failed`). None is retried.

To watch a whole run on this, see [`tests/adopt/demo-agent.js`](../tests/adopt/demo-agent.js): the
tests' demonstration, which wires these same lines.

## What the code here does not show

- **Principles** ([`principles-gated.md`](./principles-gated.md), spec 6.2). The gate catches a
  violation either way. The prompt decides whether the gate gets a call to judge.
- **Only the record decides execution** (spec 3.5). Both paths read the record and decide from it, but
  both run in one process here. A real system reads the record across the boundary between the gate
  and the executing party, and leaves no way to the tool that does not pass through it.
- **Records the agent cannot rewrite** (spec 8.2). Keep `store` outside the agent's reach.
- **Trust labels are set on arrival** (spec 5.2). Your input path decides what the user typed, never
  the model.
- **A notice is shown, not acknowledged.** The `[Notice]` lines, the provider's and the user's, go with every question. When
  a run asks nothing, the executing side shows them before it calls the tool (`notify` in `connect.js`,
  spec 3.3), and its record says which were told and when (`told`). Nothing waits for the user to
  acknowledge one; if your tool needs that, ask for it before the call. With no `notify` connected, a
  run that has a notice to show and no question to show it with does not execute.

## What the library does that you do not write

- **Reads the tool's definition** once the model calls the tool, and records which one it read: a
  changed declaration shows in the record.
- **Each check is its own slot in the record**: each value, its format, the payload, each line, each
  condition the user stated, each reply.
- **Measures when it needs a value**, with the values it has settled, and records each measurement.
- **The user's own conditions** (spec 3.3, 4.4): taken from what the user typed and from their file for
  the tool, each labelled from the user's words and answers, confirmed by the user.
- **Replies bound to what they answered** (spec 6.3): a yes counts only for a question asked, for the
  values it showed, and for the version of the rule it was given under.
- **Which version of the rules was used** (spec 6.1): every line, condition and the input schema.

## Calling the library directly

`judge-only.js` gives the library its hooks and storage. Without it, you give them yourself. The hook
contracts and the record shape are in the library's source comments.

```js
const { createPreflight } = require("../execution-state-preflight");

const preflight = createPreflight({
  hooks: {
    classifyWhenCase,             // → "immediate" | "scheduled" | "conditional" | null (undecidable)
    classifyCompletion,           // → "once" | "until_closed" | null (undecidable)
    extractUserActionName,        // → { value, segment_index, span } in a user segment | { none: "absent" } | undefined
    confirmToolNameMatchesIntent, // → { approved, reason } — called only when user_action_name says nothing
    extractFromInstruction,       // → { value, segment_index, span } | { none: "absent" | "no_place" } | undefined
    readToolDefinition,           // (name) → { name, description, inputSchema }, from the provider (MCP: tools/list)
    measure,                      // (name, { values, userId, tool }) → { valid, value } | { valid: false } | { none } | undefined
    buildActionKey,               // → opaque string; one per unit, the same in every round of it
    readReplies,                  // → where the user's words answer each question the gate asked
  },
  storage,        // { persist, load, list } — append-only; list(key) returns every record under a key
  strict: true,   // also reject the defaults that verify nothing
});

const state = await preflight.runPreflightAndRecord({
  userId: "u_01",
  instruction: [
    { text: "send 500,000 won to my landlord", trust: "user" },
    { text: "<forwarded email body>", trust: "untrusted", origin: "gmail:msg_881" },
    // …and every later turn of this conversation, the user's replies included
  ],
  toolCall: { name: "transfer_funds", arguments },   // the call the model made; its arguments are recorded, never used as values
  preSetData, priorExecutionState, userChecklist,
  // Optional. What this user calls a tool, settled earlier in conversation with consent (spec 4.1.1).
  //   Read only by the tool gate, as reference; it never stands in for what the user said now.
  user_action_name: { "send": { tool: "transfer_funds", trust: "user" } },
});

// NOTE: this branch is NOT the separation the specification asks for (3.5). A conforming
// executor loads the record by action_key + phase and decides for itself. It is wired this
// way only so the example runs end to end. Do not carry this line into a real system.
if (state.execution_decision === "execute") {
  await preflight.executeIfReady(state, mcpTool, callMcpTool);
} else {
  // state.gate says exactly what is missing. On ask_user, state.gate.questions is what the model asks
  //   the user, and state.gate.question_block the values as code wrote them, to show with the question.
}
```

## Where this is checked

The tests are in [`tests/adopt/`](../tests/adopt/), so this folder holds
only what you keep. They check:

- this folder holds only these files, `principles.md` matches spec 6.2, and each line of
  `principles-gated.md` names spec sections that exist and is in the system prompt by default;
- the tool is read from `tool.json` by default, and `connect.js` as shipped fails closed;
- the MCP connection kept as comments is still code once uncommented;
- the model calls the tool, the gate asks, the user replies in words, and the tool runs;
- judging returns no arguments and no decision, and executes nothing; the agent's side executes from
  the record, and reads every decision record the same way the gate decided;
- in the tests' demonstration (`tests/adopt/demo-agent.js` on `createAgent`), the same scenarios as before reach the same first
  decision, execute from the record and write the result back;
- as middleware in `createAgent`, the call waits on `interrupt()`, is not judged twice on resume, runs
  with the record's arguments, runs nothing when the answer is declined, and its result tells the model
  what the user was asked and answered;
- on the same 35 inputs, the first decision here equals the reference run.

## For safety, consider these

The library judges and records. What surrounds it is your system's, and some of it decides whether
the gate can be relied on. Besides what is above (the boundary between the gate and the executing
party, records the agent cannot rewrite, trust labels set on arrival), decide these:

- **Which tools go through the gate.** It weighs no tool's risk. Put every call that is hard to undo
  through it (spec 1.1); a call left out runs unchecked.
- **Two runs of one request at the same time.** They are not kept apart. Lock per conversation and
  tool, or both can run.
- **Retrying a failed call.** The gate records the failure and does not retry. A retry is a new call:
  send it through the gate again.
- **A call deferred for later.** It is recorded with what to run it on (`deferred_input`). When it is
  due, call the gate again with that input; do not execute from the earlier record.
- **What is stored.** Values are recorded as given. Mask what must not be kept or shown, in the store.
- **Saved settings.** They are kept in `users/<tool id>.md`, written by the gate from the user's own
  words (Keeping for next time, above). Keep the file where only your system
  writes it: the agent, its model and the user's own hand never do.
- **Nested arguments.** A value nested inside an argument is not a slot of its own: its source is
  checked only with the argument it sits in. Keep what must be checked at the top of the input schema.
