import { supabase } from './supabaseClient';

// Mapa dyspozycyjności grupy: jeden wiersz na każdy dzień z zakresu
// { day: 'YYYY-MM-DD', available_count, member_count, available_users: [userId], everyone }
export const fetchGroupAvailability = async (groupId, from, to) => {
    const { data, error } = await supabase.rpc('get_group_availability', {
        p_group_id: groupId,
        p_from: from,
        p_to: to,
    });

    if (error) throw error;
    return data;
};

// Zaznacza (available = true) albo odznacza (false) wszystkie dni od `from` do `to` włącznie
// dla zalogowanego użytkownika. Pojedynczy dzień: from === to.
export const setAvailabilityRange = async (groupId, from, to, available) => {
    const { data, error } = await supabase.rpc('set_availability_range', {
        p_group_id: groupId,
        p_from: from,
        p_to: to,
        p_available: available,
    });

    if (error) throw error;
    return data;
};

// Nasłuchiwanie zmian dyspozycyjności w grupie (Realtime) – zwraca funkcję do odsubskrybowania
export const subscribeToAvailability = (groupId, onChange) => {
    const channel = supabase
        .channel(`availability:${groupId}`)
        .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'availability', filter: `group_id=eq.${groupId}` },
            onChange
        )
        .subscribe();

    return () => supabase.removeChannel(channel);
};

export const availabilityErrorMessage = (error) => {
    switch (error?.message) {
        case 'not_a_group_member':
            return "Nie jesteś członkiem tej grupy";
        case 'invalid_date_range':
            return "Nieprawidłowy zakres dat";
        case 'date_range_too_long':
            return "Możesz zaznaczyć maksymalnie rok naraz";
        default:
            return "Nie udało się zapisać dyspozycyjności. Spróbuj ponownie";
    }
};
