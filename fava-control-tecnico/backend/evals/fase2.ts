/**
 * Fase 2 (OAuth propio): las mismas preguntas de la fase 1, pero Claude entra con un
 * token que emitio el servidor OAuth de la app, no con MCP_DEV_TOKEN (que ni existe en
 * esta corrida). Lo que se mide: que el token propio lleva a la misma persona, que los
 * cambios de rol entre casos se leen en cada llamada, y que la lectura no retrocede.
 */
export { CASOS } from './fase1';
export const AUTENTICACION = 'oauth';
