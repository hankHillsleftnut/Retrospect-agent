/**
 * Review 6 L19: the writer's journal-name key (src/brain/name-key.ts) and brain 160's SQL
 * journal_name_key must agree, or forget_entry step 2c misses a live mention and deletes a person.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, type PGlite } from './support/fresh-database';
import { journalNameKey } from '../src/brain/name-key';

let db: PGlite;
before(async () => { ({ db } = await freshDatabase()); });

const CASES = ['Priya', 'Priya\n', '\tPriya ', ' Priya\r\n', ' Priya ', 'Priya ', '﻿Priya', '　Priya ', 'PRIYA Raghunathan\v', 'Ana\f', 'Mary Jane', '  '];

test('the SQL key matches the writer\'s on every kind of surrounding whitespace', async () => {
  for (const c of CASES) {
    const sql = (await db.query<{ k: string }>(`SELECT journal_name_key($1) AS k`, [c])).rows[0]!.k;
    assert.equal(sql, journalNameKey(c), JSON.stringify(c));
  }
});
