import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';

import { CatalystPilotController } from './catalyst-pilot.controller';
import { AiVaultGovernanceFacade } from './governance/ai-vault-governance.facade';
import { PilotAiAdapter } from './governance/pilot-ai.adapter';
import { PilotGovernanceController } from './governance/pilot-governance.controller';
import { PilotGovernanceService } from './governance/pilot-governance.service';
import { PilotMonitorService } from './monitor/pilot-monitor.service';
import { pilotEnabled, PilotEnabledGuard } from './pilot-enabled';
import { PilotPriceSampler } from './pyth/pilot-price.sampler';
import { AiVaultSyncService } from './registry/ai-vault-sync.service';

import { VoteType } from '@/types/vote.types';

const KEY = 'CATALYST_PILOT_ENABLED';
const before = process.env[KEY];
/** Instance without dependencies: any DB, chain or Pyth access throws. */
const bare = <T>(cls: { prototype: T }): T => Object.create(cls.prototype as object) as T;

describe('pilot release switch', () => {
  afterEach(() => {
    if (before === undefined) delete process.env[KEY];
    else process.env[KEY] = before;
  });

  it('is off unless the value is exactly "true"', () => {
    delete process.env[KEY];
    expect(pilotEnabled()).toBe(false);
    for (const v of ['', 'false', '1', 'on']) {
      process.env[KEY] = v;
      expect(pilotEnabled()).toBe(false);
    }
    process.env[KEY] = 'true';
    expect(pilotEnabled()).toBe(true);
  });

  it('answers 404 on both pilot controllers while off', () => {
    for (const c of [CatalystPilotController, PilotGovernanceController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, c)).toContain(PilotEnabledGuard);
    }
    delete process.env[KEY];
    expect(() => new PilotEnabledGuard().canActivate()).toThrow(NotFoundException);
    process.env[KEY] = 'true';
    expect(new PilotEnabledGuard().canActivate()).toBe(true);
  });

  it('keeps crons, boot sync and the governance facade away from their dependencies while off', async () => {
    delete process.env[KEY];
    await bare(PilotMonitorService).check();
    expect(await bare(PilotPriceSampler).sample()).toBe(0);
    await bare(PilotGovernanceService).finalize();
    await bare(AiVaultSyncService).onApplicationBootstrap();
    const facade = bare(AiVaultGovernanceFacade);
    expect(await facade.refByVaultId('v')).toBeNull();
    expect(await facade.detail('p')).toBeNull();
    expect(await facade.vote('p', VoteType.YES, 'u')).toBeNull();
  });

  it('registers the AI adapter only while on', () => {
    const register = jest.fn();
    const adapter = bare(PilotAiAdapter);
    Object.assign(adapter, { ai: { register } });
    delete process.env[KEY];
    adapter.onModuleInit();
    expect(register).not.toHaveBeenCalled();
    process.env[KEY] = 'true';
    adapter.onModuleInit();
    expect(register).toHaveBeenCalledTimes(1);
  });
});
