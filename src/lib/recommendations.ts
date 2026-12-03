import { CatalogValidationError, parseIsoDate } from './catalog';
import { getRecommendationsForReader, getWorkById, insertRecommendation } from './db';
import type { Recommendation } from './schema';

export class RecommendationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecommendationValidationError';
  }
}

export class RecommendationNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecommendationNotFoundError';
  }
}

export type RecommendationResource = Omit<Recommendation, 'userId' | 'createdAt'> & {
  createdAt: string;
};

function toRecommendationResource({
  userId: _owner,
  createdAt,
  ...recommendation
}: Recommendation): RecommendationResource {
  return { ...recommendation, createdAt: createdAt.toISOString() };
}

const SOURCE_MAX_LENGTH = 500;

/** True for text with nothing visible: whitespace, zero-width or control characters. */
function isBlank(text: string): boolean {
  return !text.replace(/[\s\p{Cc}\p{Cf}]/gu, '');
}

function parseSource(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new RecommendationValidationError('Source must be text or unknown');
  }
  if (isBlank(value)) {
    return null;
  }
  const source = value.trim().replace(/\s+/g, ' ');
  if (source.length > SOURCE_MAX_LENGTH) {
    throw new RecommendationValidationError(
      `Source must be at most ${SOURCE_MAX_LENGTH} characters`
    );
  }
  return source;
}

function parseDate(value: unknown): string | null {
  if (typeof value === 'string' && isBlank(value)) {
    return null;
  }
  try {
    return parseIsoDate(value, 'Recommendation date');
  } catch (error) {
    if (error instanceof CatalogValidationError) {
      throw new RecommendationValidationError(error.message);
    }
    throw error;
  }
}

/**
 * Records one inbound Recommendation of a Work for a Reader. It never creates
 * a Library Entry, Holding Period or Reading Attempt, and each call keeps a
 * separate Recommendation.
 */
export async function recordRecommendation(
  readerId: string,
  input: { workId?: unknown; source?: unknown; date?: unknown },
  env: Env
): Promise<RecommendationResource> {
  if (typeof input.workId !== 'string' || !input.workId.trim()) {
    throw new RecommendationValidationError('Work is required');
  }
  const source = parseSource(input.source);
  const date = parseDate(input.date);
  const work = await getWorkById(input.workId.trim(), env);
  if (!work) {
    throw new RecommendationNotFoundError('Work not found');
  }
  return toRecommendationResource(
    await insertRecommendation({ userId: readerId, workId: work.id, source, date }, env)
  );
}

/** A Reader's own Recommendations, newest first, optionally for one Work. */
export async function listRecommendations(
  readerId: string,
  env: Env,
  filter: { workId?: string } = {}
): Promise<RecommendationResource[]> {
  return (await getRecommendationsForReader(readerId, env, filter)).map(toRecommendationResource);
}

/** The Reader's own Recommendation, or null when it is missing or another Reader's. */
export async function findRecommendation(
  readerId: string,
  id: string,
  env: Env
): Promise<RecommendationResource | null> {
  const [recommendation] = await getRecommendationsForReader(readerId, env, { id });
  return recommendation ? toRecommendationResource(recommendation) : null;
}
