import type { PilotVaultRef } from '../registry/pilot-vault.ref';

import type { PilotAction, PilotProposalStatus } from './pilot-governance.types';

import { ProposalStatus, ProposalType } from '@/types/proposal.types';

/** Engine status -> the status every vault page and list shows (proposal.status). */
export const PUBLIC_STATUS: Record<PilotProposalStatus, ProposalStatus> = {
  active: ProposalStatus.ACTIVE,
  passed: ProposalStatus.PASSED,
  submitted: ProposalStatus.PASSED,
  executed: ProposalStatus.EXECUTED,
  rejected: ProposalStatus.REJECTED,
  failed: ProposalStatus.REJECTED,
  expired: ProposalStatus.REJECTED,
};

export const PROPOSAL_TYPE: Record<PilotAction['type'], ProposalType> = {
  rebalance: ProposalType.AI_REBALANCE,
  mandate: ProposalType.MANDATE_CHANGE,
  pause: ProposalType.PAUSE,
  unpause: ProposalType.UNPAUSE,
  set_fee: ProposalType.SET_FEE,
};

const usd = (n: number): string => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/** Amount of a vault asset in people units (ADA for lovelace, token units otherwise). */
function amount(units: string, v: PilotVaultRef, a: Extract<PilotAction, { type: 'rebalance' }>): string {
  const asset = a.asset !== undefined ? v.assets[a.asset] : v.asset;
  const isAda = asset?.mainnet?.policyId === '';
  if (isAda) return `${(Number(units) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} ADA`;
  return `${units} ${asset?.label ?? 'asset'} unit${units === '1' ? '' : 's'}`;
}

/** Proposal title, as the pilot UI words it. Pure. */
export function pilotProposalTitle(action: PilotAction, v: PilotVaultRef): string {
  switch (action.type) {
    case 'rebalance': {
      const what = amount(action.units, v, action);
      const est = action.estimatedUsd ? ` (~${usd(action.estimatedUsd)})` : '';
      return action.side === 'buy' ? `Buy ${what}${est} with USDCx` : `Sell ${what}${est} for USDCx`;
    }
    case 'mandate':
      return `Change the AI mandate (${action.mandate.rules?.length ?? 0} rule(s))`;
    case 'pause':
      return `Pause buying, redeeming and trading for ${action.hours ?? 72} h`;
    case 'unpause':
      return 'Resume buying and redeeming';
    case 'set_fee':
      return `Set the fee to ${(action.feeBps / 100).toFixed(2)}%`;
  }
}
