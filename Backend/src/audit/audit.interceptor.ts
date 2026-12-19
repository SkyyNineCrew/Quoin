import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { AuditService } from './audit.service';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface AuditContext {
  actionType: string;
  actorId: string;
  method: string;
  path: string;
  route: string;
  correlationId?: string;
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(private readonly auditService: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest();
    const response = context.switchToHttp().getResponse();
    const method = String(request?.method ?? '').toUpperCase();

    if (!MUTATING_METHODS.has(method)) {
      return next.handle();
    }

    const route = this.resolveRoute(request);
    if (this.isExcludedRoute(route)) {
      return next.handle();
    }

    const auditContext: AuditContext = {
      actionType: this.buildActionType(method, route),
      actorId: this.resolveActorId(request),
      method,
      path: String(request?.path ?? request?.url ?? route).split('?')[0],
      route,
      correlationId: this.resolveCorrelationId(request),
    };
    const startedAt = Date.now();

    return next.handle().pipe(
      tap({
        next: (data) => {
          this.recordAudit(auditContext, {
            entityId: this.resolveEntityId(request, data),
            statusCode: response?.statusCode ?? 200,
            outcome: 'success',
            durationMs: Date.now() - startedAt,
          });
        },
        error: (error) => {
          const status =
            typeof error?.getStatus === 'function'
              ? error.getStatus()
              : 500;
          this.recordAudit(auditContext, {
            entityId: this.resolveEntityId(request),
            statusCode: status,
            outcome: 'failure',
            durationMs: Date.now() - startedAt,
            errorName: error instanceof Error ? error.name : 'Error',
          });
        },
      }),
    );
  }

  private recordAudit(
    auditContext: AuditContext,
    outcome: {
      entityId?: string;
      statusCode: number;
      outcome: 'success' | 'failure';
      durationMs: number;
      errorName?: string;
    },
  ): void {
    const metadata: Record<string, unknown> = {
      method: auditContext.method,
      path: auditContext.path,
      route: auditContext.route,
      statusCode: outcome.statusCode,
      outcome: outcome.outcome,
      durationMs: outcome.durationMs,
    };

    if (auditContext.correlationId) {
      metadata.correlationId = auditContext.correlationId;
    }
    if (outcome.errorName) {
      metadata.errorName = outcome.errorName;
    }

    try {
      const result = this.auditService.logAction(
        auditContext.actionType,
        auditContext.actorId,
        outcome.entityId,
        metadata,
      );

      if (result && typeof result.catch === 'function') {
        result.catch((error: unknown) => {
          const name = error instanceof Error ? error.name : 'UnknownError';
          this.logger.warn(
            `Failed to persist audit entry for ${auditContext.actionType}: ${name}`,
          );
        });
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.warn(
        `Failed to record audit entry for ${auditContext.actionType}: ${name}`,
      );
    }
  }

  private resolveRoute(request: any): string {
    const routePath = request?.route?.path;
    if (typeof routePath === 'string' && routePath.length > 0) {
      const baseUrl = typeof request.baseUrl === 'string' ? request.baseUrl : '';
      return `${baseUrl}${routePath}`.replace(/\/+/g, '/') || '/';
    }

    const path = String(request?.path ?? request?.url ?? '/').split('?')[0];
    return path || '/';
  }

  private isExcludedRoute(route: string): boolean {
    const segments = route
      .toLowerCase()
      .split('/')
      .filter(Boolean);

    // Auth endpoints already emit explicit domain audit entries.
    return segments.includes('auth');
  }

  private buildActionType(method: string, route: string): string {
    const resource = route
      .replace(/:[^/]+/g, '')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase();

    return resource ? `${method}_${resource}` : method;
  }

  private resolveActorId(request: any): string {
    const user = request?.user ?? {};
    const actor =
      user.id ??
      user.userId ??
      user.sub ??
      user.walletAddress ??
      request?.actorId ??
      'anonymous';

    const normalized = String(actor).trim();
    return normalized || 'anonymous';
  }

  private resolveCorrelationId(request: any): string | undefined {
    const requestId = request?.correlationId;
    if (typeof requestId === 'string' && requestId.trim()) {
      return requestId;
    }

    const header = request?.headers?.['x-request-id'];
    const value = Array.isArray(header) ? header[0] : header;
    return typeof value === 'string' && value.trim() ? value : undefined;
  }

  private resolveEntityId(request: any, data?: unknown): string | undefined {
    const params = request?.params ?? {};
    const body = (data ?? {}) as Record<string, any>;
    const candidate =
      params.id ??
      params.jobId ??
      params.stepId ??
      params.walletId ??
      params.queueName ??
      params.userId ??
      body.id ??
      body.workflowId ??
      body.jobId ??
      body.data?.id ??
      body.data?.workflowId;

    return candidate === undefined || candidate === null
      ? undefined
      : String(candidate);
  }
}
