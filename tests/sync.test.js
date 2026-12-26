const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

function load(chrome, settings = {}, fetch = async () => { throw new Error('offline'); }) {
    let listener;
    const event = { addListener: () => {} };
    const context = {
        chrome: {
            storage: {
                local: { get: async defaults => ({ ...defaults, ...settings }) },
                onChanged: event
            },
            permissions: {
                onAdded: event,
                onRemoved: event,
                contains: async () => !settings.revoked
            },
            action: { setBadgeText: async () => {} },
            ...chrome,
            runtime: {
                id: 'self',
                getManifest: () => ({ version: '2.3' }),
                onInstalled: event,
                onStartup: event,
                onMessage: { addListener: added => { listener = added; } }
            }
        },
        URL,
        fetch,
        // Polling waits are instant in tests.
        setTimeout: run => setTimeout(run, 0),
        clearTimeout
    };
    vm.createContext(context);
    vm.runInContext(source, context);
    return (request, url) => new Promise(resolve => {
        listener({ action: 'budgetlensSync', ...request }, { id: 'self', url }, resolve);
    });
}

const range = { type: 'sync', startDate: '2030-01-01', endDate: '2030-01-08' };

test('only BudgetLens and local pages are answered', async () => {
    const send = load({});
    assert.equal((await send({ type: 'ping' }, 'https://budgetlens.cbangera.com/imports')).ok, true);
    assert.equal((await send({ type: 'ping' }, 'http://localhost:5173/')).ok, true);
    for (const url of ['https://example.com/', 'https://budgetlens.cbangera.com.evil.test/']) {
        assert.equal((await send(range, url)).ok, false);
    }
});

test('a self-hosted address is answered only once the user has added it', async () => {
    const url = 'https://budget.example.com:8443/imports';
    assert.equal((await load({})({ type: 'ping' }, url)).ok, false);
    const added = load({}, { customOrigins: ['https://budget.example.com:8443'] });
    assert.equal((await added({ type: 'ping' }, url)).ok, true);
    assert.equal((await added({ type: 'ping' }, 'https://budget.example.com/')).ok, false);
    const revoked = load({}, { customOrigins: ['https://budget.example.com:8443'], revoked: true });
    assert.equal((await revoked({ type: 'ping' }, url)).ok, false);
});

test('turning sync off refuses every page without opening Credit Karma', async () => {
    const send = load({}, { syncEnabled: false });
    const answer = await send(range, 'http://localhost:5173/');
    assert.equal(answer.ok, false);
    assert.match(answer.error, /turned off/);
});

test('a newer release is reported, and an unreachable GitHub is not an error', async () => {
    const released = tag => async () => ({ ok: true, json: async () => ({ tag_name: tag }) });
    const ask = (fetch) => load(
        { storage: { local: { get: async d => d, set: async () => {} }, onChanged: { addListener: () => {} } } },
        {},
        fetch
    )({ action: 'availableUpdate' });
    assert.equal(await ask(released('v2.10')), '2.10');
    assert.equal(await ask(released('v2.3')), null);
    assert.equal(await ask(async () => { throw new Error('offline'); }), null);
});

test('only sync requests read data, and only real dates', async () => {
    const send = load({});
    const page = 'http://localhost:5173/';
    assert.match((await send({ ...range, type: 'export' }, page)).error, /not supported/);
    assert.match((await send({ ...range, endDate: '2030-02-30' }, page)).error, /date range/);
});

test('an opened tab is closed when collecting fails', async () => {
    const chrome = fakeTabs({ states: [], open: false });
    const ask = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = async (id, message) =>
        message.action === 'checkSignIn' ? ask(id, message) : { status: 'error', message: 'broke' };
    const answer = await load(chrome)(range, 'http://localhost:5173/');
    assert.equal(answer.error, 'broke');
    assert.deepEqual(chrome.log.at(-1), ['remove', 9]);
});

function fakeTabs({ states, open = true }) {
    const log = [];
    return {
        log,
        tabs: {
            query: async () => (open ? [{ id: 7, windowId: 1 }] : []),
            create: async options => {
                log.push(['create', options.active]);
                return { id: 9, windowId: 1 };
            },
            get: async id => ({ id }),
            update: async (id, changes) => { log.push(['show', id, Boolean(changes.url)]); },
            sendMessage: async (id, message) => {
                if (message.action === 'checkSignIn') return states.shift() || { status: 'ok' };
                log.push(['build', id, message.startDate]);
                return { status: 'ok', bundle: { format: 'budgetlens' } };
            },
            remove: async id => { log.push(['remove', id]); }
        },
        windows: { update: async () => {} }
    };
}

const page = 'http://127.0.0.1:4173/imports';

test('a signed-in open tab is used as it is', async () => {
    const chrome = fakeTabs({ states: [] });
    const response = await load(chrome)(range, page);
    assert.equal(response.bundle.format, 'budgetlens');
    assert.deepEqual(chrome.log, [['build', 7, '2030-01-01']]);
});

test('a signed-out user is shown Credit Karma once and the sync then finishes', async () => {
    const signedOut = { status: 'signedOut' };
    const chrome = fakeTabs({ states: [signedOut, signedOut, signedOut], open: false });
    const response = await load(chrome)(range, page);
    assert.equal(response.ok, true);
    assert.deepEqual(chrome.log, [
        ['create', false],
        ['show', 9, true],
        ['build', 9, '2030-01-01'],
        ['remove', 9]
    ]);
});

test('failures and bad dates are reported', async () => {
    const chrome = fakeTabs({ states: [{ status: 'error', message: 'Query changed.' }] });
    const send = load(chrome);
    assert.match((await send(range, page)).error, /Query changed/);
    assert.match((await send({ ...range, startDate: '2031-01-01' }, page)).error, /date range/);
});

