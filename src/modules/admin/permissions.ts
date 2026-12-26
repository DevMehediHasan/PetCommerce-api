/**
 * Admin permission catalog and the default grant per role. Single source for seed:base and (B5a)
 * the permission guard. One role per admin user.
 */
export const PERMISSIONS = {
  'dashboard.read': 'View dashboard counts and the action queue',
  'dashboard.revenue': 'View revenue, refunds and other money figures on the dashboard',
  'products.read': 'View products, variants and stock',
  'products.write': 'Create, edit and archive products, variants and images',
  'products.pricing': 'Set prices, compare-at prices and initial stock (variant create)',
  'categories.write': 'Manage categories',
  'attributes.write': 'Manage attributes and options',
  'brands.write': 'Manage brands',
  'inventory.adjust': 'Adjust stock manually',
  'orders.read': 'View orders',
  'orders.update': 'Change order status and courier details',
  'orders.cancel': 'Cancel orders',
  'orders.notes': 'Read and write internal order notes',
  'refunds.create': 'Record refunds',
  'refunds.process': 'Send refunds, mark them processed or failed, retry them',
  'payments.review': 'Resolve payments that need manual review',
  'customers.read': 'View customers',
  'customers.update': 'Block or unblock customers, block phones for cash on delivery',
  'support.read': 'Read contact messages',
  'support.write': 'Handle contact messages (status, internal note)',
  'coupons.read': 'View coupons',
  'coupons.write': 'Manage coupons',
  'content.write': 'Manage banners, flash sales, blog, pages and FAQ',
  'reviews.moderate': 'Approve or reject reviews',
  'media.upload': 'Upload images',
  'settings.read': 'View store settings',
  'settings.write': 'Change store settings',
  'admin_users.manage': 'Manage admin users',
  'audit_logs.read': 'Read the audit log',
  'cache.revalidate': 'Trigger storefront cache revalidation by hand',
} as const;

export type PermissionCode = keyof typeof PERMISSIONS;
export type AdminRoleCode = 'admin' | 'manager' | 'order_handler' | 'editor';

const ALL = Object.keys(PERMISSIONS) as PermissionCode[];

export const ROLES: Record<
  AdminRoleCode,
  { name: string; permissions: readonly PermissionCode[] }
> = {
  admin: { name: 'Admin', permissions: ALL },
  manager: {
    name: 'Manager',
    permissions: ALL.filter((code) => code !== 'admin_users.manage' && code !== 'settings.write'),
  },
  order_handler: {
    name: 'Order handler',
    permissions: [
      'dashboard.read',
      'orders.read',
      'orders.update',
      'orders.cancel',
      'orders.notes',
      'refunds.create',
      'customers.read',
      'products.read',
      'coupons.read',
      'support.read',
      'support.write',
    ],
  },
  editor: {
    name: 'Editor',
    permissions: [
      'dashboard.read',
      'products.read',
      'products.write',
      'categories.write',
      'attributes.write',
      'brands.write',
      'content.write',
      'reviews.moderate',
      'media.upload',
    ],
  },
};
