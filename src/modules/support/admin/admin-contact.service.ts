import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../../contract/mappers.js';
import type { Paginated } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { validationException } from '../../../core/errors/validation.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { ContactMessage, Prisma } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';

export const updateMessageSchema = z.strictObject({
  version: z.number().int().positive(),
  status: z.enum(['open', 'resolved', 'spam']).optional(),
  internalNote: z
    .string()
    .trim()
    .max(2000)
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v)),
});

export interface ContactListFilters {
  status?: 'open' | 'resolved' | 'spam';
  subject?: string;
  q?: string;
  from?: string;
  to?: string;
}

const DHAKA_OFFSET = '+06:00';
const maskPhone = (p: string | null) =>
  p ? (p.length >= 7 ? `${p.slice(0, 3)}•••••${p.slice(-3)}` : '•••') : null;
const maskEmail = (e: string | null) => {
  if (!e) return null;
  const at = e.indexOf('@');
  return at > 0 ? `${e[0]}•••${e.slice(at)}` : '•••';
};
const notFound = () =>
  new AppException(404, ErrorCode.CONTACT_MESSAGE_NOT_FOUND, 'Message not found.');

const INCLUDE = { handledBy: { select: { id: true, name: true } } } as const;
type Row = ContactMessage & { handledBy: { id: string; name: string } | null };

/**
 * Contact messages (B5b-2). Name, subject and message are PLAIN TEXT exactly as sent (never
 * HTML): the admin panel renders them as text, never as markup. Lists mask phone and email;
 * the detail shows them (support.read). Status/note changes: row lock + version + audit in one
 * transaction; resolved_at is set while resolved (DB CHECK).
 */
@Injectable()
export class AdminContactService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(filters: ContactListFilters, page: PageRequest) {
    const and: Prisma.ContactMessageWhereInput[] = [];
    if (filters.status) and.push({ status: filters.status });
    if (filters.subject) and.push({ subject: filters.subject as ContactMessage['subject'] });
    if (filters.q) {
      const q = filters.q.trim();
      and.push({
        OR: [
          { ticketId: q.toUpperCase() },
          { email: { equals: q, mode: 'insensitive' } },
          { phone: q },
        ],
      });
    }
    if (filters.from)
      and.push({ createdAt: { gte: new Date(`${filters.from}T00:00:00${DHAKA_OFFSET}`) } });
    if (filters.to) {
      const end = new Date(`${filters.to}T00:00:00${DHAKA_OFFSET}`);
      end.setUTCDate(end.getUTCDate() + 1);
      and.push({ createdAt: { lt: end } });
    }
    const where: Prisma.ContactMessageWhereInput = and.length ? { AND: and } : {};
    const [rows, total] = await Promise.all([
      this.prisma.contactMessage.findMany({
        where,
        include: INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.contactMessage.count({ where }),
    ]);
    return paginated(
      rows.map((r) => ({
        ...view(r),
        phone: maskPhone(r.phone),
        email: maskEmail(r.email),
        message: r.message.slice(0, 200),
      })),
      total,
      page,
    ) as Paginated<ReturnType<typeof view>>;
  }

  async get(id: string) {
    const row = await this.prisma.contactMessage.findUnique({ where: { id }, include: INCLUDE });
    if (!row) throw notFound();
    return view(row);
  }

  async update(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof updateMessageSchema>,
  ) {
    if (input.status === undefined && input.internalNote === undefined) {
      throw validationException([{ message: 'Nothing to change', path: ['status'] }]);
    }
    await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM contact_messages WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked) throw notFound();
      const row = await tx.contactMessage.findUniqueOrThrow({ where: { id } });
      if (row.version !== input.version) {
        throw new AppException(
          409,
          ErrorCode.VERSION_CONFLICT,
          'This message changed since you loaded it. Reload and try again.',
          { currentVersion: row.version },
        );
      }
      const now = this.clock.now();
      const status = input.status ?? row.status;
      await tx.contactMessage.update({
        where: { id },
        data: {
          status,
          resolvedAt: status === 'resolved' ? (row.resolvedAt ?? now) : null,
          ...(input.internalNote !== undefined ? { internalNote: input.internalNote } : {}),
          handledById: admin.adminId,
          updatedAt: now,
        },
      });
      await this.audit.record(tx, actor, {
        action: 'contact_message.updated',
        entityType: 'contact_message',
        entityId: id,
        before: { status: row.status, internalNote: row.internalNote },
        after: {
          status,
          internalNote: input.internalNote !== undefined ? input.internalNote : row.internalNote,
        },
      });
    });
    return this.get(id);
  }
}

function view(r: Row) {
  return {
    id: r.id,
    ticketId: r.ticketId,
    name: r.name,
    phone: r.phone,
    email: r.email,
    subject: r.subject,
    message: r.message,
    userId: r.userId,
    status: r.status,
    internalNote: r.internalNote,
    handledBy: r.handledBy,
    resolvedAt: r.resolvedAt ? iso(r.resolvedAt) : null,
    version: r.version,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
  };
}
