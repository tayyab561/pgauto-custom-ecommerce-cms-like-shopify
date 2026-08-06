import { Module, forwardRef } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { SessionService } from './session.service';
import { AdminAuthService } from './admin-auth.service';
import { CustomerAuthService } from './customer-auth.service';
import { AdminUsersService } from './admin-users.service';
import { AdminAuthController } from './admin-auth.controller';
import { CustomerAuthController } from './customer-auth.controller';
import { AdminUsersController } from './admin-users.controller';
import { AdminSessionGuard } from './guards/admin-session.guard';
import { CustomerSessionGuard } from './guards/customer-session.guard';
import { PermissionsGuard } from './guards/permissions.guard';
import { RateLimitGuard } from './guards/rate-limit.guard';

@Module({
  imports: [forwardRef(() => AuditModule)],
  controllers: [AdminAuthController, CustomerAuthController, AdminUsersController],
  providers: [
    SessionService,
    AdminAuthService,
    CustomerAuthService,
    AdminUsersService,
    AdminSessionGuard,
    CustomerSessionGuard,
    PermissionsGuard,
    RateLimitGuard,
  ],
  exports: [SessionService, AdminAuthService, CustomerAuthService, AdminUsersService],
})
export class AuthModule {}
