/* Kryeit Spectrum — Base URL & Subpath Resolution
   Derives BASE_URL and BASE_PATH from import.meta.url so the app works identically
   whether mounted at `/` or under a subpath such as `/preview/`. */

export const BASE_URL = new URL('./', import.meta.url).href;
export const BASE_PATH = new URL(BASE_URL).pathname;

export function appUrl(rel = '') {
  const clean = String(rel || '').replace(/^\/+/, '');
  return new URL(clean, BASE_URL).href;
}
