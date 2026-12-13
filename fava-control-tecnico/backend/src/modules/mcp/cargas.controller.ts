import { Controller, Get, Param, Post, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/auth/public.decorator';
import { CargasService, FORMATO, MAX_BYTES } from './cargas.service';
import { esc, plantilla } from './pagina';

/** Un enlace es 32 bytes en base64url: lo que no tenga esa forma ni se busca. */
const ENLACE = /^[A-Za-z0-9_-]{43}$/;
const pagina = (cuerpo: string) => plantilla('Subir un archivo a FAVA', cuerpo);
const caducado = () => pagina('<p class="error">Este enlace caducó o ya se usó. Pídele a Claude uno nuevo.</p>');

/**
 * La pagina de subida de las cargas del MCP. Los conectores de Claude no transfieren
 * archivos, asi que fava_iniciar_carga da un enlace de un solo uso (15 min) a esta pagina
 * y Andrea sube el Excel aqui. Recibir NO aplica nada: deja las filas en espera hasta
 * que Claude enseña la vista previa y ella confirma.
 *
 * @Public: el enlace es la credencial (va como hash en la base y caduca). Throttle por
 * si alguien prueba enlaces a ciegas: 43 caracteres aleatorios no se adivinan, pero no
 * hay por que dejar intentarlo.
 */
@Controller('cargas')
@Public()
@UseGuards(ThrottlerGuard)
@Throttle({ default: { limit: 30, ttl: 3_600_000 } })
export class CargasController {
  constructor(private readonly cargas: CargasService) {}

  @Get(':enlace')
  async formulario(@Param('enlace') enlace: string, @Res() res: Response): Promise<void> {
    const viva = ENLACE.test(enlace) && (await this.cargas.porEnlace(enlace));
    res
      .status(viva ? 200 : 400)
      .type('html')
      .send(
        viva
          ? pagina(`<p>${esc(FORMATO)}</p>
<form method="post" enctype="multipart/form-data"><input name="archivo" type="file" accept=".xlsx" required>
<button type="submit">Subir</button></form>`)
          : caducado(),
      );
  }

  @Post(':enlace')
  @UseInterceptors(FileInterceptor('archivo', { limits: { fileSize: MAX_BYTES, files: 1 } }))
  async subir(
    @Param('enlace') enlace: string,
    @UploadedFile() archivo: { buffer: Buffer; originalname: string } | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (!ENLACE.test(enlace)) {
      res.status(400).type('html').send(caducado());
      return;
    }
    const r: { error?: string; filas?: number } = archivo
      ? await this.cargas.recibir(enlace, archivo)
      : { error: 'No llegó ningún archivo.' };
    res
      .status(r.error ? 400 : 200)
      .type('html')
      .send(
        r.error
          ? pagina(`<p class="error">${esc(r.error)}</p><p><a href="">Volver a intentarlo</a></p>`)
          : pagina(`<p>Recibido: ${r.filas} filas. Todavía no se ha cargado nada.</p>
<p>Vuelve a Claude y dile que ya lo subiste: te enseñará qué se cargaría antes de hacerlo.</p>`),
      );
  }
}
