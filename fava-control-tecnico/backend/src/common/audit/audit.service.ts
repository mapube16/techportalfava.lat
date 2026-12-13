import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Lo que puede tener rastro. Valores y no solo tipo: el MCP los valida como filtro. */
export const ENTIDADES = [
  'weekly_note',
  'daily_entry',
  'technician',
  'project',
  'order',
  /** La matriz de vendidos. `entityId` es la ORDEN: la celda no tiene identidad propia. */
  'order_sold_days',
  'user',
  /** Una carga del MCP aplicada (fase 4): cuantas jornadas entraron y de que archivo. */
  'carga',
] as const;
type Entidad = (typeof ENTIDADES)[number];

/** Las acciones que el visor acepta como filtro (`audit.controller.ts`). */
export const ACCIONES = [
  'create',
  'update',
  'delete',
  'deactivate',
  'submit',
  'approve',
  'return',
  'reopen',
  'sign',
  /** Fusion de un proyecto duplicado en su principal, y su reversion (fase 3 del MCP). */
  'merge',
  'unmerge',
] as const;

/**
 * Lo que se registra. `before`/`after` llevan SOLO los campos que cambiaron, salvo en
 * `delete`, donde `before` es la fila entera: sin ella el borrado no se puede deshacer.
 *
 * No lleva actor: lo pone `registrar` desde el contexto de la peticion.
 */
export interface Rastro {
  entity: Entidad;
  entityId: string;
  action: (typeof ACCIONES)[number];
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  /** CAT-06: aprobar en nombre de un técnico dado de baja. */
  onBehalfOfId?: string | null;
}

/**
 * El antes y el despues de una edicion, con solo lo que cambio. `null` = nada cambio.
 *
 * Se mira `datos` —lo que se va a escribir— y no la fila entera: un campo que nadie
 * mando no es un cambio. Se compara por JSON porque es como se guarda: dos arrays de
 * roles iguales son iguales aunque no sean el mismo objeto. Pura, para probarla sin BD.
 */
export function diferencias(
  antes: object,
  datos: object,
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const viejo = antes as Record<string, unknown>;
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(datos)) {
    if (v === undefined || JSON.stringify(viejo[k] ?? null) === JSON.stringify(v)) continue;
    before[k] = viejo[k] ?? null;
    after[k] = v;
  }
  return Object.keys(after).length ? { before, after } : null;
}

