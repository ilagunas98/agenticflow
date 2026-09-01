import { describe, expect, it } from 'vitest';
import { reviewOutcomeStage } from '../src/orchestrator/stateMachine.js';

describe('reviewOutcomeStage', () => {
  describe('PLAN_REVIEW', () => {
    it('approved advances to AGENT_DESIGN', () => {
      expect(reviewOutcomeStage('PLAN_REVIEW', 'approved')).toBe('AGENT_DESIGN');
    });

    it('edited advances to AGENT_DESIGN', () => {
      expect(reviewOutcomeStage('PLAN_REVIEW', 'edited')).toBe('AGENT_DESIGN');
    });

    it('rejected without rewindTo goes back to PLANNING', () => {
      expect(reviewOutcomeStage('PLAN_REVIEW', 'rejected')).toBe('PLANNING');
    });

    it('rejected with rewindTo goes to the explicit stage instead', () => {
      expect(reviewOutcomeStage('PLAN_REVIEW', 'rejected', 'IDEATION')).toBe('IDEATION');
    });
  });

  describe('AGENT_DESIGN_REVIEW', () => {
    it('approved advances to IMPLEMENTATION', () => {
      expect(reviewOutcomeStage('AGENT_DESIGN_REVIEW', 'approved')).toBe('IMPLEMENTATION');
    });

    it('edited advances to IMPLEMENTATION', () => {
      expect(reviewOutcomeStage('AGENT_DESIGN_REVIEW', 'edited')).toBe('IMPLEMENTATION');
    });

    it('rejected without rewindTo goes back to AGENT_DESIGN', () => {
      expect(reviewOutcomeStage('AGENT_DESIGN_REVIEW', 'rejected')).toBe('AGENT_DESIGN');
    });

    it('rejected with rewindTo goes to the explicit stage instead', () => {
      expect(reviewOutcomeStage('AGENT_DESIGN_REVIEW', 'rejected', 'PLANNING')).toBe('PLANNING');
    });
  });

  describe('IMPLEMENTATION_REVIEW', () => {
    it('approved advances to BUGFIX', () => {
      expect(reviewOutcomeStage('IMPLEMENTATION_REVIEW', 'approved')).toBe('BUGFIX');
    });

    it('edited advances to BUGFIX', () => {
      expect(reviewOutcomeStage('IMPLEMENTATION_REVIEW', 'edited')).toBe('BUGFIX');
    });

    it('rejected without rewindTo goes back to IMPLEMENTATION', () => {
      expect(reviewOutcomeStage('IMPLEMENTATION_REVIEW', 'rejected')).toBe('IMPLEMENTATION');
    });

    it('rejected with rewindTo goes to the explicit stage instead', () => {
      expect(reviewOutcomeStage('IMPLEMENTATION_REVIEW', 'rejected', 'AGENT_DESIGN')).toBe('AGENT_DESIGN');
    });
  });

  it('falls back to the gate stage itself for a non-gate stage (defensive default)', () => {
    expect(reviewOutcomeStage('IDEATION', 'approved')).toBe('IDEATION');
    expect(reviewOutcomeStage('IDEATION', 'rejected')).toBe('IDEATION');
  });
});
