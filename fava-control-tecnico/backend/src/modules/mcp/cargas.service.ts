import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { plano } from '../../common/texto';
import { EnvService } from '../../config/env';
import { ConceptCode } from '../../generated/prisma/enums';
import type { UserModel as User } from '../../generated/prisma/models';
import { DailyEntriesService, errorMedia } from '../daily-entries/daily-entries.service';
import { aDate } from '../daily-entries/fecha';

/** Cuanto vive el enlace de subida. */
const VIDA_ENLACE_MS = 15 * 60_000;
// ponytail: una carga se aplica en UNA transaccion de la llamada (10 s de techo). 200
// jornadas caben de sobra (una hoja de notas son decenas); mas, en lotes con fila de control.
export const MAX_FILAS = 200;
/** Tamaño maximo del archivo subido (la guia lo dejaba por definir). */
export const MAX_BYTES = 5 * 1024 * 1024;

/** Una jornada tal como llega: del Excel o del chat. Todo texto; el analisis lo interpreta. */
export interface FilaJornada {
  tecnico: string;
  fecha: string;
  concepto: string;
  proyecto?: string | null;
  descripcion?: string | null;
  nota?: string | null;
  media?: string | null;
}

/** Las columnas del Excel, por su cabecera sin tildes ni mayusculas. */
const COLUMNAS: Record<string, keyof FilaJornada> = {
  tecnico: 'tecnico',
  fecha: 'fecha',
  concepto: 'concepto',
  proyecto: 'proyecto',
  descripcion: 'descripcion',
  nota: 'nota',
  media: 'media',
};
export const FORMATO =
  'Excel (.xlsx), primera hoja, una jornada por fila, con cabecera: Técnico, Fecha (AAAA-MM-DD o ' +
  'fecha de Excel), Concepto (DC, MD, DFD, DVSF, DVRC, LR, NR, IL, OTRO), Proyecto (nombre, número ' +
  'de contrato o id), Descripción, Nota (120 caracteres como mucho) y Media (DVSF o DVRC, solo con MD).';

