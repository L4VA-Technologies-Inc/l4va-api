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

const state = (over: Partial<VaultState> = {}): VaultState =>
  ({ feeBps: 100n, pausedUntil: 0n, ...over }) as VaultState;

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
        validateDecision(
          strategy,
          { action: 'pause', rationale: 'r' },
          { state: state({ pausedUntil: BigInt(Date.now() + 3_600_000) }) }
        ).action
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
    const now = 1_800_000_000_000n;
    const upper = now + 180_000n;
    const day = 86_400_000n;

    it('pauses for the default 72 h and unpauses', () => {
      expect(applyAction(state(), { type: 'pause' }, now, upper).pausedUntil).toBe(now + 72n * 3_600_000n);
      expect(applyAction(state({ pausedUntil: now + day }), { type: 'unpause' }, now, upper).pausedUntil).toBe(now);
      expect(() => applyAction(state(), { type: 'unpause' }, now, upper)).toThrow();
    });

    it('caps a pause at 7 days and enforces the 24 h cooldown', () => {
      expect(() => applyAction(state(), { type: 'pause', hours: 24 * 8 }, now, upper)).toThrow();
      expect(() => applyAction(state({ pausedUntil: now - 3_600_000n }), { type: 'pause' }, now, upper)).toThrow();
      expect(applyAction(state({ pausedUntil: now - day }), { type: 'pause', hours: 1 }, now, upper).pausedUntil).toBe(
        now + 3_600_000n
      );
    });

    it('sets the fee within the cap', () => {
      expect(applyAction(state(), { type: 'set_fee', feeBps: 250 }, now, upper)).toEqual(state({ feeBps: 250n }));
      expect(() => applyAction(state(), { type: 'set_fee', feeBps: 501 }, now, upper)).toThrow();
    });
  });
});
