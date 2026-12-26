// Serves "sync" requests from BudgetLens: finds a Credit Karma tab, asks its
// content script for a BudgetLens bundle and returns it to the page.
const TRANSACTIONS_URL = 'https://www.creditkarma.com/networth/transactions';
const CREDIT_KARMA = '*://www.creditkarma.com/*';

function isAllowedOrigin(origin) {
    return origin === 'https://budgetlens.cbangera.com'
        || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function isDate(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function waitForLoad(tabId, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        const finish = error => {
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(listener);
            if (error) reject(error);
            else resolve();
        };
        const listener = (id, change) => {
            if (id === tabId && change.status === 'complete') finish();
        };
        const timer = setTimeout(
            () => finish(new Error('Credit Karma took too long to load.')),
            timeoutMs
        );
        chrome.tabs.onUpdated.addListener(listener);
    });
}

async function creditKarmaTab() {
    const [open] = await chrome.tabs.query({ url: CREDIT_KARMA });
    if (open) return { tab: open, opened: false };
    const tab = await chrome.tabs.create({ url: TRANSACTIONS_URL, active: false });
    await waitForLoad(tab.id);
    return { tab, opened: true };
}

async function askTab(tabId, message) {
    try {
        return await chrome.tabs.sendMessage(tabId, message);
    } catch {
        // The tab was loaded before the extension was, so it has no content script yet.
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
        return chrome.tabs.sendMessage(tabId, message);
    }
}

async function sync({ startDate, endDate }) {
    if (!isDate(startDate) || !isDate(endDate) || startDate > endDate) {
        throw new Error('The date range is not valid.');
    }
    const { tab, opened } = await creditKarmaTab();
    const response = await askTab(tab.id, { action: 'buildBudgetLensBundle', startDate, endDate });
    if (response?.status !== 'ok') {
        // Leave the tab open so the user can sign in there.
        throw new Error(
            `${(response?.message || 'Credit Karma did not answer').replace(/\.$/, '')}. ` +
            'Check that you are signed in to Credit Karma, then try again.'
        );
    }
    if (opened) await chrome.tabs.remove(tab.id);
    return response.bundle;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action !== 'budgetlensSync') return false;
    if (sender.id !== chrome.runtime.id || !isAllowedOrigin(new URL(sender.url).origin)) {
        sendResponse({ ok: false, error: 'This page may not request your data.' });
        return false;
    }
    if (request.type === 'ping') {
        sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
        return false;
    }
    sync(request).then(
        bundle => sendResponse({ ok: true, bundle }),
        error => sendResponse({ ok: false, error: error.message })
    );
    return true;
});
