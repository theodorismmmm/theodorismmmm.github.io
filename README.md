# Two Ball 3D Klassenliga

Diese Version der Seite erweitert das eingebettete Spiel um:

- Steuerungs-Hinweise für **WASD + Pfeiltasten**
- einen **Menü-Button unten rechts**
- **Touch-Steuerung** mit **Joystick** oder **D-Pad** (umschaltbar)
- **Vollbild-Button** für das Spiel
- **Tutorial-Button**, um die Regeln jederzeit wieder zu öffnen
- **Leaderboard + Login/Registrierung** mit **Benutzername + Passwort**
- **Statusanzeige** für Scores: wartend ⏰, bestätigt ✅, abgelehnt ❌
- eine **erste Besuchs-Ansicht** mit Lade-Screen und Regeln
- **Bestscore-only** pro Nutzer
- **Rate Limits** und Ausschluss von unrealistischen Scores
- Countdown mit Hinweis: **Sieger bekommt einen Preis**, Liga endet **am 20. Mai um 20:00 Uhr**

> Wichtig: Das eingebettete Spiel läuft in einem externen `iframe`. Deshalb kann die Seite die eigentliche Spiellogik nicht verändern. Die Seite fokussiert das Spiel und zeigt klar an, dass man zur Steuerung ins Spiel klicken soll. Für echte In-Game-Touch-Steuerung oder das Auslesen des Scores aus dem Spiel selbst müsste das Spiel lokal gehostet oder der Quellcode des Spiels geändert werden.

## Dateien

- `/home/runner/work/TWO-BALL-3D-7BK/TWO-BALL-3D-7BK/index.html`
- `/home/runner/work/TWO-BALL-3D-7BK/TWO-BALL-3D-7BK/README.md`

## Supabase-Konfiguration

Trage in `index.html` im Objekt `APP_CONFIG` ein:

```js
const APP_CONFIG = {
  SUPABASE_URL: "https://YOUR-PROJECT.supabase.co",
  SUPABASE_ANON_KEY: "YOUR-ANON-KEY",
  WHATSAPP_NUMBER: "+49...",
  LEAGUE_END: "2026-05-20T20:00:00",
  MAX_SCORE: 25000,
  MIN_SUBMIT_INTERVAL_SECONDS: 45
};
```

## Auth-Logik: nur Benutzername + Passwort (ohne E-Mail)

Die Seite nutzt für neue Accounts **anonyme Supabase-Sessions** und speichert Login-Daten lokal im Browser.
Damit entfällt E-Mail-Registrierung vollständig (kein `email rate limit exceeded` durch Bestätigungs-Mails).

Wichtig:

- Accounts sind damit **geräte-/browser-lokal**.
- Benutzername + Passwort werden lokal für den Login auf diesem Gerät verwendet.
- Session-Tokens werden lokal **verschlüsselt** gespeichert.

### Empfehlung in Supabase

- Im Projekt **Email Confirmations deaktivieren**, damit Schüler sich direkt einloggen können.
- Keine Service-Role-Keys im Frontend eintragen.
- Admin-Änderungen an Scores direkt im Supabase Dashboard oder Table Editor durchführen.

## SQL für die Datenbank

Führe das folgende SQL in Supabase aus:

