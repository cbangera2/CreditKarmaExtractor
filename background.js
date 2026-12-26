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

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// Chrome stops a service worker that spends five minutes on one request.
const SIGN_IN_TIMEOUT_MS = 4 * 60 * 1000;
const POLL_MS = 2000;
const LOAD_ATTEMPTS = 15;

async function creditKarmaTab() {
    const [open] = await chrome.tabs.query({ url: CREDIT_KARMA });
    if (open) return { tab: open, opened: false };
    const tab = await chrome.tabs.create({ url: TRANSACTIONS_URL, active: false });
    return { tab, opened: true };
}

// Null while the page is loading, so the caller can try again.
async function askTab(tabId, message) {
    try {
        return await chrome.tabs.sendMessage(tabId, message);
    } catch {
        // The tab was loaded before the extension was, or is between pages.
        try {
            await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
            return await chrome.tabs.sendMessage(tabId, message);
        } catch {
            return null;
        }
    }
}

async function show(tab, extra = {}) {
    await chrome.tabs.update(tab.id, { ...extra, active: true });
    if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
}

/** Resolves once the tab has a working session, showing it if a sign-in is needed. */
async function signIn(tab) {
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    let shown = false;
    let silent = 0;
    while (Date.now() < deadline) {
        // Throws once the tab is gone, which ends the wait.
        await chrome.tabs.get(tab.id).catch(() => {
            throw new Error('The Credit Karma tab was closed before the sync finished.');
        });
        const state = await askTab(tab.id, { action: 'checkSignIn' });
        if (state?.status === 'ok') return shown;
        if (state?.status === 'error') throw new Error(`Credit Karma: ${state.message}`);
        silent = state ? 0 : silent + 1;
        if (!shown && (state?.status === 'signedOut' || silent >= LOAD_ATTEMPTS)) {
            // Loading it again sends a signed-out visitor to the sign-in page.
            await show(tab, { url: TRANSACTIONS_URL });
            shown = true;
        }
        await pause(POLL_MS);
    }
    throw new Error('Timed out waiting for the Credit Karma sign-in. Sign in, then sync again.');
}

async function sync({ startDate, endDate }, budgetLensTab) {
    if (!isDate(startDate) || !isDate(endDate) || startDate > endDate) {
        throw new Error('The date range is not valid.');
    }
    const { tab, opened } = await creditKarmaTab();
    const askedToSignIn = await signIn(tab);
    if (askedToSignIn && budgetLensTab) await show(budgetLensTab);
    const response = await askTab(tab.id, { action: 'buildBudgetLensBundle', startDate, endDate });
    if (response?.status !== 'ok') {
        throw new Error(response?.message || 'Credit Karma did not answer. Try again.');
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
    sync(request, sender.tab).then(
        bundle => sendResponse({ ok: true, bundle }),
        error => sendResponse({ ok: false, error: error.message })
    );
    return true;
});
