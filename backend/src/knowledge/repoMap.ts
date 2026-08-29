import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { currentSha, hasCommits, isCleanReadOnly, listTrackedFiles } from '../git/gitClient.js';
import * as paths from '../projects/paths.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../utils/markdown.js';
import { logger } from '../utils/logger.js';

/**
 * The project's maintained orientation map.
 *
 * The problem it solves: every stage is a cold SDK session in the same `code/`
 * tree, so each one re-derives the same picture of the codebase with Glob/Grep/
 * Read sweeps — and because every turn resends the whole conversation, that
 * exploration is re-billed on each subsequent turn. A map that is already in the
 * prompt costs its own tokens once instead.
 *
 * Everything here is deliberately Claude-free. `ensureRepoMap` must be safe to
 * call inline while assembling a stage's prompt, so it can never block on a
 * model call and can never throw: the worst case is the mechanical skeleton,
 * which is derived from `git ls-files` and is always available.
 */

export interface RepoMapMeta {
  /** HEAD when the map was built. */
  generatedAtSha: string;
  /** Whether the tree had uncommitted work at that point. */
  dirty: boolean;
  generatedAt: string;
  /** False for the mechanical skeleton, true once Claude has summarised it. */
  generated: boolean;
}

export interface RepoMap {
  meta: RepoMapMeta;
  markdown: string;
}

export interface RepoFingerprint {
  sha: string;
  dirty: boolean;
}

/**
 * HEAD plus a dirty flag — not the sha alone. An Implementation stage leaves its
 * work *uncommitted* (`diffSince` diffs the working tree), so a sha-only marker
 * would report a map built before that stage as still fresh.
 */
export async function repoFingerprint(projectId: string): Promise<RepoFingerprint | undefined> {
  const cwd = paths.codeDir(projectId);
  try {
    if (!(await hasCommits(cwd))) return undefined;
    // Read-only: this runs speculatively in the background, and must never take
    // index.lock away from a foreground git write on the same repo.
    return { sha: await currentSha(cwd), dirty: !(await isCleanReadOnly(cwd)) };
  } catch {
    return undefined;
  }
}

export async function readRepoMap(projectId: string): Promise<RepoMap | undefined> {
  try {
    const raw = await fs.readFile(paths.repoMapPath(projectId), 'utf8');
    const { data, content } = readFrontmatterDoc<Partial<RepoMapMeta>>(raw);
    return {
      meta: {
        generatedAtSha: data.generatedAtSha ?? '',
        dirty: data.dirty ?? false,
        generatedAt: data.generatedAt ?? '',
        generated: data.generated ?? false,
      },
      markdown: content,
    };
  } catch {
    return undefined;
  }
}

export async function writeRepoMap(
  projectId: string,
  markdown: string,
  meta: Omit<RepoMapMeta, 'generatedAt'>,
): Promise<void> {
  const body = markdown.slice(0, config.repoMapMaxChars);
  await fs.mkdir(paths.knowledgeDir(projectId), { recursive: true });
  await fs.writeFile(
    paths.repoMapPath(projectId),
    writeFrontmatterDoc({ ...meta, generatedAt: new Date().toISOString() }, body),
    'utf8',
  );
}

/**
 * True when `code/` has moved on from what the stored map describes. A map built
 * over a dirty tree is always stale — the uncommitted work it saw may since have
 * been reset away or committed differently.
 */
export async function isRepoMapStale(projectId: string): Promise<boolean> {
  const [existing, fingerprint] = await Promise.all([
    readRepoMap(projectId),
    repoFingerprint(projectId),
  ]);
  if (!existing) return true;
  if (!fingerprint) return false; // Empty repo: nothing to map, don't churn.
  if (existing.meta.dirty || fingerprint.dirty) return true;
  return existing.meta.generatedAtSha !== fingerprint.sha;
}

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.rb',
  '.java', '.kt', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php', '.swift',
  '.scala', '.sh', '.sql', '.vue', '.svelte',
]);

const MANIFESTS = [
  'package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'Makefile',
  'requirements.txt', 'Gemfile', 'pom.xml', 'build.gradle', 'composer.json',
];

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

