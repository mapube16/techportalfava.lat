import { Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { AuditService } from '../../common/audit/audit.service';
import { Public } from '../../common/auth/public.decorator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DailyEntriesService } from '../daily-entries/daily-entries.service';
import { FusionService } from '../projects/fusion.service';
import { KpisService } from '../kpis/kpis.service';
import { ProjectsService } from '../projects/projects.service';
import { TechniciansService } from '../technicians/technicians.service';
import { WeeklyNotesService } from '../weekly-notes/weekly-notes.service';
import { CambiosService } from './cambios.service';
import { CargasService } from './cargas.service';
import { InformesService } from './informes.service';
import { McpAuthGuard } from './mcp-auth.guard';
import { type Dependencias, crearServidorMcp } from './servidor';

/**
 * Streamable HTTP SIN sesion, como el ejemplo stateless del SDK: cada POST trae su
 * mensaje JSON-RPC completo y lo atienden un servidor y un transporte nuevos. No hay
 * nada que guardar entre peticiones ni que limpiar si el cliente desaparece.
 *
 * @Public solo apaga EntraGuard: el MCP no trae un token de Entra sino el suyo, y lo
 * valida McpAuthGuard.
 */
@Controller('mcp')
@Public()
@UseGuards(McpAuthGuard)
export class McpController {
  private readonly d: Dependencias;

  constructor(
    prisma: PrismaService,
    tecnicos: TechniciansService,
    proyectos: ProjectsService,
    jornadas: DailyEntriesService,
    notas: WeeklyNotesService,
    kpis: KpisService,
    auditoria: AuditService,
    fusion: FusionService,
    cambios: CambiosService,
    cargas: CargasService,
    informes: InformesService,
  ) {
    this.d = { prisma, tecnicos, proyectos, jornadas, notas, kpis, auditoria, fusion, cambios, cargas, informes };
  }

  @Post()
  async atender(@Req() req: Request, @Res() res: Response): Promise<void> {
    const server = crearServidorMcp(req.mcpUser!, this.d);
    // JSON y no un stream SSE: las herramientas responden de una vez.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => void server.close()); // cierra tambien el transporte
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  /** Sin sesion no hay stream del servidor que abrir: 405, que el cliente entiende. */
  @Get()
  sinStream(@Res() res: Response): void {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  }
}
