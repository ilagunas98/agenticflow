import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  ANTHROPIC_API_KEY: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(4100),
  AUTH_TOKEN: z.string().optional(),
  DATA_DIR: z.string().default('./data'),
  MAX_CONCURRENT_STAGE_RUNS: z.coerce.number().int().positive().default(2),
  // Chain straight into the next Claude stage after a review decision or a loop
  // start, instead of waiting for a human to click Start each time. Review gates
  // themselves are never auto-decided — this only automates the "go" that
  // follows a decision. Set false to supervise every stage launch.
  AUTO_ADVANCE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  PLANNING_MAX_TURNS: z.coerce.number().int().positive().default(20),
  PLANNING_MAX_BUDGET_USD: z.coerce.number().positive().default(2),
  AGENT_DESIGN_MAX_TURNS: z.coerce.number().int().positive().default(20),
  AGENT_DESIGN_MAX_BUDGET_USD: z.coerce.number().positive().default(2),
  IMPLEMENTATION_MAX_TURNS: z.coerce.number().int().positive().default(100),
  IMPLEMENTATION_MAX_BUDGET_USD: z.coerce.number().positive().default(15),
  BUGFIX_MAX_TURNS: z.coerce.number().int().positive().default(60),
  BUGFIX_MAX_BUDGET_USD: z.coerce.number().positive().default(8),
  // Repo-watcher / suggestion generator: speculative, read-only, runs after every
  // Implementation and Bug Fix stage — hence a small model and a tight turn cap.
  SUGGESTIONS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  SUGGESTIONS_MODEL: z.string().default('claude-haiku-4-5-20251001'),
  SUGGESTIONS_MAX_TURNS: z.coerce.number().int().positive().default(12),
});

const parsed = envSchema.parse(process.env);

export const config = {
  anthropicApiKey: parsed.ANTHROPIC_API_KEY,
  port: parsed.PORT,
  authToken: parsed.AUTH_TOKEN,
  dataDir: path.resolve(parsed.DATA_DIR),
  maxConcurrentStageRuns: parsed.MAX_CONCURRENT_STAGE_RUNS,
  autoAdvance: parsed.AUTO_ADVANCE,
  stageBudgets: {
    PLANNING: { maxTurns: parsed.PLANNING_MAX_TURNS, maxBudgetUsd: parsed.PLANNING_MAX_BUDGET_USD },
    AGENT_DESIGN: {
      maxTurns: parsed.AGENT_DESIGN_MAX_TURNS,
      maxBudgetUsd: parsed.AGENT_DESIGN_MAX_BUDGET_USD,
    },
    IMPLEMENTATION: {
      maxTurns: parsed.IMPLEMENTATION_MAX_TURNS,
      maxBudgetUsd: parsed.IMPLEMENTATION_MAX_BUDGET_USD,
    },
    BUGFIX: { maxTurns: parsed.BUGFIX_MAX_TURNS, maxBudgetUsd: parsed.BUGFIX_MAX_BUDGET_USD },
  },
  suggestionsEnabled: parsed.SUGGESTIONS_ENABLED,
  suggestionsModel: parsed.SUGGESTIONS_MODEL,
  suggestionsMaxTurns: parsed.SUGGESTIONS_MAX_TURNS,
} as const;

export type AppConfig = typeof config;
