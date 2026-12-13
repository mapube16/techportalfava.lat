import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { diferencias } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { UserModel as User } from '../../generated/prisma/models';
import { aTexto } from '../daily-entries/fecha';
import { FusionService, type Movidas } from '../projects/fusion.service';
import type { DatosOrden } from '../projects/orders.service';
import { OrdersService } from '../projects/orders.service';
import { vePrecios } from '../projects/precios';
import { WeeklyNotesService } from '../weekly-notes/weekly-notes.service';

/** Cuanto vive una propuesta sin confirmar. */
const VIDA_MS = 10 * 60_000;
/** Mas filas que estas no se cambian desde el chat: eso es una carga (fase 4). */
const MAX_FILAS = 500;

/** Un error con el detalle que el modelo necesita para explicarlo (que choca, que cambio). */
const conDetalle = <E extends Error>(e: E, detalle: unknown) => Object.assign(e, { detalle });

/** Lo que una operacion calcula al proponer. */
interface Propuesta {
  antes: Record<string, unknown>;
  resumen: string;
  filas: number;
}

/**
 * Una escritura del MCP, declarada en tres pasos. Los tres corren dentro de la unidad
 * de trabajo de la llamada (conContexto), con el RLS de quien la hace.
 */
interface Operacion {
  /** Valida, lee el estado actual y cuenta que haria. No escribe nada. */
  proponer(args: any, quien: User): Promise<Propuesta>;
  /** Comprueba que el estado sigue siendo `antes` y ejecuta. Devuelve lo que se guarda. */
  ejecutar(args: any, antes: any, quien: User): Promise<Record<string, unknown>>;
  /** La operacion inversa, como una propuesta nueva. Lanza si no la tiene. */
  inversa(args: any, antes: any, resultado: any): { operacion: string; args: Record<string, unknown> };
}

/** Los campos de una orden que se corrigen desde el chat, con su nombre para el resumen. */
const CAMPOS_ORDEN = {
  label: 'etiqueta',
  oaNumber: 'OA',
  commessa: 'commessa',
  commessaShort: 'commessa corta',
  contractValue: 'valor',
  currencyCode: 'moneda',
} as const;
type CampoOrden = keyof typeof CAMPOS_ORDEN;

const valor = (v: unknown) => (v === null || v === undefined || v === '' ? '(vacío)' : String(v));

/**
 * Fase 3 del MCP: toda escritura de Claude en dos llamadas. `proponer` guarda en
 * mcp_cambios que se haria y sobre que estado; `confirmar` la ejecuta una sola vez, y
 * solo si el estado no cambio. `revertir` propone la inversa, que se confirma igual.
 *
 * No abre transacciones: la de la llamada la abre la fabrica del MCP. Por eso todo lo
 * de una confirmacion —la marca de usada, la escritura, el rastro y el resultado— se
 * hace o se deshace junto: si falla a mitad, la propuesta sigue sin usar.
 */
@Injectable()
export class CambiosService {
  private readonly ops: Record<string, Operacion>;

