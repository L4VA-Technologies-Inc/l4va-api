import { describe, expect, it } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import type { Repository } from 'typeorm';

import { PilotAccessService, PilotAdminGuard } from './pilot-admin.guard';
import type { PilotConfigService } from './pilot-config.service';

import type { User } from '@/database/user.entity';

const SECRET = 'test-secret';
const stakes: Record<string, string | null> = {
  boss: 'stake_boss',
  viewer: 'stake_viewer',
  other: 'stake_other',
  evm: null,
};
const jwt = new JwtService({});
const access = (env: Record<string, string> = { ADMIN_SERVICE_TOKEN: 'svc' }): PilotAccessService =>
  new PilotAccessService(
    { adminWallets: ['stake_viewer'], creatorWallets: ['stake_boss'] } as unknown as PilotConfigService,
    { get: (k: string) => ({ JWT_SECRET: SECRET, ...env })[k] } as unknown as ConfigService,
    jwt,
    {
      findOne: async ({ where }: { where: { id: string } }) =>
        where.id in stakes ? { id: where.id, stake_address: stakes[where.id] } : null,
    } as unknown as Repository<User>
  );
const login = (sub: string, secret = SECRET): string => jwt.sign({ sub }, { secret });
const allowed = async (method: string, token?: string, a = access()): Promise<boolean> => {
  const req = { method, path: '/x', headers: token ? { authorization: `Bearer ${token}` } : {} } as Request;
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return new PilotAdminGuard(a).canActivate(ctx).catch(() => false);
};

describe('vault admin access', () => {
  it('creator wallets read and change; viewer wallets only read', async () => {
    expect(await allowed('GET', login('boss'))).toBe(true);
    expect(await allowed('POST', login('boss'))).toBe(true);
    expect(await allowed('GET', login('viewer'))).toBe(true);
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(await allowed(m, login('viewer'))).toBe(false);
  });

  it('refuses everyone else', async () => {
    expect(await allowed('GET')).toBe(false);
    expect(await allowed('GET', login('other'))).toBe(false);
    expect(await allowed('GET', login('evm'))).toBe(false);
    expect(await allowed('GET', login('deleted-user'))).toBe(false);
    expect(await allowed('GET', login('boss', 'forged-secret'))).toBe(false);
    expect(await allowed('GET', 'not-a-token')).toBe(false);
  });

  it('the service token still works, an empty one never does', async () => {
    expect(await allowed('POST', 'svc')).toBe(true);
    expect(await allowed('POST', 'undefined', access({}))).toBe(false);
    expect(await allowed('POST', '', access({ ADMIN_SERVICE_TOKEN: '' }))).toBe(false);
  });
});
