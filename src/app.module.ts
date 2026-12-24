import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SentryModule, SentryGlobalFilter } from '@sentry/nestjs/setup';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { SentryInterceptor } from './common/interceptors/sentry.interceptor';
import { SentryMonitoringService } from './common/services/sentry-monitoring.service';
import { AuthModule } from './modules/auth/auth.module';
import { CatalystPilotModule } from './modules/catalyst-pilot/catalyst-pilot.module';
import { ChatModule } from './modules/chat/chat.module';
import { CompetitionModule } from './modules/competition/competition.module';
import { DexHunterModule } from './modules/dexhunter/dexhunter.module';
import { DiagnosticModule } from './modules/diagnostics/diagnostic.module';
import { DistributionModule } from './modules/distribution/distribution.module';
import { JwtGlobalModule } from './modules/globals/jwt_global_module/jwt_global.module';
import { SystemSettingsModule } from './modules/globals/system-settings';
import { GoogleCloudModule } from './modules/google_cloud/google-cloud.module';
import { GoogleCloudStorageModule } from './modules/google_cloud/google_bucket/bucket.module';
import { MarketModule } from './modules/market/market.module';
import { PriceModule } from './modules/price/price.module';
import { TaptoolsModule } from './modules/taptools/taptools.module';
import { UsersModule } from './modules/users/users.module';
import { ClaimsModule } from './modules/vaults/claims/claims.module';
import { AcquireModule } from './modules/vaults/phase-management/acquire/acquire.module';
import { ContributionModule } from './modules/vaults/phase-management/contribution/contribution.module';
import { GovernanceModule } from './modules/vaults/phase-management/governance/governance.module';
import { TransactionsModule } from './modules/vaults/processing-tx/offchain-tx/transactions.module';
import { BlockchainModule } from './modules/vaults/processing-tx/onchain/blockchain.module';
import { TreasureWalletModule } from './modules/vaults/treasure/treasure-wallet.module';
import { VaultsModule } from './modules/vaults/vaults.module';
import { VyfiModule } from './modules/vyfi/vyfi.module';
import { WayUpModule } from './modules/wayup/wayup.module';

import { AiModule } from '@/modules/ai/ai.module';
import { AlertsModule } from '@/modules/alerts/alerts.module';
import { BurnLockModule } from '@/modules/burn-lock/burn-lock.module';
import { CardanoBuybackModule } from '@/modules/cardano-buyback/cardano-buyback.module';
import { EnvCheckModule } from '@/modules/env-check/env-check.module';
import { FeeKeeperModule } from '@/modules/fee-keeper/fee-keeper.module';
import { NotificationModule } from '@/modules/notification/notification.module';
import { OgModule } from '@/modules/og/og.module';
import { PresetsModule } from '@/modules/presets/presets.module';
import { RewardsModule } from '@/modules/rewards/rewards.module';
import { StakeModule } from '@/modules/stake/stake.module';
import { SupportModule } from '@/modules/support/support.module';
import { TokensModule } from '@/modules/tokens/tokens.module';
import { UniswapModule } from '@/modules/uniswap/uniswap.module';
import { AssetsModule } from '@/modules/vaults/assets/assets.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    ScheduleModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      // ENV_FILE lets a second local stack (e.g. Robinhood mainnet) run from its own file.
      envFilePath: process.env.ENV_FILE || '.env',
    }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        connection: {
          host: configService.get<string>('REDIS_HOST'),
          // Fixed at 6379 unless overridden; REDIS_PORT can be a host-mapped port that Bull must not use.
          port: Number(configService.get<string>('BULL_REDIS_PORT') ?? 6379),
          role: 'master',
          password: configService.get<string>('REDIS_PASSWORD'),
          db: Number(configService.get<string>('REDIS_DB') ?? 0),
        },
      }),
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres' as const,
        host: configService.get<string>('DB_HOST'),
        port: parseInt(configService.get<string>('DB_PORT', '5432'), 10),
        username: configService.get<string>('DB_USERNAME'),
        password: configService.get<string>('DB_PASSWORD'),
        database: configService.get<string>('DB_NAME'),
        synchronize: false,
        entities: [__dirname + '/database/core/**/*.entity{.ts,.js}', __dirname + '/database/**/*.entity{.ts,.js}'],
        autoLoadEntities: true,
        namingStrategy: new SnakeNamingStrategy(),
      }),
    }),
    ThrottlerModule.forRoot({
      throttlers: [
        {
          ttl: 60000,
          limit: 150,
        },
      ],
    }),
    JwtGlobalModule,
    SystemSettingsModule,
    PriceModule,
    CatalystPilotModule,
    AuthModule,
    AiModule,
    AlertsModule,
    EnvCheckModule,
    SupportModule,
    AssetsModule,
    BlockchainModule,
    VaultsModule,
    UsersModule,
    GoogleCloudStorageModule,
    ContributionModule,
    AcquireModule,
    TransactionsModule,
    DistributionModule,
    DiagnosticModule,
    ClaimsModule,
    VyfiModule,
    TaptoolsModule,
    CompetitionModule,
    MarketModule,
    GovernanceModule,
    NotificationModule,
    ChatModule,
    GoogleCloudModule,
    TreasureWalletModule,
    DexHunterModule,
    WayUpModule,
    EventEmitterModule.forRoot(),
    PresetsModule,
    BurnLockModule,
    CardanoBuybackModule,
    OgModule,
    RewardsModule,
    StakeModule,
    TokensModule,
    UniswapModule,
    FeeKeeperModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    SentryMonitoringService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: SentryInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: SentryGlobalFilter,
    },
  ],
})
export class AppModule {}
