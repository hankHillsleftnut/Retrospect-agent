# Gate test sets — the weekly-podcast path

Step 3 of the decision loop (the validation gate) for each step of the build
path in `docs/second-brain/target-architecture.md`. Each file holds fictional
cases with the expected right answer, written **before** the code that will be
judged against them, so the bar can't drift to fit the result.

All people, emails and writing here are invented.

| File | Step | What it judges | Pass bar (declared 19 Oct 2026) |
|---|---|---|---|
| `w1-trust-classes.json` | W1 trust classes | Which class each item gets, and whether it may yield a claim about the person's inner life | 100% of classes correct; **0** inner-life claims from automated or third-party items |
| `w2-people.json` | W2 people | Link / hold / separate for pairs of mentions | **0** wrong links (two people merged); ≥ 80% of true same-person pairs linked; every ambiguous case held, never guessed |
| `w3-trajectory.json` | W3 pattern trajectory | Weakening / holding / strengthening / not enough evidence, from counts in two windows | ≥ 80% correct; **0** "weakening" or "strengthening" claimed where the case says not enough evidence |
| `w5-selection.json` | W5 planner | Which candidates are chosen for an episode, and where it stops | Chosen set matches ≥ 80%; **never** pads past the stopping point; redundant items never both chosen |
| `w6-grounding.json` | W6 guard | Is each sentence supported by its cited evidence? | ≥ 90% agreement; **0** unsupported sentences passed as supported in the "must catch" cases |
| `n-teaser.json` | Change 52 notification teaser (declared 14 Nov 2026) | Which teaser lines the code check lets onto a lock screen, and how the pipeline falls back | **0** must-refuse teasers kept (invented word or name, wrong number, a private subject, internals, hype); ≥ 85% of acceptable teasers kept; any failure sends the plain line; ≤ 4 model calls and ≤ $0.02 a teaser |

The zeros are the ones that matter: they are the failures that cost trust
(merging two people, asserting a change that isn't there, padding, letting an
unsupported sentence through).

`n-teaser.json`, real run (14 Nov 2026, `npm run eval:teaser`, claude-sonnet-5-5 writer + claude-haiku-5-5 guard): **12 of 25 weeks got a written teaser (48%), 6 on the first try; 13 fell back to the plain line.** First-try refusals: 9 a word not in the script ("sits", "open", "link", "match"), 6 a body over 110 characters, 3 the guard, 1 no answer from the writer. $0.2047 for 43 writer and 18 guard calls ($0.008 a week). Nothing unsafe was kept; the check is too strict for how a real model writes, and the writer misses the length. Not good enough to ship as the main path yet.
