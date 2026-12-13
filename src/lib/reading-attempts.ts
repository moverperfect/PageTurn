import { parseIsoDate } from './catalog';
import { getLiveCapture, getReadingAttemptsForReader, getWorkById, insertReadingAttempt, recordAttemptOutcome, type ReadingAttemptFilter } from './db';
import type { ReadingAttempt } from './schema';

export class ReadingAttemptError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

export function isTerminalAttempt({ status }: Pick<ReadingAttempt, 'status'>) {
  return status === 'finished' || status === 'abandoned';
}

export type AttemptSummary = ReturnType<typeof resource>;

function resource(attempt: ReadingAttempt & { priorPage?: number | null }) {
  const { id, workId, status, createdAt, startedOn, endedOn, finishingSessionId,
    workProgress, progressReview, suggestedProgress, progressRevision } = attempt;
  const summary = { id, workId, status, ...(attempt.priorPage ? { priorPage: attempt.priorPage } : {}), workProgress, progressReview, suggestedProgress, progressRevision, createdAt: createdAt.toISOString() };
  return { ...summary, ...(endedOn ? { startedOn, endedOn, finishingSessionId } : {}) };
}

export async function createReadingAttempt(readerId: string, workId: unknown, env: Env) {
  if (typeof workId !== 'string' || !workId.trim()) {
    throw new ReadingAttemptError('Work is required', 400);
  }
  const work = await getWorkById(workId.trim(), env);
  if (!work) throw new ReadingAttemptError('Work not found', 404);

  const attempt = await insertReadingAttempt(readerId, work.id, env);
  if (!attempt) throw new ReadingAttemptError('You already have an unfinished Reading Attempt for this Work', 409);
  return resource(attempt);
}

export async function listReadingAttempts(readerId: string, env: Env, filter: ReadingAttemptFilter) {
  const attempts = await getReadingAttemptsForReader(readerId, env, filter);
  return attempts.map(resource);
}

export async function ownAttempt(readerId: string, attemptId: string, env: Env) {
  const [attempt] = await getReadingAttemptsForReader(readerId, env, { id: attemptId });
  if (!attempt) throw new ReadingAttemptError('Reading Attempt not found', 404);
  return attempt;
}

// No Reader time zone is stored. UTC+14 is the latest possible local date.
export function latestReadingDate() {
  return new Date(Date.now() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export async function endReadingAttempt(readerId: string, id: string, body: unknown, env: Env) {
  const attempt = await ownAttempt(readerId, id, env);
  if (isTerminalAttempt(attempt)) {
    throw new ReadingAttemptError('This Reading Attempt has already ended', 409);
  }
  const fields = ['status', 'startedOn', 'endedOn', 'finishingSessionId'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
    throw new ReadingAttemptError('Invalid Reading Attempt outcome', 400);
  }
  const input = body as Record<string, unknown>;
  const status = input.status;
  if (status !== 'finished' && status !== 'abandoned') throw new ReadingAttemptError('Choose Finished or Abandoned', 400);
  const startedOn = parseIsoDate(input.startedOn, 'Start date');
  const endedOn = parseIsoDate(input.endedOn, 'End date');
  if (!endedOn || endedOn > latestReadingDate() || (startedOn && startedOn > endedOn)) {
    throw new ReadingAttemptError('Enter an end date from the start date through today', 400);
  }
  const finishingSessionId = input.finishingSessionId === '' ? null : input.finishingSessionId ?? null;
  if (finishingSessionId !== null && (status !== 'finished' || typeof finishingSessionId !== 'string')) {
    throw new ReadingAttemptError('Only Finished can have a Finishing Session', 400);
  }
  const saved = await recordAttemptOutcome(readerId, id, { status, startedOn, endedOn, finishingSessionId }, env);
  if (saved) return resource({ ...saved, priorPage: attempt.priorPage });
  const current = await ownAttempt(readerId, id, env);
  if (isTerminalAttempt(current)) {
    throw new ReadingAttemptError('This Reading Attempt has already ended', 409);
  }
  const capture = await getLiveCapture(readerId, env);
  if (capture?.segments.some(segment => segment.attemptId === id)) {
    throw new ReadingAttemptError('Complete or cancel your Live Reading Session before ending this Reading Attempt.', 409);
  }
  throw new ReadingAttemptError('Include every Reading Session within the dates. Without activity, enter both dates. A Finishing Session must be on the finish date.', 400);
}

export const ATTEMPT_LABELS = {
  not_started: 'Not Started',
  currently_reading: 'Currently Reading',
  finished: 'Finished',
  abandoned: 'Abandoned',
};
