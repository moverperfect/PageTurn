/**
 * The administrator API every legacy backfill stage shares: a report that
 * writes nothing, a small batch run, and returning rows in review to the queue.
 */
import {
  forbiddenResponse,
  getAuthenticatedUserId,
  isAdministrator,
  jsonResponse,
  unauthorizedResponse,
} from './api-auth';
import {
  getCatalogBackfillReport,
  recheckCatalogBackfillReview,
  runCatalogBackfill,
} from './legacy-backfill';
import { getGenderBackfillReport, runGenderBackfill } from './legacy-gender';
import {
  getLibraryBackfillReport,
  recheckLibraryBackfillReview,
  runLibraryBackfill,
} from './legacy-library-backfill';
import {
  getReadingBackfillReport,
  recheckReadingBackfillReview,
  runReadingBackfill,
  undoReadingBackfill,
} from './legacy-reading-backfill';

/** Rows per batch from the admin pages: small enough for D1's per-invocation query limit. */
export const BACKFILL_BATCH_SIZE = 5;

interface BackfillStage {
  report(env: Env, attentionOffset?: number): Promise<{ remaining: number }>;
  run(limit: number, env: Env): Promise<unknown[]>;
  recheck?(env: Env): Promise<number>;
  /** What a finished row is called in the stopped-batch message. */
  finished: string;
  /** The largest batch the API accepts. */
  maxLimit: number;
}

const STAGES = {
  reading: {
    report: getReadingBackfillReport,
    run: runReadingBackfill,
    recheck: recheckReadingBackfillReview,
    finished: 'processed',
    maxLimit: 5,
  },
  gender: {
    report: getGenderBackfillReport,
    run: runGenderBackfill,
    finished: 'reconciled',
    maxLimit: 25,
  },
  catalog: {
    report: getCatalogBackfillReport,
    run: runCatalogBackfill,
    recheck: recheckCatalogBackfillReview,
    finished: 'linked',
    maxLimit: 25,
  },
  library: {
    report: getLibraryBackfillReport,
    run: runLibraryBackfill,
    recheck: recheckLibraryBackfillReview,
    finished: 'migrated',
    // About six queries a row (two reads and a batch of up to four
    // statements), so five rows and the report stay within the Free plan's 50.
    maxLimit: 5,
  },
} satisfies Record<string, BackfillStage>;

export type BackfillStageName = keyof typeof STAGES;

/** What a stopped batch leaves behind, for the API and the admin pages. */
function stoppedMessage(stage: BackfillStage): string {
  return `The backfill batch stopped. Rows finished before the failure stay ${stage.finished}. Run again to resume.`;
}

async function undoReadingRow(bookId: unknown, token: unknown, env: Env) {
  if (typeof bookId !== 'string' || !bookId.trim()) {
    return { error: 'Enter a legacy book ID.', status: 400 };
  }
  if (typeof token !== 'string' || !token) return { error: 'Include the import’s undo token.', status: 400 };
  if (!(await undoReadingBackfill(bookId, token, env))) {
    return { error: 'No unchanged import is available for that legacy book ID.', status: 409 };
  }
  return null;
}

/** Undo one import only while the Reader’s resulting history is still intact. */
export async function backfillReadingUndo(request: Request, locals: App.Locals, env: Env): Promise<Response> {
  const stage = authorize(locals, 'reading');
  if (stage instanceof Response) return stage;
  const body: unknown = await request.json().catch(() => null);
  const bookId = body && typeof body === 'object' && 'bookId' in body ? body.bookId : null;
  const token = body && typeof body === 'object' && 'undoToken' in body ? body.undoToken : null;
  const failure = await undoReadingRow(bookId, token, env);
  return failure ? jsonResponse({ error: failure.error }, failure.status) : jsonResponse({ undone: true });
}

/**
 * Runs a batch, returns review rows to the queue or undoes one reading import.
 * Returns null when done, or a message to show.
 */
