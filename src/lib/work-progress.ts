import { getReadingAttemptsForReader, setWorkProgress } from './db';
import { listReadingAttempts, ReadingAttemptError } from './reading-attempts';

export async function updateWorkProgress(readerId: string, attemptId: string, body: unknown, env: Env) {
  const [attempt] = await getReadingAttemptsForReader(readerId, env, { id: attemptId });
  if (!attempt) throw new ReadingAttemptError('Reading Attempt not found', 404);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ReadingAttemptError('Send a Work Progress decision', 400);
  }
  const { action, revision, workProgress } = body as Record<string, unknown>;
  const allowed = action === 'correct' ? ['action', 'revision', 'workProgress'] : ['action', 'revision'];
  if (Object.keys(body).some(key => !allowed.includes(key)) ||
      !Number.isSafeInteger(revision) || typeof action !== 'string' || !['correct', 'accept', 'keep'].includes(action)) {
    throw new ReadingAttemptError('Choose a valid Work Progress action and revision', 400);
  }
  const stale = new ReadingAttemptError('Work Progress changed. Reload before deciding.', 409);
  if (revision !== attempt.progressRevision) throw stale;
  let value = attempt.workProgress;
  if (action === 'correct') {
    if (typeof workProgress !== 'number' || !Number.isFinite(workProgress) || workProgress < 0 || workProgress > 100) {
      throw new ReadingAttemptError('Enter a percentage from 0 to 100', 400);
    }
    value = workProgress;
  } else {
    if (!attempt.progressReview) throw stale;
    if (action === 'accept') {
      if (attempt.suggestedProgress === null || attempt.suggestedProgress <= (value ?? -1)) {
        throw new ReadingAttemptError('Set Work Progress manually to lower it', 409);
      }
      value = attempt.suggestedProgress;
    }
  }
  if (!await setWorkProgress(attempt, value, env)) throw stale;
  const [updated] = await listReadingAttempts(readerId, env, { id: attemptId });
  return updated;
}
