import matter from 'gray-matter';

export function writeFrontmatterDoc(frontmatter: Record<string, unknown>, body: string): string {
  return matter.stringify(body, frontmatter);
}

export function readFrontmatterDoc<T = Record<string, unknown>>(
  raw: string,
): { data: T; content: string } {
  const parsed = matter(raw);
  return { data: parsed.data as T, content: parsed.content.trim() };
}
