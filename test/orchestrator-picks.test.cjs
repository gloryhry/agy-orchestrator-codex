const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {compileFunction} = require('node:vm');

const source = readFileSync(join(__dirname, '../scripts/orchestrator_picks.js'), 'utf8');
const load = compileFunction(`${source}\nreturn agyLabRestorePicks;`, ['console']);

// The host storage applies incoming patches in order and broadcasts each commit.
function nativeStorage(initial = {}) {
    const disk = {...initial};
    const listeners = new Set();
    let writes = Promise.resolve();
    return {
        async getItems() { return {...disk}; },
        onChanged(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        updateItems(changes) {
            writes = writes.then(() => {
                for (const [key, value] of Object.entries(changes)) {
                    if (value === null) delete disk[key];
                    else disk[key] = value;
                }
                for (const listener of listeners) listener(changes);
            });
            return writes;
        },
        async settle() {
            let last;
            do {
                last = writes;
                await last;
            } while (writes !== last);
        },
    };
}

async function openWindow(storage, initial = {}, report = console) {
    let picks = {...initial};
    const listeners = [];
    const pick = payload => ({type: 'pick', payload});
    const store = {
        getState: () => ({modelSelection: {orchestratorByConversation: picks}}),
        subscribe: listener => listeners.push(listener),
        dispatch(action) {
            const {conversationId = '', model, fallbackConversationId} = action.payload;
            picks = {...picks};
            if (action.type === 'close' || (model === 0 && fallbackConversationId === undefined)) {
                delete picks[conversationId];
            } else {
                picks[conversationId] = model;
            }
            listeners.forEach(listener => listener());
        },
    };
    await load(report)(store, pick, storage);
    return {
        picks: () => picks,
        choose: (conversationId, model) => store.dispatch(pick({conversationId, model})),
        close: conversationId => store.dispatch({type: 'close', payload: {conversationId}}),
    };
}

test('overlapping writes merge distinct conversations and sync the latest shared pick', async () => {
    const storage = nativeStorage();
    const [first, second] = await Promise.all([openWindow(storage), openWindow(storage)]);
    first.choose('first', 525);
    second.choose('second', 1202);
    first.choose('shared', 525);
    second.choose('shared', 532);
    first.choose('shared', 'default');
    first.choose('', 525);
    await storage.settle();
    const expected = {first: 525, second: 1202, shared: 'default'};
    assert.deepEqual(first.picks(), {...expected, '': 525});
    assert.deepEqual(second.picks(), expected);
    assert.deepEqual((await openWindow(storage)).picks(), expected);
});

test('legacy picks restore before opening, with explicit defaults and real deletions preserved', async () => {
    const legacy = [['planner', 525], ['default', 'default'], ['clear', 1205], ['side', 0], ['', 532]];
    const storage = nativeStorage({'agy-lab.orchestratorPicks': JSON.stringify(legacy)});
    const first = await openWindow(storage, {planner: 1200});
    assert.deepEqual(first.picks(), {planner: 1200, default: 'default', clear: 1205, side: 0});
    first.choose('clear', 0);
    first.close('side');
    await storage.settle();
    assert.deepEqual((await openWindow(storage)).picks(), {planner: 525, default: 'default'});
});

test('keeps a selection made in another window while the opening snapshot is read', async () => {
    const storage = nativeStorage();
    const first = await openWindow(storage);
    const read = await storage.getItems();
    const opening = Promise.withResolvers();
    const second = openWindow({...storage, getItems: () => opening.promise});
    first.choose('planner', 525);
    await storage.settle();
    opening.resolve(read);
    assert.deepEqual((await second).picks(), {planner: 525});
});

test('stores only the latest 500 selections when the legacy store is full', async () => {
    const legacy = Array.from({length: 500}, (_, index) => [`saved-${index}`, 525]);
    const storage = nativeStorage({'agy-lab.orchestratorPicks': JSON.stringify(legacy)});
    const window = await openWindow(storage);
    window.choose('new', 1205);
    await storage.settle();
    const restored = (await openWindow(storage)).picks();
    assert.equal(Object.keys(restored).length, 500);
    assert.equal(restored.new, 1205);
    assert.equal(restored['saved-0'], undefined);
    assert.equal(restored['saved-1'], 525);
});

test('reports a failed write and keeps the selection in the current window', async () => {
    const storage = nativeStorage();
    const failure = new Error('read-only storage');
    const reported = Promise.withResolvers();
    storage.updateItems = async () => { throw failure; };
    const window = await openWindow(storage, {}, {error: (...args) => reported.resolve(args)});
    window.choose('a', 525);
    assert.equal((await reported.promise)[1], failure);
    assert.equal(window.picks().a, 525);
});
