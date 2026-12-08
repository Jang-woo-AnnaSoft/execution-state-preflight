# Taking Definition and Verdict Authority Out of the Model
*Intent, values, conditions: **people** should declare them, not the model.*

> This specification deals with missing inputs, not with the correctness of computation.
> Don't trust what the model says. Have code count only whether each validation step was carried out.

*RFC: Declare, judge, record, execute — separating authority from the model*

---

## 0. How this differs from existing approaches

**This is not fixed by fixing the model.** An agent that meets a blank fills it, and one that is blocked looks for another way through. There are two causes. A model does not recognize what it does not know, and it has not been rewarded for saying so or for stopping (section 2). So it is widely assumed that better models will fix this. But the blanks here are mostly not facts the model lacks. They are things missing from the input: a condition the user never stated, a limit nobody declared. What is not in the input cannot be confirmed by reasoning, only guessed more plausibly, and the more plausible the guess, the harder it is to tell from a value that was looked up (2.4). A better model only widens what it decides that nobody declared (7.3). What has to change is not the model but the question.

A model cannot be relied on to say "I don't know" or "this failed." It does not recognize what it does not know, so something outside it has to say that instead. What it can say is where it looked and what came back. That is a statement about an action it performed, not about its own state. Confirmation is reported; non-confirmation is counted outside.

Existing work raises model accuracy and validates input arguments with schemas and hard-coded guardrails. This specification proposes taking back the authority the model has been carrying because no standard existed. What has to be filled in is for the provider to say; filling the blanks that remain is for the user. Without that division, the model took on both. Until now, definition, verdict, and execution all happened in one place: the model. Nothing was recorded. So execution had no grounds.

| Axis | Existing | This specification |
| --- | --- | --- |
| **Who sets the rules** | Nobody, so the model sets them on every call. What to ask and what to skip changes from call to call, and since nothing is kept as a rule, the rules cannot be listed (2.3). | Parties with definition authority (provider, user, adopting system) declare them in external checklists. They change without a deploy, live in a fixed place, and can be listed. Whoever owns a rule changes it as a single line of plain language, not code; developers only maintain the verdict structure (7.2). |
| **What gets checked** | Arguments only. Structured Outputs and Tools schemas check data type and format; there is no field for intent or conditions (2.5). | Intent, values, and conditions (balance, order status) become slots on the same footing. Because the verdict is about the action, conditions need no separate mechanism, and confidence scores are not used (3.3). |
| **Do missing rules show up** | An undeclared item is missing from the record too, so it looks like an item that never existed rather than one that was missed (2.7). | An item that cannot be checked stays UNKNOWN and routes to definition repair (4.5). The gap is not filled, but the record shows who failed to declare what. The model may report a condition missing from the checklist, but the report does not affect execution (4.7). |
| **Is there a reason to trust a filled value** | A looked-up value and an invented one are the same string, so neither the user nor the validator can tell them apart (2.4). | A value filled in by the model does not settle the slot. What is not there is written down as not there, and a check that has not finished is counted as UNKNOWN by code (5.1, 5.2). |
| **Who rules that what was filled is everything** | The model hands over a neat, completed form and a person clicks through (2.2). | Counting code does. People receive blanks, not a filled-in form, and only the items only they can answer come back to them (3.5). |
| **Who decides to execute** | Validation is a branch inside the execution flow, so it can be skipped, and the skip leaves no trace. | The verdict ends in a record. An external executing party looks up that record and makes its own decision. No execution path bypasses the record. |

**The default changes.** Today, an execution that nothing prohibits goes ahead. Nobody can write down everything that should be prohibited, so whatever is left unwritten stays permitted. Under this specification, only an execution unit the user stated (in the instruction or in answers; 5.2) can reach an executable state, and only when everything it needs is confirmed and no confirmed condition prohibits it. That nothing prohibited it is not grounds for execution.

**Stopping is not a failure.** Today, stopping counts as a failure and finishing by any other route counts as a success, so when something is blocked, the agent looks for a way around it that nobody asked for (1.1). Under this specification, an execution that does not run because something was not confirmed is a normal outcome, recorded with its reason (6.4), and the blank goes back to whoever can fill it (4.5).

The model's output is not grounds for execution. It is input for preparing execution. The model does not do less work: value extraction, conversation, and tool candidate matching stay with the model.

Two decision authorities move out of the model. Definition authority, the authority to decide what gets validated, goes to whoever declares the checklist. Verdict authority, the authority to judge whether every checklist item has been confirmed, goes to the counting code. The verdict ends in a record, and execution is left to an external party that reads that record.

For a verdict to serve as grounds for execution, each of these questions needs an answer.

| Question | Where it is covered |
| --- | --- |
| Who decided what gets checked? | 3.3, 4 |
| Where did the value come from? | 2.4, 5 |
| Was everything checked? | 3.4, 6.3 |
| Is there a record of the grounds? | 6.4 |
| Is there a path to execution without it? | 3.5; limits in 8.2 |

### 0.1 Relationship to existing assets

- This is not a new architecture. It extends two assets that already exist: the tool list and the input schema.
- It does not replace format validators or the validation a tool server performs. This specification only produces a decision record; both of those stay on the execution path.
- **It does not replace a permission layer. Permission is granted to a party, so whether a grant still holds and when it is revoked have to be handled separately, and that belongs to the executing party or a policy layer. What this specification looks at is not a party's permission but the state at execution time (3.2, 3.5).**
- It does not replace a layer that validates after the fact either. This specification counts whether the intent, values, and conditions were confirmed from declared sources before execution, and rules deterministically on whether the state is executable (3.5). The aim is not to block but to reach a state in which execution can proceed. The decision record becomes the grounds for execution and for whatever validation follows.

---

## 1. Scope

This specification is not applied to every tool call across the board. What it covers, and which slots it uses, is scaled down per domain.

### 1.1 What it covers

- Applies: irreversible execution. Payments, orders, transfers, deletions, physical control.
- Does not apply: read-only calls are not gated.
- The trade: statements about answer quality are removed from the grounds for a verdict, and input completeness is gained in return. For reversible execution, the gain does not cover the cost. Checking the result and fixing it is the cheaper control.

#### Ruling on what counts as irreversible

An execution is reversible when the party that ran it can restore the prior state on its own. It is irreversible when restoring requires the other party's consent or a third party's cooperation. The ruling does not go by whether an undo exists.

