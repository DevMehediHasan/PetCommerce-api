import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import type { Paginated } from '../../contract/types/index.js';
import { emailSchema, personNameSchema } from '../../contract/validation.js';
import { pageRequest } from '../../core/http/pagination.js';
import { queryInt, queryText, uuidItem } from '../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission, RequireReauth } from './admin-access.js';
import type { AdminPrincipal } from './admin-session.service.js';
import { AdminUsersService, type AdminUserView } from './admin-users.service.js';
import { ROLES } from './permissions.js';

const roleSchema = z.enum(['admin', 'manager', 'order_handler', 'editor']);
const listSchema = z.object({
  q: queryText(100),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});
const createSchema = z.object({ email: emailSchema, name: personNameSchema, role: roleSchema });
const updateSchema = z
  .object({ name: personNameSchema.optional(), role: roleSchema.optional() })
  .refine((value) => value.name !== undefined || value.role !== undefined, {
    error: 'Nothing to change',
    path: ['name'],
  });

@Controller('admin/admin-users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Get()
  @RequirePermission('admin_users.manage')
  list(
    @Query({ schema: listSchema }) query: z.output<typeof listSchema>,
  ): Promise<Paginated<AdminUserView>> {
    return this.users.list(
      { q: query.q },
      pageRequest(query.page, query.pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  /** The fixed role × permission matrix (code is the source of truth). */
  @Get('roles')
  @RequirePermission('admin_users.manage')
  roles() {
    return Object.entries(ROLES).map(([code, role]) => ({
      code,
      name: role.name,
      permissions: [...role.permissions].sort(),
    }));
  }

  @Get(':id')
  @RequirePermission('admin_users.manage')
  get(@Param('id', { schema: uuidItem }) id: string): Promise<AdminUserView> {
    return this.users.get(id);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('admin_users.manage')
  @RequireReauth()
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createSchema }) body: z.output<typeof createSchema>,
    @Req() request: Request,
  ) {
    return this.users.create(admin, body, request);
  }

  @Patch(':id')
  @RequirePermission('admin_users.manage')
  @RequireReauth()
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateSchema }) body: z.output<typeof updateSchema>,
    @Req() request: Request,
  ): Promise<AdminUserView> {
    return this.users.update(admin, id, body, request);
  }

  @Post(':id/disable')
  @HttpCode(200)
  @RequirePermission('admin_users.manage')
  @RequireReauth()
  disable(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Req() request: Request,
  ): Promise<AdminUserView> {
    return this.users.disable(admin, id, request);
  }

  @Post(':id/enable')
  @HttpCode(200)
  @RequirePermission('admin_users.manage')
  @RequireReauth()
  enable(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Req() request: Request,
  ): Promise<AdminUserView> {
    return this.users.enable(admin, id, request);
  }

  @Post(':id/unlock')
  @HttpCode(200)
  @RequirePermission('admin_users.manage')
  @RequireReauth()
  unlock(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Req() request: Request,
  ): Promise<AdminUserView> {
    return this.users.unlock(admin, id, request);
  }

  @Post(':id/reset-2fa')
  @HttpCode(200)
  @RequirePermission('admin_users.manage')
  @RequireReauth()
  resetTwoFactor(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Req() request: Request,
  ): Promise<AdminUserView> {
    return this.users.resetTwoFactor(admin, id, request);
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  @RequirePermission('admin_users.manage')
  @RequireReauth()
  resetPassword(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Req() request: Request,
  ) {
    return this.users.resetPassword(admin, id, request);
  }
}
