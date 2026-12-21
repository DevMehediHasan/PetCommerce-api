import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEMO_USER } from '../prisma/seed/data/mocks/orders.js';
import { seedDemo } from '../prisma/seed/demo.js';
import type {
  Address,
  CartLine,
  ImageAsset,
  Paginated,
  Pet,
  PetRecommendations,
  ProductListItem,
  Review,
  ReviewEligibility,
  WishlistItem,
} from '../src/contract/types/index.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import { dhakaDate } from '../src/core/time/dhaka.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { UPLOAD_LIMIT } from '../src/modules/media/media.service.js';
import { type Browser, newCustomer, passwordLogin } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

const NOW = Date.parse('2026-12-21T06:00:00.000Z');
const clock = { now: () => new Date(NOW) };
const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000' });

let prisma: PrismaClient;
let app: NestExpressApplication;

let phoneCounter = 0;
const newPhone = () => `0181${String(++phoneCounter).padStart(7, '0')}`;
const customer = () => newCustomer(app, newPhone());

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  const redis = new Redis(env.REDIS_URL);
  await redis.flushdb();
  await redis.quit();
  app = await createApp(env, { clock });
  await app.init();
}, 120_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

/* ─── Addresses ─────────────────────────────────────────────────────────── */

describe('addresses', () => {
  let location: { divisionId: string; districtId: string; areaId: string };
  let names: { divisionName: string; districtName: string; areaName: string };

  beforeAll(async () => {
    const area = await prisma.area.findFirstOrThrow({
      include: { district: { include: { division: true } } },
      orderBy: { name: 'asc' },
    });
    location = {
      divisionId: area.district.divisionId,
      districtId: area.districtId,
      areaId: area.id,
    };
    names = {
      divisionName: area.district.division.name,
      districtName: area.district.name,
      areaName: area.name,
    };
  });

  const body = (over: Record<string, unknown> = {}) => ({
    fullName: 'Rahim Uddin',
    phone: '+8801712345678',
    ...location,
    addressLine: 'House 1, Road 2, Block C',
    landmark: '',
    label: 'home',
    isDefault: false,
    ...over,
  });

  it('needs a session (401) and the CSRF token, and is never cached', async () => {
    const anonymous = await request(app.getHttpServer())
      .get(`/${API_PREFIX}/me/addresses`)
      .expect(401);
    expect(anonymous.body.code).toBe('UNAUTHENTICATED');

    const { b } = await customer();
    const list = await b.get('/me/addresses').expect(200);
    expect(list.headers['cache-control']).toBe('private, no-store');
    const noCsrf = await b.agent
      .post(`/${API_PREFIX}/me/addresses`)
      .set('Origin', 'http://localhost:3000')
      .send(body());
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.code).toBe('CSRF_FAILED');
  });

  it('create/update/default/delete keep exactly one default (mock rules)', async () => {
    const { b, userId } = await customer();
    const first = await b.post('/me/addresses', body()).expect(201);
    // The first address is always the default; names resolved, phone normalized, no empty landmark.
    expect(first.body).toEqual({
      id: expect.any(String),
      userId,
      fullName: 'Rahim Uddin',
      phone: '01712345678',
      ...location,
      ...names,
      addressLine: 'House 1, Road 2, Block C',
      label: 'home',
      isDefault: true,
    } satisfies Address);

    const second = await b
      .post('/me/addresses', body({ label: 'office', isDefault: true, landmark: 'Near mosque' }))
      .expect(201);
    expect(second.body.isDefault).toBe(true);
    expect(second.body.landmark).toBe('Near mosque');
    const third = await b.post('/me/addresses', body({ label: 'other' })).expect(201);
    expect(third.body.isDefault).toBe(false);

    // Default first, then newest.
    let list = (await b.get('/me/addresses').expect(200)).body as Address[];
    expect(list.map((a) => a.id)).toEqual([second.body.id, third.body.id, first.body.id]);

    // Unchecking "default" on the default keeps it default.
    const kept = await b
      .put(`/me/addresses/${second.body.id}`, body({ label: 'office', isDefault: false }))
      .expect(200);
    expect(kept.body.isDefault).toBe(true);
    expect(kept.body.landmark).toBeUndefined();

    const moved = await b.post(`/me/addresses/${first.body.id}/default`).expect(200);
    expect(moved.body.isDefault).toBe(true);
    list = (await b.get('/me/addresses').expect(200)).body as Address[];
    expect(list.filter((a) => a.isDefault).map((a) => a.id)).toEqual([first.body.id]);

    // Deleting the default promotes the newest remaining one.
    await b.del(`/me/addresses/${first.body.id}`).expect(204);
    list = (await b.get('/me/addresses').expect(200)).body as Address[];
    expect(list.map((a) => [a.id, a.isDefault])).toEqual([
      [third.body.id, true],
      [second.body.id, false],
    ]);
  });

  it('rejects an area that is not in the chosen district/division', async () => {
    const { b } = await customer();
    const otherDistrict = await prisma.district.findFirstOrThrow({
      where: { id: { not: location.districtId } },
    });
    const response = await b
      .post('/me/addresses', body({ districtId: otherDistrict.id }))
      .expect(422);
    expect(response.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Please select a valid area.',
      details: { fieldErrors: { areaId: ['Invalid area'] } },
    });
    const invalid = await b.post('/me/addresses', body({ phone: '123', addressLine: 'x' }));
    expect(invalid.status).toBe(422);
    expect(Object.keys(invalid.body.details.fieldErrors as object).sort()).toEqual([
      'addressLine',
      'phone',
    ]);
  });

  it('at most 10, also under concurrent requests (one default)', async () => {
    const { b, userId } = await customer();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => b.post('/me/addresses', body({ isDefault: true }))),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    const rejected = results.filter((r) => r.status !== 201);
    expect(rejected).toHaveLength(2);
    expect(rejected[0]!.body).toMatchObject({
      code: 'ADDRESS_LIMIT',
      message: 'You can save up to 10 addresses.',
    });
    expect(await prisma.address.count({ where: { userId, isDefault: true } })).toBe(1);
  });

  it("IDOR: another customer's address is not found", async () => {
    const owner = await customer();
    const other = await customer();
    const address = (await owner.b.post('/me/addresses', body()).expect(201)).body as Address;
    for (const response of [
      await other.b.put(`/me/addresses/${address.id}`, body()),
      await other.b.del(`/me/addresses/${address.id}`),
      await other.b.post(`/me/addresses/${address.id}/default`),
      await other.b.del('/me/addresses/not-a-uuid'),
    ]) {
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({
        code: 'ADDRESS_NOT_FOUND',
        message: 'Address not found.',
      });
    }
    expect((await other.b.get('/me/addresses').expect(200)).body).toEqual([]);
    expect(await prisma.address.count({ where: { id: address.id } })).toBe(1);
  });
});

