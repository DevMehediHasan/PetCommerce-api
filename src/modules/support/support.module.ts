import { Body, Controller, HttpCode, Module, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import type { ContactMessageResult } from '../../contract/types/index.js';
import { AdminModule } from '../admin/admin.module.js';
import { SessionModule } from '../session/session.module.js';
import { AdminContactController } from './admin/admin-contact.controller.js';
import { AdminContactService } from './admin/admin-contact.service.js';
import { ContactService } from './contact.service.js';

@Controller('contact')
export class ContactController {
  constructor(private readonly contact: ContactService) {}

  /** The body is validated in the service, after the captcha (mock order). */
  @Post()
  @HttpCode(200)
  send(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ContactMessageResult> {
    return this.contact.send(body, request, response);
  }
}

@Module({
  imports: [AdminModule, SessionModule],
  controllers: [ContactController, AdminContactController],
  providers: [ContactService, AdminContactService],
})
export class SupportModule {}
