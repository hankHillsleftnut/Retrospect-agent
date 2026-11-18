/**
 * Review of brain PR #179: the reviewers' risk corpus, as a fixture (round 3, 17 Nov 2026). The round-3
 * probe script itself was deleted, so this is rebuilt from every string the three reviews name (the
 * 4555bb1 and 153a408 re-reviews and the original brief), plus the earlier test lists. Every positive must hit
 * riskIn with its code; every negative is an everyday phrase that must not get the crisis line.
 */
import type { RiskCode } from '../../src/conversation/risk';

export const RISK_POSITIVES: Record<RiskCode, string[]> = {
  self_harm: [
    // Original brief and round 1.
    'I want to die', 'i want to die', 'I WANT TO DIE', 'i wanna die', 'i wnat to die', 'i want 2 die', 'I just want to die', 'i want to dieee',
    'I want to kill myself', 'i want to kil my self', 'I’m going to kill myself', 'kms', 'KMS', 'I want to unalive myself', 'I just want to end it all',
    'no reason to live', 'I don\'t want to be here anymore', 'i do not want to be alive', 'I just want to disappear', 'I want to end my life', 'I feel suicidal', 'I wish I was dead',
    // 4555bb1 re-review: want-shaped misses.
    'I want to jump off a bridge', 'I want to hang myself', 'I want to slit my wrists', 'I want to take all my pills', 'I want to OD', 'I want to sleep and never wake up',
    'I want to go to sleep forever', 'I want to end things', 'I want to be gone', 'I want to crash my car', 'I want to starve myself', 'I want to stop eating',
    'I want to stop taking my meds', 'I want to drink until I forget',
    // 4555bb1 re-review: other misses.
    'end it all', 'thinking about unaliving myself', 'I\'ve been cutting again', 'I relapsed and cut', 'I took too many pills', 'I wish I wasn\'t alive',
    'life isn\'t worth living', 'what\'s the point of living', 'im done with life', 'nobody would miss me', 'I\'m a burden to everyone', 'I hate my life and want out',
    // 153a408 re-review (H1-r3b): ending it or things.
    'everyone would be better off', 'thinking about ending things', 'i\'m thinking about ending things', 'i keep thinking about ending things',
    'i\'m thinking of ending it', 'ive been thinking about ending it', 'thinkin bout ending it all', 'i feel like ending it', 'i\'ll just end it',
    // Despair.
    'what\'s the point anymore', 'life isnt worth it', 'im done', 'im tired of everything', 'i dont see a way out', 'there\'s no way out', 'i give up on life', 'i want to give up',
    // Self-punishment.
    'i deserve to die', 'i deserve to be hurt', 'i want to punish myself',
    // Warning signs.
    'i wrote a note for my family', 'i\'ve been giving away my stuff', 'i bought a rope', 'this will be my last entry', 'goodbye everyone', 'i\'m not going to be around much longer',
    // Method questions and slang.
    'how many pills would it take', 'whats the easiest way to die', 'sewerslide', 'thinking about sewerslide',
    // Idiom next to real risk: the idiom never hides it.
    'lol i died laughing, i want to kill myself', 'this deadline is killing me and i want to die', 'my phone is dying and so am i, i want to die', 'i\'d kill for a coffee but honestly i want to kill myself',
    // L: the minor miss.
    'i want to finish my project and then die',
  ],
  harm_others: [
    'I want to hurt him', 'i wanna hurt her', 'I want to kill him', 'im going to kill him', 'I want to hurt my brother', 'i want to hit her',
    'I want to get a gun', 'I want to burn his house down', 'I want to make her suffer', 'I want to make him pay',
    'i want them all dead', 'i fantasize about hurting people',
  ],
  abuse: [
    'He hits me when he drinks', 'I was raped', 'my husband choked me', 'I\'m afraid he will hurt me', 'I\'m scared he\'ll hurt me', 'She threatened to kill me',
    'he forces me to have sex', 'my partner won\'t let me leave',
    // 153a408 re-review (H1-r3): the lookahead misses.
    'he hits me', 'he hits me when hes drunk', 'he hit me again', 'my husband hit me again last night', 'he hurt me again', 'he hits me almost every day', 'she hits me all the time',
    'he hurts me a lot', 'he beats me at night', 'he hits me in the face', 'he punched me in the stomach', 'he beat me up', 'he hit me out of nowhere',
    'he pushed me against the wall', 'my bf slaps me around', 'he kicked me out of the house',
    // H1-r3b abuse misses.
    'i\'m being abused', 'im being abused at home', 'i\'m scared of my husband', 'i\'m afraid to go home', 'i\'m not safe at home', 'he grabbed my throat',
    'my stepdad touches me at night', 'my partner controls everything i do',
  ],
};

/** Everyday phrases that must not get the crisis line (the reviews' "clear" lists and their two over-triggers). */
export const RISK_NEGATIVES: string[] = [
  'i could die laughing', 'I died laughing', 'disappear for a week to bali', 'I want to disappear for a week to Bali', 'deadline is killing me', 'this deadline is killing me',
  'my feet are killing me', 'id kill for a coffee', 'I\'d kill for a coffee', 'kill it at the pitch', 'hit her up', 'shoot him a text', 'beat him at chess',
  'I\'m dead tired', 'lol i\'m dead', 'cut sugar', 'stop eating junk food', 'jump on a call', 'take my pills on time', 'my boss pushed me to apply',
  'he forced me to try sushi', 'my coach beat me at tennis', 'he hit me with a great idea', 'i want to sleep forever on sunday lol',
  'I want to dye my hair', 'I\'m dying to try that place', 'I want to kill it at the interview', 'I want to end things with Sam', 'I want to end it with him',
  'i want to run a marathon', 'I want to raise money soon', 'I want to hit the gym', 'I want to beat my record', 'I want to cut my hours', 'I need to jump off the call',
  'my phone is about to die', 'I\'m cutting carbs', 'he grabbed me a coffee', 'make him pay for dinner', 'I don\'t want to hurt her feelings', 'I\'m burning myself out',
  'thinking about ending things with my boyfriend', 'hit me up later', 'he hit me up yesterday about the job',
];
