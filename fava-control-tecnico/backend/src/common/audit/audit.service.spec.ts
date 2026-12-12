import { AuditService, diferencias } from './audit.service';

/** La regla del log: solo lo que cambio, y nada si no cambio nada. */
describe('diferencias', () => {
  it('deja solo los campos que cambiaron, con su valor anterior', () => {
    const antes = { label: 'CTA 1000', contractValue: 0, oaNumber: 'OA1' };
    expect(diferencias(antes, { label: 'CTA 1000', contractValue: 105000 })).toEqual({
      before: { contractValue: 0 },
      after: { contractValue: 105000 },
    });
  });

  it('nada cambio -> null; un campo no enviado no es un cambio', () => {
    expect(diferencias({ roles: ['A'], isActive: true }, { roles: ['A'] })).toBeNull();
    expect(diferencias({ isActive: true }, { isActive: undefined })).toBeNull();
  });

  it('un campo que no existia antes sale como null en el before', () => {
    expect(diferencias({}, { technicianId: 't-1' })).toEqual({
      before: { technicianId: null },
      after: { technicianId: 't-1' },
    });
  });
});

describe('registrar sin contexto de peticion', () => {
  it('falla en vez de escribir un rastro sin actor', async () => {
    const createMany = jest.fn();
    const prisma = { actor: null, client: { auditLog: { createMany } } };
    const audit = new AuditService(prisma as never);
    await expect(audit.registrar({ entity: 'order', entityId: 'o-1', action: 'create' })).rejects.toThrow(
      'CONTEXTO_AUDITORIA_AUSENTE',
    );
    expect(createMany).not.toHaveBeenCalled();
  });
});
