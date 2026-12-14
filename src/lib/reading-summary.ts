import type { getEditionsForWork, RecordedReading } from './db';
import type { AttemptSummary } from './reading-attempts';

export interface SummaryInput {
  attempt: AttemptSummary;
  priorProgress: number | null;
  editions: Awaited<ReturnType<typeof getEditionsForWork>>;
  history: RecordedReading[];
}

const day = 86_400_000;
const displayValue = (value: number) => value < 0.1 ? 'less than 0.1' : Number(value.toFixed(1));

export function readingSummary({ attempt, editions, history, priorProgress }: SummaryInput) {
  const dates = new Map<number, number>();
  const sessions = Map.groupBy(history, row => row.editionId);
  let lastUncertain = -Infinity;
  const rates = [];
  for (const edition of editions) {
    const rows = sessions.get(edition.id);
    if (!rows) continue;
    let effort = 0;
    let measuredTime = 0;
    const pages = edition.progressUnit === 'page';
    const first = Math.max(rows[0].contentStartPosition, edition.workStart ?? 0);
    const last = edition.workEnd;
    for (const row of rows) {
      const { startPosition: start, endPosition: end, readingTimeSeconds: seconds } = row;
      const date = Date.parse(row.readingDate) / day;
      // Use the Work's own bounds for progress. Never count an unknown
      // Edition Length or an invalidated position towards a forecast.
      if (!edition.editionLength || Math.max(start ?? 0, end ?? 0, first) > (last ?? edition.editionLength)) {
        lastUncertain = Math.max(lastUncertain, date);
        continue;
      }
      const units = pages ? row.pagesRead
        : start === null || end === null ? null : Math.max(0, end - Math.max(start, row.contentStartPosition));
      if (units !== null && seconds > 0) {
        effort += units;
        measuredTime += seconds;
      }
      if (end === null) continue;
      if (last === null || (!pages && last === first)) {
        lastUncertain = Math.max(lastUncertain, date);
        continue;
      }
      const inclusive = pages ? 1 : 0;
      const percent = 100 * (end - first + inclusive) / (last - first + inclusive);
      if (percent > 0 && percent <= 100) dates.set(date, Math.max(dates.get(date) ?? 0, percent));
    }
    const speed = measuredTime > 0 ? effort * 3600 / measuredTime : 0;
    rates.push({
      edition, seconds: rows.reduce((sum, row) => sum + row.readingTimeSeconds, 0),
      speed: Number.isFinite(speed) && speed > 0 ? displayValue(speed) : null,
    });
  }

  // The server uses UTC without JavaScript. Provide the two adjacent
  // calendar dates too so the browser can select the Reader's local day.
  const today = Math.floor(Date.now() / day);
  const observations = [...dates].sort(([a], [b]) => a - b);
  function summaryOn(date: number) {
    let furthest = priorProgress ?? 0;
    let baseline: { date: number; percent: number } | undefined;
    for (const [when, percent] of observations) {
      if (when > date || percent <= furthest) continue;
      furthest = percent;
      if (when >= date - 29) baseline ??= { date: when, percent };
    }
    // Without a known prior floor, even the apparent change could be a reread.
    // An undated offset never supplies one of the two advancing dates.
    if (!baseline || priorProgress === null || baseline.percent === furthest) return {};
    const change = furthest - baseline.percent;
    const remaining = (100 - furthest) * (date - baseline.date) / change;
    const forecast = attempt.status === 'currently_reading' && !attempt.progressReview
      && lastUncertain < date - 29 && attempt.workProgress !== null
      && Math.abs(attempt.workProgress - furthest) < 1e-8
      && remaining > 0 && remaining <= Number.MAX_SAFE_INTEGER
      ? Math.max(1, Math.round(remaining)) : undefined;
    return { change, forecast };
  }
  const calendar = [summaryOn(today - 1), summaryOn(today), summaryOn(today + 1)];
  return { rates, today, calendar, seconds: history.reduce((sum, row) => sum + row.readingTimeSeconds, 0) };
}

export function progressText({ change, forecast }: { change?: number; forecast?: number }) {
  return {
    observed: change ? `Observed Work Progress change between advancing dates in the last 30 days · ${displayValue(change)} percentage points` : '',
    estimate: forecast ? `Estimated Finish · About ${forecast} ${forecast === 1 ? 'day' : 'days'} remaining at this pace, including days off.` : '',
  };
}
