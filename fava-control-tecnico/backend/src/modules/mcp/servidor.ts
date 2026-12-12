import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PrismaService, Quien } from '../../common/prisma/prisma.service';
import type { TechniciansService } from '../technicians/technicians.service';

/** Lo que las herramientas usan. Lo inyecta Nest una vez; cada servidor lo comparte. */
export interface Dependencias {
  prisma: PrismaService;
  tecnicos: TechniciansService;
}

/** Minusculas y sin tildes: «lopez» encuentra a «José López». */
const plano = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

/**
 * Fabrica: un McpServer nuevo por peticion, atado a quien llama. El SDK no sabe de
 * Nest ni de `req`, asi que cada herramienta cierra sobre `quien`. Lo caro (el pool,
 * los servicios) llega hecho y se comparte; lo que nace aqui es ligero y muere con la
 * respuesta.
 *
 * Cada herramienta es una unidad de trabajo: `leer` abre `conContexto` con el RLS de
 * `quien`, llama al servicio y cierra antes de responder.
 */
export function crearServidorMcp(quien: Quien, d: Dependencias): McpServer {
  const server = new McpServer({ name: 'fava-control-tecnico', version: '1.0.0' });
  const leer = async (fn: () => Promise<unknown>) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(await d.prisma.conContexto(quien, fn)) }],
  });

  server.registerTool(
    'fava_buscar_tecnicos',
    {
      title: 'Buscar tecnicos',
      description:
        'Tecnicos de FAVA con su id, rol y si estan activos. Sirve para pasar de un ' +
        'nombre al id que piden las demas herramientas.',
      inputSchema: {
        nombre: z.string().optional().describe('Parte del nombre; no distingue tildes ni mayusculas'),
        activo: z.boolean().optional().describe('Sin el filtro salen activos e inactivos'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ nombre, activo }) =>
      leer(async () =>
        // ponytail: filtro en memoria, son decenas; a un WHERE si llegan a miles.
        (await d.tecnicos.listar())
          .filter((t) => !nombre || plano(t.fullName).includes(plano(nombre)))
          .filter((t) => activo === undefined || t.isActive === activo)
          .map(({ id, fullName, roleTypeName, isActive }) => ({ id, fullName, roleTypeName, isActive })),
      ),
  );

  return server;
}
