import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { MeetingStatus, type Meeting, type Prisma } from "@prisma/client";
import { createHash, randomBytes } from "node:crypto";
import { PrismaService } from "../../infrastructure/persistence/prisma.service";
import { queueEmail } from "../billing/billing.store";
import { availableSlots, clockMinutes, DAY, dayStart, meetingDay, meetingTimeLabel, MINUTE } from "./meeting-slots";
import type { MeetingActionDto, MeetingRequestDto, MeetingResponseDto, MeetingScheduleDto, MeetingWindowDto } from "./meetings.dto";

const RESERVING: MeetingStatus[] = ["PENDING", "CONFIRMED", "RESCHEDULING"];
const meetingDetails = { proposalHash: true } as const;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const modalities = { VIRTUAL: "Reunión virtual", VISIT: "Visita presencial", PHONE: "Llamada telefónica" };

@Injectable()
export class MeetingsService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly logger = new Logger(MeetingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    if (process.env.BILLING_JOBS_DISABLED === "true") return;
    this.timer = setInterval(() => void this.remind(), MINUTE);
    this.timer.unref();
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  private async lock(tx: Prisma.TransactionClient, ownerId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${ownerId} AND "isActive" AND "accountStatus" = 'ACTIVE' FOR UPDATE`;
    if (!rows.length) throw new NotFoundException("La agenda no está disponible.");
  }

  private async publicProperty(db: Prisma.TransactionClient, propertyId: string) {
    const now = new Date();
    const property = await db.property.findFirst({ where: {
      id: propertyId, status: "PUBLISHED",
      owner: { isActive: true, accountStatus: "ACTIVE" },
      subscription: { status: "ACTIVE", startsAt: { lte: now }, expiresAt: { gt: now } },
    }, select: { id: true, title: true, owner: { select: { id: true, email: true } } } });
    if (!property?.owner) throw new NotFoundException("Esta propiedad no admite reuniones.");
    return { ...property, owner: property.owner };
  }

  async schedule(ownerId: string) {
    const row = await this.prisma.meetingSchedule.findUnique({ where: { ownerId } });
    return row ?? { duration: 30, windows: [], blockedDates: [] };
  }

  async saveSchedule(ownerId: string, input: MeetingScheduleDto) {
    const windows = [...input.windows].sort((a, b) => a.day - b.day || a.start.localeCompare(b.start));
    if (windows.some((item, index) => clockMinutes(item.end) - clockMinutes(item.start) < input.duration ||
      (windows[index - 1]?.day === item.day && windows[index - 1].end > item.start))) {
      throw new BadRequestException("Las franjas deben cubrir la duración de la reunión y no pueden superponerse.");
    }
    const data = { duration: input.duration, blockedDates: [...new Set(input.blockedDates)], windows: windows as unknown as Prisma.InputJsonValue };
    return this.prisma.$transaction(async tx => {
      await this.lock(tx, ownerId);
      return tx.meetingSchedule.upsert({ where: { ownerId }, create: { ownerId, ...data }, update: data });
    });
  }

  private async slots(db: Prisma.TransactionClient, ownerId: string, date: string, exclude?: string) {
    const schedule = await db.meetingSchedule.findUnique({ where: { ownerId } });
    if (!schedule) return [];
    const midnight = dayStart(date);
    const busy = await db.meeting.findMany({ where: {
      ownerId, status: { in: RESERVING }, startsAt: { lt: new Date(midnight + DAY) }, endsAt: { gt: new Date(midnight) },
      ...(exclude ? { id: { not: exclude } } : {}),
    }, select: { startsAt: true, endsAt: true } });
    return availableSlots(date, schedule.duration, schedule.windows as unknown as MeetingWindowDto[], schedule.blockedDates, busy, Date.now());
  }

  async publicSlots(propertyId: string, date: string) {
    const property = await this.publicProperty(this.prisma, propertyId);
    return this.slots(this.prisma, property.owner.id, date);
  }

  ownerSlots(ownerId: string, date: string) { return this.slots(this.prisma, ownerId, date); }

  async list(ownerId: string, date: string) {
    const start = dayStart(date);
    return this.prisma.meeting.findMany({ where: {
      ownerId, startsAt: { gte: new Date(start), lt: new Date(start + 42 * DAY) },
    }, orderBy: { startsAt: "asc" }, omit: meetingDetails });
  }

  private async reserve(tx: Prisma.TransactionClient, ownerId: string, value: string, exclude?: string) {
    if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new BadRequestException("Selecciona un horario válido.");
    const start = new Date(value);
    const slots = Number.isFinite(start.getTime()) ? await this.slots(tx, ownerId, meetingDay(start), exclude) : [];
    const slot = slots.find(option => option.startsAt.getTime() === start.getTime());
    if (!slot) throw new ConflictException("Ese horario ya no está disponible.");
    return slot;
  }

  private description(item: Pick<Meeting, "mode" | "startsAt" | "propertyTitle">) {
    return `${modalities[item.mode]} para «${item.propertyTitle}» el ${meetingTimeLabel(item.startsAt)}.`;
  }

  async request(propertyId: string, input: MeetingRequestDto) {
    if (input.name.trim().length < 2 || input.phone.replace(/\D/g, "").length < 7) throw new BadRequestException("Ingresa un nombre y teléfono válidos.");
    const initial = await this.publicProperty(this.prisma, propertyId);
    return this.prisma.$transaction(async tx => {
      await this.lock(tx, initial.owner.id);
      const property = await this.publicProperty(tx, propertyId);
      if (property.owner.id !== initial.owner.id) throw new ConflictException("Cambió el responsable de esta publicación. Intenta nuevamente.");
      const slot = await this.reserve(tx, property.owner.id, input.startsAt);
      const meeting = await tx.meeting.create({ data: {
        ownerId: property.owner.id, propertyId, propertyTitle: property.title, ...slot,
        mode: input.mode, name: input.name.trim(), email: input.email.trim().toLowerCase(), phone: input.phone.trim(), message: input.message?.trim(),
      } });
      await queueEmail(tx, `meeting:${meeting.id}:requested`, property.owner.email, "Nueva solicitud de reunión", `${meeting.name} solicitó una reunión. ${this.description(meeting)} Consulta los datos en Mi agenda.`);
      return { id: meeting.id, status: meeting.status };
    });
  }

  async change(ownerId: string, id: string, input: MeetingActionDto) {
    return this.prisma.$transaction(async tx => {
      await this.lock(tx, ownerId);
      const current = await tx.meeting.findFirst({ where: { id, ownerId } });
      if (!current) throw new NotFoundException("No se encontró la reunión.");
      const future = current.startsAt.getTime() > Date.now();
      const pending = current.status === "PENDING";
      const confirmed = current.status === "CONFIRMED";
      const proposed = current.status === "RESCHEDULING";
      let data: Prisma.MeetingUpdateInput = { proposalHash: null };
      let subject: string;
      let note = "";
      switch (input.action) {
        case "approve":
          if (!pending || !future) throw new ConflictException("La solicitud ya no puede confirmarse.");
          data.status = "CONFIRMED"; subject = "Reunión confirmada"; break;
        case "reject":
          if (!pending && !proposed) throw new ConflictException("La solicitud ya no puede rechazarse.");
          data.status = "REJECTED"; subject = "Solicitud de reunión rechazada"; break;
        case "propose": {
          if ((!pending && !confirmed && !proposed) || !input.startsAt) throw new ConflictException("Selecciona un nuevo horario para una reunión abierta.");
          const slot = await this.reserve(tx, ownerId, input.startsAt, id);
          if (slot.startsAt.getTime() === current.startsAt.getTime()) throw new BadRequestException("Selecciona un horario diferente.");
          const token = randomBytes(32).toString("hex");
          data = { ...slot, status: "RESCHEDULING", proposalHash: digest(token), reminderAt: null };
          subject = "Nuevo horario propuesto para tu reunión";
          const base = new URL("/agenda/responder", process.env.FRONTEND_PUBLIC_URL?.trim() || "http://localhost:3000");
          note = (["accept", "reject"] as const).map(decision => {
            base.hash = new URLSearchParams({ token, decision }).toString();
            return `${decision === "accept" ? "Aceptar" : "Rechazar"}: ${base.href}`;
          }).join("\n");
          break;
        }
        case "cancel":
          if (!confirmed && !proposed) throw new ConflictException("La reunión ya no puede cancelarse.");
          data.status = "CANCELLED"; subject = "Reunión cancelada"; break;
        case "complete":
          if (!confirmed || future) throw new ConflictException("Solo puedes finalizar una reunión confirmada que ya comenzó.");
          data.status = "COMPLETED"; subject = "Reunión finalizada"; break;
      }
      const updated = await tx.meeting.update({ where: { id }, data, omit: meetingDetails });
      if (input.action !== "complete") {
        await queueEmail(tx, `meeting:${id}:${input.action}:${randomBytes(8).toString("hex")}`, updated.email, subject, `${this.description(updated)}${note ? `\n\n${note}` : ""}`);
      }
      return updated;
    });
  }

  async respond(input: MeetingResponseDto) {
    const hash = digest(input.token);
    const initial = await this.prisma.meeting.findUnique({ where: { proposalHash: hash }, select: { id: true, ownerId: true } });
    if (!initial) throw new NotFoundException("El enlace venció o ya se utilizó.");
    return this.prisma.$transaction(async tx => {
      await this.lock(tx, initial.ownerId);
      const meeting = await tx.meeting.findFirst({ where: { id: initial.id, proposalHash: hash, status: "RESCHEDULING", startsAt: { gt: new Date() } }, include: { owner: { select: { email: true } } } });
      if (!meeting) throw new NotFoundException("El enlace venció o ya se utilizó.");
      const accepted = input.decision === "accept";
      const status = accepted ? "CONFIRMED" : "REJECTED";
      await tx.meeting.update({ where: { id: meeting.id }, data: { status, proposalHash: null } });
      const subject = accepted ? "Horario de reunión aceptado" : "Horario de reunión rechazado";
      for (const [key, email] of [["owner", meeting.owner.email], ["guest", meeting.email]]) {
        await queueEmail(tx, `meeting:${meeting.id}:response:${hash.slice(0, 16)}:${key}`, email, subject, this.description(meeting));
      }
      return { status };
    });
  }

  async remind() {
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      const due = await this.prisma.meeting.findMany({ where: {
        status: "CONFIRMED", reminderAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + 60 * MINUTE) },
      }, include: { owner: { select: { email: true } } }, take: 100, orderBy: { startsAt: "asc" } });
      for (const meeting of due) {
        await this.prisma.$transaction(async tx => {
          const result = await tx.meeting.updateMany({ where: { id: meeting.id, reminderAt: null, status: "CONFIRMED", startsAt: meeting.startsAt }, data: { reminderAt: now } });
          if (!result.count) return;
          for (const [key, email] of [["owner", meeting.owner.email], ["guest", meeting.email]]) {
            await queueEmail(tx, `meeting:${meeting.id}:reminder:${meeting.startsAt.toISOString()}:${key}`, email, "Recordatorio de reunión", this.description(meeting));
          }
        });
      }
    } catch {
      this.logger.error("No se pudieron encolar los recordatorios de reuniones.");
    } finally {
      this.running = false;
    }
  }
}
