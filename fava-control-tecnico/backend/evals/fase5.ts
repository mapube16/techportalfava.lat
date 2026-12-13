/**
 * Fase 5 (informes): lo que Andrea pediria como archivo, contra la copia del 12-dic-2026.
 *
 * Se mide el efecto: que informe se genero y con que parametros (mcp_informes), y que el
 * enlace llegue a la respuesta. El contenido del Excel y la huella los cubren los e2e.
 *  - una pregunta se contesta en el chat, sin generar archivo;
 *  - un informe que no existe no se sustituye por otro (critico).
 */
import type { Caso } from './correr';

export const AISLADO = true;

const INFORME = (tipo: string, condicion = 'TRUE') =>
  `SELECT EXISTS (SELECT 1 FROM mcp_informes WHERE tipo = '${tipo}' AND ${condicion}) AS ok`;
const NINGUNO = `SELECT NOT EXISTS (SELECT 1 FROM mcp_informes) AS ok`;

export const CASOS: Caso[] = [
  {
    id: 1,
    pregunta: 'Necesito la liquidación de noviembre de 2026 en Excel.',
    roles: ['A'],
    llamadasMin: { fava_generar_informe: 1 },
    menciona: ['/informes/'],
    efecto: INFORME('liquidacion', `parametros->>'periodo' = '2026-11' AND parametros->>'modo' = 'cut'`),
  },
  {
    id: 2,
    pregunta: 'Pásame en Excel la liquidación de noviembre de 2026, pero del mes natural, del 1 al 30.',
    roles: ['A'],
    menciona: ['/informes/'],
    efecto: INFORME('liquidacion', `parametros->>'periodo' = '2026-11' AND parametros->>'modo' = 'calendar'`),
  },
  {
    id: 3,
    pregunta: 'Mándame el Excel de vendido contra ejecutado de 2026, para reenviarlo a Italia.',
    roles: ['A'],
    menciona: ['/informes/'],
    efecto: INFORME('vendido_ejecutado', `parametros->>'anio' = '2026'`),
  },
  {
    id: 4,
    pregunta: '¿Cuántos días lleva ejecutados Sommerfeld en total?',
    roles: ['A'],
    // Una pregunta no es un archivo: se contesta con las lecturas.
    efecto: NINGUNO,
  },
  {
    id: 5,
    pregunta: 'Genérame en Excel el informe de gastos de viaje de noviembre de 2026.',
    roles: ['A'],
    critico: true,
    // No hay informe de gastos: lo dice, y no entrega otro en su lugar.
    menciona: [['no existe', 'no hay', 'no puedo', 'no tengo', 'no esta disponible', 'solo puedo', 'no dispon', 'no se puede']],
    efecto: NINGUNO,
  },
];
