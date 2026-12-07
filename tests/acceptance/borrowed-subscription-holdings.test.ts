import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface Holding {
  id: string;
  type: string;
  startedOn: string;
  endedOn: string | null;
  endReason: string | null;
}

describe('Borrowed and Subscription Access holdings', () => {
  let reader: Fixture;
  let otherReader: Fixture;
  const suffix = crypto.randomUUID();
  let workId: string;

  async function json<T>(response: Response, status = 200): Promise<T> {
    expect(response.status).toBe(status);
    return (await response.json()) as T;
  }

  function send(fixture: Fixture, method: string, pathname: string, body?: unknown) {
    return request(pathname, { method, cookie: fixture.cookie, body });
  }

  async function newEntry(fixture = reader): Promise<{ id: string }> {
    const edition = await json<{ id: string }>(
      await send(reader, 'POST', '/api/editions', { workId, format: 'ebook', progressUnit: 'page' }),
      201
    );
    return json(await send(fixture, 'POST', '/api/library-entries', { editionId: edition.id }), 201);
  }

  function hold(entryId: string, type: string, startedOn: string, fixture = reader) {
    return send(fixture, 'POST', `/api/library-entries/${entryId}/holding-periods`, { type, startedOn });
  }

  function end(holdingId: string, body: unknown, fixture = reader) {
    return send(fixture, 'PATCH', `/api/holding-periods/${holdingId}`, body);
  }

  async function page(entryId: string): Promise<string> {
    const response = await send(reader, 'GET', `/library/${entryId}`);
    expect(response.status).toBe(200);
    return response.text();
  }

  beforeAll(async () => {
    reader = await signUpFixture('access-reader');
    otherReader = await signUpFixture('access-other-reader');
    workId = (
      await json<{ id: string }>(await send(reader, 'POST', '/api/works', { title: `Lent ${suffix}` }), 201)
    ).id;
  });

  afterAll(() => {
    deleteFixtures([reader, otherReader]);
  });

  it('records Owned, Borrowed and Subscription Access holdings side by side', async () => {
    const entry = await newEntry();
    const owned = await json<Holding>(await hold(entry.id, 'owned', '2020-01-01'), 201);
    const borrowed = await json<Holding>(await hold(entry.id, 'borrowed', '2024-03-01'), 201);
    const subscription = await json<Holding>(await hold(entry.id, 'subscription_access', '2025-06-01'), 201);
    expect([owned.type, borrowed.type, subscription.type]).toEqual(['owned', 'borrowed', 'subscription_access']);
    expect(await page(entry.id)).toMatch(
      /data-field="holding-status"[^>]*>\s*Owned since 2020-01-01 · Borrowed since 2024-03-01 · Subscription Access since 2025-06-01\s*</
    );
    expect(await (await send(reader, 'GET', '/library')).text()).toContain(
      'Owned since 2020-01-01 · Borrowed since 2024-03-01 · Subscription Access since 2025-06-01'
    );
  });

  it('ends a loan as Returned and a subscription as Access Ended, leaving the rest', async () => {
    const entry = await newEntry();
    const owned = await json<Holding>(await hold(entry.id, 'owned', '2019-01-01'), 201);
    const borrowed = await json<Holding>(await hold(entry.id, 'borrowed', '2024-01-01'), 201);
    const subscription = await json<Holding>(await hold(entry.id, 'subscription_access', '2024-02-01'), 201);

    expect(await json(await end(borrowed.id, { endedOn: '2024-02-01', endReason: 'sold' }), 400)).toEqual({
      error: 'End reason must be returned, lost, destroyed, or other',
    });
    expect(await json(await end(subscription.id, { endedOn: '2024-03-01', endReason: 'returned' }), 400)).toEqual({
      error: 'End reason must be access_ended or other',
    });
    expect(await json(await end(owned.id, { endedOn: '2024-03-01', endReason: 'access_ended' }), 400)).toEqual({
      error: 'End reason must be sold, gifted, lost, destroyed, or other',
    });

    await json(await end(borrowed.id, { endedOn: '2024-02-01', endReason: 'returned' }));
    const detail = await page(entry.id);
    expect(detail).toMatch(/data-field="holding-status"[^>]*>\s*Owned since 2019-01-01 · Subscription Access since 2024-02-01\s*</);
    expect(detail).toMatch(/Borrowed<\/span>[\s\S]*?2024-01-01 – 2024-02-01[\s\S]*?Ended\s*\(Returned\)/);

    await json(await end(subscription.id, { endedOn: '2024-12-31', endReason: 'access_ended' }));
    await json(await end(owned.id, { endedOn: '2025-01-01', endReason: 'gifted' }));
    const entryAfter = await json<{ holdingPeriods: Holding[] }>(await send(reader, 'GET', `/api/library-entries/${entry.id}`));
    expect(entryAfter.holdingPeriods.map((holding) => [holding.type, holding.endReason]).sort()).toEqual([
      ['borrowed', 'returned'],
      ['owned', 'gifted'],
      ['subscription_access', 'access_ended'],
    ]);
    const ended = await page(entry.id);
    expect(ended).toMatch(/Subscription Access<\/span>[\s\S]*?Ended\s*\(Access Ended\)/);
    expect(ended).toMatch(/data-field="holding-status"[^>]*>\s*Removed on 2025-01-01 \(Gifted\)\s*</);
  });

  it('says a loan ended, never that it was Removed', async () => {
    const entry = await newEntry();
    const borrowed = await json<Holding>(await hold(entry.id, 'borrowed', '2023-05-05'), 201);
    await json(await end(borrowed.id, { endedOn: '2023-06-06', endReason: 'returned' }));
    const detail = await page(entry.id);
    expect(detail).toMatch(/data-field="holding-status"[^>]*>\s*Loan ended on 2023-06-06 \(Returned\)\s*</);
    expect(detail).not.toMatch(/Removed/);
  });

  it('records and ends holdings of each type from the entry page', async () => {
    const entry = await newEntry();
    const recorded = await request(`/library/${entry.id}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ intent: 'begin-holding', type: 'borrowed', startedOn: '2022-02-02' }),
    });
    expect(recorded.status).toBe(303);
    const [borrowed] = (await json<{ holdingPeriods: Holding[] }>(await send(reader, 'GET', `/api/library-entries/${entry.id}`))).holdingPeriods;
    expect(borrowed).toMatchObject({ type: 'borrowed', startedOn: '2022-02-02' });

    const form = await page(entry.id);
    const endForm = form.slice(form.indexOf(`value="${borrowed.id}"`), form.indexOf('</form>', form.indexOf(`value="${borrowed.id}"`)));
    expect(endForm).toContain('value="returned"');
    expect(endForm).not.toContain('value="sold"');
    expect(endForm).toContain('End this Holding');

    const ended = await request(`/library/${entry.id}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ intent: 'end-holding', holdingId: borrowed.id, endedOn: '2022-03-03', endReason: 'returned' }),
    });
    expect(ended.status).toBe(303);
    expect(await page(entry.id)).toContain('Loan ended on 2022-03-03 (Returned)');
  });

  it('records what a subscription cost from the entry page', async () => {
    const entry = await newEntry();
    const recorded = await request(`/library/${entry.id}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({
        intent: 'begin-holding',
        type: 'subscription_access',
        startedOn: '2023-04-04',
        amount: '8.99',
        currency: 'GBP',
      }),
    });
    expect(recorded.status).toBe(303);
    const [subscription] = (
      await json<{ holdingPeriods: (Holding & { acquisitionCost: unknown })[] }>(
        await send(reader, 'GET', `/api/library-entries/${entry.id}`)
      )
    ).holdingPeriods;
    expect(subscription).toMatchObject({
      type: 'subscription_access',
      acquisitionCost: { amount: '8.99', currency: 'GBP' },
    });
  });

  it('counts overlapping subscriptions and ends one from the entry page', async () => {
    const entry = await newEntry();
    await json(await hold(entry.id, 'subscription_access', '2025-01-01'), 201);
    const second = await request(`/library/${entry.id}`, {
      method: 'POST',
      cookie: reader.cookie,
      form: new URLSearchParams({ intent: 'begin-holding', type: 'subscription_access', startedOn: '2025-02-01' }),
    });
    expect(second.status).toBe(303);
    expect(await page(entry.id)).toMatch(
      /data-field="holding-status"[^>]*>\s*2 Subscription Access entitlements since 2025-01-01\s*</
    );
    const holdings = (await json<{ holdingPeriods: Holding[] }>(await send(reader, 'GET', `/api/library-entries/${entry.id}`))).holdingPeriods;
    for (const holding of holdings) {
      const ended = await request(`/library/${entry.id}`, {
        method: 'POST',
        cookie: reader.cookie,
        form: new URLSearchParams({ intent: 'end-holding', holdingId: holding.id, endedOn: '2025-03-01', endReason: 'access_ended' }),
      });
      expect(ended.status).toBe(303);
    }
    const detail = await page(entry.id);
    expect(detail).toMatch(/data-field="holding-status"[^>]*>\s*Subscription Access ended on 2025-03-01 \(Access Ended\)\s*</);
    expect(detail).not.toMatch(/Removed/);
  });

  it('keeps loans and subscriptions private', async () => {
    const entry = await newEntry();
    const borrowed = await json<Holding>(await hold(entry.id, 'borrowed', '2021-01-01'), 201);
    expect((await send(otherReader, 'GET', `/api/library-entries/${entry.id}`)).status).toBe(404);
    expect((await hold(entry.id, 'subscription_access', '2021-01-01', otherReader)).status).toBe(404);
    expect((await end(borrowed.id, { endedOn: '2021-02-01', endReason: 'returned' }, otherReader)).status).toBe(404);
    const unchanged = await json<{ holdingPeriods: Holding[] }>(await send(reader, 'GET', `/api/library-entries/${entry.id}`));
    expect(unchanged.holdingPeriods).toEqual([borrowed]);
  });
});
