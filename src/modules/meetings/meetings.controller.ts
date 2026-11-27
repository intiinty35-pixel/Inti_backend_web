import { Body, Controller, Get, HttpException, Ip, Param, Patch, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { RateLimiter } from "../../common/rate-limiter";
import { MemberGuard } from "../auth/member.guard";
import { SessionGuard, type AuthenticatedRequest } from "../auth/session.guard";
import { MeetingActionDto, MeetingDateDto, MeetingRequestDto, MeetingResponseDto, MeetingScheduleDto } from "./meetings.dto";
import { MeetingsService } from "./meetings.service";

@Controller("meetings")
export class PublicMeetingsController {
  private readonly mutations = new RateLimiter(12, 60 * 60_000);
  constructor(private readonly meetings: MeetingsService) {}

  @Get("properties/:id/slots")
  slots(@Param("id") id: string, @Query() query: MeetingDateDto) { return this.meetings.publicSlots(id, query.date); }

  @Post("properties/:id")
  create(@Param("id") id: string, @Body() input: MeetingRequestDto, @Ip() ip: string) {
    if (!this.mutations.allow(ip)) throw new HttpException("Demasiadas solicitudes. Intenta más tarde.", 429);
    return this.meetings.request(id, input);
  }

  @Post("proposal")
  respond(@Body() input: MeetingResponseDto, @Ip() ip: string) {
    if (!this.mutations.allow(ip)) throw new HttpException("Demasiadas solicitudes. Intenta más tarde.", 429);
    return this.meetings.respond(input);
  }
}

@Controller("meetings/mine")
@UseGuards(SessionGuard, MemberGuard)
export class OwnerMeetingsController {
  constructor(private readonly meetings: MeetingsService) {}

  @Get()
  list(@Req() req: AuthenticatedRequest, @Query() query: MeetingDateDto) { return this.meetings.list(req.auth.id, query.date); }

  @Get("schedule")
  schedule(@Req() req: AuthenticatedRequest) { return this.meetings.schedule(req.auth.id); }

  @Put("schedule")
  save(@Req() req: AuthenticatedRequest, @Body() input: MeetingScheduleDto) { return this.meetings.saveSchedule(req.auth.id, input); }

  @Get("slots")
  slots(@Req() req: AuthenticatedRequest, @Query() query: MeetingDateDto) { return this.meetings.ownerSlots(req.auth.id, query.date); }

  @Patch(":id")
  change(@Req() req: AuthenticatedRequest, @Param("id") id: string, @Body() input: MeetingActionDto) { return this.meetings.change(req.auth.id, id, input); }
}
