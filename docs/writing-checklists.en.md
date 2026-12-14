# Writing checklists

For the provider's checklist and the user's alike.

It looks like a prompt, but is written more strictly: a vague prompt still runs, while a line that cannot be judged stops the run and goes back to whoever wrote it.

- **One rule per line, with a label.** An unlabelled line is only read by the model.
- **Say what is read, from where, and what passes, as a comparison in the unit the value is read in, and a time with its time zone.** Not "don't call too late," but "the callee's local time is from 08:00 to 21:00, in the time zone of the number's region (an IANA name such as Asia/Seoul), from the number lookup." What a line leaves out, the translation fills in, differently each time.
- **`[Required]` names only what the system measures.** Not "the summary predicts no outcome," but "the summary's review status is `approved`." Otherwise the line stays unverified and nothing runs. What can be neither measured nor asked each time is the user's `[Prefer]`.
- **Approving is not giving.** "The user approves" is a yes or no on a value shown; "the one the user states" means the value comes from the user.
- **A value to be judged needs its own field.** A price only inside a message's text cannot be compared; a state read for a matter the user names needs that matter as a required field.
- **If both the user and the system could supply a value, say whose the line means.**
- **A changed line is translated again,** and earlier approvals are not reused.
- **Test it like the rest of the tool:** run the trial in [`tests/adopt`](../tests/adopt/) with real models ([`run-models.sh`](../tests/adopt/run-models.sh)) and read each record.
