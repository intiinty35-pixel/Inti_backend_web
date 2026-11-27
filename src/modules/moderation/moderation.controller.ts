import { Body, Controller, Param, Patch, Post, Req, UseGuards } from "@nestjs/common";
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from "class-validator";
import { AdminGuard } from "../auth/admin.guard";
import { SessionGuard, type AuthenticatedRequest } from "../auth/session.guard";
import { ModerationService, type ModerationAction } from "./moderation.service";

class ModerateDto {
  @IsIn(["PAUSE", "RESUME", "DISABLE"]) action!: ModerationAction;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class NotifyOwnerDto {
  @IsString() @MinLength(3) @MaxLength(500) message!: string;
}

@Controller("moderation")
@UseGuards(SessionGuard, AdminGuard)
export class ModerationController {
  constructor(private readonly moderation: ModerationService) {}

  @Patch("properties/:id")
  property(@Param("id") id: string, @Body() input: ModerateDto, @Req() request: AuthenticatedRequest) {
    return this.moderation.moderate("PROPERTY", id, request.auth.id, input.action, input.reason);
  }

  @Patch("projects/:id")
  project(@Param("id") id: string, @Body() input: ModerateDto, @Req() request: AuthenticatedRequest) {
    return this.moderation.moderate("PROJECT", id, request.auth.id, input.action, input.reason);
  }

  @Post("properties/:id/notify")
  notifyProperty(@Param("id") id: string, @Body() input: NotifyOwnerDto, @Req() request: AuthenticatedRequest) {
    return this.moderation.notifyOwner("PROPERTY", id, request.auth.id, input.message);
  }

  @Post("projects/:id/notify")
  notifyProject(@Param("id") id: string, @Body() input: NotifyOwnerDto, @Req() request: AuthenticatedRequest) {
    return this.moderation.notifyOwner("PROJECT", id, request.auth.id, input.message);
  }
}
