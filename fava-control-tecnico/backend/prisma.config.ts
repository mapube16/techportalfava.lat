import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * Hogar de la configuracion del CLI en Prisma 7.
 *
 * La URL que usan `migrate` / `db seed` / `db pull` es la del OWNER: crear tablas
 * y politicas es DDL, y el rol de runtime (fava_app) no puede ni debe hacerlo.
 * El cliente de la app no lee de aqui: su conexion la fija el adapter PrismaPg.
 *
 * `process.env` y no `env()` de prisma/config: `env()` revienta si falta, y
 * `prisma generate` (el build) carga este archivo sin necesitar URL ninguna. Asi un
 * servicio que solo compila (avisos-cron) no tiene que llevar la credencial de owner.
 * Un `migrate` sin ella sigue fallando, con el error del propio Prisma.
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.MIGRATE_DATABASE_URL,
  },
  migrations: {
    seed: 'tsx prisma/seed.ts',
  },
});
