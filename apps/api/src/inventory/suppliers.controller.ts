import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  listSyncRunsQuerySchema,
  supplierProfileConfigSchema,
  type Actor,
  type ListSyncRunsQuery,
  type SupplierProfileConfig,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';
import { SupplierProfilesService } from './supplier-profiles.service';
import { SupplierSyncService } from './supplier-sync.service';

const MAX_SUPPLIER_FILE_BYTES = 20 * 1024 * 1024;

@Controller('suppliers')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class SuppliersController {
  constructor(
    private readonly profiles: SupplierProfilesService,
    private readonly sync: SupplierSyncService,
  ) {}

  @Get()
  @RequirePermission('supplier:read')
  list(@CurrentActor() actor: Actor) {
    return this.profiles.listSuppliers(actor);
  }

  @Get(':id/profile')
  @RequirePermission('supplier:read')
  profile(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.profiles.getProfile(actor, id);
  }

  @Put(':id/profile')
  @RequirePermission('supplier:write')
  putProfile(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(supplierProfileConfigSchema)) body: SupplierProfileConfig,
  ) {
    return this.profiles.putProfile(actor, id, body);
  }

  /** Returns immediately; the dry run happens in the worker. */
  @Post(':id/sync-runs')
  @RequirePermission('supplier:sync')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_SUPPLIER_FILE_BYTES } }))
  startSync(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @UploadedFile() file: { originalname: string; buffer: Buffer } | undefined,
  ) {
    if (!file) {
      throw new BadRequestException(
        'No file uploaded — send multipart/form-data with a "file" field',
      );
    }
    return this.sync.start(actor, id, file);
  }
}

@Controller('sync-runs')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class SyncRunsController {
  constructor(private readonly sync: SupplierSyncService) {}

  @Get()
  @RequirePermission('supplier:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listSyncRunsQuerySchema)) query: ListSyncRunsQuery,
  ) {
    return this.sync.list(actor, query);
  }

  @Get(':id')
  @RequirePermission('supplier:read')
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.sync.get(actor, id);
  }

  @Post(':id/apply')
  @RequirePermission('supplier:sync')
  apply(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.sync.requestApply(actor, id);
  }

  @Post(':id/rollback')
  @RequirePermission('supplier:sync')
  rollback(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.sync.requestRollback(actor, id);
  }
}
