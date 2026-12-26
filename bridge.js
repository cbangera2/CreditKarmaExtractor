// Runs on BudgetLens pages only. Passes sync requests from the page to the
// extension and the answer back; it never reads the page.
(() => {
    const CHANNEL = 'budgetlens-sync';

    window.addEventListener('message', event => {
        if (event.source !== window || event.origin !== window.location.origin) return;
        const request = event.data;
        if (!request || request.channel !== CHANNEL || request.direction !== 'request') return;

        if (request.type !== 'ping' && request.type !== 'sync') return;

        const reply = payload => window.postMessage(
            { ...payload, channel: CHANNEL, direction: 'response', id: request.id },
            window.location.origin
        );

        // Local servers and unencrypted pages are easy to stand in for, so those need a click from the user.
        // A page cannot answer a confirm() on the user's behalf.
        const isLocal = window.location.protocol === 'http:'
            || ['localhost', '127.0.0.1'].includes(window.location.hostname);
        if (request.type === 'sync' && isLocal && !window.confirm(
            `Send your Credit Karma data to the page at ${window.location.origin}?`
        )) {
            reply({ ok: false, error: 'Sync was cancelled.' });
            return;
        }

        chrome.runtime.sendMessage(
            {
                action: 'budgetlensSync',
                type: request.type,
                startDate: request.startDate,
                endDate: request.endDate
            },
            response => {
                const failure = chrome.runtime.lastError?.message;
                reply(failure || !response
                    ? { ok: false, error: failure || 'The extension did not answer.' }
                    : response);
            }
        );
    });
})();
