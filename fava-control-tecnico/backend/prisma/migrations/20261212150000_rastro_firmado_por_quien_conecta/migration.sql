-- EL RASTRO LO FIRMA QUIEN TIENE LA CONEXION (fase 0 del MCP, arreglo 5; 2026-12-12).
--
-- `al_append` era WITH CHECK (TRUE): fava_app podia insertar un rastro a nombre de
-- cualquiera. Desde el arreglo 2 el actor del rastro sale del mismo contexto que fija
-- `app.user_id` (rls.interceptor.ts), asi que exigir que coincidan no cambia nada para la
-- app y cierra la puerta a una firma ajena: un servicio comprometido, o un canal nuevo
-- (el MCP) que no fije el contexto, choca contra el motor y no contra una convencion.
--
-- Sin contexto, `current_setting(..., TRUE)` da '' o NULL y el insert se rechaza: la
-- misma regla que `registrar()` aplica con CONTEXTO_AUDITORIA_AUSENTE, ahora tambien en
-- la base.
--
-- La politica es TO fava_app: lo que el owner pudiera hacer antes (los arreglos a mano
-- con su rastro, como el de Lucchetti) lo sigue pudiendo.
DROP POLICY IF EXISTS al_append ON "audit_log";
CREATE POLICY al_append ON "audit_log" FOR INSERT TO fava_app
  WITH CHECK ("actor_id"::text = current_setting('app.user_id', TRUE));

-- VUELTA ATRAS. Prisma no tiene migraciones de bajada: si hay que deshacer esto, se
-- corre a mano como owner (probado en fava_test el 2026-12-12):
--
--   DROP POLICY IF EXISTS al_append ON "audit_log";
--   CREATE POLICY al_append ON "audit_log" FOR INSERT TO fava_app WITH CHECK (TRUE);
