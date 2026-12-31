import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { ValidationPipe, type Type } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';

import { CatalystPilotController } from './catalyst-pilot.controller';
import { PilotGovernanceController } from './governance/pilot-governance.controller';

/** The pipe of main.ts. */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true });

/** What the handler gets in @Body() after the global pipe. */
async function received(controller: Type, method: string, body: Record<string, unknown>): Promise<unknown> {
  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, method) as Record<string, { index: number }>;
  const key = Object.keys(args).find(k => k.startsWith(`${RouteParamtypes.BODY}:`));
  if (!key) throw new Error(`${method} has no body`);
  const types = Reflect.getMetadata('design:paramtypes', controller.prototype, method) as Type[];
  return pipe.transform({ ...body }, { type: 'body', metatype: types[args[key].index] });
}

const trade = { address: 'addr_test1x', amount: '5' };
const signed = { txCbor: '84', witness: 'a1' };

describe('request bodies survive the global ValidationPipe', () => {
  it.each<[Type, string, Record<string, unknown>]>([
    [CatalystPilotController, 'buy', trade],
    [CatalystPilotController, 'redeem', trade],
    [CatalystPilotController, 'redeemInKind', trade],
    [CatalystPilotController, 'assemble', signed],
    [CatalystPilotController, 'submit', signed],
    [CatalystPilotController, 'setStatus', { status: 'hidden' }],
    [CatalystPilotController, 'setWeightCaps', { capsPct: [60, 70.5] }],
    [CatalystPilotController, 'backfill', { feeds: [1, 346], days: 35 }],
    [
      CatalystPilotController,
      'register',
      {
        slug: 'x',
        name: 'X',
        basketId: 'gold-ada',
        template: 'BASKET_V6',
        strategy: 'basket_regime',
        scriptHash: 'a',
        scriptAddress: 'b',
        refScript: 'c',
        sort: 1,
        manifest: { seed: { txHash: 'a', outputIndex: 0 }, scripts: { mint: 'a' } },
      },
    ],
    [CatalystPilotController, 'create', { name: 'X', assets: ['gold'], weights: { neutral: { gold: 5 } } }],
    [PilotGovernanceController, 'vote', { support: true }],
    [PilotGovernanceController, 'adminPropose', { action: { type: 'set_fee', feeBps: 140 }, rationale: 'r' }],
    [PilotGovernanceController, 'setMandate', { objectives: 'o', rules: [{ id: 'r' }], limits: { maxTradePct: 3 } }],
  ])('%p %s', async (controller, method, body) => {
    expect(await received(controller, method, body)).toEqual(body);
  });

  it('refuses a trade without an address', async () => {
    await expect(received(CatalystPilotController, 'buy', { amount: '5' })).rejects.toThrow();
  });
});
