import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/persistence/prisma.service";
import { NotificationsService } from "../notifications/application/notifications.service";

export type ListingKind = "PROPERTY" | "PROJECT";
export type ModerationAction = "PAUSE" | "RESUME" | "DISABLE";

interface Listing { id: string; title: string; status: string; ownerId: string | null }

const COPY: Record<ListingKind, { noun: string; pausedTitle: string; url: string }> = {
  PROPERTY: { noun: "propiedad", pausedTitle: "Tu propiedad fue pausada", url: "/account/properties" },
  PROJECT: { noun: "proyecto", pausedTitle: "Tu proyecto fue pausado", url: "/projects/manage" },
};

/** Acciones del administrador sobre cualquier publicación: pausar, reactivar, deshabilitar y avisar al dueño. */
@Injectable()
export class ModerationService {
  constructor(private readonly prisma: PrismaService, private readonly notifications: NotificationsService) {}

  private async find(kind: ListingKind, id: string): Promise<Listing> {
    const found = kind === "PROPERTY"
      ? await this.prisma.property.findUnique({ where: { id }, select: { id: true, title: true, status: true, ownerId: true } })
      : await this.prisma.project.findUnique({ where: { id }, select: { id: true, name: true, status: true, ownerId: true } });
    if (!found) throw new NotFoundException(kind === "PROPERTY" ? "Propiedad no encontrada." : "Proyecto no encontrado.");
    return { id: found.id, title: "title" in found ? found.title : found.name, status: found.status, ownerId: found.ownerId };
  }

  private setStatus(kind: ListingKind, id: string, status: string) {
    return kind === "PROPERTY"
      ? this.prisma.property.update({ where: { id }, data: { status }, select: { status: true } })
      : this.prisma.project.update({ where: { id }, data: { status }, select: { status: true } });
  }

  async moderate(kind: ListingKind, id: string, actorId: string, action: ModerationAction, reason?: string) {
    const listing = await this.find(kind, id);
    const copy = COPY[kind];
    const why = reason?.trim() || undefined;

    let result: { status: string };
    let title: string;
    let message: string;
    if (action === "PAUSE") {
      if (listing.status !== "PUBLISHED") throw new ConflictException(`Solo se puede pausar un ${copy.noun} publicado.`);
      result = await this.setStatus(kind, id, "PAUSED");
      title = copy.pausedTitle;
      message = `«${listing.title}» dejó de mostrarse temporalmente.${why ? ` Motivo: ${why}` : ""}`;
    } else if (action === "RESUME") {
      if (listing.status !== "PAUSED") throw new ConflictException(`Solo se puede reactivar un ${copy.noun} pausado.`);
      if (!listing.ownerId) throw new ConflictException("La publicación no tiene responsable asignado.");
      const now = new Date();
      const plan = await this.prisma.subscription.findFirst({ where: { userId: listing.ownerId, status: "ACTIVE", startsAt: { lte: now }, expiresAt: { gt: now } }, select: { id: true } });
      if (!plan) throw new ConflictException("El responsable no tiene un plan vigente. Reactivarlo no es posible hasta que renueve su plan.");
      result = await this.setStatus(kind, id, "PUBLISHED");
      title = kind === "PROPERTY" ? "Tu propiedad volvió a publicarse" : "Tu proyecto volvió a publicarse";
      message = `«${listing.title}» ya está visible otra vez.`;
    } else {
      if (!why || why.length < 3) throw new BadRequestException("Indica el motivo para deshabilitar la publicación.");
      if (listing.status === "DRAFT" || listing.status === "REJECTED") throw new ConflictException("La publicación ya está deshabilitada.");
      // Una propiedad queda "rechazada" y un proyecto vuelve a borrador: en ambos casos el dueño debe corregir y pedir su publicación otra vez.
      result = await this.setStatus(kind, id, kind === "PROPERTY" ? "REJECTED" : "DRAFT");
      title = kind === "PROPERTY" ? "Tu propiedad fue deshabilitada" : "Tu proyecto fue deshabilitado";
      message = `«${listing.title}» fue deshabilitada. Motivo: ${why}. Corrígela y vuelve a solicitar su publicación.`;
    }

    await this.notifications.notify({ userId: listing.ownerId, actorId, type: "SYSTEM", title, message, actionUrl: copy.url, entityType: kind, entityId: id });
    return { id, status: result.status, notified: Boolean(listing.ownerId) };
  }

  async notifyOwner(kind: ListingKind, id: string, actorId: string, text: string) {
    const listing = await this.find(kind, id);
    const message = text.trim();
    if (message.length < 3) throw new BadRequestException("Escribe el mensaje que quieres enviar.");
    if (!listing.ownerId) throw new ConflictException("La publicación no tiene responsable asignado.");
    await this.notifications.notify({
      userId: listing.ownerId, actorId, type: "SYSTEM", title: `Aviso sobre «${listing.title}»`, message,
      actionUrl: COPY[kind].url, entityType: kind, entityId: id,
    });
    return { id, notified: true };
  }
}
