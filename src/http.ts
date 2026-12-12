import {
  BadRequestException,
  ConflictException,
  createParamDecorator,
  type ExecutionContext,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';

/** Short names for the answers the contract uses, so a service reads like the contract does. */
export const bad = (error: string) => new BadRequestException({ error });
export const forbidden = (error = 'forbidden') => new ForbiddenException({ error });
export const notFound = (error = 'not-found') => new NotFoundException({ error });
export const conflict = (error: string, extra: Record<string, unknown> = {}) =>
  new ConflictException({ error, ...extra });
export const gone = (error = 'gone') => new GoneException({ error });
export const tooMany = () => new HttpException({ error: 'too-many-attempts' }, 429);

/** The caller's own bearer token, for the calls Chat makes to other apps on their behalf (so their rules apply). */
export const Bearer = createParamDecorator((_data: unknown, ctx: ExecutionContext): string => {
  const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>();
  return (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
});
