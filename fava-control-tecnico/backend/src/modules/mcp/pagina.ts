import { createHash, randomBytes } from 'node:crypto';

/** Lo que va dentro del HTML, escapado: nombres de archivo, errores, enlaces. */
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Las paginas que sirve el MCP fuera del SPA (login del OAuth, subida de cargas, informe caducado).
 * Sin JavaScript: la CSP de main.ts no deja ejecutar scripts en linea, y un formulario
 * normal hace todo lo que hace falta.
 */
export const plantilla = (titulo: string, cuerpo: string) => `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>FAVA · ${esc(titulo)}</title>
<style>body{font:16px system-ui,sans-serif;max-width:24rem;margin:4rem auto;padding:0 1rem;color:#1f2937}
input,button{display:block;width:100%;box-sizing:border-box;min-height:2.75rem;margin:.5rem 0;font:inherit;padding:.5rem}
button{background:#1f2937;color:#fff;border:0;border-radius:.375rem}.error{color:#b91c1c}</style></head>
<body><h1>${esc(titulo)}</h1>${cuerpo}</body></html>`;

export const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Un enlace es 32 bytes en base64url: lo que no tenga esa forma ni se busca. */
export const ENLACE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Un enlace de 15 minutos para el navegador (subir una carga, bajar un informe): el
 * secreto va solo en la URL y a la base llega su hash, que es la credencial.
 */
export function enlaceNuevo(base: string, ruta: 'cargas' | 'informes') {
  const secreto = randomBytes(32).toString('base64url');
  return {
    url: `${base.replace(/\/+$/, '')}/${ruta}/${secreto}`,
    enlaceHash: sha(secreto),
    enlaceExpira: new Date(Date.now() + 15 * 60_000),
  };
}
