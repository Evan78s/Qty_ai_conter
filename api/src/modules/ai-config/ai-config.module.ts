import { Module } from '@nestjs/common';
import { AiConfigController } from './ai-config.controller';
import { AuditService } from '../../common/audit.service';
import { FeishuService } from '../../common/feishu.service';
import { AiKnowledgeService } from '../../common/ai-knowledge.service';
import { AiMediaModule } from '../ai-media/ai-media.module';

@Module({ imports: [AiMediaModule], controllers: [AiConfigController], providers: [AuditService, FeishuService, AiKnowledgeService] })
export class AiConfigModule {}
