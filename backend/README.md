# PartyPlanner – backend (Supabase)

Backend opiera się na Supabase: uwierzytelnianie e-mail + hasło (Supabase Auth) oraz baza Postgres z Row Level Security.

## Struktura danych

- `profiles` (`id`, `email`, `display_name`, `created_at`) – profil tworzony automatycznie triggerem po rejestracji w `auth.users`.
- `groups` (`id`, `name`, `owner_id`, `members uuid[]`, `invite_code`, `created_at`) – właściciel jest zawsze dopisywany do `members`, `invite_code` (8 znaków) generuje się automatycznie.
- `events` (`id`, `group_id`, `title`, `event_date`, `event_time`, `location`, `description`, `created_by`, `created_at`) – wydarzenia grupy; `created_by` uzupełnia się automatycznie.
- `event_rsvps` (`event_id`, `user_id`, `status`, `updated_at`) – odpowiedź użytkownika na wydarzenie (`yes` / `no` / `maybe`), jedna na parę wydarzenie–użytkownik.
- `availability` (`group_id`, `user_id`, `day`, `created_at`) – dzień, w którym użytkownik jest dostępny w danej grupie (całe dni, osobno dla każdej grupy); brak wiersza = niedostępny.
## Zasady dostępu (RLS)

- Profil: użytkownik widzi własny profil i profile osób, z którymi jest w grupie; edytuje tylko własny.
- Grupy: widoczne dla członków; tworzyć może każdy zalogowany (jako właściciel); edytować i usuwać tylko właściciel.
- Wydarzenia: widoczne i dodawane tylko przez członków grupy; edytować i usuwać może tylko autor.
- RSVP: widoczne dla członków grupy; każdy zmienia tylko własną odpowiedź.
- Realtime włączony dla `events` i `event_rsvps`.
- Dyspozycyjność: widoczna dla członków grupy; każdy zaznacza i odznacza tylko własne dni. Realtime włączony dla `availability`.

## Funkcje (RPC)

Wywoływane z frontendu przez `supabase.rpc(...)`, tylko dla zalogowanych:

| Funkcja | Działanie | Błędy |
|---|---|---|
| `join_group(p_code)` | Dołącza zalogowanego użytkownika do grupy o podanym kodzie (wielkość liter i spacje bez znaczenia), zwraca `id` grupy. Ponowne dołączenie nic nie zmienia. | `invalid_invite_code` |
| `leave_group(p_group_id)` | Usuwa użytkownika z członków grupy. | `not_a_member`, `owner_cannot_leave` |
| `regenerate_invite_code(p_group_id)` | Nadaje grupie nowy kod (stary przestaje działać), zwraca go. Tylko właściciel. | `not_group_owner` |
| `set_availability_range(p_group_id, p_from, p_to, p_available?)` | Zaznacza (`true`, domyślnie) lub odznacza (`false`) jako dostępne wszystkie dni od `p_from` do `p_to` włącznie; zwraca liczbę zmienionych dni. Pojedynczy dzień: `p_from = p_to`. | `not_a_group_member`, `invalid_date_range`, `date_range_too_long` |
| `get_group_availability(p_group_id, p_from, p_to)` | Mapa dyspozycyjności: jeden wiersz na każdy dzień z zakresu – `{ day, available_count, member_count, available_users, everyone }`. Liczą się tylko obecni członkowie; `everyone = true` gdy mogą wszyscy. | `not_a_group_member`, `invalid_date_range` |

Treść błędu trafia do `error.message` w odpowiedzi `supabase-js`.

## Migracje

Pliki w `supabase/migrations/` mają format `<timestamp>_<nazwa>.sql` i są stosowane w kolejności.

Lokalnie (konfiguracja w `supabase/config.toml`) `npx supabase start` wgrywa je automatycznie, a `npx supabase db reset` czyści bazę i wgrywa je od nowa.

Na wspólny projekt Supabase:

```bash
npx supabase link --project-ref <project-ref>
npx supabase db push
```

Jeśli schemat początkowy był już wykonany ręcznie w SQL Editorze, uruchom tylko nowsze migracje (np. `20261103120000_fix_rls_and_groups.sql` i `20261103160000_group_invites.sql`).
