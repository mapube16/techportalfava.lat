/**
 * MCP, fase 1: con el cliente oficial del SDK —el mismo protocolo que habla Claude
 * Code— contra la app escuchando en un puerto de verdad.
 *
 * Dos apps del mismo codigo, como en dev-auth: la de siempre, donde /mcp no existe, y
 * la encendida, que necesita un registro de modulos nuevo porque MCP_ENABLED se lee al
 * registrar el modulo y no al atender la peticion.
 */
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Role } from '../src/generated/prisma/enums';
import { createTestApp, crearUsuario } from './helpers/app';
import { CUR_TEST, TEC_A, TEC_B, appClient, disconnectAll, ownerClient, truncateAll } from './helpers/db';
import { crearJornadaAprobada, crearOrden, crearProyecto, crearTecnico } from './helpers/fixtures';

const TOKEN = 'token-fijo-de-desarrollo-de-mas-de-32-caracteres';
const EMAIL = 'andrea.mcp@fava.local';
const dia = (s: string) => new Date(`${s}T00:00:00Z`);

async function crearAppEncendida(): Promise<INestApplication> {
  jest.resetModules();
  // Desde la fase 2, encender el MCP exige tambien su OAuth: URL publica, secreto de los
  // tokens y el registro de Entra (aqui de mentira: estas pruebas van con el token fijo).
  Object.assign(process.env, {
    MCP_ENABLED: 'true',
    MCP_DEV_TOKEN: TOKEN,
    MCP_DEV_EMAIL: EMAIL,
    APP_BASE_URL: 'http://127.0.0.1',
    MCP_TOKEN_SECRET: 'secreto-de-los-tokens-del-mcp-de-prueba-0123456789',
    ENTRA_MCP_CLIENT_ID: 'e2e',
    ENTRA_MCP_CLIENT_SECRET: 'e2e',
  });
  const { Test } = await import('@nestjs/testing');
  const { AppModule } = await import('../src/app.module');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  return app;
}

const url = (app: INestApplication) =>
  `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/mcp`;

/** Una peticion cruda: el guard decide antes de que el protocolo mire el cuerpo. */
const pedir = (app: INestApplication, token?: string, method = 'POST') =>
  fetch(url(app), {
    method,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) : undefined,
  });

type Resultado = Awaited<ReturnType<Client['callTool']>>;
const textoDe = (r: Resultado) => (r.content as { text: string }[])[0].text;
const json = (r: Resultado) => JSON.parse(textoDe(r));

/** Como Andrea si no se cambia: el usuario del token, con los roles que tenga ahora. */
const comoRoles = (roles: Role[]) => ownerClient.user.update({ where: { email: EMAIL }, data: { roles } });

