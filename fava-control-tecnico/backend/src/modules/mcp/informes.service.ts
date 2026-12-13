import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EnvService } from '../../config/env';
import type { UserModel as User } from '../../generated/prisma/models';
import { KpisService, type ProyectoVendidoEjecutado } from '../kpis/kpis.service';
import { LiquidacionService, libroLiquidacion, type Modo } from '../liquidacion/liquidacion.service';
import { delta } from '../projects/sold-days.service';
import { enlaceNuevo, sha } from './pagina';

/**
 * Los informes oficiales y la version de su plantilla. Cambiar lo que sale en el archivo
 * es subir la version: un informe guarda con cual se hizo, y misma version + mismos
 * parametros + mismos datos = misma huella.
 *
 * Los dos de hoy son los que ya existen en la app, por defecto mientras Andrea no diga
 * cuales necesita: la liquidacion del mes (la misma tabla que descarga la pantalla) y el
 * vendido contra ejecutado por proyecto (KPI-01). Ninguno lleva precios.
 */
export const VERSIONES = { liquidacion: 1, vendido_ejecutado: 1 } as const;
export type TipoInforme = keyof typeof VERSIONES;

export interface ParametrosInforme {
  periodo?: string;
  modo?: Modo;
  anio?: number;
}

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

@Injectable()
export class InformesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly env: EnvService,
    private readonly liquidacion: LiquidacionService,
    private readonly kpis: KpisService,
  ) {}

  /**
   * Fuera de la transaccion de la llamada (la herramienta va con `fueraDeTx`): lee en una
   * unidad de trabajo, arma el archivo sin conexion retenida y lo guarda en otra.
   * ponytail: sincrono; una cola (pendiente/listo/fallido) cuando un informe tarde mas de
   * unos segundos. Hoy son unos cientos de filas.
   */
  async generar(quien: User, tipo: TipoInforme, p: ParametrosInforme) {
    let archivo: Buffer;
    let nombre: string;
    let parametros: ParametrosInforme;
    if (tipo === 'liquidacion') {
      if (!p.periodo) throw new BadRequestException('PERIODO_REQUERIDO');
      parametros = { periodo: p.periodo, modo: p.modo ?? 'cut' };
      const liq = await this.prisma.conContexto(quien, () => this.liquidacion.liquidar(p.periodo!, parametros.modo!));
      archivo = await libroLiquidacion(liq, 'es');
      nombre = `liquidacion-${p.periodo}${parametros.modo === 'calendar' ? '-mes' : ''}.xlsx`;
    } else {
      parametros = { anio: p.anio };
      const proyectos = await this.prisma.conContexto(quien, () => this.kpis.soldVsExecuted(p.anio ?? null));
      archivo = await libroVendido(proyectos, p.anio);
      nombre = `vendido-ejecutado-${p.anio ?? 'historico'}.xlsx`;
    }

    const h = await huella(archivo);
    const { url, ...enlace } = enlaceNuevo(this.env.APP_BASE_URL!, 'informes');
    const inf = await this.prisma.conContexto(quien, () =>
      this.prisma.client.mcpInforme.create({
        data: {
          id: randomUUID(),
          userId: quien.id,
          tipo,
          parametros: parametros as never,
          version: VERSIONES[tipo],
          huella: h,
          archivo: new Uint8Array(archivo),
          archivoNombre: nombre,
          ...enlace,
        },
        select: RESUMEN,
      }),
    );
    return respuesta(inf, url);
  }

  /** Un enlace nuevo para un informe ya hecho (el anterior deja de valer). */
  async estado(id: string, quien: User) {
    const { url, ...enlace } = enlaceNuevo(this.env.APP_BASE_URL!, 'informes');
    const r = await this.prisma.client.mcpInforme.updateMany({ where: { id, userId: quien.id }, data: enlace });
    if (!r.count) throw new NotFoundException('INFORME_NO_ENCONTRADO');
    const inf = await this.prisma.client.mcpInforme.findUniqueOrThrow({ where: { id }, select: RESUMEN });
    return respuesta(inf, url);
  }

  /** El archivo de este enlace si sigue vivo y su dueño activo. Antes de saber quien es: sin RLS. */
  async porEnlace(enlace: string) {
    const inf = await this.prisma.base.mcpInforme.findUnique({
      where: { enlaceHash: sha(enlace) },
      select: { archivo: true, archivoNombre: true, enlaceExpira: true, user: { select: { isActive: true } } },
    });
    const vivo = inf?.user.isActive && inf.enlaceExpira && inf.enlaceExpira.getTime() > Date.now();
    return vivo ? { archivo: Buffer.from(inf.archivo), nombre: inf.archivoNombre, tipo: XLSX } : null;
  }
}

