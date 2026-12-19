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
