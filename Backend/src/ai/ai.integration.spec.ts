import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { AiService } from './ai.service';
import { AiCacheService } from './cache/ai-cache.service';
import { QuotaService } from './quota/quota.service';
import { FallbackProvider } from './providers/fallback.provider';
import { OpenAiProvider } from './providers/openai.provider';
import { AI_PROVIDER, AI_FALLBACK_PROVIDER } from './ai.provider';
import type { AiProvider } from './ai.provider';
import { RedisService } from '../redis/redis.service';

jest.mock('axios', () => ({
  __esModule: true,
  default: { post: jest.fn() },
}));

describe('AI Provider Integration', () => {
  let moduleRef: TestingModule;
  let service: AiService;
  let openAiProvider: OpenAiProvider;
  let fallbackProvider: AiProvider;
  let cacheService: AiCacheService;
  let quotaService: QuotaService;

  const mockAxios = axios as unknown as { post: jest.Mock };
  const mockRedisClient = {
    get: jest.fn(),
    incr: jest.fn(),
    incrBy: jest.fn(),
    expire: jest.fn(),
  };
  const mockRedisService = { client: mockRedisClient };


  const mockAxios = axios as unknown as { post: jest.Mock };
  const mockRedisClient = {
    get: jest.fn(),
    incr: jest.fn(),
    incrBy: jest.fn(),
    expire: jest.fn(),
  };
  const mockRedisService = { client: mockRedisClient };

  const mockConfig = {
    get: jest.fn((key: string) => {
      if (key === 'OPENAI_API_KEY') return 'test-key';
      if (key === 'AI_TIMEOUT_MS') return 5000;
      return undefined;
    }),
  };

  beforeEach(async () => {
    mockAxios.post.mockReset();
    mockRedisClient.get.mockResolvedValue(null);
    mockRedisClient.incr.mockResolvedValue(1);
    mockRedisClient.incrBy.mockResolvedValue(10);
    mockRedisClient.expire.mockResolvedValue(1);

    moduleRef = await Test.createTestingModule({
      providers: [
        AiService,
        AiCacheService,
        QuotaService,
        OpenAiProvider,
        FallbackProvider,
        { provide: 'REDIS_CLIENT', useValue: null },
        { provide: RedisService, useValue: mockRedisService },
        { provide: ConfigService, useValue: mockConfig },
        { provide: AI_PROVIDER, useExisting: OpenAiProvider },
        { provide: AI_FALLBACK_PROVIDER, useExisting: FallbackProvider },
      ],
    }).compile();

    service = moduleRef.get<AiService>(AiService);
    openAiProvider = moduleRef.get<OpenAiProvider>(OpenAiProvider);
    fallbackProvider = moduleRef.get<AiProvider>(AI_FALLBACK_PROVIDER);
    cacheService = moduleRef.get<AiCacheService>(AiCacheService);
    quotaService = moduleRef.get<QuotaService>(QuotaService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('returns response from primary provider', async () => {
    jest
      .spyOn(openAiProvider, 'generate')
      .mockResolvedValueOnce({ response: 'Hello', tokensUsed: 10 });

    const result = await service.handlePrompt({
      prompt: 'Hi',
      userId: undefined,
    });

    expect(result.response).toBe('Hello');
    expect(result.cached).toBe(false);
  });

  it('falls back to cache when primary fails', async () => {
    jest
      .spyOn(openAiProvider, 'generate')
      .mockRejectedValue(new Error('API down'));
    const cacheKey = cacheService.buildKey('test', 'fallback');
    await cacheService.set(cacheKey, 'cached response');

    const result = await service.handlePrompt({
      prompt: 'test',
      userId: undefined,
    });

    expect(result.response).toBe('cached response');
  });

  it('returns degraded response when all providers fail', async () => {
    jest
      .spyOn(openAiProvider, 'generate')
      .mockRejectedValue(new Error('API down'));

    const result = await service.handlePrompt({
      prompt: 'unique-prompt-no-cache-xyz',
      userId: undefined,
    });

    expect(result.response).toContain('unavailable');
    expect(result.degraded).toBe(true);
  });

  it('opens circuit after 5 consecutive failures', async () => {
    mockAxios.post.mockRejectedValue(new Error('fail'));

    for (let i = 0; i < 5; i++) {
      try {
        await openAiProvider.generate('test');
      } catch {}
    }

    expect(openAiProvider.getCircuitState()).toBe('open');
  });

  it('returns cached result on second identical prompt', async () => {
    jest
      .spyOn(openAiProvider, 'generate')
      .mockResolvedValue({ response: 'cached-answer', tokensUsed: 5 });

    await service.handlePrompt({ prompt: 'repeat-me', userId: undefined });
    const second = await service.handlePrompt({
      prompt: 'repeat-me',
      userId: undefined,
    });

    expect(second.cached).toBe(true);
  });

  describe('batch validation', () => {
    it('rejects an empty batch without dispatching provider calls', async () => {
      const generateSpy = jest.spyOn(openAiProvider, 'generate');

      await expect(service.handleBatch([])).rejects.toThrow(BadRequestException);
      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('rejects non-array batch input without dispatching provider calls', async () => {
      const generateSpy = jest.spyOn(openAiProvider, 'generate');

      await expect(
        service.handleBatch(undefined as unknown as string[]),
      ).rejects.toThrow(/non-empty array/);
      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('rejects batches larger than the maximum size', async () => {
      const generateSpy = jest.spyOn(openAiProvider, 'generate');
      const prompts = Array.from({ length: 11 }, (_, index) => `prompt ${index}`);

      await expect(service.handleBatch(prompts)).rejects.toThrow(
        /at most 10 prompts/,
      );
      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('rejects mixed valid and invalid prompts before any provider dispatch', async () => {
      const generateSpy = jest.spyOn(openAiProvider, 'generate');
      const assertQuotaSpy = jest.spyOn(quotaService, 'assertQuota');

      await expect(
        service.handleBatch(['valid prompt', '   ', 'another prompt'], 'user-1'),
      ).rejects.toThrow(/prompts\[1\] must not be empty/);

      expect(generateSpy).not.toHaveBeenCalled();
      expect(assertQuotaSpy).not.toHaveBeenCalled();
    });

    it('rejects non-string and overlong prompts before dispatching', async () => {
      const generateSpy = jest.spyOn(openAiProvider, 'generate');

      await expect(
        service.handleBatch(['valid', { text: 'bad' } as unknown as string]),
      ).rejects.toThrow(/prompts\[1\] must not be empty/);

      await expect(
        service.handleBatch(['x'.repeat(4001)]),
      ).rejects.toThrow(/at most 4000 characters/);

      await expect(
        service.handleBatch(['<script>alert(1)</script>   ']),
      ).rejects.toThrow(/must not be empty/);

      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('rejects an invalid user id before dispatching', async () => {
      const generateSpy = jest.spyOn(openAiProvider, 'generate');

      await expect(service.handleBatch(['valid prompt'], 'bad user')).rejects.toThrow(
        /userId is invalid/,
      );
      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('processes a valid batch and returns all results', async () => {
      const generateSpy = jest
        .spyOn(openAiProvider, 'generate')
        .mockResolvedValue({ response: 'Batch OK', tokensUsed: 3 });

      const results = await service.handleBatch(['  first  ', 'second']);

      expect(results).toHaveLength(2);
      expect(results[0].response).toBe('Batch OK');
      expect(results[1].response).toBe('Batch OK');
      expect(generateSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('sanitized fallback logging', () => {
    it('logs provider errors without prompt contents or secrets', async () => {
      const prompt = 'private prompt content from user';
      const providerError = new Error(
        `upstream failed for "${prompt}" using Bearer tok_live_123 and sk-live-secret-123 api_key=raw-secret`,
      );
      jest
        .spyOn(fallbackProvider, 'generate')
        .mockRejectedValue(providerError);
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const result = await service.handlePrompt({ prompt });

      expect(result).toEqual({
        response: expect.stringContaining('unavailable'),
        degraded: true,
      });
      expect(errorSpy).toHaveBeenCalled();
      const logged = errorSpy.mock.calls
        .map((call) => call.map((part) => String(part)).join(' '))
        .join(' ');

      expect(logged).toContain('upstream failed');
      expect(logged).not.toContain(prompt);
      expect(logged).not.toContain('tok_live_123');
      expect(logged).not.toContain('sk-live-secret-123');
      expect(logged).not.toContain('raw-secret');
    });
  });

  describe('cache key normalization', () => {
    it('treats whitespace-only prompt differences as the same cache key', () => {
      expect(cacheService.buildKey('hello   world', 'gpt-4')).toBe(
        cacheService.buildKey('  hello\nworld  ', 'gpt-4'),
      );
    });

    it('keeps punctuation differences distinct', () => {
      expect(cacheService.buildKey('hello, world', 'gpt-4')).not.toBe(
        cacheService.buildKey('hello world', 'gpt-4'),
      );
    });

    it('keeps different and normalized model values unambiguous', () => {
      expect(cacheService.buildKey('same prompt', 'gpt-4')).not.toBe(
        cacheService.buildKey('same prompt', 'gpt-4o'),
      );
      expect(cacheService.buildKey('same prompt', '  gpt-4  ')).toBe(
        cacheService.buildKey('same prompt', 'gpt-4'),
      );
      expect(cacheService.buildKey('same prompt', 'org:model')).not.toBe(
        cacheService.buildKey('same prompt', 'org'),
      );
    });

    it('reuses cached results for whitespace-equivalent prompts', async () => {
      const generateSpy = jest
        .spyOn(openAiProvider, 'generate')
        .mockResolvedValue({ response: 'normalized-answer', tokensUsed: 2 });

      await service.handlePrompt({ prompt: 'hello   world' });
      const second = await service.handlePrompt({ prompt: ' hello\nworld ' });

      expect(second.cached).toBe(true);
      expect(generateSpy).toHaveBeenCalledTimes(1);
  describe('quota accounting', () => {
    it('does not record usage when the provider fails', async () => {
      const recordSpy = jest
        .spyOn(quotaService, 'recordUsage')
        .mockResolvedValue(undefined);
      jest
        .spyOn(openAiProvider, 'generate')
        .mockRejectedValue(new Error('provider down'));

      const result = await service.handlePrompt({
        prompt: 'quota-failure-prompt',
        userId: 'user-1',
      });

      expect(result.degraded).toBe(true);
      expect(recordSpy).not.toHaveBeenCalled();
      expect(mockRedisClient.incr).not.toHaveBeenCalled();
      expect(mockRedisClient.incrBy).not.toHaveBeenCalled();
    });

    it('records usage after a successful provider result', async () => {
      const recordSpy = jest
        .spyOn(quotaService, 'recordUsage')
        .mockResolvedValue(undefined);
      jest
        .spyOn(openAiProvider, 'generate')
        .mockResolvedValue({ response: 'Hello', tokensUsed: 12 });

      const result = await service.handlePrompt({
        prompt: 'quota-success-prompt',
        userId: 'user-1',
      });

      expect(result.response).toBe('Hello');
      expect(recordSpy).toHaveBeenCalledWith('user-1', 12);
    });
  });

  describe('fallback ordering', () => {
    it('falls back to cache when primary returns an empty response', async () => {
      jest
        .spyOn(openAiProvider, 'generate')
        .mockResolvedValue({ response: '   ', tokensUsed: 0 });
      const cacheKey = cacheService.buildKey('empty-primary', 'fallback');
      await cacheService.set(cacheKey, 'cached fallback');

      const result = await service.handlePrompt({
        prompt: 'empty-primary',
        userId: undefined,
      });

      expect(result.response).toBe('cached fallback');
    });

    it('returns a degraded response when primary is empty and cache misses', async () => {
      jest
        .spyOn(openAiProvider, 'generate')
        .mockResolvedValue({ response: '', tokensUsed: 0 });

      const result = await service.handlePrompt({
        prompt: 'empty-primary-no-cache',
        userId: undefined,
      });

      expect(result.response).toContain('unavailable');
      expect(result.degraded).toBe(true);
    });
  });

  describe('malformed provider responses', () => {
    it('rejects a response with missing message text', async () => {
      mockAxios.post.mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: '   ' } }],
          usage: { total_tokens: 10 },
        },
      });

      await expect(openAiProvider.generate('prompt')).rejects.toThrow(
        'missing response text',
      );
      expect(openAiProvider.getCircuitState()).toBe('closed');
    });

    it('rejects a response with missing token usage metadata', async () => {
      mockAxios.post.mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: 'Hello' } }],
        },
      });

      await expect(openAiProvider.generate('prompt')).rejects.toThrow(
        'missing token usage',
      );
    });

    it('rejects a response with non-numeric token usage metadata', async () => {
      mockAxios.post.mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: 'Hello' } }],
          usage: { total_tokens: 'ten' },
        },
      });

      await expect(openAiProvider.generate('prompt')).rejects.toThrow(
        'missing token usage',
      );
    });

    it('returns validated response and token usage', async () => {
      mockAxios.post.mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: 'Hello' } }],
          usage: { total_tokens: 7 },
        },
      });

      await expect(openAiProvider.generate('prompt')).resolves.toEqual({
        response: 'Hello',
        tokensUsed: 7,
      });
    });
  });
});
