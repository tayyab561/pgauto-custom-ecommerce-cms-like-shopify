import { Global, Module, forwardRef } from '@nestjs/common';
import { AuditService } from './audit.service';
import { AuditController } from './audit.controller';
import { AuthModule } from '../auth/auth.module';

/**
 * Global so every service can record to the trail without importing this
 * module. The AuthModule import is for AuditController's session guard;
 * forwardRef because AuthModule's services depend on AuditService in turn.
 */
@Global()
@Module({
  imports: [forwardRef(() => AuthModule)],
  controllers: [AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
