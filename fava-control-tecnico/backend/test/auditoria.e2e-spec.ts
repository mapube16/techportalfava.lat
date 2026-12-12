/**
 * AUD-01 ampliado (fase 0 del MCP): toda escritura de datos deja rastro, no solo las
 * notas y la bitacora.
 *
 * Antes de esto una correccion de valor como la de Sommerfeld (0 -> 105.000 EUR) no
 * dejaba ninguna fila: ni quien, ni cuando, ni lo que habia. Cada caso comprueba las
 * tres cosas que hacen util un rastro: el actor es quien hizo la peticion, `before`
 * tiene lo que habia (solo lo que cambio) y una edicion sin cambios no escribe nada.
 *
 * El actor sale del contexto de la peticion (`RlsInterceptor`), no de un parametro: que
 * `actorName` sea el `displayName` de quien firmo el token es lo que lo demuestra.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, crearUsuario } from './helpers/app';
import { CUR_TEST, ROL_TEST, appClient, disconnectAll, ownerClient, truncateAll } from './helpers/db';
import { crearOrden, crearProyecto } from './helpers/fixtures';
import { signTestToken } from './helpers/tokens';

const OID_ANDREA = 'oid-aud-andrea';
const OID_SUPER = 'oid-aud-super';

describe('auditoria: toda escritura deja rastro', () => {
  let app: INestApplication;
  /** A + S: escribe, ve precios y entra al visor. */
  let tokenAndrea: string;
  /** Solo S: entra al visor pero NO ve precios. */
  let tokenSuper: string;
  let andreaId: string;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  /** El rastro de una entidad, en orden. Como owner: el sujeto del test es la escritura. */
  const rastro = (entity: string, entityId: string) =>
    ownerClient.auditLog.findMany({ where: { entity, entityId }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    app = await createTestApp();
    [tokenAndrea, tokenSuper] = await Promise.all([
      signTestToken({ oid: OID_ANDREA, email: 'andrea@fava.local' }),
      signTestToken({ oid: OID_SUPER, email: 'super@fava.local' }),
    ]);
  });

  afterAll(async () => {
    await app?.close();
    await disconnectAll();
  });

  beforeEach(async () => {
    await truncateAll();
    const [andrea] = await Promise.all([
      crearUsuario({ email: 'andrea@fava.local', displayName: 'Andrea', entraOid: OID_ANDREA, roles: ['A', 'S'] }),
      crearUsuario({ email: 'super@fava.local', displayName: 'Super', entraOid: OID_SUPER, roles: ['S'] }),
    ]);
    andreaId = andrea.id;
  });

  it('orden: alta, correccion de valor y borrado, con lo necesario para deshacerlos', async () => {
    const p = await crearProyecto();

    const alta = await http()
      .post(`/api/projects/${p.id}/orders`)
      .set(auth(tokenAndrea))
      .send({ label: 'CTA 1000', commessa: '351498' })
      .expect(201);
    const id = alta.body.id as string;

    await http()
      .patch(`/api/orders/${id}`)
      .set(auth(tokenAndrea))
      .send({ contractValue: 105000, currencyCode: CUR_TEST, label: 'CTA 1000' })
      .expect(200);
    // Guardar sin cambiar nada no es un hecho: no deja fila.
    await http().patch(`/api/orders/${id}`).set(auth(tokenAndrea)).send({ label: 'CTA 1000' }).expect(200);
    await http().delete(`/api/orders/${id}`).set(auth(tokenAndrea)).expect(200);

    const filas = await rastro('order', id);
    expect(filas.map((f) => f.action)).toEqual(['create', 'update', 'delete']);
    expect(filas.every((f) => f.actorId === andreaId && f.actorName === 'Andrea')).toBe(true);
    expect(filas[0].after).toMatchObject({ label: 'CTA 1000', commessa: '351498', projectId: p.id });
    // La etiqueta no cambio, asi que no aparece: solo lo que cambio.
    expect(filas[1].before).toEqual({ contractValue: null, currencyCode: null });
    expect(filas[1].after).toEqual({ contractValue: 105000, currencyCode: CUR_TEST });
    // El borrado guarda la fila entera, con su importe.
    expect(filas[2].before).toMatchObject({ id, label: 'CTA 1000', commessa: '351498', contractValue: 105000 });
  });

  it('proyecto: alta, edicion y desactivacion', async () => {
    const alta = await http()
      .post('/api/projects')
      .set(auth(tokenAndrea))
      .send({ name: 'Sommerfeld', clientName: 'Sommerfeld', locality: 'Asuncion', country: 'Paraguay', supply: 'Montaje' })
      .expect(201);
    const id = alta.body.id as string;
    await http().patch(`/api/projects/${id}`).set(auth(tokenAndrea)).send({ name: 'Sommerfeld - Paraguay' }).expect(200);
    await http().patch(`/api/projects/${id}/active`).set(auth(tokenAndrea)).send({ isActive: false }).expect(200);

    const filas = await rastro('project', id);
    expect(filas.map((f) => f.action)).toEqual(['create', 'update', 'deactivate']);
    expect(filas[1].before).toEqual({ name: 'Sommerfeld' });
    expect(filas[1].after).toEqual({ name: 'Sommerfeld - Paraguay' });
    expect(filas[2].after).toEqual({ isActive: false });
  });

  it('dias vendidos: una fila por cambio de celda, ninguna si el valor no cambia', async () => {
    const p = await crearProyecto();
    const o = await crearOrden(p.id);
    const vender = (soldDays: number) =>
      http()
        .put(`/api/orders/${o.id}/sold-days`)
        .set(auth(tokenAndrea))
        .send({ roleTypeId: ROL_TEST, phase: 'MONTAJE', soldDays })
        .expect(200);

    await vender(10);
    await vender(10);
    await vender(12);

    const filas = await rastro('order_sold_days', o.id);
    expect(filas).toHaveLength(2);
    expect(filas[0].before).toBeNull();
    expect(filas[0].after).toEqual({ roleTypeId: ROL_TEST, phase: 'MONTAJE', soldDays: 10 });
    expect(filas[1].before).toEqual({ roleTypeId: ROL_TEST, phase: 'MONTAJE', soldDays: 10 });
    expect(filas[1].after).toEqual({ roleTypeId: ROL_TEST, phase: 'MONTAJE', soldDays: 12 });
  });

  it('usuario: invitacion, cambio de roles y desactivacion', async () => {
    const alta = await http()
      .post('/api/users')
      .set(auth(tokenAndrea))
      .send({ email: 'nuevo@fava.local', displayName: 'Nuevo' })
      .expect(201);
    const id = alta.body.id as string;
    await http().patch(`/api/users/${id}/roles`).set(auth(tokenAndrea)).send({ roles: ['T', 'A'] }).expect(200);
    await http().patch(`/api/users/${id}/active`).set(auth(tokenAndrea)).send({ isActive: false }).expect(200);

    const filas = await rastro('user', id);
    expect(filas.map((f) => f.action)).toEqual(['create', 'update', 'deactivate']);
    expect(filas[0].after).toMatchObject({ email: 'nuevo@fava.local', roles: ['T'] });
    expect(filas[1].before).toEqual({ roles: ['T'] });
    expect(filas[1].after).toEqual({ roles: ['T', 'A'] });
  });

  it('tecnico: alta, edicion y baja (la baja ya no la registra el controlador)', async () => {
    const alta = await http()
      .post('/api/technicians')
      .set(auth(tokenAndrea))
      .send({ fullName: 'Tecnico Nuevo', roleTypeId: ROL_TEST, employmentType: 'INTERNO' })
      .expect(201);
    const id = alta.body.id as string;
    await http().patch(`/api/technicians/${id}`).set(auth(tokenAndrea)).send({ fullName: 'Tecnico Renombrado' }).expect(200);
    await http().patch(`/api/technicians/${id}/active`).set(auth(tokenAndrea)).send({ isActive: false }).expect(200);

    const filas = await rastro('technician', id);
    expect(filas.map((f) => f.action)).toEqual(['create', 'update', 'deactivate']);
    expect(filas[1].after).toEqual({ fullName: 'Tecnico Renombrado' });
    expect(filas[2].after).toEqual({ isActive: false });
  });

  it('solicitud de acceso aprobada: rastro del tecnico y de la cuenta que se crean', async () => {
    const s = await ownerClient.accessRequest.create({
      data: { entraOid: 'oid-aud-solicitante', email: 'solicita@fava.local', displayName: 'Solicitante' },
    });
    await http()
      .post(`/api/access-requests/${s.id}/approve`)
      .set(auth(tokenAndrea))
      .send({ roleTypeId: ROL_TEST, employmentType: 'INTERNO' })
      .expect(201);

    const usuario = await ownerClient.user.findUniqueOrThrow({ where: { email: 'solicita@fava.local' } });
    const [tec] = await rastro('technician', usuario.technicianId as string);
    const [cuenta] = await rastro('user', usuario.id);
    expect(tec.action).toBe('create');
    expect(cuenta.after).toMatchObject({ email: 'solicita@fava.local', technicianId: usuario.technicianId });
  });

  it('el visor: S sin A no ve el importe; A + S si; la orden se nombra por proyecto', async () => {
    const p = await crearProyecto({ name: 'Sommerfeld' });
    const o = await crearOrden(p.id, { label: 'CTA 1000', contractValue: null, currencyCode: null });
    await http()
      .patch(`/api/orders/${o.id}`)
      .set(auth(tokenAndrea))
      .send({ contractValue: 105000, currencyCode: CUR_TEST, oaNumber: 'OA0172616' })
      .expect(200);

    const leer = async (token: string) => {
      const r = await http().get('/api/audit').query({ entity: 'order', entityId: o.id }).set(auth(token)).expect(200);
      return r.body[0] as { before: Record<string, unknown>; after: Record<string, unknown>; entityLabel: string };
    };

    const deSuper = await leer(tokenSuper);
    expect(deSuper.after).toEqual({ oaNumber: 'OA0172616' });
    expect(deSuper.before).not.toHaveProperty('contractValue');
    expect(deSuper.entityLabel).toBe('Sommerfeld · CTA 1000');

    const deAndrea = await leer(tokenAndrea);
    expect(deAndrea.after).toMatchObject({ contractValue: 105000, currencyCode: CUR_TEST });
  });

  it('una escritura rechazada no deja rastro', async () => {
    const p = await crearProyecto();
    const o = await crearOrden(p.id);
    // Con dias vendidos la orden no se puede borrar: 400 y ninguna fila de `delete`.
    await ownerClient.orderSoldDays.create({
      data: { orderId: o.id, roleTypeId: ROL_TEST, phase: 'MONTAJE', ordinal: 0, soldDays: 5 },
    });
    await http().delete(`/api/orders/${o.id}`).set(auth(tokenAndrea)).expect(400);
    expect(await rastro('order', o.id)).toHaveLength(0);
  });

  // Arreglo 5: la politica `al_append` exige que el actor sea quien tiene la conexion.
  // Directo contra el motor con fava_app, sin pasar por la app: es la defensa que queda
  // si un servicio (o el MCP) se salta `registrar()`.
  it('el motor rechaza un rastro firmado por otro, o sin contexto', async () => {
    const OTRO = '99999999-9999-4999-8999-999999999999';
    const insertar = (userId: string | null, actorId: string) =>
      appClient.$transaction(async (tx) => {
        if (userId) await tx.$executeRaw`SELECT set_config('app.user_id', ${userId}, TRUE)`;
        await tx.$executeRaw`
          INSERT INTO audit_log (id, actor_id, actor_name, entity, entity_id, action)
          VALUES (gen_random_uuid(), ${actorId}::uuid, 'prueba', 'order', ${OTRO}::uuid, 'update')`;
      });

    await expect(insertar(andreaId, OTRO)).rejects.toThrow(/42501/);
    await expect(insertar(null, andreaId)).rejects.toThrow(/42501/);
    // Control: su propia firma si entra. Sin esto, las dos de arriba pasarian aunque el
    // insert fallara por cualquier otro motivo.
    await insertar(andreaId, andreaId);
    expect(await rastro('order', OTRO)).toHaveLength(1);
  });
});
