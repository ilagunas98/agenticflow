import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  ANTHROPIC_API_KEY: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(4100),
  AUTH_TOKEN: z.string().optional(),
  DATA_DIR: z.string().default('./data'),
  MAX_CONCURRENT_STAGE_RUNS: z.coerce.number().int().positive().default(2),
  PLANNING_MAX_TURNS: z.coerce.number().int().positive().default(20),
  PLANNING_MAX_BUDGET_USD: z.coerce.number().positive().default(2),
  AGENT_DESIGN_MAX_TURNS: z.coerce.number().int().positive().default(20),
  AGENT_DESIGN_MAX_BUDGET_USD: z.coerce.number().positive().default(2),
  IMPLEMENTATION_MAX_TURNS: z.coerce.number().int().positive().default(100),
  IMPLEMENTATION_MAX_BUDGET_USD: z.coerce.number().positive().default(15),
  BUGFIX_MAX_TURNS: z.coerce.number().int().positive().default(60),
  BUGFIX_MAX_BUDGET_USD: z.coerce.number().positive().default(8),
});

const parsed = envSchema.parse(process.env);

export const config = {
  anthropicApiKey: parsed.ANTHROPIC_API_KEY,
  port: parsed.PORT,
  authToken: parsed.AUTH_TOKEN,
  dataDir: path.resolve(parsed.DATA_DIR),
  maxConcurrentStageRuns: parsed.MAX_CONCURRENT_STAGE_RUNS,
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
} as const;

export type AppConfig = typeof config;
