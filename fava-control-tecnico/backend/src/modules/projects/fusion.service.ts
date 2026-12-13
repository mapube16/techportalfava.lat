import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { plano } from '../../common/texto';
import { aTexto, lunesDe } from '../daily-entries/fecha';

/** Lo que se movera de un proyecto a otro, y lo que lo impide. */
export interface PlanFusion {
  duplicado: { id: string; name: string; isActive: boolean };
  principal: { id: string; name: string; isActive: boolean };
  jornadas: string[];
  notas: string[];
  ordenes: string[];
  /** Por que no se puede: cada choque en una frase. Vacio = se puede. */
  choques: string[];
}

/** Lo que se movio: lo que hace falta para deshacerlo. */
export type Movidas = Pick<PlanFusion, 'jornadas' | 'notas' | 'ordenes'>;

/** Palabras que no distinguen a una empresa de otra: «Lucchetti Chile S.A.» = «LUCCHETTI CHILE SA». */
const SOCIETARIAS = new Set(['sa', 's', 'a', 'sas', 'sac', 'srl', 'spa', 'ltda', 'ltd', 'inc', 'llc', 'cia', 'y', 'de', 'cv']);
const clave = (s: string | null) =>
  plano(s ?? '')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !SOCIETARIAS.has(w))
    .join(' ');

/**
 * Fusion de un proyecto duplicado en su principal, con el modelo de la de Lucchetti del
 * 9-oct-2026 (15 dias y 3 notas pasaron al principal, que quedo como unico activo).
 *
 * Mueve jornadas, notas y ordenes (los dias vendidos van con su orden) y desactiva el
 * duplicado, sin borrarlo. Escribe en la transaccion de quien llama, y el rastro `merge`
 * guarda el id de cada fila movida: es lo que permite deshacerla.
 */
