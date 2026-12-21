import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';

/** Purchase facts other modules may ask about (review eligibility). */
@Injectable()
export class OrderPurchasesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The customer's order items for this product in DELIVERED orders, most recently delivered
   * first (a verified purchase). Returned orders do not count.
   */
  async deliveredItemIds(userId: string, productId: string): Promise<string[]> {
    const rows = await this.prisma.orderItem.findMany({
      where: { productId, order: { userId, status: 'delivered' } },
      orderBy: [{ order: { deliveredAt: 'desc' } }, { createdAt: 'desc' }],
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }
}
