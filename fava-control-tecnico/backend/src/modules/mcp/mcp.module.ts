import { Logger, Module } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { DailyEntriesModule } from '../daily-entries/daily-entries.module';
import { KpisModule } from '../kpis/kpis.module';
import { ProjectsModule } from '../projects/projects.module';
import { TechniciansModule } from '../technicians/technicians.module';
import { WeeklyNotesModule } from '../weekly-notes/weekly-notes.module';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpController } from './mcp.controller';

/**
 * El servidor MCP. app.module lo importa SOLO con MCP_ENABLED=true; apagado no hay
 * ruta (404) ni provider.
 */
@Module({
  // Los modulos cuyos servicios leen las herramientas. AuditService y PrismaService son globales.
  imports: [TechniciansModule, ProjectsModule, DailyEntriesModule, WeeklyNotesModule, KpisModule],
  controllers: [McpController],
  providers: [McpAuthGuard],
})
export class McpModule implements OnModuleInit {
  onModuleInit(): void {
    // En warn, como DevAuth: quien lea el arranque tiene que ver que hay un token fijo.
    new Logger('Mcp').warn(
      'MCP_ENABLED=true — POST /mcp activo con el token fijo de desarrollo (MCP_DEV_TOKEN). ' +
        'Solo para local: se retira con el OAuth propio.',
    );
  }
}
