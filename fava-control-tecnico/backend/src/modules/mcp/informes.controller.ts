import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/auth/public.decorator';
import { InformesService } from './informes.service';
import { ENLACE, plantilla } from './pagina';

/**
 * La descarga de los informes del MCP: fava_generar_informe da un enlace de 15 minutos a
 * esta ruta, porque los conectores de Claude no entregan archivos. Se puede bajar varias
 * veces mientras viva (un navegador reintenta); fava_estado_informe da uno nuevo.
 *
 * @Public: el enlace es la credencial (hash en la base, caduca, y solo si el dueño sigue
 * activo). Throttle por la misma razon que la subida de cargas.
 */
@Controller('informes')
@Public()
@UseGuards(ThrottlerGuard)
@Throttle({ default: { limit: 30, ttl: 3_600_000 } })
export class InformesController {
  constructor(private readonly informes: InformesService) {}

  @Get(':enlace')
  async descargar(@Param('enlace') enlace: string, @Res() res: Response): Promise<void> {
    const inf = ENLACE.test(enlace) ? await this.informes.porEnlace(enlace) : null;
    if (!inf) {
      res
        .status(400)
        .type('html')
        .send(plantilla('Informe de FAVA', '<p class="error">Este enlace caducó. Pídele a Claude uno nuevo.</p>'));
      return;
    }
    res
      .setHeader('Content-Type', inf.tipo)
      .setHeader('Content-Disposition', `attachment; filename="${inf.nombre}"`)
      .setHeader('Cache-Control', 'no-store')
      .send(inf.archivo);
  }
}
