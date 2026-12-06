import {
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  feedRunIdSchema,
  listFeedRunsQuerySchema,
  type Actor,
  type ListFeedRunsQuery,
} from '@pgautohub/shared';
import { ZodBody, ZodQuery } from '../common/zod-body.pipe';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RateLimitGuard } from '../auth/guards/rate-limit.guard';
import { CurrentActor, RateLimit, RequirePermission } from '../auth/decorators';
import { basicAuthMatches, feedCredentials } from './feed-config';
import { GmcFeedService } from './gmc-feed.service';

const runId = new ZodBody(feedRunIdSchema);

/** Admin view of feed runs (M9). Permissions checked here and again in the service. */
@Controller('feeds/gmc/runs')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class FeedRunsController {
  constructor(private readonly feeds: GmcFeedService) {}

  @Get()
  @RequirePermission('feed:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(listFeedRunsQuerySchema)) query: ListFeedRunsQuery,
  ) {
    return this.feeds.listRuns(actor, query);
  }

  @Get(':id')
  @RequirePermission('feed:read')
  get(@CurrentActor() actor: Actor, @Param('id', runId) id: string) {
    return this.feeds.getRun(actor, id);
  }

  /** Queues a generation; the worker builds, checks and publishes it. */
  @Post()
  @HttpCode(202)
  @RequirePermission('feed:publish')
  generate(@CurrentActor() actor: Actor) {
    return this.feeds.requestGeneration(actor);
  }

  /** Publishes a halted run on purpose (newest run only, within a day). */
  @Post(':id/publish')
  @HttpCode(200)
  @RequirePermission('feed:publish')
  publish(@CurrentActor() actor: Actor, @Param('id', runId) id: string) {
    return this.feeds.acknowledge(actor, id);
  }
}

/**
 * What Merchant Center's scheduled fetch downloads: the served feed's stored
 * XML, never built in the request. HTTP Basic auth (GMC_FEED_USERNAME /
 * GMC_FEED_PASSWORD, set in Merchant Center's fetch settings); with no
 * credentials configured the endpoint doesn't exist (404).
 */
@Controller('feeds')
@UseGuards(RateLimitGuard)
export class GmcFeedFetchController {
  constructor(private readonly feeds: GmcFeedService) {}

  @Get('gmc.xml')
  @RateLimit({ scope: 'gmc-feed', limit: 60, windowSeconds: 3600 })
  async fetch(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const credentials = feedCredentials();
    if (!credentials) throw new NotFoundException();
    if (!basicAuthMatches(req.headers.authorization, credentials)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="feed", charset="UTF-8"');
      throw new UnauthorizedException();
    }
    const served = await this.feeds.servedFeed();
    if (!served) throw new NotFoundException('No feed has been published yet');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    if (served.run.publishedAt)
      res.setHeader('Last-Modified', served.run.publishedAt.toUTCString());
    // StreamableFile: a bare Buffer would be serialized as JSON.
    return new StreamableFile(served.xml, { type: 'application/xml; charset=utf-8' });
  }
}
