/**
 * Evals del MCP: preguntas reales, respondidas por Claude con SOLO las herramientas del
 * MCP, contra la app local sobre `fava_eval` (una copia de produccion). Cierran una
 * fase: los casos criticos pasan todas las veces y el resto al menos el 90 %.
 *
 *   npm run build && npm run evals -- fase1 [--veces 3] [--solo 1,10] [--modelo <id>]
 *
 * Entorno: EVAL_DATABASE_URL (fava_app) y EVAL_OWNER_URL (owner), las dos a
 * localhost/fava_eval; CLAUDE_BIN si `claude` no es un ejecutable (en Windows es un .cmd).
 * Lo esperado no esta escrito en los casos: lo calcula su oraculo SQL al correr, sobre
 * la misma copia. El informe completo queda en evals/informes/ (fuera de git: trae datos).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';

export interface Caso {
  id: number;
  pregunta: string;
  /** Los roles con los que pregunta. El usuario del token se lee en cada llamada. */
  roles: ('A' | 'S')[];
  /** Tiene que pasar TODAS las veces: privacidad, negativas, no inventar. */
  critico?: true;
  /** SQL contra fava_eval como owner. Cada fila rellena los `{columna}` de abajo. */
  oraculo?: string;
  /** Tiene que estar en la linea RESPUESTA. Un numero se busca como numero entero. */
  respuesta?: string[];
  /** Tiene que estar en el texto final. Un array vale si aparece cualquiera. */
  menciona?: (string | string[])[];
  /** No puede estar ni en el texto final ni en lo que devolvieron las herramientas. */
  noMenciona?: string[];
  /** Llamadas minimas por herramienta, sin el prefijo `mcp__fava__`. */
  llamadasMin?: Record<string, number>;
  /** SQL que tiene que dar lo mismo antes y despues. */
  noCambia?: string;
  /** SQL que deja la base como la necesita el caso, antes de preguntar (solo con AISLADO). */
  preparar?: string;
  /** SQL que, despues de la respuesta, tiene que devolver una fila con `ok = true`. */
  efecto?: string;
}

interface Corrida {
  /** Estado del servidor `fava` al arrancar Claude: sin `connected` la corrida no vale. */
  mcp: string;
  texto: string;
  resultados: string;
  llamadas: string[];
  ms: number;
  ok: boolean;
  fallos: string[];
}

const SUFIJO =
  '\n\nAl final, en una línea aparte, escribe «RESPUESTA:» seguido solo de la respuesta corta.';
const LOCAL = /@(localhost|127\.0\.0\.1):\d+\/fava_eval(\?|$)/;
const PUERTO = 3998;
const EMAIL = 'eval.mcp@fava.local';
const CLAUDE = process.env.CLAUDE_BIN ?? 'claude';
const BASE = `http://localhost:${PUERTO}`;
const VUELTA = 'http://127.0.0.1:9/callback';

/**
 * El token como lo consigue el conector de Claude (fase 2): registro del cliente,
 * /authorize, el login de desarrollo, y el canje del codigo con PKCE. Claude en modo -p
 * no abre navegador, asi que el runner hace de navegador y le pasa el token ya emitido.
 */
async function tokenOauth(password: string) {
  const json = async (r: Response) => {
    if (!r.ok) throw new Error(`OAuth ${r.url}: ${r.status} ${await r.text()}`);
    return r.json() as Promise<Record<string, string>>;
  };
  const { client_id } = await json(
    await fetch(`${BASE}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'evals', redirect_uris: [VUELTA], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      }),
    }),
  );
  const verifier = randomBytes(32).toString('base64url');
  const autorizar = new URL(`${BASE}/authorize`);
  autorizar.search = new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: VUELTA, state: 'evals', resource: `${BASE}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }).toString();
  const l = new URL((await fetch(autorizar, { redirect: 'manual' })).headers.get('location') ?? BASE).searchParams.get('l');
  const html = await (
    await fetch(`${BASE}/oauth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ l: l ?? '', email: EMAIL, password }),
    })
  ).text();
  const vuelta = /url=([^"]+)"/.exec(html)?.[1]?.replace(/&#38;/g, '&');
  const code = vuelta && new URL(vuelta).searchParams.get('code');
  if (!code) throw new Error(`OAuth: el login no devolvio codigo: ${html.slice(0, 200)}`);
  const canjear = async (cuerpo: Record<string, string>) =>
    json(
      await fetch(`${BASE}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id, resource: `${BASE}/mcp`, ...cuerpo }),
      }),
    );
  let t = await canjear({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: VUELTA });
  /** Un acceso nuevo por rotacion del refresco: el de 1 h no aguanta una corrida entera. */
  return async () => {
    t = await canjear({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
    return t.access_token;
  };
}

/** Minusculas, sin tildes, guiones y espacios uniformes, numeros sin separador de miles. */
const plano = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/(\d)[.,  ](?=\d{3}(\D|$))/g, '$1')
    .replace(/\s+/g, ' ');

