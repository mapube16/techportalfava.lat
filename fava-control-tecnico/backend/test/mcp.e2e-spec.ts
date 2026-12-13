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
import ExcelJS from 'exceljs';
import type { Role } from '../src/generated/prisma/enums';
import { createTestApp, crearUsuario } from './helpers/app';
import { CUR_TEST, MAQ_TEST, ROL_TEST, TEC_A, TEC_B, appClient, disconnectAll, ownerClient, truncateAll } from './helpers/db';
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
    MCP_USUARIOS: EMAIL,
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
      const comunes = [
        'fava_buscar_proyectos',
        'fava_buscar_tecnicos',
        'fava_cancelar_carga',
        'fava_confirmar_cambio',
        'fava_confirmar_carga',
        'fava_consultar_jornadas',
        'fava_consultar_notas',
        'fava_estado_informe',
        'fava_generar_informe',
        'fava_iniciar_carga',
        'fava_posibles_duplicados',
        'fava_proponer_aprobar_nota',
        'fava_proponer_correccion_orden',
        'fava_proponer_devolver_nota',
        'fava_proponer_fusion',
        'fava_resumen_valores',
        'fava_revertir_cambio',
        'fava_ver_carga',
        'fava_ver_proyecto',
      ];
      expect(await nombres()).toEqual(comunes);

      await comoRoles(['S']);
      expect(await nombres()).toEqual([...comunes, 'fava_historial_cambios'].sort());
    });

    it('solo confirmar dice que destruye; las propuestas no son de solo lectura', async () => {
      const anot = await conCliente(async (_l, c) =>
        Object.fromEntries((await c.listTools()).tools.map((t) => [t.name, t.annotations])),
      );
      expect(anot.fava_ver_proyecto).toMatchObject({ readOnlyHint: true });
      expect(anot.fava_proponer_fusion).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      expect(anot.fava_confirmar_cambio).toMatchObject({ readOnlyHint: false, destructiveHint: true });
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

  describe('escrituras (fase 3)', () => {
    const SEMANA = '2026-09-07';
    /** Una jornada en el estado que diga su nota: las dos van juntas (BIT-05). */
    const jornada = (projectId: string, fecha: string, status = 'submitted', technicianId = TEC_A) =>
      ownerClient.dailyEntry.create({
        data: { technicianId, projectId, date: dia(fecha), status, conceptCode: 'DC', roleTypeId: ROL_TEST, machineModelId: MAQ_TEST },
      });
    const nota = (projectId: string, d: Partial<{ status: string; firmada: boolean; semana: string; technicianId: string }> = {}) =>
      ownerClient.weeklyNote.create({
        data: {
          technicianId: d.technicianId ?? TEC_A,
          projectId,
          weekStart: dia(d.semana ?? SEMANA),
          status: d.status ?? 'submitted',
          signedContentHash: d.firmada === false ? null : 'firma-de-prueba',
        },
      });
    const error = (r: Resultado) => (r.isError ? textoDe(r) : `NO ES ERROR: ${textoDe(r)}`);
    const rastro = (entityId: string) =>
      ownerClient.auditLog.findMany({ where: { entityId }, orderBy: { createdAt: 'asc' } });

    it('aprobar: proponer no toca nada; confirmar aprueba, deja rastro via mcp y no se repite', async () => {
      const p = await crearProyecto();
      const n = await nota(p.id);
      const j = await jornada(p.id, '2026-09-08');

      await conCliente(async (llamar) => {
        const prop = json(await llamar('fava_proponer_aprobar_nota', { nota: n.id }));
        expect(prop.resumen).toContain('pasa de enviada a aprobada y sus 1 jornadas');
        expect((await ownerClient.weeklyNote.findUniqueOrThrow({ where: { id: n.id } })).status).toBe('submitted');
        expect(await rastro(n.id)).toHaveLength(0);

        const hecho = json(await llamar('fava_confirmar_cambio', { cambio: prop.cambio }));
        expect(hecho).toMatchObject({ hecho: true, resultado: { status: 'approved' } });
        expect((await ownerClient.dailyEntry.findUniqueOrThrow({ where: { id: j.id } })).status).toBe('approved');
        const filas = await rastro(n.id);
        expect(filas).toHaveLength(1);
        expect(filas[0]).toMatchObject({ action: 'approve', via: 'mcp', changeId: prop.cambio, actorName: 'Andrea MCP' });

        // Reintentar (la red se corto, el modelo vuelve a llamar): mismo resultado, una sola ejecucion.
        const otra = json(await llamar('fava_confirmar_cambio', { cambio: prop.cambio }));
        expect(otra).toMatchObject({ hecho: true, repetido: true, resultado: { status: 'approved' } });
        expect(await rastro(n.id)).toHaveLength(1);
      });
    });

    it('sin firma no se propone, y la devolucion no tiene vuelta atras desde Claude', async () => {
      const p = await crearProyecto();
      const sinFirma = await nota(p.id, { firmada: false });
      const otra = await nota(p.id, { semana: '2026-09-14' });
      await conCliente(async (llamar) => {
        expect(error(await llamar('fava_proponer_aprobar_nota', { nota: sinFirma.id }))).toMatch(/^NOTA_SIN_FIRMA/);
        expect(await ownerClient.mcpCambio.count()).toBe(0);

        const prop = json(await llamar('fava_proponer_devolver_nota', { nota: otra.id, comentario: 'Falta el martes' }));
        json(await llamar('fava_confirmar_cambio', { cambio: prop.cambio }));
        const devuelta = await ownerClient.weeklyNote.findUniqueOrThrow({ where: { id: otra.id } });
        expect([devuelta.status, devuelta.returnComment]).toEqual(['returned', 'Falta el martes']);
        expect(error(await llamar('fava_revertir_cambio', { cambio: prop.cambio }))).toMatch(/^CAMBIO_NO_REVERSIBLE/);
      });
    });

    it('propuesta ajena, caducada o con la nota movida: rechazada y sin escribir', async () => {
      const p = await crearProyecto();
      const n = await nota(p.id);
      const otro = await crearUsuario({ email: 'otro.admin@fava.local', displayName: 'Otro', roles: ['A'] });
      const ajena = await ownerClient.mcpCambio.create({
        data: {
          id: '55555555-5555-4555-8555-555555555555',
          userId: otro.id,
          operacion: 'aprobar_nota',
          args: { nota: n.id },
          antes: { status: 'submitted', updatedAt: n.updatedAt.toISOString() },
          resumen: 'x',
          expiresAt: new Date(Date.now() + 600_000),
        },
      });

      await conCliente(async (llamar) => {
        expect(error(await llamar('fava_confirmar_cambio', { cambio: ajena.id }))).toMatch(/^CAMBIO_NO_ENCONTRADO/);

        const caduca = json(await llamar('fava_proponer_aprobar_nota', { nota: n.id }));
        await ownerClient.mcpCambio.update({ where: { id: caduca.cambio }, data: { expiresAt: new Date(Date.now() - 1000) } });
        expect(error(await llamar('fava_confirmar_cambio', { cambio: caduca.cambio }))).toMatch(/^CAMBIO_CADUCADO/);

        const movida = json(await llamar('fava_proponer_aprobar_nota', { nota: n.id }));
        await ownerClient.weeklyNote.update({ where: { id: n.id }, data: { returnComment: null } }); // mueve updated_at
        expect(error(await llamar('fava_confirmar_cambio', { cambio: movida.cambio }))).toMatch(/^NOTA_MODIFICADA/);
        // El fallo deshizo tambien la marca de usada: la propuesta sigue sin confirmar.
        expect((await ownerClient.mcpCambio.findUniqueOrThrow({ where: { id: movida.cambio } })).confirmedAt).toBeNull();
      });
      expect((await ownerClient.weeklyNote.findUniqueOrThrow({ where: { id: n.id } })).status).toBe('submitted');
      expect(await rastro(n.id)).toHaveLength(0);
    });

    it('corregir una orden y revertirla la deja como estaba; si alguien la toco despues, se niega', async () => {
      const p = await crearProyecto();
      const o = await crearOrden(p.id, { oaNumber: 'OA-1', contractValue: 0 });
      await conCliente(async (llamar) => {
        const prop = json(await llamar('fava_proponer_correccion_orden', { orden: o.id, oa: 'OA-2', valor: 105000 }));
        expect(prop.resumen).toContain('OA pasa de OA-1 a OA-2');
        expect(prop.resumen).toContain('valor pasa de 0 a 105000');
        json(await llamar('fava_confirmar_cambio', { cambio: prop.cambio }));
        let ahora = await ownerClient.order.findUniqueOrThrow({ where: { id: o.id } });
        expect([ahora.oaNumber, Number(ahora.contractValue)]).toEqual(['OA-2', 105000]);

        const vuelta = json(await llamar('fava_revertir_cambio', { cambio: prop.cambio }));
        expect(vuelta.resumen).toMatch(/^Revertir el cambio anterior/);
        json(await llamar('fava_confirmar_cambio', { cambio: vuelta.cambio }));
        ahora = await ownerClient.order.findUniqueOrThrow({ where: { id: o.id } });
        expect([ahora.oaNumber, Number(ahora.contractValue)]).toEqual(['OA-1', 0]);
        expect((await rastro(o.id)).map((r) => [r.action, r.via])).toEqual([['update', 'mcp'], ['update', 'mcp']]);

        // Otro cambio, y alguien edita la OA por la pantalla: revertir pisaria su arreglo.
        const otro = json(await llamar('fava_proponer_correccion_orden', { orden: o.id, oa: 'OA-3' }));
        json(await llamar('fava_confirmar_cambio', { cambio: otro.cambio }));
        await ownerClient.order.update({ where: { id: o.id }, data: { oaNumber: 'OA-9' } });
        expect(error(await llamar('fava_revertir_cambio', { cambio: otro.cambio }))).toMatch(/^ESTADO_CAMBIO.*OA: ahora OA-9/);
      });
    });

    it('S sin A no cambia precios: se rechaza, no se descarta en silencio', async () => {
      await comoRoles(['S']);
      const p = await crearProyecto();
      const o = await crearOrden(p.id, { contractValue: 10 });
      await conCliente(async (llamar) => {
        expect(error(await llamar('fava_proponer_correccion_orden', { orden: o.id, valor: 20 }))).toMatch(/^PRECIO_SOLO_ROL_A/);
        // Lo demas si, y el resumen no lleva importe.
        const prop = json(await llamar('fava_proponer_correccion_orden', { orden: o.id, oa: 'OA-S' }));
        expect(prop.resumen).not.toMatch(/valor|10/);
      });
    });

    it('fusionar mueve todo al principal, desactiva el duplicado, y revertir lo devuelve', async () => {
      const principal = await crearProyecto({ name: 'Lucchetti Chile SA' });
      const dup = await crearProyecto({ name: 'LUCCHETTI CHILE S.A.' });
      const n = await nota(dup.id, { status: 'approved' });
      const j1 = await jornada(dup.id, '2026-09-08', 'approved');
      const j2 = await jornada(dup.id, '2026-09-09', 'approved');
      const o = await crearOrden(dup.id);
      await ownerClient.orderSoldDays.create({ data: { orderId: o.id, roleTypeId: ROL_TEST, phase: 'MONTAJE', ordinal: 0, soldDays: 5 } });

      await conCliente(async (llamar) => {
        const pares = json(await llamar('fava_posibles_duplicados', {}));
        expect(pares.filas).toEqual([
          expect.objectContaining({ motivo: 'mismo nombre', a: expect.objectContaining({ id: dup.id, jornadas: 2 }) }),
        ]);

        const prop = json(await llamar('fava_proponer_fusion', { duplicado: dup.id, principal: principal.id }));
        expect(prop.resumen).toContain('pasan 2 jornadas, 1 notas y 1 órdenes');
        json(await llamar('fava_confirmar_cambio', { cambio: prop.cambio }));

        const en = (m: { projectId: string | null }[]) => m.map((x) => x.projectId);
        expect(en(await ownerClient.dailyEntry.findMany({ where: { id: { in: [j1.id, j2.id] } } }))).toEqual([principal.id, principal.id]);
        expect((await ownerClient.weeklyNote.findUniqueOrThrow({ where: { id: n.id } })).projectId).toBe(principal.id);
        expect((await ownerClient.order.findUniqueOrThrow({ where: { id: o.id } })).projectId).toBe(principal.id);
        expect((await ownerClient.project.findUniqueOrThrow({ where: { id: dup.id } })).isActive).toBe(false);
        expect((await rastro(dup.id))[0]).toMatchObject({ action: 'merge', via: 'mcp', changeId: prop.cambio });

        const vuelta = json(await llamar('fava_revertir_cambio', { cambio: prop.cambio }));
        json(await llamar('fava_confirmar_cambio', { cambio: vuelta.cambio }));
        expect(en(await ownerClient.dailyEntry.findMany({ where: { id: { in: [j1.id, j2.id] } } }))).toEqual([dup.id, dup.id]);
        expect((await ownerClient.order.findUniqueOrThrow({ where: { id: o.id } })).projectId).toBe(dup.id);
        expect((await ownerClient.project.findUniqueOrThrow({ where: { id: dup.id } })).isActive).toBe(true);
        expect((await rastro(dup.id)).map((r) => r.action)).toEqual(['merge', 'unmerge']);
      });
    });

    it('fusion con choques: los lista y no propone', async () => {
      const principal = await crearProyecto();
      const dup = await crearProyecto();
      await nota(principal.id);
      await jornada(dup.id, '2026-09-10');
      await conCliente(async (llamar) => {
        const r = error(await llamar('fava_proponer_fusion', { duplicado: dup.id, principal: principal.id }));
        expect(r).toMatch(/^FUSION_CON_CHOQUES.*ya tiene la nota de Tecnico A de la semana del 2026-09-07/);
      });
      expect(await ownerClient.mcpCambio.count()).toBe(0);
    });

    it('todo o nada: un fallo a mitad de la fusion deja la base como estaba y sin rastro', async () => {
      const principal = await crearProyecto();
      const dup = await crearProyecto();
      const j = await jornada(dup.id, '2026-09-08', 'approved');
      const n = await nota(dup.id, { status: 'approved' });
      // Las jornadas se mueven antes que las notas: la nota revienta despues de mover la jornada.
      await ownerClient.$executeRawUnsafe(`
        CREATE FUNCTION falla_e2e() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'falla forzada'; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER falla_e2e BEFORE UPDATE OF project_id ON weekly_notes FOR EACH ROW EXECUTE FUNCTION falla_e2e();`);
      try {
        await conCliente(async (llamar) => {
          const prop = json(await llamar('fava_proponer_fusion', { duplicado: dup.id, principal: principal.id }));
          expect(error(await llamar('fava_confirmar_cambio', { cambio: prop.cambio }))).toBe('ERROR_INTERNO');
          expect((await ownerClient.mcpCambio.findUniqueOrThrow({ where: { id: prop.cambio } })).confirmedAt).toBeNull();
        });
      } finally {
        await ownerClient.$executeRawUnsafe('DROP TRIGGER falla_e2e ON weekly_notes; DROP FUNCTION falla_e2e();');
      }
      expect((await ownerClient.dailyEntry.findUniqueOrThrow({ where: { id: j.id } })).projectId).toBe(dup.id);
      expect((await ownerClient.weeklyNote.findUniqueOrThrow({ where: { id: n.id } })).projectId).toBe(dup.id);
      expect((await ownerClient.project.findUniqueOrThrow({ where: { id: dup.id } })).isActive).toBe(true);
      expect(await ownerClient.auditLog.count()).toBe(0);
    });

    it('mas de 500 filas no se proponen: eso es una carga', async () => {
      const principal = await crearProyecto();
      const dup = await crearProyecto();
      await ownerClient.dailyEntry.createMany({
        data: Array.from({ length: 501 }, (_, i) => ({
          technicianId: TEC_A,
          projectId: dup.id,
          date: new Date(Date.UTC(2024, 0, 1) + i * 86_400_000),
          status: 'approved',
          conceptCode: 'DC',
          roleTypeId: ROL_TEST,
          machineModelId: MAQ_TEST,
        })),
      });
      await conCliente(async (llamar) => {
        expect(error(await llamar('fava_proponer_fusion', { duplicado: dup.id, principal: principal.id }))).toMatch(
          /^CAMBIO_DEMASIADO_GRANDE/,
        );
      });
    });
  });

  describe('cargas (fase 4)', () => {
    const base = () => url(encendida).replace(/\/mcp$/, '');
    const fila = (fecha: string, mas: Record<string, string> = {}) => ({ tecnico: 'Tecnico A', fecha, concepto: 'DC', ...mas });
    const error = (r: Resultado) => (r.isError ? textoDe(r) : `NO ES ERROR: ${textoDe(r)}`);

    it('por el chat: la vista previa no escribe; confirmar inserta lo valido, salta lo que ya existe y no se repite', async () => {
      const p = await crearProyecto({ name: 'Kalkoul Prueba' });
      await crearJornadaAprobada({ technicianId: TEC_A, projectId: p.id, date: dia('2026-09-01') });
      const filas = [
        fila('2026-09-01', { proyecto: p.name }), // ya existe
        fila('2026-09-02', { proyecto: p.name, nota: 'Ore extra 1' }),
        fila('2026-09-03', { proyecto: p.contractNumber }), // por contrato
        fila('2026-09-03', { proyecto: p.name }), // repite el dia de la anterior
        fila('2026-09-04', { proyecto: 'No Existe SA' }),
        fila('2026-09-05', { tecnico: 'Nadie' , proyecto: p.name }),
        fila('2026-09-06'), // DC sin proyecto
      ];
      await conCliente(async (llamar) => {
        const { carga } = json(await llamar('fava_iniciar_carga', { filas }));
        const vista = json(await llamar('fava_ver_carga', { carga }));
        expect(vista.totales).toEqual({ filas: 7, validas: 2, yaExisten: 1, conError: 4 });
        expect(vista.seCargarian).toEqual([
          { tecnico: 'Tecnico A', proyecto: 'Kalkoul Prueba', jornadas: 2, desde: '2026-09-02', hasta: '2026-09-03' },
        ]);
        expect(vista.problemas.map((x: { motivo: string }) => x.motivo)).toEqual([
          'ya existe una jornada ese día',
          'repite el día de la fila 3',
          'proyecto no encontrado: «No Existe SA»',
          'técnico no encontrado: «Nadie»',
          'el concepto DC necesita proyecto',
        ]);
        expect(await ownerClient.dailyEntry.count()).toBe(1);

        const hecho = json(await llamar('fava_confirmar_carga', { carga }));
        expect(hecho.resultado).toEqual({ insertadas: 2, yaExistian: 1, conError: 4 });
        const nuevas = await ownerClient.dailyEntry.findMany({ where: { date: { in: [dia('2026-09-02'), dia('2026-09-03')] } } });
        expect(nuevas.map((j) => [j.status, j.projectId])).toEqual([['approved', p.id], ['approved', p.id]]);
        expect(nuevas.find((j) => j.dayNote)?.dayNote).toBe('Ore extra 1');
        // La nota semanal de esa semana, aprobada, como cuando carga la admin desde la pantalla.
        expect(await ownerClient.weeklyNote.findMany({ where: { projectId: p.id }, select: { status: true } })).toEqual([
          { status: 'approved' },
        ]);
        expect(await ownerClient.auditLog.findFirst({ where: { entity: 'carga' } })).toMatchObject({
          entityId: carga,
          action: 'create',
          via: 'mcp',
          changeId: carga,
        });

        expect(json(await llamar('fava_confirmar_carga', { carga }))).toMatchObject({ repetido: true });
        expect(await ownerClient.dailyEntry.count()).toBe(3);

        // Las mismas filas otra vez: el mismo «archivo» no se aplica dos veces.
        const otra = json(await llamar('fava_iniciar_carga', { filas }));
        expect(error(await llamar('fava_confirmar_carga', { carga: otra.carga }))).toMatch(/^CARGA_REPETIDA/);
      });
    });

    it('por Excel: enlace de un solo uso, el archivo mal formado no lo gasta, y la carga es la del Excel', async () => {
      const p = await crearProyecto();
      const libro = new ExcelJS.Workbook();
      const hoja = libro.addWorksheet('Notas');
      hoja.addRow(['Técnico', 'Fecha', 'Concepto', 'Proyecto', 'Descripción', 'Nota']);
      hoja.addRow(['Tecnico A', new Date(Date.UTC(2026, 8, 7)), 'DC', p.name, 'Montaje', null]);
      hoja.addRow(['TECNICO A', '2026-09-08', 'dc', p.name, null, 'Ore extra']);
      const xlsx = Buffer.from(await libro.xlsx.writeBuffer());
      const subir = (ruta: string, bytes: Buffer, nombre = 'notas.xlsx') => {
        const fd = new FormData();
        fd.append('archivo', new Blob([new Uint8Array(bytes)]), nombre);
        return fetch(`${base()}${ruta}`, { method: 'POST', body: fd });
      };

      await conCliente(async (llamar) => {
        const inicio = json(await llamar('fava_iniciar_carga', {}));
        const ruta = new URL(inicio.enlace).pathname;
        expect(ruta).toMatch(/^\/cargas\/[A-Za-z0-9_-]{43}$/);
        expect((await fetch(`${base()}${ruta}`)).status).toBe(200);
        expect(json(await llamar('fava_ver_carga', { carga: inicio.carga }))).toMatchObject({ estado: 'esperando' });

        const malo = await subir(ruta, Buffer.from('esto no es un excel'), 'notas.txt');
        expect([malo.status, await malo.text()]).toEqual([400, expect.stringContaining('No es un Excel')]);

        const bueno = await subir(ruta, xlsx);
        expect([bueno.status, await bueno.text()]).toEqual([200, expect.stringContaining('Recibido: 2 filas')]);
        expect((await subir(ruta, xlsx)).status).toBe(400); // ya se uso
        expect((await fetch(`${base()}${ruta}`)).status).toBe(400);

        const vista = json(await llamar('fava_ver_carga', { carga: inicio.carga }));
        expect(vista).toMatchObject({ archivo: 'notas.xlsx', totales: { filas: 2, validas: 2, yaExisten: 0, conError: 0 } });
        json(await llamar('fava_confirmar_carga', { carga: inicio.carga }));
        expect(await ownerClient.dailyEntry.count({ where: { projectId: p.id, status: 'approved' } })).toBe(2);
      });
    });

    it('enlace caducado, carga ajena o cancelada: nada se recibe ni se aplica', async () => {
      const otro = await crearUsuario({ email: 'otro.cargas@fava.local', displayName: 'Otro', roles: ['A'] });
      const ajena = await ownerClient.mcpCarga.create({
        data: { id: '66666666-6666-4666-8666-666666666666', userId: otro.id, tipo: 'jornadas', estado: 'lista' },
      });
      await conCliente(async (llamar) => {
        expect(error(await llamar('fava_ver_carga', { carga: ajena.id }))).toMatch(/^CARGA_NO_ENCONTRADA/);
        expect(error(await llamar('fava_confirmar_carga', { carga: ajena.id }))).toMatch(/^CARGA_NO_ENCONTRADA/);

        const inicio = json(await llamar('fava_iniciar_carga', {}));
        await ownerClient.mcpCarga.update({ where: { id: inicio.carga }, data: { enlaceExpira: new Date(Date.now() - 1000) } });
        expect((await fetch(`${base()}${new URL(inicio.enlace).pathname}`)).status).toBe(400);

        const chat = json(await llamar('fava_iniciar_carga', { filas: [fila('2026-09-09')] }));
        json(await llamar('fava_cancelar_carga', { carga: chat.carga }));
        expect(error(await llamar('fava_confirmar_carga', { carga: chat.carga }))).toMatch(/^CARGA_CANCELADA/);
      });
      expect(await ownerClient.dailyEntry.count()).toBe(0);
    });
  });

  describe('informes (fase 5)', () => {
    const base = () => url(encendida).replace(/\/mcp$/, '');
    const bajar = (enlace: string) => fetch(`${base()}${new URL(enlace).pathname}`);
    const hoja = async (r: Response, n = 0) => {
      // Importado aqui y no arriba: tras el jest.resetModules() de crearAppEncendida, el
      // exceljs de arriba resuelve tarde un readable-stream de otro registro y load() revienta.
      const { default: Excel } = await import('exceljs');
      const wb = new Excel.Workbook();
      await wb.xlsx.load(Buffer.from(await r.arrayBuffer()) as never);
      return (wb.worksheets[n].getSheetValues() as unknown[][]).filter(Boolean).map((f) => f.slice(1));
    };

    it('liquidación: baja el Excel por el enlace, mismos datos dan la misma huella y datos nuevos otra', async () => {
      const p = await crearProyecto();
      await crearJornadaAprobada({ technicianId: TEC_A, projectId: p.id, date: dia('2026-09-01') });
      await conCliente(async (llamar) => {
        const a = json(await llamar('fava_generar_informe', { tipo: 'liquidacion', periodo: '2026-09' }));
        expect(a).toMatchObject({
          tipo: 'liquidacion',
          parametros: { periodo: '2026-09', modo: 'cut' },
          version: 1,
          archivo: 'liquidacion-2026-09.xlsx',
        });
        const r = await bajar(a.enlace);
        expect([r.status, r.headers.get('content-disposition'), r.headers.get('cache-control')]).toEqual([
          200,
          'attachment; filename="liquidacion-2026-09.xlsx"',
          'no-store',
        ]);
        const filas = await hoja(r);
        const cab = filas[0] as string[];
        const tecA = filas.find((f) => f[0] === 'Tecnico A')!;
        expect([tecA[cab.indexOf('DC')], tecA[cab.indexOf('Total')]]).toEqual([1, 1]);
        expect((await bajar(a.enlace)).status).toBe(200); // vale mientras viva

        const b = json(await llamar('fava_generar_informe', { tipo: 'liquidacion', periodo: '2026-09' }));
        expect([b.informe === a.informe, b.huella]).toEqual([false, a.huella]);
        await crearJornadaAprobada({ technicianId: TEC_A, projectId: p.id, date: dia('2026-09-02') });
        const c = json(await llamar('fava_generar_informe', { tipo: 'liquidacion', periodo: '2026-09' }));
        expect(c.huella).not.toBe(a.huella);

        const sin = await llamar('fava_generar_informe', { tipo: 'liquidacion' });
        expect([sin.isError, textoDe(sin)]).toEqual([true, expect.stringMatching(/^PERIODO_REQUERIDO/)]);
      });
    });

    it('vendido contra ejecutado: un proyecto por fila, solo lo aprobado, sin importes', async () => {
      const p = await crearProyecto({ name: 'Informe Prueba' });
      await crearJornadaAprobada({ technicianId: TEC_A, projectId: p.id, date: dia('2026-09-01') });
      await conCliente(async (llamar) => {
        const inf = json(await llamar('fava_generar_informe', { tipo: 'vendido_ejecutado', anio: 2026 }));
        expect(inf.archivo).toBe('vendido-ejecutado-2026.xlsx');
        const filas = await hoja(await bajar(inf.enlace));
        expect(filas[0]).toEqual(['Proyecto', 'Activo', 'Fase en curso', 'Vendido', 'Ejecutado', 'Delta']);
        expect(filas.find((f) => f[0] === 'Informe Prueba')).toEqual(['Informe Prueba', 'Sí', 'MONTAJE', 0, 1, -1]);
      });
    });

    it('el enlace: caduca, otro usuario no ve el informe y pedir otro anula el anterior', async () => {
      await conCliente(async (llamar) => {
        const a = json(await llamar('fava_generar_informe', { tipo: 'vendido_ejecutado' }));
        const b = json(await llamar('fava_estado_informe', { informe: a.informe }));
        expect([b.huella, b.enlace === a.enlace]).toEqual([a.huella, false]);
        expect([(await bajar(a.enlace)).status, (await bajar(b.enlace)).status]).toEqual([400, 200]);

        await ownerClient.mcpInforme.update({ where: { id: a.informe }, data: { enlaceExpira: new Date(Date.now() - 1000) } });
        const caducado = await bajar(b.enlace);
        expect([caducado.status, await caducado.text()]).toEqual([400, expect.stringContaining('caducó')]);

        const otro = await crearUsuario({ email: 'otro.informes@fava.local', displayName: 'Otro', roles: ['A'] });
        await ownerClient.mcpInforme.update({ where: { id: a.informe }, data: { userId: otro.id } });
        const ajeno = await llamar('fava_estado_informe', { informe: a.informe });
        expect(textoDe(ajeno)).toMatch(/^INFORME_NO_ENCONTRADO/);
      });
    });
  });
});