/**
 * AUD-01 — el registro append-only.
 *
 * Vive en `common/` y no en un módulo de dominio porque lo escriben todos los que
 * escriben datos: notas, bitácora, órdenes, proyectos, vendidos, técnicos y usuarios.
 * Es el único sitio del repo que inserta en `audit_log`, y los servicios lo llaman en
 * la misma transacción que su escritura: el rastro sale igual venga el cambio de la
 * pantalla o de donde sea.
 *
 * La garantía de append-only NO está aquí: está en la migración, que le da política de
 * SELECT e INSERT y ninguna de UPDATE ni DELETE. Este servicio podría estar comprometido
 * y aun así no podría reescribir la historia — el motor no se lo permitiría.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Escribe DENTRO de la transacción de la petición (la abre el `RlsInterceptor`), no
   * en una propia. Es deliberado: si la transición se deshace, su rastro se deshace con
   * ella. Un log que sobrevive a un cambio que no ocurrió es peor que no tener log.
   */
  async registrar(r: Rastro): Promise<void> {
    // Fuera de una peticion no hay quien firme. Un rastro anonimo no responde la unica
    // pregunta con la que se abre el visor —quien—, asi que se falla en vez de escribirlo.
    const actor = this.prisma.actor;
    if (!actor) throw new Error('CONTEXTO_AUDITORIA_AUSENTE');

    // `createMany` y NO `create`, y no es estilo: `create` emite `INSERT ... RETURNING`,
    // y el RETURNING exige permiso de SELECT sobre lo insertado. La política `al_read`
    // solo deja leer a un admin, así que un TÉCNICO dejando su rastro al enviar la
    // semana chocaba contra su propia política de lectura y el envío moría con un 500.
    // `createMany` no devuelve filas, así que escribir no exige poder leer — que es
    // exactamente la garantía que se quería: cualquiera escribe, solo el admin lee.
    await this.prisma.client.auditLog.createMany({
      data: [{
        actorId: actor.id,
        actorName: actor.name,
        onBehalfOfId: r.onBehalfOfId ?? null,
        entity: r.entity,
        entityId: r.entityId,
        action: r.action,
        before: (r.before ?? null) as never,
        after: (r.after ?? null) as never,
        reason: r.reason ?? null,
        // Del contexto y no de quien llama, como el actor: un servicio no puede decir
        // que su cambio vino de la pantalla si lo ejecuto una propuesta del MCP.
        ...(this.prisma.cambioId ? { via: 'mcp', changeId: this.prisma.cambioId } : {}),
      }],
    });
  }

  /**
   * Una edicion: registra solo lo que cambio y NADA si no cambio nada. Un guardar sin
   * cambios no es un hecho, y el log es append-only: lo que entra no se puede limpiar.
   */
  async registrarEdicion(
    entity: Entidad,
    entityId: string,
    antes: object,
    datos: object,
    action: 'update' | 'deactivate' = 'update',
  ): Promise<void> {
    const d = diferencias(antes, datos);
    if (d) await this.registrar({ entity, entityId, action, ...d });
  }

  /**
   * AUD-02. Filtros opcionales: por entidad para «enséñame la historia de ESTA nota»,
   * por acción y por rango de fechas para «enséñame las devoluciones de julio».
   *
   * Se filtra AQUÍ y no en el navegador porque el visor solo se trae las últimas 200
   * filas: filtrar sobre esas 200 respondería «no hay devoluciones en julio» cuando la
   * verdad es «julio no cabía en la página». Un log que miente por recorte no sirve.
   *
   * `take` con techo: sin él, un año de operación se trae entero al navegador.
   */
  async listar(filtro: {
    entity?: string;
    entityId?: string;
    action?: string;
    desde?: string;
    hasta?: string;
    take?: number;
  }) {
    const take = Math.min(Math.max(filtro.take ?? 100, 1), 500);
    // El rango llega como dos INSTANTES ISO, no como dos fechas: el log guarda UTC y el
    // que filtra piensa en su reloj, asi que quien sabe en que huso esta —el navegador—
    // es quien convierte. Aqui no hay aritmetica de calendario que equivocar.
    const rango = {
      ...(filtro.desde ? { gte: new Date(filtro.desde) } : {}),
      ...(filtro.hasta ? { lte: new Date(filtro.hasta) } : {}),
    };
    const filas = await this.prisma.client.auditLog.findMany({
      where: {
        ...(filtro.entity ? { entity: filtro.entity } : {}),
        ...(filtro.entityId ? { entityId: filtro.entityId } : {}),
        ...(filtro.action ? { action: filtro.action } : {}),
        ...(Object.keys(rango).length ? { createdAt: rango } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
    return this.conEtiqueta(filas.map((f) => ({ ...f, createdAt: f.createdAt.toISOString() })));
  }

  /**
   * De QUE nota habla cada fila, en cristiano.
   *
   * La tabla decia `weekly_note` y un UUID: nadie puede saber si eso es la nota de
   * Cibao de agosto o la de Lucchetti de marzo. El log guarda el id porque es lo unico
   * que NO cambia —el nombre de un proyecto se puede editar y el rastro debe seguir
   * apuntando a la misma fila— asi que el nombre se resuelve AL LEER, no al escribir.
   *
   * Una consulta para todas las filas, no una por fila. Y si la nota ya no existe se
   * queda sin etiqueta: un rastro apunta a lo que hubo, y eso a veces ya no esta.
   */
  private async conEtiqueta<T extends { entity: string; entityId: string }>(filas: T[]) {
    const idsDe = (e: string) => [
      ...new Set(filas.filter((f) => f.entity === e).map((f) => f.entityId)),
    ];
    const etiqueta = new Map<string, string>();
    const c = this.prisma.client;
    /** Una consulta por TIPO de entidad, nunca una por fila. */
    const poner = async <F extends { id: string }>(
      ids: string[],
      buscar: (ids: string[]) => Promise<F[]>,
      texto: (f: F) => string,
    ) => {
      if (ids.length) for (const f of await buscar(ids)) etiqueta.set(f.id, texto(f));
    };
    const enIds = (ids: string[]) => ({ id: { in: ids } });

    await poner(
      idsDe('weekly_note'),
      (ids) => c.weeklyNote.findMany({ where: enIds(ids), select: { id: true, weekStart: true, project: { select: { name: true } } } }),
      (n) => `${n.project.name} · ${n.weekStart.toISOString().slice(0, 10)}`,
    );
    // CAT-06: «dio de baja al tecnico» sin decir a CUAL no responde la unica pregunta
    // con la que se abre esta pantalla.
    await poner(
      idsDe('technician'),
      (ids) => c.technician.findMany({ where: enIds(ids), select: { id: true, fullName: true } }),
      (t) => t.fullName,
    );
    await poner(
      idsDe('project'),
      (ids) => c.project.findMany({ where: enIds(ids), select: { id: true, name: true } }),
      (p) => p.name,
    );
    // La matriz de vendidos apunta a su orden: misma etiqueta. Proyecto primero, como en
    // las notas, porque es lo que el visor usa para llevar a la ficha.
    await poner(
      [...idsDe('order'), ...idsDe('order_sold_days')],
      (ids) => c.order.findMany({ where: enIds(ids), select: { id: true, label: true, project: { select: { name: true } } } }),
      (o) => `${o.project.name} · ${o.label}`,
    );
    await poner(
      idsDe('user'),
      (ids) => c.user.findMany({ where: enIds(ids), select: { id: true, displayName: true } }),
      (u) => u.displayName,
    );

    return filas.map((f) => ({ ...f, entityLabel: etiqueta.get(f.entityId) ?? null }));
  }
}
