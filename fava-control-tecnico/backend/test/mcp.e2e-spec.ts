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
import { createTestApp, crearUsuario } from './helpers/app';
import { TEC_A, TEC_B, disconnectAll, ownerClient, truncateAll } from './helpers/db';
import { crearTecnico } from './helpers/fixtures';

const TOKEN = 'token-fijo-de-desarrollo-de-mas-de-32-caracteres';
const EMAIL = 'andrea.mcp@fava.local';

async function crearAppEncendida(): Promise<INestApplication> {
  jest.resetModules();
  Object.assign(process.env, { MCP_ENABLED: 'true', MCP_DEV_TOKEN: TOKEN, MCP_DEV_EMAIL: EMAIL });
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

const texto = (r: Awaited<ReturnType<Client['callTool']>>) =>
  JSON.parse((r.content as { text: string }[])[0].text) as { id: string; fullName: string }[];

describe('MCP fase 1 (e2e)', () => {
  let apagada: INestApplication;
  let encendida: INestApplication;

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

  it('el cliente del SDK conecta, lista la herramienta y busca sin tildes', async () => {
    await crearTecnico({ fullName: 'José López', isActive: false });
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url(encendida)), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['fava_buscar_tecnicos']);

      const porNombre = await client.callTool({
        name: 'fava_buscar_tecnicos',
        arguments: { nombre: 'LOPEZ' },
      });
      expect(texto(porNombre)).toEqual([
        { id: expect.any(String), fullName: 'José López', roleTypeName: expect.any(String), isActive: false },
      ]);

      const activos = await client.callTool({ name: 'fava_buscar_tecnicos', arguments: { activo: true } });
      expect(texto(activos).map((t) => t.id).sort()).toEqual([TEC_A, TEC_B].sort());
    } finally {
      await client.close();
    }
  });

  it('token equivocado o ausente: 401', async () => {
    expect((await pedir(encendida, 'otro-token-cualquiera')).status).toBe(401);
    expect((await pedir(encendida)).status).toBe(401);
  });

  it('el usuario del token sin A ni S: 403; desactivado: 401', async () => {
    await ownerClient.user.update({ where: { email: EMAIL }, data: { roles: ['T'] } });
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
});
