import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseURL, deleteFixtures, promoteToAdmin, request, signInFixture, signUpFixture, type Fixture } from './helpers';

describe('Private Import Batch preview', () => {
  let reader: Fixture;
  let other: Fixture;
  beforeAll(async () => {
    reader = await signUpFixture('preview');
    other = await signUpFixture('preview-other');
  });
  afterAll(() => deleteFixtures([reader, other]));

  function upload(csv: string, cookie = reader.cookie) {
    const body = new FormData();
    body.set('spreadsheet', new File([csv], 'library.csv', { type: 'text/csv' }));
    return fetch(baseURL + '/import', { method: 'POST', body, redirect: 'manual',
      headers: { Cookie: cookie, Origin: baseURL } });
  }

  async function stage(csv: string, cookie = reader.cookie) {
    const response = await upload(csv, cookie);
    expect(response.status).toBe(303);
    const path = response.headers.get('location')!;
    expect(path).toMatch(/^\/import\?batch=/);
    return { path, page: await (await request(path, { cookie })).text() };
  }

  async function privateRecords() {
    for (const endpoint of ['library-entries', 'reading-attempts']) {
      expect(await (await request('/api/' + endpoint, { cookie: reader.cookie })).json()).toEqual([]);
    }
  }

  it('stages a private CSV without creating Works, Library Entries or Reading Attempts', async () => {
    const name = 'Preview ' + crypto.randomUUID();
    const { path, page } = await stage('title,authors,format,holding,held_from,status,reading_date,seconds,start,end\r\n' +
      `"${name}, Vol. 1",A. Writer,print,owned,2023-05-01,currently_reading,2024-01-02,81,1,7`);
    for (const label of [name, 'Create Work', 'Create Edition', 'Create Library Entry', 'Owned', 'Currently Reading',
      'Reading Session', '81 seconds', 'Ready for review']) expect(page).toContain(label);
    expect((await request(path, { cookie: other.cookie })).status).toBe(404);
    expect((await request(path)).headers.get('location')).toBe('/login');
    expect(await (await request('/api/works?q=' + encodeURIComponent(name), { cookie: reader.cookie })).json())
      .toMatchObject({ works: [] });
    await privateRecords();
  });

  it('keeps errors in staging and rejects unreadable spreadsheets', async () => {
    const { page, path } = await stage('title,format,status,reading_date,seconds,start,end\n' +
      'Bad,print,currently_reading,2024-01-01,30,0,3\n' +
      'Also bad,ebook,currently_reading,2024-02-31,20,1,4\n' +
      'Listening,audiobook,currently_reading,2024-02-29,12,0,50\n' +
      ',,,2024-03-01,60,50,110');
    expect(page).toContain('Correct errors and upload again');
    expect(page).toContain('page 1');
    expect(page).toContain('Reading Date');
    expect(page).toContain('60 seconds');
    expect((await upload('title,format,format\nAmbiguous,print,ebook')).status).toBe(400);
    expect((await upload('title,format\n"Invalid,print')).status).toBe(400);
    const discard = (cookie: string) => request(path, { cookie, method: 'POST', form: new URLSearchParams({ action: 'discard' }) });
    expect((await discard(other.cookie)).status).toBe(404);
    expect((await discard(reader.cookie)).status).toBe(303);
    expect((await request(path, { cookie: reader.cookie })).status).toBe(404);
    await privateRecords();
  });

  async function create(path: string, body: unknown) {
    const result = await request('/api/' + path, { cookie: reader.cookie, method: 'POST', body });
    expect(result.status).toBe(201);
    return await result.json() as { id: string };
  }

  it('requires a choice for ambiguous Works even with one compatible Edition or a known omnibus', async () => {
    const title = 'Twins ' + crypto.randomUUID();
    const a = await create('works', { title });
    const b = await create('works', { title });
    for (const work of [a, b]) await create('works/' + work.id + '/contributions', { name: 'Same Author', role: 'author' });
    await create('editions', { workId: a.id, format: 'print', progressUnit: 'page' });
    const { page } = await stage('title,authors,format\n' + title + ',Same Author,print');
    expect(page).toContain('Choose a match');
    const otherWork = await create('works', { title: 'Separate Work' });
    const omnibus = await create('editions', {
      contents: [{ workId: a.id }, { workId: otherWork.id }], format: 'print', progressUnit: 'page',
    });
    await create('editions/' + omnibus.id + '/identifiers', { namespace: 'asin', value: 'OMNIBUS285' });
    const typed = await stage('title,format,asin\n' + title + ',print,OMNIBUS285');
    expect(typed.page).toContain('Choose a match');
    expect(typed.page).toContain(otherWork.id);
  });

  it('checks identifier conflicts across existing and new Editions without reserving rejected rows', async () => {
    for (const asin of ['FIRST285', 'SECOND285']) {
      const work = await create('works', { title: asin });
      const edition = await create('editions', { workId: work.id, format: 'print', progressUnit: 'page' });
      await create('editions/' + edition.id + '/identifiers', { namespace: 'asin', value: asin });
    }
    const csv = 'title,format,asin,isbn_13\nFIRST285,print,FIRST285,9780111220014\n';
    expect((await stage(csv + 'FIRST285,print,FIRST285,9780111220014')).page).toContain('Ready for review');
    for (const row of ['SECOND285,print,SECOND285', 'New ISBN,print,']) {
      expect((await stage(csv + row + ',978-0-111-22001-4')).page).toContain('Conflicting Edition Identifiers');
    }
    const { page } = await stage(csv + 'New copy,print,,9780111220014\nNew copy,print,,9780111220021');
    expect(page.match(/Validation error/g)).toHaveLength(1);
  });

  it('identifies the incorrect continuation row and normalizes Contributor spacing', async () => {
    const { page } = await stage('title,authors,format,status,reading_date,seconds\n' +
      'Example,,print,currently_reading,2024-01-01,20\n,,,,2024-01-02,20\n,,,,2024-02-30,20\n' +
      'Another,Some Writer|Some  Writer,ebook,,,');
    expect(page).toContain('Row 4');
    expect(page).toContain('same Contributor');
  });

  it('prioritises typed identifiers and blocks conflicting identifiers', async () => {
    const title = 'Typed ' + crypto.randomUUID();
    const work = await create('works', { title });
    const a = await create('editions', { workId: work.id, format: 'print', progressUnit: 'page', editionLength: 70 });
    const b = await create('editions', { workId: work.id, format: 'print', progressUnit: 'page' });
    await create('editions/' + a.id + '/identifiers', { namespace: 'isbn_13', value: '978-0-111-22000-7' });
    await create('editions/' + b.id + '/identifiers', { namespace: 'asin', value: 'Z285EXAMPLE' });
    const header = 'title,format,isbn_13,asin\n';
    const { page } = await stage(header + 'Other title,print,9780111220007,');
    expect(page).toContain('Exact Edition Identifier');
    expect(page).toContain(title);
    expect(page).toContain('/editions/' + a.id);
    expect(page).toContain('Warning');
    expect(page).not.toContain('Create Edition');
    expect((await stage(header + 'Other,print,9780111220007,z285example')).page).toContain('Conflicting Edition Identifiers');
    expect((await stage('title,format,isbn_13,status,reading_date,seconds,end\n' +
      'Other,print,9780111220007,currently_reading,2024-03-01,7,71')).page).toContain('Position exceeds');
    await privateRecords();
  });

  it('matches an exact title and Author, requires a real choice between Editions and saves it privately', async () => {
    const title = 'Choice ' + crypto.randomUUID();
    const work = await create('works', { title });
    await create('works/' + work.id + '/contributions', { name: 'Bee Author', role: 'author' });
    const first = await create('editions', { workId: work.id, format: 'ebook', progressUnit: 'page' });
    const csv = 'title,authors,format,asin\n' + title.toUpperCase() + ',bee  author,ebook,CHOICE285';
    const exact = await stage(csv);
    expect(exact.page).toContain('Exact title and Author');
    expect(exact.page).toContain('/editions/' + first.id);
    const second = await create('editions', { workId: work.id, format: 'ebook', progressUnit: 'page' });
    const { page, path } = await stage(csv);
    expect(page).toContain('Choose a match');
    expect(page).toContain(first.id);
    expect(page).toContain(second.id);
    expect(page).toContain('Create a new Work');
    const choose = (cookie: string, choice: string) => request(path, { method: 'POST', cookie,
      form: new URLSearchParams({ action: 'resolve', row: '2', choice, revision: '0' }) });
    const selection = work.id + '/' + second.id;
    expect((await choose(other.cookie, selection)).status).toBe(404);
    expect((await choose(reader.cookie, 'made-up')).status).toBe(400);
    expect((await choose(reader.cookie, selection)).status).toBe(303);
    const resolved = await (await request(path, { cookie: reader.cookie })).text();
    expect(resolved).toContain('Ready for review');
    expect(resolved).toContain('/editions/' + second.id);
    expect((await choose(reader.cookie, 'new')).status).toBe(409);
    await create('editions/' + first.id + '/identifiers', { namespace: 'asin', value: 'CHOICE285' });
    const changed = await (await request(path, { cookie: reader.cookie })).text();
    expect(changed).toContain('options have changed');
    expect(changed).not.toContain('Ready for review');
    expect(changed).not.toContain('Match Edition');
    expect(changed).toContain('Clear saved choice');
    expect((await request(path, { method: 'POST', cookie: reader.cookie,
      form: new URLSearchParams({ action: 'clear', row: '2', revision: '1' }) })).status).toBe(303);
    expect(await (await request(path, { cookie: reader.cookie })).text()).toContain('/editions/' + first.id);
    const repeated = title + ',Bee Author,print';
    expect((await stage('title,authors,format\n' + repeated + '\n,,\n' + repeated)).page).toContain('Repeated new Edition');
    await privateRecords();
  });

  it('offers a private template and never infers an Author from title alone', async () => {
    const template = await request('/import-template.csv', { cookie: reader.cookie });
    expect(template.headers.get('content-type')).toContain('text/csv');
    expect(await template.text()).toContain('title,authors,format,length,isbn_10,isbn_13');
    const title = 'Uncertain ' + crypto.randomUUID();
    const work = await create('works', { title });
    const { path, page } = await stage('title,format\n' + title + ',ebook');
    expect(page).toContain('Choose a match');
    expect(page).toContain(work.id);
    const form = new URLSearchParams({ action: 'resolve', row: '2', choice: 'new', revision: '0' });
    expect((await request(path, { method: 'POST', cookie: reader.cookie, form })).status).toBe(303);
    expect(await (await request(path, { cookie: reader.cookie })).text()).toContain('Create Work');
    const results = await request('/api/works?q=' + encodeURIComponent(title), { cookie: reader.cookie });
    expect((await results.json() as { works: unknown[] }).works).toHaveLength(1);
    await privateRecords();
  });

  it('allows an incompatible Reader choice to be corrected in the preview', async () => {
    const title = 'Correctable ' + crypto.randomUUID();
    const { id } = await create('works', { title });
    const add = (editionLength: number) => create('editions', { workId: id, format: 'print', progressUnit: 'page', editionLength });
    const short = await add(10);
    const long = await add(20);
    const { path } = await stage('title,format,status,reading_date,seconds,end\n' +
      title + ',print,currently_reading,2024-06-30,20,13');
    const choose = (edition: string, revision: string) => request(path, { method: 'POST', cookie: reader.cookie,
      form: new URLSearchParams({ action: 'resolve', row: '2', choice: id + '/' + edition, revision }) });
    expect((await choose(short.id, '0')).status).toBe(303);
    const page = async () => (await request(path, { cookie: reader.cookie })).text();
    expect(await page()).toContain('Position exceeds');
    expect((await choose(long.id, '1')).status).toBe(303);
    expect(await page()).toContain('Ready for review');
    await privateRecords();
  });

  it('resolves merged Contributor names before matching or planning duplicate credits', async () => {
    const admin = await signUpFixture('preview-admin');
    try {
      promoteToAdmin(admin);
      const cookie = await signInFixture(admin);
      const title = 'Aliases ' + crypto.randomUUID();
      const { id } = await create('works', { title });
      const first = 'A ' + crypto.randomUUID();
      const second = 'B ' + crypto.randomUUID();
      for (const name of [first, second]) await create('works/' + id + '/contributions', { name, role: 'author' });
      const work = await request('/api/works/' + id, { cookie });
      const { contributions } = await work.json() as { contributions: { contributor: { id: string; name: string } }[] };
      const find = (name: string) => contributions.find(c => c.contributor.name === name)!.contributor.id;
      const pair = { canonicalId: find(first), duplicateId: find(second) };
      const post = (body: object) => request('/api/admin/contributor-merges', { cookie, method: 'POST', body });
      const { token } = await (await post({ ...pair, action: 'preview' })).json() as { token: string };
      expect((await post({ ...pair, token, action: 'merge' })).status).toBe(200);
      const { page, path } = await stage('title,authors,format\n' + title + ',' + second + ',print\nNew,' + first + '|' + second + ',print');
      expect(page).toContain('Exact title and Author');
      expect(page).toContain('same Contributor');
      expect((await request(path, { cookie })).status).toBe(404);
    } finally {
      deleteFixtures([admin]);
    }
  });

  it('checks existing private relationships only for this Reader', async () => {
    const title = 'Private ' + crypto.randomUUID();
    const work = await create('works', { title });
    await create('works/' + work.id + '/contributions', { name: 'Dee Writer', role: 'author' });
    const edition = await create('editions', { workId: work.id, format: 'print', progressUnit: 'page' });
    const entry = await create('library-entries', { editionId: edition.id });
    await create('reading-attempts', { workId: work.id });
    const csv = 'title,authors,format,holding,held_from,status\n' + title + ',Dee Writer,print,owned,2025-01-01,not_started';
    const { page } = await stage(csv);
    expect(page).toContain('Another unfinished Reading Attempt');
    expect((await stage(csv.replace('not_started', ''))).page).toContain('Match Library Entry');
    const after = await request('/api/library-entries/' + entry.id, { cookie: reader.cookie });
    expect(await after.json()).toMatchObject({ holdingPeriods: [] });
    const another = await stage(csv, other.cookie);
    expect(another.page).toContain('Create Library Entry');
    expect(another.page).toContain('Ready for review');
  });
});
