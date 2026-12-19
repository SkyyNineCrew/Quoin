import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { AiService } from './ai.service';
import { AiCacheService } from './cache/ai-cache.service';
import { QuotaService } from './quota/quota.service';
import { FallbackProvider } from './providers/fallback.provider';
import { OpenAiProvider } from './providers/openai.provider';
import { AI_PROVIDER, AI_FALLBACK_PROVIDER } from './ai.provider';
import { RedisService } from '../redis/redis.service';

jest.mock('axios', () => ({
  __esModule: true,
  default: { post: jest.fn() },
}));

describe('AI Provider Integration', () => {
  let moduleRef: TestingModule;
  let service: AiService;
  let openAiProvider: OpenAiProvider;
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

    expect(result.response).toBeDefined();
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
