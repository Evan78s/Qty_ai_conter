import { Module } from '@nestjs/common';
import { AgentSkillsController } from './agent-skills.controller';
import { AuditService } from '../../common/audit.service';

@Module({ controllers: [AgentSkillsController], providers: [AuditService] })
export class AgentSkillsModule {}
