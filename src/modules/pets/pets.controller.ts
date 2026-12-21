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

import type { Pet, PetRecommendations } from '../../contract/types/index.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
} from '../session/customer-auth.guard.js';
import { type PetInput, petRequestSchema, PetsService } from './pets.service.js';

@Controller('me/pets')
@UseGuards(CustomerAuthGuard)
export class PetsController {
  constructor(private readonly pets: PetsService) {}

  @Get()
  list(@CurrentCustomer() current: CurrentSession): Promise<Pet[]> {
    return this.pets.list(current.user.id);
  }

  @Post()
  create(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: petRequestSchema }) body: PetInput,
  ): Promise<Pet> {
    return this.pets.create(current.user.id, body);
  }

  @Put(':id')
  update(
    @CurrentCustomer() current: CurrentSession,
    @Param('id') id: string,
    @Body({ schema: petRequestSchema }) body: PetInput,
  ): Promise<Pet> {
    return this.pets.update(current.user.id, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentCustomer() current: CurrentSession, @Param('id') id: string): Promise<void> {
    await this.pets.remove(current.user.id, id);
  }

  @Get(':id/recommendations')
  recommendations(
    @CurrentCustomer() current: CurrentSession,
    @Param('id') id: string,
  ): Promise<PetRecommendations> {
    return this.pets.recommendations(current.user.id, id);
  }
}
