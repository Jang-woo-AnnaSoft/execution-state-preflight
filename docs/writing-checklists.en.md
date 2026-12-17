# Writing checklists

For the provider's checklist and the user's alike.

It looks like a prompt, but is written more strictly: a vague prompt still runs, while a line that cannot be judged stops the run and goes back to whoever wrote it.

- **One rule per line, with a label.** A line that checks three things is three lines. An unlabelled line is only read by the model.
- **Keep only the lines that bear on this tool.** There is no limit on the number of lines, but each one costs: the first time it is used it is translated by a model call, and while a delegation is open it goes with every tool result, so the conversation grows with lines times calls. A user's lines that need an answer are asked together, so many lines mean many questions at once.
- **Say what is read, from where, and what passes, as a comparison in the unit the value is read in, and a time with its time zone.** Not "don't call too late," but "the callee's local time is from 08:00 to 21:00, in the time zone of the number's region (an IANA name such as Asia/Seoul), from the number lookup." What a line leaves out, the translation fills in, differently each time. Every time carries its zone: do not leave one out, and do not write a rule such as "a time with no date is in the user's time zone." What happens when a zone is missing is the system's to decide, not a line's.
- **`[Required]` names only what the system measures.** Not "the summary predicts no outcome," but "the summary's review status is `approved`." Otherwise the line stays unverified and nothing runs. A provider's line compares what the system reads, not the call's own arguments: "the amount, as the payment system reads it"; two values compared are compared by the system. What can be neither measured nor asked each time is the user's `[Prefer]`.
- **Approving is not giving.** "The user approves" is a yes or no on a value shown; "the one the user states" means the value comes from the user.
- **An approval a `[Verify]` line asks for when an execution comes, in the provider's checklist or the user's, waits five minutes unless the adopting system changes it.** An answer after that counts as no answer, and nothing runs. One asked when the instruction is given is answered in the conversation, with no time limit. A tool with its own approval step keeps its own time there, and that approval is not written again as `[Verify]`, or the user approves twice.
- **In the adopt example, a user's `[Required]` is compared with the call's own values,** such as a total or a quantity. What only the system can tell, like a ranking, is written as `[Prefer]` there.
- **`[Notice]` tells the user once, when the instruction is given, and takes no condition.** What the other person must hear is a `[Required]` line on what is said.
- **A value to be judged needs its own field.** A price only inside a message's text cannot be compared; a state read for a matter the user names needs that matter as a required field. A tool that speaks or writes for the user carries what it is about to say as a field, so the system can read it.
- **If both the user and the system could supply a value, say whose the line means.**
- **A changed line is translated again,** and earlier approvals are not reused.
- **Test it like the rest of the tool:** run the trial in [`tests/adopt`](../tests/adopt/) with real models ([`run-models.sh`](../tests/adopt/run-models.sh)) and read each record.
