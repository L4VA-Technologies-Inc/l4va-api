import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { NftMarketController } from './nft-market.controller';
import { NftMarketService } from './nft-market.service';

import { EvmContribution } from '@/database/evm-contribution.entity';
import { EvmExternalPosition } from '@/database/evm-external-position.entity';
import { EvmNftOffer } from '@/database/evm-nft-offer.entity';
import { TokenVerification } from '@/database/token-verification.entity';
import { Vault } from '@/database/vault.entity';
import { OpenSeaModule } from '@/modules/opensea/opensea.module';
import { SnapshotModule } from '@/modules/vaults/phase-management/governance/snapshot.module';
import { BlockchainModule } from '@/modules/vaults/processing-tx/onchain/blockchain.module';

/** Robinhood NFT marketplace: offers on vault NFTs and NFT buy/sell proposal execution (Seaport 1.6). */
@Module({
  imports: [
    TypeOrmModule.forFeature([Vault, EvmNftOffer, EvmExternalPosition, EvmContribution, TokenVerification]),
    OpenSeaModule,
    SnapshotModule,
    BlockchainModule,
  ],
  controllers: [NftMarketController],
  providers: [NftMarketService],
  exports: [NftMarketService],
})
export class NftMarketModule {}
