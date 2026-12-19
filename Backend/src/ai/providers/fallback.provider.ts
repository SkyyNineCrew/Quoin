import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AiProvider } from '../ai.provider';
import { AI_PROVIDER } from '../ai.provider';
import { AiCacheService } from '../cache/ai-cache.service';

@Injectable()
export class FallbackProvider implements AiProvider {
  private readonly logger = new Logger(FallbackProvider.name);

  constructor(
    @Inject(AI_PROVIDER) private readonly primary: AiProvider,
    private readonly cache: AiCacheService,
  ) {}

  async generate(prompt: string): Promise<{ response: string; tokensUsed: number }> {
    // 1. Try primary provider
    try {
      const result = await this.primary.generate(prompt);
      if (
        result &&
        typeof result.response === 'string' &&
        result.response.trim().length > 0
      ) {
        const tokensUsed =
          typeof result.tokensUsed === 'number' &&
          Number.isFinite(result.tokensUsed) &&
          result.tokensUsed >= 0
            ? result.tokensUsed
            : 0;
        return { response: result.response, tokensUsed };
      }
      this.logger.warn('Primary provider returned an empty response');
    } catch (primaryErr) {
      const message =
        primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      this.logger.warn(
        `Primary provider failed: ${this.sanitizeLogMessage(message, prompt)}`,
      );
    }

    // 2. Try cache as secondary
    const cacheKey = this.cache.buildKey(prompt, 'fallback');
    let cached: string | null = null;
    try {
      cached = await this.cache.get(cacheKey);
    } catch (cacheErr) {
      const message =
        cacheErr instanceof Error ? cacheErr.message : String(cacheErr);
      this.logger.warn(
        `Fallback cache lookup failed: ${this.sanitizeLogMessage(message, prompt)}`,
      );
    }
    if (typeof cached === 'string' && cached.trim().length > 0) {
      this.logger.warn('Serving stale cache as fallback');
      return { response: cached, tokensUsed: 0 };
    }

    // 3. Final static fallback
    this.logger.error('All providers failed; returning degraded response');
    return {
      response: 'AI service is temporarily unavailable. Please try again later.',
      tokensUsed: 0,
    };
  }

  private sanitizeLogMessage(message: string, prompt: string): string {
    let safe = prompt
      ? message.split(prompt).join('[redacted-prompt]')
      : message;
    safe = safe
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted-key]');
    return safe.slice(0, 500);
  }
}