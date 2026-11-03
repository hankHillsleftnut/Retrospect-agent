/**
 * What Retro knows about you, as the portrait's slots, each line dated and
 * with its sources (BR.portrait-read).
 *
 * `buildPortrait` already assembles the seven slots from live facts and
 * patterns, but as parallel arrays (lines, sourceAssertionIds,
 * sourcePatternIds). This is a wrapper, not a change: it calls buildPortrait
 * unchanged and pairs lines[i] with its fact or pattern, so there is one rule
 * for what a line says, then attaches when it was said and what it rests on.
 *
 *  - fact item:    at = event_time ?? observed_at; sources = its
 *                  assertion_evidence rows (raw_content or source_item).
 *  - pattern item: at = last_seen_at; sources = the evidence of the facts it
 *                  rests on (behavior_pattern_facts).
 *  - at most 5 sources per item, newest first; an item with no evidence is
 *    returned with sources: [] (the door decides what to show), never dropped.
 *
 * No model call, no spend. Every query filters user_id (BEA.2). Retired,
 * superseded and rejected claims never appear: currentTruth filters
 * status = 'active', valid_to IS NULL; patterns status = 'live'; and a live
 * pattern's sources come only from its live, supporting facts.
 *
 * Evidence excerpts are the person's own words: the route is internal-secret
 * only, and nothing here logs them.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks, selectAll } from '../db/paged';
import { buildPortrait, PORTRAIT_SLOTS, type PortraitSlot } from './portrait';

export const MAX_SOURCES_PER_ITEM = 5;

export interface Source {
  kind: 'raw_content' | 'source_item';
  id: string;
  contentType: string | null;
  at: string;
  excerpt: string | null;
}

export interface PortraitItem {
  kind: 'fact' | 'pattern';
  id: string;
  /** Exactly the line buildPortrait renders. */
  text: string;
  /** fact: event_time ?? observed_at; pattern: last_seen_at. Null when unknown. */
  at: string | null;
  sources: Source[];
}

export interface PortraitSlotRead {
  slot: PortraitSlot;
  populated: boolean;
  items: PortraitItem[];
}

export interface PortraitRead {
  builtAt: string;
  slots: Record<PortraitSlot, PortraitSlotRead>;
  emptySlots: PortraitSlot[];
}

type Db = Pick<typeof supabase, 'from'>;

interface EvidenceRow {
  assertion_id: string;
  raw_content_id: string | null;
  source_item_id: string | null;
  excerpt: string | null;
  created_at: string;
}

