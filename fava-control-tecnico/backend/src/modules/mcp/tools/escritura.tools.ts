import { z } from 'zod';
import { ConceptCode } from '../../../generated/prisma/enums';
import type { DatosOrden } from '../../projects/orders.service';
import { FORMATO, MAX_FILAS } from '../cargas.service';
import type { Herramienta } from '../servidor';

/** Infiere los argumentos de cada herramienta a partir de su `entrada`. */
const escritura = <E extends z.ZodRawShape>(h: Herramienta<E>) => h;

const ID = z.uuid();
const CAMBIO = { cambio: ID.describe('El `cambio` que devolvió la propuesta') };
const PROPONER = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const;

/**
 * Las escrituras (fase 3). Las `fava_proponer_*` no cambian nada: validan, calculan el
 * efecto y devuelven un `cambio` con su resumen. Solo `fava_confirmar_cambio` escribe.
 * Mismos roles que los endpoints de la app: notas, ordenes y proyectos son de A y S.
 */
// `any` solo aqui, al juntarlas, como en LECTURAS.
export const ESCRITURAS: Herramienta<any>[] = [
  escritura({
    nombre: 'fava_proponer_aprobar_nota',
    titulo: 'Proponer aprobar una nota',
    descripcion:
      'Prepara la aprobación de una nota semanal enviada; no la aprueba. Devuelve un resumen y ' +
      'un `cambio` que solo se ejecuta con fava_confirmar_cambio. La nota tiene que estar ' +
      'enviada y firmada. Busca su id con fava_consultar_notas.',
    entrada: { nota: ID.describe('id de la nota') },
    anotaciones: PROPONER,
    ejecutar: ({ nota }, quien, d) => d.cambios.proponer('aprobar_nota', { nota }, quien),
  }),

  escritura({
    nombre: 'fava_proponer_devolver_nota',
    titulo: 'Proponer devolver una nota',
    descripcion:
      'Prepara la devolución al técnico de una nota enviada, con el comentario de qué corregir; ' +
      'no la devuelve. Se ejecuta con fava_confirmar_cambio. Una devolución no se revierte: ' +
      'la nota vuelve a enviada cuando el técnico la reenvía.',
    entrada: {
      nota: ID.describe('id de la nota'),
      comentario: z.string().trim().min(1).max(500).describe('Qué tiene que corregir el técnico; lo lee él'),
    },
    anotaciones: PROPONER,
    ejecutar: ({ nota, comentario }, quien, d) => d.cambios.proponer('devolver_nota', { nota, comentario }, quien),
  }),

  escritura({
    nombre: 'fava_proponer_correccion_orden',
    titulo: 'Proponer corregir una orden',
    descripcion:
      'Prepara la corrección de la etiqueta, la OA, la commessa o el valor y la moneda de una ' +
      'orden (máquina contratada); no la cambia. Manda solo los campos que cambian. Valor y ' +
      'moneda son solo del rol A. Busca el id de la orden con fava_ver_proyecto.',
    entrada: {
      orden: ID.describe('id de la orden'),
      etiqueta: z.string().trim().min(1).max(200).optional(),
      oa: z.string().trim().max(50).nullable().optional().describe('Número OA; null lo borra'),
      commessa: z.string().trim().max(50).nullable().optional(),
      commessaCorta: z.string().trim().max(50).nullable().optional(),
      valor: z.number().nonnegative().nullable().optional().describe('Importe del contrato; solo rol A'),
      moneda: z.string().regex(/^[A-Z]{3}$/).nullable().optional().describe('ISO-4217, p. ej. EUR; solo rol A'),
    },
    anotaciones: PROPONER,
    ejecutar: ({ orden, etiqueta, oa, commessa, commessaCorta, valor, moneda }, quien, d) => {
      const datos: DatosOrden = {
        label: etiqueta,
        oaNumber: oa,
        commessa,
        commessaShort: commessaCorta,
        contractValue: valor,
        currencyCode: moneda,
      };
      // Sin los que no vinieron: un campo ausente no es «borrarlo».
      const enviados = Object.fromEntries(Object.entries(datos).filter(([, v]) => v !== undefined));
      return d.cambios.proponer('corregir_orden', { orden, datos: enviados }, quien);
    },
  }),

  escritura({
    nombre: 'fava_proponer_fusion',
    titulo: 'Proponer fusionar proyectos',
    descripcion:
      'Prepara la fusión de un proyecto duplicado en su principal: sus jornadas, notas y órdenes ' +
      'pasan al principal y el duplicado queda desactivado, sin borrar nada. No fusiona: se ' +
      'ejecuta con fava_confirmar_cambio. Si algo choca, lo lista y no propone.',
    entrada: {
      duplicado: ID.describe('id del proyecto que desaparece'),
      principal: ID.describe('id del proyecto que queda'),
    },
    anotaciones: PROPONER,
    ejecutar: ({ duplicado, principal }, quien, d) => d.cambios.proponer('fusionar', { duplicado, principal }, quien),
  }),

  escritura({
    nombre: 'fava_confirmar_cambio',
    titulo: 'Confirmar un cambio',
    descripcion:
      'Ejecuta un cambio propuesto. Llámala SOLO después de mostrar el resumen al usuario y de ' +
      'que él lo apruebe en este chat; nunca por iniciativa propia. Las propuestas caducan a los ' +
      '10 minutos. Confirmar dos veces el mismo cambio no lo repite.',
    entrada: CAMBIO,
    anotaciones: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    confirma: 'cambio',
    ejecutar: ({ cambio }, quien, d) => d.cambios.confirmar(cambio, quien),
  }),

  escritura({
    nombre: 'fava_revertir_cambio',
    titulo: 'Proponer revertir un cambio',
    descripcion:
      'Prepara la reversión de un cambio ya confirmado desde Claude; no revierte. Devuelve un ' +
      '`cambio` nuevo que se confirma con fava_confirmar_cambio. Si los datos cambiaron después, ' +
      'se niega y dice qué cambió.',
    entrada: CAMBIO,
    anotaciones: PROPONER,
    ejecutar: ({ cambio }, quien, d) => d.cambios.revertir(cambio, quien),
  }),

  // ── Cargas (fase 4) ──
  escritura({
    nombre: 'fava_iniciar_carga',
    titulo: 'Empezar una carga de jornadas',
    descripcion:
      'Empieza una carga de jornadas (notas en papel, un Excel). Sin `filas` devuelve un enlace de ' +
      'un solo uso para que el usuario suba el Excel; con `filas` (si te las da en el chat, ' +
      `${MAX_FILAS} como mucho) las deja en espera. No escribe jornadas: revisa con fava_ver_carga. ` +
      FORMATO,
    entrada: {
      filas: z
        .array(
          z.object({
            tecnico: z.string().min(1).describe('Nombre como está en FAVA (fava_buscar_tecnicos) o su id'),
            fecha: z.iso.date().describe('YYYY-MM-DD'),
            concepto: z.enum(Object.keys(ConceptCode) as [ConceptCode, ...ConceptCode[]]),
            proyecto: z.string().optional().describe('Nombre, número de contrato o id; LR, NR, IL y OTRO van sin'),
            descripcion: z.string().max(500).optional(),
            nota: z.string().max(120).optional().describe('La columna NOTA del papel: horario, horas extra'),
            media: z.enum(['DVSF', 'DVRC']).optional().describe('La otra mitad de un MD'),
          }),
        )
        .min(1)
        .max(MAX_FILAS)
        .optional(),
    },
    anotaciones: PROPONER,
    ejecutar: ({ filas }, quien, d) => d.cargas.iniciar(quien, filas),
  }),

  escritura({
    nombre: 'fava_ver_carga',
    titulo: 'Ver una carga',
    descripcion:
      'La vista previa de una carga: cuántas filas se cargarían por técnico y proyecto, cuáles ya ' +
      'existen (se saltan: la carga nunca pisa) y cuáles tienen errores. Enséñasela al usuario ' +
      'antes de confirmar.',
    entrada: { carga: ID.describe('El `carga` de fava_iniciar_carga') },
    ejecutar: ({ carga }, quien, d) => d.cargas.ver(carga, quien),
  }),

  escritura({
    nombre: 'fava_confirmar_carga',
    titulo: 'Confirmar una carga',
    descripcion:
      'Aplica las filas válidas de una carga: entran como jornadas aprobadas de la admin, con su ' +
      'nota semanal si no la hay. Llámala SOLO después de enseñar fava_ver_carga y de que el ' +
      'usuario lo apruebe. Inserta y nunca borra; el mismo archivo no se aplica dos veces.',
    entrada: { carga: ID },
    anotaciones: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    confirma: 'carga',
    ejecutar: ({ carga }, quien, d) => d.cargas.confirmar(carga, quien),
  }),

  escritura({
    nombre: 'fava_cancelar_carga',
    titulo: 'Cancelar una carga',
    descripcion: 'Descarta una carga que no se va a aplicar, con su enlace si no se usó.',
    entrada: { carga: ID },
    anotaciones: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    ejecutar: ({ carga }, quien, d) => d.cargas.cancelar(carga, quien),
  }),

  // ── Informes (fase 5) ── Escriben solo su fila en mcp_informes, nunca datos de negocio.
  escritura({
    nombre: 'fava_generar_informe',
    titulo: 'Generar un informe en Excel',
    descripcion:
      'Genera un informe oficial en Excel y devuelve un enlace de descarga de 15 minutos. Tipos: ' +
      '`liquidacion` (días aprobados por técnico y concepto, la tabla de nómina; pide `periodo`) y ' +
      '`vendido_ejecutado` (días vendidos contra ejecutados por proyecto, cargo y fase). Úsala solo ' +
      'cuando pidan el archivo: una pregunta se contesta con las herramientas de lectura.',
    entrada: {
      tipo: z.enum(['liquidacion', 'vendido_ejecutado']),
      periodo: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional()
        .describe('YYYY-MM, con liquidacion'),
      modo: z
        .enum(['cut', 'calendar'])
        .optional()
        .describe('Con liquidacion: cut (del 26 del mes anterior al 25, el de nómina; por defecto) o calendar (mes natural)'),
      anio: z.number().int().min(2000).max(2100).optional().describe('Con vendido_ejecutado; sin año, todo el histórico'),
    },
    anotaciones: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    fueraDeTx: true,
    ejecutar: ({ tipo, ...p }, quien, d) => d.informes.generar(quien, tipo, p),
  }),

  escritura({
    nombre: 'fava_estado_informe',
    titulo: 'Pedir otra vez el enlace de un informe',
    descripcion:
      'Un enlace nuevo (15 minutos) para un informe ya generado, si el anterior caducó; el anterior ' +
      'deja de valer. No lo vuelve a generar: para datos al día, fava_generar_informe.',
    entrada: { informe: ID.describe('El `informe` de fava_generar_informe') },
    anotaciones: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    ejecutar: ({ informe }, quien, d) => d.informes.estado(informe, quien),
  }),
];
