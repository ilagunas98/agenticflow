import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InvalidProjectIdError, projectDir, projectsRoot } from '../src/projects/paths.js';
import { isSafeProjectId, slugify } from '../src/utils/ids.js';

// Covers the fail-closed guard in projects/paths.ts. This is the check that
// makes a recursive delete safe: `projectDir` is the root every other path
// helper composes, so an id that escapes it escapes everywhere.

describe('project id safety: projects/paths.ts + utils/ids.ts', () => {
  describe('isSafeProjectId', () => {
    it('accepts exactly what slugify produces', () => {
      for (const name of ['My App', 'AgenticFlow (dev)', 'toy todo app', 'a', 'Project 2026']) {
        expect(isSafeProjectId(slugify(name))).toBe(true);
      }
    });

    it('rejects traversal, separators, and anything outside the slug charset', () => {
      for (const bad of [
        '..',
        '../..',
        'a/b',
        'a\\b',
        '.',
        '',
        'Foo',           // uppercase is not reachable via slugify
        'a_b',
        'a.b',
        '-lead',
        'trail-',
        'double--dash',
        ' spaced ',
        'null\0byte',
      ]) {
        expect(isSafeProjectId(bad), `${JSON.stringify(bad)} must be rejected`).toBe(false);
      }
    });
  });

  describe('projectDir', () => {
    it('resolves a safe id underneath projectsRoot', () => {
      const dir = projectDir('ok-project-1');
      expect(dir.startsWith(path.resolve(projectsRoot()) + path.sep)).toBe(true);
      expect(path.basename(dir)).toBe('ok-project-1');
    });

    it('throws rather than returning a path that escapes the data dir', () => {
      // The whole point of the guard: without it, fs.rm(projectDir('../..'))
      // would remove the data directory and everything above it.
      for (const bad of ['..', '../..', '../../etc', 'a/../..']) {
        expect(() => projectDir(bad), bad).toThrow(InvalidProjectIdError);
      }
    });

    it('throws on an empty id instead of returning projectsRoot itself', () => {
      expect(() => projectDir('')).toThrow(InvalidProjectIdError);
    });

    it('keeps the live and fixture ids working', () => {
      // A regression here would break every existing project on disk.
      for (const id of ['agenticflow-dev', 'claude-project-pipeline-dev', 'toy-todo-app']) {
        expect(() => projectDir(id)).not.toThrow();
      }
    });
  });
});