  constructor(
    private readonly prisma: PrismaService,
    notas: WeeklyNotesService,
    ordenes: OrdersService,
    fusion: FusionService,
  ) {
    const c = () => this.prisma.client;

    /** La nota con lo que dicen el resumen y las comprobaciones. */
    const leerNota = async (id: string) => {
      const n = await c().weeklyNote.findUnique({
        where: { id },
        select: {
          status: true,
          updatedAt: true,
          weekStart: true,
          technicianId: true,
          projectId: true,
          signedContentHash: true,
          sourceSheet: true,
          technician: { select: { fullName: true } },
          project: { select: { name: true } },
        },
      });
      if (!n) throw new NotFoundException('NOTA_NO_ENCONTRADA');
      const fin = new Date(n.weekStart.getTime() + 6 * 86_400_000);
      const jornadas = await c().dailyEntry.count({
        where: { technicianId: n.technicianId, projectId: n.projectId, date: { gte: n.weekStart, lte: fin } },
      });
      const cual = `la nota de ${n.technician.fullName} en ${n.project.name}, semana del ${aTexto(n.weekStart)}`;
      return { ...n, jornadas, cual, antes: { status: n.status, updatedAt: n.updatedAt.toISOString() } };
    };
    /** El mismo codigo que daria la transicion, pero al proponer: Andrea lo sabe antes de confirmar. */
    const exigirEstado = (actual: string, desde: string, hacia: string) => {
      if (actual !== desde)
        throw new ConflictException(`TRANSICION_INVALIDA_${actual.toUpperCase()}_A_${hacia.toUpperCase()}`);
    };
    const noReversible = (): never => {
      throw new ConflictException('CAMBIO_NO_REVERSIBLE');
    };

    /** Los campos tocados de una orden, con el valor como numero (Decimal viaja como string). */
    const leerOrden = async (id: string, campos: CampoOrden[]) => {
      const o = await c().order.findUnique({
        where: { id },
        select: {
          label: true,
          oaNumber: true,
          commessa: true,
          commessaShort: true,
          // El precio solo se lee si se toca, y solo lo toca el rol A (ver proponer).
          contractValue: campos.includes('contractValue'),
          currencyCode: campos.includes('currencyCode'),
          project: { select: { name: true } },
        },
      });
      if (!o) throw new NotFoundException('ORDEN_NO_ENCONTRADA');
      const actual: Record<string, unknown> = {};
      for (const k of campos) {
        const v = (o as Record<string, unknown>)[k];
        actual[k] = k === 'contractValue' && v !== null && v !== undefined ? Number(v) : (v ?? null);
      }
      return { actual, label: o.label, proyecto: o.project.name };
    };
    /** Lo que difiere entre lo que hay y lo que se esperaba: vacio si nada. */
    const cambiado = (actual: Record<string, unknown>, esperado: Record<string, unknown>) =>
      Object.keys(esperado).filter((k) => JSON.stringify(actual[k] ?? null) !== JSON.stringify(esperado[k] ?? null));

    const nombres = async (duplicado: string, principal: string) => {
      const [d, p] = await Promise.all([
        c().project.findUnique({ where: { id: duplicado }, select: { name: true } }),
        c().project.findUnique({ where: { id: principal }, select: { name: true } }),
      ]);
      if (!d || !p) throw new NotFoundException('PROYECTO_NO_ENCONTRADO');
      return { dup: d.name, pri: p.name };
    };
    const cuantas = (m: Movidas) =>
      `${m.jornadas.length} jornadas, ${m.notas.length} notas y ${m.ordenes.length} órdenes`;
    const mismas = (a: Movidas, b: Movidas) =>
      (['jornadas', 'notas', 'ordenes'] as const).every((k) => [...a[k]].sort().join() === [...b[k]].sort().join());

    this.ops = {
      aprobar_nota: {
        async proponer({ nota }) {
          const n = await leerNota(nota);
          exigirEstado(n.status, 'submitted', 'approved');
          // Igual que la pantalla: sin firma no se aprueba, salvo las historicas del Excel.
          if (!n.sourceSheet && !n.signedContentHash) throw new ConflictException('NOTA_SIN_FIRMA');
          return {
            antes: n.antes,
            resumen: `Aprobar ${n.cual}: pasa de enviada a aprobada y sus ${n.jornadas} jornadas cuentan como ejecutado. Al técnico le llega el aviso.`,
            filas: n.jornadas + 1,
          };
        },
        // El bloqueo optimista del servicio es la comprobacion: si la nota se movio, NOTA_MODIFICADA.
        ejecutar: async ({ nota }, antes) => {
          const r = await notas.approve(nota, antes.updatedAt);
          return { status: r.status, updatedAt: r.updatedAt };
        },
        inversa: ({ nota }, _antes, resultado) => ({
          operacion: 'reabrir_nota',
          args: { nota, motivo: 'Revierte una aprobación hecha desde Claude.', esperado: resultado.updatedAt },
        }),
      },

      devolver_nota: {
        async proponer({ nota, comentario }) {
          const n = await leerNota(nota);
          exigirEstado(n.status, 'submitted', 'returned');
          const firma = n.signedContentHash
            ? ' La firma que tiene queda como evidencia y tendrá que firmar de nuevo.'
            : '';
          return {
            antes: n.antes,
            resumen: `Devolver ${n.cual} con el comentario «${comentario}»: vuelve al técnico para corregir y reenviar, y le llega el aviso.${firma}`,
            filas: n.jornadas + 1,
          };
        },
        ejecutar: async ({ nota, comentario }, antes) => {
          const r = await notas.return_(nota, comentario, antes.updatedAt);
          return { status: r.status, updatedAt: r.updatedAt };
        },
        // Devuelta vuelve a enviada solo cuando el tecnico la reenvia: la admin no tiene esa transicion.
        inversa: noReversible,
      },

      /** Solo como inversa de aprobar_nota: no hay herramienta que la proponga directamente. */
      reabrir_nota: {
        async proponer({ nota, esperado }) {
          const n = await leerNota(nota);
          if (n.status !== 'approved' || n.antes.updatedAt !== esperado) throw new ConflictException('ESTADO_CAMBIO');
          return {
            antes: n.antes,
            resumen: `Reabrir ${n.cual}: pasa de aprobada a borrador y sus ${n.jornadas} jornadas dejan de contar como ejecutado hasta que el técnico la reenvíe y la firme de nuevo, y se apruebe otra vez.`,
            filas: n.jornadas + 1,
          };
        },
        ejecutar: async ({ nota, motivo }, antes) => {
          const r = await notas.reopen(nota, motivo, antes.updatedAt);
          return { status: r.status, updatedAt: r.updatedAt };
        },
        // Volver a aprobada exige la firma nueva del tecnico.
        inversa: noReversible,
      },

      corregir_orden: {
        async proponer({ orden, datos, esperado }: { orden: string; datos: DatosOrden; esperado?: Record<string, unknown> }, quien) {
          const campos = Object.keys(datos) as CampoOrden[];
          if (!campos.length) throw new BadRequestException('CAMBIO_VACIO');
          // Rechazar y no descartar: un S sin A que pide cambiar el valor tiene que saber que no se hizo.
          if (!vePrecios(quien) && (campos.includes('contractValue') || campos.includes('currencyCode')))
            throw new ForbiddenException('PRECIO_SOLO_ROL_A');
          const o = await leerOrden(orden, campos);
          // La inversa trae lo que dejo el cambio original: si alguien lo toco despues, no se pisa.
          if (esperado) {
            const otros = cambiado(o.actual, esperado);
            if (otros.length)
              throw conDetalle(new ConflictException('ESTADO_CAMBIO'), {
                cambiaron: otros.map((k) => `${CAMPOS_ORDEN[k as CampoOrden]}: ahora ${valor(o.actual[k])}`),
              });
          }
          const d = diferencias(o.actual, datos);
          if (!d) throw new BadRequestException('CAMBIO_VACIO');
          const partes = Object.keys(d.after).map(
            (k) => `${CAMPOS_ORDEN[k as CampoOrden]} pasa de ${valor(d.before[k])} a ${valor(d.after[k])}`,
          );
          return {
            antes: d.before,
            resumen: `La orden ${o.label} de ${o.proyecto}: ${partes.join('; ')}.`,
            filas: 1,
          };
        },
        ejecutar: async ({ orden, datos }, antes, quien) => {
          const campos = Object.keys(antes) as CampoOrden[];
          const o = await leerOrden(orden, campos);
          const otros = cambiado(o.actual, antes);
          if (otros.length)
            throw conDetalle(new ConflictException('ESTADO_CAMBIO'), {
              cambiaron: otros.map((k) => `${CAMPOS_ORDEN[k as CampoOrden]}: ahora ${valor(o.actual[k])}`),
            });
          const nuevos = Object.fromEntries(campos.map((k) => [k, datos[k]]));
          await ordenes.editar(orden, nuevos, vePrecios(quien));
          return { orden, despues: nuevos };
        },
        inversa: ({ orden }, antes, resultado) => ({
          operacion: 'corregir_orden',
          args: { orden, datos: antes, esperado: resultado.despues },
        }),
      },

      fusionar: {
        async proponer({ duplicado, principal }) {
          const p = await fusion.plan(duplicado, principal);
          if (p.choques.length) throw conDetalle(new ConflictException('FUSION_CON_CHOQUES'), { choques: p.choques });
          return {
            antes: { jornadas: p.jornadas, notas: p.notas, ordenes: p.ordenes, duplicadoActivo: p.duplicado.isActive },
            resumen:
              `Fusionar «${p.duplicado.name}» en «${p.principal.name}»: pasan ${cuantas(p)} (con sus días vendidos) ` +
              `al principal, y «${p.duplicado.name}» queda desactivado. No se borra nada.`,
            filas: p.jornadas.length + p.notas.length + p.ordenes.length + 1,
          };
        },
        ejecutar: async ({ duplicado, principal }, antes) => {
          const p = await fusion.plan(duplicado, principal);
          // Si entro o salio algo desde la propuesta, lo que Andrea aprobo ya no es esto.
          if (!mismas(p, antes)) throw new ConflictException('ESTADO_CAMBIO');
          return { ...(await fusion.fusionar(p)) };
        },
        inversa: ({ duplicado, principal }, antes, resultado) => ({
          operacion: 'deshacer_fusion',
          args: { duplicado, principal, movidas: resultado, reactivar: antes.duplicadoActivo },
        }),
      },

      /** Solo como inversa de fusionar. */
      deshacer_fusion: {
        async proponer({ duplicado, principal, movidas, reactivar }) {
          const n = await nombres(duplicado, principal);
          return {
            antes: {},
            resumen: `Deshacer la fusión: vuelven de «${n.pri}» a «${n.dup}» ${cuantas(movidas)}${reactivar ? `, y «${n.dup}» se reactiva` : ''}.`,
            filas: movidas.jornadas.length + movidas.notas.length + movidas.ordenes.length + 1,
          };
        },
        ejecutar: async ({ duplicado, principal, movidas, reactivar }) => {
          await fusion.deshacer(duplicado, principal, movidas, reactivar);
          return { deshecha: true };
        },
        inversa: ({ duplicado, principal }) => ({ operacion: 'fusionar', args: { duplicado, principal } }),
      },
    };
  }