```sql
create extension if not exists pgcrypto;

create type public.review_status as enum ('pending', 'approved', 'rejected');

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique,
  is_admin boolean not null default false,
  created_at timestamptz not null default now(),
  constraint username_format check (username ~ '^[a-z0-9_]{3,20}$')
);

create table if not exists public.leaderboard_entries (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  best_score integer not null,
  review_status public.review_status not null default 'pending',
  screenshot_notice text not null default 'Schicke einen Screenshot auf WhatsApp, damit der Score bestätigt wird.',
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles(id),
  constraint realistic_score check (best_score between 1 and 25000)
);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger leaderboard_entries_set_updated_at
before update on public.leaderboard_entries
for each row
execute function public.set_updated_at();

create or replace view public.leaderboard_public as
select
  p.username,
  l.best_score,
  l.review_status,
  l.screenshot_notice,
  l.updated_at
from public.leaderboard_entries l
join public.profiles p on p.id = l.user_id
order by l.best_score desc, l.updated_at asc;

alter table public.profiles enable row level security;
alter table public.leaderboard_entries enable row level security;

create policy "profiles are public readable"
on public.profiles
for select
using (true);

create policy "users can insert own profile"
on public.profiles
for insert
with check (auth.uid() = id);

create policy "users can update own profile"
on public.profiles
for update
using (auth.uid() = id)
with check (auth.uid() = id);

create policy "leaderboard is public readable"
on public.leaderboard_entries
for select
using (true);

create or replace function public.submit_score(p_score integer)
returns public.leaderboard_entries
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_existing public.leaderboard_entries;
  v_result public.leaderboard_entries;
begin
  if v_user_id is null then
    raise exception 'Bitte zuerst einloggen.';
  end if;

  if p_score < 1 or p_score > 25000 then
    raise exception 'Unrealistischer Score. Maximal 25000 Punkte erlaubt.';
  end if;

  if not exists (select 1 from public.profiles where id = v_user_id) then
    raise exception 'Profil fehlt. Bitte neu einloggen.';
  end if;

  select * into v_existing
  from public.leaderboard_entries
  where user_id = v_user_id;

  if v_existing.user_id is not null then
    if v_existing.updated_at > now() - interval '45 seconds' then
      raise exception 'Rate limit aktiv. Bitte warte 45 Sekunden.';
    end if;

    if p_score <= v_existing.best_score then
      raise exception 'Es wird nur dein bester Score gespeichert.';
    end if;

    update public.leaderboard_entries
    set
      best_score = p_score,
      review_status = 'pending',
      screenshot_notice = 'Schicke einen Screenshot auf WhatsApp, damit der Score bestätigt wird.',
      submitted_at = now(),
      reviewed_at = null,
      reviewed_by = null
    where user_id = v_user_id
    returning * into v_result;
  else
    insert into public.leaderboard_entries (
      user_id,
      best_score,
      review_status,
      screenshot_notice
    )
    values (
      v_user_id,
      p_score,
      'pending',
      'Schicke einen Screenshot auf WhatsApp, damit der Score bestätigt wird.'
    )
    returning * into v_result;
  end if;

  return v_result;
end;
$$;

grant execute on function public.submit_score(integer) to authenticated;
grant select on public.leaderboard_public to anon, authenticated;
```

## Wie Admins Scores akzeptieren oder ablehnen

Im **Supabase Table Editor** in `leaderboard_entries`:

- `review_status = approved` → grüner Haken ✅
- `review_status = rejected` → roter Haken ❌
- `review_status = pending` → Uhr ⏰

Optional können Admins dort auch `best_score` korrigieren, wenn ein Screenshot etwas anderes zeigt.

## Optional: Admin-Zugriff in SQL markieren

Wenn du einen Nutzer als Admin markieren willst:

```sql
update public.profiles
set is_admin = true
where username = 'dein_admin_name';
```

## Sicherheit / Grenzen

- Der Frontend-Code blockiert **zu hohe Scores** zusätzlich clientseitig.
- Die Datenbank blockiert **unrealistische Scores** per `check` + RPC.
- Die Datenbank blockiert **zu schnelle neue Einträge** per Rate Limit in `submit_score`.
- Pro Nutzer bleibt nur **ein Datensatz** erhalten: immer der beste Score.
- Da das eigentliche Spiel extern eingebettet ist, kann der Score nicht sicher automatisch ausgelesen werden. Deshalb ist die Screenshot-Prüfung der verlässliche Kontrollmechanismus.

## Lokales Testen

Zum lokalen Testen reicht ein statischer Server, zum Beispiel:

```bash
cd /home/runner/work/TWO-BALL-3D-7BK/TWO-BALL-3D-7BK
python3 -m http.server 8000
```

Dann im Browser öffnen:

```text
http://127.0.0.1:8000
```
