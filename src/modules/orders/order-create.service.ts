import { isIP } from 'node:net';

import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import type { AddressSnapshot, CreateOrderResponse, User } from '../../contract/types/index.js';
import {
  addressFieldsSchema,
  optionalEmailSchema,
  optionalText,
} from '../../contract/validation.js';
import { CaptchaService } from '../../core/captcha/captcha.service.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { validationException } from '../../core/errors/validation.js';
import { clientIp } from '../../core/http/client-ip.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { Prisma } from '../../generated/prisma/client.js';
import { CartService } from '../cart/cart.service.js';
import { recomputeProductAggregates } from '../catalog/product-aggregates.js';
import { CouponsService } from '../coupons/coupons.service.js';
import { type AreaPath, LocationsService } from '../locations/locations.service.js';
import { OtpService, type VerificationClaim } from '../otp/otp.service.js';
import type { PricingResult } from '../pricing/pricing.service.js';
import {
  type OpenedSession,
  PaymentSessionsService,
} from '../payments/payment-sessions.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { AccessTokensService } from './access-tokens.service.js';
import {
  fingerprintOf,
  IDEMPOTENCY_KEY,
  type IdempotencyClaim,
  IdempotencyService,
} from './idempotency.service.js';
import { OrderExpiryService } from './order-expiry.service.js';
import { BlockedPhonesService } from './blocked-phones.service.js';
import { couponLockKeys, lockKeys, sortedUnique } from './order-locks.js';
import { ORDER_INCLUDE, toOrder } from './order-mappers.js';
import { OrderReleaseService } from './order-release.service.js';
import { OrderPaymentsService } from './order-payments.service.js';

type Tx = Prisma.TransactionClient;

/** POST /orders body: the mock's createOrderSchema + the approved `source` / `expectedTotal`. */
export const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        variantId: z.string().min(1).max(64),
        quantity: z.number().int().min(1).max(1000),
      }),
    )
    .min(1)
    .max(50),
  shippingAddress: addressFieldsSchema,
  email: optionalEmailSchema,
  customerNote: optionalText(500),
  paymentMethod: z.enum(['cod', 'bkash', 'nagad', 'card']),
  couponCode: z.string().trim().max(32).optional(),
  phoneVerificationToken: z.string().max(200).optional(),
  captchaToken: z.string().max(4096).optional(),
  source: z.enum(['cart', 'buy_now']).default('buy_now'),
  expectedTotal: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type CreateOrderInput = z.output<typeof createOrderSchema>;

/**
 * Per-variant hoarding guard (online orders only; COD is not limited by it): unpaid online
 * orders may hold at most half of a variant's stock (never fewer than 3 units, so the last
 * units of a scarce item can still be paid online).
 */
export const VARIANT_RESERVATION = { maxShare: 0.5, minUnits: 3 } as const;

/** Unpaid pending online orders (matches the partial indexes orders_unpaid_online_*). */
const UNPAID_ONLINE = Prisma.raw(`status = 'pending' AND payment_method <> 'cod'
  AND payment_status IN ('unpaid', 'pending', 'failed')`);

const cartChanged = (details: Record<string, unknown>) =>
  new AppException(
    409,
    ErrorCode.CART_CHANGED,
    'Some items are no longer available in the requested quantity. Please review your cart.',
    details,
  );

interface Replayed {
  orderId: string;
  accessToken: string;
  opened: OpenedSession | null;
}

export interface OrderContext {
  user: User | null;
  request: Request;
}

/**
 * POST /orders. Prices everything on the server (the request carries no amounts) and places
 * the order in one transaction: hoarding guards, atomic stock deduct, atomic coupon claim,
 * snapshots, ledger rows, product stock columns, idempotency key. See order-locks.ts for the
 * lock order.
 */
