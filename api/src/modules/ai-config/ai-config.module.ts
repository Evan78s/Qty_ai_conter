import { Module } from '@nestjs/common';
import { AiConfigController } from './ai-config.controller';
import { AuditService } from '../../common/audit.service';
import { FeishuService } from '../../common/feishu.service';
import { AiKnowledgeService } from '../../common/ai-knowledge.service';

@Module({ controllers: [AiConfigController], providers: [AuditService, FeishuService, AiKnowledgeService] })
export class AiConfigModule {}
