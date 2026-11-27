import { BadRequestException, type ValidationError } from "@nestjs/common";

/**
 * Mensajes de validación seguros: se conservan los útiles («el correo no es válido») pero no se filtran
 * expresiones regulares ni se confirma qué campos internos existen (un atacante los usaría para explorar la API).
 */
export function validationErrors(errors: ValidationError[]): BadRequestException {
  const messages: string[] = [];
  const collect = (error: ValidationError) => {
    for (const [kind, text] of Object.entries(error.constraints ?? {})) {
      if (kind === "whitelistValidation") messages.push("La solicitud contiene campos no permitidos.");
      else if (kind === "matches" || /regular expression/i.test(text)) messages.push(`El campo «${error.property}» no tiene un formato válido.`);
      else messages.push(text);
    }
    error.children?.forEach(collect);
  };
  errors.forEach(collect);
  return new BadRequestException(messages.length ? [...new Set(messages)] : "Solicitud no válida.");
}
