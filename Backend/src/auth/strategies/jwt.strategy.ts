import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../entities/user.entity';
import { JwtPayload } from '../services/jwt-auth.service';
import { TokenInvalidError, UnauthorizedError } from '../../common/exceptions/api-error.exception';

type JwtClaims = JwtPayload & {
  iss?: string;
  aud?: string | string[];
};

function parseAudience(value?: string): string | string[] | undefined {
  if (!value) {
    return undefined;
  }

  const audiences = value
    .split(',')
    .map((audience) => audience.trim())
    .filter(Boolean);

  if (audiences.length === 0) {
    return undefined;
  }

  return audiences.length === 1 ? audiences[0] : audiences;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
  ) {
    const secret = configService.get('JWT_SECRET');
    if (!secret) {
      throw new Error(
        'JWT_SECRET is not defined in environment variables',
      );
    }

    const issuer = configService.get<string>('JWT_ISSUER');
    const audience = parseAudience(
      configService.get<string>('JWT_AUDIENCE'),
    );

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
      ...(issuer ? { issuer } : {}),
      ...(audience ? { audience } : {}),
    });
  }

  async validate(payload: JwtClaims): Promise<User> {
    const expectedIssuer = this.configService.get<string>('JWT_ISSUER');
    if (expectedIssuer && payload.iss !== expectedIssuer) {
      throw new TokenInvalidError('Invalid token issuer');
    }

    const expectedAudiences = parseAudience(
      this.configService.get<string>('JWT_AUDIENCE'),
    );
    if (expectedAudiences) {
      const allowed = Array.isArray(expectedAudiences)
        ? expectedAudiences
        : [expectedAudiences];
      const actual = Array.isArray(payload.aud)
        ? payload.aud
        : payload.aud
          ? [payload.aud]
          : [];

      if (!actual.some((audience) => allowed.includes(audience))) {
        throw new TokenInvalidError('Invalid token audience');
      }
    }

    const user = await this.userRepository.findOne({
      where: { id: payload.sub },
      relations: { wallets: true },
    });

    if (!user) {
      throw new TokenInvalidError('User not found');
    }

    if (!user.isActive) {
      throw new UnauthorizedError('User account is inactive');
    }

    return user;
  }
}
