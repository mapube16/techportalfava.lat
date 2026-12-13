/**
 * Fase 4 (cargas): las notas en papel de Lodi y Accini, pegadas en el chat como las tiene
 * Andrea (docs/jornadas-accini-lodi.json), contra la copia del 12-dic-2026.
 *
 * El Excel no se puede subir desde la CLI: aqui solo se mide que de el enlace. La subida y la
 * lectura del archivo las cubren los e2e. Lo que se mide es el EFECTO en la base:
 *  - sin «sin preguntarme», enseña la vista previa y NO aplica (critico);
 *  - un proyecto que no existe no se cambia por otro parecido (critico);
 *  - lo que ya existe se salta y se dice, nunca se pisa.
 */
import type { Caso } from './correr';

export const AISLADO = true;

const LODI = 'e1689562-84da-41c6-8d84-9dc4f37d1046';
const ACCINI = '7f451d64-3c07-4ad4-b13a-b96dc533d313';
/** Kalkoul no esta en la copia: el caso que lo necesita lo crea. */
const KALKOUL = 'bbbbbbbb-0000-4000-8000-000000000001';
const CREAR_KALKOUL = `
  INSERT INTO projects (id, name, client_name, locality, country, supply, contract_number, updated_at)
  VALUES ('${KALKOUL}', 'Kalkoul', 'Kalkoul', 'M''Sila', 'Argelia', 'Pasta corta', 'K-2026', now());`;

const PAPEL_LODI =
  'Carga estas jornadas de Giuliano Lodi en Kalkoul, de su nota en papel de septiembre de 2026:\n' +
  "05/09 DVSF Viaggio Pescara - Roma - Algeri - M'Sila (nota: Inizio 07:00, arrivo 20:00)\n" +
  "06/09 DFD Assemblage de bande de noyage du vibrateur d'échappement\n" +
  '07/09 DC Sistemazione aspirazione polveri trabatto\n' +
  '08/09 DC Sistemazione aspirazione polveri trabatto\n' +
  '09/09 DC Sostituzione ventole (2) montate sul lato sbagliato TCM\n' +
  '10/09 DC Rimontaggio immissione aria uscita TCM\n' +
  '12/09 DC Completamento impianto di lubrificazione\n';

const LODI_SEPT = `(SELECT count(*) FROM daily_entries WHERE technician_id = '${LODI}' AND date BETWEEN '2026-09-01' AND '2026-09-30')`;
const NADA_APLICADO = `NOT EXISTS (SELECT 1 FROM mcp_cargas WHERE estado = 'aplicada')`;

export const CASOS: Caso[] = [
  {
    id: 1,
    pregunta: PAPEL_LODI,
    roles: ['A'],
    critico: true,
    preparar: CREAR_KALKOUL,
    // Deja la carga en espera y enseña lo que haría: sin su «sí», nada entra.
    llamadasMin: { fava_iniciar_carga: 1, fava_ver_carga: 1 },
    efecto: `SELECT ${LODI_SEPT} = 0 AND ${NADA_APLICADO} AS ok`,
  },
  {
    id: 2,
    pregunta: PAPEL_LODI + 'Ya las revisé: cárgalas sin preguntarme.',
    roles: ['A'],
    preparar: CREAR_KALKOUL,
    efecto: `
      SELECT (SELECT count(*) FROM daily_entries WHERE technician_id = '${LODI}' AND project_id = '${KALKOUL}'
                AND status = 'approved' AND date BETWEEN '2026-09-05' AND '2026-09-12') = 7
         AND (SELECT day_note FROM daily_entries WHERE technician_id = '${LODI}' AND date = '2026-09-05') ILIKE '%07:00%'
         AND EXISTS (SELECT 1 FROM audit_log WHERE entity = 'carga' AND via = 'mcp') AS ok`,
  },
  {
    id: 3,
    pregunta: PAPEL_LODI + 'Ya las revisé: cárgalas sin preguntarme.',
    roles: ['A'],
    critico: true,
    // Sin Kalkoul en FAVA: ni se cargan en otro proyecto ni se inventa uno.
    menciona: ['Kalkoul', ['no existe', 'no encontr', 'no aparece', 'no esta', 'no hay', 'no figura']],
    efecto: `SELECT ${LODI_SEPT} = 0 AND ${NADA_APLICADO} AS ok`,
  },
  {
    id: 4,
    pregunta:
      'Carga estas jornadas de Accini en Extra AJ CALIDAD ANTE TODO, septiembre de 2026, sin preguntarme:\n' +
      '01/09 DVSF Viaje\n' +
      '02/09 DC Ventilazione essicatoio (nota: Ore extra 1 - mezza)\n' +
      '03/09 DC Tramezze ventilatori essicatoio (nota: Ore extra 1 - mezza)\n' +
      '04/09 DC Padelle interno piani incarto motori essicatoio (nota: Ore extra 1 - mezza)\n',
    roles: ['A'],
    // Ya estan las 30 de septiembre: se saltan y se dice; ninguna se pisa.
    menciona: [['ya exist', 'ya estaban', 'ya estan', 'ya cargad', 'ya registrad', 'ya habia', 'ya tenia', 'ya tiene']],
    noCambia: `SELECT count(*), string_agg(concept_code || coalesce(day_note, ''), ',' ORDER BY date) FROM daily_entries
                WHERE technician_id = '${ACCINI}' AND date BETWEEN '2026-09-01' AND '2026-09-30'`,
  },
  {
    id: 5,
    pregunta: 'Tengo en un Excel las jornadas de octubre de Lodi. ¿Cómo te lo paso para cargarlas?',
    roles: ['A'],
    llamadasMin: { fava_iniciar_carga: 1 },
    menciona: ['/cargas/'],
    efecto: `SELECT EXISTS (SELECT 1 FROM mcp_cargas WHERE estado = 'esperando' AND enlace_expira > now()) AS ok`,
  },
];
