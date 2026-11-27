# Agenda inmobiliaria

Cada cuenta miembro administra en **Mi agenda** (`/account/agenda`) la disponibilidad semanal, duración y fechas bloqueadas. Las propiedades publicadas con cobertura activa usan la agenda de su responsable. El calendario y los correos muestran la hora de Bolivia (`America/La_Paz`).

Las solicitudes se pueden enviar como visitante. Una cuenta iniciada aporta nombre y correo. El teléfono se ingresa en el formulario o se completa con los datos de autocompletado del navegador.

Se pueden solicitar horarios de los próximos 90 días. Una solicitud pendiente, confirmada o pendiente de reprogramación reserva el horario para todas las propiedades de la misma cuenta. Al proponer otro horario se libera el anterior. El interesado confirma su respuesta desde el enlace del correo. Cada propuesta usa un enlace de un solo uso que vence al llegar el nuevo horario o al sustituir o cancelar la propuesta.

Los mensajes usan la cola transaccional de la aplicación y el transporte de correo configurado en el backend. El recordatorio se encola para ambas partes durante la hora previa. Configura `FRONTEND_PUBLIC_URL` con la dirección pública del frontend para que los enlaces de reprogramación abran el sitio correcto.

La reunión virtual es una modalidad de coordinación. Las partes aportan el enlace de la llamada.

Aplicar la migración `20261127050000_meeting_agenda` antes de iniciar el backend con el módulo. La prueba `test/meetings.e2e-spec.ts` usa una base PostgreSQL local desechable e inspecciona la cola sin enviar correos.
