import { z } from 'zod';
import { STAGES, STAGE_STATUSES } from '../orchestrator/stateMachine.js';

export const stageSchema = z.enum(STAGES);
export const stageStatusSchema = z.enum(STAGE_STATUSES);

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  techStack: z.string().optional(),
  createdAt: z.string(),
  currentLoop: z.number().int().nonnegative(),
  currentStage: stageSchema,
});
export type Project = z.infer<typeof projectSchema>;

export const pipelineStateSchema = z.object({
  projectId: z.string(),
  currentLoopId: z.string(),
  currentStage: stageSchema,
  currentStatus: stageStatusSchema,
  activeSdkSessionRef: z
    .object({ loopId: z.string(), stage: stageSchema })
    .optional(),
  pendingReviewId: z.string().optional(),
  updatedAt: z.string(),
});
export type PipelineState = z.infer<typeof pipelineStateSchema>;

export const historyEntrySchema = z.object({
  ts: z.string(),
  loopId: z.string(),
  fromStage: stageSchema.nullable(),
  toStage: stageSchema,
  status: stageStatusSchema,
  actor: z.enum(['system', 'human', 'claude']),
  note: z.string().optional(),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const ideationSourceSchema = z.enum(['human', 'suggestion']);
export const ideationStatusSchema = z.enum(['pending', 'consumed']);

export const ideationFrontmatterSchema = z.object({
  id: z.string(),
  source: ideationSourceSchema,
  status: ideationStatusSchema,
  createdAt: z.string(),
  title: z.string(),
});
export type IdeationFrontmatter = z.infer<typeof ideationFrontmatterSchema>;

export const planSubmissionSchema = z.object({
  markdown: z.string().min(1),
  summary: z.string().min(1),
  risks: z.array(z.string()).default([]),
  openQuestions: z.array(z.string()).default([]),
});
export type PlanSubmission = z.infer<typeof planSubmissionSchema>;

export const sessionMetaSchema = z.object({
  sdkSessionId: z.string(),
  model: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  costUsd: z.number().optional(),
  numTurns: z.number().optional(),
});
export type SessionMeta = z.infer<typeof sessionMetaSchema>;

export const reviewDecisionSchema = z.object({
  status: z.enum(['approved', 'edited', 'rejected']),
  editedContent: z.string().optional(),
  notes: z.string().optional(),
  rewindTo: stageSchema.optional(),
  decidedAt: z.string(),
  decidedBy: z.string().default('local-user'),
});
export type ReviewDecision = z.infer<typeof reviewDecisionSchema>;

export const knowledgeEntrySchema = z.object({
  id: z.string(),
  loopId: z.string(),
  category: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type KnowledgeEntry = z.infer<typeof knowledgeEntrySchema>;