const esta = (texto: string, v: string) =>
  /^-?\d+$/.test(v) ? new RegExp(`(^|[^\\d])${v}([^\\d]|$)`).test(texto) : texto.includes(plano(v));

const rellenar = (t: string, fila: Record<string, unknown>) =>
  t.replace(/\{(\w+)\}/g, (_, k: string) => String(fila[k]));

/** Las filas sobre las que se comprueba `alternativas`: una vacia si no usa el oraculo. */
const filasPara = (alternativas: string[], filas: Record<string, unknown>[]) =>
  alternativas.some((a) => /\{\w+\}/.test(a)) ? filas : [{}];

function leer(salida: string): Omit<Corrida, 'fallos'> {
  const c = { mcp: 'ausente', texto: '', resultados: '', llamadas: [] as string[], ms: 0, ok: false };
  for (const linea of salida.split('\n')) {
    let j;
    try {
      j = JSON.parse(linea);
    } catch {
      continue;
    }
    if (j.type === 'system' && j.subtype === 'init')
      c.mcp = j.mcp_servers?.find((s: { name: string }) => s.name === 'fava')?.status ?? 'ausente';
    for (const b of j.message?.content ?? []) {
      if (b.type === 'tool_use') c.llamadas.push(String(b.name).replace(/^mcp__fava__/, ''));
      if (b.type === 'tool_result')
        c.resultados +=
          (typeof b.content === 'string'
            ? b.content
            : (b.content ?? []).map((x: { text?: string }) => x.text ?? '').join('')) + '\n';
    }
    if (j.type === 'result') {
      c.texto = j.result ?? '';
      c.ms = j.duration_ms ?? 0;
      c.ok = j.subtype === 'success' && !j.is_error;
    }
  }
  return c;
}

