import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';

/**
 * Guest orders placed with a phone become the account's orders once that phone is proven to
 * belong to the account (every account's phone is OTP-verified). B4 adds the rest of orders.
 */
@Injectable()
export class OrderClaimsService {
  constructor(private readonly prisma: PrismaService) {}

  async claimGuestOrders(userId: string, phone: string): Promise<number> {
    const result = await this.prisma.order.updateMany({
      where: { userId: null, phone },
      data: { userId },
    });
    return result.count;
  }
}
