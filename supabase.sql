-- Tabla única donde la app guarda todos sus datos (un documento JSON).
create table if not exists public.coach_data (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
-- RLS encendido y sin políticas: solo el servidor (clave secreta) puede leer y escribir.
alter table public.coach_data enable row level security;
