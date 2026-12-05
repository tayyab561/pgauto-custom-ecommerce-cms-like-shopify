import { Injectable } from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';
import type { Actor } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';

export interface AuditEntry {
  actor: Actor;
  action: string;
  subjectType: string;
  subjectId: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

type Diff = { before: Record<string, unknown>; after: Record<string, unknown> };

/**
 * Reduces two states to only the fields that actually changed, so the trail
 * shows "price went from X to Y" rather than a full row dump the reader has to
 * diff by eye.
 */
export function changedFields(
  before: Record<string, unknown> = {},
  after: Record<string, unknown> = {},
): Diff {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const diff: Diff = { before: {}, after: {} };

  for (const key of keys) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    if (key in before) diff.before[key] = before[key];
    if (key in after) diff.after[key] = after[key];
  }
  return diff;
}

@Injectable()
export class AuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
  ) {}

  /**
   * Writes one audit row. Pass the write's transaction client as `tx` so the
   * entry commits or rolls back with the change it describes — a change must
   * never land without its audit row (docs/modules/hardening-1.md).
   */
  async record(entry: AuditEntry, tx?: Prisma.TransactionClient): Promise<void> {
    const { actor } = entry;
    const diff = changedFields(entry.before, entry.after);
    const hasBefore = Object.keys(diff.before).length > 0;
    const hasAfter = Object.keys(diff.after).length > 0;

    await (tx ?? this.prisma).auditLog.create({
      data: {
        actorType: actor.type,
        actorId: actor.type === 'SYSTEM' ? null : actor.id,
        // Snapshot: the trail must stay readable after the actor is deleted.
        actorEmail: actor.type === 'SYSTEM' ? `system:${actor.reason}` : actor.email,
        action: entry.action,
        subjectType: entry.subjectType,
        subjectId: entry.subjectId,
        before: hasBefore ? (diff.before as object) : undefined,
        after: hasAfter ? (diff.after as object) : undefined,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      },
    });
  }

  /** Reads are authorized here too: the trail itself is sensitive. */
  async listForSubject(actor: Actor, subjectType: string, subjectId: string, take = 50) {
    this.authz.require(actor, 'audit:read');
    return this.prisma.auditLog.findMany({
      where: { subjectType, subjectId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  async list(actor: Actor, take = 100) {
    this.authz.require(actor, 'audit:read');
    return this.prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take });
  }
}
