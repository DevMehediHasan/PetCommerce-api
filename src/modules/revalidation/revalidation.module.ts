import { Global, Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { RevalidateController } from './revalidate.controller.js';
import { RevalidationService } from './revalidation.service.js';

/** Storefront cache revalidation (outbox + queue). Global: every catalog/content writer uses it. */
@Global()
@Module({
  imports: [AdminModule],
  controllers: [RevalidateController],
  providers: [RevalidationService],
  exports: [RevalidationService],
})
export class RevalidationModule {}
