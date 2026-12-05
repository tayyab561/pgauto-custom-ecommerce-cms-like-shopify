import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { InfraModule } from './common/infra.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { CatalogModule } from './catalog/catalog.module';
import { MediaModule } from './media/media.module';

@Module({
  imports: [InfraModule, AuditModule, AuthModule, CatalogModule, MediaModule, HealthModule],
})
export class AppModule {}
