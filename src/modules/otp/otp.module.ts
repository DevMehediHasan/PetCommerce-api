import { Module } from '@nestjs/common';

import { OtpController } from './otp.controller.js';
import { OtpService } from './otp.service.js';
import { ConsoleSmsProvider, SmsProvider } from './sms.provider.js';

@Module({
  controllers: [OtpController],
  providers: [OtpService, { provide: SmsProvider, useClass: ConsoleSmsProvider }],
  exports: [OtpService],
})
export class OtpModule {}
