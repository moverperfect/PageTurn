import { expect } from 'vitest';
import { baseURL, request } from './helpers';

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

export async function importToken(path: string, cookie: string) {
  const page = await request(path, { cookie });
  expect(page.status).toBe(200);
  const token = (await page.text()).match(/name="token"\s+value="([^"]+)"/)?.[1];
  expect(token).toBeTruthy();
  return token!;
}

export function commitCsv(path: string, token: string, cookie: string) {
  return request(path, { method: 'POST', cookie, form: new URLSearchParams({ action: 'commit', token }) });
}
