-- Fase 5 del MCP: informes. Se generan en el servidor con plantilla fija y se descargan
-- por un enlace de 15 minutos; el archivo se guarda como bytes, igual que note_pdfs,
-- mientras no haya almacenamiento de objetos.
--
-- Sin RLS, como mcp_cargas: la descarga busca el informe por su enlace antes de saber
-- quien es (el enlace ES la credencial). El servicio filtra por usuario en todo lo que
-- llega por el MCP.
CREATE TABLE "mcp_informes" (
  "id"             UUID PRIMARY KEY,
  "user_id"        UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "tipo"           TEXT NOT NULL CHECK ("tipo" IN ('liquidacion', 'vendido_ejecutado')),
  "parametros"     JSONB NOT NULL,
  -- La version de la plantilla con que se hizo: mismos parametros y misma version,
  -- mismo contenido (la huella lo comprueba).
  "version"        INT NOT NULL,
  -- SHA-256 del CONTENIDO (celdas), no de los bytes: el .xlsx lleva fechas de zip.
  "huella"         TEXT NOT NULL,
  "archivo"        BYTEA NOT NULL,
  "archivo_nombre" TEXT NOT NULL,
  -- SHA-256 del enlace de descarga; cada fava_estado_informe lo cambia por uno nuevo.
  "enlace_hash"    TEXT UNIQUE,
  "enlace_expira"  TIMESTAMP(3),
  "created_at"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "mcp_informes_user_id_idx" ON "mcp_informes"("user_id");

GRANT SELECT, INSERT, UPDATE ON "mcp_informes" TO fava_app;
