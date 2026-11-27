import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from "class-validator";

export class AssistantMessageDto {
  @IsIn(["user", "assistant"]) role!: "user" | "assistant";
  @IsString() @MaxLength(3000) content!: string;
  /** Borrador de publicación que acompañó a una respuesta anterior del asistente. */
  @IsOptional() @IsObject() draft?: Record<string, unknown>;
}

export class AssistantContextDto {
  @IsBoolean() signedIn!: boolean;
  @IsIn(["USER", "AGENT", "ADMINISTRATOR"]) role!: string;
}

export class AssistantChatDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(12) @ValidateNested({ each: true }) @Type(() => AssistantMessageDto)
  messages!: AssistantMessageDto[];

  @ValidateNested() @Type(() => AssistantContextDto)
  context!: AssistantContextDto;
}
