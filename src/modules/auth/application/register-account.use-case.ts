import { ConflictException, Injectable } from "@nestjs/common";
import { PrismaService } from "../../../infrastructure/persistence/prisma.service";
import { hashPassword } from "../../../shared/password-hash";
import type { RegisterAccountDto } from "../presentation/register-account.dto";
import { PROFILE_ROLES } from "../../../shared/profile-role";
import { grantTrialOnRegistration } from "../../billing/billing-trial";
import { queueEmail } from "../../billing/billing.store";

@Injectable()
export class RegisterAccountUseCase {
  constructor(private readonly prisma: PrismaService) {}

  async execute(input: RegisterAccountDto) {
    try {
      const passwordHash = await hashPassword(input.password);
      const user = await this.prisma.$transaction(async (tx) => {
        const registered = await tx.user.create({
          data: { name: input.name.trim().replace(/\s+/g, " "), email: input.email.trim().toLowerCase(), role: input.role, passwordHash },
          select: { id: true, name: true, email: true, role: true, createdAt: true },
        });
        const trial = registered.role === PROFILE_ROLES.AGENT ? await grantTrialOnRegistration(tx, registered.id, registered.createdAt) : undefined;
        const trialNote = trial ? ` Tu plan de prueba ${trial.planName} ya está activo y vence el ${trial.expiresAt.toISOString().slice(0, 10)}. No necesitas registrar una tarjeta.` : "";
        await queueEmail(tx, `account:${registered.id}:welcome`, registered.email, "Tu cuenta está lista", `Hola, ${registered.name}. Tu cuenta en la plataforma inmobiliaria de Sabero Consulting ya está lista.${trialNote}`);
        return registered;
      });
      return { ...user, createdAt: user.createdAt.toISOString() };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "P2002") {
        throw new ConflictException("Ya existe una cuenta con ese correo.");
      }
      throw error;
    }
  }
}
