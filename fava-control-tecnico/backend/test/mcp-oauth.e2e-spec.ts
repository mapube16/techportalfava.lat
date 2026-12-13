/**
 * MCP, fase 2: el OAuth propio, de punta a punta, con el cliente oficial del SDK
 * haciendo lo mismo que Claude Code: 401 con WWW-Authenticate → metadatos → registro
 * dinamico → /authorize con PKCE → login → codigo → token → /mcp.
 *
 * El login es el de desarrollo (DEV_AUTH_ENABLED=true), el mismo que tiene hoy la app
 * en produccion. El tramo con Entra queda para la prueba manual con el registro real.
 */
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { type OAuthClientProvider, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { SignJWT, decodeJwt } from 'jose';
import { crearUsuario } from './helpers/app';
import { disconnectAll, ownerClient, truncateAll } from './helpers/db';

const EMAIL = 'andrea.oauth@fava.local';
const PASSWORD = 'contraseña-de-prueba-larga';
const SECRETO = 'secreto-de-los-tokens-del-mcp-de-prueba-0123456789';
const CALLBACK = 'http://127.0.0.1:9/callback';

const puertoLibre = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => ok(port));
    });
  });

/** Lo que guarda un cliente OAuth (Claude Code lo guarda en disco; aqui, en memoria). */
class Cliente implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  guardados?: OAuthTokens;
  verifier = '';
  autorizar?: URL;
  constructor(private readonly redirect = CALLBACK) {}
  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata() {
    return {
      client_name: 'e2e',
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: OAuthClientInformationMixed) {
    this.info = i;
  }
  tokens() {
    return this.guardados;
  }
  saveTokens(t: OAuthTokens) {
    this.guardados = t;
  }
  redirectToAuthorization(u: URL) {
    this.autorizar = u;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

describe('MCP fase 2: OAuth propio (e2e)', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const puerto = await puertoLibre();
    base = `http://127.0.0.1:${puerto}`;
    // La primera consulta del cliente owner ANTES del reset: carga su motor (wasm) en el
    // registro de modulos original. Si se carga despues, comparte instancia con el de la
    // app y el $disconnect del final revienta («Rust value while it was borrowed»).
    await ownerClient.$queryRaw`SELECT 1`;
    jest.resetModules();
    Object.assign(process.env, {
      MCP_ENABLED: 'true',
      APP_BASE_URL: base,
      MCP_TOKEN_SECRET: SECRETO,
      DEV_AUTH_ENABLED: 'true',
      DEV_AUTH_PASSWORD: PASSWORD,
      MCP_USUARIOS: ` ${EMAIL.toUpperCase()} , otra.persona@fava.local`, // espacios y mayusculas no cuentan
    });
    delete process.env.MCP_DEV_TOKEN;
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(puerto, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
    await disconnectAll();
  });

  beforeEach(async () => {
    await truncateAll();
    await crearUsuario({ email: EMAIL, displayName: 'Andrea OAuth', roles: ['A'] });
  });

  /** El tramo humano: sigue /authorize hasta el formulario y lo envia. Devuelve a donde vuelve. */
  async function login(autorizar: URL, email = EMAIL, password = PASSWORD): Promise<URL> {
    const r = await fetch(autorizar, { redirect: 'manual' });
    expect(r.status).toBe(302);
    const formulario = new URL(r.headers.get('location')!);
    expect(formulario.pathname).toBe('/oauth/login');
    const l = formulario.searchParams.get('l')!;
    const enviado = await fetch(`${base}/oauth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ l, email, password }),
    });
    const html = await enviado.text();
    const destino = /url=([^"]+)"/.exec(html)?.[1];
    if (!destino) throw new Error(`login sin vuelta (${enviado.status}): ${html.slice(0, 200)}`);
    return new URL(destino.replace(/&#38;/g, '&'));
  }

  /** Lo que hace el cliente hasta que tiene que mandar a la persona a /authorize. */
  async function iniciar(c: Cliente): Promise<URL> {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await expect(
      client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: c })),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    return c.autorizar!;
  }

  /** Conecta como lo haria Claude Code: si hace falta, OAuth completo; luego tools/list. */
  async function conectar(c: Cliente): Promise<string[]> {
    const abrir = async () => {
      const client = new Client({ name: 'e2e', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: c });
      try {
        await client.connect(transport);
        return (await client.listTools()).tools.map((t) => t.name);
      } finally {
        await client.close();
      }
    };
    try {
      return await abrir();
    } catch (e) {
      if (!(e instanceof UnauthorizedError)) throw e;
      const vuelta = await login(c.autorizar!);
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: c });
      await transport.finishAuth(vuelta.searchParams.get('code')!);
      return abrir();
    }
  }

  const canjear = (c: Cliente, cuerpo: Record<string, string>) =>
    fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.info!.client_id, ...cuerpo }),
    });

  it('flujo completo con el cliente del SDK: registro, login, token y herramientas', async () => {
    const c = new Cliente();
    const herramientas = await conectar(c);
    expect(herramientas).toContain('fava_buscar_tecnicos');

    // El token es propio: audiencia = la URL del MCP, sujeto = el usuario.
    const claims = decodeJwt(c.guardados!.access_token);
    expect(claims.aud).toBe(`${base}/mcp`);
    const yo = await ownerClient.user.findUniqueOrThrow({ where: { email: EMAIL } });
    expect(claims.sub).toBe(yo.id);
    // Y del refresco solo queda el hash.
    const fila = await ownerClient.oauthRefreshToken.findFirstOrThrow();
    expect(fila.tokenHash).not.toBe(c.guardados!.refresh_token);
  });

  it('sin token: 401 con la URL de los metadatos, que dicen quien autoriza', async () => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
    const meta = /resource_metadata="([^"]+)"/.exec(r.headers.get('www-authenticate') ?? '')?.[1];
    expect(meta).toBe(`${base}/.well-known/oauth-protected-resource/mcp`);
    const recurso = await (await fetch(meta!)).json();
    expect(recurso.resource).toBe(`${base}/mcp`);
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(recurso.authorization_servers).toEqual([as.issuer]);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
  });

  it('el registro rechaza un redirect que no es de Claude ni loopback', async () => {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'malo', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe('invalid_client_metadata');
    expect(await ownerClient.oauthClient.count()).toBe(0);
  });

  it('contraseña mal escrita: 401 y el mismo login sirve al reintentar', async () => {
    const autorizar = await iniciar(new Cliente());
    const l = new URL((await fetch(autorizar, { redirect: 'manual' })).headers.get('location')!).searchParams.get('l')!;
    const enviar = (password: string) =>
      fetch(`${base}/oauth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ l, email: EMAIL, password }),
      });
    const mal = await enviar('otra-cosa-cualquiera');
    expect(mal.status).toBe(401);
    expect(await mal.text()).toContain('incorrectos');
    const bien = await enviar(PASSWORD);
    expect(bien.status).toBe(200);
    expect(await bien.text()).toContain('code=');
    // Y ya no se puede volver a usar.
    expect((await enviar(PASSWORD)).status).toBe(400);
  });

  it('un usuario sin A ni S vuelve al cliente con access_denied y sin codigo', async () => {
    await crearUsuario({ email: 'tecnico.oauth@fava.local', roles: ['T'] });
    const vuelta = await login(await iniciar(new Cliente()), 'tecnico.oauth@fava.local');
    expect(vuelta.searchParams.get('error')).toBe('access_denied');
    expect(vuelta.searchParams.get('code')).toBeNull();
    expect(await ownerClient.oauthCode.count()).toBe(0);
  });

  it('una cuenta A o S fuera de MCP_USUARIOS no entra, y quien sale de la lista pierde el acceso', async () => {
    await crearUsuario({ email: 'admin.sistema@fava.local', roles: ['T', 'A', 'S'] });
    const vuelta = await login(await iniciar(new Cliente()), 'admin.sistema@fava.local');
    expect([vuelta.searchParams.get('error'), vuelta.searchParams.get('code')]).toEqual(['access_denied', null]);
    expect(await ownerClient.oauthCode.count()).toBe(0);

    // Andrea, ya conectada, deja de estar en la lista: ni su token ni su refresco valen.
    const c = new Cliente();
    await conectar(c);
    await ownerClient.user.update({ where: { email: EMAIL }, data: { email: 'andrea.fuera@fava.local' } });
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${c.guardados!.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(r.status).toBe(403);
    const refresco = await canjear(c, { grant_type: 'refresh_token', refresh_token: c.guardados!.refresh_token! });
    expect((await refresco.json()).error).toBe('invalid_grant');
  });

  it('un codigo vale una vez, y con el verifier equivocado no vale', async () => {
    const c = new Cliente();
    await conectar(c);
    // Otro login con la misma URL (mismo code_challenge) para tener un codigo sin canjear.
    const code = (await login(c.autorizar!)).searchParams.get('code')!;

    const malo = await canjear(c, { grant_type: 'authorization_code', code, code_verifier: 'x'.repeat(43), redirect_uri: CALLBACK });
    expect((await malo.json()).error).toBe('invalid_grant');

    const bueno = await canjear(c, { grant_type: 'authorization_code', code, code_verifier: c.verifier, redirect_uri: CALLBACK });
    expect(bueno.status).toBe(200);
    const otra = await canjear(c, { grant_type: 'authorization_code', code, code_verifier: c.verifier, redirect_uri: CALLBACK });
    expect((await otra.json()).error).toBe('invalid_grant');
  });

  it('el refresco rota: sirve una vez y el viejo deja de valer', async () => {
    const c = new Cliente();
    await conectar(c);
    const viejo = c.guardados!.refresh_token!;
    const r1 = await canjear(c, { grant_type: 'refresh_token', refresh_token: viejo });
    expect(r1.status).toBe(200);
    const nuevo = await r1.json();
    expect(nuevo.refresh_token).not.toBe(viejo);
    const r2 = await canjear(c, { grant_type: 'refresh_token', refresh_token: viejo });
    expect((await r2.json()).error).toBe('invalid_grant');
  });

  it('token con otra audiencia, vencido o de un usuario desactivado: 401', async () => {
    const c = new Cliente();
    await conectar(c);
    const yo = await ownerClient.user.findUniqueOrThrow({ where: { email: EMAIL } });
    const clave = new TextEncoder().encode(SECRETO);
    const firmar = (aud: string, exp: string | number) =>
      new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(yo.id).setIssuer(base).setAudience(aud).setExpirationTime(exp).sign(clave);
    const pedir = (token: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });

    expect((await pedir(await firmar(`${base}/otro`, '1h'))).status).toBe(401);
    expect((await pedir(await firmar(`${base}/mcp`, Math.floor(Date.now() / 1000) - 3600))).status).toBe(401);
    expect((await pedir(c.guardados!.access_token)).status).toBe(200);
    await ownerClient.user.update({ where: { id: yo.id }, data: { isActive: false } });
    expect((await pedir(c.guardados!.access_token)).status).toBe(401);
  });
});
