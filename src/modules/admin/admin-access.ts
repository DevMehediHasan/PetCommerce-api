import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

import type { AdminPrincipal } from './admin-session.service.js';
import type { PermissionCode } from './permissions.js';

/**
 * Access rule of an admin route. DEFAULT DENY: the admin guard rejects (403) any route under
 * `admin/` that declares none of these, and a test fails for it.
 *
 *   public         — no session needed (login, GET session)
 *   pre-auth       — any valid session, also before 2FA (enroll, verify, logout)
 *   session        — 2FA done; allowed while a password change is due (session, logout-all,
 *                    re-auth, password change)
 *   authenticated  — 2FA done, password current, no specific permission (own sessions, …)
 *   permission     — like authenticated, plus the role must grant the permission
 */
export type AdminAccess =
  | { kind: 'public' }
  | { kind: 'pre-auth' }
  | { kind: 'session' }
  | { kind: 'authenticated' }
  | { kind: 'permission'; permission: PermissionCode };

export const ADMIN_ACCESS_KEY = 'admin:access';
export const ADMIN_REAUTH_KEY = 'admin:reauth';

const access = (rule: AdminAccess) => SetMetadata(ADMIN_ACCESS_KEY, rule);

export const AdminPublic = () => access({ kind: 'public' });
export const AdminPreAuth = () => access({ kind: 'pre-auth' });
export const AdminSessionOnly = () => access({ kind: 'session' });
export const AdminAuthenticated = () => access({ kind: 'authenticated' });
export const RequirePermission = (permission: PermissionCode) =>
  access({ kind: 'permission', permission });
/** Sensitive action: password + TOTP re-checked within the last 5 minutes (POST /auth/reauth). */
export const RequireReauth = () => SetMetadata(ADMIN_REAUTH_KEY, true);

export type RequestWithAdmin = Request & { admin?: AdminPrincipal };

/** The admin resolved by the admin guard (throws if the route has no session rule). */
export const CurrentAdmin = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AdminPrincipal => {
    const admin = context.switchToHttp().getRequest<RequestWithAdmin>().admin;
    if (!admin) throw new Error('CurrentAdmin used on a route without an admin session');
    return admin;
  },
);

/** Like CurrentAdmin, but null when logged out (public routes). */
export const OptionalAdmin = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AdminPrincipal | null =>
    context.switchToHttp().getRequest<RequestWithAdmin>().admin ?? null,
);
