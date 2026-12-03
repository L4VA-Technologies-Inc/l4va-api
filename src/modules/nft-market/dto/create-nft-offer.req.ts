import { ApiProperty } from '@nestjs/swagger';
import { IsNumberString, IsObject, IsString } from 'class-validator';

import type { SeaportSignedOrderJson } from '@/modules/opensea/seaport';

export class CreateNftOfferReq {
  @ApiProperty({ description: 'ERC-721 contract of the vault NFT' })
  @IsString()
  nftContract: string;

  @ApiProperty({ description: 'Token id' })
  @IsNumberString()
  tokenId: string;

  @ApiProperty({
    description: 'Signed Seaport 1.6 order: { parameters: OrderComponents (with counter), signature }',
  })
  @IsObject()
  order: SeaportSignedOrderJson;
}

export class ImportOpenSeaOfferReq {
  @ApiProperty({ description: 'OpenSea order hash of the offer' })
  @IsString()
  orderHash: string;

  @ApiProperty()
  @IsString()
  nftContract: string;

  @ApiProperty()
  @IsNumberString()
  tokenId: string;
}
