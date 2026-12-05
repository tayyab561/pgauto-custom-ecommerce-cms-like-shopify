import { Logger, type Provider } from '@nestjs/common';
import { z } from 'zod';

/**
 * The transactional email seam (M7; ADR 0001: Resend).
 *
 * Mail is never sent from a request or inside a transaction: writes put a row
 * in `email_outbox` (email-outbox.ts) and the `email.send` job calls
 * `Mailer.send`. Each call carries the row's dedupe key as the provider's
 * idempotency key, so a job retried after the provider accepted a message
 * can't deliver it twice.
 *
 * No dependency: Resend's API is one authenticated JSON POST, which Node's
 * built-in fetch does in a dozen lines (the `resend` SDK would add a package
 * and its transitive tree for exactly this call). Contrast with Stripe (M6),
 * where the SDK earns its place with signature verification.
 */

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** The outbox row's dedupe key: the provider delivers one message per key. */
  idempotencyKey: string;
}

export interface Mailer {
  readonly name: string;
  send(email: OutgoingEmail): Promise<{ messageId: string }>;
}

export const MAILER = Symbol('MAILER');

/** The provider refused or failed. `message` never carries the email or the key. */
export class MailerError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'MailerError';
  }
}

const resendResponseSchema = z.object({ id: z.string().min(1).max(200) });

export class ResendMailer implements Mailer {
  readonly name = 'resend';
  private static readonly ENDPOINT = 'https://api.resend.com/emails';

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(email: OutgoingEmail): Promise<{ messageId: string }> {
    let response: Response;
    try {
      response = await this.fetchImpl(ResendMailer.ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          // Resend keeps idempotency keys for 24 hours: a retry inside that
          // window returns the first message instead of sending another.
          'Idempotency-Key': email.idempotencyKey.slice(0, 256),
        },
        body: JSON.stringify({
          from: this.from,
          to: [email.to],
          subject: email.subject,
          text: email.text,
          html: email.html,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : 'unknown';
      throw new MailerError(`Resend unreachable (${name})`, true);
    }
    if (!response.ok) {
      // 429 and 5xx are worth retrying; any other 4xx (bad address, domain not
      // verified, key revoked) won't fix itself.
      const retryable = response.status === 429 || response.status >= 500;
      throw new MailerError(`Resend refused the message: HTTP ${response.status}`, retryable);
    }
    const body = resendResponseSchema.safeParse(await response.json().catch(() => null));
    if (!body.success) throw new MailerError('Resend answered without a message id', true);
    return { messageId: body.data.id };
  }
}

/**
 * Development stand-in: logs that a message would be sent — recipient domain
 * and subject only, never the body, which may hold a one-time token.
 */
export class LogMailer implements Mailer {
  readonly name = 'log';
  private readonly logger = new Logger('Mail');
  private counter = 0;

  send(email: OutgoingEmail): Promise<{ messageId: string }> {
    const domain = email.to.split('@')[1] ?? '?';
    this.logger.log(`(not sent: no RESEND_API_KEY) to *@${domain}: ${email.subject}`);
    this.counter += 1;
    return Promise.resolve({ messageId: `log-${Date.now()}-${this.counter}` });
  }
}

/**
 * `RESEND_API_KEY` + `EMAIL_FROM` select Resend. Production refuses to start
 * without them — a store that silently sends no order confirmations or
 * supplier notices is broken, not quiet.
 */
export const mailerProvider: Provider = {
  provide: MAILER,
  useFactory: (): Mailer => {
    const key = process.env.RESEND_API_KEY;
    const from = process.env.EMAIL_FROM;
    if (key && from) return new ResendMailer(key, from);
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RESEND_API_KEY and EMAIL_FROM are required in production');
    }
    new Logger('Mail').warn('RESEND_API_KEY not set: emails are logged, not sent');
    return new LogMailer();
  },
};
