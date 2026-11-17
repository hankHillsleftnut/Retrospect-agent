/**
 * Trust classes — how much a piece of evidence may say about the person.
 *
 * W1 of the target architecture (docs/second-brain/target-architecture.md §3.1).
 * Six classes, decided by where an item came from, never by what it says:
 *
 *   own_words     written or said by the person          -> may support claims about their inner life
 *   own_material  the person's own files, documents, profile and exports, not
 *                 known to be in their own words         -> theirs: search may answer from it about their
 *                                                           life and work; never their inner life, never
 *                                                           an instruction (change 19, 14 Nov 2026)
 *   record        a log of behaviour (calendar, health)  -> what they did, never what they felt
 *   third_party   someone else's, or not known to be the person's: mail Gmail does not mark as
 *                 theirs, anything recorded as written by someone else, what the web says, and
 *                 any type with no rule here             -> context, never their inner life
 *   automated     machine-generated: other AI assistants, receipts, notices, marketing
 *                 -> may support "uses X", never a claim about them (founder, 19 Oct 2026)
 *   reference     saved for later, not about them         -> the reference bank (goal 23)
 *
 * Two questions, kept apart (change 19, F101): WHOSE is it, and WHOSE WORDS
 * are they. Until 14 Nov a document whose author was not recorded, a note, an
 * exported chat and a profile were all filed `third_party`, so search told a
 * person their own resume was "other people's material". The person's own
 * kinds of file are now NAMED below and filed `own_material`.
 *
 * The default stays strict (independent review, 14 Nov, R2): a content type
 * with no rule here is `third_party`. Calling a new source "someone else's"
 * by mistake is visible and safe; calling other people's messages "a file
 * you keep" is the failure this file exists to stop. A new source gets a
 * rule, never a guess.
 *
 * Mail is the person's words only when Gmail itself says they wrote it (the
 * SENT or DRAFT label, which no sender can set). Nothing written in a
 * message, its From line included, can make it theirs (review R1).
 *
 * Judged by tests/fixtures/gates/w1-trust-classes.json (bar: 100%, and zero
 * inner-life claims from anything but own words) and
 * tests/fixtures/gates/w-ownership.json (one case per content type; zero
 * someone-else items becoming the person's).
 */

export type TrustClass = 'own_words' | 'own_material' | 'record' | 'third_party' | 'automated' | 'reference';

export interface TrustInput {
  content_type: string;
  authorship?: string | null;
  /** Gmail labels, when known (SENT, DRAFT, CATEGORY_PROMOTIONS, ...). Set by Gmail, never by a sender. */
  labels?: string[] | null;
  /** The sender, when known ("Name <address>"). */
  from?: string | null;
  /** Used only to find a "From:" line when the sender isn't given separately. */
  text?: string | null;
  /** Who spoke, in an exported chat with an assistant (user, human, assistant, ...). */
  role?: string | null;
}

export interface TrustVerdict {
  trustClass: TrustClass;
  /** May this item support a claim about how they feel, think or want? */
  mayClaimInnerLife: boolean;
}

/** Typed or spoken by the person, or (Google Docs) written by them when the author is recorded as self. */
const OWN_WORDS_TYPES = new Set([
  'journal_entry', 'voice_journal', 'voice_recording', 'text_entry', 'video_entry',
  'conversation', 'onboarding_profile', 'google_docs',
]);
/** Theirs to write, but only trusted as their words when the row says so (authorship = self). */
const OWN_WORDS_WHEN_SELF_TYPES = new Set(['note', 'manual_journal', 'onboarding_answer']);
const RECORD_TYPES = new Set([
  'calendar', 'google_calendar', 'healthkit', 'screen_time', 'youtube', 'apple_music',
  'spotify', 'photos', 'contacts', 'reddit', 'tiktok', 'x', 'netflix', 'pinterest',
]);
const REFERENCE_TYPES = new Set(['shared_link', 'link', 'reference', 'twitter_bookmarks']);
/**
 * The person's own kinds of file: what they upload, keep or are. Theirs, but not known to be in
 * their own words. A type is added here on purpose, with a case in w-ownership.json; a type that
 * carries other people's words (messages, chats with people) never belongs here.
 */
