-- Fase 4 del MCP: cargas. El archivo sube a la app por un enlace de un solo uso (los
-- conectores de Claude no transfieren archivos), se analiza fuera de toda transaccion y
-- sus filas esperan aqui (staging) hasta que alguien revisa la vista previa y confirma.
-- Nada de esto toca datos reales hasta fava_confirmar_carga.
--
-- Sin RLS, como las tablas del OAuth: la pagina de subida busca la carga por su enlace
-- antes de saber quien es (el enlace ES la credencial). El servicio filtra por usuario en
-- todo lo que llega por el MCP.
CREATE TABLE "mcp_cargas" (
  "id"             UUID PRIMARY KEY,
  "user_id"        UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "tipo"           TEXT NOT NULL CHECK ("tipo" IN ('jornadas')),
  "estado"         TEXT NOT NULL DEFAULT 'esperando'
                   CHECK ("estado" IN ('esperando', 'lista', 'aplicada', 'cancelada')),
  -- SHA-256 del enlace de subida; NULL en cuanto se usa (o si las filas llegaron por el chat).
  "enlace_hash"    TEXT UNIQUE,
  "enlace_expira"  TIMESTAMP(3),
  "archivo_nombre" TEXT,
  "archivo_sha256" TEXT,
  "resultado"      JSONB,
  "created_at"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "applied_at"     TIMESTAMP(3)
);
CREATE INDEX "mcp_cargas_user_id_idx" ON "mcp_cargas"("user_id");
-- El mismo archivo no se aplica dos veces, lo diga o no el servicio.
CREATE UNIQUE INDEX "mcp_cargas_archivo_aplicado" ON "mcp_cargas"("archivo_sha256") WHERE "estado" = 'aplicada';

CREATE TABLE "mcp_cargas_filas" (
  "carga_id" UUID NOT NULL REFERENCES "mcp_cargas"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  -- La fila del archivo, para que los errores digan «fila 14» y Andrea la encuentre.
  "n"        INTEGER NOT NULL,
  "datos"    JSONB NOT NULL,
  PRIMARY KEY ("carga_id", "n")
);

GRANT SELECT, INSERT, UPDATE ON "mcp_cargas" TO fava_app;
GRANT SELECT, INSERT ON "mcp_cargas_filas" TO fava_app;
