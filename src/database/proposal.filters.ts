import { FindOperator, In, Not } from 'typeorm';

import { AI_PROPOSAL_TYPES, ProposalType } from '../types/proposal.types';

/**
 * `where` part for everything that counts, executes, refunds or reminds about proposals:
 * leaves out AI vault proposals, which the pilot engine handles by its own rules.
 */
export const REGULAR_PROPOSALS: { proposalType: FindOperator<ProposalType> } = {
  proposalType: Not(In([...AI_PROPOSAL_TYPES])),
};
