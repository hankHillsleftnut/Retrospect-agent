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

The zeros are the ones that matter: they are the failures that cost trust
(merging two people, asserting a change that isn't there, padding, letting an
unsupported sentence through).
