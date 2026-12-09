import { supabase } from './supabaseClient';

export const fetchExpenses = async (groupId) => {
    const { data, error } = await supabase
        .from('expenses_details')
        .select('*')
        .eq('group_id', groupId)
        .order('created_at', { ascending: false });

    if (error) throw error;
    return data;
};

export const createExpense = async ({ groupId, title, amount, paidBy, participants, weights }) => {
    const { data, error } = await supabase.rpc('create_expense', {
        p_group_id: groupId,
        p_title: title,
        p_amount: amount,
        p_paid_by: paidBy,
        p_participants: participants,
        p_weights: weights
    })
    if (error) throw error
    return data
}

export const fetchGroupBalances = async (groupId) => {
    const { data, error } = await supabase.rpc('get_group_balances', {
        p_group_id: groupId
    });

    if (error) throw error;
    return data;
};

export const markGroupBalancePaid = async ({ groupId, fromUser, toUser, amount }) => {
    const { data, error } = await supabase.rpc('create_settlement', {
        p_group_id: groupId,
        p_from_user: fromUser,
        p_to_user: toUser,
        p_amount: amount,
        p_settled: true
    });

    if (error) throw error;
    return data;
};

export const allocateBalancesToExpenses = (expenses, balances) => {
    const allocations = [];

    balances.forEach((balance) => {
        let remaining = Math.round(Number(balance.amount) * 100);
        const matchingExpenses = expenses
            .filter((expense) =>
                expense.paid_by === balance.to_user
                && Object.prototype.hasOwnProperty.call(expense.splits || {}, balance.from_user)
            )
            .sort((first, second) => new Date(second.created_at) - new Date(first.created_at));

        matchingExpenses.forEach((expense) => {
            if (remaining <= 0) return;

            const share = Math.round(Number(expense.splits[balance.from_user]) * 100);
            const amount = Math.min(share, remaining);
            if (amount <= 0) return;

            allocations.push({
                expense_id: expense.id,
                expense_title: expense.title,
                from_user: balance.from_user,
                to_user: balance.to_user,
                amount: amount / 100
            });
            remaining -= amount;
        });
    });

    return allocations;
};

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const MAX_SIZE = 5 * 1024 * 1024

export const uploadExpenseReceipt = async ({ groupId, expenseId, file }) => {
    if (!ALLOWED_TYPES.includes(file.type)) throw new Error('invalid_file_type')
    if (file.size > MAX_SIZE) throw new Error('file_too_large')

    const ext = file.type.split('/')[1]
    const path = `${groupId}/${expenseId}/${Date.now()}.${ext}`

    const { error: uploadError } = await supabase.storage
        .from('receipts')
        .upload(path, file, { contentType: file.type })
    if (uploadError) throw uploadError

    const { error } = await supabase.rpc('set_expense_receipt', {
        p_expense_id: expenseId,
        p_path: path
    })
    if (error) {
        await supabase.storage.from('receipts').remove([path]) // не оставляем сироту
        throw error
    }
    return path
}

export const removeExpenseReceipt = async (expenseId) => {
    const { data: oldPath, error } = await supabase.rpc('remove_expense_receipt', {
        p_expense_id: expenseId
    })
    if (error) throw error
    if (oldPath) await supabase.storage.from('receipts').remove([oldPath])
}

export const getReceiptUrl = async (path) => {
    const { data, error } = await supabase.storage
        .from('receipts')
        .createSignedUrl(path, 60)
    if (error) throw error
    return data.signedUrl
}
