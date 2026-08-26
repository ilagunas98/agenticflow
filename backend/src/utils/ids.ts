import { customAlphabet } from 'nanoid';

const slugAlphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
const nanoSlug = customAlphabet(slugAlphabet, 8);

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
