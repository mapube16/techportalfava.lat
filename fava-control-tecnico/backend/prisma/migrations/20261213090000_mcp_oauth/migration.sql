-- MCP, fase 2: el backend es su propio servidor OAuth para el conector de Claude.
--
-- Claude no puede ir directo al login de Entra (fallo abierto AADSTS9010010), asi que
-- el backend emite sus propios codigos y tokens y usa Entra (o el login de desarrollo
-- mientras FAVA no tenga tenant) solo para saber quien es la persona. Guia del MCP,
-- seccion Autenticacion.
--
-- SIN RLS, a proposito: estas filas se leen ANTES de que haya usuario (registro del
-- cliente, canje del codigo), igual que el guard busca en `users` con la conexion
-- base. Lo que las protege es que no guardan secretos utiles: codigos, refrescos e
-- identificadores de login van como SHA-256, y el codigo dura 60 s y vale una vez.

-- Lo que registra cada cliente por DCR (RFC 7591), tal cual lo valida el SDK.
CREATE TABLE "oauth_clients" (
  "client_id"  TEXT PRIMARY KEY,
  "info"       JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT now()
);

-- Un login a medias: de /authorize a que la persona se identifica. Guarda lo que pidio
-- el cliente para emitir el codigo despues, y el PKCE y el nonce del tramo con Entra.
-- El `state` que viaja a Entra es el id; aqui solo su hash. Un uso, 10 minutos.
CREATE TABLE "oauth_pending_logins" (
  "id_hash"        TEXT PRIMARY KEY,
  "client_id"      TEXT NOT NULL REFERENCES "oauth_clients" ("client_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "redirect_uri"   TEXT NOT NULL,
  "code_challenge" TEXT NOT NULL,
  "client_state"   TEXT,
  "resource"       TEXT,
  "scopes"         TEXT[] NOT NULL DEFAULT '{}',
  "entra_verifier" TEXT,
  "entra_nonce"    TEXT,
  "expires_at"     TIMESTAMP(3) NOT NULL
);

-- El codigo de autorizacion propio: un uso (`used_at`), 60 segundos.
CREATE TABLE "oauth_codes" (
  "code_hash"      TEXT PRIMARY KEY,
  "client_id"      TEXT NOT NULL REFERENCES "oauth_clients" ("client_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "user_id"        UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "redirect_uri"   TEXT NOT NULL,
  "code_challenge" TEXT NOT NULL,
  "resource"       TEXT,
  "scopes"         TEXT[] NOT NULL DEFAULT '{}',
  "expires_at"     TIMESTAMP(3) NOT NULL,
  "used_at"        TIMESTAMP(3)
);

-- El token de refresco: se guarda el hash y se rota en cada uso (el viejo queda
-- revocado). Desactivar al usuario lo corta igual: el guard lo busca en cada llamada.
CREATE TABLE "oauth_refresh_tokens" (
  "token_hash" TEXT PRIMARY KEY,
  "client_id"  TEXT NOT NULL REFERENCES "oauth_clients" ("client_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "user_id"    UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "resource"   TEXT,
  "scopes"     TEXT[] NOT NULL DEFAULT '{}',
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT now()
);

CREATE INDEX "oauth_refresh_tokens_user_id_idx" ON "oauth_refresh_tokens" ("user_id");

GRANT SELECT, INSERT, UPDATE, DELETE
   ON "oauth_clients", "oauth_pending_logins", "oauth_codes", "oauth_refresh_tokens"
   TO fava_app;
