import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';

import type { Address } from '../../contract/types/index.js';
import { savedAddressSchema } from '../../contract/validation.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
} from '../session/customer-auth.guard.js';
import { type AddressInput, AddressesService } from './addresses.service.js';

@Controller('me/addresses')
@UseGuards(CustomerAuthGuard)
export class AddressesController {
  constructor(private readonly addresses: AddressesService) {}

  @Get()
  list(@CurrentCustomer() current: CurrentSession): Promise<Address[]> {
    return this.addresses.list(current.user.id);
  }

  @Post()
  create(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: savedAddressSchema }) body: AddressInput,
  ): Promise<Address> {
    return this.addresses.create(current.user.id, body);
  }

  @Put(':id')
  update(
    @CurrentCustomer() current: CurrentSession,
    @Param('id') id: string,
    @Body({ schema: savedAddressSchema }) body: AddressInput,
  ): Promise<Address> {
    return this.addresses.update(current.user.id, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentCustomer() current: CurrentSession, @Param('id') id: string): Promise<void> {
    await this.addresses.remove(current.user.id, id);
  }

  @Post(':id/default')
  @HttpCode(200)
  setDefault(
    @CurrentCustomer() current: CurrentSession,
    @Param('id') id: string,
  ): Promise<Address> {
    return this.addresses.setDefault(current.user.id, id);
  }
}
