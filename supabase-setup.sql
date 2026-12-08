-- MothMate: paste this whole file into Supabase > SQL Editor > Run. It is safe to run more than once.

-- columns added over time (status, reference, plants/other wildlife group)
alter table public.records
  add column if not exists status text,
  add column if not exists reference text,
  add column if not exists record_group text;

-- speeds up loading your records
create index if not exists records_user_id_idx on public.records (user_id);

-- extra safety net: even if a key leaked, the public (anon) key could not read anyone's records.
-- (The server uses the service-role key, which is not affected by this.)
alter table public.records enable row level security;

-- same safety net for the usernames table: the server reads and writes it with the service-role key, so nothing else needs access.
alter table if exists public.profiles enable row level security;

