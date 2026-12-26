// Serves "sync" requests from BudgetLens: finds a Credit Karma tab, asks its
// content script for a BudgetLens bundle and returns it to the page.
const TRANSACTIONS_URL = 'https://www.creditkarma.com/networth/transactions';
const CREDIT_KARMA = '*://www.creditkarma.com/*';

// Set in the popup under Advanced. A page can never add itself.
const SETTINGS = { syncEnabled: true, customOrigins: [] };
const SELF_HOSTED = 'self-hosted-bridge';

function isBuiltInOrigin(origin) {
    return origin === 'https://budgetlens.cbangera.com'
        || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

// Match patterns cannot name a port; the exact origin is checked on each request.
function matchPattern(origin) {
    const { protocol, hostname } = new URL(origin);
    return `${protocol}//${hostname}/*`;
}

/** Runs the bridge on the self-hosted addresses the user has allowed. */
async function registerBridges() {
    const { customOrigins } = await chrome.storage.local.get(SETTINGS);
    const matches = [];
    for (const pattern of new Set(customOrigins.map(matchPattern))) {
        if (await chrome.permissions.contains({ origins: [pattern] })) matches.push(pattern);
    }
    await chrome.scripting.unregisterContentScripts({ ids: [SELF_HOSTED] }).catch(() => {});
    if (matches.length) {
        await chrome.scripting.registerContentScripts([
            { id: SELF_HOSTED, js: ['bridge.js'], matches }
        ]);
    }
}

// One at a time: adding an address changes both storage and permissions.
let registering = Promise.resolve();
function refreshBridges() {
    registering = registering.then(registerBridges).catch(error => console.error(error));
}

chrome.runtime.onInstalled.addListener(refreshBridges);
chrome.storage.onChanged.addListener(refreshBridges);
chrome.permissions.onAdded.addListener(refreshBridges);
chrome.permissions.onRemoved.addListener(refreshBridges);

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

async function answer(request, sender) {
    const { syncEnabled, customOrigins } = await chrome.storage.local.get(SETTINGS);
    const origin = new URL(sender.url).origin;
    if (sender.id !== chrome.runtime.id
        || !(isBuiltInOrigin(origin) || customOrigins.includes(origin))) {
        throw new Error('This page may not request your data.');
    }
    if (request.type === 'ping') {
        return { ok: true, version: chrome.runtime.getManifest().version };
    }
    if (!syncEnabled) {
        throw new Error('BudgetLens sync is turned off. Turn it on in the extension under Advanced.');
    }
    return { ok: true, bundle: await sync(request, sender.tab) };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action !== 'budgetlensSync') return false;
    answer(request, sender).then(
        sendResponse,
        error => sendResponse({ ok: false, error: error.message })
    );
    return true;
});
