import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  createParamDecorator,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { Repository } from 'typeorm';

import { PilotConfigService } from './pilot-config.service';

import { User } from '@/database/user.entity';

export interface PilotAccess {
  /** Stake address, or "service" for the service token; null when signed out. */
  who: string | null;
  view: boolean;
  create: boolean;
}

type PilotRequest = Request & { pilotAdmin?: string };

/** Who may see the vault admin page and who may change things there. */
@Injectable()
export class PilotAccessService {
  constructor(
    private readonly cfg: PilotConfigService,
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    @InjectRepository(User) private readonly users: Repository<User>
  ) {}

  async of(req: Request): Promise<PilotAccess> {
    const none = { who: null, view: false, create: false };
    const [type, token] = req.headers.authorization?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) return none;
    const service = this.config.get<string>('ADMIN_SERVICE_TOKEN')?.trim();
    if (service && token === service) return { who: 'service', view: true, create: true };
    const payload = await this.jwt
      .verifyAsync<{ sub?: string }>(token, { secret: this.config.get<string>('JWT_SECRET') })
      .catch(() => null);
    if (!payload?.sub) return none;
    // The stake address comes from the signed login, never from the request.
    const user = await this.users.findOne({ where: { id: payload.sub }, select: ['id', 'stake_address'] });
    const who = user?.stake_address;
    if (!who) return none;
    const create = this.cfg.creatorWallets.includes(who);
    return { who, create, view: create || this.cfg.adminWallets.includes(who) };
  }
}

/** Reads need a wallet from either list; anything that changes state needs a creator wallet. */
@Injectable()
export class PilotAdminGuard implements CanActivate {
  private readonly logger = new Logger('PilotAdmin');

  constructor(private readonly access: PilotAccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<PilotRequest>();
    const a = await this.access.of(req);
    const read = req.method === 'GET';
    if (!a.who || !(read ? a.view : a.create)) throw new ForbiddenException('this wallet has no admin access');
    req.pilotAdmin = a.who;
    if (!read) this.logger.log(`${a.who} ${req.method} ${req.path}`);
    return true;
  }
}

/** Wallet that passed PilotAdminGuard. */
export const PilotAdmin = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): string => ctx.switchToHttp().getRequest<PilotRequest>().pilotAdmin ?? 'unknown'
);
