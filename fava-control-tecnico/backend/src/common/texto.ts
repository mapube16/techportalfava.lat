/** Minusculas y sin tildes: «lopez» encuentra a «José López». */
export const plano = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
