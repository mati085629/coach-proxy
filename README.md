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
