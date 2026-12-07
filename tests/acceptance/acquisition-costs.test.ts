import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleteFixtures,
  request,
  signUpFixture,
  type Fixture,
} from './helpers';

interface Holding {
  id: string;
  startedOn: string;
  endedOn: string | null;
  endReason: string | null;
  acquisitionCost: { amount: string; currency: string } | null;
}

interface Entry {
  id: string;
  edition: { id: string };
  holdingPeriods: Holding[];
}

interface Conversion {
  id: string;
  targetCurrency: string;
  total: string;
  lines: { currency: string; originalTotal: string; rate: string; valuationDate: string | null; converted: string }[];
}

describe('multiple copies, reacquisition and Acquisition Cost', () => {
  let reader: Fixture;
  let converter: Fixture;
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

  async function newEntry(fixture: Fixture): Promise<Entry> {
    const edition = await json<{ id: string }>(
      await send(reader, 'POST', '/api/editions', { workId, format: 'print', progressUnit: 'page' }),
      201
    );
    return json<Entry>(await send(fixture, 'POST', '/api/library-entries', { editionId: edition.id }), 201);
  }

  function own(fixture: Fixture, entryId: string, startedOn: string, cost?: unknown) {
    return send(fixture, 'POST', `/api/library-entries/${entryId}/holding-periods`, {
      type: 'owned',
      startedOn,
      acquisitionCost: cost,
    });
  }

  async function entry(fixture: Fixture, id: string): Promise<Entry> {
    return json<Entry>(await send(fixture, 'GET', `/api/library-entries/${id}`));
  }

  async function totals(fixture: Fixture) {
    return json<{ currency: string; total: string; holdings: number }[]>(
      await send(fixture, 'GET', '/api/library/costs')
    );
  }

  function convert(fixture: Fixture, body: unknown) {
    return send(fixture, 'POST', '/api/library/cost-conversions', body);
  }

  beforeAll(async () => {
    reader = await signUpFixture('costs-reader');
    converter = await signUpFixture('costs-converter');
    otherReader = await signUpFixture('costs-other-reader');
    workId = (
      await json<{ id: string }>(await send(reader, 'POST', '/api/works', { title: `Costed ${suffix}` }), 201)
    ).id;
  });

  afterAll(() => {
    deleteFixtures([reader, converter, otherReader]);
  });

  it('keeps overlapping copies with their own costs', async () => {
    const shelf = await newEntry(reader);
    const pound = await json<Holding>(await own(reader, shelf.id, '2024-01-01', { amount: '12.99', currency: 'GBP' }), 201);
    const dollar = await json<Holding>(await own(reader, shelf.id, '2024-01-01', { amount: '8', currency: 'usd' }), 201);
    expect(pound.id).not.toBe(dollar.id);
    expect(pound.acquisitionCost).toEqual({ amount: '12.99', currency: 'GBP' });
    expect(dollar.acquisitionCost).toEqual({ amount: '8.00', currency: 'USD' });

    await json(await send(reader, 'PATCH', `/api/holding-periods/${pound.id}`, { endedOn: '2024-06-01', endReason: 'sold' }));
    const after = (await entry(reader, shelf.id)).holdingPeriods;
    expect(after.find((holding) => holding.id === dollar.id)?.endedOn).toBeNull();
    expect(after.find((holding) => holding.id === pound.id)?.endedOn).toBe('2024-06-01');

    const html = await (await send(reader, 'GET', `/library/${shelf.id}`)).text();
    expect(html).toContain('£12.99');
    expect(html).toContain('US$8.00');
  });

  it('records a reacquisition as a new Holding, leaving the old one as it was', async () => {
    const shelf = await newEntry(reader);
    const first = await json<Holding>(await own(reader, shelf.id, '2010-03-03', { amount: '5.00', currency: 'GBP' }), 201);
    await json(await send(reader, 'PATCH', `/api/holding-periods/${first.id}`, { endedOn: '2015-05-05', endReason: 'gifted' }));
    const again = await json<Holding>(await own(reader, shelf.id, '2020-02-02', { amount: '7.50', currency: 'GBP' }), 201);

    const holdings = (await entry(reader, shelf.id)).holdingPeriods;
    expect(holdings).toHaveLength(2);
    expect(holdings.find((holding) => holding.id === first.id)).toEqual({
      ...first,
      endedOn: '2015-05-05',
      endReason: 'gifted',
    });
    expect(holdings.find((holding) => holding.id === again.id)?.endedOn).toBeNull();
    const library = await json<Entry[]>(await send(reader, 'GET', '/api/library-entries'));
    expect(library.filter((item) => item.edition.id === shelf.edition.id)).toHaveLength(1);
  });

  it('totals costs per currency, never across currencies', async () => {
    const tally = await signUpFixture('costs-tally');
    try {
      const a = await newEntry(tally);
      const b = await newEntry(tally);
      const ten = await json<Holding>(await own(tally, a.id, '2023-01-01', { amount: '0.10', currency: 'GBP' }), 201);
      await own(tally, b.id, '2023-01-01', { amount: '0.20', currency: 'GBP' });
      await own(tally, b.id, '2023-01-01', { amount: '8.00', currency: 'USD' });
      await own(tally, a.id, '2023-01-01');
      await send(tally, 'PATCH', `/api/holding-periods/${ten.id}`, { endedOn: '2023-02-01' });
      expect(await totals(tally)).toEqual([
        { currency: 'GBP', total: '0.30', holdings: 2 },
        { currency: 'USD', total: '8.00', holdings: 1 },
      ]);
      const library = await (await send(tally, 'GET', '/library')).text();
      expect(library).toMatch(/data-currency="GBP"[^>]*>\s*£0\.30 across 2\s*copies/);
      expect(library).toMatch(/data-currency="USD"[^>]*>\s*US\$8\.00 across 1\s*copy/);
      expect(await json<unknown[]>(await send(tally, 'GET', '/api/library/cost-conversions'))).toEqual([]);
    } finally {
      deleteFixtures([tally]);
    }
  });

  it('keeps each currency’s precision exactly and rejects incomplete costs', async () => {
    const shelf = await newEntry(reader);
    const rejected: [unknown, string][] = [
      [{ amount: '3.00' }, 'Acquisition Cost needs both an amount and a currency'],
      [{ currency: 'GBP' }, 'Acquisition Cost needs both an amount and a currency'],
      [{ amount: '3.00', currency: 'XYZ' }, 'Currency must be an ISO 4217 currency code such as GBP'],
      [{ amount: '-1', currency: 'GBP' }, 'Acquisition Cost must be a non-negative amount with at most 2 decimal places for GBP'],
      [{ amount: '100.50', currency: 'JPY' }, 'Acquisition Cost must be a non-negative amount with at most 0 decimal places for JPY'],
    ];
    for (const [cost, error] of rejected) {
      expect(await json(await own(reader, shelf.id, '2022-01-01', cost), 400)).toEqual({ error });
    }
    expect((await entry(reader, shelf.id)).holdingPeriods).toEqual([]);
    for (const cost of [
      { amount: '100', currency: 'JPY' },
      { amount: '1.234', currency: 'KWD' },
    ]) {
      const holding = await json<Holding>(await own(reader, shelf.id, '2022-01-01', cost), 201);
      expect(holding.acquisitionCost).toEqual(cost);
    }
  });

  it('converts totals only with the Reader’s own rates, and records them', async () => {
    expect(await json(await convert(converter, { targetCurrency: 'GBP', rates: [] }), 400)).toEqual({
      error: 'There are no Acquisition Costs to convert',
    });
    const shelf = await newEntry(converter);
    await own(converter, shelf.id, '2021-01-01', { amount: '10.00', currency: 'GBP' });
    await own(converter, shelf.id, '2021-01-01', { amount: '8.00', currency: 'USD' });
    await own(converter, shelf.id, '2021-01-01', { amount: '5.00', currency: 'EUR' });

    const missing = await convert(converter, {
      targetCurrency: 'GBP',
      rates: [{ currency: 'USD', rate: '0.75', valuationDate: '2026-12-01' }],
    });
    expect(await json(missing, 400)).toEqual({
      error: 'A rate to GBP with its valuation date is needed for EUR',
    });
    const usd = { currency: 'USD', rate: '0.75', valuationDate: '2026-12-01' };
    const eur = { currency: 'EUR', rate: '0.8', valuationDate: '2026-12-02' };
    for (const [rates, error] of [
      [[usd, eur, usd], 'Give one rate for USD'],
      [[usd, eur, { currency: 'JPY', rate: '0.005', valuationDate: '2026-12-01' }], 'No rate is needed for JPY'],
      [[usd, eur, { currency: 'GBP', rate: '1', valuationDate: '2026-12-01' }], 'No rate is needed for GBP'],
      [[usd, { ...eur, rate: '0' }], 'Rate for EUR must be a positive decimal number'],
      [[usd, { ...eur, valuationDate: '' }], 'Valuation date for EUR is required'],
    ] as const) {
      expect(await json(await convert(converter, { targetCurrency: 'GBP', rates }), 400)).toEqual({ error });
    }
    expect(await json<unknown[]>(await send(converter, 'GET', '/api/library/cost-conversions'))).toEqual([]);

    const conversion = await json<Conversion>(
      await convert(converter, { targetCurrency: 'GBP', rates: [usd, eur] }),
      201
    );
    expect(conversion).toMatchObject({
      targetCurrency: 'GBP',
      total: '20.00',
      lines: [
        { currency: 'EUR', originalTotal: '5.00', rate: '0.8', valuationDate: '2026-12-02', converted: '4.00' },
        { currency: 'GBP', originalTotal: '10.00', rate: '1', valuationDate: null, converted: '10.00' },
        { currency: 'USD', originalTotal: '8.00', rate: '0.75', valuationDate: '2026-12-01', converted: '6.00' },
      ],
    });

    // A later copy changes the totals, not the recorded conversion.
    await own(converter, shelf.id, '2022-01-01', { amount: '100.00', currency: 'USD' });
    const history = await json<Conversion[]>(await send(converter, 'GET', '/api/library/cost-conversions'));
    expect(history).toEqual([conversion]);
    expect((await totals(converter)).find((total) => total.currency === 'USD')?.total).toBe('108.00');
  });

  it('rounds conversions exactly and refuses amounts too large to keep', async () => {
    const exact = await signUpFixture('costs-exact');
    try {
      const shelf = await newEntry(exact);
      await json(await own(exact, shelf.id, '2020-01-01', { amount: '1.00', currency: 'GBP' }), 201);
      // 100 pence × 1.005 is exactly 100.5 cents: half rounds up, to US$1.01.
      const conversion = await json<Conversion>(
        await convert(exact, {
          targetCurrency: 'USD',
          rates: [{ currency: 'GBP', rate: '1.005', valuationDate: '2026-12-01' }],
        }),
        201
      );
      expect(conversion.lines).toMatchObject([{ currency: 'GBP', converted: '1.01' }]);
      expect(conversion.total).toBe('1.01');

      const tooLarge = await convert(exact, {
        targetCurrency: 'USD',
        rates: [{ currency: 'GBP', rate: '1000000000000000', valuationDate: '2026-12-01' }],
      });
      expect(await json(tooLarge, 400)).toEqual({ error: 'The converted amount is too large' });
      const hugeCost = await own(exact, shelf.id, '2020-01-01', { amount: '90071992547409.91', currency: 'GBP' });
      expect(await json(hugeCost, 400)).toEqual({ error: 'Acquisition Cost is too large' });
      // ISO 4217 gives the forint two decimal places.
      expect(
        (await json<Holding>(await own(exact, shelf.id, '2020-01-01', { amount: '100.50', currency: 'HUF' }), 201))
          .acquisitionCost
      ).toEqual({ amount: '100.50', currency: 'HUF' });
      expect((await request('/library/costs', { cookie: exact.cookie })).status).toBe(200);
    } finally {
      deleteFixtures([exact]);
    }
  });

  it('converts from the costs page', async () => {
    const noTarget = await request('/library/costs', {
      method: 'POST',
      cookie: converter.cookie,
      form: new URLSearchParams({}),
    });
    expect(await noTarget.text()).toMatch(/role="alert"[\s\S]*Target currency must be an ISO 4217 currency code/);

    const choose = await (await send(converter, 'GET', '/library/costs?target=USD')).text();
    expect(choose).toContain('name="rate-GBP"');
    expect(choose).toContain('name="rate-EUR"');
    expect(choose).not.toContain('name="rate-USD"');
    const posted = await request('/library/costs?target=USD', {
      method: 'POST',
      cookie: converter.cookie,
      form: new URLSearchParams({
        'rate-GBP': '1.25',
        'date-GBP': '2026-12-03',
        'rate-EUR': '1.1',
        'date-EUR': '2026-12-03',
      }),
    });
    expect(posted.status).toBe(303);
    const page = await (await send(converter, 'GET', '/library/costs')).text();
    expect(page).toContain('at 1.25 USD per GBP on 2026-12-03');
    const history = await json<Conversion[]>(await send(converter, 'GET', '/api/library/cost-conversions'));
    expect(history[0]).toMatchObject({ targetCurrency: 'USD', total: '126.00' });
  });

  it('keeps costs and conversions private', async () => {
    expect(await totals(otherReader)).toEqual([]);
    expect(await json<unknown[]>(await send(otherReader, 'GET', '/api/library/cost-conversions'))).toEqual([]);
    expect(await (await send(otherReader, 'GET', '/library/costs')).text()).not.toContain('126.00');
    for (const [method, pathname] of [
      ['GET', '/api/library/costs'],
      ['GET', '/api/library/cost-conversions'],
      ['POST', '/api/library/cost-conversions'],
    ]) {
      expect((await request(pathname, { method, body: method === 'POST' ? {} : undefined })).status).toBe(401);
    }
  });
});
