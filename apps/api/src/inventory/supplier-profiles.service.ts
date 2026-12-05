import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  type Actor,
  type SupplierProfileConfig,
  supplierProfileConfigSchema,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';

/**
 * Suppliers and their mapping profiles.
 *
 * A profile may only map file warehouses to locations the supplier owns. That
 * is checked when the profile is saved and again by the sync at every analyze
 * and apply (`loadForSync`), so editing a location's owner later cannot open
 * a path from one supplier's file to another's stock.
 */
@Injectable()
export class SupplierProfilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  async listSuppliers(actor: Actor) {
    this.authz.require(actor, 'supplier:read');
    return this.prisma.supplier.findMany({
      orderBy: { code: 'asc' },
      include: {
        locations: { select: { id: true, code: true, name: true, isActive: true } },
        mappingProfile: { select: { config: true, updatedAt: true } },
      },
    });
  }

  async getProfile(actor: Actor, supplierId: string) {
    this.authz.require(actor, 'supplier:read');
    const profile = await this.prisma.supplierMappingProfile.findUnique({ where: { supplierId } });
    if (!profile) throw new NotFoundException('This supplier has no mapping profile');
    return profile;
  }

  async putProfile(actor: Actor, supplierId: string, config: SupplierProfileConfig) {
    this.authz.require(actor, 'supplier:write');

    const saved = await this.prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUnique({
        where: { id: supplierId },
        include: {
          locations: { where: { isActive: true }, select: { code: true } },
          mappingProfile: true,
        },
      });
      if (!supplier) throw new NotFoundException('Supplier not found');
      assertOwnsLocations(
        config,
        supplier.locations.map((l) => l.code),
        supplier.code,
      );

      const profile = await tx.supplierMappingProfile.upsert({
        where: { supplierId },
        create: { supplierId, config },
        update: { config },
      });
      await this.audit.record(
        {
          actor,
          action: 'supplier.profile_updated',
          subjectType: 'supplier',
          subjectId: supplierId,
          before: supplier.mappingProfile
            ? { config: supplier.mappingProfile.config as Record<string, unknown> }
            : {},
          after: { config },
        },
        tx,
      );
      return profile;
    });

    this.events.emit('supplier.profile_updated', { supplierId, format: config.format });
    return saved;
  }

  /**
   * The supplier, its validated profile, and the locations it owns — the
   * whole of what a sync run is allowed to see. Throws if the stored profile
   * no longer parses or points at a location the supplier does not own.
   */
  async loadForSync(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      include: {
        mappingProfile: true,
        locations: { where: { isActive: true }, select: { id: true, code: true } },
      },
    });
    if (!supplier) throw new NotFoundException('Supplier not found');
    if (!supplier.mappingProfile) {
      throw new BadRequestException(`Supplier ${supplier.code} has no mapping profile`);
    }
    const parsed = supplierProfileConfigSchema.safeParse(supplier.mappingProfile.config);
    if (!parsed.success) {
      throw new BadRequestException(`Supplier ${supplier.code}'s mapping profile is invalid`);
    }
    assertOwnsLocations(
      parsed.data,
      supplier.locations.map((l) => l.code),
      supplier.code,
    );
    return {
      supplier,
      config: parsed.data,
      ownedLocations: new Map(supplier.locations.map((l) => [l.code, l])),
    };
  }
}

function assertOwnsLocations(config: SupplierProfileConfig, owned: string[], supplierCode: string) {
  const foreign = Object.values(config.locations).filter((code) => !owned.includes(code));
  if (foreign.length > 0) {
    throw new BadRequestException(
      `Profile maps to location(s) ${[...new Set(foreign)].join(', ')}, which ${supplierCode} does not own (or which are inactive)`,
    );
  }
}
