import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { DomainEventsService } from '../common/domain-events.service';
import { QueueService } from '../common/queue.service';
import { MAILER, type Mailer, MailerError } from './mailer';
import { queueEmail } from './email-outbox';
import { alertEmail as renderAlert } from './email-templates';
import { alertEmail } from './email-config';

/** Rows claimed per pass; the next minute takes the rest. */
const SEND_BATCH = 25;
/** After this many attempts a message is FAILED and left for a person to look at. */
export const MAX_EMAIL_ATTEMPTS = 8;

/** Backoff before attempt n+1: 1, 2, 4 … minutes, capped at an hour. */
function backoffMs(attempts: number): number {
  return Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000;
}

/**
 * Delivers the email outbox (M7). Runs in the worker (`email.send`: every
 * minute and after writes that queued mail), never in a request.
 *
 * Claiming: each pass takes due PENDING rows with FOR UPDATE SKIP LOCKED and
 * pushes their next attempt time forward before sending, in one statement,
 * so two workers never send the same row in the same window. The send itself
 * runs outside any transaction. If the process dies after the provider
 * accepted a message but before it was marked SENT, the retry carries the
 * same idempotency key and the provider returns the first message.
 *
 * Also turns operator events into alert emails (STORE_ALERT_EMAIL): a
 * supplier sync halted by the anomaly check, a payment dispute opened, and a
 * GMC feed halted or published with warnings (M9).
 */
