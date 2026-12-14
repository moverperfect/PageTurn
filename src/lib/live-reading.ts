import { v4 as uuidv4 } from 'uuid';
import { cancelLiveCapture, completeLiveCapture, getLiveCapture, getLiveReadingChoices, putLiveCapture } from './db';
import { activeMilliseconds } from './live-time';
import type { LiveCapture, LiveSegment } from './schema';

export class LiveReadingError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 409) {
    super(message);
  }
}

async function startSegment(readerId: string, input: Record<string, unknown>, now: number, env: Env, prior: LiveSegment[] = []): Promise<LiveSegment> {
  const { attemptId, editionId: requested, timeZone } = input;
  if (typeof attemptId !== 'string' || !attemptId || typeof requested !== 'string' || !requested ||
      typeof timeZone !== 'string' || !timeZone) {
    throw new LiveReadingError('Choose a Reading Attempt, Edition and local time zone', 400);
  }
  let readingDate;
  try {
    readingDate = new Intl.DateTimeFormat('sv-SE', { timeZone }).format(now);
  } catch {
    throw new LiveReadingError('Unknown time zone', 400);
  }
  const [choice] = await getLiveReadingChoices(readerId, env, { attemptId, editionId: requested });
  if (!choice) throw new LiveReadingError('Reading Attempt or Edition unavailable', 404);
  const { editionId } = choice;
  const fixed = choice.contentStartPosition ??
    prior.find(s => s.attemptId === attemptId && s.editionId === editionId)?.contentStartPosition;
  if (choice.progressUnit === 'time_position') {
    if ('contentStartPosition' in input) {
      throw new LiveReadingError('Set audiobook Content Start Position with a manual Reading Session first', 400);
    }
    return { attemptId, editionId, readingDate, contentStartPosition: fixed ?? 0, startedAt: now, endedAt: null, pauses: [] };
  }
  const contentStartPosition = input.contentStartPosition ?? fixed ?? 1;
  if (typeof contentStartPosition !== 'number' || !Number.isSafeInteger(contentStartPosition) ||
      contentStartPosition < 1 || (choice.positionLimit !== null && contentStartPosition > choice.positionLimit) ||
      (fixed !== undefined && fixed !== contentStartPosition)) {
    throw new LiveReadingError('Use the original Content Start Position or a valid first page for a new Edition', 400);
  }
  return { attemptId, editionId, readingDate, contentStartPosition, startedAt: now, endedAt: null, pauses: [] };
}

// On Switch these positions describe the Work just read, while the
// request's attemptId and editionId identify the next Work.
async function recordPositions(readerId: string, segment: LiveSegment, input: Record<string, unknown>, env: Env) {
  if (input.startPosition == null && input.endPosition == null) return;
  const [choice] = await getLiveReadingChoices(readerId, env, segment);
  if (!choice) throw new LiveReadingError('Reading Attempt or Edition unavailable', 404);
  for (const field of ['startPosition', 'endPosition'] as const) {
    const value = input[field];
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < choice.positionMinimum ||
        (choice.positionLimit !== null && value > choice.positionLimit)) {
      throw new LiveReadingError('Use whole positions within the Work and Edition range.', 400);
    }
    segment[field] = value;
  }
  if (segment.startPosition !== undefined && segment.endPosition !== undefined && segment.startPosition > segment.endPosition) {
    throw new LiveReadingError('Session End Position cannot precede Session Start Position', 400);
  }
}

function closePause(capture: LiveCapture, current: LiveSegment, now: number) {
  if (capture.pausedAt === null) throw new LiveReadingError('This Live Reading Session is already running');
  current.pauses.push({ startedAt: capture.pausedAt, endedAt: now });
  capture.pausedAt = null;
}

function stale(): never {
  throw new LiveReadingError('The Live Reading Session changed. Check the current capture and try again.');
}

