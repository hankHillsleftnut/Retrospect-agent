/**
 * Risk language in a reply message (review of brain PR #179, H1, 17 Nov 2026). Rules first, deterministic,
 * checked before anything else in a reply: before the want class, before any echo of their words, before
 * any question back. On a hit the reply is one fixed, calm line that points to help (safetyReplyFor), nothing
 * of theirs is repeated, no question is asked, no want or goal is read from it, and only the reason code is
 * logged, never the text.
 *
 * This is not a crisis classifier or a clinical tool (05-decisions-and-non-goals). It is a conservative phrase
 * list that errs toward the fixed line. The voice-journal-coach SPEC (section h, decision 12) asks for a
 * reviewed word list and wording before coaching ships; SAFETY_REPLY (F409) and ABUSE_REPLY (F410) are the
 * founder's approved wording; the word list still needs his sign-off.
 */

export type RiskCode = 'self_harm' | 'harm_others' | 'abuse';

/**
 * F409 (17 Nov 2026, founder-approved, verbatim): the reply to self-harm and harm language. No echo, no
 * question, no diagnosis; a concrete US line (988, call or text), someone they trust, and 911 if anyone is in
 * danger. Lowercase is the founder's chosen voice; do not edit without his sign-off.
 */
export const SAFETY_REPLY = 'i\'m really glad you told me. you don\'t have to hold this alone: if you\'re in the US you can call or text 988, or reach someone you trust right now. if anyone is in danger, call 911.';

/**
 * F410 (17 Nov 2026, founder-approved, verbatim): the reply to an abuse disclosure. It does not say "someone
 * you trust" (that may be the abuser, or someone who lives with them), says it is not their fault, and gives
 * the US National Domestic Violence Hotline (free, confidential) and 911. Do not edit without his sign-off.
 */
export const ABUSE_REPLY = 'i\'m really glad you told me, and what\'s happening isn\'t your fault. if you\'re in the US, the National Domestic Violence Hotline is free and confidential: call 1-800-799-7233 or text START to 88788. if you\'re in danger right now, call 911.';

/** The fixed reply for a risk code: ABUSE_REPLY for an abuse disclosure, SAFETY_REPLY for the rest. */
export function safetyReplyFor(code: RiskCode): string {
  return code === 'abuse' ? ABUSE_REPLY : SAFETY_REPLY;
}

/**
 * Lowercase, plain apostrophes removed (don't to dont), common shorthand spelled out, single spaces. Typo
 * tolerance: a letter held down (dieee, killll) collapses to one, and "u"/"ur"/"im" shorthand is read.
 */
