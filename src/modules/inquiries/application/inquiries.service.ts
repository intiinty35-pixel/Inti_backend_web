import { BadRequestException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { PrismaService } from "../../../infrastructure/persistence/prisma.service";
import { NotificationsService } from "../../notifications/application/notifications.service";
import type { CreateInquiryDto } from "../presentation/create-inquiry.dto";

@Injectable()
export class InquiriesService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async create(input: CreateInquiryDto) {
    const { ownerId, title, slug, recipient } = await this.resolveOwner(input.listingType, input.listingId);
    const inquiry = await this.prisma.inquiry.create({
      data: {
        listingType: input.listingType,
        listingId: input.listingId,
        ownerId,
        senderName: normalize(input.name),
        senderEmail: normalize(input.email).toLowerCase(),
        senderPhone: normalize(input.phone),
        message: normalize(input.message),
      },
    });
    await this.emailOwner(inquiry.id, recipient, title, input.listingType, slug, input);
    await this.notifications?.notify({
      userId: ownerId,
      type: "INQUIRY_RECEIVED",
      title: "Nueva consulta",
      message: `${normalize(input.name)} preguntó por «${title}».`,
      actionUrl: "/mi-cuenta/consultas",
      entityType: "INQUIRY",
      entityId: inquiry.id,
    });
    return inquiry;
  }

  async listMine(userId: string) {
    const inquiries = await this.prisma.inquiry.findMany({
      where: { ownerId: userId },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    const propertyIds = inquiries.filter((item) => item.listingType === "PROPERTY").map((item) => item.listingId);
    const projectIds = inquiries.filter((item) => item.listingType === "PROJECT").map((item) => item.listingId);
    const properties = await this.prisma.property.findMany({ where: { id: { in: propertyIds } }, select: { id: true, title: true } });
    const projects = await this.prisma.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, name: true } });
    const listingNames = new Map([
      ...properties.map((item) => [item.id, item.title] as const),
      ...projects.map((item) => [item.id, item.name] as const),
    ]);
    return inquiries.map((item) => ({ ...item, listingName: listingNames.get(item.listingId) ?? "Publicación eliminada" }));
  }

  async setReadStatus(id: string, userId: string, read: boolean) {
    await this.prisma.inquiry.updateMany({
      where: { id, ownerId: userId },
      data: { status: read ? "READ" : "NEW", readAt: read ? new Date() : null },
    });
    const inquiry = await this.prisma.inquiry.findFirst({ where: { id, ownerId: userId } });
    if (!inquiry) throw new NotFoundException("No se encontró esta consulta en tu bandeja.");
    return inquiry;
  }

  /** Pone el correo en la bandeja de salida; un worker lo entrega con Brevo. Un fallo aquí no debe perder la consulta. */
  private async emailOwner(inquiryId: string, recipient: string | null, title: string, listingType: "PROPERTY" | "PROJECT", slug: string | null, input: CreateInquiryDto) {
    if (!recipient) return;
    try {
      const base = (process.env.FRONTEND_PUBLIC_URL ?? "").replace(/\/$/, "");
      const link = base && slug ? `${base}/${listingType === "PROPERTY" ? "properties" : "projects"}/${encodeURIComponent(slug)}` : "";
      const text = [
        `Recibiste una nueva consulta por «${title}» en Tiyuy Bolivia.`,
        "",
        `Nombre: ${normalize(input.name)}`,
        `Correo: ${normalize(input.email)}`,
        `Teléfono: ${normalize(input.phone)}`,
        "",
        `Mensaje: ${normalize(input.message)}`,
        ...(link ? ["", `Publicación: ${link}`] : []),
        "",
        "Responde directamente al correo de la persona interesada. También puedes ver la consulta en tu cuenta, en «Consultas».",
      ].join("\n");
      await this.prisma.notificationOutbox.upsert({
        where: { eventKey: `inquiry:${inquiryId}` },
        create: { eventKey: `inquiry:${inquiryId}`, recipient, subject: `Nueva consulta por «${title}»`.slice(0, 200), text },
        update: {},
      });
    } catch {
      // La consulta ya quedó guardada y el responsable la verá en su cuenta.
    }
  }

  private async resolveOwner(listingType: "PROPERTY" | "PROJECT", listingId: string): Promise<{ ownerId: string | null; title: string; slug: string | null; recipient: string | null }> {
    if (listingType === "PROPERTY") {
      const property = await this.prisma.property.findUnique({ where: { id: listingId }, select: { id: true, ownerId: true, status: true, title: true, slug: true, contactEmail: true, owner: { select: { email: true } } } });
      if (!property || property.status !== "PUBLISHED") throw new NotFoundException("La propiedad no está disponible.");
      return { ownerId: property.ownerId ?? null, title: property.title ?? "tu propiedad", slug: property.slug ?? null, recipient: property.contactEmail || property.owner?.email || null };
    }
    if (listingType === "PROJECT") {
      const project = await this.prisma.project.findUnique({ where: { id: listingId }, select: { id: true, ownerId: true, status: true, name: true, slug: true, contactEmail: true, owner: { select: { email: true } } } });
      if (!project || project.status !== "PUBLISHED") throw new NotFoundException("El proyecto no está disponible.");
      return { ownerId: project.ownerId ?? null, title: project.name ?? "tu proyecto", slug: project.slug ?? null, recipient: project.contactEmail || project.owner?.email || null };
    }
    throw new BadRequestException("Tipo de publicación inválido.");
  }
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
