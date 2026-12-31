import { instanceToPlain, plainToInstance } from 'class-transformer';

import { VaultFullResponse } from './dto/vault.response';

import { Vault } from '@/database/vault.entity';
import type { AiVaultBlock } from '@/modules/catalyst-pilot/registry/ai-vault-view.service';

/**
 * GET /vaults/:id of an AI vault (archetype ai_liquid): the regular profile fields, stats from the
 * NAV the pilot sampler writes into the vaults row, and the live `aiVault` block (composition,
 * NAV, mandate). No phases, contributions or LP. Shared by VaultsService and the local pilot
 * server, so both serve the same body.
 */
export function aiVaultResponse(vault: Vault, aiVault: AiVaultBlock | null): VaultFullResponse {
  const live = aiVault && !aiVault.error ? aiVault : null;
  const navUsd = live ? live.navUsd : Number(vault.total_assets_cost_usd ?? 0);
  const navAda = vault.total_assets_cost_ada != null ? Number(vault.total_assets_cost_ada) : null;
  const result = {
    ...instanceToPlain(vault),
    policyId: vault.script_hash,
    aiVault,
    vaultStats: {
      tvlAda: navAda,
      tvlUsd: navUsd,
      // Buy / redeem at NAV: market cap = NAV, no DEX listing.
      fdvAda: navAda,
      fdvUsd: navUsd,
      fdvTvl: navUsd > 0 ? 1 : null,
      ftGainsAda: null,
      ftGainsUsd: null,
      vtPriceAda: vault.vt_price != null ? Number(vault.vt_price) : null,
      vtPriceUsd: live ? live.vtPriceUsd : null,
    },
  };
  return plainToInstance(VaultFullResponse, result, { excludeExtraneousValues: true });
}