export async function readPortrait(userId: string, db: Db = supabase): Promise<PortraitRead> {
  const portrait = await buildPortrait(userId);

  const factIds = new Set<string>();
  const patternIds = new Set<string>();
  for (const slot of PORTRAIT_SLOTS) {
    for (const id of portrait.blocks[slot].sourceAssertionIds) factIds.add(id);
    for (const id of portrait.blocks[slot].sourcePatternIds) patternIds.add(id);
  }

  // The facts each pattern rests on, so their evidence can be its sources.
  // Only supporting links: a counter_evidence or weakly_related fact is not a
  // source for the pattern. selectAll: a pattern can rest on more than 1,000 facts.
  const patternFacts = new Map<string, string[]>();
  for (const ids of chunks([...patternIds])) {
    let rows: Array<{ pattern_id: string; assertion_id: string }>;
    try {
      rows = await selectAll((from, to) => db.from(Tables.BEHAVIOR_PATTERN_FACTS)
        .select('pattern_id,assertion_id').eq('user_id', userId).eq('role', 'supports').in('pattern_id', ids)
        .order('pattern_id').order('assertion_id').range(from, to));
    } catch (e) {
      throw new Error(`readPortrait pattern facts: ${(e as Error).message}`);
    }
    for (const r of rows) {
      (patternFacts.get(r.pattern_id) ?? patternFacts.set(r.pattern_id, []).get(r.pattern_id)!).push(r.assertion_id);
      factIds.add(r.assertion_id);
    }
  }

  // When each fact was said, for `at`; and which facts are still live. Nothing
  // unlinks behavior_pattern_facts when a fact is retired ('not right') or
  // superseded, so a live pattern may still point at one: its evidence must not
  // come back as the pattern's sources.
  const factAt = new Map<string, string | null>();
  const liveFacts = new Set<string>();
  for (const ids of chunks([...factIds])) {
    const { data, error } = await db.from(Tables.ASSERTIONS)
      .select('id,event_time,observed_at,status,valid_to').eq('user_id', userId).in('id', ids);
    if (error) throw new Error(`readPortrait facts: ${error.message}`);
    for (const r of (data ?? []) as Array<{ id: string; event_time: string | null; observed_at: string | null; status: string; valid_to: string | null }>) {
      factAt.set(r.id, r.event_time ?? r.observed_at ?? null);
      if (r.status === 'active' && r.valid_to === null) liveFacts.add(r.id);
    }
  }
  for (const [patternId, ids] of patternFacts) patternFacts.set(patternId, ids.filter((id) => liveFacts.has(id)));

  // Evidence per fact, newest first; a pattern can rest on hundreds of facts, so
  // in chunks, and selectAll past PostgREST's 1,000-row cap (src/db/paged.ts).
  const evidenceByFact = new Map<string, EvidenceRow[]>();
  for (const ids of chunks([...factIds])) {
    let rows: EvidenceRow[];
    try {
      rows = await selectAll<EvidenceRow>((from, to) => db.from(Tables.ASSERTION_EVIDENCE)
        .select('assertion_id,raw_content_id,source_item_id,excerpt,created_at').eq('user_id', userId).in('assertion_id', ids)
        .order('created_at', { ascending: false }).order('id').range(from, to));
    } catch (e) {
      throw new Error(`readPortrait evidence: ${(e as Error).message}`);
    }
    for (const r of rows) {
      if (!r.raw_content_id && !r.source_item_id) continue;
      (evidenceByFact.get(r.assertion_id) ?? evidenceByFact.set(r.assertion_id, []).get(r.assertion_id)!).push(r);
    }
  }

  // The kind of entry each raw_content source is.
  const rawIds = new Set<string>();
  for (const rows of evidenceByFact.values()) for (const r of rows) if (r.raw_content_id) rawIds.add(r.raw_content_id);
  const contentType = new Map<string, string | null>();
  for (const ids of chunks([...rawIds])) {
    const { data, error } = await db.from(Tables.RAW_CONTENT).select('id,content_type').eq('user_id', userId).in('id', ids);
    if (error) throw new Error(`readPortrait entries: ${error.message}`);
    for (const r of (data ?? []) as Array<{ id: string; content_type: string | null }>) contentType.set(r.id, r.content_type ?? null);
  }

  const toSource = (r: EvidenceRow): Source => r.raw_content_id
    ? { kind: 'raw_content', id: r.raw_content_id, contentType: contentType.get(r.raw_content_id) ?? null, at: r.created_at, excerpt: r.excerpt ?? null }
    : { kind: 'source_item', id: r.source_item_id!, contentType: null, at: r.created_at, excerpt: r.excerpt ?? null };

  const sourcesOf = (ids: string[]): Source[] => {
    const rows: EvidenceRow[] = [];
    for (const id of ids) rows.push(...(evidenceByFact.get(id) ?? []));
    rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return rows.slice(0, MAX_SOURCES_PER_ITEM).map(toSource);
  };

  const slots = {} as Record<PortraitSlot, PortraitSlotRead>;
  for (const slot of PORTRAIT_SLOTS) {
    const block = portrait.blocks[slot];
    const items: PortraitItem[] = block.lines.map((text, i) => {
      const factId = block.sourceAssertionIds[i];
      if (factId) return { kind: 'fact', id: factId, text, at: factAt.get(factId) ?? null, sources: sourcesOf([factId]) };
      const patternId = block.sourcePatternIds[i]!;
      return { kind: 'pattern', id: patternId, text, at: null, sources: sourcesOf(patternFacts.get(patternId) ?? []) };
    });
    slots[slot] = { slot, populated: block.populated, items };
  }

  // Patterns: when last seen.
  if (patternIds.size) {
    const { data, error } = await db.from(Tables.BEHAVIOR_PATTERNS)
      .select('id,last_seen_at').eq('user_id', userId).in('id', [...patternIds]);
    if (error) throw new Error(`readPortrait patterns: ${error.message}`);
    const lastSeen = new Map(((data ?? []) as Array<{ id: string; last_seen_at: string | null }>).map((r) => [r.id, r.last_seen_at ?? null]));
    for (const slot of PORTRAIT_SLOTS) for (const item of slots[slot].items) if (item.kind === 'pattern') item.at = lastSeen.get(item.id) ?? null;
  }

  return { builtAt: portrait.builtAt, slots, emptySlots: portrait.emptySlots };
}
