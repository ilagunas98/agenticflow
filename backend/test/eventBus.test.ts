import { describe, expect, it } from 'vitest';
import { eventBus, type PipelineEvent } from '../src/events/bus.js';

/**
 * `eventBus.publish` fans out with per-subscriber fault isolation rather than a
 * plain `emit`. Both properties pinned here are load-bearing rather than
 * cosmetic:
 *
 *  - a throwing subscriber must not propagate back into the publisher, because
 *    publishing happens in the middle of real pipeline work (a stage
 *    transition, a background scan's terminal path, a push retry loop) and, in
 *    the Bug Hunt generator's case, from inside a `.then()` whose `.catch`
 *    would otherwise convert a *successful* run into a durable failure record
 *    plus a second `ok: false` event; and
 *  - a throwing subscriber must not stop later subscribers from being called,
 *    which plain `emit` does — one browser tab with a dead SSE socket would
 *    otherwise silence every other tab.
 *
 * Each test uses its own project id: vitest runs test files in parallel against
 * one shared module-level bus, and every listener is removed in a finally.
 */
describe('eventBus fault isolation', () => {
  function publish(projectId: string): void {
    eventBus.publish({ type: 'bug_hunt_ready', projectId, data: { ok: true, count: 0 } });
  }

  it('does not propagate a subscriber throw back into publish()', () => {
    const id = 'test-bus-throwing-subscriber';
    const off = eventBus.subscribe(id, () => {
      throw new Error('subscriber exploded');
    });
    try {
      expect(() => publish(id)).not.toThrow();
    } finally {
      off();
    }
  });

  it('still delivers to every other subscriber when one throws', () => {
    const id = 'test-bus-isolation-order';
    const delivered: string[] = [];
    const offBefore = eventBus.subscribe(id, () => delivered.push('before'));
    const offThrower = eventBus.subscribe(id, () => {
      throw new Error('subscriber exploded');
    });
    const offAfter = eventBus.subscribe(id, () => delivered.push('after'));
    try {
      publish(id);
      // 'after' is the assertion that matters: plain emit() would stop at the
      // thrower and never reach it.
      expect(delivered).toEqual(['before', 'after']);
    } finally {
      offBefore();
      offThrower();
      offAfter();
    }
  });

  it('delivers to the wildcard channel even when a project subscriber throws', () => {
    const id = 'test-bus-wildcard-isolation';
    const seen: PipelineEvent[] = [];
    const offThrower = eventBus.subscribe(id, () => {
      throw new Error('subscriber exploded');
    });
    const wildcard = (e: PipelineEvent) => {
      if (e.projectId === id) seen.push(e);
    };
    eventBus.on('*', wildcard);
    try {
      publish(id);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.type).toBe('bug_hunt_ready');
    } finally {
      offThrower();
      eventBus.off('*', wildcard);
    }
  });

  it('unsubscribing stops delivery', () => {
    const id = 'test-bus-unsubscribe';
    const seen: PipelineEvent[] = [];
    const off = eventBus.subscribe(id, (e) => seen.push(e));
    publish(id);
    off();
    publish(id);
    expect(seen).toHaveLength(1);
  });

  it('a projectId of "error" with no listeners is an ordinary no-op, not an unhandled error event', () => {
    // EventEmitter treats 'error' specially: emit('error', x) with no listener
    // throws x at the caller. Project ids come from slugified names, so 'error'
    // is reachable; the dispatch loop side-steps that path entirely.
    expect(() => publish('error')).not.toThrow();
  });
});
