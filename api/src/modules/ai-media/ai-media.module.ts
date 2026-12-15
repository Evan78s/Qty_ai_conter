import { Module } from '@nestjs/common';
import { AiMediaController } from './ai-media.controller';
import { AiMediaService } from '../../common/ai-media';

@Module({ controllers: [AiMediaController], providers: [AiMediaService], exports: [AiMediaService] })
export class AiMediaModule {}
