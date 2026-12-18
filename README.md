# coach-proxy

Servidor (Vercel) de la app **Mati Coach**. Guarda la API key de Gemini fuera del navegador.

## Variables de entorno
- `GEMINI_API_KEY` — obligatoria.
- `GEMINI_MODEL` — opcional. Lista separada por comas. Por defecto `gemini-flash-latest,gemini-flash-lite-latest` (alias que Google mantiene apuntando al Flash vigente).

## Endpoints (`/api/proxy`)
- `GET ?action=ping` → `{ ok, models }`
- `POST` (o `?action=chat`) con `{ message, system?, history?, json? }` → `{ reply, model }`
- `POST ?action=analizar-foto` con el body de Gemini (`{ contents: [...] }`) → respuesta cruda de Gemini
