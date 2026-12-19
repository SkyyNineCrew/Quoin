import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { randomUUID as uuidv4 } from 'crypto';
import {
  ApiError,
  ApiErrorBody,
  ApiErrorCode,
  getDefaultErrorMessage,
} from '../exceptions/api-error.exception';

/**
 * Global exception filter that converts any thrown exception into the
 * standard API error envelope:
 *
 * ```json
 * {
 *   "success": false,
 *   "statusCode": 404,
 *   "errorCode": "WORKFLOW_NOT_FOUND",
 *   "message": "Workflow '123' not found",
 *   "details": null,
 *   "timestamp": "2026-07-18T01:50:00.000Z",
 *   "path": "/admin/workflows/123"
 * }
 * ```
 *
 * Priority:
 * 1. `ApiError` subclass  → use its errorCode / details directly.
 * 2. `HttpException`      → map status → nearest ApiErrorCode.
 * 3. Unknown              → 500 INTERNAL_SERVER_ERROR (details hidden in prod).
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    // Reuse the id CorrelationMiddleware assigned to this request so the
    // envelope matches the `x-request-id` response header and the request logs.
    const body = this.buildErrorBody(
      exception,
      request.url,
      this.extractCorrelationId(request),
    );

    // Log 5xx as errors, 4xx as warnings
    if (body.statusCode >= 500) {
      this.logger.error(
        `[${body.statusCode}] ${body.errorCode}: ${body.message}`,
        exception instanceof Error ? exception.stack : undefined,
      );
    } else {
      this.logger.warn(`[${body.statusCode}] ${body.errorCode}: ${body.message}`);
    }

    response.status(body.statusCode).json(body);
  }

  /**
   * Returns the correlation id set by CorrelationMiddleware, falling back to
   * the raw `x-request-id` header when the filter runs outside the middleware
   * chain (e.g. in tests or for errors raised during bootstrap).
   */
  private extractCorrelationId(request: Request): string {
    const fromRequest = (request as Request & { correlationId?: string })
      .correlationId;
    if (fromRequest) {
      return fromRequest;
    }

    const header = request.headers?.['x-request-id'];
    const value = Array.isArray(header) ? header[0] : header;
    return value || uuidv4();
  }

  private buildErrorBody(
    exception: unknown,
    path: string,
    correlationId: string,
  ): ApiErrorBody {
    const timestamp = new Date().toISOString();

    // ── 1. Our own typed ApiError ────────────────────────────────────────────
    if (exception instanceof ApiError) {
      const status = exception.getStatus();
      return {
        success: false,
        statusCode: status,
        errorCode: exception.errorCode,
        message: this.normalizeMessage(
          exception.message,
          getDefaultErrorMessage(status),
        ),
        details: exception.details ?? null,
        correlationId: exception.correlationId ?? correlationId,
        timestamp,
        path,
      };
    }

    // ── 2. Generic NestJS HttpException (includes class-validator pipe) ──────
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      const defaultMessage = getDefaultErrorMessage(status);

      // ValidationPipe returns { message: string[], statusCode, error }
      let rawMessage: unknown;
      let details: unknown = null;

      if (typeof res === 'object' && res !== null) {
        const resObj = res as Record<string, unknown>;
        rawMessage = resObj.message;
        const fallbackMessage =
          this.defaultMessageForStatus(status) ?? 'Request failed';

        if (Array.isArray(resObj.message)) {
          const messages = resObj.message
            .map((item) => this.normalizeMessage(item, ''))
            .filter(Boolean);
          if (messages.length > 0) {
            rawMessage = messages.join('; ');
            details = messages;
          } else {
            rawMessage = undefined;
          }
        } else if (resObj.details !== undefined) {
          details = resObj.details;
        }
      } else {
        rawMessage = res;
          message = messages.length > 0 ? messages.join('; ') : fallbackMessage;
          details = messages.length > 0 ? messages : null;
        } else {
          message = this.normalizeMessage(
            resObj.message ?? exception.message,
            fallbackMessage,
          );
          details = resObj.details ?? null;
        }
      } else {
        message = this.normalizeMessage(
          res,
          this.defaultMessageForStatus(status) ?? 'Request failed',
        );
      }

      // Never expose internal details for server-side failures.
      const message =
        status >= 500
          ? defaultMessage
          : this.normalizeMessage(rawMessage ?? exception.message, defaultMessage);

      return {
        success: false,
        statusCode: status,
        errorCode: this.httpStatusToErrorCode(status),
        message:
          message === 'Http Exception' ? defaultMessage : message,
        details,
        correlationId,
        timestamp,
        path,
      };
    }

    // ── 3. Unexpected / unhandled error ──────────────────────────────────────
    const isProduction = process.env.NODE_ENV === 'production';
    const genericMessage =
      'An unexpected error occurred. Please try again later.';
    const rawMessage =
      exception instanceof Error
        ? exception.message
        : typeof exception === 'string'
          ? exception
          : '';
    const safeMessage = this.normalizeMessage(rawMessage, genericMessage);

    return {
      success: false,
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      errorCode: ApiErrorCode.INTERNAL_SERVER_ERROR,
      message: getDefaultErrorMessage(HttpStatus.INTERNAL_SERVER_ERROR),
      message: isProduction ? genericMessage : safeMessage,
      details: null,
      correlationId,
      timestamp,
      path,
    };
  }

  private normalizeMessage(value: unknown, fallback: string): string {
    if (value === undefined || value === null) {
      return fallback;
    }

    const raw = Array.isArray(value)
      ? value.map((item) => String(item)).join('; ')
      : String(value);
    const sanitized = raw
      .split(/\r?\n/)
      .filter((line) => !/^\s*at\s/.test(line))
      .join(' ')
      .trim();

    return sanitized || fallback;
  }

  private defaultMessageForStatus(status: number): string | undefined {
    const messages: Record<number, string> = {
      400: 'Bad Request',
      401: 'Unauthorized',
      403: 'Forbidden',
      404: 'Not Found',
      409: 'Conflict',
      422: 'Unprocessable Entity',
      429: 'Too many requests. Please slow down.',
      500: 'An unexpected error occurred. Please try again later.',
    };
    return messages[status];
  }

  private httpStatusToErrorCode(status: number): ApiErrorCode {
    const map: Record<number, ApiErrorCode> = {
      400: ApiErrorCode.VALIDATION_ERROR,
      401: ApiErrorCode.UNAUTHORIZED,
      403: ApiErrorCode.FORBIDDEN,
      404: ApiErrorCode.NOT_FOUND,
      409: ApiErrorCode.CONFLICT,
      429: ApiErrorCode.RATE_LIMIT_EXCEEDED,
      500: ApiErrorCode.INTERNAL_SERVER_ERROR,
    };
    return map[status] ?? ApiErrorCode.INTERNAL_SERVER_ERROR;
  }
}