const RESUMEN = {
  id: true,
  tipo: true,
  parametros: true,
  version: true,
  huella: true,
  archivoNombre: true,
  createdAt: true,
  enlaceExpira: true,
} as const;

const respuesta = (
  inf: { id: string; tipo: string; parametros: unknown; version: number; huella: string; archivoNombre: string; createdAt: Date; enlaceExpira: Date | null },
  url: string,
) => ({
  informe: inf.id,
  tipo: inf.tipo,
  parametros: inf.parametros,
  version: inf.version,
  huella: inf.huella,
  archivo: inf.archivoNombre,
  generado: inf.createdAt.toISOString(),
  enlace: url,
  caduca: inf.enlaceExpira?.toISOString(),
  siguiente:
    'Dale el enlace al usuario: descarga el Excel y vale 15 minutos. Si caduca, fava_estado_informe da otro.',
});

/**
 * SHA-256 de las celdas de todas las hojas, no de los bytes: el .xlsx es un zip con la
 * fecha de cada entrada, y dos archivos iguales nunca dan los mismos bytes.
 */
async function huella(archivo: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(archivo as never);
  return sha(JSON.stringify(wb.worksheets.map((ws) => [ws.name, ws.getSheetValues()])));
}

/**
 * Vendido contra ejecutado (KPI-01) en dos hojas: el total por proyecto y el desglose por
 * cargo y fase. Dias, sin importes. El ejecutado es solo lo aprobado, como en la pantalla.
 */
async function libroVendido(proyectos: ProyectoVendidoEjecutado[], anio: number | undefined): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const resumen = wb.addWorksheet('Proyectos');
  resumen.columns = [
    { header: 'Proyecto', key: 'name', width: 40 },
    { header: 'Activo', key: 'activo', width: 8 },
    { header: 'Fase en curso', key: 'fase', width: 14 },
    { header: 'Vendido', key: 'sold', width: 10 },
    { header: 'Ejecutado', key: 'executed', width: 10 },
    { header: 'Delta', key: 'delta', width: 10 },
  ];
  resumen.getRow(1).font = { bold: true };
  const desglose = wb.addWorksheet('Por cargo y fase');
  desglose.columns = [
    { header: 'Proyecto', key: 'name', width: 40 },
    { header: 'Cargo', key: 'role', width: 30 },
    { header: 'Fase', key: 'phase', width: 12 },
    { header: 'Vendido', key: 'sold', width: 10 },
    { header: 'Ejecutado', key: 'executed', width: 10 },
  ];
  desglose.getRow(1).font = { bold: true };

  const orden = [...proyectos].sort((a, b) => a.name.localeCompare(b.name, 'es') || a.id.localeCompare(b.id));
  for (const p of orden) {
    resumen.addRow({
      name: p.name,
      activo: p.isActive ? 'Sí' : 'No',
      fase: p.currentPhase,
      sold: p.sold,
      executed: p.executed,
      delta: delta(p.sold, p.executed),
    });
    // Por cargo y fase: el servicio ordena solo por cargo, y la huella necesita un orden fijo.
    const filas = [...p.rows].sort((a, b) => a.role.localeCompare(b.role, 'es') || (a.phase ?? '').localeCompare(b.phase ?? ''));
    for (const r of filas) desglose.addRow({ name: p.name, role: r.role, phase: r.phase ?? 'sin fase', sold: r.sold, executed: r.executed });
  }
  resumen.addRow([]);
  resumen.addRow([`${anio ? `Año ${anio}` : 'Todo el histórico'}. Días; ejecutado = solo jornadas aprobadas. Delta = vendido − ejecutado (negativo es pasarse).`]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
