import type { Prisma } from '@pgautohub/db';
import type { RenderedEmail } from './email-templates';

type Tx = Prisma.TransactionClient;

export type EmailKind =
  | 'order_confirmation'
  | 'supplier_order'
  | 'supplier_order_cancelled'
  | 'shipment_shipped'
  | 'refund_issued'
  | 'password_reset'
  | 'email_verification'
  | 'alert';

export interface QueueEmailInput {
  kind: EmailKind;
  /** One logical email per key (e.g. `order_confirmation:<order id>`). A repeat writes nothing. */
  dedupeKey: string;
  to: string;
  rendered: RenderedEmail;
  orderId?: string | null;
  /** The body carries a one-time token: cleared from the row once sent. */
  sensitive?: boolean;
}

/**
 * Puts an email in the outbox, in the caller's transaction, so the email
 * exists exactly when the change it reports does. Returns the row id, or
 * null when this dedupe key was already queued (a replayed cause).
 *
 * The caller queues `email.send` after its transaction commits (or leaves it
 * to the every-minute schedule).
 */
export async function queueEmail(tx: Tx, input: QueueEmailInput): Promise<string | null> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO email_outbox
      (id, kind, dedupe_key, to_address, subject, text_body, html_body, sensitive, order_id,
       status, attempts, next_attempt_at, created_at, updated_at)
    VALUES (gen_random_uuid()::text, ${input.kind}, ${input.dedupeKey}, ${input.to},
            ${input.rendered.subject}, ${input.rendered.text}, ${input.rendered.html},
            ${input.sensitive ?? false}, ${input.orderId ?? null},
            'PENDING', 0, now(), now(), now())
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id`;
  return rows[0]?.id ?? null;
}