@Injectable()
export class OrderCreateService {
  private readonly logger = new Logger(OrderCreateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly pricing: PricingService,
    private readonly coupons: CouponsService,
    private readonly locations: LocationsService,
    private readonly otp: OtpService,
    private readonly captcha: CaptchaService,
    private readonly settings: SettingsService,
    private readonly tokens: AccessTokensService,
    private readonly release: OrderReleaseService,
    private readonly expiry: OrderExpiryService,
    private readonly cart: CartService,
    private readonly sessions: PaymentSessionsService,
    private readonly orderPayments: OrderPaymentsService,
    private readonly blockedPhones: BlockedPhonesService,
    @InjectEnv() private readonly env: Env,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async create(
    idempotencyKey: string | undefined,
    rawBody: unknown,
    context: OrderContext,
  ): Promise<CreateOrderResponse> {
    // 1. Key first, then the body (the mock's order).
    if (!idempotencyKey || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new AppException(
        400,
        ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
        'Missing Idempotency-Key header.',
      );
    }
    const parsed = createOrderSchema.safeParse(rawBody);
    if (!parsed.success) throw validationException(parsed.error.issues);
    const body = parsed.data;

    // 2. Same key + same body → the first result (no captcha/OTP again, like the mock).
    const { captchaToken: _c, phoneVerificationToken: _p, ...fingerprintBody } = body;
    const scope = context.user ? `orders:u:${context.user.id}` : 'orders:guest';
    const claim = await this.idempotency.claim(
      scope,
      idempotencyKey,
      fingerprintOf(fingerprintBody),
      (tx, orderId) => this.replay(tx, orderId),
    );
    if (claim.kind === 'replayed') return this.finishReplay(claim.result);

    try {
      return await this.place(claim, body, context);
    } catch (error) {
      await this.idempotency.release(claim).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Replay of a completed key (under the key's row lock): new access token; an unpaid online
   * order gets a new session row (the gateway is asked after the commit, finishReplay).
   */
  private async replay(tx: Tx, orderId: string): Promise<Replayed | null> {
    const order = await this.release.lockOrder(tx, { id: orderId });
    if (!order || order.status === 'cancelled') return null;
    const now = this.clock.now();
    const accessToken = await this.tokens.mint(tx, order.id);
    let opened: OpenedSession | null = null;
    if (
      order.paymentMethod !== 'cod' &&
      order.paymentStatus !== 'paid' &&
      order.status === 'pending'
    ) {
      opened = await this.sessions.open(tx, { ...order, paymentMethod: order.paymentMethod }, now);
      await this.orderPayments.setPending(tx, order.id, now);
    }
    return { orderId: order.id, accessToken, opened };
  }

  private async finishReplay({ orderId, accessToken, opened }: Replayed) {
    const payment = opened ? await this.startPayment(orderId, opened, accessToken) : null;
    const row = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    return { order: toOrder(row), accessToken, payment };
  }

  /**
   * Outside every transaction: the gateway call. If it fails the order stays and the customer
   * is sent to the payment-failed page (with the access token) to retry.
   */
  private async startPayment(orderId: string, opened: OpenedSession, accessToken: string) {
    const row = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    return (
      (await this.orderPayments.start(opened, row)) ??
      this.orderPayments.failedPageSession(opened, accessToken)
    );
  }

  private async place(
    claim: IdempotencyClaim,
    body: CreateOrderInput,
    { user, request }: OrderContext,
  ): Promise<CreateOrderResponse> {
    const ip = clientIp(request, this.env.TRUST_CLOUDFLARE);
    await this.captcha.verify(body.captchaToken, ip);

    const address = body.shippingAddress;
    const phone = address.phone;
    const area = await this.locations.resolveArea(
      address.divisionId,
      address.districtId,
      address.areaId,
    );
    if (!area) {
      throw new AppException(
        422,
        ErrorCode.VALIDATION_FAILED,
        'Please select a valid delivery area.',
        {
          fieldErrors: { areaId: ['Invalid area'] },
        },
      );
    }

    // Phone proof: the logged-in account's own (OTP-verified) number, or an OTP for this order.
    // COD requires it; online orders record it when present. The token is claimed atomically
    // now (one token → one order), released if the order fails, used up after the commit.
    const online = body.paymentMethod !== 'cod';
    const ownPhone = user?.phoneVerified === true && user.phone === phone;
    let otpClaim: VerificationClaim | null = null;
    if (!ownPhone) {
      if (!online) {
        otpClaim = await this.otp.claimVerification(
          body.phoneVerificationToken ?? '',
          'checkout',
          phone,
        );
      } else if (body.phoneVerificationToken) {
        otpClaim = await this.otp
          .claimVerification(body.phoneVerificationToken, 'checkout', phone)
          .catch((error: unknown) => {
            if (error instanceof AppException && error.code === ErrorCode.PHONE_NOT_VERIFIED) {
              return null; // optional for online orders
            }
            throw error;
          });
      }
    }

    let placed: Awaited<ReturnType<OrderCreateService['commitOrder']>>;
    try {
      placed = await this.commitOrder(
        claim,
        body,
        { user, request },
        {
          ip,
          area,
          online,
          phoneVerified: ownPhone || otpClaim !== null,
        },
      );
    } catch (error) {
      if (otpClaim) await this.otp.releaseVerification(otpClaim).catch(() => undefined);
      throw error;
    }
    const { result, lines } = placed;

    // After commit (best effort; nothing here can undo the order).
    if (otpClaim) {
      await this.otp
        .consumeVerification(otpClaim)
        .catch((error: Error) => this.logger.warn(`OTP token not used up: ${error.message}`));
    }
    if (result.paymentDueAt) await this.expiry.schedule(result.orderId, result.paymentDueAt);
    const payment = result.opened
      ? await this.startPayment(result.orderId, result.opened, result.accessToken)
      : null;
    const row = await this.prisma.order.findUniqueOrThrow({
      where: { id: result.orderId },
      include: ORDER_INCLUDE,
    });
    if (!online && body.source === 'cart' && user) {
      await this.cart
        .removeOrdered(
          user.id,
          lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
        )
        .catch((error: Error) => this.logger.warn(`Saved cart not updated: ${error.message}`));
    }
    return { order: toOrder(row), accessToken: result.accessToken, payment };
  }

  /** Pricing preview + the order transaction. Throws on every business error (nothing kept). */
  private async commitOrder(
    claim: IdempotencyClaim,
    body: CreateOrderInput,
    { user, request }: OrderContext,
    facts: { ip: string; area: AreaPath; online: boolean; phoneVerified: boolean },
  ) {
    const { ip, area, online, phoneVerified } = facts;
    const address = body.shippingAddress;
    const phone = address.phone;
    // Preview pricing (no locks): every error the customer can fix is reported before the tx.
    const priced = await this.pricing.price(
      { items: body.items, couponCode: body.couponCode, zone: area.shippingZone },
      {
        phone,
        userId: user?.id ?? null,
        hasPreviousOrder: () => this.hasPreviousOrder(this.prisma, phone, user?.id ?? null),
      },
    );
    this.assertOrderable(body, priced);

    const ordersSettings = await this.settings.get('orders');
    const now = this.clock.now();
    const paymentDueAt = online
      ? new Date(now.getTime() + ordersSettings.paymentExpiryMinutes * 60_000)
      : null;
    const snapshot: AddressSnapshot = {
      fullName: address.fullName,
      phone,
      divisionId: address.divisionId,
      districtId: address.districtId,
      areaId: address.areaId,
      addressLine: address.addressLine,
      ...(address.landmark ? { landmark: address.landmark } : {}),
      divisionName: area.divisionName,
      districtName: area.districtName,
      areaName: area.areaName,
    };
    const couponOk = priced.coupon?.ok ? priced.coupon : null;
    const { totals } = priced;
    const lines = priced.priced.items; // all purchasable (assertOrderable)

    const result = await this.release.transaction(async (tx) => {
      // a. Advisory locks (sorted): hoarding per phone/user, coupon per customer.
      const keys: string[] = [];
      const kind = online ? 'unpaid' : 'pending-cod';
      keys.push(`${kind}:phone:${phone}`);
      if (user) keys.push(`${kind}:user:${user.id}`);
      if (couponOk) keys.push(...couponLockKeys(couponOk.coupon, phone, user?.id ?? null));
      await lockKeys(tx, keys);

      // b. Per phone and per user: at most N unpaid online orders / N unconfirmed COD orders.
      if (online) {
        await this.assertUnpaidLimit(
          tx,
          phone,
          user?.id ?? null,
          ordersSettings.maxUnpaidOnlineOrders,
        );
      } else {
        // Inside the transaction, after the COD lock: a block committed before this point
        // applies, an unblock frees COD for the very next order. Guest and account alike.
        await this.blockedPhones.assertCodAllowed(tx, [phone, user?.phone]);
        await this.assertPendingCodLimit(
          tx,
          phone,
          user?.id ?? null,
          ordersSettings.maxPendingCodOrders,
        );
      }

      // c. Stock: atomic conditional deduct, variants in id order.
      const movements: Prisma.InventoryMovementCreateManyInput[] = [];
      for (const line of [...lines].sort((a, b) => (a.variantId < b.variantId ? -1 : 1))) {
        const [row] = await tx.$queryRaw<Array<{ stock: number; price: number }>>`
          UPDATE product_variants SET stock = stock - ${line.quantity}, updated_at = ${now}
          WHERE id = ${line.variantId}::uuid AND stock >= ${line.quantity} AND deleted_at IS NULL
          RETURNING stock, price`;
        if (!row || row.price !== line.unitPrice)
          throw cartChanged({ variantIds: [line.variantId] });
        // A NEW statement after the variant lock: sees an archive/unpublish/delete that
        // committed while we waited (admin status changes lock the variants first).
        const [live] = await tx.$queryRaw<Array<{ live: boolean }>>`
          SELECT (p.status = 'active' AND p.deleted_at IS NULL) AS live
          FROM products p WHERE p.id = ${line.productId}::uuid`;
        if (!live?.live) throw cartChanged({ variantIds: [line.variantId] });
        if (online)
          await this.assertVariantReservation(tx, line.variantId, line.quantity, row.stock);
        movements.push({
          variantId: line.variantId,
          delta: -line.quantity,
          stockAfter: row.stock,
          reason: 'order_placed',
          createdAt: now,
        });
      }

      // d. Coupon: atomic used_count claim, per-customer rules re-checked under the locks.
      if (couponOk) {
        const coupon = couponOk.coupon;
        if (coupon.perCustomerLimit !== null) {
          const used = await this.coupons.usedByCustomer(
            coupon.id,
            { phone, userId: user?.id },
            tx,
          );
          if (used >= coupon.perCustomerLimit) {
            throw new AppException(
              422,
              ErrorCode.COUPON_ALREADY_USED,
              'You have already used this coupon.',
            );
          }
        }
        if (coupon.firstOrderOnly && (await this.hasPreviousOrder(tx, phone, user?.id ?? null))) {
          throw new AppException(
            422,
            ErrorCode.COUPON_FIRST_ORDER_ONLY,
            'This coupon is only for your first order.',
          );
        }
        const claim = await this.coupons.claimOrReason(tx, coupon.id);
        if (claim === 'invalid') {
          throw new AppException(422, ErrorCode.COUPON_INVALID, 'This coupon code is not valid.');
        }
        if (claim === 'limit') {
          throw new AppException(
            422,
            ErrorCode.COUPON_LIMIT_REACHED,
            'This coupon has reached its usage limit.',
          );
        }
      }

      // e. The order and its snapshots.
      const userAgent = request.headers['user-agent'];
      const order = await tx.order.create({
        data: {
          userId: user?.id ?? null,
          phone,
          email: body.email ?? user?.email ?? null,
          status: 'pending',
          paymentMethod: body.paymentMethod,
          paymentStatus: online ? 'pending' : 'unpaid',
          source: body.source,
          subtotal: totals.subtotal,
          itemDiscount: totals.itemDiscount,
          shippingFee: totals.shippingFee ?? 0,
          shippingDiscount: totals.shippingDiscount,
          total: totals.total,
          couponId: couponOk?.coupon.id ?? null,
          couponCode: couponOk?.coupon.code ?? null,
          shippingZone: area.shippingZone,
          shippingAddress: snapshot as unknown as Prisma.InputJsonValue,
          customerNote: body.customerNote ?? null,
          paymentDueAt,
          phoneVerified,
          customerIp: isIP(ip) ? ip : null,
          userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 512) : null,
          createdAt: now,
          updatedAt: now,
          items: {
            create: lines.map((line) => ({
              productId: line.productId,
              variantId: line.variantId,
              productSlug: line.productSlug,
              name: line.name,
              variantName: line.variantName,
              sku: line.sku,
              image: (line.image ?? undefined) as Prisma.InputJsonValue | undefined,
              unitPrice: line.unitPrice,
              quantity: line.quantity,
              lineTotal: line.lineTotal,
              createdAt: now,
            })),
          },
          statusEvents: {
            create: { status: 'pending', actorType: 'customer', createdAt: now },
          },
        },
      });
      await tx.inventoryMovement.createMany({
        data: movements.map((m) => ({ ...m, orderId: order.id })),
      });
      if (couponOk) {
        await this.coupons.recordRedemption(tx, {
          couponId: couponOk.coupon.id,
          orderId: order.id,
          userId: user?.id ?? null,
          phone,
          discountAmount: totals.couponDiscount,
        });
      }
      const accessToken = await this.tokens.mint(tx, order.id);
      const opened =
        body.paymentMethod === 'cod'
          ? null
          : await this.sessions.open(tx, { ...order, paymentMethod: body.paymentMethod }, now);

      // f. Product stock columns (only rows whose values change are written).
      await recomputeProductAggregates(tx, sortedUnique(lines.map((l) => l.productId)), {
        only: 'stock',
      });

      // g. The key now answers with this order.
      await this.idempotency.complete(tx, claim, order.id);

      return { orderId: order.id, accessToken, opened, paymentDueAt };
    });

    return { result, lines };
  }

  /** Errors the customer must fix (mock order): empty, cart changed, coupon, expected total. */
  private assertOrderable(body: CreateOrderInput, { priced, coupon, totals }: PricingResult) {
    if (priced.items.length === 0 && priced.unavailableVariantIds.length === 0) {
      throw new AppException(422, ErrorCode.EMPTY_ORDER, 'Your order has no items.');
    }
    const problems = [
      ...priced.unavailableVariantIds,
      ...priced.items.filter((i) => i.issue).map((i) => i.variantId),
    ];
    if (problems.length) throw cartChanged({ variantIds: problems });
    if (body.couponCode && coupon && !coupon.ok) {
      throw new AppException(422, coupon.error.code, coupon.error.message);
    }
    if (body.expectedTotal !== undefined && body.expectedTotal !== totals.total) {
      throw cartChanged({ variantIds: [], expectedTotal: body.expectedTotal, total: totals.total });
    }
    if (body.paymentMethod !== 'cod' && totals.total <= 0) {
      throw new AppException(
        422,
        ErrorCode.VALIDATION_FAILED,
        'Choose cash on delivery for this order.',
        {
          fieldErrors: { paymentMethod: ['Online payment needs an amount to pay'] },
        },
      );
    }
  }

  private async assertUnpaidLimit(tx: Tx, phone: string, userId: string | null, max: number) {
    const [counts] = await tx.$queryRaw<Array<{ by_phone: number; by_user: number }>>`
      SELECT
        (SELECT count(*)::int FROM orders WHERE phone = ${phone} AND ${UNPAID_ONLINE}) AS by_phone,
        (SELECT count(*)::int FROM orders WHERE user_id = ${userId}::uuid AND ${UNPAID_ONLINE}) AS by_user`;
    if (counts!.by_phone >= max || counts!.by_user >= max) {
      throw new AppException(
        409,
        ErrorCode.TOO_MANY_UNPAID_ORDERS,
        'You already have unpaid orders. Please pay for or cancel them before placing a new one.',
      );
    }
  }

  /**
   * COD hoarding guard: orders still waiting for confirmation (status pending). Confirmed and
   * later orders do not count. Caller holds the pending-cod advisory locks.
   */
  private async assertPendingCodLimit(tx: Tx, phone: string, userId: string | null, max: number) {
    const [counts] = await tx.$queryRaw<Array<{ by_phone: number; by_user: number }>>`
      SELECT
        (SELECT count(*)::int FROM orders
          WHERE phone = ${phone} AND status = 'pending' AND payment_method = 'cod') AS by_phone,
        (SELECT count(*)::int FROM orders
          WHERE user_id = ${userId}::uuid AND status = 'pending' AND payment_method = 'cod') AS by_user`;
    if (counts!.by_phone >= max || counts!.by_user >= max) {
      throw new AppException(
        409,
        ErrorCode.TOO_MANY_PENDING_ORDERS,
        'You already have several orders waiting for confirmation. Please wait until we confirm them, or cancel one, before placing a new order.',
      );
    }
  }

  /** Caller holds the variant row lock (it just deducted), so the sum is stable. */
  private async assertVariantReservation(
    tx: Tx,
    variantId: string,
    quantity: number,
    stockAfter: number,
  ) {
    const [row] = await tx.$queryRaw<Array<{ reserved: number }>>`
      SELECT coalesce(sum(oi.quantity), 0)::int AS reserved
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE oi.variant_id = ${variantId}::uuid AND o.status = 'pending'
        AND o.payment_method <> 'cod' AND o.payment_status IN ('unpaid', 'pending', 'failed')`;
    const reservedAfter = row!.reserved + quantity;
    const pool = stockAfter + reservedAfter;
    const cap = Math.max(
      VARIANT_RESERVATION.minUnits,
      Math.floor(pool * VARIANT_RESERVATION.maxShare),
    );
    if (reservedAfter > cap) {
      throw new AppException(
        409,
        ErrorCode.TOO_MANY_PENDING_PAYMENTS,
        'Many customers are paying for this item right now. Please try again in a few minutes or choose cash on delivery.',
        { variantIds: [variantId] },
      );
    }
  }

  /** Any earlier order (not cancelled) by this phone or user. */
  async hasPreviousOrder(
    db: Tx | undefined,
    phone: string | null,
    userId: string | null,
  ): Promise<boolean> {
    const or: Prisma.OrderWhereInput[] = [];
    if (phone) or.push({ phone });
    if (userId) or.push({ userId });
    if (!or.length) return false;
    const found = await (db ?? this.prisma).order.findFirst({
      where: { OR: or, status: { not: 'cancelled' } },
      select: { id: true },
    });
    return found !== null;
  }
}
