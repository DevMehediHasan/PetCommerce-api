import { randomInt } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';

import type { ContactMessageResult } from '../../contract/types/index.js';
import { bdPhoneSchema, optionalEmailSchema, personNameSchema } from '../../contract/validation.js';
import { CaptchaService } from '../../core/captcha/captcha.service.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { validationException } from '../../core/errors/validation.js';
import { clientIp } from '../../core/http/client-ip.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { RateLimitService } from '../../core/rate-limit/rate-limit.service.js';
import { pepperedHash } from '../../core/security/hashing.js';
import { Prisma } from '../../generated/prisma/client.js';
import { resolveCustomer } from '../session/customer-auth.guard.js';
import { SessionService } from '../session/session.service.js';

/** Frontend src/lib/validation/contact.ts (phone OR email required). */
export const contactFormSchema = z
  .object({
    name: personNameSchema,
    phone: z
      .union([z.literal(''), bdPhoneSchema])
      .optional()
      .transform((value) => (value ? value : undefined)),
    email: optionalEmailSchema,
    subject: z.enum(['order', 'product', 'delivery', 'return', 'partnership', 'other'], {
      error: 'Choose a subject',
    }),
    message: z
      .string()
      .trim()
      .min(10, { error: 'Message must be at least 10 characters' })
      .max(2000, { error: 'Message must be at most 2000 characters' }),
    captchaToken: z.string().max(4096).optional(),
  })
  .refine((data) => Boolean(data.phone || data.email), {
    error: 'Enter a mobile number or an email so we can reply',
    path: ['phone'],
    // Also report it while other fields are still invalid (all errors shown at once).
    when: ({ value }) => {
      const raw = value as { phone?: unknown; email?: unknown };
      return !raw.phone && !raw.email;
    },
  });

/**
 * Messages per client IP in the window. The mock allows 3 per 10 minutes; BD mobile CGNAT puts
 * many customers behind one IP, so this is looser (captcha is the main guard). Tune here.
 */
export const CONTACT_LIMIT = { limit: 10, windowSeconds: 10 * 60 } as const;

/** Ticket alphabet without look-alikes (0/O, 1/I/L). */
const TICKET_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newTicketId = () =>
  `CS-${Array.from({ length: 6 }, () => TICKET_ALPHABET[randomInt(TICKET_ALPHABET.length)]).join('')}`;

@Injectable()
export class ContactService {
  private readonly logger = new Logger(ContactService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly captcha: CaptchaService,
    private readonly limits: RateLimitService,
    private readonly sessions: SessionService,
    @InjectEnv() private readonly env: Env,
  ) {}

  /** POST /contact: captcha first (like the mock), then the form, then the per-IP limit. */
  async send(body: unknown, request: Request, response: Response): Promise<ContactMessageResult> {
    const ip = clientIp(request, this.env.TRUST_CLOUDFLARE);
    const token = (body as { captchaToken?: unknown } | null)?.captchaToken;
    await this.captcha.verify(token, ip);

    const parsed = contactFormSchema.safeParse(body);
    if (!parsed.success) throw validationException(parsed.error.issues);
    const message = parsed.data;

    await this.checkLimit(ip, response);
    const customer = await resolveCustomer(this.sessions, request, response);
    for (let attempt = 0; attempt < 5; attempt++) {
      const ticketId = newTicketId();
      try {
        await this.prisma.contactMessage.create({
          data: {
            ticketId,
            name: message.name,
            phone: message.phone ?? null,
            email: message.email ?? null,
            subject: message.subject,
            message: message.message,
            userId: customer?.user.id ?? null,
            ipHash: pepperedHash(this.env.HASH_PEPPER, ip),
          },
        });
        return { ticketId };
      } catch (error) {
        const duplicate =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
        if (!duplicate) throw error;
      }
    }
    throw new Error('Could not allocate a contact ticket id');
  }

  private async checkLimit(ip: string, response: Response): Promise<void> {
    let result;
    try {
      result = await this.limits.hit(
        'contact',
        ip,
        CONTACT_LIMIT.limit,
        CONTACT_LIMIT.windowSeconds,
      );
    } catch (error) {
      this.logger.warn(`Contact limit skipped (Redis unavailable): ${(error as Error).message}`);
      return;
    }
    if (!result.allowed) {
      response.setHeader('Retry-After', String(result.resetSeconds));
      throw new AppException(
        429,
        ErrorCode.CONTACT_RATE_LIMITED,
        "You've sent several messages in a short time. Please try again in a few minutes, or call us.",
        { retryAfterSeconds: result.resetSeconds },
      );
    }
  }
}
