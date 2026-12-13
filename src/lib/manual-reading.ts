import { CatalogValidationError, parseIsoDate, parseWholeNumber } from './catalog';
import { getAttemptSessions, saveManualReading, type ManualReading } from './db';
import { isTerminalAttempt, latestReadingDate, ownAttempt, ReadingAttemptError } from './reading-attempts';

const fields = ['editionId', 'readingDate', 'readingTimeSeconds', 'startPosition', 'endPosition', 'contentStartPosition'];

function parseReading(body: unknown): ManualReading {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
    throw new CatalogValidationError('Send only Reading Session fields');
  }
  const input = body as Record<string, unknown>;
  const editionId = typeof input.editionId === 'string' && input.editionId.trim();
  if (!editionId) throw new CatalogValidationError('Choose an Edition');
  const readingDate = parseIsoDate(input.readingDate, 'Reading Date');
  if (!readingDate) throw new CatalogValidationError('Reading Date is required');
  if (readingDate > latestReadingDate()) throw new CatalogValidationError('Reading Date cannot be in the future');
  const readingTimeSeconds = parseWholeNumber(input.readingTimeSeconds, 1, 'Enter positive whole seconds of Reading Time');
  if (!readingTimeSeconds) throw new CatalogValidationError('Reading Time is required');
  const page = (value: unknown) => parseWholeNumber(value, 1, 'Page positions must be positive whole numbers');
  const startPosition = page(input.startPosition);
  const endPosition = page(input.endPosition);
  if (startPosition !== null && endPosition !== null && startPosition > endPosition) {
    throw new CatalogValidationError('Session End Position cannot precede Session Start Position');
  }
  return { editionId, readingDate, readingTimeSeconds, startPosition, endPosition,
    contentStartPosition: page(input.contentStartPosition) };
}

export async function readingHistory(readerId: string, attemptId: string, env: Env) {
  await ownAttempt(readerId, attemptId, env);
  return getAttemptSessions(readerId, attemptId, env);
}

export async function logManualReading(readerId: string, attemptId: string, body: unknown, env: Env) {
  await ownAttempt(readerId, attemptId, env);
  const input = parseReading(body);
  const saved = await saveManualReading(readerId, attemptId, input, env);
  if (!saved) {
    const attempt = await ownAttempt(readerId, attemptId, env);
    if (isTerminalAttempt(attempt) &&
        (!attempt.startedOn || !attempt.endedOn || input.readingDate < attempt.startedOn || input.readingDate > attempt.endedOn)) {
      throw new ReadingAttemptError('Outside this Attempt Interval. Create a new Reading Attempt for other activity.', 409);
    }
    throw new CatalogValidationError('Choose a page-based Edition containing this Work. Check the Work’s page range and Edition Length, including the saved Content Start Position. You can’t change that starting page here.');
  }
  return saved;
}
