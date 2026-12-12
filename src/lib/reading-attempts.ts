import { getReadingAttemptsForReader, getWorkById, insertReadingAttempt, type ReadingAttemptFilter } from './db';
import type { ReadingAttempt } from './schema';

export class ReadingAttemptError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

function resource({ id, workId, status, createdAt }: ReadingAttempt) {
  return { id, workId, status, createdAt: createdAt.toISOString() };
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
