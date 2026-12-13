import { Logger, Module, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { DevAuthModule } from '../../common/auth/dev-auth.module';
import { jwksProvider } from '../../common/auth/jwks.provider';
import { env } from '../../config/env';
import { DailyEntriesModule } from '../daily-entries/daily-entries.module';
import { KpisModule } from '../kpis/kpis.module';
import { LiquidacionModule } from '../liquidacion/liquidacion.module';
import { ProjectsModule } from '../projects/projects.module';
import { TechniciansModule } from '../technicians/technicians.module';
import { WeeklyNotesModule } from '../weekly-notes/weekly-notes.module';
import { CambiosService } from './cambios.service';
import { CargasController } from './cargas.controller';
import { CargasService } from './cargas.service';
import { InformesController } from './informes.controller';
import { InformesService } from './informes.service';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpController } from './mcp.controller';
import { OauthProvider } from './oauth';
import { OauthController } from './oauth.controller';

/**
 * El servidor MCP y su OAuth. app.module lo importa SOLO con MCP_ENABLED=true; apagado
 * no hay rutas (404) ni providers.
 */
@Module({
  imports: [
    // Los modulos cuyos servicios leen las herramientas. AuditService y PrismaService son globales.
    TechniciansModule,
    ProjectsModule,
    DailyEntriesModule,
    WeeklyNotesModule,
    KpisModule,
    LiquidacionModule,
    // El login del OAuth es el de la app: con el de desarrollo encendido, su servicio.
    ...(env.DEV_AUTH_ENABLED ? [DevAuthModule] : []),
  ],
  controllers: [McpController, OauthController, CargasController, InformesController],
  // jwksProvider otra vez aqui: el de app.module no se exporta, y OauthProvider verifica
  // el id_token de Entra con las mismas claves (y el mismo override en tests).
  providers: [McpAuthGuard, OauthProvider, jwksProvider, CambiosService, CargasService, InformesService],
})
export class McpModule implements OnModuleInit {
  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly oauth: OauthProvider,
  ) {}

  onModuleInit(): void {
    // Las rutas del protocolo OAuth las pone el SDK, en la raiz como pide la especificacion:
    // /authorize, /token, /register, /revoke y los dos /.well-known. Express puro, fuera
    // de los guards de Nest: son publicas por definicion, y llevan su propio rate limit.
    this.adapter.httpAdapter.getInstance().use(
      mcpAuthRouter({
        provider: this.oauth,
        issuerUrl: new URL(this.oauth.base),
        resourceServerUrl: new URL(this.oauth.recurso),
        resourceName: 'FAVA Control Técnico',
      }),
    );
    if (env.MCP_DEV_TOKEN)
      // En warn, como DevAuth: quien lea el arranque tiene que ver que hay un token fijo.
      new Logger('Mcp').warn(
        'MCP_DEV_TOKEN configurado — /mcp acepta tambien el token fijo de desarrollo. ' +
          'Retirarlo cuando Andrea conecte por OAuth.',
      );
  }
}
