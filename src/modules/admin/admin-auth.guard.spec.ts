import { Controller, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';

import { AdminAuthGuard, isAdminController } from './admin-auth.guard.js';
import type { AdminSessionService } from './admin-session.service.js';

@Controller('admin/things')
class UndeclaredAdminController {
  list() {
    return [];
  }
}

@Controller('products')
class ShopController {
  list() {
    return [];
  }
}

function context(controller: new () => object): ExecutionContext {
  const instance = new controller() as { list: () => unknown };
  const response = { setHeader: vi.fn() };
  return {
    getType: () => 'http',
    getClass: () => controller,
    getHandler: () => instance.list,
    switchToHttp: () => ({ getRequest: () => ({ cookies: {} }), getResponse: () => response }),
  } as unknown as ExecutionContext;
}

describe('admin guard', () => {
  const sessions = {
    readToken: vi.fn(),
    lookup: vi.fn(),
    hasCookie: vi.fn(() => false),
  } as unknown as AdminSessionService;
  const guard = new AdminAuthGuard(new Reflector(), sessions);

  it('recognises admin controllers by path', () => {
    expect(isAdminController(UndeclaredAdminController)).toBe(true);
    expect(isAdminController(ShopController)).toBe(false);
  });

  it('DEFAULT DENY: an admin route without an access rule is refused (403)', async () => {
    await expect(guard.canActivate(context(UndeclaredAdminController))).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  it('leaves non-admin routes alone', async () => {
    await expect(guard.canActivate(context(ShopController))).resolves.toBe(true);
  });
});
