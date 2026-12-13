import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import { type JWTVerifyGetKey, SignJWT, jwtVerify } from 'jose';
import { JWKS } from '../../common/auth/jwks.provider';
import { esAdmin } from '../../common/auth/roles.decorator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EnvService } from '../../config/env';
import type { OauthPendingLoginModel as Login, UserModel as User } from '../../generated/prisma/models';

/** SHA-256 en base64url: lo que se guarda de codigos, refrescos e ids de login. Y el S256 de PKCE. */
export const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
const aleatorio = () => randomBytes(32).toString('base64url');

const VIDA_ACCESO_S = 3_600;
const VIDA_REFRESCO_MS = 30 * 86_400_000;
const VIDA_CODIGO_MS = 60_000;
const VIDA_LOGIN_MS = 10 * 60_000;

/**
 * A donde puede devolver el codigo un cliente registrado por DCR. Lista cerrada: el
 * registro dinamico deja a cualquiera registrar un cliente, y sin esta lista un enlace
 * a /authorize con un redirect ajeno se llevaria el codigo de Andrea (el «confused
 * deputy» de un proxy OAuth). Loopback para Claude Code y el MCP Inspector, que
 * escuchan en un puerto local: nadie de fuera recibe en el localhost de Andrea.
 */
const REDIRECCIONES = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const esLoopback = (u: string) => {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
  } catch {
    return false;
  }
};

/**
 * El servidor OAuth propio del MCP (guia, seccion Autenticacion). Implementa el
 * proveedor del SDK, cuyas rutas (/authorize, /token, /register, /revoke y los
 * /.well-known) se montan en McpModule: el protocolo —PKCE, DCR, errores— lo pone el
 * SDK; aqui solo se guarda y se decide.
 *
 * La persona se identifica con el MISMO login que la app: Entra con un registro
 * dedicado, o el login de desarrollo mientras DEV_AUTH_ENABLED=true. El token de
 * Entra no sale de aqui: Claude recibe tokens propios con `aud` = la URL del MCP.
 */
@Injectable()
export class OauthProvider implements OAuthServerProvider {
  constructor(
    private readonly env: EnvService,
    private readonly prisma: PrismaService,
    @Inject(JWKS) private readonly jwks: JWTVerifyGetKey,
  ) {}

  /** La raiz publica, sin barra final: issuer de los tokens y base de las URLs. */
  get base(): string {
    return this.env.APP_BASE_URL!.replace(/\/+$/, '');
  }

  /** El recurso protegido: la audiencia que McpAuthGuard exige. */
  get recurso(): string {
    return `${this.base}/mcp`;
  }

