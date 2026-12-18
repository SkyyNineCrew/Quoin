import { Role } from './roles.enum';

export enum Permission {
  VIEW_AUDIT_LOGS = 'view_audit_logs',
  REQUEUE_JOBS = 'requeue_jobs',
  REGISTER_WEBHOOKS = 'register_webhooks',
  MODERATE_CONTENT = 'moderate_content',
}

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  [Role.USER]: [],

  [Role.MODERATOR]: [Permission.MODERATE_CONTENT],

  [Role.ADMIN]: [
    Permission.MODERATE_CONTENT,
    Permission.VIEW_AUDIT_LOGS,
    Permission.REQUEUE_JOBS,
  ],

  [Role.SUPERADMIN]: Object.values(Permission),
};

export function getPermissionsForRole(role: Role): Permission[] {
  return ROLE_PERMISSIONS[role] ?? [];
}

export function roleHasPermission(role: Role, permission: Permission): boolean {
  return getPermissionsForRole(role).includes(permission);
}
