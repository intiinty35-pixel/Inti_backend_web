import { BadRequestException, Controller, Get, Header, Post, Req, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import { PROFILE_ROLE_OPTIONS } from "../../shared/profile-role";
import { IMAGE_FOLDERS, ImageStorage } from "../../shared/image-storage";
import { PrismaService } from "../../infrastructure/persistence/prisma.service";
import { SessionGuard, type AuthenticatedRequest } from "../auth/session.guard";
import { lockBillingUser } from "../billing/billing.store";

@Controller("profiles")
export class ProfilesController {
  constructor(private readonly prisma: PrismaService, private readonly images: ImageStorage) {}

  @Get("me")
  @UseGuards(SessionGuard)
  @Header("Cache-Control", "private, no-store")
  async me(@Req() request: AuthenticatedRequest) {
    const user = await this.prisma.user.findUnique({ where: { id: request.auth.id }, select: { avatarUrl: true } });
    return { avatarUrl: user?.avatarUrl ?? null };
  }

  @Post("me/photo")
  @UseGuards(SessionGuard)
  @UseInterceptors(FileInterceptor("file", { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  async uploadPhoto(@Req() request: AuthenticatedRequest, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new BadRequestException("Selecciona una foto JPG, PNG o WebP de hasta 5 MB.");
    const image = await this.images.save(file.buffer, IMAGE_FOLDERS.profiles);
    if (!image) throw new BadRequestException("Selecciona una foto JPG, PNG o WebP válida.");
    let previous: string | null;
    try {
      previous = await this.prisma.$transaction(async tx => {
        const user = await lockBillingUser(tx, request.auth.id);
        await tx.user.update({ where: { id: user.id }, data: { avatarUrl: image.url, avatarPublicId: image.publicId } });
        return user.avatarPublicId;
      });
    } catch (error) {
      await this.images.remove([image.publicId]).catch(() => {});
      throw error;
    }
    if (previous && previous !== image.publicId) await this.images.remove([previous]).catch(() => {});
    return { avatarUrl: image.url };
  }

  @Get("roles")
  listRoles() {
    return PROFILE_ROLE_OPTIONS.map((role) => ({
      ...role,
      capabilities: { canCreateProperties: true, canViewProperties: true },
    }));
  }
}
