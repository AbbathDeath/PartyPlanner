# PartyPlanner – backend (Supabase)

Backend opiera się na Supabase: uwierzytelnianie e-mail + hasło (Supabase Auth) oraz baza Postgres z Row Level Security.

## Struktura danych

- `profiles` (`id`, `email`, `display_name`, `created_at`) – profil tworzony automatycznie triggerem po rejestracji w `auth.users`.
- `groups` (`id`, `name`, `owner_id`, `members uuid[]`, `invite_code`, `created_at`) – właściciel jest zawsze dopisywany do `members`, `invite_code` (8 znaków) generuje się automatycznie.
- `events` (`id`, `group_id`, `title`, `event_date`, `event_time`, `location`, `description`, `created_by`, `created_at`) – wydarzenia grupy; `created_by` uzupełnia się automatycznie.
- `event_rsvps` (`event_id`, `user_id`, `status`, `updated_at`) – odpowiedź użytkownika na wydarzenie (`yes` / `no` / `maybe`), jedna na parę wydarzenie–użytkownik.
- `availability` (`group_id`, `user_id`, `day`, `created_at`) – dzień, w którym użytkownik jest dostępny w danej grupie (całe dni, osobno dla każdej grupy); brak wiersza = niedostępny.
- `expenses` (`id`, `group_id`, `event_id`, `title`, `amount`, `paid_by`, `created_by`, `created_at`, `receipt_path`, `receipt_archived_at`) – wydatek grupy, opcjonalnie przypisany do wydarzenia i z opcjonalnym zdjęciem paragonu (patrz [Zdjęcia paragonów](#zdjęcia-paragonów)).
- `expense_splits` (`expense_id`, `user_id`, `amount`, `weight`) – udział uczestnika w wydatku.
- `settlements` (`id`, `group_id`, `event_id`, `from_user`, `to_user`, `amount`, `settled`, `settled_at`, `settled_by`, `created_at`) – spłata: `from_user` oddał `to_user` kwotę `amount`. Rekordów nie usuwa się ani nie zmienia – to historia spłat.
- `activity_log` (`id`, `group_id`, `actor_id`, `action`, `table_name`, `record_id`, `old_data`, `new_data`, `created_at`) – historia zmian w grupie (kto, co i kiedy zrobił; dane przed i po zmianie). Wpisy tworzą się automatycznie przy każdej zmianie w `groups`, `events`, `event_rsvps`, `expenses`, `expense_splits` i `settlements`.

## Zasady dostępu (RLS)

- Profil: użytkownik widzi własny profil i profile osób, z którymi jest w grupie; edytuje tylko własny.
- Grupy: widoczne dla członków; tworzyć może każdy zalogowany (jako właściciel); edytować i usuwać tylko właściciel.
- Wydarzenia: widoczne i dodawane tylko przez członków grupy; edytować i usuwać może tylko autor.
- RSVP: widoczne dla członków grupy; każdy zmienia tylko własną odpowiedź.
- Realtime włączony dla `events` i `event_rsvps`.
- Dyspozycyjność: widoczna dla członków grupy; każdy zaznacza i odznacza tylko własne dni. Realtime włączony dla `availability`.
- Wydatki: widoczne dla członków grupy; edytuje i usuwa autor albo płacący. Bezpośrednio da się zmienić tylko `group_id`, `event_id`, `title`, `amount` i `paid_by` – kolumny paragonu zmieniają wyłącznie funkcje RPC.
- Zdjęcia paragonów (bucket `receipts`): widoczne dla członków grupy, dopóki paragon nie jest w archiwum; wgrywa i usuwa autor wydatku albo płacący.

## Funkcje (RPC)

Wywoływane z frontendu przez `supabase.rpc(...)`, tylko dla zalogowanych:

| Funkcja | Działanie | Błędy |
|---|---|---|
| `join_group(p_code)` | Dołącza zalogowanego użytkownika do grupy o podanym kodzie (wielkość liter i spacje bez znaczenia), zwraca `id` grupy. Ponowne dołączenie nic nie zmienia. | `invalid_invite_code` |
| `leave_group(p_group_id)` | Usuwa użytkownika z członków grupy. | `not_a_member`, `owner_cannot_leave` |
| `regenerate_invite_code(p_group_id)` | Nadaje grupie nowy kod (stary przestaje działać), zwraca go. Tylko właściciel. | `not_group_owner` |
| `set_availability_range(p_group_id, p_from, p_to, p_available?)` | Zaznacza (`true`, domyślnie) lub odznacza (`false`) jako dostępne wszystkie dni od `p_from` do `p_to` włącznie; zwraca liczbę zmienionych dni. Pojedynczy dzień: `p_from = p_to`. | `not_a_group_member`, `invalid_date_range`, `date_range_too_long` |
| `get_group_availability(p_group_id, p_from, p_to)` | Mapa dyspozycyjności: jeden wiersz na każdy dzień z zakresu – `{ day, available_count, member_count, available_users, everyone }`. Liczą się tylko obecni członkowie; `everyone = true` gdy mogą wszyscy. | `not_a_group_member`, `invalid_date_range` |
| `create_expense(p_group_id, p_title, p_amount, p_paid_by, p_participants, p_weights?, p_event_id?)` | Zapisuje wydatek i dzieli go między uczestników (równo albo według wag), zwraca `id` wydatku. | `not_a_group_member`, `invalid_expense_data`, `participants_required`, `duplicate_participants`, `weights_length_mismatch`, `invalid_weight` |
| `get_event_balances(p_event_id)` | Bilans wydarzenia: najkrótsza lista przelewów „kto komu ile” – wiersze `{ from_user, from_display_name, to_user, to_display_name, amount }`. Uwzględnia zapisane spłaty. | `event_not_found_or_forbidden` |
| `record_payment(p_event_id, p_from_user, p_to_user, p_amount)` | Zapisuje spłatę w wydarzeniu (od razu jako `settled = true`), zwraca `id`. Tylko dłużnik albo odbiorca; spłata może być częściowa. Po zapisie wystarczy ponownie pobrać bilans. | `not_a_settlement_party`, `invalid_amount`, `event_not_found_or_forbidden` |
| `get_group_balances(p_group_id)` | Bilans całej grupy para po parze (wszystkie wydatki). | `not_a_group_member` |
| `create_settlement(p_group_id, p_from_user, p_to_user, p_amount, p_settled?)` | Tworzy rozliczenie na poziomie grupy. Tylko strona rozliczenia. | `not_a_group_member`, `not_a_settlement_party` |
| `mark_settlement_paid(p_settlement_id)` | Oznacza niezapłacone rozliczenie jako zapłacone. Tylko strona rozliczenia. | `settlement_not_found_or_forbidden` |
| `set_expense_receipt(p_expense_id, p_path)` | Przypina do wydatku plik wgrany wcześniej do bucketa `receipts`. Tylko autor wydatku albo płacący. | `expense_not_found_or_forbidden`, `not_expense_editor`, `receipt_archived`, `invalid_receipt_path`, `receipt_file_not_found` |
| `remove_expense_receipt(p_expense_id)` | Odpina paragon od wydatku i zwraca ścieżkę odpiętego pliku (albo `null`), żeby można go było usunąć ze Storage. Tylko autor wydatku albo płacący. | `expense_not_found_or_forbidden`, `not_expense_editor`, `receipt_archived` |

Treść błędu trafia do `error.message` w odpowiedzi `supabase-js`.

## Zdjęcia paragonów

Zdjęcie leży w prywatnym buckecie Storage `receipts` (do 5 MB, tylko `image/jpeg`, `image/png`, `image/webp`), a wydatek wskazuje je kolumną `receipt_path`. Wydatek ma najwyżej jeden paragon.

- Ścieżka pliku ma zawsze postać `<group_id>/<expense_id>/<nazwa pliku>` – po folderach baza rozpoznaje grupę i wydatek, więc inna ścieżka zostanie odrzucona.
- Plików nie da się kasować z poziomu SQL (Supabase to blokuje) – usuwa się je przez Storage API.
- `receipt_archived_at` oznacza paragon przeniesiony do archiwum po opłaceniu wydatku w całości. Od tej chwili nikt nie odczyta pliku ani nie wgra nowego, a widok `expenses_details` zwraca `receipt_path = null` razem z datą archiwizacji.

Użycie z frontendu (`supabase-js`):

```js
// 1. Dodanie: najpierw wydatek, potem plik, na końcu przypięcie
const expenseId = await createExpense({ ... });
const path = `${groupId}/${expenseId}/${crypto.randomUUID()}.jpg`;
await supabase.storage.from('receipts').upload(path, file, { contentType: file.type });
await supabase.rpc('set_expense_receipt', { p_expense_id: expenseId, p_path: path });

// 2. Podgląd: bucket jest prywatny, więc potrzebny jest podpisany URL (tu ważny 5 minut)
const { data } = await supabase.storage.from('receipts').createSignedUrl(expense.receipt_path, 300);
// data.signedUrl -> <img src>

// 3. Usunięcie: odpięcie zwraca ścieżkę pliku do skasowania
const { data: oldPath } = await supabase.rpc('remove_expense_receipt', { p_expense_id: expenseId });
if (oldPath) await supabase.storage.from('receipts').remove([oldPath]);
```

Podmiana zdjęcia to wgranie pliku pod nową nazwą, `set_expense_receipt` z nową ścieżką i usunięcie starego pliku. Przy usuwaniu wydatku z paragonem trzeba najpierw usunąć plik – po skasowaniu wydatku nikt nie ma już do niego dostępu.

## Migracje

Pliki w `supabase/migrations/` mają format `<timestamp>_<nazwa>.sql` i są stosowane w kolejności.

Lokalnie (konfiguracja w `supabase/config.toml`) `npx supabase start` wgrywa je automatycznie, a `npx supabase db reset` czyści bazę i wgrywa je od nowa.

Na wspólny projekt Supabase:

```bash
npx supabase link --project-ref <project-ref>
npx supabase db push
```

Jeśli schemat początkowy był już wykonany ręcznie w SQL Editorze, uruchom tylko nowsze migracje (np. `20261103120000_fix_rls_and_groups.sql` i `20261103160000_group_invites.sql`).
