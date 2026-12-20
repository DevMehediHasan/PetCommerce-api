import { Module } from '@nestjs/common';

import { PgSearchService, SearchService } from './search.service.js';

@Module({
  providers: [{ provide: SearchService, useClass: PgSearchService }],
  exports: [SearchService],
})
export class SearchModule {}