async function describePackageJson(cwd: string): Promise<string | undefined> {
  const raw = await readIfExists(path.join(cwd, 'package.json'));
  if (!raw) return undefined;
  try {
    const pkg = JSON.parse(raw) as {
      name?: string; workspaces?: string[]; scripts?: Record<string, string>;
    };
    const lines: string[] = [];
    if (pkg.name) lines.push(`- name: \`${pkg.name}\``);
    if (pkg.workspaces?.length) lines.push(`- workspaces: ${pkg.workspaces.map((w) => `\`${w}\``).join(', ')}`);
    const scripts = Object.keys(pkg.scripts ?? {});
    if (scripts.length) lines.push(`- scripts: ${scripts.map((s) => `\`${s}\``).join(', ')}`);
    return lines.length ? lines.join('\n') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The always-available map: structure only, no interpretation, no model call.
 *
 * Also serves as the *seed* for the Claude-generated version — handing the
 * generator this skeleton is what stops the cheap call from doing the very
 * tree-sweep the map exists to prevent.
 */
export async function buildMechanicalRepoMap(projectId: string): Promise<string> {
  const cwd = paths.codeDir(projectId);
  let files: string[] = [];
  try {
    files = await listTrackedFiles(cwd);
  } catch {
    return '# Repository map\n\nThe project has no readable git working tree yet.';
  }

  if (files.length === 0) {
    return '# Repository map\n\nThe repository is empty — no tracked files yet.';
  }

  const sections: string[] = ['# Repository map'];

  // Top-level layout with file counts — the single most orienting fact.
  const topLevel = new Map<string, number>();
  for (const f of files) {
    const head = f.includes('/') ? `${f.split('/')[0]}/` : '(root)';
    topLevel.set(head, (topLevel.get(head) ?? 0) + 1);
  }
  const layout = [...topLevel.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([dir, count]) => `- \`${dir}\` — ${count} file${count === 1 ? '' : 's'}`)
    .join('\n');
  sections.push(`## Layout (${files.length} tracked files)\n\n${layout}`);

  const manifests = MANIFESTS.filter((m) => files.includes(m));
  if (manifests.length) {
    const pkg = await describePackageJson(cwd);
    sections.push(
      `## Manifests\n\n${manifests.map((m) => `- \`${m}\``).join('\n')}${pkg ? `\n\n${pkg}` : ''}`,
    );
  }

  const agents = files
    .filter((f) => f.startsWith('.claude/agents/') && f.endsWith('.md'))
    .map((f) => path.basename(f, '.md'));
  if (agents.length) {
    sections.push(`## Promoted subagents\n\n${agents.map((a) => `- \`${a}\``).join('\n')}`);
  }

  // Largest source files, as a cheap proxy for "where the substance lives".
  const sourceFiles = files.filter((f) => SOURCE_EXTENSIONS.has(path.extname(f)));
  const sized = await Promise.all(
    sourceFiles.map(async (f) => {
      try {
        return { file: f, size: (await fs.stat(path.join(cwd, f))).size };
      } catch {
        return { file: f, size: 0 };
      }
    }),
  );
  const largest = sized.sort((a, b) => b.size - a.size).slice(0, 15);
  if (largest.length) {
    sections.push(
      `## Largest source files\n\n${largest
        .map((s) => `- \`${s.file}\` (${(s.size / 1024).toFixed(1)} KB)`)
        .join('\n')}`,
    );
  }

  const listed = files.slice(0, config.repoMapMaxFiles);
  const omitted = files.length - listed.length;
  sections.push(
    `## Tracked files\n\n${listed.map((f) => `- \`${f}\``).join('\n')}` +
      (omitted > 0 ? `\n\n[... ${omitted} further files omitted ...]` : ''),
  );

  return sections.join('\n\n');
}

/**
 * The map to put in a stage prompt. Never throws and never calls Claude — a
 * stage must not be blocked, delayed, or failed by orientation being
 * unavailable, so the worst case is the mechanical skeleton.
 *
 * A *generated* map that has gone stale is kept rather than being overwritten
 * here: it carries interpretation the mechanical one cannot, the prompt tells
 * every stage to treat the map as a summary to verify rather than as truth, and
 * `refreshRepoMap` will replace it out of band. A stale mechanical map, by
 * contrast, is rebuilt on the spot — it is pure structure, so a current one
 * strictly beats an old one and costs a `git ls-files`.
 */
export async function ensureRepoMap(projectId: string): Promise<string | undefined> {
  try {
    const existing = await readRepoMap(projectId);
    if (existing?.meta.generated) return existing.markdown;
    if (existing && !(await isRepoMapStale(projectId))) return existing.markdown;

    const fingerprint = await repoFingerprint(projectId);
    const markdown = await buildMechanicalRepoMap(projectId);
    await writeRepoMap(projectId, markdown, {
      generatedAtSha: fingerprint?.sha ?? '',
      dirty: fingerprint?.dirty ?? false,
      generated: false,
    });
    return markdown;
  } catch (err) {
    logger.warn({ projectId, err }, 'repo map unavailable; continuing without it');
    return undefined;
  }
}
