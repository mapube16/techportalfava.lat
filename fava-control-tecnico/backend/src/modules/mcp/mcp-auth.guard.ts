import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { EnvService } from '../../config/env';
import type { UserModel as User } from '../../generated/prisma/models';
import { esAdmin } from '../../common/auth/roles.decorator';
import { PrismaService } from '../../common/prisma/prisma.service';

declare global {
  namespace Express {
    interface Request {
      /** Quien llama al MCP. Aparte de `user` a proposito: ver McpAuthGuard. */
      mcpUser?: User;
    }
  }
}

const sha = (s: string) => createHash('sha256').update(s).digest();

/**
 * Fase 1: el token fijo de desarrollo vale por el usuario MCP_DEV_EMAIL, que se lee en
 * cada llamada (desactivarlo corta en la siguiente, como en EntraGuard). Lo sustituye
 * el OAuth propio en la fase 2.
 *
 * Deja al usuario en `req.mcpUser` y NO en `req.user`: con `req.user`, RlsInterceptor
 * abriria una transaccion para toda la peticion HTTP y la respuesta se escribiria
 * dentro, antes del commit. En el MCP la unidad de trabajo es cada herramienta
 * (`conContexto` en servidor.ts) y la respuesta sale despues.
 */
@Injectable()
export class McpAuthGuard implements CanActivate {
  constructor(
    private readonly env: EnvService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request>();
    const cabecera = req.headers.authorization ?? '';
    const token = cabecera.startsWith('Bearer ') ? cabecera.slice(7).trim() : '';
    // Comparacion en tiempo constante; los hashes igualan la longitud que exige.
    if (!token || !timingSafeEqual(sha(token), sha(this.env.MCP_DEV_TOKEN!)))
      throw new UnauthorizedException('TOKEN_INVALIDO');

    const user = await this.prisma.base.user.findUnique({
      where: { email: this.env.MCP_DEV_EMAIL! },
    });
    if (!user?.isActive) throw new UnauthorizedException('SIN_ACCESO');
    if (!esAdmin(user.roles)) throw new ForbiddenException('ROL_INSUFICIENTE');
    req.mcpUser = user;
    return true;
  }
}
