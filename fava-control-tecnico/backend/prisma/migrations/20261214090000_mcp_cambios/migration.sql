-- Fase 3 del MCP: Claude escribe en dos pasos. Una herramienta PROPONE (valida, lee el
-- estado y guarda aqui que haria y sobre que), y fava_confirmar_cambio la EJECUTA solo si
-- la propuesta es de quien confirma, no caduco (10 min) y no se uso.
--
-- Con RLS y no como las tablas de OAuth: aqui todo ocurre DENTRO de conContexto, con el
-- usuario fijado, asi que la politica es la propia regla — una propuesta solo existe para
-- quien la hizo. La ajena no da «prohibido»: no aparece, y no revela que existe.
--
-- Sin DELETE: una propuesta confirmada es el recibo de lo que hizo Claude (y de su
-- resultado, para que reintentar la confirmacion devuelva lo mismo sin ejecutar dos veces).
CREATE TABLE "mcp_cambios" (
  "id"           UUID PRIMARY KEY,
  "user_id"      UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "operacion"    TEXT NOT NULL,
  "args"         JSONB NOT NULL,
  "antes"        JSONB NOT NULL,
  "resumen"      TEXT NOT NULL,
  "expires_at"   TIMESTAMP(3) NOT NULL,
  "confirmed_at" TIMESTAMP(3),
  "resultado"    JSONB,
  "created_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "mcp_cambios_user_id_idx" ON "mcp_cambios"("user_id");

ALTER TABLE "mcp_cambios" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "mcp_cambios" FORCE ROW LEVEL SECURITY;
CREATE POLICY mc_propias ON "mcp_cambios" FOR ALL TO fava_app
  USING (user_id::text = current_setting('app.user_id', TRUE))
  WITH CHECK (user_id::text = current_setting('app.user_id', TRUE));
GRANT SELECT, INSERT, UPDATE ON "mcp_cambios" TO fava_app;

-- El rastro dice por donde llego el cambio: la pantalla o Claude, y en ese caso de que
-- propuesta. Sin FK a mcp_cambios a proposito, como created_by_id: el rastro no puede
-- depender de que la otra fila siga existiendo.
ALTER TABLE "audit_log"
  ADD COLUMN "via" TEXT NOT NULL DEFAULT 'app',
  ADD COLUMN "change_id" UUID;
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_via_check" CHECK ("via" IN ('app', 'mcp'));
