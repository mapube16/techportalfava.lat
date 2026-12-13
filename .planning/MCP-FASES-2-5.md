# MCP, fases 2 a 5: bitácora de la rama `mcp/fases-2-5`

Autorización de Maxi (2026-12-12): seguir sin aprobación por paso hasta la fase 5 y
revisar todo al final. Sin push, sin merge, sin escribir en producción, sin
dependencias nuevas. Diseño de referencia: la guía del MCP
(https://claude.ai/artifact/LD3EcYw6XJ7FuqrrK1LNiJ). Cada fase cierra con evals de
casos reales (`backend/evals/faseN.ts`) contra `fava_eval`, la copia local de producción.

## Estado

| Paso | Estado | Commit |
|---|---|---|
| KPIs: ejecutado = solo aprobadas | hecho | 2026773 |
| Guía: aprobar y devolver notas como primera escritura de la fase 3 | hecho | (doc) |
| Fase 2: OAuth propio | hecho: e2e 441/441, evals 51/51 con token OAuth | (este) |
| Fase 3: escrituras (mcp_cambios, notas, corrección de orden, fusión, revertir) | en curso | |
| Fase 4: cargas de Excel | pendiente | |
| Fase 5: informes | pendiente | |

## Decisiones tomadas por defecto (para la revisión final)

- **Login del OAuth del MCP = el mismo que la app.** Con `DEV_AUTH_ENABLED=true`
  (producción hoy, sin tenant de FAVA) la página de login del OAuth pide correo y la
  contraseña compartida, igual que la app. Con Entra, redirige a Entra con un registro
  dedicado (`ENTRA_MCP_CLIENT_ID` / `ENTRA_MCP_CLIENT_SECRET`). Así Andrea puede
  conectar claude.ai antes de que exista el tenant.
- **Registro dinámico de clientes (DCR) con lista cerrada de redirecciones**:
  claude.ai, claude.com y loopback (Claude Code, MCP Inspector). Sin página de
  consentimiento propia: la lista cerrada evita el «confused deputy» de un proxy OAuth.
- **El token fijo (`MCP_DEV_TOKEN`) deja de ser obligatorio** pero sigue aceptándose
  si está configurado, hasta que Andrea conecte por OAuth en producción.
- Tokens: acceso JWT HS256 de 1 h con `aud` = URL del MCP; refresco opaco de 30 días,
  guardado como hash y rotado en cada uso; códigos de un uso, 60 s.
- **`APP_BASE_URL` y no `MCP_BASE_URL`** (la guía decía esta última): ya existía como raíz
  pública para el enlace del correo, y el MCP vive en el mismo origen. Una variable menos.
- **Con Entra, la persona se busca por `oid` y nada más**: tiene que haber entrado a la
  app alguna vez (el primer login de la app es el que vincula el `oid` por correo). Solo
  afecta a A y S, que entran a diario.
- **Evals de la fase 2 = los 17 casos de la fase 1, con token OAuth**: el runner hace de
  navegador (registro del cliente, /authorize, login de desarrollo, canje con PKCE) y
  renueva el acceso con el refresco antes de cada caso. Claude en modo -p no puede abrir
  el navegador, así que el flujo interactivo de claude.ai queda para la prueba manual.
- `evals-local.sh` aplica las migraciones pendientes a `fava_eval` antes de correr: la
  copia es de producción y no tiene las tablas de la rama.
