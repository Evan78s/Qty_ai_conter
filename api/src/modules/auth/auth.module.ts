import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { PasswordResetService } from './password-reset.service';
import { PasswordResetController } from './password-reset.controller';
import { AuditService } from '../../common/audit.service';

@Module({
  controllers: [AuthController, PasswordResetController],
  providers: [AuthService, PasswordResetService, AuditService],
  exports: [AuthService],
})
export class AuthModule {}
