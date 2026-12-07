import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { fetchGroup } from '../Context/groupsApi';
import {
    allocateBalancesToExpenses,
    fetchExpenses,
    fetchGroupBalances,
    markGroupBalancePaid
} from '../Context/expensesApi';
import { supabase } from '../Context/supabaseClient';
import { UserAuth } from '../Context/AuthContext';

const formatPLN = (amount) =>
    Number(amount).toLocaleString('pl-PL', { style: 'currency', currency: 'PLN' });

const BalancesPage = () => {
    const { id } = useParams();
    const { session } = UserAuth();
    const [balances, setBalances] = useState([]);
    const [allocations, setAllocations] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [actionError, setActionError] = useState('');
    const [payingBalance, setPayingBalance] = useState('');
    const userId = session?.user?.id;
    const personalBalances = balances.filter((balance) =>
        balance.from_user === userId || balance.to_user === userId
    );

    const personalTotals = personalBalances.reduce((totals, balance) => {
        const amount = Number(balance.amount);
        if (balance.to_user === userId) totals.owed += amount;
        if (balance.from_user === userId) totals.owes += amount;
        return totals;
    }, { owed: 0, owes: 0 });

    const refreshBalances = useCallback(async () => {
        const [expenses, groupBalances] = await Promise.all([
            fetchExpenses(id),
            fetchGroupBalances(id)
        ]);
        setBalances(groupBalances || []);
        setAllocations(allocateBalancesToExpenses(expenses, groupBalances || []));
    }, [id]);

    useEffect(() => {
        let active = true;

        const loadBalances = async () => {
            try {
                const group = await fetchGroup(id);
                if (!group) {
                    if (active) setLoadError('Grupa nie istnieje albo nie jesteś jej członkiem');
                    return;
                }

                await refreshBalances();
            } catch (err) {
                console.error('Błąd pobierania bilansu: ', err);
                if (active) setLoadError('Nie udało się pobrać bilansu grupy');
            } finally {
                if (active) setLoading(false);
            }
        };

        loadBalances();

        const channel = supabase
            .channel(`group-balances-${id}`)
            .on('postgres_changes', {
                event: '*',
                schema: 'public',
                table: 'expenses',
                filter: `group_id=eq.${id}`
            }, () => {
                refreshBalances().catch((err) => {
                    console.error('Błąd odświeżania bilansu: ', err);
                    if (active) setLoadError('Nie udało się odświeżyć bilansu grupy');
                });
            })
            .on('postgres_changes', {
                event: '*',
                schema: 'public',
                table: 'settlements',
                filter: `group_id=eq.${id}`
            }, () => {
                refreshBalances().catch((err) => {
                    console.error('Błąd odświeżania bilansu: ', err);
                    if (active) setLoadError('Nie udało się odświeżyć bilansu grupy');
                });
            })
            .subscribe();

        return () => {
            active = false;
            supabase.removeChannel(channel);
        };
    }, [id, refreshBalances]);

    const handleMarkPaid = async (balance) => {
        const key = `${balance.from_user}-${balance.to_user}`;
        setPayingBalance(key);
        setActionError('');

        try {
            await markGroupBalancePaid({
                groupId: id,
                fromUser: balance.from_user,
                toUser: balance.to_user,
                amount: balance.amount
            });
            await refreshBalances();
        } catch (err) {
            console.error('Błąd oznaczania spłaty: ', err);
            setActionError('Nie udało się oznaczyć długu jako spłaconego. Spróbuj ponownie.');
        } finally {
            setPayingBalance('');
        }
    };

    if (loading) {
        return <p className="text-center pt-24">Ładowanie...</p>;
    }

    return (
        <div className="max-w-3xl mx-auto pt-24 pb-12 px-4">
            <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
                <Link to={`/groups/${id}`} className="text-green-600 underline hover:text-green-800">
                    ← Wróć do grupy
                </Link>
                <h1 className="text-3xl font-bold mt-4">Bilans</h1>
                <p className="text-gray-600 mt-1">
                    Twoje nierozliczone wydatki i rozliczenia
                </p>

                {loadError ? (
                    <p className="text-red-600 mt-4">{loadError}</p>
                ) : personalBalances.length === 0 ? (
                    <div className="mt-6 rounded-xl border border-emerald-200 bg-emerald-50 p-5 text-center">
                        <p className="text-lg font-semibold text-emerald-800">Wszystko rozliczone po Twojej stronie</p>
                        <p className="mt-1 text-sm text-emerald-700">Nie masz nierozliczonych udziałów w wydatkach.</p>
                    </div>
                ) : (
                    <>
                        <div className="mt-6 grid gap-3 sm:grid-cols-2">
                            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                                <p className="text-sm font-medium text-emerald-800">Tobie są winni</p>
                                <p className="mt-1 text-2xl font-bold text-emerald-900">
                                    {formatPLN(personalTotals.owed)}
                                </p>
                            </div>
                            <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
                                <p className="text-sm font-medium text-amber-800">Ty oddajesz</p>
                                <p className="mt-1 text-2xl font-bold text-amber-900">
                                    {formatPLN(personalTotals.owes)}
                                </p>
                            </div>
                        </div>

                        <ul className="mt-6 flex flex-col gap-3">
                        {personalBalances.map((balance) => {
                            const key = `${balance.from_user}-${balance.to_user}`;
                            const isOwedToUser = balance.to_user === userId;
                            const description = isOwedToUser
                                ? `${balance.from_display_name || 'Użytkownik'} oddaje Tobie`
                                : `Oddajesz użytkownikowi ${balance.to_display_name || 'Użytkownik'}`;
                            const role = isOwedToUser ? 'Do odbioru' : 'Do zapłaty';
                            const roleStyles = isOwedToUser
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                : 'border-amber-200 bg-amber-50 text-amber-800';
                            const expenseItems = allocations.filter((allocation) =>
                                allocation.from_user === balance.from_user
                                && allocation.to_user === balance.to_user
                            );

                            return (
                                <li
                                    key={key}
                                    className="flex flex-col gap-4 rounded-xl border border-gray-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between sm:p-5"
                                >
                                    <div className="min-w-0">
                                        <span className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold ${roleStyles}`}>
                                            {role}
                                        </span>
                                        <p className="mt-2 font-medium text-gray-800">{description}</p>
                                        <ul className="mt-2 space-y-1 text-sm text-gray-600">
                                            {expenseItems.map((item) => (
                                                <li key={item.expense_id} className="flex justify-between gap-4">
                                                    <span>• {item.expense_title}</span>
                                                    <span className="shrink-0">{formatPLN(item.amount)}</span>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                    <div className="flex shrink-0 flex-col gap-2 sm:items-end">
                                        <p className="text-2xl font-bold text-gray-900">{formatPLN(balance.amount)}</p>
                                        <button
                                            type="button"
                                            onClick={() => handleMarkPaid(balance)}
                                            disabled={Boolean(payingBalance)}
                                            className="rounded-lg bg-green-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
                                        >
                                            {payingBalance === key ? 'Zapisywanie...' : 'Oznacz jako spłacone'}
                                        </button>
                                    </div>
                                </li>
                            );
                        })}
                        </ul>
                    </>
                )}

                {actionError && <p className="text-red-600 text-sm mt-4">{actionError}</p>}
            </div>
        </div>
    );
};

export default BalancesPage;
