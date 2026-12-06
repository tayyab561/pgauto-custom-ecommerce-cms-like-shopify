import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { FeedRun, Prisma } from '@pgautohub/db';
import {
  FEED_REPORT_SAMPLE,
  JOB_NAMES,
  QUEUE_NAMES,
  buildGmcItem,
  detectFeedAnomalies,
  diffGmcItems,
  gmcItemListSchema,
  isEmptyDiff,
  renderGmcXml,
  type Actor,
  type FeedRunReport,
  type GmcIssue,
  type GmcItem,
  type ListFeedRunsQuery,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { QueueService } from '../common/queue.service';
import { StorageService } from '../common/storage.service';
import { AuditService } from '../audit/audit.service';
import { AvailabilityService } from '../inventory/availability.service';
import { feedRequiresHttps, feedSiteUrl, feedStoreName } from './feed-config';

/** Products read per page while building, so a build never loads the catalog at once. */
const BUILD_PAGE = 250;
/** Files of runs older than this are deleted (the served run's never are). */
const FILE_RETENTION_DAYS = 30;
const FEED_PREFIX = 'feeds/gmc';
const LOCK = 'gmc-feed';

export interface CollectedFeed {
  items: GmcItem[];
  issues: GmcIssue[];
  excludedCount: number;
}

type Trigger = 'change' | 'schedule' | 'manual';

/**
 * The Google Merchant Center feed (M9; docs/modules/gmc-feed.md).
 *
 * The one-truth rule (architecture.md): an item's price and availability
 * come from `AvailabilityService.forVariants` — the call the product page
 * makes — and are rendered through the same shared offer helpers as the
 * page's JSON-LD. Nothing here reads stock levels, costs, suppliers or
 * warehouses. Visibility is the storefront's: ACTIVE, published in the past,
 * and a variant with an offer (a refreshed snapshot that isn't UNAVAILABLE).
 *
 * `generate` runs only in the worker (`feeds.generate-gmc`): build → validate
 * → diff against the served feed → anomaly check → publish, or halt and keep
 * serving the previous feed. HTTP only reads the stored XML.
 */
@Injectable()
export class GmcFeedService {
  private readonly logger = new Logger(GmcFeedService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
    private readonly queue: QueueService,
    private readonly storage: StorageService,
    private readonly availability: AvailabilityService,
  ) {}

  // -------------------------------------------------------------------------
  // Building
  // -------------------------------------------------------------------------

  /**
   * Every feed item for the visible catalog (or the named products — tests
   * and diagnostics). A fixed number of queries per page of products.
   */
  async collect(scope: { productIds?: string[] } = {}): Promise<CollectedFeed> {
    const siteUrl = feedSiteUrl();
    const requireHttps = feedRequiresHttps();
    const categories = await this.prisma.category.findMany({ select: { slug: true, name: true } });
    const categoryName = new Map(categories.map((c) => [c.slug, c.name]));

    const items: GmcItem[] = [];
    const issues: GmcIssue[] = [];
    let excludedCount = 0;
    let cursor: string | undefined;
    const now = new Date();

    for (;;) {
      const products = await this.prisma.product.findMany({
        where: {
          status: 'ACTIVE',
          publishedAt: { lte: now },
          ...(scope.productIds ? { id: { in: scope.productIds } } : {}),
        },
        orderBy: { id: 'asc' },
        take: BUILD_PAGE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        select: {
          id: true,
          slug: true,
          title: true,
          description: true,
          brand: { select: { name: true } },
          categories: { select: { category: { select: { slug: true, path: true } } } },
          variants: {
            orderBy: [{ position: 'asc' }, { sku: 'asc' }],
            select: {
              id: true,
              sku: true,
              gtin: true,
              mpn: true,
              optionValues: {
                select: {
                  optionValue: {
                    select: { value: true, optionType: { select: { name: true, position: true } } },
                  },
                },
              },
            },
          },
          images: {
            orderBy: [{ position: 'asc' }, { id: 'asc' }],
            select: {
              variantId: true,
              mediaAsset: {
                select: {
                  derivatives: { select: { format: true, width: true, storageKey: true } },
                },
              },
            },
          },
        },
      });
      if (products.length === 0) break;
      cursor = products[products.length - 1]!.id;

      const snapshots = await this.availability.forVariants(
        products.flatMap((product) => product.variants.map((variant) => variant.id)),
      );

      for (const product of products) {
        const productType = categoryTrail(product.categories, categoryName);
        const imageUrl = (
          derivatives: Array<{ format: string; width: number; storageKey: string }>,
        ) => {
          // The largest WebP derivative: Merchant Center accepts WebP, and
          // originals are never public (media.md).
          const best = derivatives
            .filter((d) => d.format === 'webp')
            .sort((a, b) => b.width - a.width)[0];
          return best ? this.storage.publicUrl(best.storageKey) : null;
        };
        for (const variant of product.variants) {
          const snapshot = snapshots.get(variant.id)!;
          // The variant's own images first, then the product's shared ones.
          const images = [
            ...product.images.filter((image) => image.variantId === variant.id),
            ...product.images.filter((image) => image.variantId === null),
          ]
            .map((image) => imageUrl(image.mediaAsset.derivatives))
            .filter((url): url is string => url !== null);
          const optionLabel =
            [...variant.optionValues]
              .sort(
                (a, b) =>
                  a.optionValue.optionType.position - b.optionValue.optionType.position ||
                  a.optionValue.optionType.name.localeCompare(b.optionValue.optionType.name),
              )
              .map((link) => link.optionValue.value)
              .join(' / ') || null;

          const result = buildGmcItem(
            {
              siteUrl,
              product: {
                id: product.id,
                slug: product.slug,
                title: product.title,
                description: product.description,
                brand: product.brand?.name ?? null,
                productType,
                variantCount: product.variants.length,
              },
              variant: {
                id: variant.id,
                sku: variant.sku,
                gtin: variant.gtin,
                mpn: variant.mpn,
                optionLabel,
              },
              snapshot: {
                status: snapshot.status,
                priceMinor: snapshot.priceMinor,
                currency: snapshot.currency,
                minQuantity: snapshot.minQuantity,
              },
              images: [...new Set(images)],
            },
            { requireHttps },
          );
          if (result.kind === 'not_offered') continue;
          issues.push(...result.issues);
          if (result.kind === 'excluded') excludedCount += 1;
          else items.push(result.item);
        }
      }
      if (products.length < BUILD_PAGE) break;
    }

    items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { items, issues, excludedCount };
  }

  // -------------------------------------------------------------------------
  // Generation (worker only)
  // -------------------------------------------------------------------------

  /** One generation run. Throws after recording a FAILED run, so the queue retries. */
  async generate(trigger: Trigger, actor: Actor): Promise<FeedRun> {
    this.authz.require(actor, 'feed:publish');
    try {
      return await this.generateOnce(trigger, actor);
    } catch (err) {
      const note = err instanceof Error ? err.message : String(err);
      const failed = await this.prisma.feedRun.create({
        data: {
          status: 'FAILED',
          trigger,
          failureNote: note.slice(0, 1000),
          ...actorFields(actor),
        },
      });
      this.logger.error(`GMC feed generation failed (${failed.id}): ${note}`);
      this.events.emit('feed.generated', { feedRunId: failed.id, status: 'FAILED', itemCount: 0 });
      throw err;
    }
  }

  private async generateOnce(trigger: Trigger, actor: Actor): Promise<FeedRun> {
    const built = await this.collect();
    const served = await this.servedRun();
    const previous = served ? await this.readItems(served) : [];
    const diff = diffGmcItems(previous, built.items);
    const anomalies = detectFeedAnomalies({
      previousCount: previous.length,
      diff,
      nextCount: built.items.length,
      excludedCount: built.excludedCount,
    });
    const halted = anomalies.some((a) => a.severity === 'halt');
    const counts = {
      itemCount: built.items.length,
      excludedCount: built.excludedCount,
      warningCount: built.issues.filter((i) => i.severity === 'warning').length,
      addedCount: diff.added.length,
      removedCount: diff.removed.length,
      changedCount: diff.changed.length,
    };

    // Nothing to tell Google: record that the check ran, store nothing.
    if (served && !halted && isEmptyDiff(diff)) {
      const run = await this.inLock(served.id, (tx) =>
        tx.feedRun.create({
          data: {
            status: 'UNCHANGED',
            trigger,
            ...counts,
            comparedWithId: served.id,
            ...actorFields(actor),
          },
        }),
      );
      this.events.emit('feed.generated', {
        feedRunId: run.id,
        status: 'UNCHANGED',
        itemCount: run.itemCount,
      });
      return run;
    }

    const xml = Buffer.from(
      renderGmcXml(
        {
          title: feedStoreName(),
          link: feedSiteUrl(),
          description: `${feedStoreName()} product feed`,
        },
        built.items,
      ),
      'utf8',
    );
    const stem = `${FEED_PREFIX}/${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
    const storageKey = `${stem}.xml`;
    const itemsKey = `${stem}.json`;
    await this.storage.put(storageKey, xml, 'application/xml; charset=utf-8');
    await this.storage.put(
      itemsKey,
      Buffer.from(JSON.stringify(built.items), 'utf8'),
      'application/json',
    );

    const report: FeedRunReport = {
      issues: built.issues.slice(0, FEED_REPORT_SAMPLE),
      diff: {
        added: diff.added.slice(0, FEED_REPORT_SAMPLE),
        removed: diff.removed.slice(0, FEED_REPORT_SAMPLE),
        changed: diff.changed.slice(0, FEED_REPORT_SAMPLE),
        wentOutOfStock: diff.wentOutOfStock.slice(0, FEED_REPORT_SAMPLE),
        priceSwings: diff.priceSwings.slice(0, FEED_REPORT_SAMPLE),
      },
      anomalies,
      comparedWith: served?.id ?? null,
    };
    const status = halted ? 'HALTED' : 'PUBLISHED';

    const run = await this.inLock(served?.id ?? null, async (tx) => {
      const created = await tx.feedRun.create({
        data: {
          status,
          trigger,
          ...counts,
          anomalies: anomalies as unknown as Prisma.InputJsonValue,
          report: report as unknown as Prisma.InputJsonValue,
          storageKey,
          itemsKey,
          checksum: createHash('sha256').update(xml).digest('hex'),
          bytes: xml.length,
          comparedWithId: served?.id ?? null,
          publishedAt: halted ? null : new Date(),
          ...actorFields(actor),
        },
      });
      await this.audit.record(
        {
          actor,
          action: halted ? 'feed.halted' : 'feed.published',
          subjectType: 'feed_run',
          subjectId: created.id,
          after: {
            status,
            itemCount: counts.itemCount,
            addedCount: counts.addedCount,
            removedCount: counts.removedCount,
            changedCount: counts.changedCount,
            anomalies: anomalies.map((a) => a.kind),
          },
        },
        tx,
      );
      return created;
    });

    this.events.emit('feed.generated', { feedRunId: run.id, status, itemCount: run.itemCount });
    const kinds = (severity: 'halt' | 'warn') => anomalies.filter((a) => a.severity === severity);
    if (halted) {
      this.logger.warn(
        `GMC feed halted (${run.id}): ${kinds('halt')
          .map((a) => a.message)
          .join(' ')}`,
      );
      this.events.emit('feed.halted', {
        feedRunId: run.id,
        kinds: anomalies.map((a) => a.kind),
        anomalies: anomalies.map((a) => a.message),
      });
    } else {
      this.events.emit('feed.published', {
        feedRunId: run.id,
        itemCount: run.itemCount,
        acknowledged: false,
      });
      if (kinds('warn').length > 0) {
        this.events.emit('feed.warned', {
          feedRunId: run.id,
          kinds: kinds('warn').map((a) => a.kind),
          anomalies: kinds('warn').map((a) => a.message),
        });
      }
      await this.pruneFiles(run.id);
    }
    return run;
  }

  /**
   * Runs `write` under the feed lock, after checking the served feed is still
   * the one this build was compared with. If another publish got in between,
   * the comparison is stale: throw, and the queue's retry rebuilds.
   */
  private async inLock<T>(
    comparedWithId: string | null,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))::text`;
      const served = await this.servedRun(tx);
      if ((served?.id ?? null) !== comparedWithId) {
        throw new Error('The served feed changed while this one was being built; retrying');
      }
      return write(tx);
    });
  }

  // -------------------------------------------------------------------------
  // Reads and admin actions
  // -------------------------------------------------------------------------

  /** The run being served: the PUBLISHED run published last. */
  async servedRun(client: Prisma.TransactionClient = this.prisma): Promise<FeedRun | null> {
    return client.feedRun.findFirst({
      where: { status: 'PUBLISHED' },
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
    });
  }

  /** The served XML, for Merchant Center's fetch. Null when nothing has been published. */
  async servedFeed(): Promise<{ xml: Buffer; run: FeedRun } | null> {
    const run = await this.servedRun();
    if (!run?.storageKey) return null;
    return { xml: await this.storage.get(run.storageKey), run };
  }

  private async readItems(run: FeedRun): Promise<GmcItem[]> {
    if (!run.itemsKey) throw new Error(`Served feed run ${run.id} has no item list`);
    const raw = await this.storage.get(run.itemsKey);
    return gmcItemListSchema.parse(JSON.parse(raw.toString('utf8')));
  }

  async listRuns(actor: Actor, query: ListFeedRunsQuery) {
    this.authz.require(actor, 'feed:read');
    const where: Prisma.FeedRunWhereInput = query.status ? { status: query.status } : {};
    const [total, rows, served] = await this.prisma.$transaction([
      this.prisma.feedRun.count({ where }),
      this.prisma.feedRun.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        omit: { report: true },
      }),
      this.prisma.feedRun.findFirst({
        where: { status: 'PUBLISHED' },
        orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      }),
    ]);
    return {
      items: rows.map((row) => ({ ...presentRun(row), served: row.id === served?.id })),
      total,
      page: query.page,
      perPage: query.perPage,
      servedRunId: served?.id ?? null,
    };
  }

  async getRun(actor: Actor, id: string) {
    this.authz.require(actor, 'feed:read');
    const [run, served] = await Promise.all([
      this.prisma.feedRun.findUnique({ where: { id } }),
      this.servedRun(),
    ]);
    if (!run) throw new NotFoundException('Feed run not found');
    return { ...presentRun(run), report: run.report, served: run.id === served?.id };
  }

  /** Queues a generation now (it publishes unless an anomaly halts it). */
  async requestGeneration(actor: Actor) {
    this.authz.require(actor, 'feed:publish');
    await this.queue.enqueue(QUEUE_NAMES.feeds, JOB_NAMES.generateGmcFeed, {
      trigger: 'manual',
      actorId: actor.type === 'ADMIN' ? actor.id : null,
    });
    return { queued: true };
  }

  /**
   * Publishes a HALTED run on purpose: an owner or admin has looked at the
   * removals and they are real (a brand discontinued, say). Only the newest
   * run, only within a day of being built, and audited with what was
   * overridden. Unlike a supplier sync, the feed is derived data: the next
   * generation rebuilds it from the catalog either way.
   */
  async acknowledge(actor: Actor, id: string) {
    this.authz.require(actor, 'feed:publish');
    const run = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))::text`;
      const run = await tx.feedRun.findUnique({ where: { id } });
      if (!run) throw new NotFoundException('Feed run not found');
      if (run.status !== 'HALTED') {
        throw new ConflictException('Only a halted feed run can be published by hand');
      }
      if (!run.storageKey || !run.itemsKey) {
        throw new ConflictException("This run's files are gone; generate a new feed");
      }
      if (Date.now() - run.createdAt.getTime() > 24 * 60 * 60 * 1000) {
        throw new ConflictException('This run is more than a day old; generate a new feed');
      }
      const newer = await tx.feedRun.count({
        where: {
          createdAt: { gt: run.createdAt },
          status: { in: ['PUBLISHED', 'HALTED', 'UNCHANGED'] },
        },
      });
      if (newer > 0) throw new ConflictException('A newer feed run exists; review that one');

      const now = new Date();
      const updated = await tx.feedRun.update({
        where: { id },
        data: {
          status: 'PUBLISHED',
          publishedAt: now,
          acknowledgedAt: now,
          acknowledgedBy: describe(actor),
        },
      });
      await this.audit.record(
        {
          actor,
          action: 'feed.acknowledged',
          subjectType: 'feed_run',
          subjectId: id,
          before: { status: 'HALTED' },
          after: {
            status: 'PUBLISHED',
            // What the publish overrode: the halting anomalies only.
            overridden:
              (run.anomalies as Array<{ kind: string; severity: string }> | null)
                ?.filter((a) => a.severity === 'halt')
                .map((a) => a.kind) ?? [],
            removedCount: run.removedCount,
          },
        },
        tx,
      );
      return updated;
    });
    this.events.emit('feed.published', {
      feedRunId: run.id,
      itemCount: run.itemCount,
      acknowledged: true,
    });
    return presentRun(run);
  }

  /** Deletes the files of old runs, never the served one's. Best effort. */
  private async pruneFiles(servedId: string): Promise<void> {
    const cutoff = new Date(Date.now() - FILE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const old = await this.prisma.feedRun.findMany({
      where: {
        id: { not: servedId },
        createdAt: { lt: cutoff },
        OR: [{ storageKey: { not: null } }, { itemsKey: { not: null } }],
      },
      select: { id: true, storageKey: true, itemsKey: true },
      take: 100,
    });
    for (const run of old) {
      try {
        for (const key of [run.storageKey, run.itemsKey]) if (key) await this.storage.delete(key);
        await this.prisma.feedRun.update({
          where: { id: run.id },
          data: { storageKey: null, itemsKey: null },
        });
      } catch (err) {
        this.logger.warn(`Could not prune feed run ${run.id}: ${String(err)}`);
      }
    }
  }
}

/** Root-to-leaf names of the deepest category (ties: by slug), as on the product page. */
function categoryTrail(
  links: Array<{ category: { slug: string; path: string } }>,
  names: Map<string, string>,
): string | null {
  const deepest = links
    .map((link) => link.category)
    .sort((a, b) => b.path.length - a.path.length || a.slug.localeCompare(b.slug))[0];
  if (!deepest) return null;
  const trail = deepest.path
    .split('/')
    .filter(Boolean)
    .map((slug) => names.get(slug))
    .filter((name): name is string => Boolean(name));
  return trail.length > 0 ? trail.join(' > ') : null;
}

function actorFields(actor: Actor) {
  return actor.type === 'ADMIN'
    ? { actorId: actor.id, actorEmail: actor.email }
    : { actorId: null, actorEmail: describe(actor) };
}

function describe(actor: Actor): string {
  switch (actor.type) {
    case 'ADMIN':
      return actor.email;
    case 'SYSTEM':
      return `system:${actor.reason}`;
    case 'CUSTOMER':
      return `customer:${actor.id}`;
  }
}

/** Admin view of a run: storage keys stay internal. */
function presentRun(run: Omit<FeedRun, 'report'>) {
  return {
    id: run.id,
    status: run.status,
    trigger: run.trigger,
    itemCount: run.itemCount,
    excludedCount: run.excludedCount,
    warningCount: run.warningCount,
    addedCount: run.addedCount,
    removedCount: run.removedCount,
    changedCount: run.changedCount,
    anomalies: run.anomalies,
    checksum: run.checksum,
    bytes: run.bytes,
    failureNote: run.failureNote,
    comparedWithId: run.comparedWithId,
    actorEmail: run.actorEmail,
    publishedAt: run.publishedAt,
    acknowledgedAt: run.acknowledgedAt,
    acknowledgedBy: run.acknowledgedBy,
    createdAt: run.createdAt,
  };
}
