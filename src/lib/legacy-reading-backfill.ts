import { v4 as uuid } from 'uuid';
import { parseIsoDate } from './catalog';
import { latestReadingDate } from './reading-attempts';
import { commitLegacyReading, getLegacyReadingQueue, type ReadingSource } from './db';
export { getReadingBackfillReport, recheckReadingBackfillReview, undoReadingBackfill } from './db';

function readingDay(raw: string) {
  // Sheets wrote ISO instants, the manual form and timer wrote calendar days.
  try {
    const date = parseIsoDate(raw.slice(0, 10), 'Reading Date');
    if (!date || raw === date) return date;
    if (!/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(raw)) return null;
    return Number.isFinite(Date.parse(raw)) ? date : null;
  } catch {
    return null;
  }
}

const review = (reason: string) => ({ status: 'review' as const, reason });
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

function reconcile(row: ReadingSource, collision: boolean) {
  const { owner, offset, sessions, length, unit, first, last, finished } = row;
  if (!owner || sessions.some(s => s.owner !== owner)) return review('Missing or incompatible Reader');
  if (!sessions.length && !offset && !finished) return { status: 'untouched' as const };
  if (!row.entry || !row.work || !row.edition) return review('Check catalog and Library links');
  if (!count(offset)) return review('Invalid starting offset');

  const history = [];
  const today = latestReadingDate();
  let position = offset;
  for (const s of sessions) {
    const date = readingDay(s.date);
    if (!date || date > today || !count(s.pages) || !count(s.seconds) || ![0, 1].includes(s.finished)) {
      return review('Invalid Reading Date, page count, time or completion flag');
    }
    position += s.pages;
    history.push({ id: uuid(), date, seconds: s.seconds, pages: unit === 'page' ? s.pages : null, finished: s.finished });
  }
  history.sort((a, b) => a.date.localeCompare(b.date));
  const flags = history.filter(s => s.finished);
  const end = history.at(-1)?.date;
  if (finished === 1 ? flags.length !== 1 || flags[0].date !== end : finished !== 0 || flags.length) {
    return review('Conflicting or undated completion');
  }
  if (!finished && collision) return review('Another unfinished Reading Attempt or active legacy book');
  if (position && unit !== 'page') return review('Pages cannot identify audiobook positions');
  if (position && row.omnibus && (first === null || last === null)) return review('Unknown Work boundaries');
  if (!count(position) || (length !== null && position > length) || (last !== null && position > last) ||
      (position && first !== null && position < first - 1)) return review('Progress outside Edition or Work');

  // N pages before tracking means through page N. No evidence that any of
  // those pages were front matter. Only the Reader can confirm added effort.
  const from = first ?? 1;
  const through = last !== null && first !== null ? last : length === null ? null : last ?? length;
  const percent = (n: number) => through !== null && through >= from && n >= from
    ? 100 * (n - from + 1) / (through - from + 1) : null;
  return {
    status: 'migrated' as const, history, progress: percent(offset),
    suggestion: position > offset ? percent(position) : null,
    start: finished ? history[0].date : null, end: finished ? end! : null,
    finishing: flags[0]?.id ?? null,
  };
}

export type ReadingDecision = ReturnType<typeof reconcile>;

export async function runReadingBackfill(limit: number, env: Env) {
  const outcomes = [];
  for (const item of await getLegacyReadingQueue(limit, env)) {
    const source: ReadingSource = JSON.parse(item.facts);
    const decision = item.moved ? review('Session already imported under another book') : reconcile(source, !!item.collision);
    if (await commitLegacyReading(item, source, decision, env)) {
      outcomes.push({ bookId: item.bookId, status: decision.status,
        reviewReason: decision.status === 'review' ? decision.reason : null });
    }
  }
  return outcomes;
}