  /** Paso 1: valida, calcula el efecto y lo guarda 10 minutos. No toca datos. */
  async proponer(operacion: string, args: Record<string, unknown>, quien: User, prefijo = '') {
    const p = await this.ops[operacion].proponer(args, quien);
    if (p.filas > MAX_FILAS) throw new BadRequestException('CAMBIO_DEMASIADO_GRANDE');
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + VIDA_MS);
    const resumen = prefijo + p.resumen;
    await this.prisma.client.mcpCambio.create({
      data: { id, userId: quien.id, operacion, args: args as never, antes: p.antes as never, resumen, expiresAt },
      select: { id: true },
    });
    return {
      cambio: id,
      resumen,
      caduca: expiresAt.toISOString(),
      siguiente: 'Muestra este resumen al usuario. Solo si lo aprueba, llama a fava_confirmar_cambio con este cambio.',
    };
  }

  /**
   * Paso 2. Corre con `cambioId` en el contexto (lo pone la fabrica), asi que todo
   * rastro que deje lleva via = mcp y el id de esta propuesta.
   *
   * La marca de usada es un UPDATE condicionado: dos confirmaciones a la vez se
   * serializan en la fila, y la segunda ve la primera ya hecha y devuelve su resultado.
   */
  async confirmar(id: string, quien: User) {
    const c = this.prisma.client;
    // Por usuario ademas de por RLS: la regla no depende de una sola capa.
    const leer = () => c.mcpCambio.findFirst({ where: { id, userId: quien.id } });
    const fila = await leer();
    if (!fila) throw new NotFoundException('CAMBIO_NO_ENCONTRADO');
    const hecho = (f: typeof fila) => ({ hecho: true, repetido: true, resumen: f.resumen, resultado: f.resultado });
    if (fila.confirmedAt) return hecho(fila);
    if (fila.expiresAt.getTime() < Date.now()) throw new ConflictException('CAMBIO_CADUCADO');

    const { count } = await c.mcpCambio.updateMany({ where: { id, confirmedAt: null }, data: { confirmedAt: new Date() } });
    if (!count) return hecho((await leer())!);

    const resultado = await this.ops[fila.operacion].ejecutar(fila.args, fila.antes, quien);
    await c.mcpCambio.update({ where: { id }, data: { resultado: resultado as never }, select: { id: true } });
    return { hecho: true, resumen: fila.resumen, resultado };
  }

  /**
   * La inversa de un cambio confirmado, como una propuesta nueva que se confirma igual.
   * Si la entidad cambio despues, la propuesta se niega con ESTADO_CAMBIO.
   */
  async revertir(id: string, quien: User) {
    const fila = await this.prisma.client.mcpCambio.findFirst({ where: { id, userId: quien.id } });
    if (!fila) throw new NotFoundException('CAMBIO_NO_ENCONTRADO');
    if (!fila.confirmedAt || !fila.resultado) throw new ConflictException('CAMBIO_NO_CONFIRMADO');
    const inv = this.ops[fila.operacion].inversa(fila.args, fila.antes, fila.resultado);
    return this.proponer(inv.operacion, inv.args, quien, 'Revertir el cambio anterior. ');
  }
}
