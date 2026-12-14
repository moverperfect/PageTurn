import { expect } from 'vitest';
import { baseURL } from './helpers';

export function upload(csv: string, cookie: string) {
  const body = new FormData();
  body.set('spreadsheet', new File([csv], 'library.csv', { type: 'text/csv' }));
  return fetch(baseURL + '/import', { method: 'POST', body, redirect: 'manual',
    headers: { Cookie: cookie, Origin: baseURL } });
}

export async function stageCsv(csv: string, cookie: string) {
  const response = await upload(csv, cookie);
  expect(response.status).toBe(303);
  const path = response.headers.get('location')!;
  expect(path).toMatch(/^\/import\?batch=/);
  return path;
}
