const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

function load(chrome) {
    let listener;
    const context = {
        chrome: {
            ...chrome,
            runtime: {
                id: 'self',
                getManifest: () => ({ version: '2.3' }),
                onMessage: { addListener: added => { listener = added; } }
            }
        },
        URL,
        setTimeout,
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

test('a sync returns the bundle from an open Credit Karma tab and leaves it open', async () => {
    const asked = [];
    const send = load({
        tabs: {
            query: async () => [{ id: 7 }],
            sendMessage: async (tabId, message) => {
                asked.push([tabId, message.action, message.startDate]);
                return { status: 'ok', bundle: { format: 'budgetlens' } };
            },
            remove: async () => assert.fail('the user opened this tab')
        }
    });
    const response = await send(range, 'http://127.0.0.1:4173/imports');
    assert.equal(response.bundle.format, 'budgetlens');
    assert.deepEqual(asked, [[7, 'buildBudgetLensBundle', '2030-01-01']]);
});

test('failures and bad dates are reported', async () => {
    const send = load({
        tabs: {
            query: async () => [{ id: 7 }],
            sendMessage: async () => ({ status: 'error', message: 'No access token.' })
        }
    });
    const page = 'http://localhost/';
    assert.match((await send(range, page)).error, /signed in/);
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
