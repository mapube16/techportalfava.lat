import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type User } from '../../generated/prisma/client';
import { env } from '../../config/env';
import { esAdmin } from '../auth/roles.decorator';

/** Cliente dentro de la transaccion-por-peticion: sin control de conexion ni tx anidada. */
export type TxClient = Omit<
  PrismaClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$extends'
>;

/** Quien hace la peticion: lo que firma cada fila de `audit_log`. */
export interface Actor {
  id: string;
  name: string;
}

/**
 * Transporta el tx de la peticion actual —y QUIEN la hace— sin pasarlos por parametro
 * por todas las capas. Lo rellena RlsInterceptor (Plan 01-02); olvidarse es imposible.
 *
 * El actor viaja aqui y no como argumento de cada servicio porque es el mismo que fija
 * `app.user_id`: el rastro no puede firmar a alguien distinto de quien tiene la
 * conexion. Antes cada llamada a `registrar` lo copiaba a mano, en diez formas.
 */
export const als = new AsyncLocalStorage<{ tx: TxClient; actor: Actor; cambioId?: string }>();

/** Lo que `conContexto` necesita de quien trabaja: el `req.user` tal cual, o el cron. */
export type Quien = Pick<User, 'id' | 'displayName' | 'technicianId' | 'roles'>;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  /**
   * El cliente que expone los delegados de modelo (`.user`, `.dailyEntry`...).
   *
   * NO es `this`: Prisma 7 envuelve la instancia en un Proxy y los delegados solo
   * existen a traves de el. Dentro de un getter o de un metodo de la clase, `this` es
   * el objeto envuelto, y `this.user` sale `undefined` — con TypeScript contento,
   * porque los tipos no ven la diferencia. Dentro del constructor `this` SI es el
   * Proxy, asi que se guarda ahi.
   */
  private readonly delegados: PrismaClient;

  constructor() {
    super({
      // Prisma 7: el pool se configura aqui. Un ?connection_limit= en la URL se
      // ignora en silencio.
      adapter: new PrismaPg({
        connectionString: env.DATABASE_URL,
        max: 10,
        connectionTimeoutMillis: 5_000,
      }),
      // Los defaults (5 s / 2 s) matan handlers lentos con P2028.
      transactionOptions: { timeout: 10_000, maxWait: 5_000 },
    });
    this.delegados = this;
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /** Cliente sin transaccion: guard y lookups previos al contexto RLS. */
  get base(): PrismaClient {
    return this.delegados;
  }

  /** Tx de la peticion si existe; si no, el cliente base. Lo usan los servicios. */
  get client(): TxClient {
    return als.getStore()?.tx ?? this.delegados;
  }

  /** Quien hace la peticion actual; `null` fuera de una (guard, /health). */
  get actor(): Actor | null {
    return als.getStore()?.actor ?? null;
  }

  /** La propuesta del MCP que esta unidad de trabajo ejecuta, si la hay (ver `conContexto`). */
  get cambioId(): string | null {
    return als.getStore()?.cambioId ?? null;
  }

  /**
   * LA unidad de trabajo con RLS: una transaccion con las tres GUCs fijadas, `quien`
   * como actor en `als` y `fn` dentro. La usan el interceptor (una por peticion), el
   * cron (una por paso) y el MCP (una por herramienta), asi que las GUCs y la regla de
   * admin se escriben en un solo sitio.
   *
   * Sin las GUCs, `fava_app` (NOBYPASSRLS) no falla: devuelve CERO filas sin error. Por
   * eso, antes de `fn`, se relee `app.user_id` en otra sentencia: si no sobrevivio
   * (otra conexion, un pooler en modo transaccion), se para aqui con
   * CONTEXTO_RLS_AUSENTE en vez de responder vacio. El TRUE (is_local) ata el contexto
   * a esta transaccion y no a la conexion, que vuelve al pool limpia.
   *
   * `cambioId`: la confirmacion de una propuesta del MCP. Viaja como el actor, para que
   * cada fila de audit_log de esta unidad diga que vino de Claude y de que propuesta.
   */
  conContexto<T>(quien: Quien, fn: (tx: TxClient) => Promise<T>, cambioId?: string): Promise<T> {
    const admin = esAdmin(quien.roles) ? 'on' : 'off';
    return this.base.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT
        set_config('app.user_id',       ${quien.id},                 TRUE),
        set_config('app.technician_id', ${quien.technicianId ?? ''}, TRUE),
        set_config('app.is_admin',      ${admin},                    TRUE)`;
      const [fila] = await tx.$queryRaw<{ uid: string | null }[]>`
        SELECT current_setting('app.user_id', TRUE) AS uid`;
      if (fila?.uid !== quien.id) throw new Error('CONTEXTO_RLS_AUSENTE');
      return als.run({ tx, actor: { id: quien.id, name: quien.displayName }, cambioId }, () => fn(tx));
    });
  }
}
