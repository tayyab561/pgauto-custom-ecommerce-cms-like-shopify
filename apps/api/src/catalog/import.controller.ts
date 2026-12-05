import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Actor } from '@pgautohub/shared';
import { ImportService } from './import.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';

const MAX_CSV_BYTES = 20 * 1024 * 1024;

@Controller('imports')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class ImportController {
  constructor(private readonly imports: ImportService) {}

  @Get()
  @RequirePermission('product:read')
  list(@CurrentActor() actor: Actor) {
    return this.imports.list(actor);
  }

  @Get('export.csv')
  @RequirePermission('product:read')
  @Header('content-type', 'text/csv; charset=utf-8')
  @Header('content-disposition', 'attachment; filename="products.csv"')
  export(@CurrentActor() actor: Actor) {
    return this.imports.exportCsv(actor);
  }

  @Get(':id')
  @RequirePermission('product:read')
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.imports.get(actor, id);
  }

  /** Returns immediately; analysis runs in the worker and produces a preview. */
  @Post()
  @RequirePermission('product:write')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_CSV_BYTES } }))
  start(
    @CurrentActor() actor: Actor,
    @UploadedFile() file: { originalname: string; buffer: Buffer } | undefined,
  ) {
    if (!file) {
      throw new BadRequestException(
        'No file uploaded — send multipart/form-data with a "file" field',
      );
    }
    return this.imports.startImport(actor, file);
  }

  @Post(':id/apply')
  @RequirePermission('product:write')
  apply(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.imports.requestApply(actor, id);
  }
}
