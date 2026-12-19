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
import { ConfigService } from '@nestjs/config';
import { JwtStrategy } from '../src/auth/strategies/jwt.strategy';

function createConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: jest.fn((key: string, defaultValue?: unknown) =>
      values[key] !== undefined ? values[key] : defaultValue,
    ),
  } as unknown as ConfigService;
}

describe('JWT issuer and audience enforcement', () => {
  const secret = 'test-jwt-secret-with-sufficient-length';
  let userRepository: { findOne: jest.Mock };

  beforeEach(() => {
    userRepository = { findOne: jest.fn() };
  });

  function createStrategy(values: Record<string, string | undefined>) {
    return new JwtStrategy(
      createConfig({ JWT_SECRET: secret, ...values }),
      userRepository as any,
    );
  }

  it('configures passport-jwt to verify configured issuer and audience', () => {
    const strategy = createStrategy({
      JWT_ISSUER: 'quoin',
      JWT_AUDIENCE: 'quoin-api',
    });

    const options = (strategy as any)._verifOpts;
    expect(options.issuer).toBe('quoin');
    expect(options.audience).toBe('quoin-api');
  });

  it('omits issuer and audience verification when not configured', () => {
    const strategy = createStrategy({});

    const options = (strategy as any)._verifOpts;
    expect(options.issuer).toBeUndefined();
    expect(options.audience).toBeUndefined();
  });

  it('rejects a token with a mismatched issuer', async () => {
    const strategy = createStrategy({ JWT_ISSUER: 'quoin' });

    await expect(
      strategy.validate({ sub: 'user-1', iss: 'someone-else' } as any),
    ).rejects.toThrow(/issuer/i);
    expect(userRepository.findOne).not.toHaveBeenCalled();
  });

  it('rejects a token missing the configured audience', async () => {
    const strategy = createStrategy({ JWT_AUDIENCE: 'quoin-api' });

    await expect(
      strategy.validate({ sub: 'user-1' } as any),
    ).rejects.toThrow(/audience/i);
    expect(userRepository.findOne).not.toHaveBeenCalled();
  });

  it('rejects a token with a mismatched audience', async () => {
    const strategy = createStrategy({ JWT_AUDIENCE: 'quoin-api' });

    await expect(
      strategy.validate({ sub: 'user-1', aud: 'other-api' } as any),
    ).rejects.toThrow(/audience/i);
    expect(userRepository.findOne).not.toHaveBeenCalled();
  });

  it('accepts a valid token with matching issuer and audience', async () => {
    userRepository.findOne.mockResolvedValueOnce({
      id: 'user-1',
      isActive: true,
    });
    const strategy = createStrategy({
      JWT_ISSUER: 'quoin',
      JWT_AUDIENCE: 'quoin-api',
    });

    await expect(
      strategy.validate({
        sub: 'user-1',
        iss: 'quoin',
        aud: 'quoin-api',
      } as any),
    ).resolves.toMatchObject({ id: 'user-1' });
  });
});