@Injectable()
export class FusionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Pares que parecen el mismo proyecto: mismo nombre sin forma societaria ni tildes, o
   * mismo cliente en el mismo pais. Son candidatos, no veredictos: un cliente puede tener
   * dos plantas. Con lo que tiene cada lado, para elegir cual queda.
   */
  async posiblesDuplicados() {
    const proyectos = await this.prisma.client.project.findMany({
      select: {
        id: true,
        name: true,
        clientName: true,
        country: true,
        isActive: true,
        _count: { select: { dailyEntries: true, weeklyNotes: true, orders: true } },
      },
      orderBy: { name: 'asc' },
    });
    const lado = ({ _count, ...p }: (typeof proyectos)[number]) => ({
      ...p,
      jornadas: _count.dailyEntries,
      notas: _count.weeklyNotes,
      ordenes: _count.orders,
    });
    // ponytail: todos contra todos, O(n²) sobre decenas de proyectos.
    const pares: { motivo: string; a: ReturnType<typeof lado>; b: ReturnType<typeof lado> }[] = [];
    for (let i = 0; i < proyectos.length; i++)
      for (let j = i + 1; j < proyectos.length; j++) {
        const [a, b] = [proyectos[i], proyectos[j]];
        const motivo =
          clave(a.name) && clave(a.name) === clave(b.name)
            ? 'mismo nombre'
            : clave(a.clientName) && clave(a.clientName) === clave(b.clientName) && a.country === b.country
              ? 'mismo cliente y país'
              : null;
        if (motivo) pares.push({ motivo, a: lado(a), b: lado(b) });
      }
    return pares;
  }

  /**
   * Que se moveria y que choca. Choca una semana (tecnico + lunes) que el principal ya
   * tiene en una nota: la nota es unica por tecnico, semana y proyecto, y una jornada
   * que llegara a esa semana heredaria el estado de una nota que no la incluye. Y choca
   * una commessa que el principal ya tiene: dentro de un proyecto es la misma maquina.
   */
  async plan(duplicadoId: string, principalId: string): Promise<PlanFusion> {
    if (duplicadoId === principalId) throw new BadRequestException('FUSION_MISMO_PROYECTO');
    const c = this.prisma.client;
    const proyecto = { id: true, name: true, isActive: true } as const;
    const [duplicado, principal] = await Promise.all([
      c.project.findUnique({ where: { id: duplicadoId }, select: proyecto }),
      c.project.findUnique({ where: { id: principalId }, select: proyecto }),
    ]);
    if (!duplicado || !principal) throw new NotFoundException('PROYECTO_NO_ENCONTRADO');

    const [jornadas, notas, ordenes] = await Promise.all([
      c.dailyEntry.findMany({
        where: { projectId: duplicadoId },
        select: { id: true, technicianId: true, date: true },
        orderBy: { id: 'asc' },
      }),
      c.weeklyNote.findMany({
        where: { projectId: duplicadoId },
        select: { id: true, technicianId: true, weekStart: true },
        orderBy: { id: 'asc' },
      }),
      c.order.findMany({ where: { projectId: duplicadoId }, select: { id: true, commessa: true }, orderBy: { id: 'asc' } }),
    ]);

    const semanas = new Set([
      ...jornadas.map((j) => `${j.technicianId}|${lunesDe(aTexto(j.date))}`),
      ...notas.map((n) => `${n.technicianId}|${aTexto(n.weekStart)}`),
    ]);
    const tecnicos = [...new Set([...semanas].map((s) => s.split('|')[0]))];
    const commessas = ordenes.map((o) => o.commessa).filter((x): x is string => !!x);
    const [notasPrincipal, ordenesPrincipal] = await Promise.all([
      tecnicos.length
        ? c.weeklyNote.findMany({
            where: { projectId: principalId, technicianId: { in: tecnicos } },
            select: { technicianId: true, weekStart: true, technician: { select: { fullName: true } } },
          })
        : [],
      commessas.length
        ? c.order.findMany({ where: { projectId: principalId, commessa: { in: commessas } }, select: { commessa: true, label: true } })
        : [],
    ]);
    const choques = [
      ...notasPrincipal
        .filter((n) => semanas.has(`${n.technicianId}|${aTexto(n.weekStart)}`))
        .map((n) => `${principal.name} ya tiene la nota de ${n.technician.fullName} de la semana del ${aTexto(n.weekStart)}`),
      ...ordenesPrincipal.map((o) => `${principal.name} ya tiene la commessa ${o.commessa} (${o.label})`),
    ];

    return {
      duplicado,
      principal,
      jornadas: jornadas.map((j) => j.id),
      notas: notas.map((n) => n.id),
      ordenes: ordenes.map((o) => o.id),
      choques,
    };
  }

  /** Ejecuta un plan sin choques. El plan se acaba de calcular en esta misma transaccion. */
  async fusionar(p: PlanFusion): Promise<Movidas> {
    if (p.choques.length) throw new ConflictException('FUSION_CON_CHOQUES');
    await this.mover(p, p.duplicado.id, p.principal.id);
    await this.prisma.client.project.update({ where: { id: p.duplicado.id }, data: { isActive: false } });
    await this.audit.registrar({
      entity: 'project',
      entityId: p.duplicado.id,
      action: 'merge',
      before: { isActive: p.duplicado.isActive },
      after: { isActive: false, fusionadoEn: p.principal.id, jornadas: p.jornadas, notas: p.notas, ordenes: p.ordenes },
    });
    return { jornadas: p.jornadas, notas: p.notas, ordenes: p.ordenes };
  }

  /**
   * La inversa: devuelve al duplicado lo que se movio y lo reactiva. Solo si todo sigue
   * en el principal; si algo se movio o se borro despues, se niega en vez de deshacer a
   * medias.
   */
  async deshacer(duplicadoId: string, principalId: string, m: Movidas, reactivar: boolean): Promise<void> {
    const c = this.prisma.client;
    const enPrincipal = { projectId: principalId };
    const [j, n, o] = await Promise.all([
      c.dailyEntry.count({ where: { id: { in: m.jornadas }, ...enPrincipal } }),
      c.weeklyNote.count({ where: { id: { in: m.notas }, ...enPrincipal } }),
      c.order.count({ where: { id: { in: m.ordenes }, ...enPrincipal } }),
    ]);
    if (j !== m.jornadas.length || n !== m.notas.length || o !== m.ordenes.length)
      throw new ConflictException('ESTADO_CAMBIO');
    await this.mover(m, principalId, duplicadoId);
    if (reactivar) await c.project.update({ where: { id: duplicadoId }, data: { isActive: true } });
    await this.audit.registrar({
      entity: 'project',
      entityId: duplicadoId,
      action: 'unmerge',
      before: { isActive: false, fusionadoEn: principalId },
      after: { isActive: reactivar, jornadas: m.jornadas, notas: m.notas, ordenes: m.ordenes },
    });
  }

  private async mover(m: Movidas, de: string, a: string) {
    const c = this.prisma.client;
    await c.dailyEntry.updateMany({ where: { id: { in: m.jornadas }, projectId: de }, data: { projectId: a } });
    await c.weeklyNote.updateMany({ where: { id: { in: m.notas }, projectId: de }, data: { projectId: a } });
    await c.order.updateMany({ where: { id: { in: m.ordenes }, projectId: de }, data: { projectId: a } });
  }
}
