import { Module } from '@nestjs/common';
import { GoogleAdsController } from './google-ads.controller';
import { GoogleAdsService } from './google-ads.service';
import { AuditService } from '../../common/audit.service';

@Module({
  controllers: [GoogleAdsController],
  providers: [GoogleAdsService, AuditService],
})
export class GoogleAdsModule {}
