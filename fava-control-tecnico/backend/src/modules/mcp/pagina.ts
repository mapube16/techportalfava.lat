/** Lo que va dentro del HTML, escapado: nombres de archivo, errores, enlaces. */
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Las dos paginas que sirve el MCP fuera del SPA (login del OAuth y subida de cargas).
 * Sin JavaScript: la CSP de main.ts no deja ejecutar scripts en linea, y un formulario
 * normal hace todo lo que hace falta.
 */
export const plantilla = (titulo: string, cuerpo: string) => `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>FAVA · ${esc(titulo)}</title>
<style>body{font:16px system-ui,sans-serif;max-width:24rem;margin:4rem auto;padding:0 1rem;color:#1f2937}
input,button{display:block;width:100%;box-sizing:border-box;min-height:2.75rem;margin:.5rem 0;font:inherit;padding:.5rem}
button{background:#1f2937;color:#fff;border:0;border-radius:.375rem}.error{color:#b91c1c}</style></head>
<body><h1>${esc(titulo)}</h1>${cuerpo}</body></html>`;