const SIN_PROYECTO: string[] = ['LR', 'NR', 'IL', 'OTRO'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nombre = (s: string) => plano(s).replace(/\s+/g, ' ').trim();
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Lo que el analisis dice de una fila. */
interface Analizada {
  n: number;
  estado: 'valida' | 'error' | 'ya_existe';
  motivo?: string;
  tecnico?: string;
  tecnicoId?: string;
  proyecto?: string | null;
  projectId?: string | null;
  fecha: string;
  concepto: string;
  media: string | null;
  descripcion: string | null;
  nota: string | null;
}

/** El valor de una celda como texto: fecha de Excel a AAAA-MM-DD, texto enriquecido a plano. */
function celda(c: ExcelJS.Cell): string | null {
  const v = c.value;
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const t = (typeof v === 'object' ? c.text : String(v)).trim();
  return t || null;
}

/**
 * Lee la primera hoja. Determinista y sin modelo de por medio: la misma hoja da siempre
 * las mismas filas. Devuelve el error de formato en vez de lanzar: la pagina lo muestra.
 */
export async function leerExcel(bytes: Buffer): Promise<{ filas: { n: number; datos: FilaJornada }[] } | { error: string }> {
  const libro = new ExcelJS.Workbook();
  try {
    await libro.xlsx.load(bytes as never);
  } catch {
    return { error: 'No es un Excel (.xlsx) que se pueda leer.' };
  }
  const hoja = libro.worksheets[0];
  if (!hoja) return { error: 'El archivo no tiene hojas.' };
  const indices = new Map<keyof FilaJornada, number>();
  hoja.getRow(1).eachCell((c, i) => {
    const campo = COLUMNAS[nombre(celda(c) ?? '').replace(/[^a-z]/g, '')];
    if (campo) indices.set(campo, i);
  });
  const faltan = (['tecnico', 'fecha', 'concepto'] as const).filter((k) => !indices.has(k));
  if (faltan.length) return { error: `Faltan columnas en la cabecera: ${faltan.join(', ')}. ${FORMATO}` };

  const filas: { n: number; datos: FilaJornada }[] = [];
  hoja.eachRow((fila, n) => {
    if (n === 1) return;
    const datos = Object.fromEntries([...indices].map(([k, i]) => [k, celda(fila.getCell(i))])) as unknown as FilaJornada;
    if (Object.values(datos).some((v) => v)) filas.push({ n, datos });
  });
  if (!filas.length) return { error: 'La hoja no tiene filas debajo de la cabecera.' };
  if (filas.length > MAX_FILAS) return { error: `La hoja tiene ${filas.length} filas; el máximo por carga es ${MAX_FILAS}.` };
  return { filas };
}

/**
 * Fase 4 del MCP: cargas de jornadas (las notas en papel, un Excel de Andrea) sin
 * scripts. Inserta y nunca borra —los migrate-* borraban y recreaban, y por eso
 * deshacian los arreglos posteriores—: la jornada que ya existe se salta.
 *
 * Cada fila valida entra por `DailyEntriesService.guardar` como la admin, asi que las
 * reglas (LR solo internos, OTRO con descripcion, orden del proyecto, nota aprobada si
 * no la hay) son las de la pantalla y no una copia.
 */
@Injectable()
export class CargasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly env: EnvService,
    private readonly audit: AuditService,
    private readonly jornadas: DailyEntriesService,
  ) {}

  /**
   * Sin filas: un enlace de subida de un solo uso. Con filas (las que Andrea da en el
   * chat): quedan en espera ya, sin enlace. En los dos casos no se toca nada real.
   */
  async iniciar(quien: User, filas?: FilaJornada[]) {
    const c = this.prisma.client;
    const id = randomUUID();
    if (filas) {
      await c.mcpCarga.create({
        data: {
          id,
          userId: quien.id,
          tipo: 'jornadas',
          estado: 'lista',
          archivoNombre: '(filas enviadas desde el chat)',
          archivoSha256: sha(JSON.stringify(filas)),
          filas: { createMany: { data: filas.map((datos, i) => ({ n: i + 1, datos: datos as never })) } },
        },
        select: { id: true },
      });
      return { carga: id, filas: filas.length, siguiente: 'Llama a fava_ver_carga y muestra la vista previa al usuario.' };
    }
    const enlace = randomBytes(32).toString('base64url');
    const expira = new Date(Date.now() + VIDA_ENLACE_MS);
    await c.mcpCarga.create({
      data: { id, userId: quien.id, tipo: 'jornadas', enlaceHash: sha(enlace), enlaceExpira: expira },
      select: { id: true },
    });
    return {
      carga: id,
      enlace: `${this.env.APP_BASE_URL!.replace(/\/+$/, '')}/cargas/${enlace}`,
      caduca: expira.toISOString(),
      formato: FORMATO,
      siguiente:
        'Dale el enlace al usuario para que suba el Excel (un solo uso, 15 minutos). Cuando diga que ' +
        'lo subió, llama a fava_ver_carga.',
    };
  }

  /** La carga que espera archivo por este enlace, o null. Antes de saber quien es: sin RLS. */
  async porEnlace(enlace: string) {
    const carga = await this.prisma.base.mcpCarga.findUnique({ where: { enlaceHash: sha(enlace) } });
    const viva = carga?.estado === 'esperando' && carga.enlaceExpira && carga.enlaceExpira.getTime() > Date.now();
    return viva ? carga : null;
  }

  /**
   * El archivo que llega por la pagina: se lee FUERA de toda transaccion (exceljs) y
   * solo despues, en la unidad de trabajo de su dueño, se gasta el enlace y se guardan
   * las filas. Un archivo mal formado no gasta el enlace: se puede volver a intentar.
   */
  async recibir(enlace: string, archivo: { buffer: Buffer; originalname: string }) {
    const carga = await this.porEnlace(enlace);
    if (!carga) return { error: 'Este enlace caducó o ya se usó. Pídele a Claude uno nuevo.' };
    const leido = await leerExcel(archivo.buffer);
    if ('error' in leido) return leido;
    const dueno = await this.prisma.base.user.findUnique({ where: { id: carga.userId } });
    if (!dueno?.isActive) return { error: 'Este enlace caducó o ya se usó. Pídele a Claude uno nuevo.' };

    return this.prisma.conContexto(dueno, async (tx) => {
      // Condicionado: dos subidas a la vez con el mismo enlace, solo una gana.
      const { count } = await tx.mcpCarga.updateMany({
        where: { id: carga.id, estado: 'esperando', enlaceHash: carga.enlaceHash },
        data: { estado: 'lista', enlaceHash: null, archivoNombre: archivo.originalname, archivoSha256: sha(archivo.buffer) },
      });
      if (!count) return { error: 'Este enlace caducó o ya se usó. Pídele a Claude uno nuevo.' };
      await tx.mcpCargaFila.createMany({ data: leido.filas.map((f) => ({ cargaId: carga.id, n: f.n, datos: f.datos as never })) });
      return { filas: leido.filas.length };
    });
  }

  private async propia(id: string, quien: User) {
    const carga = await this.prisma.client.mcpCarga.findFirst({ where: { id, userId: quien.id } });
    if (!carga) throw new NotFoundException('CARGA_NO_ENCONTRADA');
    return carga;
  }

  /**
   * Cada fila contra la base de AHORA: tecnico y proyecto existen (sin adivinar: nombre
   * exacto sin tildes, contrato o id), concepto del catalogo, reglas del dia, y si la
   * jornada ya existe. Se repite al confirmar: lo que se aplica es lo que hay entonces.
   */
  private async analizar(cargaId: string): Promise<Analizada[]> {
    const c = this.prisma.client;
    const [filas, tecnicos, proyectos] = await Promise.all([
      c.mcpCargaFila.findMany({ where: { cargaId }, orderBy: { n: 'asc' } }),
      c.technician.findMany({ select: { id: true, fullName: true, employmentType: true } }),
      c.project.findMany({ select: { id: true, name: true, contractNumber: true, isActive: true } }),
    ]);
    const tecnico = (t: string) =>
      UUID.test(t) ? tecnicos.filter((x) => x.id === t) : tecnicos.filter((x) => nombre(x.fullName) === nombre(t));
    const proyecto = (p: string) => {
      const todos = UUID.test(p)
        ? proyectos.filter((x) => x.id === p)
        : proyectos.filter((x) => nombre(x.name) === nombre(p) || x.contractNumber?.trim() === p.trim());
      // Entre homonimos, los activos: un duplicado ya fusionado queda inactivo.
      return todos.length > 1 ? todos.filter((x) => x.isActive) : todos;
    };

    const vistas = new Map<string, number>();
    const res: Analizada[] = filas.map(({ n, datos }) => {
      const d = datos as unknown as FilaJornada;
      const fecha = (d.fecha ?? '').trim();
      const concepto = (d.concepto ?? '').trim().toUpperCase();
      const media = d.media?.trim().toUpperCase() || null;
      const base = { n, fecha, concepto, media, descripcion: d.descripcion?.trim() || null, nota: d.nota?.trim() || null };
      const error = (motivo: string): Analizada => ({ ...base, estado: 'error', motivo });

      if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(fecha))) return error(`fecha inválida: «${d.fecha ?? ''}»`);
      if (!(concepto in ConceptCode)) return error(`concepto desconocido: «${d.concepto ?? ''}»`);
      const ts = tecnico((d.tecnico ?? '').trim());
      if (ts.length !== 1) return error(`técnico no encontrado: «${d.tecnico ?? ''}»`);
      const t = ts[0];
      let p: (typeof proyectos)[number] | null = null;
      if (d.proyecto?.trim()) {
        const ps = proyecto(d.proyecto);
        if (!ps.length) return error(`proyecto no encontrado: «${d.proyecto}»`);
        if (ps.length > 1) return error(`hay ${ps.length} proyectos que se llaman «${d.proyecto}»: usa su id`);
        p = ps[0];
      } else if (!SIN_PROYECTO.includes(concepto)) return error(`el concepto ${concepto} necesita proyecto`);
      if (concepto === 'OTRO' && !base.descripcion) return error('OTRO necesita descripción');
      if (concepto === 'LR' && t.employmentType === 'EXTERNO') return error('el libre remunerado es solo de internos');
      if (errorMedia(concepto as ConceptCode, media as ConceptCode | null)) return error('media solo con MD, y solo DVSF o DVRC');
      if ((base.nota?.length ?? 0) > 120) return error('la nota pasa de 120 caracteres');

      const clave = `${t.id}|${fecha}`;
      const antes = vistas.get(clave);
      if (antes) return error(`repite el día de la fila ${antes}`);
      vistas.set(clave, n);
      // Un proyecto inactivo se acepta (las notas viejas van a proyectos ya cerrados), pero la
      // vista previa lo dice: si el nombre coincidió con el viejo por error, se ve antes de aplicar.
      const nombreP = p && (p.isActive ? p.name : `${p.name} (inactivo)`);
      return { ...base, estado: 'valida', tecnico: t.fullName, tecnicoId: t.id, proyecto: nombreP, projectId: p?.id ?? null };
    });

    // Insertar y nunca pisar: la jornada que ya existe se salta y se cuenta.
    const validas = res.filter((r) => r.estado === 'valida');
    if (validas.length) {
      const existen = await c.dailyEntry.findMany({
        where: { OR: validas.map((r) => ({ technicianId: r.tecnicoId!, date: aDate(r.fecha) })) },
        select: { technicianId: true, date: true },
      });
      const ya = new Set(existen.map((e) => `${e.technicianId}|${e.date.toISOString().slice(0, 10)}`));
      for (const r of validas) if (ya.has(`${r.tecnicoId}|${r.fecha}`)) Object.assign(r, { estado: 'ya_existe' });
    }
    return res;
  }

  /** Totales de control y problemas: lo que hay que enseñar antes de confirmar. */
  async ver(id: string, quien: User) {
    const carga = await this.propia(id, quien);
    const base = { carga: id, estado: carga.estado, archivo: carga.archivoNombre };
    if (carga.estado === 'esperando') return { ...base, aviso: 'Todavía no se ha subido el archivo.' };
    if (carga.estado !== 'lista') return { ...base, resultado: carga.resultado };

    const filas = await this.analizar(id);
    const cuenta = (e: Analizada['estado']) => filas.filter((f) => f.estado === e).length;
    const grupos = new Map<string, { tecnico: string; proyecto: string | null; jornadas: number; desde: string; hasta: string }>();
    for (const f of filas.filter((x) => x.estado === 'valida')) {
      const k = `${f.tecnico}|${f.proyecto}`;
      const g = grupos.get(k) ?? { tecnico: f.tecnico!, proyecto: f.proyecto ?? null, jornadas: 0, desde: f.fecha, hasta: f.fecha };
      g.jornadas += 1;
      if (f.fecha < g.desde) g.desde = f.fecha;
      if (f.fecha > g.hasta) g.hasta = f.fecha;
      grupos.set(k, g);
    }
    const problemas = filas.filter((f) => f.estado !== 'valida');
    return {
      ...base,
      totales: { filas: filas.length, validas: cuenta('valida'), yaExisten: cuenta('ya_existe'), conError: cuenta('error') },
      seCargarian: [...grupos.values()],
      problemas: problemas.slice(0, 50).map((f) => ({ fila: f.n, fecha: f.fecha, motivo: f.motivo ?? 'ya existe una jornada ese día' })),
      ...(problemas.length > 50 ? { aviso: `Hay ${problemas.length} filas con problemas; se muestran 50.` } : {}),
    };
  }

  /**
   * Aplica las filas validas, una por una por el guardado de la admin, en la unidad de
   * trabajo de la llamada (con el id de la carga en el contexto: rastro via mcp). Todo o
   * nada: si una falla, no queda ninguna. Confirmar dos veces devuelve lo de la primera.
   */
  async confirmar(id: string, quien: User) {
    const c = this.prisma.client;
    const carga = await this.propia(id, quien);
    const hecha = (r: unknown) => ({ hecho: true, repetido: true, resultado: r });
    if (carga.estado === 'aplicada') return hecha(carga.resultado);
    if (carga.estado === 'esperando') throw new ConflictException('CARGA_SIN_ARCHIVO');
    if (carga.estado === 'cancelada') throw new ConflictException('CARGA_CANCELADA');
    const repetida = await c.mcpCarga.findFirst({
      where: { archivoSha256: carga.archivoSha256, estado: 'aplicada' },
      select: { id: true },
    });
    if (repetida) throw new ConflictException('CARGA_REPETIDA');

    const { count } = await c.mcpCarga.updateMany({ where: { id, estado: 'lista' }, data: { estado: 'aplicada', appliedAt: new Date() } });
    if (!count) return hecha((await this.propia(id, quien)).resultado);

    const filas = await this.analizar(id);
    const validas = filas.filter((f) => f.estado === 'valida');
    for (const f of validas)
      await this.jornadas.guardar(
        f.tecnicoId!,
        f.fecha,
        {
          projectId: f.projectId ?? null,
          orderId: null,
          conceptCode: f.concepto as ConceptCode,
          halfConceptCode: f.media as ConceptCode | null,
          phase: null,
          inFactory: false,
          description: f.descripcion,
          dayNote: f.nota,
        },
        true,
      );
    const resultado = {
      insertadas: validas.length,
      yaExistian: filas.filter((f) => f.estado === 'ya_existe').length,
      conError: filas.filter((f) => f.estado === 'error').length,
    };
    await c.mcpCarga.update({ where: { id }, data: { resultado }, select: { id: true } });
    await this.audit.registrar({
      entity: 'carga',
      entityId: id,
      action: 'create',
      after: { tipo: carga.tipo, archivo: carga.archivoNombre, sha256: carga.archivoSha256, ...resultado },
    });
    return { hecho: true, resultado };
  }

  async cancelar(id: string, quien: User) {
    const carga = await this.propia(id, quien);
    if (carga.estado === 'aplicada') throw new ConflictException('CARGA_YA_APLICADA');
    await this.prisma.client.mcpCarga.update({ where: { id }, data: { estado: 'cancelada', enlaceHash: null }, select: { id: true } });
    return { cancelada: true };
  }
}
