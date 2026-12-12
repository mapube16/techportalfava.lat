import { Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { Public } from '../../common/auth/public.decorator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TechniciansService } from '../technicians/technicians.service';
import { McpAuthGuard } from './mcp-auth.guard';
import { crearServidorMcp } from './servidor';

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
  constructor(
    private readonly prisma: PrismaService,
    private readonly tecnicos: TechniciansService,
  ) {}

  @Post()
  async atender(@Req() req: Request, @Res() res: Response): Promise<void> {
    const server = crearServidorMcp(req.mcpUser!, { prisma: this.prisma, tecnicos: this.tecnicos });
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
