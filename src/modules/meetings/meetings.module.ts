import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { OwnerMeetingsController, PublicMeetingsController } from "./meetings.controller";
import { MeetingsService } from "./meetings.service";

@Module({ imports: [AuthModule], controllers: [PublicMeetingsController, OwnerMeetingsController], providers: [MeetingsService] })
export class MeetingsModule {}