/* ─── Uploads ───────────────────────────────────────────────────────────── */

const image = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } });

function upload(b: Browser, file: Buffer, filename = 'photo.jpg') {
  return b.upload('/uploads/pet-photo', 'file', file, filename);
}

describe('POST /uploads/pet-photo', () => {
  it('re-encodes to WebP: EXIF/GPS stripped, orientation applied, size capped, stored in the bucket', async () => {
    const { b, userId } = await customer();
    const original = await image(2000, 1500)
      .jpeg()
      .withExif({
        IFD0: { Copyright: 'secret-owner' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '23/1 48/1 0/1' },
      })
      .toBuffer();
    expect((await sharp(original).metadata()).exif).toBeDefined();

    const response = await upload(b, original).expect(201);
    const asset = response.body as ImageAsset;
    expect(asset).toEqual({
      url: expect.stringMatching(
        new RegExp(`^${env.STORAGE_PUBLIC_URL}/pets/[0-9a-f-]{36}\\.webp$`),
      ),
      alt: '',
      width: 1024,
      height: 768,
    });

    const stored = await fetch(asset.url);
    expect(stored.status).toBe(200);
    expect(stored.headers.get('content-type')).toBe('image/webp');
    const bytes = Buffer.from(await stored.arrayBuffer());
    const meta = await sharp(bytes).metadata();
    expect(meta.format).toBe('webp');
    expect([meta.width, meta.height]).toEqual([1024, 768]);
    expect(meta.exif).toBeUndefined();
    expect(bytes.includes('secret-owner')).toBe(false);

    const media = await prisma.media.findFirstOrThrow({ where: { url: asset.url } });
    expect(media).toMatchObject({
      ownerUserId: userId,
      purpose: 'pet_photo',
      mimeType: 'image/webp',
      width: 1024,
      height: 768,
      bytes: bytes.length,
    });

    // EXIF orientation 6 (rotated 90°): the stored image is upright.
    const rotated = await image(200, 100).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const upright = (await upload(b, rotated).expect(201)).body as ImageAsset;
    expect([upright.width, upright.height]).toEqual([100, 200]);

    // PNG and WebP are accepted too; small images are not enlarged.
    const png = (await upload(b, await image(64, 48).png().toBuffer(), 'a.png').expect(201))
      .body as ImageAsset;
    expect([png.width, png.height]).toEqual([64, 48]);
    await upload(b, await image(64, 48).webp().toBuffer(), 'a.webp').expect(201);
  });

  it('checks the real bytes: SVG, GIF, HTML and corrupt images are 415 UNSUPPORTED_FILE', async () => {
    const { b } = await customer();
    const gif = await image(10, 10).gif().toBuffer();
    const corruptJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(500, 7),
    ]);
    for (const [file, name] of [
      [
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        'x.svg',
      ],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'disguised.jpg'],
      [gif, 'x.gif'],
      [Buffer.from('<!doctype html><script>alert(1)</script>'), 'x.png'],
      [corruptJpeg, 'broken.jpg'],
    ] as const) {
      const response = await upload(b, file, name);
      expect(response.status).toBe(415);
      expect(response.body).toEqual({
        code: 'UNSUPPORTED_FILE',
        message: 'Use a JPG, PNG or WebP image.',
      });
    }
  });

  it('413 over 2 MB, 422 without a file, 400 when not multipart, 401 without a session', async () => {
    const { b } = await customer();
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024)]);
    const tooLarge = await upload(b, big);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body).toEqual({
      code: 'FILE_TOO_LARGE',
      message: 'The photo must be 2 MB or smaller.',
    });

    const noFile = await b.agent
      .post(`/${API_PREFIX}/uploads/pet-photo`)
      .set('Origin', 'http://localhost:3000')
      .set('X-CSRF-Token', b.csrf)
      .field('note', 'hello');
    expect(noFile.status).toBe(422);
    expect(noFile.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Choose a photo to upload.',
    });

    const json = await b.post('/uploads/pet-photo', { file: 'data:image/png;base64,AAAA' });
    expect(json.status).toBe(400);
    expect(json.body).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Expected multipart form data.',
    });

    const wrongField = await b.upload(
      '/uploads/pet-photo',
      'photo',
      await image(8, 8).png().toBuffer(),
      'a.png',
    );
    expect(wrongField.status).toBe(400);

    const anonymous = await request(app.getHttpServer())
      .post(`/${API_PREFIX}/uploads/pet-photo`)
      .set('Origin', 'http://localhost:3000')
      .attach('file', await image(8, 8).png().toBuffer(), 'a.png');
    expect(anonymous.status).toBe(403); // CSRF first (no token), never parsed
  });

  it(`per-customer limit (${UPLOAD_LIMIT.limit}/hour) → 429 RATE_LIMITED`, async () => {
    const { b, userId } = await customer();
    const redis = new Redis(env.REDIS_URL);
    await redis.set(`rl:${UPLOAD_LIMIT.name}:${userId}`, UPLOAD_LIMIT.limit, 'EX', 600);
    await redis.quit();
    const response = await upload(b, await image(8, 8).png().toBuffer(), 'a.png');
    expect(response.status).toBe(429);
    expect(response.body.code).toBe('RATE_LIMITED');
    expect(response.body.details.retryAfterSeconds).toBeGreaterThan(0);
  });
});

