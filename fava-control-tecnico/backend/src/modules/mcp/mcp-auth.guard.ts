import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { EnvService } from '../../config/env';
import type { UserModel as User } from '../../generated/prisma/models';
import { PrismaService } from '../../common/prisma/prisma.service';
import { OauthProvider } from './oauth';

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
 * Quien llama al MCP, por su token:
 *  - el de acceso del OAuth propio (fase 2): firma, issuer, `aud` = la URL del MCP y
 *    vencimiento los comprueba OauthProvider;
 *  - o el token fijo de desarrollo, SOLO si MCP_DEV_TOKEN esta configurado. Temporal:
 *    se retira cuando Andrea conecte por OAuth en produccion.
 *
 * En ambos casos el usuario se lee en cada llamada, sin cache (desactivarlo corta en la
 * siguiente, como en EntraGuard), y tiene que estar autorizado: A o S y en MCP_USUARIOS
 * (`OauthProvider.autorizado`).
 *
 * Deja al usuario en `req.mcpUser` y NO en `req.user`: con `req.user`, RlsInterceptor
 * abriria una transaccion para toda la peticion HTTP y la respuesta se escribiria
 * dentro, antes del commit. En el MCP la unidad de trabajo es cada herramienta
 * (`conContexto` en servidor.ts) y la respuesta sale despues.
 *
 * Un 401 lleva `WWW-Authenticate` con la URL de los metadatos del recurso (RFC 9728):
 * es como descubre el cliente que tiene que hacer OAuth y contra quien.
 */
@Injectable()
export class McpAuthGuard implements CanActivate {
  constructor(
    private readonly env: EnvService,
    private readonly prisma: PrismaService,
    private readonly oauth: OauthProvider,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const cabecera = req.headers.authorization ?? '';
    const token = cabecera.startsWith('Bearer ') ? cabecera.slice(7).trim() : '';
    const user = token ? await this.quien(token) : null;
    if (!user?.isActive) {
      res.setHeader(
        'WWW-Authenticate',
        `Bearer resource_metadata="${this.oauth.base}/.well-known/oauth-protected-resource/mcp"`,
      );
      throw new UnauthorizedException(user ? 'SIN_ACCESO' : 'TOKEN_INVALIDO');
    }
    if (!this.oauth.autorizado(user)) throw new ForbiddenException('ROL_INSUFICIENTE');
    req.mcpUser = user;
    return true;
  }

  private async quien(token: string): Promise<User | null> {
    const fijo = this.env.MCP_DEV_TOKEN;
    // Comparacion en tiempo constante; los hashes igualan la longitud que exige.
    if (fijo && timingSafeEqual(sha(token), sha(fijo)))
      return this.prisma.base.user.findUnique({ where: { email: this.env.MCP_DEV_EMAIL! } });
    const info = await this.oauth.verifyAccessToken(token).catch(() => null);
    const id = info?.extra?.userId;
    return typeof id === 'string' ? this.prisma.base.user.findUnique({ where: { id } }) : null;
  }
}
