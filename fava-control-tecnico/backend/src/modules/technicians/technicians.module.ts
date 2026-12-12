import { Module } from '@nestjs/common';
import { NotificationsService } from '../../common/notifications/notifications.service';
import { WeeklyNotesModule } from '../weekly-notes/weekly-notes.module';
import { TechniciansController } from './technicians.controller';
import { TechniciansService } from './technicians.service';

@Module({
  imports: [WeeklyNotesModule],
  controllers: [TechniciansController],
  providers: [TechniciansService, NotificationsService],
  // El MCP lee el maestro con el mismo servicio que la pantalla.
  exports: [TechniciansService],
})
export class TechniciansModule {}
