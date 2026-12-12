import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import type { AuthUser } from '@tunako/nest';
import { Access } from './access';
import { forbidden } from './http';

/** `@UseGuards(AdminGuard)`: the claim `role` admin, or the `admin` relation on the organization. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly access: Access) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const user = ctx.switchToHttp().getRequest<{ user: AuthUser }>().user;
    if (await this.access.isAdmin(user)) return true;
    throw forbidden('not-an-admin');
  }
}
