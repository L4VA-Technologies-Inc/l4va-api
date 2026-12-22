import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';

/**
 * Master switch of the AI vaults (Catalyst pilot): CATALYST_PILOT_ENABLED=true turns them on, anything
 * else (or no value) keeps them off. While off the pilot endpoints answer 404, the pilot crons and the
 * AI do nothing, and AI vaults are absent from the vault list, the vault page and governance.
 *
 * It also stops redeems through the API, so it is a release switch, not an emergency stop for a vault
 * that holds users' money: use the on-chain pause or the `hidden` / `retired` status for that.
 */
export const pilotEnabled = (): boolean => process.env.CATALYST_PILOT_ENABLED === 'true';

/** Hides the pilot controllers while the switch is off. */
@Injectable()
export class PilotEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!pilotEnabled()) throw new NotFoundException();
    return true;
  }
}
