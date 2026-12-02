import { Module } from '@nestjs/common';
import { BizController } from './biz.controller';
import { BizRemoteController } from './biz-remote.controller';
import { AuditService } from '../../common/audit.service';
import { FeishuService } from '../../common/feishu.service';

@Module({
  controllers: [BizController, BizRemoteController],
  providers: [AuditService, FeishuService],
})
export class BizModule {}
