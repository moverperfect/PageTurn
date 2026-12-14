import { mergeToken } from './catalog-merge';
import { parse } from 'csv-parse/sync';
import { CatalogValidationError, FORMAT_PROGRESS_UNIT, POSITION_MINIMUM, parseFormat,
  parseContributorName, parseIdentifierValue, parseIsoDate, parseWholeNumber } from './catalog';
import { foldSearchText, importCandidates, canonicalAuthorKeys, type ImportBatch } from './db';
import { isTerminalAttempt, latestReadingDate } from './reading-attempts';
import { ATTEMPT_STATUSES, HOLDING_TYPES, IDENTIFIER_NAMESPACES } from './schema';

const sessionFields = ['reading_date', 'seconds', 'start', 'end'];
export const columns = ['title', 'authors', 'format', 'length', ...IDENTIFIER_NAMESPACES,
  'holding', 'held_from', 'held_until', 'status', 'started_on', 'ended_on', 'content_start', ...sessionFields];

export async function readSpreadsheet(file: FormDataEntryValue | null) {
  if (!(file instanceof File) || !file.size || file.size > 128 * 1024) {
    throw new CatalogValidationError('Choose a UTF-8 CSV file up to 128 KiB.');
  }
  let records: string[][];
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (text.includes('\0')) throw new Error('Invalid text');
    records = parse(text, { skip_empty_lines: true, trim: true });
  } catch {
    throw new CatalogValidationError('Check the CSV encoding, quotes and number of fields in each row.');
  }
  const headers = records.shift()?.map(value => value.trim().toLowerCase()) ?? [];
  if (!headers.includes('title') || !headers.includes('format') || headers.some(h => !columns.includes(h))
    || new Set(headers).size !== headers.length) {
    throw new CatalogValidationError('Use the template columns once each, including title and format.');
  }
  if (!records.length || records.length > 100) throw new CatalogValidationError('Upload 1 to 100 data rows.');
  const rows = records.map(row => Object.fromEntries(headers.map((h, i) => [h, row[i].trim()]).filter(([, v]) => v)));
  if (!rows.some(row => Object.keys(row).length)) throw new CatalogValidationError('Include at least one data row.');
  return rows;
}

type Cells = ImportBatch['rows'][number];

function requireValue<T>(value: T, message: string): NonNullable<T> {
  if (!value) throw new CatalogValidationError(message);
  return value;
}

type SourceRow = { number: number; cells: Cells };

function parseItem(row: Cells, sessionRows: SourceRow[]) {
  const title = requireValue(row.title, 'Work title is required');
  const names = row.authors?.split('|') ?? [];
  if (names.some(name => !name.trim())) throw new CatalogValidationError('Separate distinct Author names with |');
  const authors = names.map(parseContributorName);
  const format = parseFormat(row.format?.toLowerCase());
  const progressUnit = FORMAT_PROGRESS_UNIT[format];
  const minimum = POSITION_MINIMUM[progressUnit];
  const editionLength = parseWholeNumber(row.length, 1, 'Edition Length must be positive');
  const identifiers = IDENTIFIER_NAMESPACES.filter(key => row[key]).map(namespace =>
    ({ namespace, ...parseIdentifierValue(namespace, row[namespace]) }));

  let holding = null;
  if (row.holding || row.held_from || row.held_until) {
    const type = requireValue(HOLDING_TYPES.find(key => key === row.holding?.toLowerCase()), 'Choose a Holding type');
    const startedOn = requireValue(parseIsoDate(row.held_from, 'Holding start'), 'Holding start is required');
    const endedOn = parseIsoDate(row.held_until, 'Holding end');
    if (endedOn && endedOn < startedOn) throw new CatalogValidationError('Holding ends before it starts');
    holding = { type, startedOn, endedOn };
  }

  const position = (value: string) => parseWholeNumber(value, minimum,
    'Use whole positions starting at page 1 or elapsed second 0');
  const sessions = sessionRows.map(({ cells, number }) => {
    try {
      const readingDate = requireValue(parseIsoDate(cells.reading_date, 'Reading Date'), 'Reading Date is required');
      if (readingDate > latestReadingDate()) throw new CatalogValidationError('Reading Date cannot be in the future');
      const readingTimeSeconds = requireValue(parseWholeNumber(cells.seconds, 1, 'Use positive whole seconds'), 'Reading Time is required');
      const startPosition = position(cells.start);
      const endPosition = position(cells.end);
      if (startPosition !== null && endPosition !== null && endPosition < startPosition) {
        throw new CatalogValidationError('Session End Position precedes Session Start Position');
      }
      return { readingDate, readingTimeSeconds, startPosition, endPosition };
    } catch (cause) {
      if (!(cause instanceof CatalogValidationError)) throw cause;
      throw new CatalogValidationError(`Row ${number} · ${cause.message}`);
    }
  });

  let attempt = null;
  if (row.status || row.started_on || row.ended_on || row.content_start || sessions.length) {
    const status = requireValue(ATTEMPT_STATUSES.find(key => key === row.status?.toLowerCase()), 'Choose a Reading Attempt status');
    const startedOn = parseIsoDate(row.started_on, 'Attempt start');
    const endedOn = parseIsoDate(row.ended_on, 'Attempt end');
    if (isTerminalAttempt({ status })) {
      if (!startedOn || !endedOn || endedOn < startedOn || endedOn > latestReadingDate()
        || sessions.some(s => s.readingDate < startedOn || s.readingDate > endedOn)) {
        throw new CatalogValidationError('Supply an Attempt Interval covering all Sessions through today');
      }
    } else if (startedOn || endedOn || (status === 'currently_reading') !== Boolean(sessions.length)) {
      throw new CatalogValidationError('Leave unfinished dates blank. Use Currently Reading with Sessions or Not Started without them.');
    }
    if (row.content_start && !sessions.length) throw new CatalogValidationError('Content Start Position requires a Session');
    const contentStartPosition = position(row.content_start) ?? minimum;
    if (editionLength && (contentStartPosition > editionLength ||
      sessions.some(s => (s.endPosition ?? s.startPosition ?? 0) > editionLength))) {
      throw new CatalogValidationError('Position exceeds Edition Length');
    }
    attempt = { status, startedOn, endedOn, contentStartPosition, sessions };
  }
  return { title, authors, format, progressUnit, editionLength, identifiers, holding, attempt };
}

