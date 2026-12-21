import { imageAsset, iso } from '../../contract/mappers.js';
import type { User } from '../../contract/types/index.js';
import type { User as UserRow } from '../../generated/prisma/client.js';

/** users row → the frontend `User` (never the password hash). */
export function toUser(row: UserRow): User {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    avatar: imageAsset(row.avatar),
    role: 'customer',
    phoneVerified: row.phoneVerifiedAt !== null,
    hasPassword: row.passwordHash !== null,
    createdAt: iso(row.createdAt),
  };
}
