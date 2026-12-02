import { Module } from '@nestjs/common';
import { AiAssistantController } from './ai-assistant.controller';
import { AuditService } from '../../common/audit.service';

@Module({ controllers: [AiAssistantController], providers: [AuditService] })
export class AiAssistantModule {}