test('the sync bundle covers the whole last day and survives missing wealth data', async () => {
    const content = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
    const context = {
        chrome: { runtime: { onMessage: { addListener() {} } } },
        console: { ...console, warn() {} },
        setTimeout,
        clearTimeout
    };
    vm.createContext(context);
    vm.runInContext(content, context);
    let asked;
    context.fetchTransactionsViaAPI = async (start, end) => {
        asked = [start, end];
        return [{ date: '2030-01-08', description: 'Coffee', amount: -3 }];
    };
    context.fetchGraphHistory = async () => { throw new Error('unavailable'); };
    context.fetchCurrentWealthSnapshots = async () => { throw new Error('unavailable'); };

    const bundle = await context.collectSyncBundle('2030-01-01', '2030-01-08');

    assert.deepEqual(asked, ['2030-01-01', '2030-01-08T23:59:59']);
    assert.equal(bundle.transactions[0].description, 'Coffee');
    assert.equal(bundle.netWorthHistory.length, 0);
    assert.equal(bundle.wealthAccounts.length, 0);
});

test('a failed fetch is an error, but an empty range is not', async () => {
    const context = {
        chrome: { runtime: { onMessage: { addListener: () => {} } } },
        console: { log: () => {}, warn: () => {}, error: () => {} },
        fetch: async () => { throw new Error('offline'); }
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'), context);
    context.getAuthHeaders = async () => ({});
    const run = completed => {
        context.fetchHistoricalTransactions = async () => ({ transactions: [], completed, aborted: false });
        return context.fetchTransactionsViaAPI('2030-01-01', '2030-01-08', () => {}, undefined, { strict: true });
    };
    await assert.rejects(run(false), /did not return your transactions/);
    assert.equal((await run(true)).length, 0);
});

test('a sync waiting its turn is refused once sync is turned off', async () => {
    const settings = {};
    const chrome = fakeTabs({ states: [] });
    const ask = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = async (id, message) => {
        if (message.action === 'buildBudgetLensBundle') settings.syncEnabled = false;
        return ask(id, message);
    };
    const send = load(chrome, settings);
    const answers = await Promise.all([send(range, page), send(range, page)]);
    for (const answer of answers) assert.match(answer.error, /turned off/);
    assert.equal(chrome.log.filter(([step]) => step === 'build').length, 1);
});

test('a collection that never answers times out and lets the next sync run', async () => {
    const chrome = fakeTabs({ states: [], open: false });
    const ask = chrome.tabs.sendMessage;
    let builds = 0;
    chrome.tabs.sendMessage = (id, message) =>
        message.action === 'buildBudgetLensBundle' && (builds += 1) === 1
            ? new Promise(() => {})
            : ask(id, message);
    let cancelled = 0;
    const reply = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = async (id, message) => {
        if (message.action !== 'cancelBudgetLensBundle') return reply(id, message);
        cancelled += 1;
        return { status: 'ok' };
    };
    const send = load(chrome);
    const [stuck, next] = await Promise.all([send(range, page), send(range, page)]);
    assert.equal(cancelled, 1);
    assert.match(stuck.error, /too long/);
    assert.equal(next.ok, true);
    assert.equal(chrome.log.filter(([step]) => step === 'remove').length, 2);
});

test('a failed update check is not repeated the same day', async () => {
    const stored = {};
    let requests = 0;
    const send = load(
        { storage: {
            local: {
                get: async defaults => ({ ...defaults, ...stored }),
                set: async values => { Object.assign(stored, values); }
            },
            onChanged: { addListener: () => {} }
        } },
        {},
        async () => { requests += 1; return { ok: false }; }
    );
    await Promise.all([send({ action: 'availableUpdate' }), send({ action: 'availableUpdate' })]);
    await send({ action: 'availableUpdate' });
    assert.equal(requests, 1);
});

test('a strict fetch rejects an answer with no transaction list', async () => {
    let body;
    const context = {
        chrome: { runtime: { onMessage: { addListener: () => {} } } },
        console: { log: () => {}, warn: () => {}, error: () => {} },
        fetch: async () => ({ ok: true, json: async () => body })
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'), context);
    context.getAuthHeaders = async () => ({});
    context.fetchHistoricalTransactions = async () => ({ transactions: [], completed: false, aborted: false });
    const run = () => context.fetchTransactionsViaAPI('2030-01-01', '2030-01-08', () => {}, undefined, { strict: true });
    body = { data: { prime: {} } };
    await assert.rejects(run(), /did not return your transactions/);
    body = { data: { prime: { transactionList: { transactions: [] } } } };
    assert.equal((await run()).length, 0);
});

test('a cancelled collection returns no bundle', async () => {
    let listener;
    const context = {
        chrome: { runtime: { onMessage: { addListener: added => { listener ??= added; } } } },
        console: { log: () => {}, warn: () => {}, error: () => {} },
        AbortController
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'), context);
    let finish;
    let given;
    context.fetchTransactionsViaAPI = (start, end, progress, signal) => {
        given = signal;
        return new Promise(resolve => { finish = resolve; });
    };
    context.fetchGraphHistory = async () => [];
    context.fetchCurrentWealthSnapshots = async () => ({ breakdownRows: [], accountRows: [] });

    const response = new Promise(resolve => {
        listener({ action: 'buildBudgetLensBundle', startDate: '2030-01-01', endDate: '2030-01-08' }, {}, resolve);
    });
    listener({ action: 'cancelBudgetLensBundle' }, {}, () => {});
    assert.equal(given.aborted, true);
    finish([]);
    assert.match((await response).message, /cancelled/);
});
