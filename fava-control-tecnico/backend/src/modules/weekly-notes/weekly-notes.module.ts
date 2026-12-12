import { Module } from '@nestjs/common';
import { NotificationsService } from '../../common/notifications/notifications.service';
import { WeeklyNotesController } from './weekly-notes.controller';
import { WeeklyNotesService } from './weekly-notes.service';

@Module({
  controllers: [WeeklyNotesController],
  // Sin `NotificationsModule`: el servicio compartido se lista en `providers` del que
  // lo usa. `AuditService` no hace falta: lo exporta `AuditModule`, que es global.
  providers: [WeeklyNotesService, NotificationsService],
  exports: [WeeklyNotesService],
})
export class WeeklyNotesModule {}
