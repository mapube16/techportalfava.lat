/**
 * Los modos con flag arrancan APAGADOS en los e2e, diga lo que diga el `.env` de cada
 * maquina: dotenv no pisa lo que ya esta en `process.env`. Los specs que los prueban
 * encendidos (dev-auth, mcp) los encienden ellos antes de reimportar la app.
 */
process.env.DEV_AUTH_ENABLED = 'false';
process.env.MCP_ENABLED = 'false';
