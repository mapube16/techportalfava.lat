import { BadRequestException } from '@nestjs/common';
import type { UserModel } from '../../generated/prisma/models';

/**
 * EL PRECIO ES SOLO DEL ROL A (decision del usuario, 2026-10-09: «lo importante es que
 * solo Andrea pueda verlos»).
 *
 * El importe y la moneda de la orden (`contract_value`, `currency_code`) son lo unico
 * del sistema que es un precio. S administra el sistema —catalogos, usuarios,
 * auditoria— y ademas puede todo lo de A, salvo esto. Los roles son acumulativos: quien
 * tenga A los ve aunque tambien tenga S; quien no tenga A, no. Para que solo Andrea los
 * vea basta con que solo Andrea tenga A.
 *
 * No va por RLS: las politicas filtran FILAS, no columnas, y A y S comparten el rol de
 * base de datos (`app.is_admin`). Va por proyeccion, igual que `LISTA_TECNICO`: un
 * `select` sin esas columnas, no un `omit` que una columna nueva pueda esquivar.
 */
export const vePrecios = (u: UserModel): boolean => u.roles.includes('A');

/**
 * El precio fuera del antes/después de un rastro, para quien no tiene A.
 *
 * Aquí SÍ va por omisión y no por proyección: el rastro es JSON que escribió cada
 * servicio, no una fila con `select`. ponytail: cubre las dos columnas de precio que
 * existen; una tercera tendría que añadirse aquí también.
 */
export function sinPrecio(o: unknown): unknown {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return o;
  const copia = { ...(o as Record<string, unknown>) };
  delete copia.contractValue;
  delete copia.currencyCode;
  return copia;
}

/** Las filas del rastro como las puede ver `u`: sin precio en el antes/despues si no tiene A. */
export function rastroVisible<T extends { before: unknown; after: unknown }>(filas: T[], u: UserModel): T[] {
  if (vePrecios(u)) return filas;
  return filas.map((f) => ({ ...f, before: sinPrecio(f.before), after: sinPrecio(f.after) }));
}

/**
 * Quien no ve el precio tampoco lo escribe. Rechaza con nombre en vez de descartar en
 * silencio: aceptar `contractValue` y tirarlo dejaria creer al cliente que se guardo
 * (mismo criterio que `CAMPO_CALCULADO_NO_ADMITIDO`). Pura, para probarla sin BD.
 */
export function soloConPrecio<T extends object>(datos: T, conPrecio: boolean): T {
  if (!conPrecio && ('contractValue' in datos || 'currencyCode' in datos))
    throw new BadRequestException('PRECIO_SOLO_ADMIN');
  return datos;
}