describe('uploads with storage down', () => {
  it('503 SERVICE_UNAVAILABLE, nothing recorded; the rest of the API keeps working', async () => {
    const down = await createApp(
      testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000', STORAGE_ENDPOINT: 'http://127.0.0.1:1' }),
      { clock },
    );
    await down.init();
    try {
      const { b, userId } = await newCustomer(down, newPhone());
      const response = await b.upload(
        '/uploads/pet-photo',
        'file',
        await image(20, 20).png().toBuffer(),
        'a.png',
      );
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('SERVICE_UNAVAILABLE');
      expect(await prisma.media.count({ where: { ownerUserId: userId } })).toBe(0);
      await b.get('/me/pets').expect(200);
    } finally {
      await down.close();
    }
  });
});

/* ─── Pets ──────────────────────────────────────────────────────────────── */

describe('pets', () => {
  let dogId: string;
  let dogSlug: string;
  let notPetTypeId: string;

  beforeAll(async () => {
    const dog = await prisma.category.findFirstOrThrow({
      where: { isPetType: true, isActive: true, deletedAt: null, slug: 'dog' },
    });
    dogId = dog.id;
    dogSlug = dog.slug;
    notPetTypeId = (await prisma.category.findFirstOrThrow({ where: { isPetType: false } })).id;
  });

  const petBody = (over: Record<string, unknown> = {}) => ({
    name: 'Bruno',
    typeCategoryId: dogId,
    breed: 'Labrador',
    birthDate: '2024-03-10',
    weightKg: 12.345,
    photo: null,
    ...over,
  });

  it('CRUD with an own uploaded photo (size from our record, mediaId never returned)', async () => {
    const { b, userId } = await customer();
    const photo = (await upload(b, await image(300, 200).jpeg().toBuffer()).expect(201))
      .body as ImageAsset;
    const created = await b
      .post('/me/pets', petBody({ photo: { ...photo, alt: 'Bruno', width: 9999, height: 1 } }))
      .expect(201);
    expect(created.body).toEqual({
      id: expect.any(String),
      userId,
      name: 'Bruno',
      typeCategoryId: dogId,
      breed: 'Labrador',
      birthDate: '2024-03-10',
      weightKg: 12.35,
      photo: { url: photo.url, alt: 'Bruno', width: 300, height: 200 },
      createdAt: new Date(NOW).toISOString(),
    } satisfies Pet);

    const second = await b
      .post('/me/pets', petBody({ name: 'Mini', breed: '', birthDate: null, weightKg: null }))
      .expect(201);
    expect(second.body).toMatchObject({
      breed: null,
      birthDate: null,
      weightKg: null,
      photo: null,
    });

    const updated = await b
      .put(`/me/pets/${created.body.id}`, petBody({ name: 'Bruno II', photo: null }))
      .expect(200);
    expect(updated.body).toMatchObject({ name: 'Bruno II', photo: null });

    const list = (await b.get('/me/pets').expect(200)).body as Pet[];
    expect(list.map((p) => p.name)).toEqual(['Bruno II', 'Mini']);

    await b.del(`/me/pets/${second.body.id}`).expect(204);
    expect(((await b.get('/me/pets').expect(200)).body as Pet[]).map((p) => p.id)).toEqual([
      created.body.id,
    ]);
  });

  it('photo must be an own upload: other customer, foreign URL and data URL are rejected', async () => {
    const owner = await customer();
    const thief = await customer();
    const photo = (await upload(owner.b, await image(50, 50).png().toBuffer(), 'a.png').expect(201))
      .body as ImageAsset;
    for (const url of [
      photo.url,
      'https://evil.example/tracker.png',
      'data:image/png;base64,iVBORw0KGgo=',
    ]) {
      const response = await thief.b.post(
        '/me/pets',
        petBody({ photo: { url, alt: '', width: 50, height: 50 } }),
      );
      expect(response.status).toBe(422);
      expect(response.body.details.fieldErrors).toEqual({ 'photo.url': ['Invalid photo'] });
    }
  });

  it('pet type must be a pet-type category; birth date not in the future (Dhaka date)', async () => {
    const { b } = await customer();
    const wrongType = await b.post('/me/pets', petBody({ typeCategoryId: notPetTypeId }));
    expect(wrongType.status).toBe(422);
    expect(wrongType.body).toMatchObject({
      message: 'Choose a pet type.',
      details: { fieldErrors: { typeCategoryId: ['Invalid pet type'] } },
    });
    // NOW is 12:00 in Dhaka on 2026-12-21: today is fine, tomorrow is not.
    await b.post('/me/pets', petBody({ birthDate: '2026-12-21' })).expect(201);
    const future = await b.post('/me/pets', petBody({ birthDate: '2026-12-22' }));
    expect(future.status).toBe(422);
    expect(future.body.details.fieldErrors).toEqual({
      birthDate: ['Birth date cannot be in the future'],
    });
    const invalid = await b.post(
      '/me/pets',
      petBody({ name: '', weightKg: 0, birthDate: '2024-13-01' }),
    );
    expect(invalid.status).toBe(422);
    expect(Object.keys(invalid.body.details.fieldErrors as object).sort()).toEqual([
      'birthDate',
      'name',
      'weightKg',
    ]);
  });

  it('at most 10 pets; IDOR → 404 PET_NOT_FOUND', async () => {
    const { b } = await customer();
    const results = await Promise.all(
      Array.from({ length: 11 }, () => b.post('/me/pets', petBody())),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.find((r) => r.status !== 201)!.body).toMatchObject({
      code: 'PET_LIMIT',
      message: 'You can add up to 10 pets.',
    });

    const other = await customer();
    const petId = (results.find((r) => r.status === 201)!.body as Pet).id;
    for (const response of [
      await other.b.put(`/me/pets/${petId}`, petBody()),
      await other.b.del(`/me/pets/${petId}`),
      await other.b.get(`/me/pets/${petId}/recommendations`),
    ]) {
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'PET_NOT_FOUND', message: 'Pet not found.' });
    }
  });

  it('recommendations: life stage from age, stage products first, topped up with best sellers', async () => {
    const { b } = await customer();
    const puppy = (
      await b
        .post('/me/pets', petBody({ birthDate: dhakaDate(new Date(NOW - 150 * 86_400_000)) }))
        .expect(201)
    ).body as Pet;
    const unknownAge = (await b.post('/me/pets', petBody({ birthDate: null })).expect(201))
      .body as Pet;

    const listing = async (query: string) =>
      ((await b.get(`/products?${query}`).expect(200)).body as Paginated<ProductListItem>).items;
    const base = `category=${dogSlug}&inStock=1&sort=best_selling&pageSize=8`;
    const stage = await listing(`${base}&attr.lifeStage=baby,all-life-stages`);
    const best = await listing(base);
    const expected = [...stage, ...best.filter((p) => !stage.some((s) => s.id === p.id))].slice(
      0,
      8,
    );

    const rec = (await b.get(`/me/pets/${puppy.id}/recommendations`).expect(200))
      .body as PetRecommendations;
    expect(rec.lifeStage).toEqual({ value: 'baby', label: expect.any(String) });
    expect(rec.products.map((p) => p.id)).toEqual(expected.map((p) => p.id));
    expect(rec.products.length).toBeGreaterThan(0);
    expect(rec.products.every((p) => p.inStock)).toBe(true);

    const plain = (await b.get(`/me/pets/${unknownAge.id}/recommendations`).expect(200))
      .body as PetRecommendations;
    expect(plain.lifeStage).toBeNull();
    expect(plain.products.map((p) => p.id)).toEqual(best.map((p) => p.id));
  });
});

