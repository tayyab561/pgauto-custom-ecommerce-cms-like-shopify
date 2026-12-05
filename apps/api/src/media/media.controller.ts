import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  listMediaQuerySchema,
  updateMediaSchema,
  uploadMediaSchema,
  MAX_UPLOAD_BYTES,
  type Actor,
  type ListMediaQuery,
  type UploadMediaInput,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { MediaService } from './media.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';

@Controller('media')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Get()
  @RequirePermission('product:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listMediaQuerySchema)) query: ListMediaQuery,
  ) {
    return this.media.list(actor, query);
  }

  @Post()
  @RequirePermission('product:write')
  // multer holds the file in memory; the size cap here is a first line of
  // defence so a huge upload is rejected before it is fully buffered.
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  upload(
    @CurrentActor() actor: Actor,
    @UploadedFile() file: { originalname: string; buffer: Buffer } | undefined,
    @Body(new ZodBody(uploadMediaSchema)) body: UploadMediaInput,
  ) {
    if (!file) {
      throw new BadRequestException(
        'No file uploaded — send multipart/form-data with a "file" field',
      );
    }
    return this.media.upload(actor, file, { alt: body.alt ?? undefined, folder: body.folder });
  }

  @Get(':id/original-url')
  @RequirePermission('product:read')
  async originalUrl(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return { url: await this.media.signedOriginalUrl(actor, id) };
  }

  @Patch(':id')
  @RequirePermission('product:write')
  update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(updateMediaSchema)) body: { alt?: string | null; folder?: string },
  ) {
    return this.media.update(actor, id, body);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('product:delete')
  remove(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<void> {
    return this.media.remove(actor, id);
  }
}
