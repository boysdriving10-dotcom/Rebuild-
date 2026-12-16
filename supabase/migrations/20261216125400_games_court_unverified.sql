-- Snapshot whether a game was created at an unverified map discovery.
-- Local migration only — do not apply until explicitly approved.
-- Does not modify public.courts, verification rules, or ingestion.

alter table public.games
  add column if not exists court_unverified boolean not null default false;

comment on column public.games.court_unverified is
  'True when the host created the game from an unverified discovery. Existing, verified, and fallback games stay false.';
