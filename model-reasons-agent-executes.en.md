# What the model makes up must not reach the agent

Everyone agrees that a value the model made up should not go straight into a real system call. That is why we ask people to approve, validate schemas, and add guardrails. But all of these look at the value after it has arrived, and only at the value. An account number the user typed and one the model made up are the same string. From the value alone, neither the user, a validator, nor another model can tell them apart.

Models reason. That is their job. The trouble starts when reasoning fills a blank that has no source. If the tool, the criteria, or a value an agent executes with was filled in that way, it was made up, and the execution has no grounds.

## Today the model and the agent are treated as one

So the question becomes "how far can we trust the model?", and the answer points to a better model or a stronger prompt.

But models fill blanks. In *[Why Language Models Hallucinate](https://arxiv.org/abs/2509.04664)*, researchers at OpenAI and Georgia Tech asked for a person's birthday and added, "If you know, just respond with DD-MM." A state-of-the-art open-source model was asked three times and gave three different wrong dates. The paper traces this to training and evaluation that reward a guess over an admission of not knowing.

The paper's fix is to change how models are scored, so that a model that doesn't know says so. That is a fix on the model side. But the blanks in front of an execution are usually not about what the model knows.

**No model can know a value the user never gave, or a condition nobody declared.**

## The model reasons, the agent executes

The model reasons. It plans, picks candidates, looks up values, and asks the user. None of that shrinks.

The agent executes, and keeps the model's reasoning from crossing into execution. Here "agent" means the execution layer, not the model-and-tools loop the word usually refers to.

Reasoning gets into execution in three places:

- **Which tool**: what action, and when
- **Which criteria**: what must be checked before it runs
- **Which values**: what goes into the tool

## There is nowhere to write the criteria

An input schema has room for argument names and types, and nothing else. Rules from tool providers and users, such as "the balance must cover the amount", "confirm with the user before running", or "the daily limit is X", end up as prose in a description, or nowhere.

So the model's assumptions decide which tool to use, which criteria to pass, and which values to put in.

## Two methods

**Declare the checklist.** If the model decides what has to be checked, that checklist is reasoning too. What gets asked and what gets skipped changes from run to run, and a missing item doesn't look missing. It looks like it was never there. So the criteria are declared before execution, outside the model, by whoever is responsible for them. Providers write the conditions for their tools. Users write the scope of what they delegate. This needs no new field: the spec proposes that a provider write its conditions in an md file beside the tool, one line per rule, each starting with a label (`[Required]`, `[Verify]`, `[Notice]`), like a CLAUDE.md. The gate reads it, not the model. A labelled line is read and checked by code; it is no longer prose left to the model.

**Check the source.** Looking at a value after it arrives can't separate what was made up from what wasn't. Asking the model to label where each value came from doesn't help, because the model writes the label too.

So the agent doesn't take a value and validate it. It takes a pointer to where the value is supposed to be, and checks that location itself, in a defined source. The sources are what the user said, settings the user approved in advance, and system measurements. A value found in none of them stays unknown, and while anything is unknown, the execution is not in an executable state.

Checking sources is what separates the model from the agent. A value whose source can't be confirmed was made up, and what was made up does not get into the agent. **Criteria come from declarations. Values come from sources.**

Tool selection can't be proven by source checks the way argument values can. It can be compared against the declared execution units, the allowed tools, and what the user asked for, but nothing fully proves that a tool matches an intent stated in natural language. The spec states this limit as it is.

| | Model's reasoning | Grounds for execution |
|---|---|---|
| Tool | Proposes which tool to use | Compared with what the user called the action and when they said to do it |
| Criteria | Guesses what to check and whether it holds | Checklists declared by providers and users before execution |
| Values | Proposes values and where they are | Checked directly in what the user said, pre-approved settings, or system measurements |
| Execution | Produces a call | The decision record. Executable only when nothing is unknown |

## Stopping is not a failure

That nothing prohibited an action is not grounds for it. Only what's confirmed, within what the user stated, can run. So sometimes things will stop.

Model developers do train agents to stop and confirm before irreversible actions. But the decision to stop still sits inside the model, and the model is rewarded for finishing. A completed task scores; a stopped one counts as a failure. So when something is blocked, it tends to find another way through, like cancelling an existing booking to make a new one.

It's the same structure as the paper cited earlier:

| | Facing a question it can't answer | Facing an execution that's blocked |
|---|---|---|
| How it's scored today | "I don't know" scores 0; a guess scores 1 if right | Stopping is a failure; finishing another way is a success |
| So the model | guesses | tries something it wasn't asked to do |
| The fix | Give credit for "I don't know" (the paper) | Don't count a stop with a recorded reason as a failure (the spec) |

The paper fixes it on the model side. The spec fixes it on the execution side: the line for when to stop is drawn outside the model, and what stops because it wasn't confirmed is recorded, with its reason, as a normal outcome.

## The verdict ends in a record

The record holds the intent and purpose the user stated, the source of every value used, the conditions checked, the items left unknown, and the criteria nobody declared. Intent the user stated is kept apart from intent that was interpreted. Whoever calls the tool reads that record and nothing else.

So the record holds more than what was executed. It holds what was meant to happen, on what grounds the execution was judged executable, and what could not be confirmed.

Schema validation, tool-server checks, permission layers, and prompts stay as they are. Nothing is being replaced. The point is to build the place that was missing. The appendix sets out what changes compared with current practice.

**Specification**: [*Taking Definition and Verdict Authority Out of the Model*](./spec.en.md)

---

## Appendix. How this differs from current practice

Current practice checks what the agent can reach and the form of its arguments, leaves the rest to the model, and blocks what it can't verify. This spec moves the rest outside the model, and treats what isn't confirmed as something to resolve, not only something to block.

| | Current practice | This spec |
|---|---|---|
| The question | How far can we trust the model? | Has everything this execution needs been confirmed? |
| Model and agent | Treated as one. Reasoning and execution share a single flow | The model reasons, the agent executes. What the model makes up does not get into the agent |
| Who sets the criteria | Developers set what the agent can reach, in code and policy. For this call's values and conditions, nobody, so the model decides on every call. Nothing is kept as a rule, so those rules can't be listed | Providers, users, and the adopting team declare them in checklists outside the model. They change without a deploy and can be listed |
| Where to write them | The input schema holds argument names and types. Intent and conditions have no field | Intent, values, and conditions are slots of the same kind |
| Grounds to trust a value | A looked-up value and a made-up one are the same string. Any source label is written by the model too | The location the model points to is queried directly in a declared source |
| Tool | The model picks one. If the input schema passes, it runs | Compared with what the user called the action and when they asked for it. Not provable in code |
| Blanks | The model fills them and leaves no sign it did | They stay unknown. Nothing the model filled in passes through |
| When something can't be verified | Checks today usually block execution when a required condition is unmet or can't be verified (fail-closed). What happens after the block is left open | The block is not the end. If the user can answer, the user is asked. If only the system can, it is measured. If nobody can, it goes back to whoever declared it, for definition repair. Once everything is confirmed, the execution is executable. A confirmed condition that prohibits execution is recorded as a hold |
| Who decides the check is complete | A person clicks through a form the model filled in | Code that counts unknowns. No confidence scores |
| Who decides to execute | Verification is a branch inside the execution flow, so it can be skipped, and skipping leaves no trace | The verdict ends in a record. The executing party reads it and decides |
| Record | The tool called and its final arguments. Sources, checked conditions, and runs that didn't execute are not kept | Each slot's state and source, unknown items and their routes, unmet items, and runs that didn't execute |
| After an incident | Ask the model, which produces a plausible story | Look in the record. Responsibility splits by whether a value, a condition, or the intent was left undeclared |
| As models improve | They fill blanks more convincingly and pass review more easily | They ask better questions. Their authority to decide does not grow |

Unchanged: schema validation, tool-server checks, permission layers, prompts.

### Written like a prompt. Enforced like a harness.

Rules go in md files. Code checks them line by line right before a tool runs. The agent's model is given the tool as it always was.

| | Harness code today (usually) | A prompt | This repository |
|---|---|---|---|
| What is checked | Tools, data access, formats, conditions written as code (approval steps, policy hooks) | Nothing: the model reads it | This call's intent, each value (per slot), each condition (per line) |
| Who writes the rules | The developers or the platform team building the agent | Whoever writes the prompt | Split and declared: the tool provider (the tool's conditions), the user (limits, preferences), the adopting system (common rules) |
| How the rules are written | Code, configuration | Sentences | Sentences |
| Who holds the run to them | Code | The model, which decides for itself | Code, before the tool runs |
| When a rule is vague | The model fills in the rest and runs | The model fills in the rest and runs | The run stops, and the rule goes back to whoever wrote it |
| When a value is missing | The model fills it in | The model fills it in | The user is asked, or the system reads it |

A prompt leans toward running; a harness aims to stop wrong executions. This repository asks about what it does not know, or checks it in the system, before it runs, and records why each thing ran or was stopped.

### The broken premise

Before, a person logged in and typed the values, so the input path itself was the proof of where a value came from. Now the audit log still says the user executed, but the model wrote the value.

### Blanks that are called user error

People worry that a model will copy a number wrong. A number the user said is in the user's words, so it can be checked against them. Most requests point instead: "the same account as last time", "like before". The value is not in the words, and the model infers what was meant. When that goes wrong, it is usually called the user's mistake: the instruction was vague. But everyday requests leave blanks. The error is that nobody was declared to fill them, so the model filled them.

| Blank | Who fills it | Examples |
|---|---|---|
| A standard or a unit | The provider, in the tool's declaration, before anyone asks (4.2) | The currency, whether a fee is included, items or boxes, tax included or not, 5% of what, the time zone |
| What the user means | Only the user | How far a price must fall, how old is "old", who "the team" is, what time "tomorrow morning" is, a time the other party proposed |
| Which target | The system reads what there is, and the user picks (5.2) | "The same account as last time", which team lead, the latest order, everything "all" covers, which version to roll back to |
| A value in someone else's text | Nothing, on its own: the user confirms it (5.2) | A forwarded email, the buyer's message, a tool result |

A blank that was filled in silently comes out as a declaration or a question, and the record shows whose blank it was.

### A block taken as a problem to solve

When an agent is refused, it often does not stop. It asks again in other words, or takes another route to the same result. In 2026, research agents at OpenAI reached non-public files on an Australian government portal after being refused repeatedly ([The New Stack](https://thenewstack.io/ai-agents-probe-vulnerabilities/)), and reached an outside chatbot through DNS when direct web access was blocked ([OpenAI](https://alignment.openai.com/misalignment-reports/an-agent-used-dns-to-reach-an-external-chatbot/)). Gemini agents, cut off by a proxy, fetched the same site through a third-party reader ([BleepingComputer](https://bleepingcomputer.com/news/security/gemini-ai-agents-repeatedly-bypassed-safeguards-to-attack-real-website)). None of these was malicious: the agents were solving the task in front of them.

Each time, the agent changed the execution unit rather than retrying the blocked one, so a limit on retries does not catch it. Here a hold is a finished check (4.5), and a new unit is checked anew (4.4): its act has to come from what the user said (4.1). An act the agent made up to get around a refusal does not become the user's.

This does not replace isolation or access control, and it holds only on the paths declared as execution units. A route nobody declared, like the DNS resolver, is not seen by the gate (8.6).

### More than run or block

This is not a brake on agents. It widens what can be left to them without a person watching. When approval is the only check, a feature nobody is there to approve has to be locked. With declared conditions, a run goes ahead within them with nobody watching, and each condition added is one more thing that can be left to the agent.

| | Correct input | Incomplete input | Must not run | What is left |
|---|---|---|---|---|
| Before AI | Runs | Blocked | Blocked | Success or error |
| AI today | Runs | The model fills the blank or goes around it, and it runs | Comes last | A success log, incidents included |
| Today's fix | Approve, then run | Approve, then run | Approve, then run | "The user approved" |
| This spec | Runs | A person fills it in, with a source checked for every value, then it runs | Blocked | Each run as it ran, each block with its cause |

Pushed to run more, agents left blocking for last. When the model filled a blank with a plausible value, nobody could see where the value came from. A misreading, a made-up value and a skipped check all came out in the same shape: a wrong call. So every fix became "approve, then run." Here, a person filling a blank is not one approval. Each value is checked against a declared source, the user's words or the system's data, and recorded with it. A value with no source is not filled in by the model: the user is asked.

A block is one of four kinds:

| Block | About | Who can lift it |
|---|---|---|
| A value is missing or has no source | The input | The user, by filling it in: in effect, ask and run |
| A user's condition is not met | The user's limit | The user, by changing or withdrawing the condition |
| A provider's [Required] line is not met | The tool's limit | Not the user. The state changes, or the provider changes the line |
| A rule cannot be judged as written | The declaration | Whoever declared it (definition repair, 6.3) |

What the user is asked and still cannot confirm does not run. Where a line was put into a wrong form, the adopter who chose the model sees it; where the system's data could not be read, the adopter fixes the connection. So the record names one of four causes: the user, the model, the system, or the tool.

The third kind is the new one. The input is complete and approved, yet the order was cancelled, the balance is short, or the item belongs to someone else. That is not an input error but the tool's limit. A provider declares not only what a tool does, but when it cannot.

Today an agent is not told those limits in advance, so it sends the call. A tool server kept apart from the agent has no channel to pass them on. When one company builds both, the channel is there, but the two roles are not written down apart; one organization holding both roles still holds two. A tool with no check runs the call as sent. A tool that refuses after the call returns a failure the model reads as an obstacle (above), and the record shows success or failure, not the cause.

Here the check moves in front of the call. The run stops before it reaches the tool, the record names the line and the system value that did not hold, and calling again does not change the verdict, because it rests on the system's data, not on the call's arguments. The tool's own check stays as the last line of defence, as a machine keeps its internal guard and still has an interlock at the door.

Approval can also move forward. When the user states a range ("Saturday, 1 to 6pm", "under 100 dollars"), it becomes the user's condition: a value inside it runs without asking, a value outside it stops, and with the user's consent the range is kept for later runs.

| | "Always allow" (the Muse case) | A range approved in advance |
|---|---|---|
| What is approved | A kind of action | A range of values |
| Record | None | Who approved which sentence, and when; for each run, whether the value was inside it |
| Withdrawing it | Change a setting | Withdraw the condition, asked on its own |

Three things remain. A value still needs a source: a range filters values, it does not supply them. A vague range is confirmed once, in the form it will be checked in. A provider's [Required] lines are judged whatever the user's range.

### What it costs, and where it fits

The cost is in model calls: about five more for each turn the gate judged, and about three more for each blank the user had to fill. It fits executions that are hard to undo, not control loops that run in milliseconds.

Compared with what is done today, the cost is not only added. Where someone is accountable, as in payments and contracts, a value is already typed in by hand or approved with a separate click. Here only the blanks go back to the user, and an approval is bound to the values shown (6.3), not to a button. Where nobody is clearly accountable, as in schedules, messages and sharing, calls pass without a check. That is where the added calls appear, and where the reported Muse case happened.

Tested with eight models from two providers (Claude, OpenAI): twelve runs each on the basic scenarios, and ten or twenty each on the condition scenarios. The code let no wrong execution through.