  private get clave() {
    return new TextEncoder().encode(this.env.MCP_TOKEN_SECRET!);
  }

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: async (clientId) => {
      const c = await this.prisma.base.oauthClient.findUnique({ where: { clientId } });
      return c ? (c.info as unknown as OAuthClientInformationFull) : undefined;
    },
    // El SDK ya valido los metadatos y genero client_id y secreto.
    registerClient: async (cliente) => {
      const info = cliente as OAuthClientInformationFull;
      const ajenas = info.redirect_uris.filter((u) => !REDIRECCIONES.includes(u) && !esLoopback(u));
      if (ajenas.length) throw new InvalidClientMetadataError(`redirect_uri no admitida: ${ajenas.join(', ')}`);
      await this.prisma.base.oauthClient.create({ data: { clientId: info.client_id, info: info as object } });
      return info;
    },
  };

  /** /authorize: guarda lo que pidio el cliente y manda a identificarse. */
  async authorize(client: OAuthClientInformationFull, p: AuthorizationParams, res: Response): Promise<void> {
    if (p.resource && p.resource.href !== this.recurso) throw new InvalidTargetError('resource no es este MCP');
    const id = aleatorio();
    const conEntra = !this.env.DEV_AUTH_ENABLED;
    const verifier = aleatorio();
    const nonce = aleatorio();
    await this.prisma.base.oauthPendingLogin.create({
      data: {
        idHash: hash(id),
        clientId: client.client_id,
        redirectUri: p.redirectUri,
        codeChallenge: p.codeChallenge,
        clientState: p.state ?? null,
        resource: p.resource?.href ?? null,
        scopes: p.scopes ?? [],
        entraVerifier: conEntra ? verifier : null,
        entraNonce: conEntra ? nonce : null,
        expiresAt: new Date(Date.now() + VIDA_LOGIN_MS),
      },
    });
    res.redirect(conEntra ? this.urlEntra(id, verifier, nonce) : `${this.base}/oauth/login?l=${id}`);
  }

  private get autoridad() {
    return `https://login.microsoftonline.com/${this.env.ENTRA_TENANT_ID}`;
  }

  private urlEntra(state: string, verifier: string, nonce: string): string {
    const u = new URL(`${this.autoridad}/oauth2/v2.0/authorize`);
    u.search = new URLSearchParams({
      client_id: this.env.ENTRA_MCP_CLIENT_ID!,
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: `${this.base}/oauth/entra/callback`,
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: hash(verifier),
      code_challenge_method: 'S256',
    }).toString();
    return u.href;
  }

  /** El login a medias, si sigue vivo. No lo consume: una contraseña mal escrita se reintenta. */
  async login(id: string): Promise<Login | null> {
    const l = await this.prisma.base.oauthPendingLogin.findUnique({ where: { idHash: hash(id) } });
    return l && l.expiresAt > new Date() ? l : null;
  }

  /** Lo consume: un `state` vale una vez. */
  private async consumir(id: string): Promise<Login | null> {
    const l = await this.login(id);
    if (!l) return null;
    const { count } = await this.prisma.base.oauthPendingLogin.deleteMany({ where: { idHash: l.idHash } });
    return count === 1 ? l : null;
  }

  /** La vuelta del login de desarrollo, con la contraseña ya comprobada por DevAuthService. */
  async desdeDesarrollo(id: string, email: string): Promise<string | null> {
    const l = await this.consumir(id);
    if (!l) return null;
    const user = await this.prisma.base.user.findUnique({ where: { email: email.trim().toLowerCase() } });
    return this.emitirCodigo(l, user);
  }

  /**
   * La vuelta de Entra: canjea su codigo por el id_token con el secreto del registro
   * del MCP, lo verifica con las claves del tenant y busca a la persona por `oid`.
   * Fuera de toda transaccion: es la unica llamada de red del flujo.
   */
  async desdeEntra(id: string, codigo: string): Promise<string | null> {
    const l = await this.consumir(id);
    if (!l?.entraVerifier) return null;
    const r = await fetch(`${this.autoridad}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.env.ENTRA_MCP_CLIENT_ID!,
        client_secret: this.env.ENTRA_MCP_CLIENT_SECRET!,
        grant_type: 'authorization_code',
        code: codigo,
        redirect_uri: `${this.base}/oauth/entra/callback`,
        code_verifier: l.entraVerifier,
        scope: 'openid profile email',
      }),
    });
    if (!r.ok) return null;
    const { id_token } = (await r.json()) as { id_token?: string };
    if (!id_token) return null;
    const { payload } = await jwtVerify(id_token, this.jwks, {
      issuer: `${this.autoridad}/v2.0`,
      audience: this.env.ENTRA_MCP_CLIENT_ID,
      clockTolerance: 60,
    }).catch(() => ({ payload: null }));
    if (!payload || payload.tid !== this.env.ENTRA_TENANT_ID || payload.nonce !== l.entraNonce) return null;
    if (typeof payload.oid !== 'string') return null;
    // Por `oid` y nada mas: la vinculacion por correo la hace el primer login en la app.
    const user = await this.prisma.base.user.findUnique({ where: { entraOid: payload.oid } });
    return this.emitirCodigo(l, user);
  }

  /**
   * Quien puede usar el MCP: activo, A o S, y en MCP_USUARIOS. La regla vive SOLO aqui y
   * la miran los tres sitios que dan o usan acceso: el codigo, la renovacion y el guard.
   */
  autorizado(user: User | null): user is User {
    return !!user?.isActive && esAdmin(user.roles) && this.env.MCP_USUARIOS.includes(user.email.toLowerCase());
  }

  /** La URL de vuelta al cliente: con el codigo, o con access_denied si no esta autorizado. */
  private async emitirCodigo(l: Login, user: User | null): Promise<string> {
    const destino = new URL(l.redirectUri);
    if (l.clientState) destino.searchParams.set('state', l.clientState);
    if (!this.autorizado(user)) {
      destino.searchParams.set('error', 'access_denied');
      destino.searchParams.set('error_description', 'Esta cuenta no tiene acceso a FAVA desde Claude.');
      return destino.href;
    }
    const code = aleatorio();
    await this.prisma.base.oauthCode.create({
      data: {
        codeHash: hash(code),
        clientId: l.clientId,
        userId: user.id,
        redirectUri: l.redirectUri,
        codeChallenge: l.codeChallenge,
        resource: l.resource,
        scopes: l.scopes,
        expiresAt: new Date(Date.now() + VIDA_CODIGO_MS),
      },
    });
    destino.searchParams.set('code', code);
    return destino.href;
  }

  private async codigoVivo(client: OAuthClientInformationFull, code: string) {
    const c = await this.prisma.base.oauthCode.findUnique({ where: { codeHash: hash(code) } });
    if (!c || c.clientId !== client.client_id || c.usedAt || c.expiresAt <= new Date())
      throw new InvalidGrantError('Codigo invalido, usado o vencido');
    return c;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return (await this.codigoVivo(client, code)).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const c = await this.codigoVivo(client, code);
    if (redirectUri !== undefined && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri distinto');
    if (resource && resource.href !== this.recurso) throw new InvalidTargetError('resource no es este MCP');
    // Un uso, en el motor: de dos canjes simultaneos solo uno ve `used_at` NULL.
    const { count } = await this.prisma.base.oauthCode.updateMany({
      where: { codeHash: c.codeHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (count !== 1) throw new InvalidGrantError('Codigo ya usado');
    return this.emitirTokens(client.client_id, c.userId, c.scopes, c.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (resource && resource.href !== this.recurso) throw new InvalidTargetError('resource no es este MCP');
    const t = await this.prisma.base.oauthRefreshToken.findUnique({ where: { tokenHash: hash(refreshToken) } });
    if (!t || t.clientId !== client.client_id || t.revokedAt || t.expiresAt <= new Date())
      throw new InvalidGrantError('Refresco invalido, revocado o vencido');
    // Rotacion: el refresco se gasta al usarlo. ponytail: un refresco ya gastado que
    // vuelve no revoca la familia entera; añadirlo si aparece robo de tokens.
    const { count } = await this.prisma.base.oauthRefreshToken.updateMany({
      where: { tokenHash: t.tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count !== 1) throw new InvalidGrantError('Refresco ya usado');
    return this.emitirTokens(client.client_id, t.userId, t.scopes, t.resource);
  }

  private async emitirTokens(clientId: string, userId: string, scopes: string[], resource: string | null) {
    // Quien ya no esta autorizado no renueva: el guard tambien lo corta, pero aqui no se le da nada.
    const user = await this.prisma.base.user.findUnique({ where: { id: userId } });
    if (!this.autorizado(user)) throw new InvalidGrantError('Usuario sin acceso');
    const access_token = await new SignJWT({ client_id: clientId, scope: scopes.join(' ') })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer(this.base)
      .setAudience(this.recurso)
      .setIssuedAt()
      .setExpirationTime(`${VIDA_ACCESO_S}s`)
      .setJti(randomUUID())
      .sign(this.clave);
    const refresh_token = aleatorio();
    await this.prisma.base.oauthRefreshToken.create({
      data: {
        tokenHash: hash(refresh_token),
        clientId,
        userId,
        resource,
        scopes,
        expiresAt: new Date(Date.now() + VIDA_REFRESCO_MS),
      },
    });
    return {
      access_token,
      token_type: 'Bearer',
      expires_in: VIDA_ACCESO_S,
      refresh_token,
      ...(scopes.length ? { scope: scopes.join(' ') } : {}),
    };
  }

  /** El token de acceso propio: firma, issuer, audiencia (la URL del MCP) y vencimiento. */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    try {
      const { payload } = await jwtVerify(token, this.clave, {
        issuer: this.base,
        audience: this.recurso,
        algorithms: ['HS256'],
      });
      return {
        token,
        clientId: String(payload.client_id ?? ''),
        scopes: String(payload.scope ?? '').split(' ').filter(Boolean),
        expiresAt: payload.exp,
        extra: { userId: payload.sub },
      };
    } catch {
      throw new InvalidTokenError('Token invalido o vencido');
    }
  }

  /** Revoca un refresco. El de acceso no tiene estado: dura una hora. */
  async revokeToken(client: OAuthClientInformationFull, r: OAuthTokenRevocationRequest): Promise<void> {
    await this.prisma.base.oauthRefreshToken.updateMany({
      where: { tokenHash: hash(r.token), clientId: client.client_id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
}