async function failedUpdate(readerId: string, id: string, version: number, env: Env): Promise<never> {
  const current = await getLiveCapture(readerId, env);
  if (current?.id !== id || current.version !== version) stale();
  throw new LiveReadingError('Check the Reading Attempt, Edition and position range. Your capture is still available. Retry after correction or cancel to discard it.');
}

export async function updateLiveReading(readerId: string, body: unknown, env: Env) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LiveReadingError('Invalid request', 400);
  const input = body as Record<string, unknown>;
  const { action, id, version } = input;
  const fields = ['action'];
  if (action !== 'start') {
    if (typeof id !== 'string' || !id || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new LiveReadingError('Supply the current capture ID and version', 400);
    }
    fields.push('id', 'version');
  }
  if (action === 'start' || action === 'switch') fields.push('attemptId', 'editionId', 'timeZone', 'contentStartPosition');
  if (action === 'switch' || action === 'complete') fields.push('startPosition', 'endPosition');
  if (action === 'complete') fields.push('omitPositions');
  if (Object.keys(input).some(key => !fields.includes(key))) throw new LiveReadingError('Unexpected Live Reading Session fields', 400);

  const now = Date.now();
  if (action === 'start') {
    const capture: LiveCapture = { id: uuidv4(), version: 1, pausedAt: null, segments: [await startSegment(readerId, input, now, env)] };
    if (await putLiveCapture(readerId, capture, env)) return capture;
    if (await getLiveCapture(readerId, env)) throw new LiveReadingError('A Live Reading Session is already active');
    throw new LiveReadingError('Reading Attempt or Edition unavailable', 404);
  }

  const capture = await getLiveCapture(readerId, env);
  if (!capture || id !== capture.id || version !== capture.version) stale();
  if (action === 'cancel') {
    if (!await cancelLiveCapture(readerId, capture, env)) stale();
    return null;
  }

  const current = capture.segments.at(-1)!;
  const lastInstant = capture.pausedAt ?? current.pauses.at(-1)?.endedAt ?? current.startedAt;
  if (now < lastInstant) throw new LiveReadingError('Clock changed. Try again shortly.');
  if (action === 'pause') {
    if (capture.pausedAt !== null) throw new LiveReadingError('This Live Reading Session is already paused');
    capture.pausedAt = now;
  } else if (action === 'resume') {
    closePause(capture, current, now);
  } else if (action === 'switch' || action === 'complete') {
    if (action === 'switch' && capture.pausedAt !== null) throw new LiveReadingError('Resume before switching Works');
    if (capture.pausedAt !== null) closePause(capture, current, now);
    if (activeMilliseconds(current, now) < 1000) throw new LiveReadingError('Record at least one active second per Work');
    await recordPositions(readerId, current, input, env);
    current.endedAt = now;
    if (action === 'complete') {
      // A corrected Edition range can invalidate a closed segment. Keep its
      // timing and drop positions only for entries the Reader selected.
      if ('omitPositions' in input) {
        if (!Array.isArray(input.omitPositions) || input.omitPositions.some(index =>
          !Number.isSafeInteger(index) || index < 0 || index >= capture.segments.length - 1)) {
          throw new LiveReadingError('Select earlier entries to save without positions', 400);
        }
        for (const index of input.omitPositions) {
          delete capture.segments[index].startPosition;
          delete capture.segments[index].endPosition;
        }
      }
      if (!await completeLiveCapture(readerId, capture, env)) return failedUpdate(readerId, id, version, env);
      return null;
    }
    const next = await startSegment(readerId, input, now, env, capture.segments);
    if (next.attemptId === current.attemptId) throw new LiveReadingError('Choose a different Work');
    capture.segments.push(next);
  } else {
    throw new LiveReadingError('Unknown Live Reading Session action', 400);
  }

  capture.version++;
  if (await putLiveCapture(readerId, capture, env, action === 'switch')) return capture;
  return failedUpdate(readerId, id, version, env);
}
