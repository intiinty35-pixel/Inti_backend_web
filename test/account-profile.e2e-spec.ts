import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../src/infrastructure/persistence/prisma.service";
import { RegisterAccountUseCase } from "../src/modules/auth/application/register-account.use-case";
import { AuthController } from "../src/modules/auth/auth.controller";
import type { AuthTokenService } from "../src/modules/auth/auth-token.service";
import type { AuthenticatedRequest } from "../src/modules/auth/session.guard";
import { ProfilesController } from "../src/modules/profiles/profiles.controller";
import { IMAGE_FOLDERS, ImageStorage } from "../src/shared/image-storage";
import { hashPassword, verifyPassword } from "../src/shared/password-hash";

const url = process.env.BILLING_TEST_DATABASE_URL;

(url ? describe : describe.skip)("Mi cuenta con PostgreSQL", () => {
  let prisma: PrismaService;
  beforeAll(() => {
    const database = new URL(url!);
    if (database.hostname !== "127.0.0.1" || database.pathname !== "/inti_billing_test") throw new Error("Usa la base local temporal.");
    prisma = new PrismaService({ datasourceUrl: url });
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it("cambia la contraseña y muestra solo la foto de la cuenta autenticada", async () => {
    const initial = "Password-123";
    const user = await prisma.user.create({ data: { name: "Mi cuenta", email: "profile-user@example.test", passwordHash: await hashPassword(initial) } });
    const other = await prisma.user.create({ data: { name: "Otra cuenta", email: "profile-other@example.test", passwordHash: user.passwordHash } });
    const request = { auth: { id: user.id, email: user.email, name: user.name, role: user.role } } as AuthenticatedRequest;
    const controller = new AuthController(new ConfigService(), {} as AuthTokenService, prisma, new RegisterAccountUseCase(prisma));
    const form = { currentPassword: initial, newPassword: "New-Password456", confirmPassword: "New-Password456" };
    await expect(controller.changePassword({ ...form, currentPassword: "incorrecta" }, request)).rejects.toThrow("actual es incorrecta");
    await expect(controller.changePassword(form, request)).resolves.toEqual({ updated: true });
    const updated = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    await expect(verifyPassword(form.newPassword, updated.passwordHash)).resolves.toBe(true);
    await expect(verifyPassword(initial, updated.passwordHash)).resolves.toBe(false);

    const image = { url: "https://res.cloudinary.com/demo/image/upload/profile.png", publicId: "inti/profiles/profile" };
    const storage = { save: jest.fn().mockResolvedValue(image), remove: jest.fn().mockResolvedValue(undefined) } satisfies ImageStorage;
    const profiles = new ProfilesController(prisma, storage);
    await expect(profiles.uploadPhoto(request, { buffer: Buffer.from([1]) })).resolves.toEqual({ avatarUrl: image.url });
    expect(storage.save).toHaveBeenCalledWith(expect.any(Buffer), IMAGE_FOLDERS.profiles);
    await expect(profiles.me(request)).resolves.toEqual({ avatarUrl: image.url });
    await expect(prisma.user.findUnique({ where: { id: other.id } })).resolves.toMatchObject({ avatarUrl: null, passwordHash: user.passwordHash });
  });
});
