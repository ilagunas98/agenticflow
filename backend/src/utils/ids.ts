import { customAlphabet } from 'nanoid';

const slugAlphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
const nanoSlug = customAlphabet(slugAlphabet, 8);

/**
 * Exactly the charset `slugify` can emit: lowercase alphanumerics joined by
 * single dashes, never leading or trailing. Deliberately tighter than
 * `[a-z0-9-]+` — `slugify` collapses dash runs and strips edge dashes, so
 * `--`, `-x` and `x-` are not reachable project ids and rejecting them is free.
 */
export const PROJECT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isSafeProjectId(id: string): boolean {
  return PROJECT_ID_RE.test(id);
}

export function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base.length > 0 ? base : nanoSlug();
}

export function shortId(): string {
  return nanoSlug();
}

export function loopDirName(loopNumber: number): string {
  return `loop-${String(loopNumber).padStart(4, '0')}`;
}

export function ideationFileName(seq: number, slug: string): string {
  return `${String(seq).padStart(4, '0')}-${slug}.md`;
}

export function suggestionFileName(seq: number, slug: string): string {
  return `${String(seq).padStart(4, '0')}-suggestion-${slug}.md`;
}

export function bugFileName(seq: number, slug: string): string {
  return `${String(seq).padStart(4, '0')}-bug-${slug}.md`;
}
