import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsEmail, IsIn, IsInt, IsISO8601, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from "class-validator";
import { MeetingMode } from "@prisma/client";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export class MeetingDateDto {
  @Matches(DATE) @IsISO8601({ strict: true }) date!: string;
}

export class MeetingRequestDto {
  @IsIn(Object.values(MeetingMode)) mode!: MeetingMode;
  @IsISO8601({ strict: true }) @MaxLength(30) startsAt!: string;
  @IsString() @MinLength(2) @MaxLength(100) name!: string;
  @IsEmail() @MaxLength(150) email!: string;
  @Matches(/^\+?[\d ()-]{7,24}$/) phone!: string;
  @IsOptional() @IsString() @MaxLength(1000) message?: string;
}

export class MeetingWindowDto {
  @IsInt() @Min(0) @Max(6) day!: number;
  @Matches(TIME) start!: string;
  @Matches(TIME) end!: string;
}

export class MeetingScheduleDto {
  @IsInt() @Min(15) @Max(120) duration!: number;
  @IsArray() @ArrayMaxSize(28) @ValidateNested({ each: true }) @Type(() => MeetingWindowDto) windows!: MeetingWindowDto[];
  @IsArray() @ArrayMaxSize(365) @Matches(DATE, { each: true }) @IsISO8601({ strict: true }, { each: true }) blockedDates!: string[];
}

export class MeetingActionDto {
  @IsIn(["approve", "reject", "propose", "cancel", "complete"]) action!: "approve" | "reject" | "propose" | "cancel" | "complete";
  @IsOptional() @IsISO8601({ strict: true }) @MaxLength(30) startsAt?: string;
}

export class MeetingResponseDto {
  @Matches(/^[a-f0-9]{64}$/) token!: string;
  @IsIn(["accept", "reject"]) decision!: "accept" | "reject";
}
