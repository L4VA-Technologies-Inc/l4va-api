import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { CreateNftOfferReq, ImportOpenSeaOfferReq } from './dto/create-nft-offer.req';
import { NftMarketService } from './nft-market.service';

import { AuthGuard } from '@/modules/auth/auth.guard';
import { AuthRequest } from '@/modules/auth/dto/auth-user.interface';

@ApiTags('nft-market')
@Controller()
export class NftMarketController {
  constructor(private readonly nftMarket: NftMarketService) {}

  @Get('nft-market/config')
  @ApiOperation({ summary: 'Seaport / WETH / adapter config for signing offers' })
  getConfig() {
    return this.nftMarket.getConfig();
  }

  @Get('nft-market/price/:nftContract/:tokenId')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Floor, recent sales, best OpenSea offer and conservative price' })
  getMarket(@Param('nftContract') nftContract: string, @Param('tokenId') tokenId: string) {
    // Auth + strict params: each new (contract, token) pair costs OpenSea API quota.
    if (!/^0x[0-9a-fA-F]{40}$/.test(nftContract) || !/^\d{1,78}$/.test(tokenId)) {
      throw new BadRequestException('Invalid NFT');
    }
    return this.nftMarket.getMarket(nftContract, tokenId);
  }

  @Get('vaults/:vaultId/nft-offers')
  @ApiOperation({ summary: 'Offers on the vault NFTs, with market comparison' })
  list(
    @Param('vaultId', ParseUUIDPipe) vaultId: string,
    @Query('nftContract') nftContract?: string,
    @Query('tokenId') tokenId?: string,
    @Query('status') status?: string
  ) {
    return this.nftMarket.listOffers(vaultId, { nftContract, tokenId, status });
  }

  @Get('vaults/:vaultId/nft-market/fees')
  @ApiOperation({ summary: 'Trade fee of the vault and OpenSea fee / royalties of a collection (bps)' })
  fees(@Param('vaultId', ParseUUIDPipe) vaultId: string, @Query('nftContract') nftContract?: string) {
    return this.nftMarket.getTradeFees(vaultId, nftContract);
  }

  @Get('vaults/:vaultId/nft-listings')
  @ApiOperation({ summary: 'Fixed-price OpenSea listings of the vault NFTs (status: active | sold | cancelled)' })
  listingsOf(@Param('vaultId', ParseUUIDPipe) vaultId: string, @Query('status') status?: string) {
    const allowed = ['active', 'sold', 'cancelled'];
    return this.nftMarket.listListings(vaultId, allowed.includes(status ?? '') ? (status as any) : undefined);
  }

  @Get('vaults/:vaultId/bought-nfts')
  @ApiOperation({ summary: 'NFTs the vault bought through the marketplace and still holds' })
  bought(@Param('vaultId', ParseUUIDPipe) vaultId: string) {
    return this.nftMarket.listBoughtNfts(vaultId);
  }

  @Post('vaults/:vaultId/nft-offers')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Submit a signed Seaport WETH offer for a vault NFT' })
  create(@Req() req: AuthRequest, @Param('vaultId', ParseUUIDPipe) vaultId: string, @Body() body: CreateNftOfferReq) {
    return this.nftMarket.createOffer(vaultId, body, req.user.sub);
  }

  @Post('vaults/:vaultId/nft-offers/opensea')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Import a live OpenSea offer for a vault NFT so it can be voted on' })
  importOpenSea(@Param('vaultId', ParseUUIDPipe) vaultId: string, @Body() body: ImportOpenSeaOfferReq) {
    return this.nftMarket.importOpenSeaOffer(vaultId, body.orderHash, body.nftContract, body.tokenId);
  }

  @Delete('vaults/:vaultId/nft-offers/:offerId')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Withdraw your offer (off-chain; cancel on Seaport to revoke the signature)' })
  cancel(
    @Req() req: AuthRequest,
    @Param('vaultId', ParseUUIDPipe) vaultId: string,
    @Param('offerId', ParseUUIDPipe) offerId: string
  ) {
    return this.nftMarket.cancelOffer(vaultId, offerId, req.user.sub, req.user.address);
  }
}
