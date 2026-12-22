import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { NftMarketController } from './nft-market.controller';
import { NftMarketService } from './nft-market.service';

import { Asset } from '@/database/asset.entity';
import { EvmContribution } from '@/database/evm-contribution.entity';
import { EvmExternalPosition } from '@/database/evm-external-position.entity';
import { EvmNftListing } from '@/database/evm-nft-listing.entity';
import { EvmNftOffer } from '@/database/evm-nft-offer.entity';
import { TokenVerification } from '@/database/token-verification.entity';
import { Vault } from '@/database/vault.entity';
import { OpenSeaModule } from '@/modules/opensea/opensea.module';
import { PriceModule } from '@/modules/price/price.module';
import { SnapshotModule } from '@/modules/vaults/phase-management/governance/snapshot.module';
import { BlockchainModule } from '@/modules/vaults/processing-tx/onchain/blockchain.module';

/** Robinhood NFT marketplace: offers on vault NFTs and NFT buy/sell proposal execution (Seaport 1.6). */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Vault,
      Asset,
      EvmNftOffer,
      EvmNftListing,
      EvmExternalPosition,
      EvmContribution,
      TokenVerification,
    ]),
    OpenSeaModule,
    SnapshotModule,
    BlockchainModule,
    PriceModule,
  ],
  controllers: [NftMarketController],
  providers: [NftMarketService],
  exports: [NftMarketService],
})
export class NftMarketModule {}
