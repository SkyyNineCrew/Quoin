import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { AiCacheService } from './cache/ai-cache.service';
import { QuotaService } from './quota/quota.service';
import {
  AI_PROMPT_MAX_LENGTH,
  AI_USER_ID_MAX_LENGTH,
  AiRequestDto,
  sanitizeAiPrompt,
  sanitizeAiUserId,
} from './dto/ai-request.dto';
import type { AiProvider } from './ai.provider';
import { AI_FALLBACK_PROVIDER } from './ai.provider';

export const AI_BATCH_MAX_SIZE = 10;
export const AI_DEGRADED_RESPONSE =
  'AI service is temporarily unavailable. Please try again later.';

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    private readonly quotaService: QuotaService,
    private readonly cache: AiCacheService,
    @Inject(AI_FALLBACK_PROVIDER) private readonly provider: AiProvider,
    private readonly config: ConfigService,
  ) {}

  async handlePrompt(dto: AiRequestDto) {
    const prompt = sanitizeAiPrompt(dto?.prompt);
    const userId = sanitizeAiUserId(dto?.userId);

    if (!prompt) {
      throw new BadRequestException('prompt must not be empty');
    }
    if (prompt.length > AI_PROMPT_MAX_LENGTH) {
      throw new BadRequestException(
        `prompt must be at most ${AI_PROMPT_MAX_LENGTH} characters`,
      );
    }
    if (
      userId &&
      (userId.length > AI_USER_ID_MAX_LENGTH ||
        !/^[A-Za-z0-9._:@/-]+$/.test(userId))
    ) {
      throw new BadRequestException('userId is invalid');
    }

    if (userId) {
      await this.quotaService.assertQuota(userId);
    }

    const model = this.config.get<string>('OPENAI_MODEL') ?? 'gpt-4';
    const cacheKey = this.cache.buildKey(prompt, `v2:${model}`);

    const cached = await this.cache.get(cacheKey);
    if (cached) {
      return { response: cached, cached: true };
    }

    try {
      const result = await this.provider.generate(prompt);

      if (result.response === AI_DEGRADED_RESPONSE) {
        return { response: result.response, degraded: true };
      }

      await this.cache.set(cacheKey, result.response);
      if (userId) {
        await this.quotaService.recordUsage(userId, result.tokensUsed);
      }

      return { response: result.response, cached: false };
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      const safeMessage = this.sanitizeLogMessage(
        error instanceof Error ? error.message : String(error),
        [prompt, typeof dto?.prompt === 'string' ? dto.prompt : ''],
      );
      this.logger.error(
        `AI provider request failed (${errorName}): ${safeMessage}`,
      );

      return {
        response: AI_DEGRADED_RESPONSE,
        degraded: true,
      };
    }
  }

  async handleBatch(prompts: string[], userId?: string) {
    if (!Array.isArray(prompts) || prompts.length === 0) {
      throw new BadRequestException('prompts must be a non-empty array');
    }
    if (prompts.length > AI_BATCH_MAX_SIZE) {
      throw new BadRequestException(
        `prompts must contain at most ${AI_BATCH_MAX_SIZE} prompts`,
      );
    }
    if (userId !== undefined && userId !== null && typeof userId !== 'string') {
      throw new BadRequestException('userId is invalid');
    }

    const sanitizedUserId = sanitizeAiUserId(userId);
    if (
      sanitizedUserId &&
      (sanitizedUserId.length > AI_USER_ID_MAX_LENGTH ||
        !/^[A-Za-z0-9._:@/-]+$/.test(sanitizedUserId))
    ) {
      throw new BadRequestException('userId is invalid');
    }

    const sanitizedPrompts = prompts.map((rawPrompt, index) => {
      const prompt = sanitizeAiPrompt(rawPrompt);
      if (!prompt) {
        throw new BadRequestException(`prompts[${index}] must not be empty`);
      }
      if (prompt.length > AI_PROMPT_MAX_LENGTH) {
        throw new BadRequestException(
          `prompts[${index}] must be at most ${AI_PROMPT_MAX_LENGTH} characters`,
        );
      }
      return prompt;
    });

    return Promise.all(
      sanitizedPrompts.map((prompt) =>
        this.handlePrompt({ prompt, userId: sanitizedUserId }),
      ),
    );
  }

  private sanitizeLogMessage(message: string, sensitiveValues: string[]): string {
    let safe = message;

    for (const value of sensitiveValues) {
      if (!value) {
        continue;
      }
      safe = safe.split(value).join('[redacted-prompt]');
      const compact = value.replace(/\s+/g, ' ').trim();
      if (compact && compact !== value) {
        safe = safe.split(compact).join('[redacted-prompt]');
      }
    }

    for (const key of [
      'OPENAI_API_KEY',
      'LLM_API_KEY',
      'JWT_SECRET',
      'DB_PASSWORD',
      'REDIS_PASSWORD',
      'VAULT_TOKEN',
      'WEBHOOK_SECRET_KEY',
      'AUDIT_LOG_HMAC_KEY',
    ]) {
      const secret = process.env[key];
      if (secret && secret.length >= 4) {
        safe = safe.split(secret).join('[redacted-secret]');
      }
    }

    safe = safe
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]+\b/g, '[redacted-key]')
      .replace(
        /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\s*[:=]\s*[^\s,;]+/gi,
        '$1=[redacted]',
      )
      .replace(
        /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
        '[redacted-token]',
      );

    return safe.slice(0, 500);
  }
}
