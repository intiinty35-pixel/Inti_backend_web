import { Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ListPropertiesUseCase } from "../properties/application/list-properties.use-case";
import type { AssistantChatDto } from "./assistant.dto";
import { buildSystemPrompt, SUPPORT_EMAIL, SUPPORT_WHATSAPP, TOOLS } from "./assistant.knowledge";
import { buildDraft, resolveNavigation, searchProperties, type AssistantAction } from "./assistant.tools";

interface ToolCall { id: string; function: { name: string; arguments: string } }
interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
interface CompletionResponse { choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] } }> }

const MAX_ROUNDS = 3;
/** Límites para no gastar tokens de más: poco historial, mensajes cortos y respuestas acotadas. */
const MAX_HISTORY_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 600;
const MAX_REPLY_TOKENS = 600;
const REQUEST_TIMEOUT_MS = 30_000;

export interface AssistantReply {
  reply: string;
  actions: AssistantAction[];
}

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly properties: ListPropertiesUseCase,
  ) {}

  async chat(input: AssistantChatDto): Promise<AssistantReply> {
    const apiKey = (this.config.get<string>("DEEPSEEK_API_KEY") ?? "").trim();
    if (!apiKey) throw new ServiceUnavailableException(`El asistente no está disponible por ahora. Escríbenos a ${SUPPORT_EMAIL} o al WhatsApp ${SUPPORT_WHATSAPP}.`);

    // Solo los últimos mensajes, recortados; y únicamente el borrador más reciente viaja completo.
    const recent = input.messages.slice(-MAX_HISTORY_MESSAGES);
    const lastDraft = recent.map((message) => message.draft).filter(Boolean).pop();
    const messages: ChatMessage[] = [
      { role: "system", content: buildSystemPrompt(input.context) },
      ...recent.map<ChatMessage>((message) => ({
        role: message.role,
        content: message.draft && message.draft === lastDraft
          ? `${message.content.slice(0, MAX_MESSAGE_CHARS)}
[Borrador propuesto: ${JSON.stringify(message.draft).slice(0, 2000)}]`
          : message.content.slice(0, MAX_MESSAGE_CHARS),
      })),
    ];
    const actions: AssistantAction[] = [];

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const message = await this.complete(apiKey, messages, round < MAX_ROUNDS - 1);
      const calls = message.tool_calls ?? [];
      if (calls.length === 0) {
        return { reply: message.content?.trim() || "¿En qué más puedo ayudarte con Tiyuy?", actions };
      }
      messages.push({ role: "assistant", content: message.content ?? null, tool_calls: calls });
      for (const call of calls) {
        messages.push({ role: "tool", tool_call_id: call.id, content: await this.runTool(call, actions) });
      }
    }
    return { reply: "Listo, revisa lo que te preparé aquí abajo.", actions };
  }

  private async complete(apiKey: string, messages: ChatMessage[], withTools: boolean): Promise<NonNullable<NonNullable<CompletionResponse["choices"]>[number]["message"]>> {
    const baseUrl = (this.config.get<string>("DEEPSEEK_BASE_URL") ?? "https://api.deepseek.com").replace(/\/$/, "");
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: this.config.get<string>("DEEPSEEK_MODEL") ?? "deepseek-chat",
          messages,
          temperature: 0.3,
          max_tokens: MAX_REPLY_TOKENS,
          ...(withTools ? { tools: TOOLS, tool_choice: "auto" } : {}),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn(`DeepSeek no respondió: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException("El asistente tardó demasiado en responder. Inténtalo de nuevo en unos segundos.");
    }
    if (!response.ok) {
      this.logger.warn(`DeepSeek respondió ${response.status}`);
      throw new ServiceUnavailableException("El asistente no pudo responder ahora. Inténtalo de nuevo en unos segundos.");
    }
    const body = (await response.json()) as CompletionResponse;
    return body.choices?.[0]?.message ?? { content: null };
  }

  private async runTool(call: ToolCall, actions: AssistantAction[]): Promise<string> {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(call.function.arguments || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      return JSON.stringify({ error: "Argumentos inválidos." });
    }

    switch (call.function.name) {
      case "search_properties": {
        const result = searchProperties(await this.properties.execute(), args);
        if (result.items.length > 0) actions.push({ type: "listings", items: result.items });
        return JSON.stringify({
          totalMatches: result.total,
          results: result.items.map(({ title, price, currency, operationType, propertyType, location, bedrooms, area, href }) => ({ title, price, currency, operationType, propertyType, location, bedrooms, area, href })),
        });
      }
      case "navigate": {
        const target = resolveNavigation(args);
        if (!target) return JSON.stringify({ error: "Esa ruta no existe en la plataforma. Usa solo las rutas permitidas." });
        actions.push({ type: "navigate", ...target });
        return JSON.stringify({ ok: true, path: target.path });
      }
      case "propose_publication": {
        const { draft, problems } = buildDraft(args);
        if (!draft) return JSON.stringify({ error: "Faltan o son inválidos estos datos; pídeselos al usuario.", fields: problems });
        // Un nuevo borrador reemplaza al anterior dentro de la misma respuesta.
        const previous = actions.findIndex((action) => action.type === "publish_draft");
        if (previous >= 0) actions.splice(previous, 1);
        actions.push({ type: "publish_draft", draft });
        return JSON.stringify({ ok: true, message: "Borrador mostrado al usuario para confirmar; aún no está publicado y falta que agregue fotos." });
      }
      default:
        return JSON.stringify({ error: "Herramienta desconocida." });
    }
  }
}
