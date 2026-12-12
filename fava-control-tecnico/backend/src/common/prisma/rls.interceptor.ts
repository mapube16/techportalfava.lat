import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, from, lastValueFrom } from 'rxjs';
import { PrismaService, type Quien } from './prisma.service';

/**
 * Transaccion-por-peticion: todo el handler corre dentro de `prisma.conContexto` con el
 * usuario de la peticion. Los servicios (via PrismaService.client) usan esa misma
 * conexion, con politica activa, sin tener que acordarse de pasar el tx.
 *
 * REGLA: nada de I/O externo (HTTP, colas, S3) dentro del handler. La transaccion
 * retiene una conexion del pool (max 10) mientras dura y el timeout es de 10 s:
 * una llamada de red lenta agota el pool antes que la CPU y acaba en P2028.
 */
@Injectable()
export class RlsInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    // Sin identidad no hay contexto que fijar: /health, estaticos, y /api/me o
    // POST /api/access-requests de un usuario aun no aprovisionado. Abrir la
    // transaccion aqui seria una conexion retenida sin ninguna politica que aplicar.
    const req = ctx.switchToHttp().getRequest<{ user?: Quien }>();
    if (!req?.user) return next.handle();
    return from(this.prisma.conContexto(req.user, () => lastValueFrom(next.handle())));
  }
}
