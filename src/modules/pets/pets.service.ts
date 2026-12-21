import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { imageAsset, iso } from '../../contract/mappers.js';
import type { Pet, PetRecommendations, ProductListItem } from '../../contract/types/index.js';
import { idSchema, optionalText } from '../../contract/validation.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { validationException } from '../../core/errors/validation.js';
import { isUuid } from '../../core/http/query-params.js';
import { lockKey } from '../../core/prisma/locks.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { dhakaDate } from '../../core/time/dhaka.js';
import { type Pet as PetRow, Prisma } from '../../generated/prisma/client.js';
import { ProductsService } from '../catalog/products.service.js';
import { TaxonomyService } from '../catalog/taxonomy.js';
import { MediaService } from '../media/media.service.js';
import { lifeStageValue } from './life-stage.js';

export const MAX_PETS = 10;
const RECOMMENDATIONS = 8;
/** Products for every life stage also match a stage-specific search. */
const ALL_LIFE_STAGES = 'all-life-stages';

/** PetRequest (the mock's petSchema; the photo must be the customer's own upload). */
export const petRequestSchema = z.object({
  name: z.string().trim().min(1).max(40),
  typeCategoryId: idSchema,
  breed: optionalText(60)
    .nullable()
    .transform((value) => value ?? null),
  birthDate: z.union([z.null(), z.iso.date()]),
  // numeric(5,2): two decimals are kept.
  weightKg: z
    .number()
    .min(0.01, { error: 'Weight must be more than 0' })
    .max(200)
    .transform((value) => Math.round(value * 100) / 100)
    .nullable(),
  photo: z
    .object({
      url: z.string().max(2048),
      alt: z.string().max(200),
      width: z.number().int().positive().max(10_000),
      height: z.number().int().positive().max(10_000),
    })
    .nullable(),
});
export type PetInput = z.output<typeof petRequestSchema>;

const notFound = () => new AppException(404, ErrorCode.PET_NOT_FOUND, 'Pet not found.');

function toPet(row: PetRow): Pet {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    typeCategoryId: row.typeCategoryId,
    breed: row.breed,
    birthDate: row.birthDate ? row.birthDate.toISOString().slice(0, 10) : null,
    weightKg: row.weightKg === null ? null : Number(row.weightKg),
    photo: imageAsset(row.photo),
    createdAt: iso(row.createdAt),
  };
}

/**
 * The customer's pets (GET/POST /me/pets, PUT/DELETE /me/pets/:id) and recommendations
 * (GET /me/pets/:id/recommendations). Scoped to the session's user; another user's pet is
 * "not found".
 */
@Injectable()
export class PetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly taxonomy: TaxonomyService,
    private readonly products: ProductsService,
    private readonly media: MediaService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /** Oldest first (the mock appends). */
  async list(userId: string): Promise<Pet[]> {
    const rows = await this.prisma.pet.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toPet);
  }

  async create(userId: string, input: PetInput): Promise<Pet> {
    const data = await this.validated(userId, input);
    const row = await this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `pets:${userId}`);
      if ((await tx.pet.count({ where: { userId } })) >= MAX_PETS) {
        throw new AppException(422, ErrorCode.PET_LIMIT, `You can add up to ${MAX_PETS} pets.`);
      }
      return tx.pet.create({ data: { userId, ...data, createdAt: this.clock.now() } });
    });
    return toPet(row);
  }

  async update(userId: string, id: string, input: PetInput): Promise<Pet> {
    if (!isUuid(id)) throw notFound();
    const data = await this.validated(userId, input);
    const { count } = await this.prisma.pet.updateMany({ where: { id, userId }, data });
    if (!count) throw notFound();
    return toPet(await this.prisma.pet.findUniqueOrThrow({ where: { id } }));
  }

  async remove(userId: string, id: string): Promise<void> {
    if (!isUuid(id)) throw notFound();
    const { count } = await this.prisma.pet.deleteMany({ where: { id, userId } });
    if (!count) throw notFound();
  }

  /**
   * Up to 8 in-stock best sellers of the pet's type: first those for its life stage (or all life
   * stages), topped up with the type's other best sellers.
   */
  async recommendations(userId: string, id: string): Promise<PetRecommendations> {
    if (!isUuid(id)) throw notFound();
    const pet = await this.prisma.pet.findFirst({ where: { id, userId } });
    if (!pet) throw notFound();

    const taxonomy = await this.taxonomy.load();
    const type = taxonomy.category(pet.typeCategoryId);
    if (!type) return { lifeStage: null, products: [] };

    const stage = lifeStageValue(
      pet.birthDate ? pet.birthDate.toISOString().slice(0, 10) : null,
      dhakaDate(this.clock.now()),
    );
    const option = stage
      ? taxonomy.attributeByCode.get('lifeStage')?.options.find((o) => o.value === stage)
      : undefined;
    const lifeStage = option ? { value: option.value, label: option.label } : null;

    const base = {
      category: type.slug,
      inStock: true,
      sort: 'best_selling' as const,
      pageSize: RECOMMENDATIONS,
    };
    const matched: ProductListItem[] = lifeStage
      ? (
          await this.products.list({
            ...base,
            attributes: { lifeStage: [lifeStage.value, ALL_LIFE_STAGES] },
          })
        ).items
      : [];
    const fill = (await this.products.list(base)).items.filter(
      (p) => !matched.some((m) => m.id === p.id),
    );
    return { lifeStage, products: [...matched, ...fill].slice(0, RECOMMENDATIONS) };
  }

  /** Checks what the schema cannot: pet type, birth date not in the future, photo ownership. */
  private async validated(userId: string, input: PetInput) {
    const taxonomy = await this.taxonomy.load();
    const type = taxonomy.category(input.typeCategoryId);
    if (!type?.isPetType) {
      throw new AppException(422, ErrorCode.VALIDATION_FAILED, 'Choose a pet type.', {
        fieldErrors: { typeCategoryId: ['Invalid pet type'] },
      });
    }
    // Bangladesh calendar date: "today" picked at 01:00 in Dhaka is still today.
    if (input.birthDate && input.birthDate > dhakaDate(this.clock.now())) {
      throw validationException([
        { path: ['birthDate'], message: 'Birth date cannot be in the future' },
      ]);
    }
    let photo: Prisma.InputJsonValue | typeof Prisma.DbNull = Prisma.DbNull;
    if (input.photo) {
      // Only an image this customer uploaded (POST /uploads/pet-photo): no arbitrary URLs.
      const media = await this.media.findOwnedPetPhoto(userId, input.photo.url);
      if (!media) throw validationException([{ path: ['photo', 'url'], message: 'Invalid photo' }]);
      // Size from our record, not from the client.
      photo = {
        url: media.url,
        alt: input.photo.alt,
        width: media.width,
        height: media.height,
        mediaId: media.id,
      };
    }
    return {
      name: input.name,
      typeCategoryId: input.typeCategoryId,
      breed: input.breed,
      birthDate: input.birthDate ? new Date(`${input.birthDate}T00:00:00.000Z`) : null,
      weightKg: input.weightKg,
      photo,
    };
  }
}
