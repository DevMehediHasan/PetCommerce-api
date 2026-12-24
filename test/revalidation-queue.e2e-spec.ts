import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/bootstrap.js';
import { PrismaService } from '../src/core/prisma/prisma.service.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { enqueueRevalidation } from '../src/modules/revalidation/revalidation-outbox.js';
import {
  REVALIDATION_QUEUE,
  RevalidationService,
} from '../src/modules/revalidation/revalidation.service.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

/**
 * The real queue: workers ON (JOBS_ENABLED=true), kicks through BullMQ, a fake frontend.
 * The 10 s sweep also runs here; the assertions hold with or without it.
 */
const SECRET = 'revalidate-secret-for-tests-0123456789';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Call {
  tags: string[];
  startedAt: number;
  endedAt?: number;
}
const calls: Call[] = [];
let hold: (tags: string[]) => number = () => 0;
let stub: Server;

let prisma: PrismaClient;
let app: NestExpressApplication;
let redis: Redis;
let revalidation: RevalidationService;
let db: PrismaService;
let queue: Queue;

/** Finished "dispatch" jobs (kicks), not the periodic "sweep" ones. */
const dispatchRuns = async () =>
  (await queue.getJobs(['completed'], 0, 1000)).filter((job) => job.name === 'dispatch').length;

async function waitFor(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await sleep(50);
  }
}

/** A committed change + the kick every writer does after its commit. */
async function change(tags: string[]): Promise<void> {
  await db.$transaction((tx) => enqueueRevalidation(tx, tags));
  await revalidation.kick();
}

const sentTags = () => new Set(calls.flatMap((c) => c.tags));

beforeAll(async () => {
  stub = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const call: Call = { tags: (JSON.parse(body) as { tags: string[] }).tags, startedAt: 0 };
      call.startedAt = Date.now();
      calls.push(call);
      setTimeout(() => {
        call.endedAt = Date.now();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"revalidated":true}');
      }, hold(call.tags));
    });
  });
  const url = await new Promise<string>((resolve) =>
    stub.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(stub.address() as AddressInfo).port}/api/revalidate`),
    ),
  );
  const env = testEnv({ JOBS_ENABLED: 'true', REVALIDATE_URL: url, REVALIDATE_SECRET: SECRET });
  prisma = createTestPrisma();
  await truncateAll(prisma);
  redis = new Redis(env.REDIS_URL);
  await redis.flushdb();
  app = await createApp(env);
  await app.init();
  revalidation = app.get(RevalidationService);
  db = app.get(PrismaService);
  queue = new Queue(REVALIDATION_QUEUE, {
    connection: new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }),
  });
}, 120_000);

beforeEach(() => {
  calls.length = 0;
  hold = () => 0;
});

afterAll(async () => {
  await queue?.close();
  await app?.close();
  await redis?.flushdb();
  await redis?.quit();
  await prisma?.$disconnect();
  await new Promise((resolve) => stub?.close(resolve));
});

describe('revalidation through BullMQ', () => {
  it('50 saves within one second → at most 3 POSTs, every tag delivered', async () => {
    const tags = Array.from({ length: 50 }, (_, i) => `product:burst-${i}`);
    for (const tag of tags) {
      await change([tag]);
      await sleep(15);
    }
    await waitFor(() => tags.every((tag) => sentTags().has(tag)));
    expect(calls.length).toBeLessThanOrEqual(3);
    await sleep(300);
    expect(await prisma.revalidationOutbox.count()).toBe(0);
  });

  it('a change made while a POST is running gets its own POST after it (dedupe never drops it)', async () => {
    hold = (tags) => (tags.includes('product:slow') ? 2_500 : 0);
    const runsBefore = await dispatchRuns();
    await change(['product:slow']);
    await waitFor(() => calls.some((c) => c.tags.includes('product:slow')));
    // The job is ACTIVE now (its POST is in flight). A new change + kick:
    await change(['product:during']);
    await waitFor(() => sentTags().has('product:during'));
    const slow = calls.find((c) => c.tags.includes('product:slow'))!;
    const during = calls.find((c) => c.tags.includes('product:during'))!;
    // Not in the running POST (claimed before it committed): a later one, after it finished.
    expect(slow.tags).not.toContain('product:during');
    expect(during.startedAt).toBeGreaterThanOrEqual(slow.endedAt!);
    // The kick during the active job was not swallowed by deduplication: BullMQ ran another
    // dispatch job after the active one (keepLastIfActive).
    const until = Date.now() + 15_000;
    while ((await dispatchRuns()) < runsBefore + 2 && Date.now() < until) await sleep(100);
    expect(await dispatchRuns()).toBeGreaterThanOrEqual(runsBefore + 2);
    await sleep(300);
    expect(await prisma.revalidationOutbox.count()).toBe(0);
  });
});