export async function runBackfillPageAction(
  name: BackfillStageName,
  request: Request,
  env: Env
): Promise<string | null> {
  const stage: BackfillStage = STAGES[name];
  const data = await request.formData();
  const intent = data.get('intent');
  try {
    if (name === 'reading' && intent === 'undo') {
      const failure = await undoReadingRow(data.get('bookId'), data.get('undoToken'), env);
      return failure?.error ?? null;
    }
    if (intent === 'recheck') {
      if (!stage.recheck) return 'This report already reflects all corrections.';
      await stage.recheck(env);
    } else if (intent === 'run' || name !== 'reading') {
      await stage.run(BACKFILL_BATCH_SIZE, env);
    } else {
      return 'Choose a reading backfill action.';
    }
    return null;
  } catch (error) {
    console.error(`Error running the ${name} backfill:`, error);
    if (intent === 'undo') return 'Undo could not be verified. Refresh the report before retrying.';
    return stoppedMessage(stage);
  }
}

/** The attention page an admin page shows: a whole number of at least 0, else the first. */
export function attentionOffsetFrom(url: URL): number {
  const requested = Number(url.searchParams.get('attentionOffset') ?? 0);
  return Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
}

/** The stage named in the URL, or the response refusing the request. */
function authorize(locals: App.Locals, name: string | undefined): BackfillStage | Response {
  if (!getAuthenticatedUserId(locals)) {
    return unauthorizedResponse();
  }
  if (!isAdministrator(locals)) {
    return forbiddenResponse();
  }
  return name && Object.hasOwn(STAGES, name)
    ? STAGES[name as BackfillStageName]
    : jsonResponse({ error: 'Backfill not found' }, 404);
}

/** The stage's report: a preview before any run, reconciliation after. */
export async function backfillReport(name: string | undefined, url: URL, locals: App.Locals, env: Env): Promise<Response> {
  const stage = authorize(locals, name);
  if (stage instanceof Response) {
    return stage;
  }
  const offset = Number(url.searchParams.get('attentionOffset') ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return jsonResponse({ error: 'attentionOffset must be a whole number of at least 0' }, 400);
  }
  return jsonResponse(await stage.report(env, offset));
}

/**
 * Runs the stage's next batch. Batches stay small so each request stays
 * within D1's per-invocation query limit; run repeatedly to finish.
 */
export async function backfillRun(
  name: string | undefined,
  request: Request,
  locals: App.Locals,
  env: Env
): Promise<Response> {
  const stage = authorize(locals, name);
  if (stage instanceof Response) {
    return stage;
  }
  // An empty body runs the default batch; anything else must be valid JSON.
  const text = await request.text();
  let body: unknown = null;
  try {
    body = text.trim() ? JSON.parse(text) : null;
  } catch {
    return jsonResponse({ error: 'Invalid backfill request' }, 400);
  }
  if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    return jsonResponse({ error: 'Invalid backfill request' }, 400);
  }
  const limit = (body as { limit?: unknown } | null)?.limit ?? BACKFILL_BATCH_SIZE;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > stage.maxLimit) {
    return jsonResponse({ error: `Limit must be a whole number from 1 to ${stage.maxLimit}` }, 400);
  }
  try {
    const outcomes = await stage.run(limit, env);
    return jsonResponse({ outcomes, report: await stage.report(env) });
  } catch (error) {
    console.error(`Error running the ${name} backfill:`, error);
    return jsonResponse({ error: stoppedMessage(stage) }, 500);
  }
}

/** Returns the stage's rows in review to the queue, after their causes are fixed. */
export async function backfillRecheck(name: string | undefined, locals: App.Locals, env: Env): Promise<Response> {
  const stage = authorize(locals, name);
  if (stage instanceof Response) {
    return stage;
  }
  if (!stage.recheck) return jsonResponse({ error: 'This report already reflects all corrections' }, 404);
  const requeued = await stage.recheck(env);
  return jsonResponse({ requeued, report: await stage.report(env) });
}
