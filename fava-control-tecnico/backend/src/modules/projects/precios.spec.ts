import { BadRequestException } from '@nestjs/common';
import type { UserModel } from '../../generated/prisma/models';
import { sinPrecio, soloConPrecio, vePrecios } from './precios';

const con = (roles: UserModel['roles']) => ({ roles }) as UserModel;

/** El precio es solo del rol A. Los roles se acumulan: A + S sigue viendo. */
describe('vePrecios', () => {
  it('A lo ve, con o sin otros roles', () => {
    expect(vePrecios(con(['A']))).toBe(true);
    expect(vePrecios(con(['T', 'A', 'S']))).toBe(true);
  });

  it('sin A no lo ve, aunque sea super admin', () => {
    expect(vePrecios(con(['S']))).toBe(false);
    expect(vePrecios(con(['T']))).toBe(false);
  });
});

describe('soloConPrecio: quien no ve el precio tampoco lo escribe', () => {
  it('con permiso, pasa todo', () => {
    const d = { label: 'PL 6000', contractValue: 1, currencyCode: 'EUR' };
    expect(soloConPrecio(d, true)).toBe(d);
  });

  it('sin permiso, pasa lo que no es precio', () => {
    const d = { label: 'PL 6000', oaNumber: '0159103' };
    expect(soloConPrecio(d, false)).toBe(d);
  });

  it('sin permiso, el importe o la moneda se rechazan con nombre (incluso a null)', () => {
    expect(() => soloConPrecio({ contractValue: 100 }, false)).toThrow(BadRequestException);
    expect(() => soloConPrecio({ currencyCode: null }, false)).toThrow('PRECIO_SOLO_ADMIN');
  });
});

describe('sinPrecio: el rastro de una orden, para quien no tiene A', () => {
  it('quita importe y moneda y deja lo demas', () => {
    expect(sinPrecio({ label: 'CTA 1000', contractValue: 105000, currencyCode: 'EUR' })).toEqual({ label: 'CTA 1000' });
  });

  it('no toca lo que no es un objeto (el before de una creacion es null)', () => {
    expect(sinPrecio(null)).toBeNull();
    expect(sinPrecio([1])).toEqual([1]);
  });
});
