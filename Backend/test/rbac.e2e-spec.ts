import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from '../src/guards/roles.guard';
import { Role } from '../src/auth/roles.enum';
import {
  getPermissionsForRole,
  Permission,
  roleHasPermission,
  ROLE_PERMISSIONS,
} from '../src/auth/permissions.enum';
import { RBAC_CONFIG } from '../src/auth/rbac.config';
import {
  ForbiddenError,
  InsufficientRoleError,
} from '../src/common/exceptions/api-error.exception';

function createContext(user: unknown): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({ user }),
    }),
  } as unknown as ExecutionContext;
}

function createGuard(requiredRoles: Role[]): RolesGuard {
  const reflector = {
    getAllAndOverride: jest.fn().mockReturnValue(requiredRoles),
  } as unknown as Reflector;
  return new RolesGuard(reflector);
}

describe('RBAC roles and permissions', () => {
  it('allows a mapped role that is explicitly required', () => {
    const guard = createGuard([Role.ADMIN]);
    expect(guard.canActivate(createContext({ role: Role.ADMIN }))).toBe(true);
  });

  it('fails closed for a role with no permission mapping', () => {
    const guard = createGuard([Role.ADMIN]);
    expect(() =>
      guard.canActivate(createContext({ role: 'unknown-role' })),
    ).toThrow(ForbiddenError);
  });

  it('rejects a mapped role that is not allowed on the route', () => {
    const guard = createGuard([Role.ADMIN]);
    expect(() =>
      guard.canActivate(createContext({ role: Role.USER })),
    ).toThrow(InsufficientRoleError);
  });

  it('allows public routes without role metadata', () => {
    const guard = createGuard([]);
    expect(guard.canActivate(createContext(undefined))).toBe(true);
  });

  it('rejects routes requiring a role when the request has no user', () => {
    const guard = createGuard([Role.USER]);
    expect(() => guard.canActivate(createContext(undefined))).toThrow(
      ForbiddenError,
    );
  });

  it('defines an explicit permission list for every supported role', () => {
    for (const role of Object.values(Role)) {
      expect(Array.isArray(RBAC_CONFIG[role])).toBe(true);
      expect(Array.isArray(ROLE_PERMISSIONS[role])).toBe(true);
      expect(RBAC_CONFIG[role]).toEqual(ROLE_PERMISSIONS[role]);
    }
  });

  it('grants each permission only to the intended roles', () => {
    expect(getPermissionsForRole(Role.USER)).toEqual([]);
    expect(roleHasPermission(Role.USER, Permission.VIEW_AUDIT_LOGS)).toBe(false);
    expect(roleHasPermission(Role.MODERATOR, Permission.MODERATE_CONTENT)).toBe(
      true,
    );
    expect(roleHasPermission(Role.MODERATOR, Permission.VIEW_AUDIT_LOGS)).toBe(
      false,
    );
    expect(roleHasPermission(Role.ADMIN, Permission.REQUEUE_JOBS)).toBe(true);
    expect(roleHasPermission(Role.ADMIN, Permission.REGISTER_WEBHOOKS)).toBe(
      false,
    );

    for (const permission of Object.values(Permission)) {
      expect(roleHasPermission(Role.SUPERADMIN, permission)).toBe(true);
    }
  });

  it('returns no permissions for an unmapped role', () => {
    expect(getPermissionsForRole('ghost' as Role)).toEqual([]);
    expect(roleHasPermission('ghost' as Role, Permission.MODERATE_CONTENT)).toBe(
      false,
    );
  });
});
