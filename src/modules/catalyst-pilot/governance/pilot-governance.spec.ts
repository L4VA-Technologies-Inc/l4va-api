import { describe, expect, it } from '@jest/globals';

import { VaultState } from '../vault/liquid-vault.codec';

import { applyAction } from './pilot-admin-tx.service';
import { validateDecision } from './pilot-ai.service';
import { PilotStrategy } from './pilot-governance.entities';
import { tally } from './pilot-governance.service';

const strategy = {
  objectives: 'Keep redeems liquid',
  limits: { minFeeBps: 50, maxFeeBps: 300, minUsdcxReservePct: 10, pauseOnMovePct: 8 },
  permitted_actions: ['pause', 'unpause', 'set_fee'],
} as PilotStrategy;

const state = (over: Partial<VaultState> = {}): VaultState => ({ feeBps: 100n, paused: false, ...over }) as VaultState;

describe('pilot governance', () => {
  describe('validateDecision', () => {
    it('accepts a fee within limits', () => {
      expect(
        validateDecision(strategy, { action: 'set_fee', fee_bps: 200, rationale: 'r' }, { state: state() }).action
      ).toEqual({
        type: 'set_fee',
        feeBps: 200,
      });
    });

    it('drops a fee outside limits', () => {
      expect(
        validateDecision(strategy, { action: 'set_fee', fee_bps: 400, rationale: 'r' }, { state: state() }).action
      ).toBeNull();
    });

    it('drops actions the mandate does not permit', () => {
      const s = { ...strategy, permitted_actions: ['set_fee'] } as PilotStrategy;
      expect(validateDecision(s, { action: 'pause', rationale: 'r' }, { state: state() }).action).toBeNull();
    });

    it('drops no-op actions', () => {
      expect(
        validateDecision(strategy, { action: 'pause', rationale: 'r' }, { state: state({ paused: true }) }).action
      ).toBeNull();
      expect(
        validateDecision(strategy, { action: 'set_fee', fee_bps: 100, rationale: 'r' }, { state: state() }).action
      ).toBeNull();
    });
  });

  describe('tally', () => {
    it('needs quorum and a yes majority', () => {
      expect(tally({ yes_weight: '60', no_weight: '40', supply_at_open: '1000' }, 10)).toEqual({
        quorumMet: true,
        passed: true,
      });
      expect(tally({ yes_weight: '60', no_weight: '30', supply_at_open: '1000' }, 10)).toEqual({
        quorumMet: false,
        passed: false,
      });
      expect(tally({ yes_weight: '50', no_weight: '50', supply_at_open: '1000' }, 10).passed).toBe(false);
    });
  });

  describe('applyAction', () => {
    it('changes only the targeted field', () => {
      expect(applyAction(state(), { type: 'pause' })).toEqual(state({ paused: true }));
      expect(applyAction(state({ paused: true }), { type: 'unpause' })).toEqual(state());
      expect(applyAction(state(), { type: 'set_fee', feeBps: 250 })).toEqual(state({ feeBps: 250n }));
    });

    it('refuses a fee above the contract cap', () => {
      expect(() => applyAction(state(), { type: 'set_fee', feeBps: 501 })).toThrow();
    });
  });
});
