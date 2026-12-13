import { HttpException, Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuditService } from '../../common/audit/audit.service';
import type { PrismaService } from '../../common/prisma/prisma.service';
import type { Role } from '../../generated/prisma/enums';
import type { UserModel as User } from '../../generated/prisma/models';
import type { DailyEntriesService } from '../daily-entries/daily-entries.service';
import type { KpisService } from '../kpis/kpis.service';
import { vePrecios } from '../projects/precios';
import type { ProjectsService } from '../projects/projects.service';
import type { TechniciansService } from '../technicians/technicians.service';
import type { WeeklyNotesService } from '../weekly-notes/weekly-notes.service';
import { LECTURAS } from './tools/lectura.tools';

/** Los servicios de la app que usan las herramientas. Los inyecta Nest una vez. */
export interface Dependencias {
  prisma: PrismaService;
  tecnicos: TechniciansService;
  proyectos: ProjectsService;
  jornadas: DailyEntriesService;
  notas: WeeklyNotesService;
  kpis: KpisService;
  auditoria: AuditService;
}

/**
 * Una herramienta de lectura, declarada: que pide, quien la ve y que servicio llama.
 * Lo comun (contexto RLS, paginacion, errores y log) lo pone `crearServidorMcp`, asi
 * que una herramienta nueva no puede olvidarlo.
 */
export interface Lectura<E extends z.ZodRawShape> {
  nombre: string;
  titulo: string;
  /** Cuando usarla y cuando no, en dos o tres frases: es lo que lee el modelo. */
  descripcion: string;
  entrada: E;
  /** Solo se registra para quien tenga alguno. Sin esto, para todo el que entra (A o S). */
  roles?: Role[];
  /** Devuelve una lista: se pagina con `limite` y `cursor` y la respuesta lleva el total. */
  lista?: true;
  /** El servicio no devuelve mas filas que estas: si llega justo, se avisa de que hay mas. */
  tope?: number;
  ejecutar: (args: z.infer<z.ZodObject<E>>, quien: User, d: Dependencias) => Promise<unknown>;
}

const PAGINA = {
  limite: z.number().int().min(1).max(200).default(50).describe('Filas por pagina, 200 como mucho'),
  cursor: z.string().regex(/^\d+$/).optional().describe('El `siguiente` de la respuesta anterior'),
};

/** Que corregir, por codigo de error. Un codigo que no esta aqui viaja solo. */
const QUE_HACER: Record<string, string> = {
  RANGO_INVALIDO: '`desde` va antes que `hasta`, con 31 dias como mucho entre ambas',
  FECHA_INVALIDA: 'las fechas van como YYYY-MM-DD',
  PROYECTO_NO_ENCONTRADO: 'busca el id con fava_buscar_proyectos',
  CONTEXTO_RLS_AUSENTE: 'fallo de la conexion con la base; reintenta y, si se repite, avisa',
};

// ponytail: copia de `concepts.label_es`, que S puede renombrar en Catalogos; los codigos
// son un enum cerrado. Si cambia un rotulo, se cambia aqui.
const CONCEPTOS =
  'Concepto de cada jornada: DC día completo, MD medio día, DFD festivo o dominical, ' +
  'DVSF viaje de salida, DVRC viaje de retorno, LR libre remunerado, NR no remunerado, ' +
  'IL incapacidad, OTRO otro.';

/**
 * Lo que lee el modelo antes que las herramientas: el glosario de conceptos y lo que el
 * rol de quien llama no ve.
 *
 * POR QUE EXISTE: en las evals de la fase 1 (2026-12-12), cuando una herramienta callaba
 * algo por el rol, el modelo concluia que FAVA no lo guarda («FAVA no guarda importes»,
 * dicho a un S sin A); y sin glosario no sabia que era una jornada NR y la descontaba.
 */
function instrucciones(quien: User, ocultas: { titulo: string; roles?: Role[] }[]): string {
  const lineas = [CONCEPTOS];
  if (!vePrecios(quien)) {
    lineas.push(
      'El usuario no tiene el rol A: los importes de contrato (valor y moneda de las órdenes) ' +
        'existen en FAVA, pero a su rol no se le muestran. Si los pide, dile eso; no digas que ' +
        'FAVA no los guarda.',
    );
  }
  for (const h of ocultas) {
    lineas.push(
      `El usuario no tiene la herramienta «${h.titulo}», que es solo del rol ${h.roles?.join(' o ')}. ` +
        'Si pregunta algo que ella respondería, dile que su rol no lo ve; no digas que FAVA no lo guarda.',
    );
  }
  return lineas.join('\n');
}

const log = new Logger('Mcp');
const texto = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });

// ponytail: pagina en memoria sobre lo que devuelve el servicio; a LIMIT/OFFSET en la
// consulta si una herramienta llega a traer miles de filas.
function pagina(filas: unknown[], { limite, cursor }: { limite: number; cursor?: string }, tope?: number) {
  const desde = Number(cursor ?? 0);
  const hasta = desde + limite;
  return {
    total: filas.length,
    filas: filas.slice(desde, hasta),
    siguiente: hasta < filas.length ? String(hasta) : null,
    ...(tope !== undefined && filas.length >= tope
      ? { aviso: `Se llego al tope de ${tope} filas: puede haber mas. Acota los filtros.` }
      : {}),
  };
}

/**
 * Fabrica: un McpServer nuevo por peticion, atado a quien llama. El SDK no sabe de
 * Nest ni de `req`, asi que cada herramienta cierra sobre `quien`; y el catalogo es el
 * suyo (una herramienta con `roles` no aparece para quien no los tiene). Lo caro —el
 * pool, los servicios— llega hecho y se comparte; lo que nace aqui muere con la
 * respuesta.
 *
 * Cada llamada es una unidad de trabajo: `conContexto` con el RLS de `quien`, el
 * servicio dentro, y la respuesta despues de cerrar.
 */
export function crearServidorMcp(quien: User, d: Dependencias): McpServer {
  const suya = (h: (typeof LECTURAS)[number]) => !h.roles || h.roles.some((r) => quien.roles.includes(r));
  const server = new McpServer(
    { name: 'fava-control-tecnico', version: '1.0.0' },
    { instructions: instrucciones(quien, LECTURAS.filter((h) => !suya(h))) },
  );

  for (const h of LECTURAS) {
    if (!suya(h)) continue;
    server.registerTool(
      h.nombre,
      {
        title: h.titulo,
        description: h.descripcion,
        inputSchema: h.lista ? { ...h.entrada, ...PAGINA } : h.entrada,
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        const t0 = Date.now();
        try {
          const r = await d.prisma.conContexto(quien, () => h.ejecutar(args, quien, d));
          log.log(`${h.nombre} ok ${Date.now() - t0}ms`);
          return texto(h.lista ? pagina(r as unknown[], args as { limite: number }, h.tope) : r);
        } catch (e) {
          // Los codigos de los servicios (HttpException) y el del contexto viajan; lo
          // demas puede llevar detalles internos y se queda en el log.
          const conocido = e instanceof HttpException || (e as Error)?.message === 'CONTEXTO_RLS_AUSENTE';
          const codigo = conocido ? (e as Error).message : 'ERROR_INTERNO';
          if (conocido) log.warn(`${h.nombre} ${codigo} ${Date.now() - t0}ms`);
          else log.error(`${h.nombre} ${codigo} ${Date.now() - t0}ms`, (e as Error)?.stack);
          const frase = QUE_HACER[codigo];
          return { isError: true, content: [{ type: 'text' as const, text: frase ? `${codigo}: ${frase}` : codigo }] };
        }
      },
    );
  }

  return server;
}
