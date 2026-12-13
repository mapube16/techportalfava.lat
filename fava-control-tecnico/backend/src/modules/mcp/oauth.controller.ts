import { Body, Controller, Get, NotFoundException, Optional, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { DevAuthService } from '../../common/auth/dev-auth.service';
import { Public } from '../../common/auth/public.decorator';
import { OauthProvider } from './oauth';

/** Un id de login es 32 bytes en base64url: lo que no tenga esa forma ni se busca. */
const ID = /^[A-Za-z0-9_-]{43}$/;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const pagina = (cuerpo: string) => `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>FAVA · Conectar Claude</title>
<style>body{font:16px system-ui,sans-serif;max-width:24rem;margin:4rem auto;padding:0 1rem;color:#1f2937}
input,button{display:block;width:100%;box-sizing:border-box;min-height:2.75rem;margin:.5rem 0;font:inherit;padding:.5rem}
button{background:#1f2937;color:#fff;border:0;border-radius:.375rem}.error{color:#b91c1c}</style></head>
<body><h1>Conectar Claude con FAVA</h1>${cuerpo}</body></html>`;

const formulario = (l: string, error?: string) =>
  pagina(`<p>Claude pide leer FAVA Control Técnico en tu nombre. Entra con tu usuario de la app.</p>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/login"><input type="hidden" name="l" value="${esc(l)}">
<label>Correo<input name="email" type="email" autocomplete="username" required></label>
<label>Contraseña<input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit">Entrar</button></form>`);

const caducado = () =>
  pagina('<p class="error">Este enlace de acceso caducó o ya se usó. Vuelve a conectar desde Claude.</p>');

/**
 * La vuelta al cliente tras el login. Pagina con meta refresh y no un 302: la CSP de
 * main.ts limita `form-action` a la propia app, y Chrome la aplica tambien a la
 * redireccion que sigue a un formulario, asi que un 302 a claude.ai se bloquearia.
 */
const volver = (url: string) =>
  pagina(`<meta http-equiv="refresh" content="0;url=${esc(url)}"><p>Listo. Volviendo a Claude…
<a href="${esc(url)}">continuar</a></p>`);

/**
 * El tramo humano del OAuth del MCP: donde la persona dice quien es. El resto del
 * protocolo (/authorize, /token, /register) lo atienden las rutas del SDK.
 *
 * @Public: aqui todavia no hay token de ningun tipo.
 */
@Controller('oauth')
@Public()
export class OauthController {
  constructor(
    private readonly oauth: OauthProvider,
    // Solo existe con DEV_AUTH_ENABLED=true (McpModule importa DevAuthModule entonces).
    @Optional() private readonly devAuth?: DevAuthService,
  ) {}

  /** El login de desarrollo: la misma contraseña compartida que la app, mientras no haya Entra. */
  @Get('login')
  async formulario(@Query('l') l: string, @Res() res: Response): Promise<void> {
    if (!this.devAuth) throw new NotFoundException();
    const vivo = ID.test(l ?? '') && (await this.oauth.login(l));
    res.status(vivo ? 200 : 400).type('html').send(vivo ? formulario(l) : caducado());
  }

  /** Mismo techo que POST /api/dev-auth/login: detras del proxy de Railway la IP es la misma para todos. */
  @Post('login')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 3_600_000 } })
  async entrar(@Body() body: Record<string, unknown>, @Res() res: Response): Promise<void> {
    if (!this.devAuth) throw new NotFoundException();
    const l = typeof body?.l === 'string' && ID.test(body.l) ? body.l : '';
    if (!l || !(await this.oauth.login(l))) {
      res.status(400).type('html').send(caducado());
      return;
    }
    try {
      await this.devAuth.login({ email: body?.email, password: body?.password });
    } catch {
      res.status(401).type('html').send(formulario(l, 'Correo o contraseña incorrectos.'));
      return;
    }
    const destino = await this.oauth.desdeDesarrollo(l, String(body.email));
    res.status(destino ? 200 : 400).type('html').send(destino ? volver(destino) : caducado());
  }

  /** La vuelta de Entra (registro ENTRA_MCP_CLIENT_ID, redirect `<APP_BASE_URL>/oauth/entra/callback`). */
  @Get('entra/callback')
  async desdeEntra(@Query() q: Record<string, unknown>, @Res() res: Response): Promise<void> {
    const state = typeof q.state === 'string' && ID.test(q.state) ? q.state : '';
    const destino = state && typeof q.code === 'string' ? await this.oauth.desdeEntra(state, q.code) : null;
    if (destino) res.redirect(destino);
    else res.status(400).type('html').send(caducado());
  }
}
