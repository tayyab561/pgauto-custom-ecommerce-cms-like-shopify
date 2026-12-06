import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InventoryModule } from '../inventory/inventory.module';
import { FeedRunsController, GmcFeedFetchController } from './feeds.controller';
import { GmcFeedListener } from './gmc-feed.listener';
import { GmcFeedService } from './gmc-feed.service';

/** M9: the Google Merchant Center feed (docs/modules/gmc-feed.md). */
@Module({
  imports: [AuthModule, InventoryModule],
  controllers: [FeedRunsController, GmcFeedFetchController],
  providers: [GmcFeedService, GmcFeedListener],
  exports: [GmcFeedService],
})
export class FeedsModule {}
