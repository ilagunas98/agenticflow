import type { ScheduleTrigger } from '../api/client';

/**
 * Shared human-readable formatting for the Task Scheduler's usage windows and
 * triggers. Extracted from `RetrySuggestionPanel.tsx` so `ScheduledTaskPanel.tsx`
 * doesn't duplicate the same two small functions.
 */
export function formatWindow(window: 'five_hour' | 'seven_day'): string {
  return window === 'five_hour' ? '5-hour' : '7-day';
}

export function describeTrigger(trigger: ScheduleTrigger): string {
  if (trigger.type === 'at') return `at ${new Date(trigger.runAt).toLocaleString()}`;
  if (trigger.type === 'next_5h_reset') return 'at the next 5-hour usage reset';
  return 'at the next weekly usage reset';
}