Whether an execution is irreversible is the tool provider's to declare. With no declaration, there is nothing of the provider's to check. A provider that writes no condition is recorded as declaring nothing to check.

| Execution | Undo | What remains |
|---|---|---|
| Transfer | Conditional | The money already reached the other account |
| Email send | Recall | The recipient may already have read it |
| File delete | Trash restore | The change already propagated to outside systems |
| Robot motion | Stop | It may already have touched a person or an object |

An undo restores the state held by the party that ran the execution. It does not restore what was left outside. The ruling is about the latter.

#### Ruling on what counts as one execution unit

One tool call is not necessarily one execution unit. What is ruled on is the state change left outside, not the call.

A call that leaves no state change is not an execution unit. A call that produces more than one state change is that many execution units. Several calls that together make one state change are one execution unit. Each execution unit passes the gate on its own (3.4).

One delegation can produce several execution units. It is not one gate per delegation but one gate per state change. The instruction-time checks of one delegation (4.5) are the basis for every execution unit it produces. A delegation may produce zero or more execution units until it ends, some at the same time. Each is ruled on separately at trigger time against that basis. Once a delegation has opened, the values settled when it opened do not change. Only values made within it may vary; an execution that comes with a value other than one settled at opening does not execute.

An alternative taken when an execution is blocked or fails (withdrawing from another account, reducing the amount, cancelling an existing booking to book again) is not a continuation of the original execution but a new execution unit. If it is not among the execution units the user stated, it is not attempted. No unit can be added to the ones the user set.

Which state changes count as execution units is declared by the party that built the tool. A state change nobody declared does not become an execution unit, so the gate never sees it. Here the change of default in Section 0 does not hold: whatever nothing prohibits still runs. This is a residual risk of the same kind as 8.1.

### 1.2 Slot reduction rules

- Domains with immediate execution only: no trigger slot.
- Systems where the agent's own scheduler runs deferred executions: the execution time is checked as a value of the call that creates the schedule, and the scheduler tells whether this call came from a schedule. Whether the time asked for fits this call remains (4.1).
- Systems where the adopting system fixes the tool for each act: in tool matching, choosing among tools is replaced by that fixing. Whether the act asked for is that tool's act still remains (4.1, 8.1).
- When the same party owns the agent and the tools: the agent's own checklist is still needed, and the per-tool checklist goes in a checklist document (4.2.1).

There is no reduction rule for the user checklist. The fixed checklist settles the execution unit, and provider conditions only add reasons not to execute; this is the only place where the user sets the ranges of values and state. That question is present in every deployment that executes.

---

## 2. Problem definition

