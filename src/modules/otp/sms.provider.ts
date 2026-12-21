import { Injectable } from '@nestjs/common';

import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';

/** Sends one SMS. Throws when the gateway refuses or is unreachable. */
export abstract class SmsProvider {
  abstract send(phone: string, text: string): Promise<void>;
}

/**
 * Development/test: prints the message to stdout (NOT through the logger, which redacts codes).
 * env validation refuses SMS_PROVIDER=console in production; a BD gateway comes before launch.
 */
@Injectable()
export class ConsoleSmsProvider extends SmsProvider {
  constructor(@InjectEnv() private readonly env: Env) {
    super();
  }

  send(phone: string, text: string): Promise<void> {
    if (this.env.NODE_ENV === 'development') {
      process.stdout.write(`\n[sms → ${phone}] ${text}\n\n`);
    }
    return Promise.resolve();
  }
}
