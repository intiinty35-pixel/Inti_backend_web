import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUrl, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from "class-validator";
import { PaymentOrderStatus } from "@prisma/client";

/** Respuesta firmada que el formulario de Izipay entrega al navegador (kr-answer, kr-hash, kr-hash-key, kr-hash-algorithm). */
export class IzipayAnswerDto {
  @IsString() @MaxLength(50000) answer!: string;
  @IsString() @Matches(/^[0-9a-fA-F]{64}$/) hash!: string;
  @IsIn(["sha256_hmac", "password"]) hashKey!: string;
  @IsIn(["sha256_hmac"]) algorithm!: string;
}

export class DiscountDto {
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @IsInt() @Min(1) @Max(90) percent!: number;
  /** ALL: descuento general. USER: solo para la persona indicada en userId. */
  @IsIn(["ALL", "USER"]) scope!: "ALL" | "USER";
  @IsOptional() @IsString() @MaxLength(100) userId?: string;
  /** Vacío o ausente: aplica a todos los planes. */
  @IsOptional() @IsString() @MaxLength(100) planId?: string;
  @IsOptional() @IsDateString() startsAt?: string;
  @IsInt() @Min(1) @Max(366) duration!: number;
  @IsIn(["DAYS", "WEEKS"]) unit!: "DAYS" | "WEEKS";
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class DiscountActiveDto {
  @IsBoolean() isActive!: boolean;
}

export class PlanDto {
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @IsString() @MaxLength(1000) description!: string;
  @IsString() @Matches(/^\d{1,10}(\.\d{1,2})?$/) priceAmount!: string;
  @IsIn(["USD"]) priceCurrency: "USD" = "USD";
  @IsOptional() @IsInt() @Min(0) @Max(10000) maxProjects = 0;
  @IsInt() @Min(1) @Max(10000) maxProperties!: number;
  @IsInt() @Min(1) @Max(12) maxPhotos!: number;
  @IsInt() @Min(0) @Max(10000) featuredLimit!: number;
  /** Duración de la suscripción en días (un mes = 30). Si no se envía, no cambia. */
  @IsOptional() @IsInt() @Min(1) @Max(730) durationDays?: number;
  @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) @MaxLength(200, { each: true }) benefits!: string[];
  @IsInt() @Min(0) @Max(100) displayOrder!: number;
  @IsBoolean() isActive!: boolean;
}

export class BillingSettingsDto {
  @IsString() @Matches(/^\d{1,5}(\.\d{1,6})?$/) bobPerUsd!: string;
  @IsInt() @Min(1) @Max(168) orderExpiryHours!: number;
  @IsOptional() @IsBoolean() trialEnabled?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(365) trialDays?: number;
  @IsOptional() @IsString() @MaxLength(100) trialPlanId?: string | null;
}

export class PaymentMethodDto {
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @IsString() @MaxLength(100) provider!: string;
  @IsString() @MaxLength(120) holder!: string;
  @IsString() @MaxLength(40) phone!: string;
  @IsString() @MaxLength(80) accountNumber!: string;
  @IsString() @MaxLength(80) bankCode!: string;
  @IsOptional() @IsUrl({ protocols: ["https"], require_protocol: true }) qrImageUrl?: string;
  @IsArray() @ArrayUnique() @ArrayMaxSize(2) @IsIn(["BOB", "USD"], { each: true }) currencies!: string[];
  @IsString() @MaxLength(2000) instructions!: string;
  @IsBoolean() isActive!: boolean;
}

export class CreateOrderDto {
  @IsString() @MinLength(1) @MaxLength(100) planId!: string;
  @IsOptional() @IsString() @MaxLength(100) methodId?: string;
  @IsIn(["BOB", "USD"]) currency!: "BOB" | "USD";
}

export class ReviewPaymentDto {
  @IsIn(["APPROVE", "REJECT"]) action!: "APPROVE" | "REJECT";
  @IsOptional() @IsString() @MaxLength(2000) reason?: string;
}

export class BillingQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) pageSize = 15;
  @IsOptional() @IsIn(Object.values(PaymentOrderStatus)) status?: PaymentOrderStatus;
  @IsOptional() @IsIn(["PENDING", "APPROVED", "REJECTED"]) statusGroup?: "PENDING" | "APPROVED" | "REJECTED";
  @IsOptional() @IsIn(["BOB", "USD"]) currency?: string;
  @IsOptional() @IsString() @MaxLength(100) userId?: string;
  @IsOptional() @IsString() @MaxLength(100) planId?: string;
  @IsOptional() @IsString() @MaxLength(100) methodId?: string;
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) to?: string;
}

export class AccountStateDto {
  @IsIn(["ACTIVE", "SUSPENDED", "BLOCKED", "INACTIVE"]) status!: string;
  @IsString() @MinLength(3) @MaxLength(1000) reason!: string;
}

export class PublicationDto {
  @IsOptional() @IsBoolean() featured = false;
}

export class PlanVisibilityDto {
  @IsBoolean() isActive!: boolean;
}

export class PublicationDecisionDto {
  @IsString() @MinLength(3) @MaxLength(1000) reason!: string;
}
