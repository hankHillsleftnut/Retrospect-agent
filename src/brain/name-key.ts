/**
 * The key a person's name is stored under as a `journal:name` alias (write-journal-facts.ts), and
 * matched by forget_entry step 2c (brain 160's journal_name_key, the same rule in SQL; review 6 L19).
 * JS `trim()` strips every Unicode whitespace character, not just spaces; the SQL helper lists the
 * same set. tests/name-key.test.ts checks the two agree on the awkward cases.
 */
export function journalNameKey(name: string): string {
  return name.trim().toLowerCase();
}
