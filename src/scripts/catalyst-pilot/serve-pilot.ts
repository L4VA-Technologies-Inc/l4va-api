/**
 * Local server with ONLY the Catalyst pilot module (no other crons: regular vault
 * distributions, expansions etc. stay off), for UI work against preprod data.
 *
 *   DOTENV_CONFIG_PATH=.env.catalyst NODE_ENV=development PORT=3300 \
 *   npx ts-node -r dotenv/config -r tsconfig-paths/register src/scripts/catalyst-pilot/serve-pilot.ts
 *
 * Then run the client with `PUBLIC_VITE_API_URL=http://localhost:3300 npx vite --port 5180`.
 * Pilot crons do run (governance finalize, AI schedule for mandates with AI on, price
 * sampler, monitor): they only touch registered pilot vaults.
 */
import { Module, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';

import { Vault } from '../../database/vault.entity';
import { AuthModule } from '../../modules/auth/auth.module';
import { CatalystPilotModule } from '../../modules/catalyst-pilot/catalyst-pilot.module';
import { PriceModule } from '../../modules/price/price.module';
import { RedisModule } from '../../modules/redis/redis.module';

import { AiVaultDevController } from './ai-vault-dev.controller';

const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};

// This script is only about the pilot, so its release switch is on unless set explicitly.
process.env.CATALYST_PILOT_ENABLED ??= 'true';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    JwtModule.register({ global: true, secret: env('JWT_SECRET') }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: env('DB_HOST'),
      port: Number(env('DB_PORT')),
      username: env('DB_USERNAME'),
      password: process.env.DB_PASSWORD,
      database: env('DB_NAME'),
      synchronize: false,
      autoLoadEntities: true,
      entities: [__dirname + '/../../database/**/*.entity{.ts,.js}'],
      namingStrategy: new SnakeNamingStrategy(),
    }),
    CatalystPilotModule,
    // Wallet login (and the profile), so a holder can vote on proposals from the page.
    RedisModule,
    PriceModule,
    AuthModule,
    TypeOrmModule.forFeature([Vault]),
  ],
  // The AI-vault parts of /vaults/:id and governance, for the regular vault page (dev only).
  controllers: [AiVaultDevController],
})
class PilotServerModule {}

async function main(): Promise<void> {
  const app = await NestFactory.create(PilotServerModule, { logger: ['error', 'warn', 'log'] });
  app.enableCors();
  // Same as main.ts: it drops body fields without a decorator, so a missing one shows up here too.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  // The client's closed-launch gate fails closed without this endpoint (it lives in another module).
  app
    .getHttpAdapter()
    .get('/api/v1/system-settings/site-access', (_req: unknown, res: { json: (b: unknown) => void }) =>
      res.json({ maintenance: false, allowed: true })
    );
  const port = Number(process.env.PORT ?? 3300);
  await app.listen(port);
  console.log(`pilot API on http://localhost:${port}/api/v1/catalyst-pilot`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
