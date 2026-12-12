import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { AuthUser } from '@tunako/nest';
import type { Observable } from 'rxjs';
import { Names } from './names';
import { Status } from './status';

/** Every authenticated call counts as activity (presence) and teaches Chat the caller's display name. */
@Injectable()
export class ActivityInterceptor implements NestInterceptor {
  constructor(
    private readonly names: Names,
    private readonly status: Status,
  ) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const user = ctx.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    if (user) {
      this.status.touch(user.id);
      await this.names.seen(user);
    }
    return next.handle();
  }
}