function parseRows(batch: ImportBatch) {
  // Session-only continuation rows belong to the immediately preceding Attempt.
  const groups: { number: number; row: Cells; sessions: SourceRow[] }[] = [];
  batch.rows.forEach((row, index) => {
    const fields = Object.keys(row);
    if (!fields.length) return;
    const source = { number: index + 2, cells: row };
    if (groups.length && fields.every(key => sessionFields.includes(key))) {
      groups.at(-1)!.sessions.push(source);
    } else {
      groups.push({ number: index + 2, row, sessions: sessionFields.some(key => row[key]) ? [source] : [] });
    }
  });
  return groups.map(({ number, row, sessions }) => {
    try {
      return { number, item: parseItem(row, sessions) };
    } catch (error) {
      if (!(error instanceof CatalogValidationError)) throw error;
      return { number, error: error.message };
    }
  });
}

export type Candidate = Awaited<ReturnType<typeof importCandidates>>['candidates'][number];
type Item = ReturnType<typeof parseItem>;
type Option = { key: string; work?: Candidate; edition?: Candidate };
type Match = { label: string; options: Option[]; selected?: Option; warnings: string[] };

function match(item: Item, candidates: Candidate[], authorKeys: string[], choice?: string): Match {
  const titleMatches = (c: Candidate) => foldSearchText(c.title) === foldSearchText(item.title);
  if (new Set(authorKeys).size !== authorKeys.length) {
    throw new CatalogValidationError('Two Author names refer to the same Contributor');
  }
  const authorsMatch = (c: Candidate) => authorKeys.length > 0 &&
    JSON.stringify(c.authors.map(foldSearchText).sort()) === JSON.stringify(authorKeys);
  const typed = candidates.filter(c => c.identifiers.some(([ns, key]) =>
    item.identifiers.some(i => i.namespace === ns && i.valueNormalized === key)));
  const compatible = (c: Candidate) => c.format === item.format &&
    !(item.editionLength && c.editionLength && item.editionLength !== c.editionLength) &&
    item.identifiers.every(i => !c.identifiers.some(([ns]) => ns === i.namespace) ||
      c.identifiers.some(([ns, value]) => ns === i.namespace && value === i.valueNormalized));
  const warnings: string[] = [];
  const create = { key: 'new' };
  const useWork = (work: Candidate) => ({ key: work.workId, work });
  const useBoth = (edition: Candidate) => ({ key: edition.workId + '/' + edition.editionId, work: edition, edition });
  function choose(options: Option[]): Match {
    return { label: 'Reader choice', options, selected: options.find(option => option.key === choice), warnings };
  }
  if (typed.length) {
    if (new Set(typed.map(c => c.editionId)).size > 1) throw new CatalogValidationError('Conflicting Edition Identifiers');
    if (!compatible(typed[0])) throw new CatalogValidationError('Check the identified Edition’s format, length and identifiers');
    const exact = typed.filter(c => titleMatches(c) && (authorsMatch(c) || (typed.length === 1 && !item.authors.length)));
    if (typed.length > 1 && exact.length !== 1) return choose(typed.map(useBoth));
    const found = exact[0] ?? typed[0];
    if (!exact.length) warnings.push('The identified Edition has different Work details. Catalog metadata will stay unchanged.');
    return { label: 'Exact Edition Identifier', selected: useBoth(found), options: [], warnings };
  }

  const titles = candidates.filter(titleMatches);
  if (!titles.length) return { label: 'New', selected: create, options: [], warnings };
  const works = [...new Map(titles.map(c => [c.workId, c])).values()];
  const exact = titles.filter(c => authorsMatch(c) && compatible(c));
  const known = works.filter(authorsMatch);
  if (known.length === 1 && exact.length <= 1) {
    const selected = exact.length ? useBoth(exact[0]) : useWork(known[0]);
    return { label: 'Exact title and Author', selected, options: [], warnings };
  }
  return choose([...titles.filter(compatible).map(useBoth), ...works.map(useWork), create]);
}

