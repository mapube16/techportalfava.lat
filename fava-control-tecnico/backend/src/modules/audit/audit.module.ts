import { Global, Module } from '@nestjs/common';
import { AuditService } from '../../common/audit/audit.service';
import { AuditController } from './audit.controller';

/**
 * Global, como `PrismaModule`: todo servicio que escribe datos deja rastro, y antes
 * cada modulo se declaraba su propia copia de `AuditService` en `providers`.
 */
@Global()
@Module({
  controllers: [AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
