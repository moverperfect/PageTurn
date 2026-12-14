import { expect, it } from 'vitest';
import { withoutScripts, deleteFixtures, request, signUpFixture } from './helpers';

it('logs audiobook Time Positions from the Work without showing pages or inventing a finish', async () => {
  const reader = await signUpFixture('listening-form');
  const { cookie } = reader;
  async function create(path: string, body: unknown) {
    const response = await request(path, { method: 'POST', cookie, body });
    expect(response.status, path).toBe(201);
    return await response.json() as { id: string };
  }
  try {
    const { id: workId } = await create('/api/works', { title: 'Heard in the dark' });
    const { id: editionId } = await create('/api/editions', { workId, format: 'audiobook', progressUnit: 'time_position' });
    const { id: attemptId } = await create('/api/reading-attempts', { workId });
    const path = '/works/' + workId;
    const staleUnit = new URLSearchParams({
      intent: 'manual-reading', attemptId, editionId, readingDate: '2025-02-01', positionUnit: 'page',
      minutes: '1', startPosition: '3', endPosition: '', contentStartPosition: '',
    });
    const submit = () => request(path, { cookie, method: 'POST', form: staleUnit });
    expect(await (await submit()).text()).toContain('different Progress Unit');
    staleUnit.set('startPosition', '');
    expect((await submit()).status).toBe(303);
    const logged = await request(path, {
      method: 'POST', cookie, form: new URLSearchParams({
        intent: 'manual-reading', attemptId, editionId, readingDate: '2025-02-01',
        minutes: '30', startPosition: '0', endPosition: '3600', contentStartPosition: '0',
      }),
    });
    expect(logged.status).toBe(303);
    const page = await (await request(path, { cookie })).text();
    expect(page).toContain('/reading-sessions/live?attemptId=' + attemptId);
    expect(page).toContain('00:30:00');
    expect(page).toContain('01:00:00');
    expect(withoutScripts(page)).not.toMatch(/Pages Read<\/dt>|Estimated Finish|Reading Speed|Reached the last page|\d+% confirmed/i);
  } finally {
    deleteFixtures([reader]);
  }
});