/* ─── Cart & wishlist ───────────────────────────────────────────────────── */

describe('cart & wishlist sync', () => {
  let low: string; // stock 4
  let soldOut: string; // stock 0
  let plenty: string; // stock 100
  let hidden: string; // product not active
  const unknown = '0190a5f2-0000-7000-8000-000000000001';

  beforeAll(async () => {
    const variants = await prisma.productVariant.findMany({
      where: { deletedAt: null, product: { status: 'active', deletedAt: null } },
      orderBy: { sku: 'asc' },
      distinct: ['productId'],
      take: 4,
    });
    [low, soldOut, plenty, hidden] = variants.map((v) => v.id) as [string, string, string, string];
    await prisma.productVariant.update({ where: { id: low }, data: { stock: 4 } });
    await prisma.productVariant.update({ where: { id: soldOut }, data: { stock: 0 } });
    await prisma.productVariant.update({ where: { id: plenty }, data: { stock: 100 } });
    await prisma.product.update({
      where: { id: variants[3]!.productId },
      data: { status: 'draft' },
    });
  });

  it('merge adds duplicates and caps them (stock, per-item limit 10); order is kept', async () => {
    const { b } = await customer();
    expect((await b.get('/me/cart').expect(200)).body).toEqual([]);
    await b.put('/me/cart', { lines: [{ variantId: low, quantity: 2 }] }).expect(200);
    const merged = await b
      .post('/me/cart/merge', {
        lines: [
          { variantId: plenty, quantity: 50 },
          { variantId: low, quantity: 3 },
          { variantId: soldOut, quantity: 5 },
          { variantId: unknown, quantity: 1 },
          { variantId: hidden, quantity: 1 },
        ],
      })
      .expect(200);
    const expected: CartLine[] = [
      { variantId: low, quantity: 4 },
      { variantId: plenty, quantity: 10 },
      { variantId: soldOut, quantity: 1 },
    ];
    expect(merged.body).toEqual(expected);
    expect((await b.get('/me/cart').expect(200)).body).toEqual(expected);

    // Replace keeps the given order.
    const replaced = await b
      .put('/me/cart', {
        lines: [
          { variantId: soldOut, quantity: 1 },
          { variantId: low, quantity: 1 },
        ],
      })
      .expect(200);
    expect(replaced.body).toEqual([
      { variantId: soldOut, quantity: 1 },
      { variantId: low, quantity: 1 },
    ]);
    expect((await b.get('/me/cart').expect(200)).body).toEqual(replaced.body);
    await b.put('/me/cart', { lines: [] }).expect(200);
    expect((await b.get('/me/cart').expect(200)).body).toEqual([]);
  });

  it('concurrent merges do not lose or duplicate lines', async () => {
    const { b } = await customer();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        b.post('/me/cart/merge', { lines: [{ variantId: plenty, quantity: 1 }] }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect((await b.get('/me/cart').expect(200)).body).toEqual([
      { variantId: plenty, quantity: 6 },
    ]);
  });

  it('validates lines (quantity 1–1000, max 200 lines, ids)', async () => {
    const { b } = await customer();
    for (const lines of [
      [{ variantId: low, quantity: 0 }],
      [{ variantId: low, quantity: 1.5 }],
      [{ variantId: 'nope', quantity: 1 }],
      Array.from({ length: 201 }, () => ({ variantId: low, quantity: 1 })),
    ]) {
      const response = await b.put('/me/cart', { lines });
      expect(response.status).toBe(422);
      expect(response.body.code).toBe('VALIDATION_FAILED');
    }
  });

  it('wishlist merge: earliest addedAt wins, newest first, unknown products dropped', async () => {
    const { b } = await customer();
    const products = await prisma.product.findMany({
      where: { deletedAt: null },
      orderBy: { slug: 'asc' },
      take: 3,
    });
    const [p1, p2, p3] = products.map((p) => p.id) as [string, string, string];
    await b
      .put('/me/wishlist', { items: [{ productId: p1, addedAt: '2026-12-10T00:00:00.000Z' }] })
      .expect(200);
    const merged = await b
      .post('/me/wishlist/merge', {
        items: [
          { productId: p1, addedAt: '2026-12-01T00:00:00.000Z' },
          { productId: p2, addedAt: '2026-12-05T00:00:00.000Z' },
          { productId: unknown, addedAt: '2026-12-15T00:00:00.000Z' },
          { productId: p3, addedAt: '2030-01-01T00:00:00.000Z' },
        ],
      })
      .expect(200);
    const expected: WishlistItem[] = [
      { productId: p3, addedAt: new Date(NOW).toISOString() },
      { productId: p2, addedAt: '2026-12-05T00:00:00.000Z' },
      { productId: p1, addedAt: '2026-12-01T00:00:00.000Z' },
    ];
    expect(merged.body).toEqual(expected);
    expect((await b.get('/me/wishlist').expect(200)).body).toEqual(expected);
    const bad = await b.put('/me/wishlist', { items: [{ productId: p1, addedAt: 'yesterday' }] });
    expect(bad.status).toBe(422);
  });

  it('each customer only sees their own cart and wishlist', async () => {
    const a = await customer();
    const other = await customer();
    await a.b.put('/me/cart', { lines: [{ variantId: plenty, quantity: 2 }] }).expect(200);
    expect((await other.b.get('/me/cart').expect(200)).body).toEqual([]);
    expect((await other.b.get('/me/wishlist').expect(200)).body).toEqual([]);
  });
});

/* ─── Review submit ─────────────────────────────────────────────────────── */

describe('review submit & eligibility', () => {
  let deliveredProductId: string;
  let otherProductId: string;

  beforeAll(async () => {
    const item = await prisma.orderItem.findFirstOrThrow({
      where: { order: { status: 'delivered', user: { email: DEMO_USER.email } } },
    });
    deliveredProductId = item.productId;
    otherProductId = (
      await prisma.product.findFirstOrThrow({
        where: {
          status: 'active',
          deletedAt: null,
          id: { not: deliveredProductId },
          orderItems: { none: { order: { user: { email: DEMO_USER.email } } } },
        },
      })
    ).id;
  });

  // Markup is kept as literal text: stored and returned verbatim, never interpreted as HTML.
  const review = {
    rating: 5,
    title: '  Great <b>food</b>  ',
    body: 'My dog loves it <script>alert(1)</script> & will buy again.',
  };

  it('only after a delivered order with the product; pending until moderated', async () => {
    const stranger = await customer();
    const notYet = (
      await stranger.b.get(`/me/reviews/eligibility?productId=${deliveredProductId}`).expect(200)
    ).body as ReviewEligibility;
    expect(notYet).toEqual({ canReview: false, reason: 'not_purchased', review: null });
    const refused = await stranger.b.post(`/products/${deliveredProductId}/reviews`, review);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('REVIEW_NOT_ELIGIBLE');

    const demo = await passwordLogin(app, DEMO_USER.email, DEMO_USER.password);
    expect(
      (await demo.b.get(`/me/reviews/eligibility?productId=${deliveredProductId}`).expect(200))
        .body,
    ).toEqual({ canReview: true, reason: null, review: null });
    const notBought = await demo.b.post(`/products/${otherProductId}/reviews`, review);
    expect(notBought.status).toBe(403);

    const before = await prisma.product.findUniqueOrThrow({ where: { id: deliveredProductId } });
    // Two submits at once: exactly one review.
    const [first, second] = await Promise.all([
      demo.b.post(`/products/${deliveredProductId}/reviews`, review),
      demo.b.post(`/products/${deliveredProductId}/reviews`, review),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const created = (first.status === 201 ? first : second).body as Review;
    expect(created).toEqual({
      id: expect.any(String),
      productId: deliveredProductId,
      userId: demo.userId,
      authorName: 'Demo C.',
      rating: 5,
      title: 'Great <b>food</b>',
      body: 'My dog loves it <script>alert(1)</script> & will buy again.',
      images: [],
      isVerifiedPurchase: true,
      status: 'pending',
      createdAt: new Date(NOW).toISOString(),
    } satisfies Review);
    expect((first.status === 409 ? first : second).body).toMatchObject({
      code: 'REVIEW_ALREADY_EXISTS',
      message: 'You have already reviewed this product.',
    });

    const eligibility = (
      await demo.b.get(`/me/reviews/eligibility?productId=${deliveredProductId}`).expect(200)
    ).body as ReviewEligibility;
    expect(eligibility).toEqual({ canReview: false, reason: 'already_reviewed', review: created });

    // Not public and no effect on the rating until approved.
    const publicList = (
      await request(app.getHttpServer())
        .get(`/${API_PREFIX}/products/${deliveredProductId}/reviews?pageSize=60`)
        .expect(200)
    ).body as Paginated<Review>;
    expect(publicList.items.some((r) => r.id === created.id)).toBe(false);
    const after = await prisma.product.findUniqueOrThrow({ where: { id: deliveredProductId } });
    expect([after.ratingCount, after.ratingAverage]).toEqual([
      before.ratingCount,
      before.ratingAverage,
    ]);
    const row = await prisma.review.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.orderItemId).not.toBeNull();
    expect([row.title, row.body]).toEqual([created.title, created.body]);
  });

  it('validation, unknown product, login required', async () => {
    const { b } = await customer();
    const invalid = await b.post(`/products/${deliveredProductId}/reviews`, {
      rating: 6,
      body: 'short',
    });
    expect(invalid.status).toBe(422);
    expect(Object.keys(invalid.body.details.fieldErrors as object).sort()).toEqual([
      'body',
      'rating',
    ]);
    // Length limits (frontend reviewFormSchema): title ≤ 100, body 10–2000 after trimming.
    const tooLong = await b.post(`/products/${deliveredProductId}/reviews`, {
      rating: 4,
      title: 't'.repeat(101),
      body: 'b'.repeat(2001),
    });
    expect(tooLong.status).toBe(422);
    expect(tooLong.body.details.fieldErrors).toEqual({
      title: ['Must be at most 100 characters'],
      body: ['Review must be at most 2000 characters'],
    });
    const padded = await b.post(`/products/${deliveredProductId}/reviews`, {
      rating: 4,
      body: `   ${'x'.repeat(9)}   `,
    });
    expect(padded.body.details.fieldErrors).toEqual({
      body: ['Review must be at least 10 characters'],
    });
    const unknownProduct = await b.post(
      '/products/0190a5f2-0000-7000-8000-00000000abcd/reviews',
      review,
    );
    expect(unknownProduct.status).toBe(404);
    const badQuery = await b.get('/me/reviews/eligibility?productId=nope');
    expect(badQuery.status).toBe(422);

    const anonymous = await request(app.getHttpServer())
      .get(`/${API_PREFIX}/me/reviews/eligibility?productId=${deliveredProductId}`)
      .expect(401);
    expect(anonymous.body.code).toBe('UNAUTHENTICATED');
  });
});
