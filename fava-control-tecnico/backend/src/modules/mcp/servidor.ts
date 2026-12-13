import { HttpException, Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { AuditService } from '../../common/audit/audit.service';
import type { PrismaService } from '../../common/prisma/prisma.service';
import type { Role } from '../../generated/prisma/enums';
import type { UserModel as User } from '../../generated/prisma/models';
import type { DailyEntriesService } from '../daily-entries/daily-entries.service';
import type { FusionService } from '../projects/fusion.service';
import type { KpisService } from '../kpis/kpis.service';
import { vePrecios } from '../projects/precios';
import type { ProjectsService } from '../projects/projects.service';
import type { TechniciansService } from '../technicians/technicians.service';
import type { WeeklyNotesService } from '../weekly-notes/weekly-notes.service';
import type { CambiosService } from './cambios.service';
import type { CargasService } from './cargas.service';
import type { InformesService } from './informes.service';
import { ESCRITURAS } from './tools/escritura.tools';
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
  fusion: FusionService;
  cambios: CambiosService;
  cargas: CargasService;
  informes: InformesService;
}

/**
 * Una herramienta, declarada: que pide, quien la ve y que servicio llama. Lo comun
 * (contexto RLS, paginacion, errores y log) lo pone `crearServidorMcp`, asi que una
 * herramienta nueva no puede olvidarlo.
 */
export interface Herramienta<E extends z.ZodRawShape> {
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
  /** Sin esto, de solo lectura. Las escrituras (escritura.tools.ts) dicen las suyas. */
  anotaciones?: ToolAnnotations;
  /** El argumento con el id de lo que se confirma (una propuesta o una carga): la unidad
   *  de trabajo lo lleva al rastro (via = mcp, change_id = ese id). */
  confirma?: 'cambio' | 'carga';
  /** El servicio abre sus propias unidades de trabajo (un informe: lee, cierra y escribe
   *  el archivo sin retener conexion). Sin esto, toda la llamada es una. */
  fueraDeTx?: true;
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
  ESTADO_CAMBIO: 'los datos cambiaron desde la propuesta; consulta como estan ahora y propon de nuevo',
  NOTA_MODIFICADA: 'la nota cambio desde la propuesta; consultala de nuevo y propon otra vez',
  NOTA_SIN_FIRMA: 'el tecnico tiene que firmarla antes desde «Mi semana»; sin firma no se aprueba',
  CAMBIO_CADUCADO: 'las propuestas duran 10 minutos; propon de nuevo',
  CAMBIO_NO_ENCONTRADO: 'ese cambio no existe o no es de este usuario',
  CAMBIO_NO_CONFIRMADO: 'solo se revierte un cambio confirmado',
  CAMBIO_NO_REVERSIBLE: 'este cambio no tiene vuelta atras desde Claude; explica al usuario como se hace en la app',
  CAMBIO_DEMASIADO_GRANDE: 'mas de 500 filas no se cambian desde el chat; eso va por una carga',
  CAMBIO_VACIO: 'no hay nada que cambiar: la orden ya tiene esos valores o no se mando ningun campo',
  PRECIO_SOLO_ROL_A: 'el valor y la moneda solo los cambia quien tiene el rol A',
  FUSION_CON_CHOQUES: 'hay que resolver antes los choques listados; no propongas la fusion hasta entonces',
  FUSION_MISMO_PROYECTO: 'el duplicado y el principal tienen que ser proyectos distintos',
  CARGA_NO_ENCONTRADA: 'esa carga no existe o no es de este usuario',
  CARGA_SIN_ARCHIVO: 'el usuario todavia no ha subido el archivo por el enlace',
  CARGA_CANCELADA: 'esa carga se cancelo; empieza otra con fava_iniciar_carga',
  CARGA_REPETIDA: 'ese mismo archivo ya se aplico en otra carga; no se aplica dos veces',
  CARGA_YA_APLICADA: 'una carga aplicada no se cancela',
  INFORME_NO_ENCONTRADO: 'genéralo con fava_generar_informe',
  PERIODO_REQUERIDO: 'la liquidacion pide `periodo` como YYYY-MM',
};

/** Todo el catalogo: lo que lee y lo que escribe. */
const HERRAMIENTAS = [...LECTURAS, ...ESCRITURAS];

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
  const lineas = [
    CONCEPTOS,
    // POR QUE: un cambio que el modelo confirma solo es un cambio que nadie aprobo.
    'Las herramientas fava_proponer_* y fava_revertir_cambio no cambian nada: preparan un cambio. ' +
      'Muestra su resumen al usuario tal cual y llama a fava_confirmar_cambio solo cuando él lo ' +
      'apruebe en este chat. Si pidió el cambio diciendo expresamente que se haga sin preguntarle, ' +
      'eso ya es su aprobación. Después de confirmar, dile el `cambio`: con él se revierte.',
  ];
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
  const suya = (h: (typeof HERRAMIENTAS)[number]) => !h.roles || h.roles.some((r) => quien.roles.includes(r));
  const server = new McpServer(
    { name: 'fava-control-tecnico', version: '1.0.0' },
    { instructions: instrucciones(quien, HERRAMIENTAS.filter((h) => !suya(h))) },
  );

  for (const h of HERRAMIENTAS) {
    if (!suya(h)) continue;
    server.registerTool(
      h.nombre,
      {
        title: h.titulo,
        description: h.descripcion,
        inputSchema: h.lista ? { ...h.entrada, ...PAGINA } : h.entrada,
        annotations: h.anotaciones ?? { readOnlyHint: true },
      },
      async (args) => {
        const t0 = Date.now();
        try {
          const cambio = h.confirma ? (args as Record<string, string>)[h.confirma] : undefined;
          const r = h.fueraDeTx
            ? await h.ejecutar(args, quien, d)
            : await d.prisma.conContexto(quien, () => h.ejecutar(args, quien, d), cambio);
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
          // Que choca o que cambio, cuando el servicio lo dice (ver `conDetalle`).
          const detalle = conocido && (e as { detalle?: unknown }).detalle;
          const text = (frase ? `${codigo}: ${frase}` : codigo) + (detalle ? ` ${JSON.stringify(detalle)}` : '');
          return { isError: true, content: [{ type: 'text' as const, text }] };
        }
      },
    );
  }

  return server;
}
