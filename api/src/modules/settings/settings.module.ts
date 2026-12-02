import { Module } from '@nestjs/common';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';
import { AuditService } from '../../common/audit.service';
import { FeishuService } from '../../common/feishu.service';

@Module({
  controllers: [SettingsController],
  providers: [SettingsService, AuditService, FeishuService],
})
export class SettingsModule {}