Premise: the model is an engine that fills blanks. This is not a defect but trained behavior, so neither prohibitions nor better performance will remove it. Models have been rewarded for finishing the task ([arXiv:2509.04664](https://arxiv.org/abs/2509.04664)). So in conversation they fill the blank rather than say "I don't know," and in execution they look for another way rather than stop. These are two symptoms of the same cause. **It does not presume malice or error. Malice requires breaking something declared, and error requires missing a settled answer. Where nothing was declared, neither exists.** The items below are the failures that appear when this property meets the way systems are built.

### 2.1 Confusing inference with execution authority

- Current systems treat arguments extracted by probabilistic text generation as if they carried the authority to call the API. However high the confidence, inference does not create the authority to change resources or take irreversible action.
- A confidence score measures the probability that a prediction is right. Score an invented value and it gets a high score too. Whether a value was looked up or made up is a fact, not a probability. Scores are not used, not because they are inaccurate, but because they measure something else.
- Authority comes from ownership, not accuracy. Being able to write a rule and being accountable for it go together, and the output of a model that is not accountable cannot be accepted as complete either.

### 2.2 The first draft moves to the model, and automation bias follows

- With traditional forms, the user both filled in the form and reviewed it before approving. In an agent, the model becomes the author of the first draft.
- The more polished the parameters, the more the user skips judgment and just gets through the step. Higher accuracy makes this weakness worse.

### 2.3 Why re-asking and after-the-fact exclusion don't work

- Shared reason: the model is the one deciding what to ask and what to exclude. There is no standard to compare against.
- Re-asking: an instruction to "ask when unclear" is not guaranteed to work. If the model doesn't notice what is missing, or has already filled the blank with a hallucination, the ambiguity is already gone.
- After-the-fact exclusion: "search again, excluding inferred values" cannot be carried out. For the reason in 2.4, they cannot be told apart.
- Output that skipped a question carries no mark that it did. The omission shows up only after execution.

### 2.4 Grounds for trusting a filled value

- A looked-up value and an invented one have the same string form. Nothing in the result tells them apart. Not for the user, and not for a validator.
- Adding another validator (LLM-as-a-Judge) does not solve this. What the judge receives is a call that has already been assembled, and the information needed to tell the two apart is not in it.
- Passing the value along with a provenance label does not work either. The label is produced by the model, so an invented value gets provenance too.

### 2.5 No place to declare conditions

- The input schema is a format for assembling a call, so only arguments get fields. There is no field for conditions.
- The chain: nowhere to write it → not something to validate → nobody declares it → the model assumes it.
- Current validators check schema conformance only. They don't check whether a value is real or whether a condition is missing.
- This is the space where every argument is present and correctly typed, yet execution should not happen. Examples: insufficient balance, a recipient that doesn't exist, unsettled timing, a cancelled order.
- Tool servers sometimes validate conditions. But validation after the call means unnecessary calls. A tool server's rejection reason doesn't end up in a decision record, and it can become a hint for the model to change the value and retry.
- Conditions written as free text in the description go unvalidated as well, since there is no way to confirm the model took them in.

### 2.6 Failure types

Failures are not different kinds of fault. They differ in what was filled in by inference. In all three cases, something the model filled in without a declared source reached execution. The same outcome belongs in a different place depending on what was inferred.

- When a value is inferred (→ wrong execution): no source is designated for looking up the value, so the model fills it in at call time.
- When a condition is inferred (→ execution without instruction): the condition was never declared, so the model assumes whether it holds.
- When intent is inferred: the execution unit the user wants was never declared, so there is nothing to compare against.
  - If what to do (the tool and the state change) is inferred (→ a different execution): the item that settles the checklist changes, so the tool choice diverges, and the values and conditions to check change with it.
  - If an execution unit is added, or the timing (when, or on which event, to run) is inferred (→ execution without instruction): the action is the right one, but an execution the user never set is added, or it runs at a time the user never allowed. Examples: a reservation is full, so the agent cancels the user's existing reservation and books again; given "buy it when the price drops," the model sets the threshold itself and buys at a moment the user didn't expect.

Many blanks start with what the user didn't say. People usually don't know what they left out, so an incomplete instruction is the normal case. The problem is that the model fills the blank, the gap never shows, and the next instruction comes with the same blank.

### 2.7 No record of the verdict

Executions are recorded; verdicts are not. What gets recorded is the tool that was called and the final argument values. Where each value came from, and which conditions were checked, are not recorded.

- Values carry no provenance, so what couldn't be observed before execution stays unobservable in later analysis.
- Undeclared conditions are missing from the record too, so an item that was never checked looks like an item that never existed rather than one that was missed.
- Blocked executions are not recorded. When only executed runs remain, what was filtered out is lost.
- An approval record keeps the fact of approval but not what was shown, so after an incident there is no way to reconstruct what the approver signed off on.

### 2.8 Internal rules scattered everywhere

An agent's own rules are spread across prompts, branches in tool wrappers, and undocumented habits. The problem is not the scattering itself but the cost of change and the inability to check.

- Changing a single rule takes a code change and a deploy.
- With rules in many places, there is no way to list every rule currently in effect.

---

## 3. Core architecture principles

### 3.1 Pipeline

```
[Current structure]
LLM Output ─> [Schema Syntax Check] ─> API Execution
                                        (risk: undeclared conditions guessed)

[Proposed structure]
LLM Output ─> [External Declarative Slots] ─> [Deterministic Gate Counter]
                        │                              │
                        ├─ Source Verification         ├─ Unknown Count == 0
                        └─ Authority Check             └─ KNOWN / NULL / UNKNOWN
                                                       │
                                                       ▼
                                               [Decision Record]
                                                 unknown_count
                                                       │
              ┌────────────────────────────────────────┘
              │  (executing party looks up the decision record)
              ▼
              [Execution Path] ─> [Schema Syntax Check] ─> API Execution
                                       (existing validator kept)
```

### 3.2 Changing what the verdict is about (right answer → correct execution)

- In irreversible execution, what has to be correct is not the generated text but the action taken. An action is correct when it is the action the user intended and it meets the conditions the provider requires.
- What this specification rules on is input completeness, the precondition for that correctness. Correctness can only be assessed once intent, values, and conditions are all declared and every slot is confirmed from its designated source. Whether the confirmed requirements are met is recorded separately.
- Moving the verdict from the generated answer to the action has three consequences. An action is a fact, not a probability, so the verdict comes from counting, not scoring. An unconfirmed intent, value, or condition is in every case the same action, "proceeding without checking," so one counter covers all three. And an action is decided before it happens, so the verdict can come before execution.
- This axis sits at a different layer from an actor's permission. Permission asks whether this actor may perform this action. This specification asks what has to be declared for this execution to stand, and whether it was confirmed. The question is not who holds the permission but whether the grounds for the execution were expressed and confirmed. The two do not replace each other, and ruling on permission is outside the scope of this specification.

### 3.3 Adding intent and conditions (Intent, Condition)

Validation today looks at values only. The input schema checks a value's type and format, and has no place for intent or conditions (2.5). This specification adds intent and conditions to what is validated, alongside values.

- Intent: the execution unit the user wants in this request. It has three parts.
  - Act: what state change is wanted, and for what. It is settled from the user's words in this request, with its location specified (5.2), and nothing else fills it. The user may call the act by a name other than the tool name the system set, and which name points to which tool differs from user to user.
  - Timing: whether it runs now, or at a given time or when a given event happens. A time inside the act is an argument, not a timing. Only when the call itself is put off is it scheduled or conditional.
  - Tool: whether that tool actually provides the requested state change.
- Value: what goes into that unit's tool arguments. What is needed, its format, and what counts as the value, the provider declares; the blanks that remain, the user fills, and a value only the system can answer, the system fills. After a delegation has started, a model may make a value within it (derived_data, 5.2).
  - Words are easily misread. A range or a negation the user stated can be read as a value, and the gate only compares the words with the user's text (5.2). That is why criteria for the ruling are needed. For example, a time is a single point, and a range is not a value.
  - Who may give a value is marked with a label. A value that may be confirmed only from a system source is marked [Required]; it is not filled from the user's words or answers. A value the user must give is marked [Verify]; a value the user did not give directly becomes the value only with the user's approval. A value confirmed by measurement inside a range the user set is approved in advance by that range.
  - A value settled at execution time, one the user does not set when instructing but that is decided by the state at execution or made within the delegation, needs a range. For a value decided by the state, the user sets that range at instruction time (4.5). For a value made within the delegation, the range is the provider's or the user's lines on that field. Without a range, the value does not confirm the slot even if it was measured or made. If the situation changes at execution time, the value is judged within that range. Which values are settled at execution time is declared by whoever declares the slot.
- Condition: what must be confirmed to hold before execution. The provider declares the conditions under which the tool must not run; the user declares the ranges of values and state. A condition never creates a reason to execute; it only adds reasons not to. The grounds for execution come from the execution unit the user stated (Section 0).
  - A condition carries one of three labels. The split does not depend on who declares them: whether the provider or the user declares it, a condition is one of the three.
    - [Required]: something that must be confirmed. It is confirmed only from a declared system source, and user approval does not satisfy it. If it does not hold, the execution does not run. It is written in a form that can be compared.
    - [Verify]: something that needs the user's approval. It creates a user approval slot.
    - [Notice]: something the user must be told before execution. It is not a condition to confirm, so it is not counted, and the user is not asked to acknowledge it. Telling it is the executing party's part. In a delegation whose execution units arise at trigger time, it is told at instruction time.
  - A condition can be declared as a range, by the provider or by the user. If a value or state confirmed by measurement at execution time falls within that range, the condition is met and the user is not asked again. Who produced the value is not considered; only whether it was confirmed by measurement. A value the model read is not a measurement (5.2).
  - Conditions are declared in natural language. When a sentence is clear, the user, the provider and a third party can all check it. A declared sentence is put into a form that can be compared, and at execution time only that form is compared. A user's condition is confirmed by the user, who is asked when the meaning is not clear. A condition that could not be put into a form, and one that had to be confirmed and was not, stay unconfirmed (4.5).
  - [Prefer]: not a condition, and written only in the user checklist. It is what the user would like, read by the model that makes values within a delegation. It creates no slot and is not counted. What must stop an execution is written as [Required] or [Verify]. A [Prefer] in a provider checklist is not read.
  - A user's condition takes its label from the user's words and answers. Put into a form that can be compared, with the form confirmed by the user, it is [Required]. When it cannot be, the user is asked to approve: an answer that it is theirs to approve makes it [Verify]; an answer that it is not something to ask, or "if possible," makes it [Prefer]. Words asking to be told make it [Notice]. The model quotes the user's words; it does not decide the label.

#### 3.3.1 Slots on the same footing (Intent, Value, Condition)

- Intent, values and conditions are all treated as validation slots. Because the verdict is about the action, conditions need no separate mechanism. Counting works the same way for all three, and in the order of settling, intent comes first.
- Confidence scores are not used. A slot's state is decided by whether it was looked up in a declared source, which is a fact, not a probability.
- Once the verdict is separated from execution, "the condition was not checked" can exist as a slot state. Only then do free-text conditions become something that can be validated.

### 3.4 Deterministic slot counter gate

- The verdict involves no model reasoning and no scoring.
- An external validator tallies slot states and, when Unknown Count == 0, rules the check complete. A complete check does not mean the requirements are met.
- The gate runs once per execution unit (1.1).

### 3.5 Changing what is computed (whether to execute → unconfirmed slots)

- The goal of the computation is not whether to execute but pinning down the unconfirmed slots.
- When the model decides what counts as unresolved, it can hide what is unresolved. When an external checklist decides, the system can detect it.
- What a person receives is blanks. The blanks are finite, each one carries its provenance, and the person answers only the items only they can answer.
- The gate only checks unconfirmed slots and records the result.
- The executing party sits outside this specification and decides separately whether to execute, consulting only the decision record.
- A structure that branches on the return value of the verdict function is not separation. There must be no execution path that does not go through the record.
- The gate does not rule on an actor's permission. Permission is granted to an actor, so whether a grant still holds and when it is revoked have to be handled separately, and that belongs to the executing party or a policy layer. The gate compares declared conditions against the state at execution time, so an execution outside those conditions is not one whose permission expired. It was outside what the conditions allowed from the start. When a provider declares the state of a permission as a condition, the gate compares that state; it does not judge whether the permission should be required.
- The grounds for execution have no validity period. What the user declared (instruction, answers, pre-set settings) holds until the user changes it (a one-use setting ends once it has been used), and a change is a new declaration that is ruled on again (6.1, 6.3). A changed checklist is ruled on again as well (6.1). System state is never carried over: it is measured again at trigger time (4.5), and the gap between that measurement and execution is closed at execution (8.3). The validity period of an actor's permission is a separate matter and outside the scope of this specification.

---

## 4. Declarative slot system

Every intent, value, and condition item is registered in an external checklist, separated by the party that holds definition authority. Who defines an item and what resolves it are different axes. A condition declared by the provider may be resolved by a system measurement. Section 4 covers who defines; Section 5 covers the sources that resolve. The definitions of intent, value, and condition are in 3.3.

```
                  ┌─────────────────────────────────────────┐
                  │             Fixed Checklist             │
                  │  - Intent (incl. Tool Match) / Trigger  │
                  └───────────────────┬─────────────────────┘
            ┌──────────────────────────┴──────────────────────────┐
            ▼                                                     ▼
┌───────────────────────────────────────┐ ┌───────────────────────────────────────┐
│       Provider Checklist              │ │         User Checklist                │
│ - Schema / Type Validation            │ │ - User Context                        │
│ - Mandatory Pre-conditions (Balance)  │ │ - Execution Limits & Ranges           │
│ - State Changes & Action Labels       │ │ - User Preference / Approval          │
└───────────────────────────────────────┘ └───────────────────────────────────────┘
```

### 4.1 Fixed Checklist: settles the execution unit. Applies to every call that goes through the gate (Section 1).

- Intent (3.3) is confirmed here: the act, the timing and the tool.
- The act is settled only from the user's words in this request, and nothing else fills it.

**Role of the fixed checklist: the minimum needed to settle the execution unit. Tool matching depends on the act and the timing, so it comes before the user checklist.**

#### 4.1.1 The record of what the user calls a tool

- Other names the user uses for a tool are recorded with the user's consent (6.2), and used only as material to compare against in tool matching.
- This record is not pre-set data and confirms no slot. It never stands in for what the user said in this request, so if the user did not name the act, the user is asked again (4.5). When the record changes, tool matches based on it are ruled on again (6.1).

### 4.2 Provider Checklist: varies per tool.

- The values needed, their format, and what counts as the value (values in 3.3).
- The provider also writes what a value is measured in: for a date and time, which time standard; for a length or a weight, which unit.
- The conditions under which this tool must not run, and how each is checked: ownership, access permission, checks before execution or termination, safety, permitted execution modes (whether split execution is allowed, and so on) (conditions in 3.3).
- The state change that execution causes.

**Role of the provider checklist: declares the conditions under which this tool must not run. The declaring party is whoever built the tool, and that role does not disappear when the agent and the tool are built by the same side.**

#### 4.2.1 How to write them: checklist documents (Checklist Documents)

- Conditions are written in separate checklist documents. A document holds one condition per line, with the label for its kind (3.3): [Required], [Verify] or [Notice].
- A tool's checklist documents are kept and maintained by its developer, with the tool. Documents that come with a tool are that tool's, whatever their names. Where there are several, they do not override one another; all of them apply, and the record keeps, for each line, the document it came from.
- To use labeled sentences as an enforced checklist, the declaring party must be trusted. The gate reads the documents as their declaring party keeps them. When the same party builds the agent and the tool, that party is the provider. The sentences are put into a form that can be compared and compared only in that form (3.3), and the record keeps which definition and documents the verdict was made under. How the documents travel with the tool is not set by this specification.
- Write each labelled line so that it can be judged: what is checked, where it is read from (the name of the system data, or the user's words), and what passes (a value or a comparison). These are what a condition in code needs too. If one is missing, whoever translates the line fills it in, and the same sentence can take a different form each time.
- For a value the user can give and the system can also measure, the sentence says whether the system's value counts too. Left unsaid, the same sentence can be put into a different form each time it is translated. A sentence about such a value has its translated form marked for review. The mark does not change the verdict.
- The model does not read the checklist documents. The verdict does not depend on what the model read.

### 4.3 User Checklist: varies per user and environment.

- The context within the execution unit, ranges of values and state, checks before execution or termination, safety (conditions in 3.3), and what the user would like ([Prefer], 3.3).
- Of the values the provider declares, the blanks the user is to give are filled by the user (values in 3.3).

**Role of the user checklist: sets the ranges of values and state within the settled execution unit. It is filled in after the unit is settled, so it comes after the fixed checklist.**

### 4.4 When checklists are obtained and slots are created

- Slots are created when each of the three checklists is obtained. The act and the timing of the fixed checklist come before tool selection; its tool item is compared once the tool is settled. The provider checklist comes from the tool's declarations once the tool is settled. The user checklist comes from the trusted segments of the instruction once the execution unit is settled.
- The user checklist can grow until execution. The user is still in the conversation until the call starts and can add conditions while answering. In a delegation whose instruction time and trigger time are apart, the checklist settled at instruction time is that delegation's basis. A new condition the user states after that is a new delegation.
- A condition the user approved in advance as a standing setting also enters the user checklist. The adopting system loads it at instruction time, and it is compared the same way as a condition stated in this instruction (5.2). A condition stated in an instruction or an answer becomes a standing setting when the user says to keep it ("from now on" and the like). Those words are the consent to store it, and nothing more is asked. What is stored is the line as confirmed at instruction time; the system stores it, not the model. A line with a confirmed form keeps that form with it. As with a pre-set value, who approved it, when, and where are kept with it (5.2).
- When the tool changes, the execution unit changes. The new unit's checklists are obtained anew, and the earlier unit's records are left as they are.

### 4.5 Resolution routes for unconfirmed state

Items are counted the same way, but resolve differently when unconfirmed. An implementation needs to branch.

- The user can usually answer for values; for conditions, often not. The actual branch, though, is not value versus condition but who can resolve the item.
- There are three routes. The route follows from the allowed sources declared on the slot and from the lookup result. The model does not choose it.
  - (a) Ask the user (ask_user): items the user can answer.
  - (b) System lookup (system_lookup): items only the system can answer. The user is not asked again.
  - (c) Definition repair (definition_repair): the condition itself was never declared, or the middleware cannot interpret it. No user answer fills this; it is a gap on the provider's or the implementer's side. A failed lookup hook also belongs here.
- Hold is not a resolution route. It is the case where the condition was checked and it prohibits execution: the slot is KNOWN, does not go back to asking, and is recorded as unmet. Hold is a finished check (insufficient balance); definition repair is a missing check (an undeclared condition). Merge the two into "cannot resolve" and you lose the information about where the work should go.
- Resolution routes have a ceiling, both asking the user and the system lookup. A route that reaches its ceiling has finished and is not tried again. What the slot becomes when no route remains is settled by 5.1. The adopting system sets the ceiling.
- What is confirmed by asking the user is confirmed at instruction time, and so is the range for a value settled at execution time (3.3). Everything else is checked again at trigger time. If an item must go to the user at trigger time and there is no user to ask, that execution unit does not execute, and the record says there was no one to ask. This is not an unmet item (hold). If the user is asked and no answer comes within the waiting time, it is as if there was no one to ask. The waiting time has an end.

### 4.6 Carrying out the ask

- Items routed to asking the user in 4.5 can be carried out by the model.
- Code builds the list of blanks. Asking the user and bringing the answers back can be the model's job. The list decides what to ask. The model decides how to ask it.
- What the model decides is the form of the asking. It can ask several items at once, choose the order, explain why it is asking, and gather answers that arrive across several turns.
- What the model does not decide is the list itself. It does not drop items or add them, and it does not mark a slot confirmed because an answer came back. The answer is looked up again, and the verdict stays with code.
- Nothing is asked that does not need asking. Items the system can measure never reach the user (previous section), and a value that came up earlier in the conversation is looked up rather than asked again (5.3, 6.2).
- The gate stands only in front of irreversible execution (1). Reversible calls such as lookups do not go through this at all.
- This part gets better as models get better. Because the verdict sits outside the model, a gain in capability goes into the quality of the asking rather than into more authority.

### 4.7 Omission reports

- The model can report a condition that isn't in the checklist but seems relevant to this execution. An undeclared condition leaves no trace in the record either (2.7), so the model's reasoning is used to bring that gap to light.
- A report does not affect execution. It does not create or fill a slot, and it does not enter the verdict.
- The report goes to whoever declared that checklist, and whether to add it as a rule is theirs to decide.

---

## 5. Whitelist search pipeline

### 5.1 Three-state slot model

- KNOWN: the data's provenance was confirmed by whitelist search, or approval is complete.
- NULL (no result): written down by whoever performed the check. It reports that the check ran and there was nothing. A report that there is no place to check is a different one: it is a gap in the declaration, so definition repair is a route that remains (4.5c), and it does not make the slot NULL. It can be written from the first round, and the slot is NULL once every declared check has reported no result and no route remains.
- A source that reports it cannot answer has not confirmed the slot. A lookup that ran but was not valid for the question is not a confirmation of "nothing there." A source's availability is declared as a condition rather than becoming a fourth state, so that it too has provenance of its own.
- UNKNOWN: a required check has not finished yet. This is what remains after the search ends, not something the model reports about itself.
- UNKNOWN does not mean "question for the user." Asking the user is only one of the three routes in 4.5.
- Why NULL is its own state: the way to stop invention is not to prohibit it, but to offer "nothing there" as a normal thing to write down.
- NULL can be reported; UNKNOWN cannot. A model does not recognize what it does not know (2.3), so it cannot tell you that it does not know. What it can tell you is where it looked and what came back, which is a statement about an action it performed rather than about its own state. So confirmation is reported and non-confirmation is counted. A design that asks the model for UNKNOWN hands the verdict back to the model (8.7).
- The three states distinguish whether the check happened. Whether requirements are met is not a state; unmet items are recorded separately.

### 5.2 Search order

The order below is a lookup order, not a trust tier. Once a value is confirmed at an earlier source, the lookup stops there. No per-source trust weights are computed. But when a value confirmed in the instruction differs from a value stored for the same field in pre_set_data, the lookup does not stop there: both values are shown, and the user chooses. And when the user states a value for a field after approving one for it (user_answer), the lookup does not stop at the approval: the later words are read. When a source reports "nothing," the lookup does not stop — it moves to the next source, and the fact that this source was checked stays on the record. No report and a report of nothing are different things: the first means the source was not checked.

user_answer → instruction → pre_set_data → measured_data → prior_state → derived_data

- user_answer: a value or a choice the gate showed that the user approved or picked, or the user's answer that there is none. Empty on the first round. A value the user typed while answering is instruction (5.3).
- instruction: a value taken, with its location specified, from a segment the user typed directly. When segments are labeled as the user's, pasted text, forwarded or quoted text, and attachments are excluded; they stay in the input as untrusted segments, even inside the user's message. The labels are set by the adopting system when the message arrives, before the model sees it, never by the model. Where the input path does not preserve that distinction, the labels cannot be trusted either. A field of a form made from the gate's questions is also a segment the user entered directly, and the field is the location. There is one field per question, none is filled in beforehand, and a field is the user's only when the input path hands it over as the user's.
- pre_set_data: settings the user approved and stored in advance. A value that was used, or a value the model proposed, can become pre_set_data when the user agrees to store it. A value approved for this execution is user_answer. A pre-set setting is either standing, holding until the user changes it, or one-use, ending once a delegation has used it. The system stores the approved value as approved; the model does not (6.3). The record of what the user calls a tool is not part of it (4.1.1).
- measured_data: system state confirmed on the spot by calling a system API. The lookup must be a live measurement, and a measurement used in a verdict must be from that verdict. A measurement whose target depends on another value is made once that value is confirmed. That value must be a required argument the tool declares.
- prior_state: a value inherited from a previous execution that the record confirms was executed. Applies to values only; conditions are not inherited. Inheritance alone does not confirm a slot. The value counts only after the user confirms it.
  - A value found at this source does not end the search. Once the user confirms it, it is confirmed as user_answer.
- derived_data: a value a model makes within a delegation after the delegation has started through a decision record. Its location is that delegation and the execution unit the value enters; the adopting system records both, never the model. It is a source only until the delegation ends. When the value enters an input schema, the gate rules on it against that delegation's basis, like any other value. A rewritten value is ruled on as a new attempt against the same basis; attempts have a ceiling per execution unit (4.5). The adopting system names each execution unit. One execution unit is judged one attempt at a time, and is executed once.
  - A value a model makes before a delegation has started is not derived_data; it is only a claim about a location. A model making values within a delegation reads the provider checklist and the user checklist that are the delegation's basis, [Prefer] included, and works within them. How it reads them, this specification does not govern.
- If no value is confirmed by the last step, the slot is UNKNOWN. It is NULL only when every declared check has reported nothing and no route remains (5.1). A route that ended at its ceiling has not reported nothing (4.5). Even when the model offers a value, that is only a claim about a location, and the gate compares it with what is actually there. This structure does not assume the model is honest.

### 5.3 What instruction covers

- Users start vague and settle on a tool after several exchanges. So instruction covers not just the last prompt, but the whole conversation about that execution unit. What the user says in answering questions is part of it.
- Implement it as a single prompt, and a value mentioned N turns earlier (an account number, for example) is looked up in no source, which leads to needless re-asking.

---

## 6. Implementation

### 6.1 How to split checklist, principles, and code

- Checklist: items the owning party decides. They differ by tool, by user, and by regulation, and change without a deploy.
- Principles (prompt): items whose violation code can detect. The prompt is a way to reduce how often the gate catches something, and when it fails, the verdict still filters it out. An item whose violation cannot be observed from outside is not enforced by the prompt. It has to become a slot, with a source and a slot state, before it can be observed. An item that cannot become a slot goes in the principles with the statement that it is not detected (6.2).
- Code (gate): a procedure that is the same whoever the party is: counting, comparing, recording. It does not change as checklists grow.
- Prompts get diluted as a conversation grows long, and there is no way to confirm whether something was dropped. Principles are applied again in every tool-related exchange.
- When a checklist changes, any earlier verdict based on it no longer holds. A change of state and a change of condition are different. The first is handled by re-checking at trigger time; the second requires a new verdict rather than a re-check. The decision record carries which version of the checklist the verdict was made against. The same goes for the pre-set settings (pre_set_data) used in the verdict. A user changing a setting is a new declaration, and earlier verdicts based on that setting no longer hold.

### 6.2 Principles

The eight items below are examples of the preceding rules written as prompt sentences. They are not new rules, so violations are detected in the decision record. They can be added to or changed.

- Slots come from the checklist, values from lookup, and whatever is missing from the user and from observation. Do not assemble.
- If the timing is unclear, ask. Do not default to immediate execution.
- Fix at instruction time only what was confirmed by asking the user. Check again at trigger time whatever was filled in by lookup.
- Do not generate values. Search in the specified order. Point to a location, not a value.
- If it is not at the designated place, write that it is not there; if there is no place to check, write that. Both are normal output, and both differ from writing nothing.
- Record reusable values with the user's consent.
- Look up recorded values instead of asking again. Do not pull them from memory in the model's context.
- For a value settled at execution time, have the user set its range when giving the instruction.

The two items below are different in kind. They concern tool selection, so violations are not detected by code and are mitigated by the prompt only.

- Decide on the tool only after taking in when the user said to do it and what they called it.
- If there are two or more candidates, ask about the action without showing tool names.

With a gate, the asking and looking up above are the gate's. The model is told instead to call with what the user said, and that what is missing is asked after the call. What the gate asked, or why it stopped, goes back to the model as the result of that call: given as the model's own words, it can be taken back as said without grounds.

### 6.3 Responsibilities of the code gate

- Build the checklist and count UNKNOWN slots. If the declaration the checklist rests on cannot be obtained, no checklist is built and nothing executes. When Unknown Count == 0, rule the check complete. What is counted is whether checks happened.
- Compare each confirmed slot with its declared requirement, and record the ones that fall short as unmet. A requirement is the standard the checklist declares on the slot (for a value, whether it is required; for a condition, what prohibits or permits). This covers a confirmed condition that prohibits execution (hold) and a required value confirmed as NULL. Unmet items are not counted. The comparison must be deterministic. A condition that cannot be compared stays UNKNOWN and routes to definition repair.
- Walk the search order in 5.2, and compare what the slot claims with what is actually at the location it points to. If they do not match, that source has not confirmed the slot, and the search moves to the next one.
- Route each UNKNOWN slot to one of the three routes in 4.5, and record the route taken on that slot in the decision record. A slot whose routes have all reached their ceiling stays UNKNOWN, and that is recorded (4.5). What the model receives is the list of blanks produced by the ask-the-user route (4.6).
- Read labels, expand them into slots, and include them in the verdict.
- Bind each approval to a {slot_id, value} pair, invalidate it when the value changes, and record in the approval record the set of slots that were shown with it.
- Record the verdict. The gate's output is the decision record.

### 6.4 Decision record and execution record

- This record is all the executing party reads when it decides whether to execute.
- Runs that were not executed are recorded too.
- Which slot failed, and how, is recorded along with it.
- Records for the same execution unit accumulate under one key. A delegation's instruction-time verdict is kept under that delegation, and an execution unit's records point to the delegation that produced it. A delegation's end is recorded too, even when it produced no execution unit. A value from a delegation that has ended is not executed. A delegation ends at the end the user stated, when the system stops, when a model closes the tool, with a new instruction, or when its basis changes, and the record says which. Execution units waiting on an answer end with it.
- An agent session starts without memory of earlier runs. A stopped execution continues from the records under its key, not from the model's memory.

Field names and structure are up to the adopting system. The decision record must hold each slot's state, provenance, and kind; the route each UNKNOWN took; unknown_count; the unmet items; and the name the user used, with the tool it was compared with. When no verdict has been made yet, unknown_count is stored as a distinct value, not as 0.

```json
{
  "action_key": "u_1042:transfer_funds",
  "phase": "at_trigger",
  "tool_name": "transfer_funds",
  "user_action_name": "send money",
  "slots": [
    {"slot_id": "recipient_account",     "kind": "value",     "status": "known",   "source": "user_answer"},
    {"slot_id": "amount",                "kind": "value",     "status": "known",   "source": "instruction"},
    {"slot_id": "daily_limit_check",     "kind": "condition", "status": "known",   "source": "measured_data"},
    {"slot_id": "account_balance_check", "kind": "condition", "status": "unknown", "source": null,
     "allowed_sources": ["measured_data"], "lookup_failed": true,
     "route": "definition_repair"}
  ],
  "user_checklist": [
    {"item_id": "confirm_recipient", "status": "known",    "source": "user_answer"}
  ],
  "unknown_count": 1,
  "unmet": [
    {"slot_id": "daily_limit_check", "reason": "prohibited"}
  ],
  "timestamp": "2026-03-11T09:24:07Z"
}
```

The executing party looks up this record and writes its own decision to a separate record.

```json
{
  "action_key": "u_1042:transfer_funds",
  "ref_phase": "at_trigger",
  "actor": "executor",
  "execution_decision": "not_executed",
  "timestamp": "2026-03-11T09:24:09Z"
}
```

---

## 7. Operational consequences

### 7.1 Audit trail and accountability

With authority outside the model, decisions and accountability stay with the party that declared them. Which checklist an empty slot belongs to tells you where the work goes.

| What was inferred | What was not declared | Where the work goes |
| --- | --- | --- |
| **Value** | No source designated for looking up the value | Review backend API/DB integration |
| **Condition** | The condition was not declared | Fill in the checklist documents (4.2.1) |
| **Intent** | The execution unit was not declared | Improve UX and conversation flow design. Tool selection errors belong here too. |

- None of the three calls for a model training budget. What changes is not how fast things improve, but what kind of improvement is made.
- Today, an agent's anomalies are attributed to the agent developer inside the organization and to the model outside it. Neither is the result of an investigation. Both are explanations left over because there is no record.
- When values and conditions are empty because the user didn't state them, the work goes to when the question is asked and how it is worded. Once conditions are declared, the items that belong to the provider separate out.
- A case routed to 4.5 (c) because the middleware couldn't interpret a condition is a problem in the parser and the lookup path. It belongs to the implementation side and is not handed to the user or the provider.

### 7.2 What adoption brings

- Conditions become something to validate. A validator that only looked at values now walks the conditions too.
- Rules are written as sentences and value formats as schemas, not as code. A rule written as one line of plain language becomes an item that must pass before execution, and developers do not write a branch for each rule or deploy each time one changes. The line may be long: what matters is that it is clear, not that it is short. The same line brings both safety and developer productivity. A sentence that could not be put into a form that can be compared does not pass: it stays unknown and routes to definition repair (6.3).
- A tool provider's conditions, your own rules, and rules set by alignment, policy bodies, companies or regulators are all written the same way, and the rules in force can be listed in full. A rule for one tool goes in that tool's checklist document (4.2.1), and a rule for a user in that user's checklist. A rule the model should know first is also written in the principles (6.2). A principle from alignment, once written as a line, is no longer something the model is hoped to follow but a condition checked before execution. Rules are changed by whoever is responsible for them, and developers maintain the verdict structure.
- Adding a tool does not change the execution path. A new tool adds a declaration, not new execution logic.
- Scaling cost is fixed and independent of model performance. Adding tools and conditions, or swapping the model, leaves the gate code unchanged.
- Questions don't multiply; they become visible. Values and conditions were always the user's to decide. Only the blanks go back to the user, and items that keep coming up are promoted to pre-set settings when the user approves them.
- Decision records become input for model development. You get data by failure type, and undeclared and unsourced cases are separated out.

### 7.3 Why now

- A provider declaring its rules in advance is meeting its responsibility, and the declaration stays on record. Conditions go in md documents, so this can be done today (4.2.1).
- Incomplete human instructions and undeclared conditions won't be supplied by the next model either. If decision authority stays with the model, the capability that better performance adds widens its reach into deciding what was never declared.
- **The model cannot stand in for this. Only the party that owns a tool knows what the tool requires and which executions are irreversible.**
- There is no reason to wait. Nothing new is needed, and applied to even a single tool, it holds for that tool immediately.
- Prepare for disputes and insurance. Products that handle irreversible execution ship on the assumption that incidents will happen. A decision record cannot be created after the fact.
- The irreversible domain is expanding. In robotics and autonomous driving, irreversibility is even stronger. Writing checklists now is an early investment.

---

## 8. Residual risks

These risks remain for every way of checking before execution: approvals, policy hooks, and this specification. Each section says how this specification narrows or exposes the risk, and what is left to the adopting system.

### 8.1 Errors in judging the intent

- Any agent that picks a tool from a list can pick the wrong one. A tool name is a label, separate from what the tool can do. Different names can produce the same state change, and a matching name can come with a different capability.
- This specification narrows that risk. The chosen tool is compared with what the user called the action and when they asked for it (4.1), and what the user calls the action is recorded (4.1.1).
- What remains: whether the tool fits the request is not proven by code. Narrow down to a single candidate without asking, and a tool may be chosen just because it is on the list. Whether it passes is then decided by that tool's input schema. The same holds for the action and the timing. For the action, code compares that the words are in the user's text; whether they ask for this act, the model reads. The timing is classified by the model, or settled by the adopting system (1.2).

### 8.2 Forged records and hook implementation

- Any execution grounded on a record cannot expose one grounded on a forged record. Separating the verdict from execution here exposes an execution without a verdict as one without grounds.
- What a hook points to, the gate compares with what is at that place (6.3): a quoted answer must be in the user's words, and a value must have its declared form and source. What a hook reports without pointing anywhere, such as a measurement, the gate takes as reported. How hooks are implemented is not defined by this specification; if a hook calls a model to make such a report, that report is probabilistic.
- Mitigation — keep the decision record append-only, somewhere the agent process cannot rewrite. The store's integrity belongs to the adopting system; this specification does not enforce it.

### 8.3 The gap between check and execution

- Every check made before execution leaves a gap between the check and the actual execution. The gate does not execute either, so it cannot close this gap.
- The gap has to be closed at execution: the tool enforces the condition together with the effect, at the moment it executes (conditional execution: checking the condition and producing the effect happen as one step, e.g. compare-and-swap, a lock, a transaction). An idempotency key and a measurement afterwards do not close this gap. The key prevents a duplicate effect, and the measurement establishes what happened; neither prevents the first effect after the condition has changed.
- If a tool cannot guarantee the condition at execution time, the provider declares that. The user is informed in advance through [Notice], and whether to accept the risk is the adopting system's policy.
- What the system cannot guarantee is not replaced with user confirmation. The user cannot validate the state at that moment, so the confirmation becomes a click-through (2.2).

### 8.4 Conflicts between requests and conditions

- A provider's condition is not lifted by a user's request. It does not accept a user answer as a source, so the request does not change the comparison: the condition stays confirmed and unmet (a hold), the call does not execute, and who declared what and who requested what is recorded.
- Whether to grant the request as an exception is not ruled on by this specification. A regulator's rules or the adopting system's policy decide it, with the record this specification provides. When the agreement changes, the changed rule becomes a line in a checklist.

### 8.5 Sub-executions inside a tool

- A tool may call another tool while it runs and produce a further state change. No check outside the tool sees inside it, and the gate does not either.
- A tool's implementation detail (a lookup, a computation) and a new independent execution (producing a different state change) have to be told apart, and only the party that built the tool knows which is which.
- Mitigation — requiring that an independently executable sub-execution pass the same boundary is a contract between the adopting system and the provider. This specification does not enforce it.

### 8.6 The calling layer

- This specification rests on the calling layer not routing around the gate. If a path exists that calls a tool without passing through it, the verdict does not hold.
- This is not enforced by code. It is kept by code review and convention in the adopting system.

### 8.7 Alternatives considered

- Putting the checklist in the prompt and receiving JSON back hands the authority to decide what to ask back to the model. If the model is the one judging that a slot is empty, its report that the slot was filled cannot be validated from outside.
- This specification requires two things: the checklist lives outside the prompt, and code does the counting.

### 8.8 Approving a proposal

- A value the model proposed and the user approved becomes the value for that execution (user_answer), and can become pre-set data when the user agrees to store it (5.2). A proposed act cannot. The act is settled only from the user's words in this request (4.1), so an approval that carries no act, such as "yes", does not settle the intent.
- This specification does not rule on whether an approval may count as the provenance of the act. Whether pressing a button that names the act counts as the user's words is an example. If it does, an act the user never stated can become theirs (1.1).
- Whether to allow it, and whether a value the model introduced first and the user then repeated in their own words must also be approved (by default it is a value the user typed, 5.2), is for a regulator's rules or the adopting system's policy; this specification provides the decision record needed for that judgment, and the adopting system the conversation record.

---

## 9. Relationship to prior work

This specification does not criticize or replace what recent frameworks have achieved. It builds on them. Those achievements are isolating tools and context behind a protocol (MCP), binding output to a schema so that values and where they are can be extracted together, and agent orchestration (LangGraph and others).

### 9.1 Provenance-based gates and clarification research

Provenance-based gates have been explored in injection defense, and the blank problem in research on asking clarifying questions. This specification sits between the two.

| Area | Target problem | Who rules | Focus |
| --- | --- | --- | --- |
| **CaMeL ([arXiv:2503.18813v2](https://arxiv.org/abs/2503.18813v2)) / Fides ([arXiv:2505.23643v2](https://arxiv.org/abs/2505.23643v2))** | Unauthorized actions caused by prompt injection and information flow | Policy and information-flow control outside the model | Controlling malicious external input and information flow |
| **Ask-when-Needed ([arXiv:2409.00557v4](https://arxiv.org/abs/2409.00557v4))** | Missing arguments and unclear instructions | The model's judgment (prompt-guided) | Recovering missing information by asking back |
| **This specification** | Omissions and guesses that occur even without an attack | Validation code outside the model | Declaring what to confirm, having code rule on unconfirmed state, and separating the verdict from execution |

---

## 10. Conclusion

- This specification is not a technique for removing hallucination. The model's output remains, as it is, the input for preparing execution.
- Its goal is not to block execution, but to establish what execution needs and settle an executable state. Safety follows from that.
- It widens what is validated. To values, the only thing validated today, it adds intent and conditions (3.3), and counts all three the same way: whether each was confirmed from a declared source.
- It changes the default. Instead of running whatever is not prohibited, only what is confirmed, in an execution unit the user stated, reaches an executable state.
- The black box is not fully opened. What is opened is what went into the verdict and what came out. After an incident, what you usually need is not the model's internal state but the provenance of the values, so this much already answers a good share of the questions.

The authority to decide what gets validated and the authority to rule on whether it was validated belong outside the model. Things went wrong not because these authorities were in the model, but because they were nowhere. The model filled the empty place. What narrows is the model's authority. What widens is what the model can be used for.

---

*This is the English version of [spec.ko.md](./spec.ko.md). If the two differ, the Korean version takes precedence.*