describe('MCP fase 1 (e2e)', () => {
  let apagada: INestApplication;
  let encendida: INestApplication;

  /** Conecta el cliente del SDK, ejecuta `fn` y cierra. */
  async function conCliente<T>(fn: (llamar: (n: string, a?: object) => Promise<Resultado>, c: Client) => Promise<T>) {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url(encendida)), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      }),
    );
    try {
      return await fn((name, args = {}) => client.callTool({ name, arguments: args as Record<string, unknown> }), client);
    } finally {
      await client.close();
    }
  }

  beforeAll(async () => {
    apagada = await createTestApp();
    await apagada.listen(0, '127.0.0.1');
    encendida = await crearAppEncendida();
  });

  afterAll(async () => {
    await encendida.close();
    await apagada.close();
    await disconnectAll();
  });

  beforeEach(async () => {
    await truncateAll();
    await crearUsuario({ email: EMAIL, displayName: 'Andrea MCP', roles: ['A'] });
  });

  describe('acceso', () => {
    it('token equivocado o ausente: 401', async () => {
      expect((await pedir(encendida, 'otro-token-cualquiera')).status).toBe(401);
      expect((await pedir(encendida)).status).toBe(401);
    });

    it('el usuario del token sin A ni S: 403; desactivado: 401', async () => {
      await comoRoles(['T']);
      expect((await pedir(encendida, TOKEN)).status).toBe(403);

      await ownerClient.user.update({ where: { email: EMAIL }, data: { isActive: false } });
      expect((await pedir(encendida, TOKEN)).status).toBe(401);
    });

    it('GET /mcp: 405, sin sesion no hay stream del servidor', async () => {
      expect((await pedir(encendida, TOKEN, 'GET')).status).toBe(405);
    });

    it('sin MCP_ENABLED la ruta no existe: 404', async () => {
      expect((await pedir(apagada, TOKEN)).status).toBe(404);
    });

    it('el catalogo es el de quien llama: el historial solo aparece con S, como el visor', async () => {
      const nombres = () => conCliente(async (_l, c) => (await c.listTools()).tools.map((t) => t.name).sort());
      const lecturas = [
        'fava_buscar_proyectos',
        'fava_buscar_tecnicos',
        'fava_consultar_jornadas',
        'fava_consultar_notas',
        'fava_resumen_valores',
        'fava_ver_proyecto',
      ];
      expect(await nombres()).toEqual(lecturas);

      await comoRoles(['S']);
      expect(await nombres()).toEqual([...lecturas, 'fava_historial_cambios'].sort());
    });

    it('las instrucciones dicen lo que el rol no ve, para que el modelo no lo niegue', async () => {
      const instrucciones = () => conCliente(async (_l, c) => c.getInstructions() ?? '');
      const IMPORTES = 'no tiene el rol A';
      const HISTORIAL = '«Historial de cambios», que es solo del rol S';

      const a = await instrucciones();
      expect(a).toContain('NR no remunerado');
      expect(a).toContain(HISTORIAL);
      expect(a).not.toContain(IMPORTES);

      await comoRoles(['S']);
      const s = await instrucciones();
      expect(s).toContain(IMPORTES);
      expect(s).not.toContain(HISTORIAL);

      await comoRoles(['A', 'S']);
      const as = await instrucciones();
      expect(as).not.toContain(IMPORTES);
      expect(as).not.toContain(HISTORIAL);
    });
  });

  describe('lecturas', () => {
    it('busca sin tildes y pagina con total y cursor', async () => {
      await crearTecnico({ fullName: 'José López', isActive: false });
      await conCliente(async (llamar) => {
        const porNombre = json(await llamar('fava_buscar_tecnicos', { nombre: 'LOPEZ' }));
        expect(porNombre).toEqual({
          total: 1,
          filas: [{ id: expect.any(String), fullName: 'José López', roleTypeName: expect.any(String), isActive: false }],
          siguiente: null,
        });

        const p1 = json(await llamar('fava_buscar_tecnicos', { limite: 2 }));
        expect([p1.total, p1.filas.length, p1.siguiente]).toEqual([3, 2, '2']);
        const p2 = json(await llamar('fava_buscar_tecnicos', { limite: 2, cursor: p1.siguiente }));
        expect([p2.filas.length, p2.siguiente]).toEqual([1, null]);
      });
    });

    it('las jornadas llegan con el contexto del usuario: sin el, RLS las esconde y saldrian cero', async () => {
      const p = await crearProyecto();
      for (const d of ['2026-09-01', '2026-09-02', '2026-09-03'])
        await crearJornadaAprobada({ technicianId: TEC_A, projectId: p.id, date: dia(d) });
      await crearJornadaAprobada({ technicianId: TEC_B, projectId: p.id, date: dia('2026-09-01') });

      // La misma conexion fava_app sin set_config: cero filas, sin error. Es lo que
      // devolveria una herramienta que se saltara conContexto.
      expect(await appClient.dailyEntry.count()).toBe(0);

      await conCliente(async (llamar) => {
        const sept = json(
          await llamar('fava_consultar_jornadas', { tecnico: TEC_A, desde: '2026-09-01', hasta: '2026-09-30' }),
        );
        expect(sept.total).toBe(3);
        expect(sept.filas.map((j: { date: string }) => j.date)).toEqual(['2026-09-01', '2026-09-02', '2026-09-03']);

        const otro = await crearProyecto();
        const deOtro = json(
          await llamar('fava_consultar_jornadas', {
            tecnico: TEC_A,
            desde: '2026-09-01',
            hasta: '2026-09-30',
            proyecto: otro.id,
          }),
        );
        expect(deOtro.total).toBe(0);
      });
    });

    it('notas por semana: cualquier dia de ella encuentra la del lunes', async () => {
      const p = await crearProyecto();
      await ownerClient.weeklyNote.create({
        data: { technicianId: TEC_A, projectId: p.id, weekStart: dia('2026-09-07'), status: 'submitted' },
      });
      await conCliente(async (llamar) => {
        const jueves = json(await llamar('fava_consultar_notas', { semana: '2026-09-10' }));
        expect(jueves.total).toBe(1);
        expect(jueves.filas[0]).toMatchObject({ technicianId: TEC_A, status: 'submitted', weekStart: '2026-09-07' });
        expect(json(await llamar('fava_consultar_notas', { semana: '2026-09-14' })).total).toBe(0);
      });
    });

    it('el precio solo viaja con A: S sin A recibe proyecto y ordenes sin importe', async () => {
      const p = await crearProyecto({ name: 'Molino Prueba' });
      await crearOrden(p.id, { contractValue: 1000, currencyCode: CUR_TEST });

      const ver = () =>
        conCliente(async (llamar) => ({
          detalle: json(await llamar('fava_ver_proyecto', { proyecto: p.id })),
          lista: json(await llamar('fava_buscar_proyectos', { nombre: 'molino' })),
        }));

      const conA = await ver();
      expect(conA.detalle.orders[0]).toMatchObject({ contractValue: 1000, currencyCode: CUR_TEST });
      expect(conA.lista.filas[0]).toMatchObject({ contractValue: 1000, currencyCode: CUR_TEST });

      await comoRoles(['S']);
      const sinA = await ver();
      expect(sinA.detalle.orders[0]).not.toHaveProperty('contractValue');
      expect(sinA.detalle.orders[0]).not.toHaveProperty('currencyCode');
      expect(sinA.lista.filas[0]).not.toHaveProperty('contractValue');
    });

    it('el historial de S sale sin el precio del antes y el despues', async () => {
      const p = await crearProyecto();
      const o = await crearOrden(p.id, { contractValue: 1000, currencyCode: CUR_TEST });
      const yo = await ownerClient.user.findUniqueOrThrow({ where: { email: EMAIL } });
      await ownerClient.auditLog.create({
        data: {
          actorId: yo.id,
          actorName: 'Andrea MCP',
          entity: 'order',
          entityId: o.id,
          action: 'update',
          before: { contractValue: 900, label: 'A' },
          after: { contractValue: 1000, label: 'B' },
        },
      });

      await comoRoles(['S']);
      await conCliente(async (llamar) => {
        const r = json(await llamar('fava_historial_cambios', { entidad: 'order', id: o.id }));
        expect(r.total).toBe(1);
        expect(r.filas[0].before).toEqual({ label: 'A' });
        expect(r.filas[0].after).toEqual({ label: 'B' });
      });
    });

    it('un error del servicio llega como codigo y que corregir, no como excepcion', async () => {
      await conCliente(async (llamar) => {
        const rango = await llamar('fava_consultar_jornadas', { tecnico: TEC_A, desde: '2026-09-30', hasta: '2026-09-01' });
        expect(rango.isError).toBe(true);
        expect(textoDe(rango)).toMatch(/^RANGO_INVALIDO: /);

        const nada = await llamar('fava_ver_proyecto', { proyecto: '99999999-9999-4999-8999-999999999999' });
        expect(nada.isError).toBe(true);
        expect(textoDe(nada)).toMatch(/^PROYECTO_NO_ENCONTRADO: /);
      });
    });
  });
});
