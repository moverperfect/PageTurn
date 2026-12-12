import { CatalogValidationError, parseIsoDate, parseWholeNumber } from './catalog';
import { getAttemptSessions, getReadingAttemptsForReader, saveManualReading, type ManualReading } from './db';
import { ReadingAttemptError } from './reading-attempts';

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
  // No Reader time zone is stored. UTC+14 is the latest possible local date.
  const latestDate = new Date(Date.now() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (readingDate > latestDate) throw new CatalogValidationError('Reading Date cannot be in the future');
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

async function ownAttempt(readerId: string, attemptId: string, env: Env) {
  const [attempt] = await getReadingAttemptsForReader(readerId, env, { id: attemptId });
  if (!attempt) throw new ReadingAttemptError('Reading Attempt not found', 404);
  return attempt;
}

export async function readingHistory(readerId: string, attemptId: string, env: Env) {
  await ownAttempt(readerId, attemptId, env);
  return getAttemptSessions(readerId, attemptId, env);
}

export async function logManualReading(readerId: string, attemptId: string, body: unknown, env: Env) {
  const attempt = await ownAttempt(readerId, attemptId, env);
  if (attempt.status !== 'not_started' && attempt.status !== 'currently_reading') {
    throw new ReadingAttemptError('This Reading Attempt has ended', 409);
  }
  const input = parseReading(body);
  const saved = await saveManualReading(readerId, attemptId, input, env);
  if (!saved) {
    throw new CatalogValidationError('Choose a page-based Edition containing this Work. Check the Work’s page range and Edition Length, including the saved Content Start Position. You can’t change that starting page here.');
  }
  return saved;
}
