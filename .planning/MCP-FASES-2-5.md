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
| Fase 2: OAuth propio | hecho: e2e 433/433, evals 51/51 con token OAuth | 84c98f6 |
| Fase 3: escrituras (mcp_cambios, notas, corrección de orden, fusión, revertir) | hecho: e2e 443/443, evals críticos 9/9 y resto 15/15 | 76f87a6 |
| Fase 4: cargas de Excel | hecho: e2e 446/446, evals críticos 6/6 y resto 9/9 | 76f87a6 |
| Fase 5: informes (liquidación, vendido/ejecutado) | hecho: e2e 449/449, evals crítico 3/3 y resto 12/12 | (este) |

## Decisiones tomadas por defecto (para la revisión final)

- **Solo Andrea puede conectar Claude (decisión de Maxi, 2026-12-13).** Ser A o S no
  basta: el correo tiene que estar en `MCP_USUARIOS`. La regla vive en
  `OauthProvider.autorizado` y la miran el código OAuth, la renovación y el guard. Hoy
  entrarían 5 cuentas activas con A o S; con la lista, una.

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

### Fase 3

- **Revertir también va en dos llamadas**: `fava_revertir_cambio` prepara la inversa como
  una propuesta nueva y `fava_confirmar_cambio` la ejecuta. Así toda escritura pasa por
  el mismo sitio (caducidad, idempotencia, rastro), también la reversión.
- **Sin vuelta atrás desde Claude: devolver y reabrir.** Una nota devuelta vuelve a
  enviada solo cuando el técnico la reenvía; una reabierta, cuando la firma de nuevo.
  Revertir una aprobación = reabrirla (borrador, el técnico vuelve a firmar).
- **La propuesta ajena no existe**: RLS en `mcp_cambios` (solo la ve quien la hizo), y
  el servicio filtra además por usuario. Ajena e inexistente dan el mismo
  `CAMBIO_NO_ENCONTRADO`, para no revelar que existe.
- **`via` y `change_id` salen del contexto**, como el actor: `conContexto` recibe el id
  de la propuesta al confirmar y `registrar` lo apunta. Ningún servicio cambia de firma.
- **Choques de fusión**: además de nota con la misma semana y commessa repetida, choca
  una jornada del duplicado en una semana que el principal ya tiene en una nota (heredaría
  el estado de una nota que no la incluye).
- **Corrección de orden**: etiqueta, OA, commessa, commessa corta, valor y moneda. El
  modelo de máquina queda fuera (no lo pidió nadie). Un S sin A que pide cambiar el valor
  recibe `PRECIO_SOLO_ROL_A`; no se descarta en silencio.
- **Posibles duplicados**: mismo nombre sin forma societaria ni tildes, o mismo cliente y
  país. Son candidatos; el modelo lo confirma con la persona.
- Acción nueva `unmerge` en el rastro, y el visor marca «desde Claude» lo que llegó por
  el MCP.
- **Evals de la fase 3 sobre un clon por corrida**: el runner clona `fava_eval` en
  `fava_eval_w` antes de cada corrida y mide el efecto en la base (no lo que dice el
  modelo). Críticos: sin «sin preguntarme» propone y no confirma; sin firma no aprueba;
  S sin A no toca precios.

### Fase 4

- **Solo jornadas.** `mcp_cargas.tipo` admite solo `jornadas`: es lo que hay que cargar
  (las notas en papel de Accini y Lodi). Otro tipo es otra entrada en el CHECK y en el
  servicio.
- **Dos vías, la misma vista previa**: unas decenas de filas van por el chat
  (`fava_iniciar_carga` con `filas`); un Excel, por un enlace de un solo uso a
  `/cargas/:enlace` (15 minutos), porque los conectores no pasan archivos.
- **Columnas del Excel por nombre, no por posición**: Técnico, Fecha, Concepto y, si
  hay, Proyecto, Descripción, Nota y Media, sin importar mayúsculas ni tildes.
- **Sin adivinar**: técnico por nombre exacto (sin tildes ni mayúsculas) o id; proyecto
  por nombre, número de contrato o id. Entre homónimos gana el activo; si siguen
  siendo varios, la fila da error y pide el id. Un proyecto inactivo se acepta (las
  notas viejas van a proyectos cerrados) y la vista previa lo marca «(inactivo)».
- **Insertar y nunca pisar**: la jornada que ya existe se salta y se cuenta. Las filas
  entran como las carga la admin desde la bitácora (`guardar` con `porAdmin`): aprobadas,
  con su nota semanal aprobada si no la había, y cada una con su rastro.
- **Límites**: 200 filas y 5 MB por carga. El mismo archivo (SHA-256 del contenido) no se
  aplica dos veces: lo impide un índice único, no solo el servicio.
- **Sin RLS en `mcp_cargas`**, como el OAuth: la página de subida busca la carga por su
  enlace antes de saber quién es. El servicio filtra por usuario en todo lo del MCP.
- El rastro de la carga lleva el id de la carga como `change_id` y `via = mcp`.

### Fase 5

- **Dos informes por defecto, los que ya existen en la app**, mientras Andrea no diga
  cuáles necesita: la liquidación del mes (la misma tabla que baja la pantalla, corte
  26→25 o mes natural) y vendido contra ejecutado por proyecto, cargo y fase (KPI-01).
  Ninguno lleva precios, así que no dependen del rol A.
- **Solo Excel.** El parámetro `formato` de la guía no está: los dos informes son tablas
  que Andrea reenvía. Un PDF es otra plantilla cuando lo pidan.
- **Síncrono, sin cola**: `fava_generar_informe` devuelve el enlace ya. Lee en una unidad
  de trabajo, arma el archivo sin conexión retenida (`fueraDeTx` en la herramienta) y
  lo guarda en otra. `fava_estado_informe` no da un estado, sino un enlace nuevo.
- **Huella de las celdas, no de los bytes**: el .xlsx es un zip con fechas, así que dos
  archivos iguales nunca dan los mismos bytes. Misma versión de plantilla, mismos
  parámetros y mismos datos dan la misma huella (lo comprueba un e2e).
- **Enlace de 15 minutos, reutilizable mientras vive** (un navegador reintenta). Pedir
  otro anula el anterior. Solo baja si el dueño sigue activo. Sin RLS en
  `mcp_informes`, por lo mismo que `mcp_cargas`.
- Los bytes se guardan en Postgres, como `note_pdfs`. No se borran: son KB por informe.
- `pagina.ts` reúne lo que comparten cargas e informes: el hash, la forma del enlace y
  cómo se crea un enlace de 15 minutos.

