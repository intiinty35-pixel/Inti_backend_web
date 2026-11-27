import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/persistence/prisma.service";

const DAY_MS = 86_400_000;
const BATCH = 5000;
/** Eventos que el sitio usa para mostrar datos (p. ej. la fecha de publicación); nunca se borran. */
const KEEP_ACTIONS = ["PUBLICATION_APPROVED", "PROJECT_PUBLICATION_APPROVED"];

/**
 * Evita que la tabla de auditoría crezca sin límite: borra los registros con más de AUDIT_RETENTION_DAYS días
 * (7 por defecto, es decir, solo se conserva la última semana). Con AUDIT_RETENTION_DAYS=0 queda desactivado.
 */
@Injectable()
export class AuditRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuditRetentionService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  static retentionDays() {
    const value = Number.parseInt(process.env.AUDIT_RETENTION_DAYS ?? "7", 10);
    return Number.isFinite(value) && value >= 0 ? value : 7;
  }

  onApplicationBootstrap() {
    if (process.env.AUDIT_PURGE_DISABLED === "true" || AuditRetentionService.retentionDays() === 0) return;
    // Cada 24 horas: así nunca hay datos de más de una semana, sin esperar a un día fijo.
    this.timer = setInterval(() => void this.purge(), DAY_MS);
    this.timer.unref();
    setTimeout(() => void this.purge(), 60_000).unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async purge(now = new Date()): Promise<number> {
    const days = AuditRetentionService.retentionDays();
    if (days === 0 || this.running) return 0;
    this.running = true;
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    let total = 0;
    try {
      for (;;) {
        // Por lotes, para no bloquear la base con un único borrado enorme.
        const removed = await this.prisma.$executeRaw`
          DELETE FROM billing_audit WHERE id IN (
            SELECT id FROM billing_audit WHERE "createdAt" < ${cutoff} AND action <> ALL(${KEEP_ACTIONS}) LIMIT ${BATCH}
          )`;
        total += removed;
        if (removed < BATCH) break;
      }
      if (total > 0) this.logger.log(`Auditoría: se eliminaron ${total} registros anteriores a ${days} días.`);
    } catch (error) {
      this.logger.error(`No se pudo depurar la auditoría: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
    return total;
  }
}