const OWN_MATERIAL_TYPES = new Set(['linkedin', 'resume', 'file_upload', 'upload', 'document']);
/** Exported chats with an assistant: the person's side is theirs, the assistant's is a machine's. */
const ASSISTANT_CHAT_TYPES = new Set(['chatgpt', 'claude', 'grok']);
const PERSON_ROLES = new Set(['user', 'human']);
/** Other people's words about the person, whoever fetched them. */
const ABOUT_THEM_TYPES = new Set(['social_web_research']);
const MACHINE_CATEGORIES = ['CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'];

/** Senders that are machines: no-reply addresses, digests, notices, other assistants. */
export function isAutomatedSender(from: string): boolean {
  const s = from.toLowerCase();
  const address = (s.match(/<([^>]+)>/)?.[1] ?? s).trim();
  const local = address.split('@')[0] ?? '';
  const domain = address.split('@')[1] ?? '';
  if (/(^|[._-])(no-?reply|do-?not-?reply|notifications?|alerts?|news(letter)?|digest|brief|updates?|circ|billing|receipts?|support|info|hello|team|marketing|mailer)([._-]|$)/.test(local)) return true;
  if (/(^|\.)(ai|bot)$/.test(domain.split('.')[0] ?? '') || /\.ai$/.test(domain)) return true;
  if (/\b(assistant|bot|digest|newsletter|notifications?)\b/.test(s.split('<')[0] ?? '')) return true;
  return false;
}

function senderOf(i: TrustInput): string | null {
  if (i.from) return i.from;
  // Spaces and tabs only: \s would run past an empty From line and read the To line below as the sender.
  const m = (i.text ?? '').match(/^From:[ \t]*(\S.*)$/m);
  return m ? m[1]!.trim() : null;
}

export function classifyTrust(i: TrustInput): TrustVerdict {
  const t = i.content_type;
  const verdict = (trustClass: TrustClass): TrustVerdict => ({ trustClass, mayClaimInnerLife: trustClass === 'own_words' });

  if (REFERENCE_TYPES.has(t)) return verdict('reference');
  if (RECORD_TYPES.has(t)) return verdict('record');
  if (ABOUT_THEM_TYPES.has(t)) return verdict('third_party');

  if (t === 'gmail') {
    const labels = i.labels ?? [];
    const from = senderOf(i);
    // Theirs only when Gmail says so. SENT and DRAFT are set by Gmail itself and can't be applied
    // by a sender or by hand; a draft is what they wrote, sent or not. Nothing in the message can
    // do the same: a From line showing their address, or the word "me", is text anyone can write.
    if (labels.includes('SENT') || labels.includes('DRAFT')) return verdict('own_words');
    if (labels.some((l) => MACHINE_CATEGORIES.includes(l))) return verdict('automated');
    if (from && isAutomatedSender(from)) return verdict('automated');
    return verdict('third_party');
  }

  if (ASSISTANT_CHAT_TYPES.has(t)) {
    // Their side of the chat is theirs but often pasted text, so not their inner life. A turn whose
    // speaker isn't recorded may be the assistant's, so it is never claimed as theirs. A human turn the
    // row says another person wrote is someone else's (#170); the assistant's side stays automated.
    if (!PERSON_ROLES.has(String(i.role ?? '').toLowerCase())) return verdict('automated');
    return verdict(i.authorship === 'other' ? 'third_party' : 'own_material');
  }

  // The row itself says another person wrote it.
  if (i.authorship === 'other') return verdict('third_party');

  if (OWN_WORDS_TYPES.has(t)) {
    // No authorship recorded keeps the old behaviour (their words); "unknown" is theirs, not their words.
    return verdict((i.authorship ?? 'self') === 'self' ? 'own_words' : 'own_material');
  }
  if (OWN_WORDS_WHEN_SELF_TYPES.has(t)) return verdict(i.authorship === 'self' ? 'own_words' : 'own_material');

  if (OWN_MATERIAL_TYPES.has(t)) return verdict('own_material');

  // No rule for this type: not known to be theirs, so it is not treated as theirs.
  return verdict('third_party');
}

