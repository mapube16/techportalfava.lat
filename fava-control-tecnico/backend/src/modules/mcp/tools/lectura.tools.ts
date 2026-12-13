import { z } from 'zod';
import { ENTIDADES } from '../../../common/audit/audit.service';
import { ESTADOS } from '../../../common/estados';
import { plano } from '../../../common/texto';
import { rastroVisible, vePrecios } from '../../projects/precios';
import { delta } from '../../projects/sold-days.service';
import type { Herramienta } from '../servidor';

/** Infiere los argumentos de cada herramienta a partir de su `entrada`. */
const lectura = <E extends z.ZodRawShape>(l: Herramienta<E>) => l;

const contiene = (valor: string | null, filtro?: string) =>
  !filtro || plano(valor ?? '').includes(plano(filtro));

const ID = z.uuid();
const FECHA = z.iso.date().describe('YYYY-MM-DD');

/**
 * Las herramientas de lectura. Solo dicen que piden y que servicio llaman; el contexto
 * RLS, la paginacion y los errores los pone `crearServidorMcp`. Los filtros de texto se
 * aplican en memoria sobre listas de decenas de filas.
 */
// `any` solo aqui, al juntarlas: cada una ya se comprobo contra su propia `entrada` en `lectura()`.
export const LECTURAS: Herramienta<any>[] = [
  lectura({
    nombre: 'fava_buscar_tecnicos',
    titulo: 'Buscar técnicos',
    descripcion:
      'Técnicos de FAVA con su id, cargo y si están activos. Úsala primero cuando te nombren ' +
      'a un técnico: las demás herramientas piden su id. No trae jornadas ni notas.',
    entrada: {
      nombre: z.string().optional().describe('Parte del nombre; no distingue tildes ni mayúsculas'),
      activo: z.boolean().optional().describe('Sin el filtro salen activos e inactivos'),
    },
    lista: true,
    ejecutar: async ({ nombre, activo }, _quien, d) =>
      (await d.tecnicos.listar())
        .filter((t) => contiene(t.fullName, nombre) && (activo === undefined || t.isActive === activo))
        .map(({ id, fullName, roleTypeName, isActive }) => ({ id, fullName, roleTypeName, isActive })),
  }),

  lectura({
    nombre: 'fava_buscar_proyectos',
    titulo: 'Buscar proyectos',
    descripcion:
      'Proyectos con su id, cliente, país y máquinas. Úsala para encontrar el id de un proyecto ' +
      'por nombre, cliente o país. Para sus órdenes y lo vendido contra lo ejecutado usa ' +
      'fava_ver_proyecto.',
    entrada: {
      nombre: z.string().optional(),
      cliente: z.string().optional(),
      pais: z.string().optional(),
      activo: z.boolean().optional().describe('Sin el filtro salen activos y cerrados'),
    },
    lista: true,
    ejecutar: async (f, quien, d) =>
      (await d.proyectos.listar(vePrecios(quien))).filter(
        (p) =>
          contiene(p.name, f.nombre) &&
          contiene(p.clientName, f.cliente) &&
          contiene(p.country, f.pais) &&
          (f.activo === undefined || p.isActive === f.activo),
      ),
  }),

  lectura({
    nombre: 'fava_ver_proyecto',
    titulo: 'Ver un proyecto',
    descripcion:
      'Un proyecto con sus órdenes y, por orden, los días vendidos, ejecutados y el delta por ' +
      'cargo y fase; más las jornadas aprobadas que no tienen orden. Pide el id de ' +
      'fava_buscar_proyectos. Para comparar varios proyectos usa fava_resumen_valores.',
    entrada: { proyecto: ID.describe('id del proyecto') },
    ejecutar: ({ proyecto }, quien, d) => d.proyectos.detalle(proyecto, vePrecios(quien)),
  }),

  lectura({
    nombre: 'fava_consultar_jornadas',
    titulo: 'Consultar jornadas',
    descripcion:
      'Las jornadas de UN técnico entre dos fechas, 31 días como mucho: una fila por día con ' +
      'proyecto, orden, concepto, fase y estado. Úsala para contar o revisar días; el total ' +
      'de la respuesta es el número de días con jornada. Para totales por proyecto usa ' +
      'fava_resumen_valores.',
    entrada: {
      tecnico: ID.describe('id de fava_buscar_tecnicos'),
      desde: FECHA,
      hasta: FECHA,
      proyecto: ID.optional().describe('Solo las de este proyecto'),
    },
    lista: true,
    ejecutar: async ({ tecnico, desde, hasta, proyecto }, _quien, d) =>
      (await d.jornadas.semana(tecnico, desde, hasta)).entries.filter(
        (j) => !proyecto || j.projectId === proyecto,
      ),
  }),

  lectura({
    nombre: 'fava_consultar_notas',
    titulo: 'Consultar notas semanales',
    descripcion:
      'Notas semanales (una por técnico, proyecto y semana) con su estado: draft, submitted, ' +
      'approved o returned. Úsala para ver qué falta por enviar o aprobar. Los días de una ' +
      'nota se ven con fava_consultar_jornadas.',
    entrada: {
      estado: z.enum(ESTADOS).optional(),
      tecnico: ID.optional(),
      semana: FECHA.optional().describe('Cualquier día de la semana'),
    },
    lista: true,
    tope: 200, // el `take` de WeeklyNotesService.listar
    ejecutar: ({ estado, tecnico, semana }, _quien, d) => d.notas.listar(estado, tecnico, semana),
  }),

  lectura({
    nombre: 'fava_resumen_valores',
    titulo: 'Vendido contra ejecutado',
    descripcion:
      'Por proyecto: días vendidos, ejecutados y delta (vendido menos ejecutado; negativo es ' +
      'pasarse), con el desglose por cargo y fase y por técnico. Úsala para comparar ' +
      'proyectos. El detalle por orden de un proyecto está en fava_ver_proyecto.',
    entrada: {
      anio: z.number().int().min(2000).max(2100).optional().describe('Sin año: todo el histórico'),
      proyecto: ID.optional(),
    },
    lista: true,
    ejecutar: async ({ anio, proyecto }, _quien, d) =>
      (await d.kpis.soldVsExecuted(anio ?? null))
        .filter((p) => !proyecto || p.id === proyecto)
        .map((p) => ({ ...p, delta: delta(p.sold, p.executed) })),
  }),

  lectura({
    nombre: 'fava_historial_cambios',
    titulo: 'Historial de cambios',
    descripcion:
      'El rastro de auditoría de una entidad: quién cambió qué y cuándo, con el antes y el ' +
      'después. Úsala cuando pregunten quién o cuándo se modificó algo concreto; pide el tipo ' +
      'de entidad y su id.',
    // Como el visor de la app (AuditController): solo S.
    roles: ['S'],
    entrada: { entidad: z.enum(ENTIDADES), id: ID },
    lista: true,
    tope: 500, // el techo de AuditService.listar
    ejecutar: async ({ entidad, id }, quien, d) =>
      rastroVisible(await d.auditoria.listar({ entity: entidad, entityId: id, take: 500 }), quien),
  }),

  lectura({
    nombre: 'fava_posibles_duplicados',
    titulo: 'Posibles proyectos duplicados',
    descripcion:
      'Pares de proyectos que parecen el mismo: mismo nombre sin la forma societaria, o mismo ' +
      'cliente y país. Con jornadas, notas y órdenes de cada lado, para decidir cuál queda. Son ' +
      'candidatos, no veredictos: confírmalo con el usuario antes de proponer una fusión.',
    entrada: {},
    lista: true,
    ejecutar: (_args, _quien, d) => d.fusion.posiblesDuplicados(),
  }),
];
