import { CatalogValidationError, parseIsoDate, parseWholeNumber } from './catalog';
import { correctManualReading, getAttemptSessions, saveManualReading, type ManualReading } from './db';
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
  // The atomic Edition check enforces page 1 or elapsed second 0.
  const position = (value: unknown) => parseWholeNumber(value, 0, 'Use whole page numbers or elapsed seconds');
  const startPosition = position(input.startPosition);
  const endPosition = position(input.endPosition);
  if (startPosition !== null && endPosition !== null && startPosition > endPosition) {
    throw new CatalogValidationError('Session End Position cannot precede Session Start Position');
  }
  return { editionId, readingDate, readingTimeSeconds, startPosition, endPosition,
    contentStartPosition: position(input.contentStartPosition) };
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
    throw new CatalogValidationError('Choose an Edition containing this Work. Check its range, Edition Length and saved Content Start Position. Pages start at 1 and audiobook seconds at 0.');
  }
  return saved;
}

export async function changeManualReading(
  readerId: string, attemptId: string, sessionId: string, body: unknown, env: Env
) {
  const attempt = await ownAttempt(readerId, attemptId, env);
  const input = body === undefined ? null : parseReading(body);
  if (input && isTerminalAttempt(attempt)) {
    if (!attempt.startedOn || !attempt.endedOn || input.readingDate < attempt.startedOn || input.readingDate > attempt.endedOn) {
      throw new ReadingAttemptError('Outside this Attempt Interval. Create a new Reading Attempt for other activity.', 409);
    }
    if (attempt.finishingSessionId === sessionId && input.readingDate !== attempt.endedOn) {
      throw new ReadingAttemptError('Keep the Finishing Session on the finish date.', 409);
    }
  }
  const saved = await correctManualReading(readerId, attemptId, sessionId, input, env);
  if (saved === 'timed') {
    throw new ReadingAttemptError('Manual corrections cannot change a timed Reading Session.', 409);
  }
  if (saved === undefined) throw new ReadingAttemptError('Reading Session not found', 404);
  if (!saved) throw new CatalogValidationError('Keep the same Edition and Content Start Position. Check the position range.');
  return saved;
}