function checkSelection(item: Item, selected: Option, open: Set<string>, warnings: string[]) {
  const { work, edition } = selected;
  if (edition && item.editionLength && !edition.editionLength) {
    warnings.push('The selected Edition has unknown length. Its length will stay unchanged.');
  }
  if (edition && item.identifiers.some(i => !edition.identifiers.some(([ns, value]) =>
    ns === i.namespace && value === i.valueNormalized))) {
    warnings.push('New identifiers will not be assigned to an existing Edition.');
  }
  const attempt = item.attempt;
  if (!attempt) return;
  if (edition && attempt.sessions.length) {
    const lower = edition.lowerBound ?? 0;
    const upper = Math.min(edition.upperBound ?? Infinity, edition.editionLength ?? Infinity);
    if (attempt.contentStartPosition > upper || attempt.sessions.some(s =>
      (s.startPosition ?? s.endPosition ?? lower) < lower || (s.endPosition ?? s.startPosition ?? 0) > upper)) {
      throw new CatalogValidationError('Position exceeds the selected Work range or Edition Length');
    }
  }
  if (work && !attempt.endedOn) {
    if (work.unfinished || open.has(work.workId)) {
      throw new CatalogValidationError('Another unfinished Reading Attempt exists for this Work');
    }
  }
}

export async function previewBatch(batch: ImportBatch, env: Env) {
  const rows = parseRows(batch);
  const items = rows.flatMap(row => row.item ?? []);
  const keys = [...new Set(items.flatMap(item => item.authors.map(foldSearchText)))];
  const { authorKeys, revision: aliasesRevision } = await canonicalAuthorKeys(keys, env);
  const aliases = new Map(keys.map((name, index) => [name, authorKeys[index]]));
  const snapshot = await importCandidates(batch.userId, items.map(i => foldSearchText(i.title)),
    items.flatMap(item => item.identifiers.map(i => [i.namespace, i.valueNormalized])), env);

  const open = new Set<string>();
  const plannedWorks = new Set<string>();
  const plannedEditions = new Set<string>();
  const identifierOwners = new Map<string, string>();
  const plannedEntries = new Set<string>();
  const preview = rows.map(row => {
    const { item, number } = row;
    let result: Match | undefined;
    let error = row.error;
    let reuseEntry = false;
    try {
      if (item) {
        const choice = batch.choices[number];
        const names = item.authors.map(name => aliases.get(foldSearchText(name))!).sort();
        result = match(item, snapshot.candidates, names, choice);
        if (choice && result.selected?.key !== choice) {
          result.selected = undefined;
          throw new CatalogValidationError(result.options.length
            ? 'The options have changed. Choose a match again.'
            : 'The options have changed. Clear the saved choice to review the current match.');
        }
        if (result.selected) {
          checkSelection(item, result.selected, open, result.warnings);
          const { work, edition } = result.selected;
          const workKey = JSON.stringify([foldSearchText(item.title), names]);
          const ids = item.identifiers.map(i => JSON.stringify([i.namespace, i.valueNormalized]));
          const editionKey = JSON.stringify([work?.workId, item.format, item.editionLength, ids]);
          if (!work && plannedWorks.has(workKey)) {
            throw new CatalogValidationError('Stage one row per new Work. Use continuation rows for more Sessions on this Attempt. Import separate Attempts or Holdings in a later batch.');
          }
          if (work && !edition && plannedEditions.has(editionKey)) {
            throw new CatalogValidationError('Repeated new Edition. Use continuation rows for more Sessions on this Attempt. Import separate Attempts or Holdings in a later batch.');
          }
          if (ids.some(id => identifierOwners.has(id) && identifierOwners.get(id) !== edition?.editionId)) {
            throw new CatalogValidationError('Conflicting Edition Identifiers across rows');
          }

          // A rejected row must never reserve identifiers or activity for later rows.
          for (const id of ids) identifierOwners.set(id, edition?.editionId ?? 'new');
          if (!work) plannedWorks.add(workKey);
          else {
            if (item.attempt && !item.attempt.endedOn) open.add(work.workId);
            if (!edition) plannedEditions.add(editionKey);
          }
          if (edition?.editionId && !edition.libraryEntry) {
            reuseEntry = plannedEntries.has(edition.editionId);
            plannedEntries.add(edition.editionId);
          }
        }
      }
    } catch (cause) {
      if (!(cause instanceof CatalogValidationError)) throw cause;
      error = cause.message;
    }
    return { number, item, error, result, reuseEntry };
  });
  const valid = preview.length > 0 && preview.every(row => !row.error && row.result?.selected);
  const token = valid ? await mergeToken(JSON.stringify([batch.id, batch.revision, authorKeys, preview])) : null;
  return { preview, token, snapshot, aliasesRevision, aliases };
}
