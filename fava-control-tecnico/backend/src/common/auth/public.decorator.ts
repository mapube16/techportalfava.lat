import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'is_public';

/**
 * Sin token de Entra. Usos: /health, que Railway consulta sin credenciales; el login
 * de desarrollo, que es donde aun no hay token; y /mcp, que trae su propio token y su
 * propio guard (McpAuthGuard).
 * Distinto de @AllowUnprovisioned, que SI exige un token valido del tenant.
 */
export const Public = () => SetMetadata(IS_PUBLIC, true);