@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: DomainEventsService,
    private readonly queue: QueueService,
    @Inject(MAILER) private readonly mailer: Mailer,
  ) {}

  onModuleInit(): void {
    this.events.on('sync.halted', (event) => {
      const { syncRunId, supplierId, anomalies } = event.payload;
      void this.alert(`sync_halted:${syncRunId}`, 'Supplier sync halted', [
        `A supplier stock file was halted by the anomaly check and nothing was applied.`,
        `Sync run: ${syncRunId}`,
        `Supplier: ${supplierId}`,
        ...anomalies.map((a) => `- ${a}`),
        'Review the run in the admin before uploading again.',
      ]);
    });
    // M9: one alert per kind of feed problem per day, not one per run — the
    // feed is rebuilt after every change and hourly.
    this.events.on('feed.halted', (event) => {
      const { feedRunId, kinds, anomalies } = event.payload;
      void this.alert(`feed_halted:${today()}:${kinds.join(',')}`, 'GMC feed halted', [
        'A new Merchant Center feed was not published; the previous one is still being served.',
        `Feed run: ${feedRunId}`,
        ...anomalies.map((a) => `- ${a}`),
        'Review the run in the admin. If the removals are intended, publish it from there.',
      ]);
    });
    this.events.on('feed.warned', (event) => {
      const { feedRunId, kinds, anomalies } = event.payload;
      void this.alert(
        `feed_warned:${today()}:${kinds.join(',')}`,
        'GMC feed published with warnings',
        [
          'The Merchant Center feed was published, but needs a look.',
          `Feed run: ${feedRunId}`,
          ...anomalies.map((a) => `- ${a}`),
        ],
      );
    });
    // Pre-launch: a background job gave up. One alert per job type per hour,
    // so a broken dependency failing every minute doesn't flood the inbox.
    this.events.on('job.failed', (event) => {
      const f = event.payload;
      void this.alert(`job_failed:${f.queue}:${f.jobName}:${thisHour()}`, 'Background job failed', [
        `A ${f.jobName} job on the ${f.queue} queue failed after ${f.attemptsMade} attempt(s) and will not be retried.`,
        `Job: ${f.jobId ?? 'unknown'}`,
        `Reason: ${f.reason}`,
        'Further failures of this job in the same hour are not emailed. See GET /api/v1/ops/queues and the worker log.',
      ]);
    });
    this.events.on('dispute.opened', (event) => {
      const d = event.payload;
      void this.alert(`dispute_opened:${d.disputeId}`, 'Payment dispute opened', [
        `A customer disputed a payment. Respond in the Stripe dashboard before the deadline.`,
        `Order: ${d.orderId}`,
        `Amount: ${d.amountMinor} ${d.currency} (minor units)`,
        `Reason: ${d.reason ?? 'not given'}`,
      ]);
    });
  }

  /**
   * Queues an operator alert. These follow a committed event rather than
   * sharing its transaction: an alert lost to a crash in between is
   * acceptable (the run and the dispute are both visible in the admin),
   * and it keeps the sync and payment code free of email concerns.
   */
  private async alert(dedupeKey: string, title: string, facts: string[]): Promise<void> {
    const to = alertEmail();
    if (!to) {
      this.logger.warn(`${title} (${dedupeKey}): STORE_ALERT_EMAIL not set, no alert sent`);
      return;
    }
    try {
      const id = await this.prisma.$transaction((tx) =>
        queueEmail(tx, { kind: 'alert', dedupeKey, to, rendered: renderAlert(title, facts) }),
      );
      if (id) {
        this.events.emit('email.queued', { emailId: id, kind: 'alert', orderId: null });
        await this.enqueueSend();
      }
    } catch (err) {
      this.logger.error(`Alert ${dedupeKey} not queued: ${errorMessage(err)}`);
    }
  }

  /** Asks the worker to deliver now; the schedule catches up if Redis is down. */
  async enqueueSend(): Promise<void> {
    try {
      await this.queue.enqueue(QUEUE_NAMES.email, JOB_NAMES.sendEmails, {});
    } catch (err) {
      this.logger.warn(`Could not queue email delivery: ${errorMessage(err)}`);
    }
  }

  async sendDue(now = new Date()) {
    const result = { sent: 0, retried: 0, failed: 0 };
    const claimed = await this.prisma.$queryRaw<
      Array<{
        id: string;
        kind: string;
        dedupe_key: string;
        to_address: string;
        subject: string;
        text_body: string | null;
        html_body: string | null;
        sensitive: boolean;
        attempts: number;
      }>
    >`
      UPDATE email_outbox SET attempts = attempts + 1, updated_at = now(),
        next_attempt_at = ${new Date(now.getTime() + 10 * 60_000)}
      WHERE id IN (
        SELECT id FROM email_outbox
        -- Rows default next_attempt_at to the database clock: compare with the
        -- later of both clocks so skew between app and database can't hide them.
        WHERE status = 'PENDING' AND next_attempt_at <= GREATEST(now(), ${now})
        ORDER BY next_attempt_at, id
        LIMIT ${SEND_BATCH}
        FOR UPDATE SKIP LOCKED)
      RETURNING id, kind, dedupe_key, to_address, subject, text_body, html_body, sensitive, attempts`;

    for (const row of claimed) {
      if (row.text_body === null || row.html_body === null) {
        await this.prisma.emailOutbox.update({
          where: { id: row.id },
          data: { status: 'FAILED', lastError: 'No body to send' },
        });
        result.failed += 1;
        continue;
      }
      try {
        const sent = await this.mailer.send({
          to: row.to_address,
          subject: row.subject,
          text: row.text_body,
          html: row.html_body,
          idempotencyKey: row.dedupe_key,
        });
        await this.prisma.emailOutbox.update({
          where: { id: row.id },
          data: {
            status: 'SENT',
            sentAt: new Date(),
            providerMessageId: sent.messageId,
            lastError: null,
            // A one-time token must not outlive its delivery in our database.
            ...(row.sensitive ? { textBody: null, htmlBody: null } : {}),
          },
        });
        this.events.emit('email.sent', { emailId: row.id, kind: row.kind });
        result.sent += 1;
      } catch (err) {
        const retryable = !(err instanceof MailerError) || err.retryable;
        const final = !retryable || row.attempts >= MAX_EMAIL_ATTEMPTS;
        await this.prisma.emailOutbox.update({
          where: { id: row.id },
          data: {
            lastError: errorMessage(err).slice(0, 500),
            ...(final
              ? { status: 'FAILED' as const }
              : { nextAttemptAt: new Date(now.getTime() + backoffMs(row.attempts)) }),
          },
        });
        this.events.emit('email.failed', {
          emailId: row.id,
          kind: row.kind,
          attempts: row.attempts,
          final,
        });
        if (final) {
          this.logger.error(`Email ${row.id} (${row.kind}) failed for good: ${errorMessage(err)}`);
          result.failed += 1;
        } else {
          result.retried += 1;
        }
      }
    }
    if (claimed.length) {
      this.logger.log(
        `Email: ${result.sent} sent, ${result.retried} to retry, ${result.failed} failed`,
      );
    }
    return result;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** UTC date, for once-a-day alert dedupe keys. */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** UTC hour bucket for alert dedupe keys, e.g. 2026-12-07T14. */
function thisHour(): string {
  return new Date().toISOString().slice(0, 13);
}
