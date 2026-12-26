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
chrome.storage.onChanged.addListener(changes => {
    if (changes.customOrigins) refreshBridges();
});
chrome.permissions.onAdded.addListener(refreshBridges);
chrome.permissions.onRemoved.addListener(refreshBridges);

// Asks GitHub which release is newest, at most once a day.
const LATEST_RELEASE = 'https://api.github.com/repos/cbangera2/CreditKarmaExtractor/releases/latest';
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

function isNewer(candidate, current) {
    const parts = version => version.replace(/^v/, '').split('.').map(Number);
    const [a, b] = [parts(candidate), parts(current)];
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        const difference = (a[i] || 0) - (b[i] || 0);
        if (difference !== 0) return difference > 0;
    }
    return false;
}

async function checkRelease() {
    const { release } = await chrome.storage.local.get({ release: null });
    if (release && Date.now() - release.checkedAt < CHECK_EVERY_MS) return release.version;
    // A failed check counts as today's too, and keeps the last known version.
    let version = release?.version ?? null;
    try {
        const response = await fetch(LATEST_RELEASE);
        if (response.ok) version = String((await response.json()).tag_name).replace(/^v/, '');
    } catch {
        // Offline.
    }
    await chrome.storage.local.set({ release: { version, checkedAt: Date.now() } });
    return version;
}

// Callers that arrive during a check share it.
let checking = null;
function latestRelease() {
    checking ??= checkRelease().finally(() => { checking = null; });
    return checking;
}

/** The newer release's version, or null when this one is current. Marks the icon too. */
async function availableUpdate() {
    const latest = await latestRelease();
    const newer = latest && isNewer(latest, chrome.runtime.getManifest().version) ? latest : null;
    await chrome.action.setBadgeText({ text: newer ? 'new' : '' });
    return newer;
}

chrome.runtime.onStartup.addListener(availableUpdate);
chrome.runtime.onInstalled.addListener(availableUpdate);

function isDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    // Date parsing rolls 30 February into March, so compare the round trip.
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// Chrome stops a service worker that spends five minutes on one request.
const SIGN_IN_TIMEOUT_MS = 4 * 60 * 1000;
const COLLECT_TIMEOUT_MS = 4 * 60 * 1000;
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

const TIMED_OUT = 'Timed out waiting for the Credit Karma sign-in. Sign in, then sync again.';

async function before(deadline, promise, message = TIMED_OUT) {
    let timer;
    const expired = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), Math.max(0, deadline - Date.now()));
    });
    try {
        return await Promise.race([promise, expired]);
    } finally {
        clearTimeout(timer);
    }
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
        const state = await before(deadline, askTab(tab.id, { action: 'checkSignIn' }));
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
    throw new Error(TIMED_OUT);
}

async function sync({ startDate, endDate }, budgetLensTab) {
    if (!isDate(startDate) || !isDate(endDate) || startDate > endDate) {
        throw new Error('The date range is not valid.');
    }
    const { tab, opened } = await creditKarmaTab();
    const askedToSignIn = await signIn(tab);
    if (askedToSignIn && budgetLensTab) await show(budgetLensTab);
    // A tab still waiting for a sign-in stays open; after that, tidy up either way.
    try {
        const response = await before(
            Date.now() + COLLECT_TIMEOUT_MS,
            askTab(tab.id, { action: 'buildBudgetLensBundle', startDate, endDate }),
            'Credit Karma took too long to answer. Try a shorter date range.'
        );
        if (response?.status !== 'ok') {
            throw new Error(response?.message || 'Credit Karma did not answer. Try again.');
        }
        return response.bundle;
    } catch (error) {
        // Stop a collection still running in a tab that stays open.
        chrome.tabs.sendMessage(tab.id, { action: 'cancelBudgetLensBundle' })?.catch(() => {});
        throw error;
    } finally {
        // Already being gone is fine.
        if (opened) await chrome.tabs.remove(tab.id).catch(() => {});
    }
}

// One sync at a time, so one cannot close the tab another is reading.
let syncing = Promise.resolve();
function queueSync(request, budgetLensTab, authorize) {
    // The settings can change while a request waits or collects.
    const result = syncing.then(async () => {
        await authorize();
        const bundle = await sync(request, budgetLensTab);
        await authorize();
        return bundle;
    });
    syncing = result.catch(() => {});
    return result;
}

/** Throws unless this page may ask; returns the current settings. */
async function allowed(sender) {
    const settings = await chrome.storage.local.get(SETTINGS);
    const origin = new URL(sender.url).origin;
    // Chrome access can be revoked while the address is still saved.
    const added = async () => settings.customOrigins.includes(origin)
        && await chrome.permissions.contains({ origins: [matchPattern(origin)] });
    if (sender.id !== chrome.runtime.id || !(isBuiltInOrigin(origin) || await added())) {
        throw new Error('This page may not request your data.');
    }
    return settings;
}

async function maySync(sender) {
    const { syncEnabled } = await allowed(sender);
    if (!syncEnabled) {
        throw new Error('BudgetLens sync is turned off. Turn it on in the extension under Advanced.');
    }
}

async function answer(request, sender) {
    await allowed(sender);
    if (request.type === 'ping') {
        return { ok: true, version: chrome.runtime.getManifest().version };
    }
    if (request.type !== 'sync') {
        throw new Error('That request is not supported.');
    }
    await maySync(sender);
    return { ok: true, bundle: await queueSync(request, sender.tab, () => maySync(sender)) };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'availableUpdate') {
        availableUpdate().then(sendResponse);
        return true;
    }
    if (request.action !== 'budgetlensSync') return false;
    answer(request, sender).then(
        sendResponse,
        error => sendResponse({ ok: false, error: error.message })
    );
    return true;
});
