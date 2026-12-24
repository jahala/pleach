import { readFile } from 'node:fs/promises';

// The receipt version fence needs the real package version; read it from the
// package.json shipped beside this source. Unreadable → an honest dev marker.
export async function pleachVersion(): Promise<string> {
  try {
    const raw = await readFile(new URL('../../package.json', import.meta.url), 'utf8');
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' ? v : '0.0.0-dev';
  } catch {
    return '0.0.0-dev';
  }
}