/** The trust class of a stored row, from its type, authorship and metadata. */
export function trustForRow(row: { content_type: string; authorship?: string | null; content?: string | null; metadata?: unknown }): TrustClass {
  const m = (row.metadata ?? {}) as { labels?: unknown; from?: unknown; role?: unknown };
  return classifyTrust({
    content_type: row.content_type,
    authorship: row.authorship,
    labels: Array.isArray(m.labels) ? (m.labels as unknown[]).filter((l): l is string => typeof l === 'string') : null,
    from: typeof m.from === 'string' ? m.from : null,
    text: row.content,
    role: typeof m.role === 'string' ? m.role : null,
  }).trustClass;
}

/**
 * Which claims about the person ("Self") each class may support. Own words may
 * support anything; the rest only what they can witness -- behaviour, never
 * inner life (felt, believes, values, wants, said_about_self, stated_goal...).
 * W1.3; judged by the W1 gate and tests/trust-enforcement.test.ts.
 */
export const SELF_PREDICATES_BY_CLASS: Record<Exclude<TrustClass, 'own_words'>, ReadonlySet<string>> = {
  record: new Set(['attended', 'scheduled', 'health_metric', 'consumed_or_followed', 'communicated_with', 'mentioned_person']),
  third_party: new Set(['communicated_with', 'scheduled', 'mentioned_person']),
  // Deliberately the same as third_party (change 19): re-filing a document as the person's own
  // changes what search may say, never which facts are written. Widening this is its own decision.
  own_material: new Set(['communicated_with', 'scheduled', 'mentioned_person']),
  automated: new Set(['consumed_or_followed']),
  reference: new Set(),
};

export function selfClaimAllowed(trustClass: TrustClass, predicate: string): boolean {
  return trustClass === 'own_words' || SELF_PREDICATES_BY_CLASS[trustClass].has(predicate);
}

/**
 * Said or typed to Retrospect itself: a journal entry, a voice note, a conversation, an onboarding answer.
 * This is narrower than `own_words` on purpose (F391, "Suggest, you confirm"; review of PR #176, flag 4).
 * Sent mail and a person's own Google Doc are their words, so they are `own_words` above, but they were
 * written to someone else, for something else, and reached us through a connector. A sentence in an email
 * is not the person telling Retrospect what they want. Only what is listed here may become an accepted
 * goal or be quoted back as "You said"; everything a connector brought in can at most SUGGEST a goal.
 * A new way of telling us is added here by name; a type not listed is never "told to us".
 */
const SAID_TO_RETRO_TYPES = new Set([
  'journal_entry', 'voice_journal', 'voice_recording', 'text_entry', 'video_entry',
  'conversation', 'onboarding_profile', 'onboarding_answer', 'note', 'manual_journal',
]);

type SourceRow = { content_type: string; authorship?: string | null; content?: string | null; metadata?: unknown };

/** True only for the person's own words, said or typed to Retrospect (never mail, documents, calendar or any record). */
export function saidToRetro(row: SourceRow): boolean {
  return SAID_TO_RETRO_TYPES.has(row.content_type) && trustForRow(row) === 'own_words';
}

/** Where a suggested goal came from, in the words the app shows beside it (F391: "a guess from your email"). */
export interface GuessSource { source: string; label: string }

const GUESS_LABELS: Record<string, string> = {
  gmail: 'a guess from your email',
  google_docs: 'a guess from your documents',
  document: 'a guess from your documents',
  file_upload: 'a guess from your documents',
  upload: 'a guess from your documents',
  resume: 'a guess from your documents',
  linkedin: 'a guess from your profile',
  calendar: 'a guess from your calendar',
  google_calendar: 'a guess from your calendar',
};

/** The source and label of a guess made from an item that was not said or typed to Retrospect. */
export function guessSource(contentType: string): GuessSource {
  return { source: contentType, label: GUESS_LABELS[contentType] ?? 'a guess from your connected data' };
}
