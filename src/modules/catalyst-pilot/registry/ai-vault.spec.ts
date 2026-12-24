import { describe, expect, it } from '@jest/globals';

import { pilotProposalTitle } from '../governance/ai-proposal.format';
import { toProposalItem } from '../governance/ai-vault-governance.facade';
import type { PilotProposal } from '../governance/pilot-governance.types';

import { aiVaultFields, marketFields, vtTicker } from './ai-vault-sync.service';
import { toAiVaultBlock } from './ai-vault-view.service';
import type { PilotVault } from './pilot-vault.entity';
import { toRef } from './pilot-vault.ref';

import { VaultArchetype } from '@/types/index-vault.types';
import { ProposalStatus, ProposalType } from '@/types/proposal.types';
import { ChainType, VaultStatus, VaultType } from '@/types/vault.types';

const row = (over: Partial<PilotVault> = {}): PilotVault =>
  ({
    id: 'p1',
    slug: 'gold-ada-basket',
    name: 'Gold + ADA Basket',
    asset_id: 'gold-ada',
    template: 'BASKET_V6',
    strategy: 'basket_regime',
    script_hash: 'd285fdbd321b9284029bac2bd58054a9ddadd03a4480d722afcea875',
    script_address: 'addr_test1wz4ww388',
    ref_script: 'aa#0',
    status: 'active',
    sort: 100,
    vault_id: 'v1',
    manifest: null,
    ...over,
  }) as PilotVault;

describe('AI vault vaults row', () => {
  it('maps a pilot vault to a live ai_liquid Cardano vault', () => {
    const f = aiVaultFields(row(), Buffer.from('TBSKT').toString('hex'));
    expect(f).toMatchObject({
      vault_archetype: VaultArchetype.ai_liquid,
      vault_status: VaultStatus.live,
      chain_type: ChainType.cardano,
      type: VaultType.multi,
      policy_id: row().script_hash,
      contract_address: row().script_address,
      vault_token_ticker: 'TBSKT',
      ft_token_decimals: 6,
    });
    expect(aiVaultFields(row({ template: 'SINGLE_RWA_V5', asset_id: 'gold' }), '').type).toBe(VaultType.single);
    expect(vtTicker('544753')).toBe('TGS');
  });

  it('keeps vt_price in ADA like other Cardano vaults', () => {
    const m = marketFields(1830, 1831.02, 0.125);
    expect(m.total_assets_cost_usd).toBe(1830);
    expect(m.total_assets_cost_ada).toBeCloseTo(14_640, 0);
    expect(Number(m.vt_price)).toBeCloseTo(1830 / 1831.02 / 0.125, 6);
  });
});

describe('AI vault block', () => {
  it('describes a single-asset vault with its weight', () => {
    const ref = toRef(row({ template: 'SINGLE_RWA_V5', asset_id: 'gold' }));
    const view = {
      scriptHash: 'x',
      state: { vtSupply: 2_000_000n, pausedUntil: 0n, feeBps: 100n },
      rwaUnits: '5',
      usdcxHeld: '500000000',
      priceUsd: 3600,
      navUsd: 1000,
      vtPriceUsd: 0.0005,
      marketSession: 'regular',
      priceTimestampMs: 1,
    };
    const b = toAiVaultBlock(ref, view as never, null);
    expect(b).toMatchObject({ kind: 'single', navUsd: 1000, vtPriceUsd: 500, stablePct: 50, marketOpen: true });
    expect(b.assets[0]).toMatchObject({ id: 'gold', valueUsd: 500, weightPct: 50, maxWeightPct: null });
    expect(b.canRedeemInKind).toBe(false);
  });

  it('offers the in-kind redeem only on baskets whose contract has it', () => {
    const ref = toRef(row({ manifest: null }));
    const block = (approver?: string): boolean =>
      toAiVaultBlock(
        ref,
        {
          kind: 'basket',
          state: { vtSupply: 1_000_000n, pausedUntil: 0n, feeBps: 100n, approver },
          assets: [],
          usdcxHeld: '0',
          navUsd: 1,
        } as never,
        null
      ).canRedeemInKind;
    expect(block('ab')).toBe(true);
    expect(block()).toBe(false);
  });
});

describe('AI vault proposals through the regular governance endpoints', () => {
  const ref = toRef(row({ manifest: null }));
  const proposal = (over: Partial<PilotProposal> = {}): PilotProposal =>
    ({
      id: 'pr1',
      vault_script_hash: ref.scriptHash,
      action: { type: 'rebalance', side: 'buy', units: '1356960883', asset: 1, assetKey: 'ada', estimatedUsd: 171.12 },
      rationale: 'Neutral regime: ADA below target.',
      inputs: {},
      source: 'ai',
      status: 'executed',
      voting_ends_at: new Date('2026-12-22T00:00:00Z'),
      supply_at_open: '1000',
      own_vt_at_open: '0',
      holder_snapshot: null,
      mode: 'veto',
      mandate_version: 2,
      decision_id: null,
      trigger: { reason: 'score 1 = neutral' },
      yes_weight: '0',
      no_weight: '125',
      execution_tx: 'aa07',
      executed_at: null,
      execution_valid_to: null,
      execution_attempts: 1,
      error: null,
      created_at: new Date('2026-12-21T22:00:00Z'),
      ...over,
    }) as PilotProposal;

  it('titles a basket trade in the asset own units', () => {
    expect(pilotProposalTitle(proposal().action, ref)).toBe('Buy 1,356.960883 ADA (~$171.12) with USDCx');
    expect(pilotProposalTitle({ type: 'set_fee', feeBps: 50 }, ref)).toBe('Set the fee to 0.50%');
  });

  it('maps type, status and vote shares', () => {
    const item = toProposalItem(proposal(), ref, null);
    expect(item).toMatchObject({
      proposalType: ProposalType.AI_REBALANCE,
      status: ProposalStatus.EXECUTED,
      votes: { yes: 0, no: 12.5, abstain: 0 },
      abstain: false,
    });
    expect(item.description).toContain('Rule triggered: score 1 = neutral');
    expect(item.aiProposal).toMatchObject({ mode: 'veto', executionTx: 'aa07' });
    expect(toProposalItem(proposal({ status: 'submitted' }), ref, null).status).toBe(ProposalStatus.PASSED);
    const failed = toProposalItem(proposal({ status: 'expired', error: 'limit broken' }), ref, null);
    expect(failed).toMatchObject({ status: ProposalStatus.REJECTED, executionError: 'limit broken' });
  });
});
