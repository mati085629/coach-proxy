# coach-proxy

Servidor (Vercel) de la app **Mati Coach**. Guarda la API key de Gemini fuera del navegador.

## Variables de entorno
- `GEMINI_API_KEY` — obligatoria.
- `GEMINI_MODEL` — opcional. Lista separada por comas. Por defecto `gemini-flash-latest,gemini-flash-lite-latest` (alias que Google mantiene apuntando al Flash vigente).

## Endpoints (`/api/proxy`)
- `GET ?action=ping` → `{ ok, models }`
- `POST` (o `?action=chat`) con `{ message, system?, history?, json? }` → `{ reply, model }`
- `POST ?action=analizar-foto` con el body de Gemini (`{ contents: [...] }`) → respuesta cruda de Gemini
- `GET ?action=sync-get` y `POST ?action=sync-put` (`{ data }`), con el header `x-coach-pin` → sincronización con Supabase.

## Base de datos
Opción 1 (la que se usa): Upstash Redis creado desde Vercel → Storage, que pone solo `KV_REST_API_URL` y `KV_REST_API_TOKEN`. Más `COACH_PIN`.

Opción 2: Supabase. Variables: `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (o la `service_role`), `COACH_PIN`. Tabla (ver `supabase.sql`).

## Límite de uso

Para que nadie más gaste la cuota de Gemini (se guarda en el mismo Redis):

| Variable | Por defecto | Qué limita |
| --- | --- | --- |
| `RATE_LIMIT_PIN` | 400 | Pedidos por hora de la app con el PIN correcto (header `x-coach-pin`) |
| `RATE_LIMIT` | 40 | Pedidos por hora por IP sin PIN |
| `RATE_LIMIT_DAY` | 200 | Pedidos por día entre todos los que no tienen PIN |

Al pasarse responde 429. Si Redis no está configurado, no limita.

## Avisos push (con la app cerrada)

- `api/cron.js` corre 8 veces al día (ver `vercel.json`, horas en UTC). Según la hora de Colombia elige el turno: 7 am buenos días, 10 am y 3 pm agua, 1 pm almuerzo, 5 pm entreno, 7 pm resumen (solo domingo), 8 pm proteína, 9 pm hábitos. El paso del día de las metas guiadas (`plans` en el estado que manda la app) va en el aviso de 7 am y en el de 9 pm si no se ha hecho. En el plan Hobby de Vercel cada uno puede llegar dentro de esa hora.
- Cada turno lee los datos sincronizados y solo avisa si hace falta (ej. el de agua no llega si vas bien). Máximo uno por turno por día.
- Desde la app (Ajustes) se apagan tipos de aviso; se guardan en `settings.pushOff`.
- Las llaves VAPID se crean solas y se guardan en Redis (`push:vapid`). Las suscripciones van en `push:subs`.
- Acciones: `push-key` (llave pública), `push-sub`, `push-unsub`, `push-test` (estas tres con `x-coach-pin`).
- Opcional: `CRON_SECRET` para que solo Vercel pueda llamar `/api/cron`.

## Comparar precios del mercado (`/api/precios`)

`POST /api/precios` con la sesión de la app y `{ items: [{ id, n, q, u }], tiendas: ['d1','olimpica','jumbo'] }`. Busca cada producto en el catálogo público de D1, Olímpica y Jumbo, y devuelve la compra más barata que cubre la cantidad en cada una. Las reglas por producto y lo que no se debe hacer (Éxito y Carulla, direcciones con `&` en Olímpica) están al comienzo de `api/precios.js`. Pruebas: `node --test test/precios.test.js`.
