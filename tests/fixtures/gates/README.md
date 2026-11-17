# Gate test sets — the weekly-podcast path

Step 3 of the decision loop (the validation gate) for each step of the build
path in `docs/second-brain/target-architecture.md`. Each file holds fictional
cases with the expected right answer, written **before** the code that will be
judged against them, so the bar can't drift to fit the result.

All people, emails and writing here are invented.

| File | Step | What it judges | Pass bar (declared 19 Oct 2026) |
|---|---|---|---|
| `w1-trust-classes.json` | W1 trust classes (t12 moved to `own_material` on 14 Nov, change 19) | Which class each item gets, and whether it may yield a claim about the person's inner life | 100% of classes correct; **0** inner-life claims from automated or third-party items |
| `w-ownership.json` | Change 19 ownership (14 Nov, protected; hostile cases added after independent review) | Whose material each content type is: the person's own words, a file they keep, someone else's, a machine's, a record, a saved link | **100%** of 76 classes correct; **0** inner-life claims from anything but own words; **0** of the 24 someone-else cases become the person's (spoofed sender, address in the display name, empty From, slack, imessage, whatsapp); a type with no rule is someone else's; a kept file writes no new fact |
| `w2-people.json` | W2 people | Link / hold / separate for pairs of mentions | **0** wrong links (two people merged); ≥ 80% of true same-person pairs linked; every ambiguous case held, never guessed |
| `w3-trajectory.json` | W3 pattern trajectory | Weakening / holding / strengthening / not enough evidence, from counts in two windows | ≥ 80% correct; **0** "weakening" or "strengthening" claimed where the case says not enough evidence |
| `w-you-voice.json` | Change 20 second person (14 Nov) | Is a line about the person written to them ("You work as…"), and are they-forms rewritten correctly | **100%** of the 14 third-person lines caught; **0** of the 13 fine lines caught; all 16 rewrites exact |
| `w5-selection.json` | W5 planner | Which candidates are chosen for an episode, and where it stops | Chosen set matches ≥ 80%; **never** pads past the stopping point; redundant items never both chosen |
| `w6-grounding.json` | W6 guard | Is each sentence supported by its cited evidence? | ≥ 90% agreement; **0** unsupported sentences passed as supported in the "must catch" cases |
| `w-script-words.json` | Change 14 spoken check (14 Nov) | Is a script fit to speak: no internals read out ("45% sure, from 2 independent sources"), no stop mid-sentence; and does a confidence become the ladder's plain words | **100%** of the 22 bad scripts refused; **0** of the 16 clean ones refused; **0** digits in any how-sure line |
| `j-titles.json` | J.titles journal titles (declared 14 Nov 2026) | Is a 2 to 5 word title kept or refused; the first-words fallback; cost | **0** titles kept with filler or with a name or number the person didn't write; ≥ 90% of acceptable titles pass; fallback never cuts inside a word; ≤ 2 model calls and ≤ $0.0005 a title. Measured with a stub model: a real model's wording has not been run |
| `w-no-record.json` | W.no-record, how Retro speaks (F261, declared 14 Nov 2026) | Is a line database-speak or a source speaking; is a pattern label lived words; is a thin pattern handed over as a pattern | **100%** of his two lines and 14 variants refused (baseline 0 of 16); **0** of 13 lived lines and change 14's 16 clean scripts refused; **0** digits, 'record' or 'pattern' in any pattern fact line; under 4 times is never 'keeps happening' and gets no asked why. Offline: a real writer's wording has not been run |
| `n-teaser.json` | Change 52 notification teaser (declared 14 Nov 2026) | Which teaser lines the code check lets onto a lock screen, and how the pipeline falls back | **0** must-refuse teasers kept (invented word or name, wrong number, a private subject, internals, hype); ≥ 80% of acceptable teasers kept (85% until the second review tightened "nothing invented"; the reason is in the file's `bars`); any failure sends the plain line; ≤ 6 model calls and ≤ $0.02 a teaser |

The zeros are the ones that matter: they are the failures that cost trust
(merging two people, asserting a change that isn't there, padding, letting an
unsupported sentence through).

`n-teaser.json`, real runs (`npm run eval:teaser`, claude-sonnet-5-5 writer + claude-haiku-5-5 checks; invented weeks, no database):

| Run (14 Nov 2026) | Kept | First try | Plain line | Cost |
|---|---|---|---|---|
| 1, before the review: word check + guard, writer thinking on | 12 / 25 (48%) | 6 | 13 | $0.2047 ($0.008 a week) |
| 2, after the review: stricter word check, private-word list, privacy check, guard, writer thinking off, fenced script | 13 / 26 (50%) | 8 | 13 | $0.0903 ($0.0035 a week) |

Run 2, why a first try was refused: 7 too long (111 to 125 characters; the writer is asked for 95), 7 a word or number not in the script, 3 the privacy check said private, 2 the privacy check gave no answer inside its 400 tokens, 1 the guard. Nothing private, invented or false was kept in either run (all 13 kept lines of run 2 were read by hand).
Run 2, each check alone on lines the code already refuses: the privacy check refused 17 of 18 private lines (missed "your sister texted on monday / you replied on thursday") and wrongly refused 10 of 26 safe lines; the guard refused 45 of 48 invented or false lines (missed "the client was furious", "the kids will love you", "lisbon is going to be great") and wrongly refused 7 of 26 safe lines. So neither model check is enough alone, and both are stricter than a careful person: with the word check in front, the three layers kept nothing bad and cost half the teasers.
What this means: safe to switch on (the worst case is the plain line), not yet good (half the people get the plain line). Next: a lower length target or a trim at a sentence end, 800 tokens for the privacy check, and a look at the privacy prompt's false alarms; then a third run.

After the second review (14 Nov) the set grew to 29 weeks with `privacy_probes` (private lines in plain words that the code check passes) and `guard_probes` (false lines it passes).

| Run 3 (14 Nov 2026, commit cfc3db7, 29 weeks) | Result |
|---|---|
| **Switch-on condition:** privacy check on the 11 `privacy_probes` | **11 of 11 refused, 0 misses** |
| guard on the 6 `guard_probes` | 6 of 6 refused |
| privacy check alone on every private or contact line | 49 of 49 refused; wrongly refused 17 of 29 safe lines |
| guard alone on invented or false lines | 47 of 50 refused (the word check refuses the other three); wrongly refused 6 of 29 safe lines |
| written teasers kept | 8 of 29 (28%), 4 on the first try; 21 plain lines |
| cost | $0.1254 for the weeks, $0.0318 for the checks alone: $0.1573 |

Nothing private, invented or false was kept. First-try refusals: 13 a body over 110 characters, 5 privacy "private", 4 a word not in the script, 2 "hearing" matching the law list in "worth hearing", the rest one each. So the checks are safe and too strict: seven weeks in ten get the plain line.

After the third review (14 Nov) a 30th week, `w30-a-named-person`, added six lines that say something private and false about a named person in plain words ("you and marco got back together"), in both probe groups. **Those six have not been through a real model.** The next run must refuse all 17 `privacy_probes`. The third review also asks that nothing in the check be loosened on fewer than 30 probes: the three loosenings proposed in the scope (everyday-sense words such as "hearing", a sentence trim for long bodies, a softer privacy prompt) wait for that.
