async function agyLabRestorePicks(store, pick, storage) {
    const legacyKey = 'agy-lab.orchestratorPicks';
    const prefix = 'agy-lab.orchestratorPick.';
    const limit = 500;
    const picks = () => store.getState().modelSelection.orchestratorByConversation;
    const report = error => console.error('[AGY Lab] Could not save Orchestrator selections', error);
    const pending = new Map();
    const saved = new Map();
    let legacy;
    let earlyChanges = {};
    let previous = picks();
    let restoring = false;

    function restore(id, model) {
        if (model === picks()[id]) return;
        restoring = true;
        try {
            store.dispatch(pick(model === undefined
                ? {conversationId: id, model: 0}
                : {conversationId: id, model, fallbackConversationId: id}));
        } finally {
            restoring = false;
        }
    }

    function receive(changes, sync) {
        for (const [key, raw] of Object.entries(changes)) {
            if (!key.startsWith(prefix) || key === prefix) continue;
            const id = key.slice(prefix.length);
            const record = raw === null ? legacy.get(id) : JSON.parse(raw);
            saved.delete(id);
            if (record?.[0] != null) saved.set(id, record);
            if (sync && !pending.has(id)) restore(id, saved.get(id)?.[0]);
        }
    }

    // Keep the old array as an immutable migration source. A deletion must also
    // mask its old entry individually so a second window cannot bring it back.
    const deleteValue = id => legacy.has(id) ? 'null' : null;
    const unsubscribe = storage.onChanged(changes => {
        if (earlyChanges) Object.assign(earlyChanges, changes);
        else receive(changes, true);
    });
    try {
        const items = await storage.getItems();
        legacy = new Map(JSON.parse(items[legacyKey] ?? '[]')
            .filter(([id]) => id).map(([id, model]) => [id, [model, 0]]));
        for (const entry of legacy) saved.set(...entry);
        receive({...items, ...earlyChanges}, false);
        earlyChanges = undefined;
        for (const [id, [model]] of saved) {
            if (!(id in picks())) restore(id, model);
        }
        previous = picks();
    } catch (error) {
        unsubscribe();
        throw error;
    }

    async function save(changes, updates) {
        try {
            // Native storage serializes writes. Separate keys keep a window's
            // patch from overwriting the selections made in another window.
            await storage.updateItems(changes);
            for (const [id, update] of updates) {
                if (pending.get(id) !== update) continue;
                pending.delete(id);
                restore(id, saved.get(id)?.[0]);
            }
            if (saved.size <= limit) return;
            const oldest = [...saved].filter(([id]) => !pending.has(id))
                .sort((left, right) => left[1][1] - right[1][1]).slice(0, saved.size - limit);
            if (oldest.length) {
                await storage.updateItems(Object.fromEntries(oldest.map(([id]) => [prefix + id, deleteValue(id)])));
            }
        } catch (error) {
            for (const [id, update] of updates) {
                if (pending.get(id) === update) pending.delete(id);
            }
            report(error);
        }
    }

    store.subscribe(() => {
        const current = picks();
        if (current === previous) return;
        const before = previous;
        previous = current;
        if (restoring) return;
        const changes = {};
        const updates = new Map();
        for (const id of new Set([...Object.keys(before), ...Object.keys(current)])) {
            if (!id || before[id] === current[id]) continue;
            const model = current[id];
            const update = Symbol();
            pending.set(id, update);
            updates.set(id, update);
            changes[prefix + id] = model === undefined ? deleteValue(id) : JSON.stringify([model, Date.now()]);
        }
        if (updates.size) void save(changes, updates);
    });
}
