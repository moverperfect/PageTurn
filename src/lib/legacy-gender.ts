import { applyLegacyGender, legacyGenderEvidence, LEGACY_ATTENTION_PAGE_SIZE } from './db';
import { splitLegacyAuthors } from './legacy-backfill';
import type { Contributor, Gender } from './schema';

const LEGACY_GENDER = new Map<string, Gender>([
  ['M', 'man'], ['F', 'woman'], ['Other', 'another_identity'], ['Unknown', 'unknown'],
]);

interface Evidence extends Pick<Contributor, 'id' | 'name' | 'gender' | 'genderProvenance'> {
  aliases: string[];
  explicit: Set<Gender>;
  attentionReasons: Set<string>;
}

/**
 * A combined credit's one value never identifies any individual. Look for
 * independent evidence for that Contributor on other, singly credited rows.
 * Every preview and batch reconciles all evidence before choosing any writes,
 * so two conflicting rows cannot land in separate batches and last-write-win.
 */
async function reconcile(env: Env) {
  const authors = new Map<string, Evidence>();
  for (const row of await legacyGenderEvidence(env)) {
    const { id, name, gender, genderProvenance } = row;
    if (genderProvenance !== 'legacy' && (genderProvenance !== null || gender !== 'unknown')) continue;
    const author: Evidence = authors.get(id) ?? {
      id, name, gender, genderProvenance, aliases: JSON.parse(row.aliases), explicit: new Set(), attentionReasons: new Set(),
    };
    authors.set(id, author);
    if (!row.author || row.warnings === null) continue;
    const names = splitLegacyAuthors(row.author);
    // Compare aliases without collapsing the original names. A combined credit stays ambiguous.
    if (!names.some(({ nameSearch }) => nameSearch === row.nameSearch || author.aliases.includes(nameSearch))) continue;
    const warnings: string[] = JSON.parse(row.warnings);
    const value = LEGACY_GENDER.get(row.authorSex ?? '');
    if (!value) {
      author.attentionReasons.add(row.authorSex?.trim() ? 'Unrecognised Author Sex' : 'Missing Author Sex');
    } else if (names.length !== 1 || warnings.some(code =>
      ['author_has_comma', 'identifier_author_mismatch', 'identifier_title_mismatch'].includes(code)
    )) {
      author.attentionReasons.add('No individual evidence');
    } else {
      author.explicit.add(value);
    }
  }

  const changes: Parameters<typeof applyLegacyGender>[0][] = [];
  const attention = [];
  for (const { id, name, gender, genderProvenance, aliases, explicit, attentionReasons } of authors.values()) {
    // Unknown supplies no counterevidence to a known classification.
    const known = [...explicit].filter(value => value !== 'unknown');
    const nextGender: Gender = known.length === 1 ? known[0] : 'unknown';
    if (known.length > 1) {
      attention.push({ id, name, reason: 'Conflicting classifications' });
    } else if (!known.length && attentionReasons.size) {
      attention.push({ id, name, reason: [...attentionReasons].join(', ') });
    }
    const nextProvenance = explicit.size > 0 ? 'legacy' : null;
    if (gender !== nextGender || genderProvenance !== nextProvenance) {
      changes.push({ id, aliasCount: aliases.length, gender, genderProvenance, nextGender, nextProvenance });
    }
  }
  return { changes, attention };
}

export async function getGenderBackfillReport(env: Env, attentionOffset = 0) {
  const { changes, attention } = await reconcile(env);
  return {
    remaining: changes.length,
    attentionTotal: attention.length,
    attentionOffset,
    attention: attention.slice(attentionOffset, attentionOffset + LEGACY_ATTENTION_PAGE_SIZE),
  };
}

export async function runGenderBackfill(limit: number, env: Env) {
  const { changes } = await reconcile(env);
  const outcomes = [];
  for (const change of changes.slice(0, limit)) {
    const outcome = await applyLegacyGender(change, env);
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}
