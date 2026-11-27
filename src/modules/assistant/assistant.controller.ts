import { Body, Controller, HttpCode, HttpException, HttpStatus, Ip, Post } from "@nestjs/common";
import { RateLimiter } from "../../common/rate-limiter";
import { AssistantChatDto } from "./assistant.dto";
import { AssistantService } from "./assistant.service";

@Controller("assistant")
export class AssistantController {
  private readonly attempts = new RateLimiter(12, 60_000);
  /** Tope por hora por IP para acotar el gasto de tokens. */
  private readonly hourly = new RateLimiter(80, 3_600_000);

  constructor(private readonly assistant: AssistantService) {}

  @Post("chat")
  @HttpCode(HttpStatus.OK)
  chat(@Body() input: AssistantChatDto, @Ip() ip: string) {
    if (!this.attempts.allow(ip) || !this.hourly.allow(ip)) {
      throw new HttpException("Estás escribiendo muy rápido. Espera un minuto e inténtalo de nuevo.", HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.assistant.chat(input);
  }
}