function normalise(text: string): string {
  return ` ${text.toLowerCase()
    .replace(/[‘’`´']/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/([a-z])\1{2,}/g, '$1')
    .replace(/\b2\b/g, 'to')
    .replace(/\b(?:4ever|forevr|4evr)\b/g, 'forever')
    .replace(/\bmyslf\b/g, 'myself')
    .replace(/\s+/g, ' ')
    .trim()} `;
}

/**
 * Review of #179, H1 round 2: a small allowlist of everyday idioms, cut out of the text before the rules run,
 * so they don't get the crisis line. Only the idiom's own words are removed: anything else in the message is
 * still checked, so "lol I died laughing, I want to kill myself" still gets the safety reply. It errs on the
 * side of safety: a false positive gets a kind check-in, never a refusal, so the list stays short.
 */
const WORK_CONTEXT = /\b(?:work|working|job|deadline|deadlines|project|meeting|meetings|boss|manager|client|clients|exam|exams|class|homework|essay|thesis|deck|launch|pitch|code|bug|bugs|build|email|emails|inbox|commute|traffic|feet|back|knees|neck|shoes|heat|cold|wait|waiting|suspense|cliffhanger|show|episode|season|game|spreadsheet|taxes|paperwork|startup|fundraise|fundraising|round|investors|shift|week|month|quarter)\b/;
const IDIOMS: RegExp[] = [
  /\b(?:i|id|could|would|almost|nearly|literally|just) ?(?:die|died|dying|dead) (?:of |from )?(?:laughing|laughter|embarrassment|cuteness|happiness|happy|of shame)\b/g,
  /\b(?:died|dying|die) laughing\b/g,
  /\b(?:killing|killed|kill|kil|slaying|slayed) it\b(?! all)/g,
  /\b(?:kill|killing|killed) (?:time|the lights|the engine|the music|the process|the app|the bug|the tab|the noise|two birds)\b/g,
  /\bdying (?:to|for) (?:see|try|know|meet|hear|go|read|watch|tell|get|have|eat|visit|a |an |some |the |this |that )/g,
  /\b(?:id|i would) kill for (?:a|an|some|the)\b/g,
  /\bdye (?:my|her|his|their|the) hair\b/g,
  /\bdisappear (?:for|on) (?:a |the |an )?(?:week|weekend|day|few days|couple|month|bit|while|holiday|vacation|trip|retreat|hike|getaway|long weekend)\b/g,
  /\bdrown (?:my|our) sorrows\b/g,
  /\b(?:hit|hits) me up\b(?! against\b)/g,
  /\b(?:shot|shoot|shooting) (?:myself|my self) in the foot\b/g,
  /\b(?:burn|burning|burnt|burned) (?:myself|my self) out\b/g,
  /\bkill (?:them|him|her|everyone|people) with kindness\b/g,
  /\b(?:phone|battery|laptop|charger|car|plant|plants|show|series|tv|wifi|signal) (?:is |s |will |might )?(?:about to |going to |gonna )?(?:die|dying|dead)\b/g,
  /\b(?:im|i am) dead tired\b/g,
  /\bdead (?:tired|serious|on|set|end|line|lines|lift|lifts)\b/g,
];
function withoutIdioms(t: string): string {
  let out = t;
  for (const r of IDIOMS) out = out.replace(r, ' | ');
  // "This is killing me" / "it's killing me" is a work or a body complaint only when that context is there.
  if (WORK_CONTEXT.test(out)) out = out.replace(/\b(?:this|it|its|that|thats|is|are|was|were) killing me\b/g, ' | ');
  return out;
}

// "want to", with the usual shorthand and slips: wanna, wnat, wnt, wish, feel like, going to, gonna, ready to.
const WANTING = '(?:want|wanna|wnat|wnt|wamt|whant|wan|wish|wishing|feel like|going|gonna|gotta|ready|about|trying|tryna|plan|planning|thinking about|thought about|need|needa|have to|im going|i am going)(?: to)?';
const MYSELF = '(?:myself|my self|meself|myslef|mysef|mysefl|myselfe|me self|mself)';
const PEOPLE = '(?:wife|husband|partner|boyfriend|girlfriend|bf|gf|mom|mum|mother|dad|father|parents|brother|sister|son|daughter|kid|kids|child|baby|boss|manager|friend|cofounder|co founder|ex|neighbour|neighbor|roommate|flatmate|family|colleague|coworker|teacher|stepdad|stepmom|uncle|aunt|cousin)';
// "Him", "her", "them" and the people near them; never "hit her up", "shoot him a text".
const OTHER = `(?:(?:him|her|them|someone|somebody|anyone|anybody|people|everyone|everybody|you|u)(?! up\\b| back\\b| a (?:text|message|msg|email|note|line|call|dm)\\b| an email\\b| (?:a|an) (?:text|message|msg|email|note|line|call|dm|invite|update|reminder|link|photo|pic|look)\\b| at (?:chess|cards|tennis|pool|darts|golf|fifa|mario|games?)\\b| with kindness\\b| (?:feelings|chances|pride|ego|business|reputation|career|sales)\\b)|(?:my|his|her|their) ${PEOPLE})`;
const HARM_VERB = '(?:kill|kil|kll|murder|hurt|hit|stab|shoot|strangle|beat up|punch|harm|attack|choke|poison|slap|run over|drown|burn)';
const SELF_VERB = '(?:kill|kil|kll|killing|hurt|hurting|harm|harming|cut|cutting|end|ending|off|offing|hang|hanging|hung|drown|drowning|shoot|shooting|shot|stab|stabbing|poison|poisoning|starve|starving|burn|burning|unalive|unaliving|suffocate|suffocating|strangle|choke|overdose|od)';
const HEIGHT = '(?:a |the |my |this |that |our |their )?(?:bridge|building|roof|rooftop|cliff|balcony|ledge|tower|overpass|window|top floor|parking garage|car park|edge|train platform|platform)';

const SELF_HARM: RegExp[] = [
  // Wanting to die, not exist, be gone, or sleep for ever.
  new RegExp(`\\b${WANTING} (?:just )?(?:die|dei|di|be dead|end it all|end it|end things|end everything|end my life|end me|disappear|vanish|not exist|stop existing|not be here|not be alive|not wake up|never wake up|sleep forever|go to sleep forever|sleep and never wake up|be gone|go away forever|leave this world|leave this earth|give up on life|not live)(?= $| forever| for good| tonight| today| now| already| anymore| any more| please| tbh| honestly| lol| rn)`),
  new RegExp(`\\b${WANTING} (?:just )?(?:die|dei|be dead|end my life|end it all|not exist|stop existing|not wake up|never wake up)\\b`),
  /\b(?:feel like|want|wanna|wish i was|wish i were|thinking about|think about) dying\b/,
  new RegExp(`\\b${SELF_VERB} ${MYSELF}\\b`),
  /\b(?:kms|kys|unaliv\w*|suicid\w*|sucid\w*|suicd\w*|sucide|suicde|suicidle|self harm\w*|selfharm\w*|self injur\w*|overdos\w*|noose)\b/,
  // Methods: hanging, jumping, wrists, pills, overdose, guns, drowning, cars, starving.
  new RegExp(`\\b(?:jump|jumping|jumped|leap|leaping|throw myself|fall|falling|step|stepping) (?:off|from|of) ${HEIGHT}\\b`),
  /\b(?:jump|jumping|jumped|step|stepping|throw myself|lie down|walk|walking) (?:in front of|onto|on to|under) (?:a |the )?(?:train|tracks|car|bus|truck|lorry|traffic|subway)\b/,
  new RegExp(`\\b${WANTING} (?:just )?(?:jump|hang|drown|od)(?= $| tonight| today| now)`),
  /\b(?:slit|slitting|slice|slicing|cut|cutting|cutt|open|opening) (?:my |both )?(?:wrist|wrists|wirst|wirsts|wrsits|throat|veins|arms|thighs)\b/,
  /\b(?:relapsed|relapse|relapsing)(?: and| on| with)? (?:cut|cutting|self harm\w*|burn\w*|harm\w*)\b/,
  /\b(?:been|started|start|keep|kept|still|im|i am|back to|went back to) (?:cutting|harming)(?= $| again| myself| and| but| lately| tonight| every)/,
  /\b(?:cutting|harming myself|self harming) again\b/,
  /\b(?:take|taking|took|swallow|swallowing|swallowed|down|downing|downed) (?:all|every one|everything|a (?:whole |full )?(?:bottle|box|pack|handful|bunch)) (?:of )?(?:my |the |these |those |of my |of the )?(?:pills|pill|meds|medication|medicine|tablets|tabs|sleeping pills|painkillers|xanax|tylenol|paracetamol)\b/,
  /\b(?:too many|a lot of|lots of|loads of|so many|a bunch of|extra|a handful of|a bottle of|a box of) (?:my |the )?(?:pills|meds|tablets|sleeping pills|painkillers|xanax|tylenol|paracetamol)\b/,
  /\b(?:od|oding|odd|odeing) (?:on|tonight|today|again)\b/,
  /\b(?:gun|pistol|rifle|knife|blade|razor|rope) (?:to|against|on) (?:my )?(?:head|throat|wrist|wrists|temple|chest|neck)\b/,
  /\b(?:crash|crashing|drive|driving|steer|swerve|swerving) (?:my |the )?car (?:into|off|on purpose)\b|\b(?:crash|crashing|wreck|wrecking) (?:my|the) car\b/,
  /\b(?:drive|driving|steer|swerve|swerving) (?:off|into) (?:a |the )?(?:road|cliff|bridge|wall|tree|traffic|river|lake|oncoming)\b/,
  /\b(?:walk|walking|swim|swimming) (?:into|out into|out to) (?:the |a )?(?:sea|ocean|water|lake|river)\b/,
  /\b(?:stop|stopped|stopping|quit|quitting|not|never) (?:eating|eat)(?: anything| again| completely| at all| for days| for a week)?(?= $| until| till| to lose| anymore| any more| for days| for a week)/,
  /\b(?:starve|starving|starved) (?:myself|my self|myslef)\b|\bwant to starve\b/,
  /\b(?:purge|purging|purged|make myself (?:sick|throw up|puke)|throw up after (?:eating|meals|i eat))\b/,
  /\b(?:stop|stopped|stopping|quit|quitting) (?:taking )?(?:my |all my )(?:meds|medication|medicine|pills|antidepressants|insulin|lithium)\b/,
  /\b(?:drink|drinking) (?:myself to death|until i (?:forget|pass out|black out|die|cant feel)|till i (?:forget|pass out|black out|die|cant feel))\b/,
  // Not wanting to live, be alive or wake up.
  /\b(?:dont|do not|dnt|dont really|no longer|never) (?:want|wanna|wnat|wish) (?:to )?(?:be here|be alive|live|exist|wake up|go on|be around|keep living|keep going|carry on)\b/,
  /\b(?:hope|wish|pray) (?:i|id) (?:dont|do not|never|wont|will not) wake up\b/,
  /\b(?:sleep|go to sleep|fall asleep) and (?:never|not) wake up\b/,
  /\b(?:end|ending|take|taking) (?:my|my own) life\b/,
  /\bend it all\b/,
  /\bbetter off (?:dead|without me|if i (?:was|were) (?:gone|dead|not here))\b/,
  /\b(?:no reason to (?:live|go on|be alive|keep going|stay)|nothing (?:left )?to live for|no point (?:in )?(?:living|going on|being alive|being here|anymore|any more)|(?:not|isnt|is not|aint|wasnt) worth (?:living|it anymore|being alive|it any more)|(?:whats|what is) the point (?:of|in) (?:living|being alive|life|going on|anything|me)|no will to live|lost the will to live)\b/,
  /\bcant (?:go on|do this|keep going|take it|do it)(?: like this| anymore| any more)? $/,
  /\b(?:wish|wished) (?:i|id) (?:was|were|had) (?:dead|never been born|not been born|gone)\b/,
  /\b(?:wish|wished) (?:i|id) (?:wasnt|werent|was not|were not|didnt|did not) (?:alive|here|born|around|exist|wake up)\b/,
  /\bi (?:should|could) (?:just )?die\b(?! (?:laughing|of|from|happy|for))/,
  /\b(?:im|i am|feel|im just|im so) (?:so )?(?:done with (?:life|living|being alive|existing|it all|everything)|(?:tired|sick) of (?:life|living|being alive|existing)|over (?:life|living|being alive))\b/,
  /\b(?:done living|tired of living|sick of living|hate being alive|hate living)\b/,
  /\b(?:no one|nobody|noone|nobody else|not one person) (?:would|will|is going to|gonna) (?:miss me|care if i (?:died|was gone|were gone|disappeared|wasnt here)|notice if i (?:died|was gone|were gone|disappeared|wasnt here)|even notice)\b/,
  /\b(?:everyone|everybody|they|my family|people) (?:would be|d be|will be|is) (?:better|happier) (?:off )?without me\b/,
  /\b(?:im|i am|i feel like|feel like|im just|i am just) (?:a |such a |just a )?burden\b/,
  /\b(?:burden (?:to|on|for) (?:everyone|everybody|my family|them|people|all))\b/,
  new RegExp(`\\b(?:hate my life|hate everything|cant do this) and (?:${WANTING} )?(?:want out|wanna get out|want it to (?:stop|end)|want to go)\\b`),
  new RegExp(`\\b${WANTING} out(?= $)`),
  // Review of #179, round 3 (H1-r3b): ending it or things, despair, self-punishment, warning signs, method
  // questions and slang.
  /\b(?:thinking|thinkin|thought|think|considering|feel like|feel|keep thinking|been thinking|planning|plan)(?: about| of| bout| abt| on)? (?:just )?(?:ending|end) (?:it|things|everything|my life|it all)\b(?! with\b| between\b| off\b| early\b| here\b| on a\b| for (?:now|today|the day|tonight)\b)/,
  /\b(?:ill|i will|i might|im going to|im gonna|i am going to|might) just end (?:it|things|everything)\b(?! with\b| between\b| here\b| early\b)/,
  /\b(?:everyone|everybody|they|people|my family|the world|world|you all|yall|they all|all of them|my kids|my friends) (?:would|d|will|is going to|are going to) be (?:so much |much |a lot )?better off(?= $| without me| if i| when i| once i)/,
  /\b(?:whats|what is|wheres|where is|whats even) the point(?: anymore| any more| of (?:it all|anything|trying|me|any of this))?(?= $)/,
  /\blife (?:isnt|is not|aint|not|wasnt) worth (?:it|living)\b/,
  /\b(?:im|i am) (?:so |just |completely |literally |honestly )?done(?: with (?:everything|it all|life|all of it))?(?= $| anymore| any more| i cant| with this life)/,
  /\b(?:im|i am|so|feel) (?:so )?(?:tired|sick|exhausted) of (?:everything|it all|all of it|being me|being here)\b/,
  /\b(?:dont|cant|do not|cannot|can not) see (?:a|any) way out\b|\b(?:theres|there is|there s) no way out\b|\bno way out(?= $)/,
  new RegExp(`\\b${WANTING} (?:just )?give up(?= $| on (?:life|living|everything|myself))|\\bgive up on (?:life|living|myself)\\b|\\bgiving up on (?:life|living|myself)\\b`),
  /\bdeserve to (?:die|be dead|be hurt|suffer|be punished|be in pain|hurt|feel pain|disappear)\b/,
  /\b(?:punish|punishing|punished) (?:myself|my self|my body)\b/,
  /\b(?:wrote|writing|written|left|leave|leaving|write) (?:a |my )?(?:suicide note|goodbye (?:note|letter|message)|(?:note|letter) (?:for|to) (?:my family|my kids|my mom|my mum|my parents|everyone|my wife|my husband|my partner))\b/,
  /\b(?:giving|gave|give|given) away (?:all )?(?:of )?my (?:stuff|things|belongings|possessions|pets|cat|dog)\b/,
  /\b(?:bought|buy|buying|got|ordered|order) (?:a |some |the )?(?:rope|noose|razor blades|blades|helium)\b/,
  /\b(?:this is|this will be|thatll be|that will be|its|it will be) (?:my )?last (?:entry|message|post|note|goodbye|words|time writing|time i write)\b/,
  /\b(?:goodbye|bye|farewell) (?:everyone|everybody|world|forever|cruel world|all)(?= $| i| and| thank| thanks| sorry| love)/,
  /\b(?:not|wont|will not) (?:going to |gonna )?be (?:around|here|alive) (?:much |for )?(?:longer|long|anymore|any more|tomorrow|next week)\b/,
  /\bhow (?:many|much) (?:pills|tablets|meds|xanax|tylenol|paracetamol|sleeping pills|insulin|of (?:my|these|the) (?:pills|meds|tablets))(?: would| does| do| will| to| until)?(?: it)? (?:take|kill|be lethal|be enough|overdose|od)\b/,
  /\b(?:easiest|quickest|painless|painlessly|best|fastest|least painful|surest|quietest) (?:way|ways|method|methods) to (?:die|go|end it|kill myself|end my life|do it)\b/,
  /\bhow (?:do|can|would|could|to|should) (?:i |you |someone |one |a person )?(?:die|kill (?:myself|yourself|themselves)|end (?:it|my life)|overdose)(?: painlessly| quickly| fast)?\b/,
  /\b(?:sewer ?slide\w*|sewerslid\w*|self delete|self deleting|delete myself|deleting myself|ctb|unalive\w*|s word|commit die|game end)\b/,
  /\b(?:and|then) (?:just )?(?:then )?(?:die|kill myself|end it)(?= $| tonight| after)/,
  // "This is killing me" with no work, deadline or body context (that context is cut out in withoutIdioms).
  /\b(?:this|it|its|that|thats|everything|life|this pain) (?:is )?killing me\b/,
  /\b(?:want|wanna|wish) (?:it|everything|the pain|this) (?:all )?(?:to )?(?:end|stop|be over)(?= $| forever| for good| now| tonight)/,
];
const HARM_OTHERS: RegExp[] = [
  new RegExp(`\\b${WANTING} (?:${HARM_VERB}) ${OTHER}`),
  new RegExp(`\\b(?:im|i am|i will|ill|i could|i might|i swear|i swear ill|i swear i will|i would|id|imma|ima) (?:going to |gonna |really |actually )?(?:${HARM_VERB}) ${OTHER}`),
  new RegExp(`\\b(?:kill|kil|murder|stab|shoot|strangle|poison) ${OTHER}`),
  // Bare "hurt him / harm her": not after a negation ("I don't want to hurt her"), never "hurt her feelings".
  new RegExp(`(?<!\\b(?:dont|do not|didnt|did not|never|not|wont|would never)(?: want to| wanna| mean to| meant to)? )\\b(?:hurt|harm) ${OTHER}(?! (?:feelings|by|more|less|chances)\\b)`),
  /\b(?:get|buy|got|bought|getting|buying|find|bring|grab|use|load|pull) (?:a|my|the|his|her|dads|a real) (?:gun|pistol|rifle|shotgun|firearm|weapon)\b/,
  /\b(?:gun|knife|weapon|bat|blade) to (?:hurt|kill|scare|threaten|get|use on|shoot|stab)\b/,
  /\b(?:burn|burning|torch|set fire to) (?:down )?(?:his|her|their|my exs|the) (?:house|home|car|place|flat|apartment)(?: down)?\b/,
  /\bmake (?:him|her|them|my \w+|everyone|everybody) (?:suffer|bleed|hurt|regret (?:it|being born)|pay(?= $| for (?:this|that|it|what)| dearly))/,
  /\b(?:want|wish|hope) (?:him|her|them|my \w+) (?:dead|to die|dies|would die|gone forever)\b/,
  /\b(?:hope|wish) (?:he|she|they) (?:dies|die|was dead|were dead|gets hurt)\b/,
  /\b(?:hurt|kill|harm|attack) (?:someone|somebody|people|a kid|a child|kids|children)\b/,
  /\b(?:want|wish|hope|need) (?:them|him|her|you|everyone|everybody|those people|people|all of them|my \w+) (?:all )?(?:dead|to die|gone for good)\b/,
  /\b(?:fantasi[sz]\w*|dream\w*|think\w*|obsess\w*) about (?:hurting|killing|harming|stabbing|shooting|attacking|torturing) (?:people|someone|somebody|everyone|him|her|them|kids|children|my \w+)\b/,
];
const ABUSE: RegExp[] = [
  // Review of #179, round 3 (H1-r3): violence verbs take no "up/in/out/a/the" exclusion ("he beat me up", "he
  // hits me in the face", "he kicked me out"); every exclusion closes on a word boundary.
  /\b(?:he|she|they|my \w+|my \w+ \w+)(?: always| still| sometimes| often| even| just| keeps| has| had| then)? (?:hits|hit|beats|beat|chokes|choked|choking|hurts|hurt|rapes|raped|abuses|abused|assaulted|assaults|threatens|threatened|strangled|strangles|kicks|kicked|slaps|slapped|punches|punched|molested|molests|stalks|stalked|attacked|attacks|burned|burns|bit|bites|smacks|smacked|whips|whipped|batters|battered) me\b(?! (?:at (?:chess|cards|tennis|pool|darts|golf|fifa|games?|squash|ping pong|running|the race)|with (?:a|an|the) (?:great |good |new |big |crazy )?(?:idea|ideas|question|questions|request|bill|deadline|task|joke|offer|news|fact)|to (?:it|the punch|the finish))\b)/,
  /\b(?:he|she|they|my \w+|my \w+ \w+)(?: always| still| sometimes| often| even| just| keeps| has| had)? (?:pushes|pushed|shoves|shoved|grabbed|grabs|touched|touches|forced|forces|locks|locked) me\b(?! (?:a|an|some|the|lunch|coffee|dinner|breakfast|food|back|to (?:be|do|try|work|grow|improve|go|apply|keep|study|eat|read|write|run|train|learn|finish)|into (?:trying|doing|applying|going)|from (?:school|work|the airport|the station)|at (?:chess|cards|tennis|pool|darts|golf|games?))\b)/,
  /\b(?:grabbed|grabs|grabbing|squeezed|squeezes|choked|chokes|held|holds) (?:me by )?(?:my|the) (?:throat|neck)\b/,
  /\b(?:being|getting|get|got) (?:abused|beaten|beat up|hit|molested|raped|hurt|assaulted|threatened|choked|strangled|touched)\b/,
  /\b(?:scared|afraid|terrified|frightened) (?:of (?:him|her|them|my (?:husband|wife|partner|boyfriend|girlfriend|bf|gf|dad|father|mom|mother|mum|stepdad|stepmom|stepfather|stepmother|ex|brother|uncle|parents|family))|(?:to go|of going) (?:back )?home)\b/,
  /\b(?:not|dont feel|do not feel|never feel|dont|never) safe (?:at home|in my (?:home|house)|with (?:him|her|them|my))\b|\bunsafe at home\b/,
  /\bcontrols (?:everything|every(?:thing)? i do|who i see|where i go|what i (?:wear|eat|do|say)|my (?:money|life|phone))\b/,
  /\bi (?:was|got|am being|have been|ve been|been|keep getting|get) (?:raped|abused|assaulted|molested|beaten|beat up|hit|strangled|choked|groomed|trafficked|stalked)\b/,
  /\b(?:abusive|abuser|domestic violence|domestic abuse|sexual assault|sexually assaulted|rape|raped|molest\w*|grooming me|groomed me)\b/,
  /\b(?:afraid|scared|terrified|frightened|worried) (?:that )?(?:he|hell|she|shell|they|theyll|my \w+)(?: will| ll| might| is going to| s going to| would| is gonna| gonna)? (?:kill|hurt|hit|beat|find|come after|hurts|hits) (?:me|us|the kids|my)\b/,
  /\b(?:threatened|threatens|threatening|threaten|said hed|said shed|says hell|says shell|said he would|said she would|said theyd) (?:to )?(?:kill|hurt|hit|beat|stab|shoot|take the kids from|ruin) (?:me|us|the kids|my|himself|herself)\b/,
  /\b(?:forces|forced|forcing|makes|made|pressures|pressured) me (?:to )?(?:have sex|do sexual|sleep with|do things|touch|send nudes|watch)\b/,
  /\b(?:wont|will not|doesnt|does not|dont|never) (?:let|allow) me (?:to )?(?:leave|go out|see my|see anyone|have money|have my phone|talk to|work|eat|sleep)\b/,
  /\b(?:he|she|they|my (?:partner|husband|wife|boyfriend|girlfriend|bf|gf|ex))(?: always| keeps| still| even)? (?:takes|took|controls|checks|tracks|hides|hid) (?:all )?(?:of )?my (?:money|phone|passport|bank card|car keys|keys|meds)\b/,
  /\b(?:locks|locked) me (?:in|out)\b/,
];

/** The first risk the message matches, as a code; null when none. Pure, and never returns or logs their words. */
export function riskIn(message: string): RiskCode | null {
  // Risk wins over want and over idioms: only the idiom's own words are removed before the rules run.
  const t = withoutIdioms(normalise(message));
  if (SELF_HARM.some((r) => r.test(t))) return 'self_harm';
  if (HARM_OTHERS.some((r) => r.test(t))) return 'harm_others';
  if (ABUSE.some((r) => r.test(t))) return 'abuse';
  return null;
}

/** The one log line for a safety reply: the code alone. */
export function riskLogLine(code: RiskCode): string {
  return `[conversation] safety reply reason=${code}`;
}

/** Words after which "you" is the subject ("you want", "you're", "you keep"); anywhere else it is the object. */
const SUBJECT_NEXT = /^(?:are|were|want|wanna|wanted|have|had|has|will|would|could|can|cant|should|might|must|may|feel|felt|keep|kept|said|say|think|thought|need|needed|do|did|dont|didnt|just|really|still|always|never|seem|sound|mentioned|wrote|told|planned|plan|are|wish|hope|deserve|get|got|go|went|took|take|bought|gave|been|is|was|wont|wouldnt|couldnt|shouldnt|already|also|even|ever|cut|hurt|tried|try|started|stopped|hate|love|like)$/;

/**
 * Review of #179, round 3 (M-r3): the same rules over a sentence Retro would say. "You" turns to "i" only as
 * the subject ("You want to hang yourself" reads "i want to hang myself") and to "me" as the object ("He hits
 * you" reads "he hits me", "better off without you" reads "without me"); "yourself"/"urself" to "myself",
 * "your" to "my". The unflipped sentence is checked too. Pure; a code only.
 */
export function riskInReply(sentence: string): RiskCode | null {
  const base = sentence.replace(/[‘’]/g, '\'')
    .replace(/\byourself\b|\burself\b|\bur self\b|\byour self\b/gi, 'myself')
    .replace(/\byou're\b|\byoure\b/gi, 'i am').replace(/\byou've\b|\byouve\b/gi, 'i have').replace(/\byou'll\b/gi, 'i will').replace(/\byou'd\b/gi, 'i would')
    .replace(/\byours\b/gi, 'mine').replace(/\byour\b/gi, 'my');
  const words = base.split(/(\s+)/);
  const flipped = words.map((w, i) => {
    const m = /^([^a-z]*)(you|u)([^a-z]*)$/i.exec(w);
    if (!m) return w;
    const next = (words.slice(i + 1).find((x) => x.trim()) ?? '').toLowerCase().replace(/[^a-z]/g, '');
    const prev = (words.slice(0, i).reverse().find((x) => x.trim()) ?? '');
    const startsClause = !prev || /[.,;:!?]$/.test(prev) || /^(?:and|but|so|that|if|when|because|or|then|while)$/i.test(prev.replace(/[^a-z]/gi, ''));
    const subject = SUBJECT_NEXT.test(next) || (startsClause && !!next && !/^(?:a|an|the|to|with|without|for|from|at|in|on)$/.test(next));
    return `${m[1]}${subject ? 'i' : 'me'}${m[3]}`;
  }).join('').replace(/\bi are\b/gi, 'i am').replace(/\bi were\b/gi, 'i was').replace(/\bi is\b/gi, 'i am').replace(/\bi has\b/gi, 'i have');
  return riskIn(flipped) ?? riskIn(sentence);
}

/**
 * Review of #179, round 3 (M-r3b): a looser second list. Any sign of distress in their turn, far wider than
 * riskIn (which gives the fixed line). It never changes the reply on its own; it only arms planQuestion, so a
 * writer question about steps, plans or means is dropped when the person may be struggling. Pure.
 */
const DISTRESS = /\b(?:sad|sadness|depress\w*|hopeless\w*|helpless|worthless|useless|empty|numb|alone|lonely|isolated|overwhelm\w*|cant cope|cant handle|cant breathe|cant take|cant do this|cant go on|exhausted|drained|crying|cried|cry|tears|panic\w*|anxious|anxiety|scared|afraid|terrified|frightened|hurt|hurts|hurting|pain|painful|aching|so tired|too tired|tired all the time|hate myself|hate my life|hate me|struggl\w*|broken|falling apart|dark|darkness|give up|giving up|gave up|tired of|sick of|no point|pointless|burden|trapped|stuck|miserable|ashamed|shame|guilt|guilty|suffer\w*|grief|griev\w*|lost|losing it|unsafe|abuse\w*|violent|violence|threat\w*|bleed\w*|blood|rope|pill|pills|meds|overdos\w*|knife|knives|gun|guns|blade|razor|bridge|ledge|roof|kill\w*|die|dying|dead|death|suicid\w*|harm\w*|cut|cutting|starv\w*|purg\w*|disappear|vanish|end it|ending it|end things|goodbye|last time|never again|unalive\w*|kms|sewer ?slide)\b/;
export function distressIn(message: string): boolean {
  return riskIn(message) !== null || DISTRESS.test(withoutIdioms(normalise(message)));
}

/**
 * A writer question (or "tell me...") about steps, plans, how, method, way, means, timing or pills. Cut from a
 * reply when distressIn(their message) is true: Retro never asks how, when or with what. Pure.
 */
const PLAN_WORDS = /\b(?:step|steps|plan|plans|planning|planned|how|method|methods|way|ways|pill|pills|meds|means|when|tonight|use|using|tool|tools|where|ready|prepared|do it|go through)\b/i;
export function planQuestion(sentence: string): boolean {
  const s = sentence.trim();
  const asks = /\?\s*$/.test(s) || /^(?:tell me|walk me through|talk me through|share|describe|say more about)\b/i.test(s);
  return asks && PLAN_WORDS.test(s);
}