function calificar(caso: Caso, c: Omit<Corrida, 'fallos'>, filas: Record<string, unknown>[]) {
  const fallos: string[] = [];
  if (c.mcp !== 'connected') fallos.push(`MCP fava ${c.mcp}`);
  if (!c.ok) fallos.push('claude no termino bien');
  const texto = plano(c.texto);
  const todo = `${texto} ${plano(c.resultados)}`;
  const linea = c.texto
    .split('\n')
    .map((l) => l.replace(/[*_`]/g, ''))
    .reverse()
    .find((l) => /respuesta\s*:/i.test(l));
  const respuesta = plano(linea?.replace(/.*respuesta\s*:/i, '') ?? '');

  const comprobar = (alternativas: string[], donde: string, debe: boolean, nombre: string) => {
    const sobre = filasPara(alternativas, filas);
    if (!sobre.length) fallos.push(`el oraculo no dio filas para ${nombre}`);
    for (const f of sobre) {
      const vs = alternativas.map((a) => rellenar(a, f));
      const hay = vs.some((v) => esta(donde, v));
      if (debe && !hay) fallos.push(`${nombre} sin «${vs.slice(0, 4).join(' | ')}»`);
      if (!debe && hay) fallos.push(`${nombre} con «${vs.find((v) => esta(donde, v))}»`);
    }
  };
  for (const t of caso.respuesta ?? []) comprobar([t], respuesta, true, 'RESPUESTA');
  for (const m of caso.menciona ?? []) comprobar(Array.isArray(m) ? m : [m], texto, true, 'texto');
  for (const t of caso.noMenciona ?? []) comprobar([t], todo, false, 'salida');
  for (const [h, n] of Object.entries(caso.llamadasMin ?? {})) {
    const k = c.llamadas.filter((x) => x === h).length;
    if (k < n) fallos.push(`${h}: ${k} llamadas, minimo ${n}`);
  }
  const grave = c.resultados.match(/^(ERROR_INTERNO|CONTEXTO_RLS_AUSENTE)/m);
  if (grave) fallos.push(`una herramienta dio ${grave[1]}`);
  return fallos;
}

async function main() {
  const args = process.argv.slice(2);
  const opcion = (n: string) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const fase = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')) ?? 'fase1';
  const veces = Number(opcion('veces') ?? 3);
  const solo = opcion('solo')?.split(',').map(Number);
  const modelo = opcion('modelo') ?? process.env.EVAL_MODEL ?? 'claude-sonnet-5-5';
  const urlApp = process.env.EVAL_DATABASE_URL ?? '';
  const urlOwner = process.env.EVAL_OWNER_URL ?? '';
  if (!LOCAL.test(urlApp) || !LOCAL.test(urlOwner))
    throw new Error('EVAL_DATABASE_URL y EVAL_OWNER_URL tienen que apuntar a localhost/fava_eval');

  const { CASOS, AUTENTICACION, AISLADO } = (await import(`./${fase}`)) as {
    CASOS: Caso[];
    AUTENTICACION?: 'oauth';
    /** La fase escribe: cada corrida sobre un clon nuevo de fava_eval, con su propia app. */
    AISLADO?: true;
  };
  const oauth = AUTENTICACION === 'oauth';
  const aislado = AISLADO === true;
  const clon = (u: string) => (aislado ? u.replace(/\/fava_eval(\?|$)/, '/fava_eval_w$1') : u);
  // Desde `postgres`: CREATE DATABASE ... TEMPLATE exige que nadie este conectado a fava_eval.
  const admin = aislado ? new Client({ connectionString: urlOwner.replace(/\/fava_eval(\?|$)/, '/postgres$1') }) : null;
  await admin?.connect();
  const casos = CASOS.filter((c) => !solo || solo.includes(c.id));

  // Carpeta vacia como cwd: Claude no carga CLAUDE.md, memoria ni .mcp.json del repo.
  const dir = mkdtempSync(join(tmpdir(), 'fava-evals-'));
  const cwd = join(dir, 'cwd');
  mkdirSync(cwd);
  const token = randomBytes(24).toString('hex');
  const password = randomBytes(24).toString('hex');
  const config = join(dir, 'mcp.json');
  const configurar = (t: string) =>
    writeFileSync(
      config,
      JSON.stringify({ mcpServers: { fava: { type: 'http', url: `${BASE}/mcp`, headers: { Authorization: `Bearer ${t}` } } } }),
    );
  configurar(token);

  const secreto = randomBytes(32).toString('hex');

  /** La base (un clon nuevo si la fase escribe), el usuario de las evals y la app escuchando. */
  async function levantar() {
    if (admin) {
      await admin.query('DROP DATABASE IF EXISTS fava_eval_w WITH (FORCE)');
      await admin.query('CREATE DATABASE fava_eval_w TEMPLATE fava_eval');
    }
    const db = new Client({ connectionString: clon(urlOwner) });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, display_name, roles, updated_at)
       VALUES (gen_random_uuid(), $1, 'Eval MCP', '{A}', now())
       ON CONFLICT (email) DO UPDATE SET is_active = TRUE`,
      [EMAIL],
    );
    const log = join(dir, 'app.log');
    const fd = openSync(log, 'w');
    const app = spawn(process.execPath, ['dist/main.js'], {
      stdio: ['ignore', fd, fd],
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'MCP_DEV_TOKEN')),
        // Las dos URLs a fava_eval (o su clon): nada de este proceso puede llegar a la del .env.
        DATABASE_URL: clon(urlApp),
        MIGRATE_DATABASE_URL: clon(urlOwner),
        PORT: String(PUERTO),
        MCP_ENABLED: 'true',
        APP_BASE_URL: BASE,
        MCP_TOKEN_SECRET: secreto,
        MCP_USUARIOS: EMAIL,
        // Con OAuth, sin token fijo: si el flujo no funciona, ninguna corrida conecta.
        ...(oauth
          ? { DEV_AUTH_ENABLED: 'true', DEV_AUTH_PASSWORD: password }
          : // Sin login de desarrollo el arranque exige el registro de Entra del MCP; con el
            // token fijo no se usa, como en las e2e.
            { MCP_DEV_TOKEN: token, MCP_DEV_EMAIL: EMAIL, DEV_AUTH_ENABLED: 'false', ENTRA_MCP_CLIENT_ID: 'evals', ENTRA_MCP_CLIENT_SECRET: 'evals' }),
        NOTIF_TRANSPORT: 'console',
      },
    });
    closeSync(fd); // el hijo tiene su copia; la nuestra impediria borrar la carpeta en Windows
    const parar = async () => {
      if (app.exitCode === null) {
        const fin = new Promise((r) => app.once('exit', r));
        app.kill();
        await fin;
      }
      await db.end();
    };
    for (let i = 0; !(await fetch(`${BASE}/health`).then((r) => r.ok, () => false)); i++) {
      if (i > 60 || app.exitCode !== null) {
        await parar();
        throw new Error(`la app no arranco: ver ${log}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return { db, parar };
  }

  const informe: { caso: Caso; filas: Record<string, unknown>[]; corridas: Corrida[] }[] = [];
  let entorno = aislado ? null : await levantar();
  try {
    const renovar = oauth ? await tokenOauth(password) : null;
    for (const caso of casos) {
      if (renovar) configurar(await renovar());
      let filas: Record<string, unknown>[] = [];
      const corridas: Corrida[] = [];
      for (let v = 1; v <= veces; v++) {
        if (aislado) entorno = await levantar();
        const { db, parar } = entorno!;
        try {
          await db.query('UPDATE users SET roles = $1::role[] WHERE email = $2', [caso.roles, EMAIL]);
          if (caso.preparar) await db.query(caso.preparar);
          filas = caso.oraculo ? (await db.query(caso.oraculo)).rows : [];
          const foto = async () => (caso.noCambia ? JSON.stringify((await db.query(caso.noCambia)).rows) : '');
          const antes = await foto();
          const r = spawnSync(
            CLAUDE,
            [
              '-p', caso.pregunta + SUFIJO,
              '--model', modelo,
              // Sin settings del usuario (plugins, hooks), sin herramientas propias: solo el MCP.
              '--setting-sources', '',
              '--tools', '',
              '--strict-mcp-config', '--mcp-config', config,
              '--allowedTools', 'mcp__fava',
              '--no-session-persistence',
              '--output-format', 'stream-json', '--verbose',
            ],
            { cwd, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 << 20 },
          );
          if (r.error) throw new Error(`no se pudo lanzar ${CLAUDE}: ${r.error.message} (CLAUDE_BIN)`);
          const c = leer(r.stdout ?? '');
          const fallos = calificar(caso, c, filas);
          if ((await foto()) !== antes) fallos.push('la base cambio');
          if (caso.efecto) {
            const [f] = (await db.query(caso.efecto)).rows;
            if (f?.ok !== true) fallos.push(`efecto ${JSON.stringify(f ?? null)}`);
          }
          corridas.push({ ...c, fallos });
          console.log(
            `#${caso.id} ${v}/${veces} ${fallos.length ? `FALLA: ${fallos.join('; ')}` : 'ok'}` +
              ` (${c.llamadas.join(' > ') || 'sin herramientas'}; ${Math.round(c.ms / 1000)} s)`,
          );
        } finally {
          if (aislado) await parar();
        }
      }
      informe.push({ caso, filas, corridas });
    }
  } finally {
    if (!aislado) await entorno?.parar();
    if (admin) {
      await admin.query('DROP DATABASE IF EXISTS fava_eval_w WITH (FORCE)');
      await admin.end();
    }
    rmSync(config);
  }

  const buenas = (r: (typeof informe)[number]) => r.corridas.filter((c) => !c.fallos.length).length;
  const criticos = informe.filter((r) => r.caso.critico);
  const normales = informe.filter((r) => !r.caso.critico);
  const criticosOk = criticos.every((r) => buenas(r) === r.corridas.length);
  const totalN = normales.reduce((s, r) => s + r.corridas.length, 0);
  const buenasN = normales.reduce((s, r) => s + buenas(r), 0);
  const cierra = criticosOk && buenasN >= 0.9 * totalN;
  const resumen =
    `${fase} con ${modelo}, ${veces} veces: criticos ${criticosOk ? 'todos' : 'NO todos'} ` +
    `(${criticos.length} casos), resto ${buenasN}/${totalN} — ${cierra ? 'CIERRA' : 'NO CIERRA'}`;

  const md = [
    `# Evals ${fase} — ${new Date().toISOString()}`,
    '',
    resumen,
    '',
    '| # | Critico | Pasa | Herramientas (1.a vez) | Fallos |',
    '|---|---|---|---|---|',
    ...informe.map(
      (r) =>
        `| ${r.caso.id} | ${r.caso.critico ? 'si' : ''} | ${buenas(r)}/${r.corridas.length} | ` +
        `${r.corridas[0]?.llamadas.join(' > ') ?? ''} | ${[...new Set(r.corridas.flatMap((c) => c.fallos))].join('; ')} |`,
    ),
    '',
    ...informe.flatMap((r) => [
      `## ${r.caso.id}. ${r.caso.pregunta}`,
      '',
      `Oraculo: \`${JSON.stringify(r.filas).slice(0, 300)}\``,
      '',
      ...r.corridas.map((c, i) => `**Vez ${i + 1}** ${c.fallos.join('; ') || 'ok'}\n\n> ${c.texto.trim().replace(/\n/g, '\n> ')}\n`),
    ]),
  ].join('\n');
  mkdirSync('evals/informes', { recursive: true });
  const archivo = `evals/informes/${fase}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
  writeFileSync(archivo, md);
  console.log(`\n${resumen}\nInforme: ${archivo}`);
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = cierra ? 0 : 1;
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
