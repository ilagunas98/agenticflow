/**
 * The ONE place `@testing-library/react` is named in this test tree.
 *
 * Every test file imports its rendering primitives from here, so swapping the
 * testing library (or wrapping every render in another provider) is a
 * single-file change rather than an edit to every test.
 *
 * Two harness facts this module absorbs so no test has to:
 *
 *  1. `vitest.config.ts` sets `globals: false`, which strips the global
 *     `afterEach` that RTL's auto-cleanup hooks itself into. Importing this
 *     module therefore registers `afterEach(cleanup)` itself (see the call at
 *     the bottom) — mounted components are unmounted between tests without any
 *     test file having to remember. `cleanup` is re-exported anyway for a test
 *     that wants to unmount early.
 *  2. `@testing-library/jest-dom` is NOT installed, so there is no
 *     `toBeInTheDocument()`/`toHaveTextContent()`. Assert on plain DOM
 *     properties instead (`el.textContent`, `document.body.contains(el)`).
 */
import { afterEach } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { cleanup, render as rtlRender } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';

// Re-exported verbatim. Deliberately a `export … from` re-export rather than
// import-then-export, so `noUnusedLocals` never sees an unused binding here.
export { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
export type { RenderHookResult, RenderResult } from '@testing-library/react';

export interface RenderOptions {
  /** Router history to mount with, e.g. `['/projects/p1/ideation']`. */
  initialEntries?: string[];
  /**
   * Route pattern to mount `ui` at, e.g. `'/projects/:id/ideation'`. When set,
   * `ui` is rendered as that route's element, so `useParams()` resolves against
   * `initialEntries[0]`. When omitted, `ui` is rendered directly.
   */
  path?: string;
  /** Supply one to inspect/seed the cache; otherwise a fresh client is made. */
  queryClient?: QueryClient;
}

/** Fresh per render: a client shared across tests leaks cached data between them. */
function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      // No retries and no retry delay: under fake timers a retrying query
      // never settles, and a test asserting an error state would hang.
      queries: { retry: false, gcTime: 0, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

/**
 * Renders `ui` inside the providers a page needs: a fresh QueryClient and a
 * MemoryRouter. NOTE: the provider component is intentionally not exported —
 * oxlint's `react/only-export-components` warns on a `.tsx` module that mixes
 * component and non-component exports, and this workspace tracks a fixed lint
 * baseline.
 */
export function render(ui: ReactElement, options: RenderOptions = {}): RenderResult {
  const { initialEntries = ['/'], path, queryClient = makeQueryClient() } = options;

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={initialEntries}>
        {path ? <Routes><Route path={path} element={children} /></Routes> : children}
      </MemoryRouter>
    </QueryClientProvider>
  );

  return rtlRender(ui, { wrapper });
}

// Registered at import time, which is during collection of the importing test
// file — this is the replacement for RTL's own auto-cleanup (see the header).
afterEach(cleanup);
