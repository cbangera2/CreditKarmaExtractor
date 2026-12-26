// ============================================
// API-Based Transaction Extraction
// ============================================

const CONFIG = {
    API_ENDPOINT: 'https://api.creditkarma.com/graphql',
    CLIENT_NAME: 'prime_web',
    CLIENT_VERSION: '2.0.8',
    DEVICE_TYPE: 'Desktop',
    // GraphQL Operation Hashes (APQ)
    // These may need to be updated if Credit Karma updates their API schema
    TRANSACTIONS_LIST_HASH: 'c3c0a630b5cd938595c5901807f63b807e63c71f54a8fcb55e8c9084cb70832a',
    TRANSACTIONS_QUERY_HASH: 'f669c7e42eb464861cb77d9f27826d0847ddfb5f5079a6ab7e5e2470c9617db8',
    NET_WORTH_HASH: '3b00cd72288d3dbd053f2d6d3310a2ab95f6927c7ea14843503c498e3c384702',
    ACCOUNT_L2_HASH: 'ae3d3cc725b67ede7ec9216518daf4c06695c583301d6749881a1a55a9c061f2'
};

const WEALTH_ACCOUNT_TYPES = Object.freeze(['cash', 'investments', 'property']);
const NET_WORTH_SEGMENTS = Object.freeze({
    cash: { label: 'Cash', section: 'assets', order: 0 },
    investments: { label: 'Investments', section: 'assets', order: 1 },
    property: { label: 'Property', section: 'assets', order: 2 },
    creditCards: { label: 'Credit cards', section: 'debts', order: 3 },
    loans: { label: 'Loans', section: 'debts', order: 4 }
});

// Cache for the access token
let cachedAccessToken = null;

/**
 * Get the access token from CKAT cookie
 * The CKAT cookie contains two JWT tokens separated by ; or %3B (URL encoded)
 * We need only the first token (access token), not the second (refresh token)
 */
async function getAccessToken() {
    // Return cached token if available
    if (cachedAccessToken) {
        return cachedAccessToken;
    }

    // Get the CKAT cookie value
    let cookieValue = getCookieValue('CKAT');
    if (cookieValue) {
        // URL decode if needed
        if (cookieValue.includes('%')) {
            try {
                cookieValue = decodeURIComponent(cookieValue);
            } catch (e) {
                console.log('[API] Cookie was not URL encoded');
            }
        }

        // The CKAT cookie contains two tokens separated by ;
        // First token is access token, second is refresh token
        // We only need the first one
        const tokens = cookieValue.split(';');
        const accessToken = tokens[0].trim();

        if (accessToken && accessToken.startsWith('eyJ')) {
            console.log('[API] Found access token in CKAT cookie (JWT format)');
            cachedAccessToken = accessToken;
            return accessToken;
        } else {
            console.warn('[API] CKAT cookie does not contain valid JWT token');
        }
    }

    // Try to extract from page context using script injection
    return new Promise((resolve, reject) => {
        // Create a unique ID for this request
        const requestId = 'ck_token_' + Date.now();

        // Listen for the response from the injected script
        const handler = (event) => {
            if (event.data && event.data.type === requestId) {
                window.removeEventListener('message', handler);
                if (event.data.token) {
                    console.log('[API] Found access token from page context');
                    cachedAccessToken = event.data.token;
                    resolve(event.data.token);
                } else {
                    reject(new Error('No access token found in page context'));
                }
            }
        };
        window.addEventListener('message', handler);

        // Inject script to get the token from page context
        const script = document.createElement('script');
        script.textContent = `
            (function() {
                var token = window._ACCESS_TOKEN || null;
                window.postMessage({ type: '${requestId}', token: token }, '*');
            })();
        `;
        document.documentElement.appendChild(script);
        script.remove();

        // Timeout after 2 seconds
        setTimeout(() => {
            window.removeEventListener('message', handler);
            reject(new Error('Timeout waiting for access token'));
        }, 2000);
    });
}

/**
 * Get authentication headers required for API calls
 * Extracts tokens and IDs from cookies and page context
 */
async function getAuthHeaders() {
    const accessToken = await getAccessToken();
    const cookieId = getCookieValue('CKTRKID');
    const traceId = getCookieValue('CKTRACEID') || generateTraceId();



    if (!accessToken) {
        throw new Error('No access token found. Please ensure you are logged in to Credit Karma.');
    }

    return {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
        'ck-client-name': CONFIG.CLIENT_NAME,
        'ck-client-version': CONFIG.CLIENT_VERSION,
        'ck-cookie-id': cookieId || '',
        'ck-device-type': CONFIG.DEVICE_TYPE,
        'ck-trace-id': traceId
    };
}

/**
 * Get cookie value by name
 */
function getCookieValue(name) {
    const match = document.cookie.match(new RegExp('(^| )' + name + '=([^;]+)'));
    return match ? match[2] : null;
}

/**
 * Generate a random trace ID if not available
 */
function generateTraceId() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

/**
 * Run one of Credit Karma's persisted GraphQL queries, retrying once when the
 * access token needs to be refreshed.
 */
async function fetchPersistedQuery(operationName, sha256Hash, variables, signal) {
    const requestBody = {
        extensions: {
            persistedQuery: {
                sha256Hash,
                version: 1
            }
        },
        operationName,
        variables
    };

    const sendRequest = async () => fetch(CONFIG.API_ENDPOINT, {
        method: 'POST',
        headers: await getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify(requestBody),
        signal
    });

    let response = await sendRequest();
    if (response.status === 401) {
        const errorText = await response.text();
        if (errorText.includes('TOKEN_NEEDS_REFRESH')) {
            cachedAccessToken = null;
            response = await sendRequest();
        } else {
            throw new Error(`${operationName} request failed: 401`);
        }
    }

    if (!response.ok) {
        throw new Error(`${operationName} request failed: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    if (data.errors?.length) {
        throw new Error(`${operationName} failed: ${data.errors[0].message}`);
    }

    return data;
}

function findVisualizationGroup(value) {
    if (!value || typeof value !== 'object') return null;
    if (Array.isArray(value.dataVisualizationGroupDataSets)) return value;

    for (const child of Object.values(value)) {
        const match = findVisualizationGroup(child);
        if (match) return match;
    }

    return null;
}

function formattedTextValue(formattedText) {
    return formattedText?.spans?.map(span => span.text || '').join('').trim() || '';
}

function viewTextValue(value) {
    if (typeof value === 'string' || typeof value === 'number') {
        return String(value).trim();
    }
    return formattedTextValue(value);
}

function parseFormattedBalance(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }

    const text = viewTextValue(value);
    if (!text || text.includes('%')) return null;

    const normalized = text
        .replace(/[\u2212\u2012\u2013\u2014]/g, '-')
        .replace(/\s/g, '');
    const isNegative = /^\(.*\)$/.test(normalized) || normalized.includes('-');
    const numericText = normalized.replace(/[(),+$¢£¥€-]/g, '');

    if (!/^\d+(?:\.\d+)?$/.test(numericText)) return null;

    const parsed = Number(numericText);
    if (!Number.isFinite(parsed)) return null;
    return isNegative ? -parsed : parsed;
}

function formatSnapshotDate(date) {
    if (!date || typeof date.getTime !== 'function' || Number.isNaN(date.getTime())) {
        throw new Error('Cannot export a current net worth snapshot without a valid as-of date.');
    }
    return date.toISOString();
}

function extractNetWorthSegmentRows(data, asOf = new Date()) {
    const root = data?.data?.prime?.networth;
    if (!root || typeof root !== 'object') {
        throw new Error('Credit Karma did not return the current net worth breakdown. The API may have changed.');
    }

    const segmentByLabel = new Map(
        Object.entries(NET_WORTH_SEGMENTS)
            .map(([segment, metadata]) => [metadata.label.toLowerCase(), { segment, ...metadata }])
    );
    const asOfValue = formatSnapshotDate(asOf);
    const rows = new Map();

    for (const card of root.cards || []) {
        const views = card?.item?.composableRoot?.composableRootViews;
        if (!Array.isArray(views)) continue;

        let currentRow = null;
        const finishCurrentRow = () => {
            if (currentRow && currentRow.balance !== null) {
                rows.set(currentRow.segment, {
                    asOf: asOfValue,
                    section: currentRow.section,
                    segment: currentRow.segment,
                    balance: currentRow.balance,
                    descriptor: currentRow.descriptors.join(' · ')
                });
            }
            currentRow = null;
        };

        for (const view of views) {
            if (view?.__typename !== 'FabricComposableFormattedText') continue;

            const text = formattedTextValue(view.composableFormattedTextModel);
            if (!text) continue;

            const segment = segmentByLabel.get(text.toLowerCase());
            if (segment) {
                finishCurrentRow();
                currentRow = {
                    ...segment,
                    balance: null,
                    descriptors: []
                };
                continue;
            }

            if (!currentRow) continue;

            const balance = parseFormattedBalance(text);
            if (balance !== null && currentRow.balance === null) {
                currentRow.balance = balance;
            } else if (balance === null) {
                currentRow.descriptors.push(text);
            }
        }

        finishCurrentRow();
    }

    return Array.from(rows.values())
        .sort((a, b) => NET_WORTH_SEGMENTS[a.segment].order - NET_WORTH_SEGMENTS[b.segment].order);
}

/**
 * Extract current account/source balances from KPL row views. A row can be a
 * direct view or be repeated below an experimentation view's lookalikeViews,
 * so traverse the response and deduplicate exact account snapshots.
 */
function extractWealthAccountRows(data, accountType, asOf = new Date()) {
    const root = data?.data?.prime?.networthByAccountType;
    if (!root || typeof root !== 'object') {
        throw new Error(`Credit Karma did not return current ${accountType} account balances. The API may have changed.`);
    }

    const rows = [];
    const visited = new Set();
    const asOfValue = formatSnapshotDate(asOf);

    function visit(value) {
        if (!value || typeof value !== 'object' || visited.has(value)) return;
        visited.add(value);

        if (!Array.isArray(value) && value.rowTitle && value.rowValue) {
            const sourceLabel = viewTextValue(value.rowTitle);
            const balance = parseFormattedBalance(value.rowValue);
            const descriptor = viewTextValue(
                value.statusText
                || value.rowStatusDot?.statusDotText
                || value.rowSubtitle
                || value.rowSubTitle
                || value.descriptor
                || value.subTitle
            );

            if (sourceLabel && balance !== null) {
                rows.push({
                    asOf: asOfValue,
                    accountType,
                    sourceLabel,
                    balance,
                    descriptor
                });
            }
        }

        for (const child of Object.values(value)) {
            visit(child);
        }
    }

    visit(root);

    const uniqueRows = new Map();
    for (const row of rows) {
        const key = [
            row.accountType.toLowerCase(),
            row.sourceLabel.toLowerCase(),
            row.balance,
            row.descriptor.toLowerCase()
        ].join('\u0000');
        if (!uniqueRows.has(key)) uniqueRows.set(key, row);
    }

    return Array.from(uniqueRows.values())
        .sort((a, b) => a.accountType.localeCompare(b.accountType)
            || a.sourceLabel.localeCompare(b.sourceLabel)
            || a.balance - b.balance);
}

function graphDateToISO(dateLabel) {
    const parsedDate = new Date(dateLabel);
    if (Number.isNaN(parsedDate.getTime())) return null;

    const year = parsedDate.getFullYear();
    const month = String(parsedDate.getMonth() + 1).padStart(2, '0');
    const day = String(parsedDate.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * Extract the complete graph series. Credit Karma returns overlapping 1M, 3M,
 * 6M, YTD, 1Y, and All datasets, so using All avoids duplicate dates.
 */
function extractGraphHistory(data, rootKey, startDate, endDate) {
    const graph = findVisualizationGroup(data.data?.prime?.[rootKey]);
    if (!graph) {
        throw new Error('Credit Karma did not return graph history. The API may have changed.');
    }

    const datasets = graph.dataVisualizationGroupDataSets;
    const allDataset = datasets.find(dataset => dataset.dataSetKey === 'All');
    const selectedDataset = allDataset || datasets.reduce((largest, dataset) => {
        const pointCount = dataset.dataVisualizationDataSet?.lines
            ?.reduce((count, line) => count + (line.points?.length || 0), 0) || 0;
        return pointCount > largest.pointCount ? { dataset, pointCount } : largest;
    }, { dataset: null, pointCount: -1 }).dataset;

    const start = new Date(`${startDate}T00:00:00`);
    const end = new Date(`${endDate}T23:59:59.999`);
    const valuesByDate = new Map();

    for (const line of selectedDataset?.dataVisualizationDataSet?.lines || []) {
        for (const point of line.points || []) {
            const date = graphDateToISO(formattedTextValue(point.xValueLabel));
            const value = Number(point.yValue);
            if (!date || !Number.isFinite(value)) continue;

            const parsedDate = new Date(`${date}T12:00:00`);
            if (parsedDate >= start && parsedDate <= end) {
                valuesByDate.set(date, value);
            }
        }
    }

    return Array.from(valuesByDate, ([date, value]) => ({ date, value }))
        .sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchGraphHistory(type, startDate, endDate, signal) {
    const isInvestments = type === 'investments';
    const data = await fetchPersistedQuery(
        isInvestments ? 'getAccountL2Page' : 'getNetworthPage',
        isInvestments ? CONFIG.ACCOUNT_L2_HASH : CONFIG.NET_WORTH_HASH,
        {
            input: isInvestments
                ? { accountType: 'investments' }
                : { queryStringParameters: '' }
        },
        signal
    );

    return extractGraphHistory(
        data,
        isInvestments ? 'networthByAccountType' : 'networth',
        startDate,
        endDate
    );
}

async function fetchNetWorthBreakdownSnapshot(signal, asOf = new Date()) {
    const data = await fetchPersistedQuery(
        'getNetworthPage',
        CONFIG.NET_WORTH_HASH,
        { input: { queryStringParameters: '' } },
        signal
    );
    return extractNetWorthSegmentRows(data, asOf);
}

async function fetchWealthAccountSnapshots(signal, asOf = new Date()) {
    const results = await Promise.all(WEALTH_ACCOUNT_TYPES.map(async accountType => {
        try {
            const data = await fetchPersistedQuery(
                'getAccountL2Page',
                CONFIG.ACCOUNT_L2_HASH,
                { input: { accountType } },
                signal
            );
            return {
                accountType,
                rows: extractWealthAccountRows(data, accountType, asOf)
            };
        } catch (error) {
            console.warn(`[API] Current ${accountType} balances were unavailable:`, error);
            return { accountType, error };
        }
    }));

    const successfulResults = results.filter(result => Array.isArray(result.rows));
    if (successfulResults.length === 0) {
        throw new Error('Credit Karma did not return any current wealth account balances.');
    }

    return successfulResults.flatMap(result => result.rows);
}

async function fetchCurrentWealthSnapshots(signal, asOf = new Date()) {
    const [breakdownResult, accountsResult] = await Promise.allSettled([
        fetchNetWorthBreakdownSnapshot(signal, asOf),
        fetchWealthAccountSnapshots(signal, asOf)
    ]);

    if (breakdownResult.status === 'rejected') {
        console.warn('[API] Current net worth breakdown was unavailable:', breakdownResult.reason);
    }
    if (accountsResult.status === 'rejected') {
        console.warn('[API] Detailed current account balances were unavailable:', accountsResult.reason);
    }
    if (breakdownResult.status === 'rejected' && accountsResult.status === 'rejected') {
        throw new Error('Credit Karma did not return any current net worth snapshot data.');
    }

    return {
        breakdownRows: breakdownResult.status === 'fulfilled' ? breakdownResult.value : [],
        accountRows: accountsResult.status === 'fulfilled' ? accountsResult.value : []
    };
}

function shouldExportCurrentWealth(csvTypes) {
    return Boolean(csvTypes?.budgetLensBundle || csvTypes?.netWorth || csvTypes?.wealthAccounts);
}

/**
 * Main API entry point.
 *
 * IMPORTANT: The fast GetTransactionsList endpoint returns STALE categories —
 * it ignores any re-categorizations the user made in the Credit Karma UI
 * (verified 2026-06: a transaction recategorized "Transfer" -> "Travel &
 * vacation" weeks earlier still came back as "Transfer" from the list
 * endpoint, while the transactionsHub endpoint — the one Credit Karma's own
 * transactions page uses — returned the corrected category).
 *
 * So the paginated transactionsHub endpoint is the primary source for the
 * entire date range. GetTransactionsList is only a fallback if hub fails.
 */
async function fetchTransactionsViaAPI(startDate, endDate, onProgress, signal, { strict = false } = {}) {
    console.log('[API] Fetching via transactionsHub (respects user re-categorizations)...');

    const endDateTime = new Date(endDate);
    endDateTime.setHours(23, 59, 59, 999);

    const hubResult = await fetchHistoricalTransactions(startDate, endDateTime, onProgress, signal);

    if (hubResult.aborted) {
        return hubResult.transactions;
    }

    if (hubResult.completed && hubResult.transactions.length > 0) {
        return hubResult.transactions;
    }

    // Fallback: fast list endpoint. WARNING: its categories do not reflect
    // user re-categorizations, so only use it if the hub returned no data or
    // could not complete pagination. Never export a silently truncated result.
    const fallbackReason = hubResult.completed ? 'returned no data' : 'did not complete pagination';
    console.warn(`[API] Hub endpoint ${fallbackReason} — falling back to GetTransactionsList (categories may be stale)`);
    if (onProgress) onProgress('Hub endpoint incomplete, using fallback...');
    // With no scroll fallback to follow, a strict caller needs to hear about
    // failure. An empty hub answer that completed is still a real answer.
    const throwOnError = strict && !hubResult.completed;
    return (await fetchRecentTransactions(startDate, endDate, onProgress, signal, throwOnError)) || [];
}

/**
 * Fetch recent transactions using GetTransactionsList 
 */
async function fetchRecentTransactions(startDate, endDate, onProgress, signal, throwOnError = false) {
    console.log('[API] Starting API-based transaction fetch (Recent)');

    const headers = await getAuthHeaders();

    // Convert dates for filtering
    const startDateTime = new Date(startDate);
    const endDateTime = new Date(endDate);
    endDateTime.setHours(23, 59, 59, 999);

    // GetTransactionsList hash - returns ALL transactions in one call
    // Uses CONFIG.TRANSACTIONS_LIST_HASH

    if (onProgress) {
        onProgress('Fetching all recent transactions...');
    }

    // A strict caller cannot take an unrecognised answer for an empty range.
    const parse = data => {
        const prime = data.data?.prime;
        const found = [
            prime?.transactionsHub?.transactionPage?.transactions,
            prime?.transactionList?.transactions,
            prime?.transactionList,
            data.data?.transactions
        ].some(Array.isArray);
        if (throwOnError && !found) throw new Error('No transaction list in the response.');
        return processTransactionResponse(data, startDateTime, endDateTime, onProgress);
    };

    try {
        const requestBody = {
            extensions: {
                persistedQuery: {
                    sha256Hash: CONFIG.TRANSACTIONS_LIST_HASH,
                    version: 1
                }
            },
            operationName: "GetTransactionsList",
            variables: {
                input: {
                    accountInput: {},
                    categoryInput: {
                        categoryId: null,
                        primeCategoryType: null
                    }
                }
            }
        };

        console.log('[API] Sending GetTransactionsList request...');

        const response = await fetch(CONFIG.API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            credentials: 'include',
            body: JSON.stringify(requestBody),
            signal: signal
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[API] Response error:', errorText);

            // Handle token refresh
            if (response.status === 401 && errorText.includes('TOKEN_NEEDS_REFRESH')) {
                console.log('[API] Token needs refresh, clearing cache and retrying...');
                cachedAccessToken = null;
                const newHeaders = await getAuthHeaders();

                const retryResponse = await fetch(CONFIG.API_ENDPOINT, {
                    method: 'POST',
                    headers: newHeaders,
                    credentials: 'include',
                    body: JSON.stringify(requestBody)
                });

                if (!retryResponse.ok) {
                    throw new Error(`API request failed after token refresh: ${retryResponse.status}`);
                }

                return parse(await retryResponse.json());
            }

            throw new Error(`API request failed: ${response.status} ${response.statusText}`);
        }

        return parse(await response.json());

    } catch (error) {
        console.error('[API] Error fetching recent transactions:', error);
        if (throwOnError) {
            throw new Error('Credit Karma did not return your transactions. Try again.');
        }
        return []; // Return empty to allow fallback or history fetch
    }
}

/**
 * Fetch historical transactions using robust pagination
 * Since date filtering seems ignored, we page from the top and skip what we already have
 */
async function fetchHistoricalTransactions(startDate, endDate, onProgress, signal) {
    console.log(`[API] Starting historical fetch via pagination (Target: < ${convertDateFormat(endDate.toISOString())})`);

    // Hash for the filtered/paginated query
    // Uses CONFIG.TRANSACTIONS_QUERY_HASH

    const targetEndDate = new Date(endDate); // We want transactions OLDER than this
    const finalStart = new Date(startDate);

    let allHistoricalTransactions = [];
    let hasNextPage = true;
    let afterCursor = null;
    let pageCount = 0;
    let retryCount = 0;
    let completed = false;
    let aborted = false;
    const maxRetries = 3;

    // We expect to skip the first ~12 pages (since we have them from Phase 1)
    // But we need to paginate through them to get the cursor for the older data

    while (hasNextPage) {
        if (signal?.aborted) {
            console.log('[API] User requested stop');
            aborted = true;
            break;
        }

        pageCount++;
        if (onProgress) {
            if (allHistoricalTransactions.length === 0) {
                onProgress(`Scanning history page ${pageCount}...`);
            } else {
                onProgress(`Fetching history page ${pageCount} (${allHistoricalTransactions.length} transactions found)...`);
            }
        }

        try {
            // Refresh headers periodically
            const headers = await getAuthHeaders();

            // Build request
            const variables = {
                input: {
                    accountInput: {},
                    categoryInput: {
                        categoryId: null,
                        primeCategoryType: null
                    },
                    datePeriodInput: {
                        datePeriod: null // Explicitly null as we are scanning
                    },
                    paginationInput: {}
                }
            };

            // Only add cursor if we have one
            if (afterCursor) {
                variables.input.paginationInput.afterCursor = afterCursor;
            }

            const requestBody = {
                extensions: {
                    persistedQuery: {
                        sha256Hash: CONFIG.TRANSACTIONS_QUERY_HASH,
                        version: 1
                    }
                },
                operationName: "GetTransactions",
                variables: variables
            };

            const response = await fetch(CONFIG.API_ENDPOINT, {
                method: 'POST',
                headers: headers,
                credentials: 'include',
                body: JSON.stringify(requestBody),
                signal: signal
            });

            if (!response.ok) {
                const errText = await response.text();
                // Handle token refresh
                if (response.status === 401 && errText.includes('TOKEN_NEEDS_REFRESH')) {
                    console.log('[API] Token refresh needed in history fetch...');
                    cachedAccessToken = null;
                    retryCount++;
                    if (retryCount <= maxRetries) continue;
                }
                throw new Error(`History API failed: ${response.status}`);
            }

            const data = await response.json();

            if (data.errors) {
                throw new Error(`History GraphQL error: ${data.errors[0]?.message || 'Unknown error'}`);
            }

            // Parse response
            // Structure: data.prime.transactionsHub.transactionPage
            const transactionPage = data.data?.prime?.transactionsHub?.transactionPage;
            if (!transactionPage) {
                throw new Error('No transactionPage in history response');
            }

            const transactions = transactionPage.transactions || [];
            const pageInfo = transactionPage.pageInfo;

            if (transactions.length === 0) {
                hasNextPage = false;
                completed = true;
                break;
            }

            if (!pageInfo) {
                throw new Error('No pageInfo in history response');
            }

            // Process transactions
            let newItemsInPage = 0;
            let oldestInPage = null;

            for (const txn of transactions) {
                const txnDate = new Date(txn.date);
                oldestInPage = txnDate;

                // If this transaction is NEWER than our targetEndDate, we technically already have it (from Phase 1)
                // BUT, duplicate handling is done later.
                // Efficiency: Only convert/add if it's <= targetEndDate

                if (txnDate <= targetEndDate && txnDate >= finalStart) {
                    const amount = txn.amount?.value || 0;
                    const categoryType = txn.category?.type || '';
                    const isCredit = amount > 0 || categoryType === 'INCOME';

                    allHistoricalTransactions.push({
                        id: txn.id,
                        description: txn.description || txn.merchant?.name || '',
                        category: txn.category?.name || '',
                        amount: Math.abs(amount),
                        date: txn.date,
                        transactionType: isCredit ? 'credit' : 'debit',
                        accountName: txn.account?.name || '',
                        accountType: txn.account?.type || '',
                        provider: txn.account?.providerName || ''
                    });
                    newItemsInPage++;
                }
            }

            // Check if we are done (passed the start date)
            if (oldestInPage && oldestInPage < finalStart) {
                console.log(`[API] Reached past start date (${oldestInPage.toISOString()}), stopping history fetch.`);
                hasNextPage = false;
                completed = true;
                break;
            }

            // Check page info
            hasNextPage = pageInfo?.hasNextPage || false;
            afterCursor = pageInfo?.endCursor || null;

            if (hasNextPage && !afterCursor) {
                throw new Error('History response indicates another page but has no end cursor');
            }

            if (!hasNextPage) {
                completed = true;
            }

            // Rate limiting delay
            // Adaptive: If we are scanning (skipping), go faster. If collecting, go slower.
            const delay = newItemsInPage > 0 ? 400 : 250;
            await new Promise(resolve => setTimeout(resolve, delay));

            retryCount = 0; // Reset retries on success

        } catch (e) {
            if (e.name === 'AbortError') {
                console.log('[API] Historical scan aborted by user.');
                aborted = true;
                break;
            }
            console.error('[API] Error in history page:', e);
            retryCount++;
            if (retryCount > maxRetries) {
                console.warn('[API] Max retries hit for history pagination');
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 2000 * retryCount));
        }
    }

    return {
        transactions: allHistoricalTransactions,
        completed,
        aborted
    };
}

/**
 * Process the GetTransactionsList response and filter by date range
 */
function processTransactionResponse(data, startDateTime, endDateTime, onProgress) {
    if (data.errors && data.errors.length > 0) {
        console.error('[API] GraphQL errors:', JSON.stringify(data.errors, null, 2));

        // Check for outdated persistent queries
        const errorStr = JSON.stringify(data.errors);
        if (errorStr.includes('PersistedQueryNotFound') || errorStr.includes('PERSISTED_QUERY_NOT_FOUND')) {
            throw new Error('API Schema mismatch. The extension likely needs an update to match Credit Karma\'s new API.');
        }

        throw new Error(`GraphQL error: ${data.errors[0].message}`);
    }

    // Navigate to the correct response structure
    // Different endpoints have different structures:
    // - GetTransactions: data.prime.transactionsHub.transactionPage.transactions
    // - GetTransactionsList: data.prime.transactionList.transactions
    const transactionPage = data.data?.prime?.transactionsHub?.transactionPage;
    const transactionList = data.data?.prime?.transactionList; // Note: singular "List"

    console.log('[API] Response keys under prime:', Object.keys(data.data?.prime || {}));
    if (transactionList) {
        console.log('[API] transactionList keys:', Object.keys(transactionList));
    }

    let transactions = [];
    if (transactionPage?.transactions) {
        console.log('[API] Found transactions in transactionsHub.transactionPage');
        transactions = transactionPage.transactions;
    } else if (transactionList?.transactions) {
        console.log('[API] Found transactions in transactionList.transactions');
        transactions = transactionList.transactions;
    } else if (Array.isArray(transactionList)) {
        console.log('[API] transactionList is an array directly');
        transactions = transactionList;
    } else if (data.data?.transactions) {
        console.log('[API] Found transactions directly in data');
        transactions = data.data.transactions;
    }

    if (!transactions || transactions.length === 0) {
        console.log('[API] No transactions in response. Response structure:', Object.keys(data.data || {}));
        console.log('[API] Prime structure:', Object.keys(data.data?.prime || {}));
        console.log('[API] Full response preview:', JSON.stringify(data).substring(0, 1500));
        return [];
    }

    console.log(`[API] Received ${transactions.length} total transactions from API`);

    if (onProgress) {
        onProgress(`Processing ${transactions.length} transactions...`);
    }

    // Filter and transform transactions
    const allTransactions = [];
    for (const txn of transactions) {
        const transactionDate = new Date(txn.date);

        // Filter by date range
        if (transactionDate >= startDateTime && transactionDate <= endDateTime) {
            const amount = txn.amount?.value || 0;
            const categoryType = txn.category?.type || '';
            const isCredit = amount > 0 || categoryType === 'INCOME';

            allTransactions.push({
                id: txn.id,
                description: txn.description || txn.merchant?.name || '',
                category: txn.category?.name || '',
                amount: Math.abs(amount),
                date: txn.date,
                transactionType: isCredit ? 'credit' : 'debit',
                accountName: txn.account?.name || '',
                accountType: txn.account?.type || '',
                provider: txn.account?.providerName || ''
            });
        }
    }

    console.log(`[API] Filtered to ${allTransactions.length} transactions in date range`);
    return allTransactions;
}

/**
 * Fetch transaction detail to get account name
 * Used when account info is not available in the list view
 */
async function fetchTransactionDetail(transactionUrn) {
    console.log('[API] Fetching transaction detail:', transactionUrn);

    const headers = await getAuthHeaders();

    try {
        const query = {
            operationName: "GetTransactionDetail",
            variables: {
                urn: transactionUrn
            },
            query: `
                query GetTransactionDetail($urn: String!) {
                    transaction(urn: $urn) {
                        id
                        urn
                        description
                        amount {
                            value
                            currencyCode
                        }
                        transactionDate
                        category {
                            name
                        }
                        account {
                            id
                            name
                            accountType
                            provider {
                                name
                            }
                        }
                        transactionType
                        merchant {
                            name
                        }
                    }
                }
            `
        };

        const response = await fetch(CONFIG.API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            credentials: 'include',
            body: JSON.stringify(query)
        });

        if (!response.ok) {
            throw new Error(`API request failed: ${response.status}`);
        }

        const data = await response.json();

        if (data.errors) {
            console.warn('[API] Transaction detail errors:', data.errors);
            return null;
        }

        return data.data?.transaction;

    } catch (error) {
        console.error('[API] Error fetching transaction detail:', error);
        return null;
    }
}

/**
 * Enrich transactions with account names by fetching details
 * Only called when fetchAccountNames option is enabled
 */
async function enrichTransactionsWithAccountNames(transactions, onProgress) {
    console.log('[API] Enriching transactions with account names');

    const enrichedTransactions = [];
    let processed = 0;

    for (const transaction of transactions) {
        // Skip if already has account name
        if (transaction.accountName) {
            enrichedTransactions.push(transaction);
            processed++;
            continue;
        }

        if (transaction.urn) {
            const detail = await fetchTransactionDetail(transaction.urn);
            if (detail && detail.account) {
                transaction.accountName = detail.account.name || '';
                transaction.accountType = detail.account.accountType || '';
                transaction.provider = detail.account.provider?.name || '';
            }
        }

        enrichedTransactions.push(transaction);
        processed++;

        if (onProgress && processed % 10 === 0) {
            onProgress(`Fetching account details... ${processed}/${transactions.length}`);
        }

        // Rate limiting
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    return enrichedTransactions;
}

// ============================================
// Debug: Raw API response dump
// ============================================

/**
 * Fetch raw, unprocessed responses from BOTH transaction endpoints and save
 * them as a JSON file. Used to diagnose schema issues (e.g. which field holds
 * user re-categorizations) without any of the extension's field mapping.
 * @param {number} maxHubPages - how many pages of the hub endpoint to fetch
 */
async function debugDumpRawResponses(maxHubPages = 5, onProgress) {
    const headers = await getAuthHeaders();
    const dump = {
        generatedAt: new Date().toISOString(),
        note: 'Raw GraphQL responses. transactionsList = GetTransactionsList (fast bulk endpoint). hubPages = GetTransactions (paginated endpoint used by the Credit Karma transactions page UI).',
        transactionsList: null,
        hubPages: []
    };

    // 1. Raw GetTransactionsList response
    if (onProgress) onProgress('Debug: fetching GetTransactionsList...');
    try {
        const listResponse = await fetch(CONFIG.API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            credentials: 'include',
            body: JSON.stringify({
                extensions: { persistedQuery: { sha256Hash: CONFIG.TRANSACTIONS_LIST_HASH, version: 1 } },
                operationName: "GetTransactionsList",
                variables: { input: { accountInput: {}, categoryInput: { categoryId: null, primeCategoryType: null } } }
            })
        });
        dump.transactionsList = await listResponse.json();
    } catch (e) {
        dump.transactionsList = { fetchError: e.message };
    }

    // 2. Raw GetTransactions (hub) pages
    let afterCursor = null;
    for (let page = 1; page <= maxHubPages; page++) {
        if (onProgress) onProgress(`Debug: fetching hub page ${page}/${maxHubPages}...`);
        try {
            const variables = {
                input: {
                    accountInput: {},
                    categoryInput: { categoryId: null, primeCategoryType: null },
                    datePeriodInput: { datePeriod: null },
                    paginationInput: {}
                }
            };
            if (afterCursor) variables.input.paginationInput.afterCursor = afterCursor;

            const hubResponse = await fetch(CONFIG.API_ENDPOINT, {
                method: 'POST',
                headers: headers,
                credentials: 'include',
                body: JSON.stringify({
                    extensions: { persistedQuery: { sha256Hash: CONFIG.TRANSACTIONS_QUERY_HASH, version: 1 } },
                    operationName: "GetTransactions",
                    variables: variables
                })
            });
            const hubData = await hubResponse.json();
            dump.hubPages.push(hubData);

            const pageInfo = hubData.data?.prime?.transactionsHub?.transactionPage?.pageInfo;
            if (!pageInfo?.hasNextPage) break;
            afterCursor = pageInfo.endCursor;
            await new Promise(resolve => setTimeout(resolve, 500));
        } catch (e) {
            dump.hubPages.push({ fetchError: e.message });
            break;
        }
    }

    // Save to file
    const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    const objectUrl = window.URL.createObjectURL(blob);
    link.href = objectUrl;
    link.download = `ck_raw_api_debug_${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => window.URL.revokeObjectURL(objectUrl), 0);

    return {
        listStatus: dump.transactionsList?.data ? 'ok' : 'failed',
        hubPagesFetched: dump.hubPages.length
    };
}

// ============================================
// Original DOM-based extraction (Fallback)
// ============================================

function convertDateFormat(inputDate) {
    // Handle various date formats that might appear in Credit Karma
    var parsedDate;
    if (typeof inputDate === 'string') {
        if (inputDate.includes('/')) {
            // Already in MM/DD/YYYY format
            return inputDate;
        } else if (inputDate.includes('-')) {
            // YYYY-MM-DD format
            const parts = inputDate.split('-');
            return `${parts[1]}/${parts[2]}/${parts[0]}`;
        } else if (inputDate.match(/[A-Za-z]+\s\d+,\s\d+/)) {
            // Month DD, YYYY format (e.g., "January 15, 2023")
            parsedDate = new Date(inputDate);
        } else if (inputDate.match(/[A-Za-z]+\s\d+/)) {
            // Month DD format without year (e.g., "January 15") - assume current year
            parsedDate = new Date(inputDate + ', ' + new Date().getFullYear());
        } else {
            // Try direct parsing
            parsedDate = new Date(inputDate);
        }
    } else {
        parsedDate = new Date(inputDate);
    }

    if (!parsedDate || isNaN(parsedDate.getTime())) {
        console.error(`Invalid date format: ${inputDate}`);
        return '';
    }

    var day = ("0" + parsedDate.getDate()).slice(-2);
    var month = ("0" + (parsedDate.getMonth() + 1)).slice(-2);
    var year = parsedDate.getFullYear();
    var newDateFormat = month + "/" + day + "/" + year;
    return newDateFormat;
}

function extractNumber(inputString) {
    var match = inputString.match(/^-?\$?(\d{1,3}(,\d{3})*(\.\d+)?|\.\d+)$/);
    if (match) {
        var numberString = match[1].replace(/,/g, '');
        var extractedNumber = parseFloat(numberString);
        return inputString.startsWith('-') ? -extractedNumber : extractedNumber;
    }
    return NaN;
}

function extractAmount(element) {
    const selector1 = '.row-value div:nth-child(1)';
    const selector2 = '.f4.fw5.kpl-color-palette-green-50 div:nth-child(1)';
    let amountElement = element.querySelector(selector1);
    let temp = '';
    if (amountElement) {
        temp = amountElement.textContent.trim();
    } else {
        amountElement = element.querySelector(selector2);
        temp = amountElement ? amountElement.textContent.trim() : '';
    }
    return extractNumber(temp);
}

function extractTransactionInfo(element) {
    const transactionInfo = {
        dataIndex: '',
        description: '',
        category: '',
        amount: '',
        date: ''
    };
    transactionInfo.dataIndex = element.getAttribute('data-index');
    const descriptionElement = element.querySelector('.row-title div:nth-child(1)');
    transactionInfo.description = descriptionElement ? descriptionElement.textContent.trim() : '';
    const categoryElement = element.querySelector('.row-title div:nth-child(2)');
    transactionInfo.category = categoryElement ? categoryElement.textContent.trim() : '';
    transactionInfo.amount = extractAmount(element);
    transactionInfo.transactionType = transactionInfo.amount >= 0 ? 'credit' : 'debit';
    transactionInfo.amount = Math.abs(transactionInfo.amount);
    const dateElement = element.querySelector('.row-value div:nth-child(2), .f4.fw5.kpl-color-palette-green-50 div:nth-child(2)');
    transactionInfo.date = dateElement ? dateElement.textContent.trim() : '';
    return transactionInfo;
}

function extractAllTransactions() {
    const transactionElements = document.querySelectorAll('[data-index]');
    return Array.from(transactionElements, element => extractTransactionInfo(element))
        // Filter out incomplete transactions (may be still loading)
        .filter(t => t.description || t.amount);
}

function combineTransactions(existingTransactions, newTransactions) {
    // Create a unique key using multiple fields to avoid false deduplication
    // Credit Karma may recycle data-index values for virtual scrolling
    const createTransactionKey = (t) => `${t.description}_${t.amount}_${t.date}_${t.category}`;

    const existingKeys = new Set(existingTransactions.map(createTransactionKey));

    const uniqueNewTransactions = newTransactions.filter(newTransaction => {
        const key = createTransactionKey(newTransaction);
        if (existingKeys.has(key)) {
            return false; // Already have this transaction
        }
        existingKeys.add(key); // Add to set to prevent duplicates within newTransactions
        return true;
    });

    return [...existingTransactions, ...uniqueNewTransactions];
}

function filterEmptyTransactions(transactions) {
    return transactions.filter(transaction =>
        transaction.amount !== null && transaction.amount !== undefined && transaction.date !== ''
    );
}

function convertToCSV(transactions, columns) {
    // Default to all true if columns not provided
    const cols = columns || {
        date: true, description: true, amount: true, category: true,
        type: true, account: true, notes: true, labels: true
    };

    let headerParts = [];
    if (cols.date) headerParts.push('Date');
    if (cols.description) headerParts.push('Description');
    if (cols.amount) headerParts.push('Amount');
    if (cols.category) headerParts.push('Category');
    if (cols.type) headerParts.push('Transaction Type');
    if (cols.account) {
        headerParts.push('Account Name');
        headerParts.push('Account Type');
        headerParts.push('Provider');
    }
    if (cols.labels) headerParts.push('Labels');
    if (cols.notes) headerParts.push('Notes');

    const header = headerParts.join(',') + '\n';

    const rows = transactions.map(transaction => {
        const escape = (str) => String(str || '').replace(/"/g, '""');
        let rowParts = [];

        if (cols.date) rowParts.push(`"${convertDateFormat(transaction.date)}"`);
        if (cols.description) rowParts.push(`"${escape(transaction.description)}"`);
        if (cols.amount) rowParts.push(`"${transaction.amount}"`);
        if (cols.category) rowParts.push(`"${escape(transaction.category)}"`);
        if (cols.type) rowParts.push(`"${transaction.transactionType}"`);
        if (cols.account) {
            rowParts.push(`"${escape(transaction.accountName || '')}"`);
            rowParts.push(`"${escape(transaction.accountType || '')}"`);
            rowParts.push(`"${escape(transaction.provider || '')}"`);
        }
        if (cols.labels) rowParts.push(`""`); // Placeholder
        if (cols.notes) rowParts.push(`""`); // Placeholder

        return rowParts.join(',') + '\n';
    });

    return header + rows.join('');
}

function convertGraphHistoryToCSV(history, valueColumn) {
    const rows = history.map(point => `"${point.date}","${point.value}"\n`);
    return `Date,${valueColumn}\n${rows.join('')}`;
}

function convertWealthAccountsToCSV(rows) {
    const escape = value => String(value ?? '').replace(/"/g, '""');
    const csvRows = rows.map(row => [
        row.asOf,
        row.accountType,
        row.sourceLabel,
        row.balance,
        row.descriptor
    ].map(value => `"${escape(value)}"`).join(',') + '\n');

    return `As Of,Account Type,Source Label,Balance,Descriptor\n${csvRows.join('')}`;
}

function convertNetWorthBreakdownToCSV(rows) {
    const escape = value => String(value ?? '').replace(/"/g, '""');
    const csvRows = rows.map(row => [
        row.asOf,
        row.section,
        row.segment,
        row.balance,
        row.descriptor
    ].map(value => `"${escape(value)}"`).join(',') + '\n');

    return `As Of,Section,Segment,Balance,Descriptor\n${csvRows.join('')}`;
}

function buildBudgetLensBundle({
    startDate,
    endDate,
    exportedAt,
    transactions,
    netWorthHistory,
    investmentHistory,
    netWorthBreakdown,
    wealthAccounts
}) {
    return {
        format: 'budgetlens',
        version: 1,
        exportedAt: exportedAt.toISOString(),
        dateRange: { start: startDate, end: endDate },
        transactions: transactions.map(transaction => ({
            date: transaction.date,
            description: transaction.description ?? '',
            amount: transaction.amount,
            category: transaction.category ?? null,
            transactionType: transaction.transactionType ?? null,
            accountName: transaction.accountName ?? null,
            accountType: transaction.accountType ?? null,
            provider: transaction.provider ?? null,
            labels: Array.isArray(transaction.labels) ? transaction.labels : [],
            notes: transaction.notes ?? null
        })),
        netWorthHistory,
        investmentHistory,
        netWorthBreakdown,
        wealthAccounts
    };
}

function saveCSVToFile(csvData, fileName) {
    const blob = new Blob([csvData], { type: 'text/csv' });
    const link = document.createElement('a');
    const objectUrl = window.URL.createObjectURL(blob);
    link.href = objectUrl;
    link.download = fileName;
    link.click();
    setTimeout(() => window.URL.revokeObjectURL(objectUrl), 0);
}

function saveJSONToFile(value, fileName) {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    const objectUrl = window.URL.createObjectURL(blob);
    link.href = objectUrl;
    link.download = fileName;
    link.click();
    setTimeout(() => window.URL.revokeObjectURL(objectUrl), 0);
}

function logResults(allTransactions, filteredTransactions, csvData) {
    console.log('Filtered Transactions:', filteredTransactions);
    console.log('CSV Data:', csvData);
}

function scrollDown() {
    // Use moderate scroll increments to balance speed and reliability
    // Credit Karma uses virtual scrolling, so we need some overlap
    const currentPosition = window.scrollY;
    window.scrollTo({
        top: currentPosition + window.innerHeight,
        behavior: 'smooth'
    });
}

// Variable to control scrolling
let stopScrolling = false;

/**
 * Main capture function - tries API first, falls back to scroll-based extraction
 * @param {string} startDate - Start date for the transaction range
 * @param {string} endDate - End date for the transaction range
 * @param {boolean} fetchAccountNames - Whether to fetch account names for each transaction
 * @param {boolean} useApi - Whether to try API extraction first (default: true)
 */
async function captureTransactionsInDateRange(startDate, endDate, fetchAccountNames = false, useApi = true) {
    console.log(`Starting capture: ${startDate} to ${endDate} (fetchAccountNames: ${fetchAccountNames}, useApi: ${useApi})`);

    // Reset stop flag
    stopScrolling = false;

    // Create stop button (for both API and Scroll modes)
    const stopButton = document.createElement('button');
    stopButton.textContent = 'Stop Extraction';
    stopButton.style.position = 'fixed';
    stopButton.style.bottom = '20px';
    stopButton.style.left = '20px';
    stopButton.style.zIndex = '10000';
    stopButton.style.padding = '10px 20px';
    stopButton.style.backgroundColor = '#ff3b30';
    stopButton.style.color = 'white';
    stopButton.style.border = 'none';
    stopButton.style.borderRadius = '5px';
    stopButton.style.fontWeight = 'bold';
    stopButton.style.cursor = 'pointer';
    stopButton.style.boxShadow = '0 2px 5px rgba(0,0,0,0.2)';

    // Create AbortController for API requests
    const abortController = new AbortController();

    stopButton.addEventListener('mouseover', () => { stopButton.style.backgroundColor = '#d9342b'; });
    stopButton.addEventListener('mouseout', () => { stopButton.style.backgroundColor = '#ff3b30'; });
    stopButton.addEventListener('click', () => {
        stopScrolling = true;
        abortController.abort(); // Cancel pending API requests
        stopButton.textContent = 'Stopping...';
        stopButton.style.backgroundColor = '#999';
        stopButton.disabled = true;
    });
    document.body.appendChild(stopButton);

    // Create info overlay
    const counterElement = document.createElement('div');
    counterElement.style.position = 'fixed';
    counterElement.style.bottom = '80px';
    counterElement.style.left = '20px';
    counterElement.style.zIndex = '10000';
    counterElement.style.padding = '10px';
    counterElement.style.backgroundColor = 'rgba(0,0,0,0.7)';
    counterElement.style.color = 'white';
    counterElement.style.borderRadius = '5px';
    counterElement.style.fontSize = '14px';
    counterElement.textContent = 'Initializing...';
    document.body.appendChild(counterElement);

    // Try API-based extraction first if enabled
    if (useApi) {
        let transactions = [];
        try {
            console.log('[API] Attempting API-based extraction...');
            counterElement.textContent = 'Connecting to Credit Karma API...';

            transactions = await fetchTransactionsViaAPI(startDate, endDate, (msg) => {
                console.log('[API Progress]', msg);
                counterElement.textContent = msg;
            }, abortController.signal);

            if (transactions && transactions.length > 0) {
                console.log(`[API] Successfully fetched ${transactions.length} transactions via API`);

                // Sort by date (newest first)
                transactions.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

                // Check if we covered the full date range
                // The API might limit results (e.g. last 1000 txns or 1 year)
                // If oldest transaction is still significantly newer than startDate, we assume incomplete data
                const oldestTxDate = new Date(transactions[transactions.length - 1].date);
                const reqStartDate = new Date(startDate);

                // Allow a small buffer (e.g. 7 days) in case there were just no transactions that week
                // But if gap is > 30 days, it's suspicious for most users
                const daysDiff = (oldestTxDate - reqStartDate) / (1000 * 60 * 60 * 24);


                console.log(`[API] Oldest transaction date: ${transactions[transactions.length - 1].date}`);
                console.log(`[API] Requested start date: ${startDate}`);

                // We trust the API hybrid strategy (Phase 1 + Phase 2) to have fetched everything possible.
                // If there's still a gap, it's likely a legitimate gap in user activity.
                // So we do NOT enforce a gap check here anymore.


                // Optionally enrich with account names
                if (fetchAccountNames && !stopScrolling) {
                    const needsEnrichment = transactions.filter(t => !t.accountName).length;
                    if (needsEnrichment > 0) {
                        console.log(`[API] Enriching ${needsEnrichment} transactions with account names...`);
                        transactions = await enrichTransactionsWithAccountNames(transactions, (msg) => {
                            console.log('[API Progress]', msg);
                            counterElement.textContent = msg;
                        });
                    }
                }

                // Cleanup UI elements before returning
                if (stopButton.parentNode) stopButton.parentNode.removeChild(stopButton);
                if (counterElement.parentNode) counterElement.parentNode.removeChild(counterElement);

                return {
                    allTransactions: transactions,
                    filteredTransactions: transactions
                };
            }
        } catch (apiError) {
            if (apiError.name === 'AbortError') {
                console.log('[API] Extraction aborted by user.');
                if (stopButton.parentNode) stopButton.parentNode.removeChild(stopButton);
                if (counterElement.parentNode) counterElement.parentNode.removeChild(counterElement);
                // Return partial results if we have them
                return {
                    allTransactions: transactions || [],
                    filteredTransactions: transactions || []
                };
            }
            console.warn('[API] API extraction failed, falling back to scroll method:', apiError.message);
            console.error('[API] Full error:', apiError);
            console.error('[API] Stack trace:', apiError.stack);
        }
    }

    // Fallback to scroll-based extraction
    console.log('[Scroll] Using scroll-based extraction...');

    let allTransactions = [];
    const startDateTime = new Date(startDate).getTime();
    const endDateTime = new Date(endDate).getTime();
    let lastTransactionCount = 0;
    let unchangedCount = 0;
    let scrollAttempts = 0;
    let foundTargetDateRange = false;
    let consecutiveTargetDateMatches = 0;



    try {
        // Helper function to wait for DOM to stabilize after scroll
        const waitForDOMUpdate = async (timeout = 2000) => {
            return new Promise((resolve) => {
                let lastCount = document.querySelectorAll('[data-index]').length;
                let stableCount = 0;
                const checkInterval = 100; // Check every 100ms
                const requiredStableChecks = 3; // DOM must be stable for 3 checks
                let elapsed = 0;

                const check = () => {
                    const currentCount = document.querySelectorAll('[data-index]').length;
                    if (currentCount === lastCount) {
                        stableCount++;
                    } else {
                        stableCount = 0;
                        lastCount = currentCount;
                    }

                    elapsed += checkInterval;

                    if (stableCount >= requiredStableChecks || elapsed >= timeout) {
                        resolve();
                    } else {
                        setTimeout(check, checkInterval);
                    }
                };

                setTimeout(check, checkInterval);
            });
        };

        while (!stopScrolling) {
            scrollAttempts++;
            counterElement.textContent = `Scroll: ${scrollAttempts} | Found: ${allTransactions.length} total | In range: ${allTransactions.filter(t => {
                try {
                    const date = new Date(t.date).getTime();
                    return date >= startDateTime && date <= endDateTime;
                } catch (e) { return false; }
            }).length}`;

            // CRITICAL FIX: Wait for DOM to stabilize BEFORE extracting
            // This ensures lazy-loaded content is fully rendered
            await waitForDOMUpdate();

            const newTransactions = extractAllTransactions();

            // Log every batch of transactions we find
            if (newTransactions.length > 0) {
                console.log(`Found ${newTransactions.length} transactions on this scroll`);

                // Sort transactions by date (newest to oldest)
                const sortedTransactions = [...newTransactions].sort((a, b) => {
                    try {
                        return new Date(b.date).getTime() - new Date(a.date).getTime();
                    } catch (e) {
                        return 0;
                    }
                });

                if (sortedTransactions.length > 0) {
                    console.log(`Newest transaction date: ${sortedTransactions[0].date}`);
                    console.log(`Oldest transaction date: ${sortedTransactions[sortedTransactions.length - 1].date}`);
                }
            }

            allTransactions = combineTransactions(allTransactions, newTransactions);

            // Check if we have any transactions in our target date range
            const transactionsInRange = newTransactions.filter(transaction => {
                try {
                    const transactionDate = new Date(transaction.date);
                    const transactionDateTime = transactionDate.getTime();
                    return transactionDateTime >= startDateTime && transactionDateTime <= endDateTime;
                } catch (e) {
                    console.error(`Error parsing date: ${transaction.date}`, e);
                    return false;
                }
            });

            if (transactionsInRange.length > 0) {
                console.log(`Found ${transactionsInRange.length} transactions in target range on this scroll`);
                foundTargetDateRange = true;
                consecutiveTargetDateMatches++;

                // If we've found transactions in our range for 3 consecutive scrolls, we can use a shorter wait time
                if (consecutiveTargetDateMatches >= 3) {
                    console.log('Found transactions in target range for 3 consecutive scrolls - will speed up scrolling');
                }
            } else {
                consecutiveTargetDateMatches = 0;
            }

            // Determine if we've scrolled past our date range
            let scrolledPastDateRange = false;

            // Find the oldest transaction in the current batch
            const oldestTransaction = newTransactions.reduce((oldest, current) => {
                try {
                    const currentDate = new Date(current.date).getTime();
                    const oldestDate = oldest ? new Date(oldest.date).getTime() : Infinity;
                    return currentDate < oldestDate ? current : oldest;
                } catch (e) {
                    return oldest;
                }
            }, null);

            if (oldestTransaction) {
                try {
                    const oldestDateTime = new Date(oldestTransaction.date).getTime();
                    console.log(`Oldest transaction on this scroll: ${oldestTransaction.date} (${new Date(oldestDateTime).toLocaleDateString()})`);
                    console.log(`Target start date: ${startDate} (${new Date(startDateTime).toLocaleDateString()})`);

                    // Only consider we've scrolled past if:
                    // 1. We've found some transactions in our range already
                    // 2. The oldest transaction is significantly older than our start date (2 weeks)
                    const twoWeeksInMs = 14 * 24 * 60 * 60 * 1000;
                    if (foundTargetDateRange && oldestDateTime < (startDateTime - twoWeeksInMs)) {
                        scrolledPastDateRange = true;
                        console.log('Scrolled past target date range by at least 2 weeks');
                    }
                } catch (e) {
                    console.error(`Error comparing dates: ${oldestTransaction.date}`, e);
                }
            }

            // Stop conditions:
            // 1. If we've found transactions in our range AND we've scrolled past our date range
            // 2. If we haven't gotten new transactions in several attempts
            if (foundTargetDateRange && scrolledPastDateRange) {
                console.log('Found target date range and scrolled past it, stopping scroll');
                break;
            }

            // Break if we're not getting any new transactions after several tries
            if (allTransactions.length === lastTransactionCount) {
                unchangedCount++;
                console.log(`No new transactions found. Unchanged count: ${unchangedCount}/5`);
                if (unchangedCount >= 5) {
                    console.log('No new transactions after 5 attempts, stopping scroll');
                    break;
                }
            } else {
                unchangedCount = 0;
                console.log(`Found ${allTransactions.length - lastTransactionCount} new transactions`);
            }

            lastTransactionCount = allTransactions.length;

            // Scroll down and adjust wait time based on whether we've found transactions in our range
            scrollDown();

            // Adaptive wait time - shorter if we've already found some transactions in our range
            const waitTime = (foundTargetDateRange && consecutiveTargetDateMatches >= 3) ? 1000 : 1500;
            await new Promise(resolve => setTimeout(resolve, waitTime));
        }
    } finally {
        // Clean up UI elements
        document.body.removeChild(stopButton);
        document.body.removeChild(counterElement);
    }

    console.log(`Total transactions found: ${allTransactions.length}`);

    // Filter transactions by date range
    const filteredTransactions = allTransactions.filter(transaction => {
        try {
            const transactionDateTime = new Date(transaction.date).getTime();
            const isInRange = transactionDateTime >= startDateTime && transactionDateTime <= endDateTime;

            // For debugging
            if (isInRange) {
                console.log(`Transaction in range: ${transaction.date}, ${transaction.description}, $${transaction.amount}`);
            }

            return isInRange;
        } catch (e) {
            console.error(`Error filtering transaction date: ${transaction.date}`, e);
            return false;
        }
    }).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    console.log(`Filtered transactions: ${filteredTransactions.length}`);

    return { allTransactions, filteredTransactions };
}

// The BudgetLens bundle for a sync: the same data as an export, returned
// instead of downloaded. Only the API is used, since the tab may be hidden.
async function collectSyncBundle(startDate, endDate, signal) {
    // The end of the local day; a bare date would be read as UTC midnight.
    const transactions = await fetchTransactionsViaAPI(
        startDate, `${endDate}T23:59:59`, () => {}, signal, { strict: true });
    const optional = async (promise, fallback) => {
        try {
            return await promise;
        } catch (error) {
            console.warn('[Sync] Skipping unavailable wealth data:', error);
            return fallback;
        }
    };
    const [netWorthHistory, investmentHistory, current] = await Promise.all([
        optional(fetchGraphHistory('netWorth', startDate, endDate, signal), []),
        optional(fetchGraphHistory('investments', startDate, endDate, signal), []),
        optional(fetchCurrentWealthSnapshots(signal, new Date()), {
            breakdownRows: [],
            accountRows: []
        })
    ]);
    // A cancelled collection stops early, so what it has is incomplete.
    if (signal?.aborted) throw new Error('The sync was cancelled.');
    return buildBudgetLensBundle({
        startDate,
        endDate,
        exportedAt: new Date(),
        transactions,
        netWorthHistory,
        investmentHistory,
        netWorthBreakdown: current.breakdownRows,
        wealthAccounts: current.accountRows
    });
}

// A real request, because an expired session can leave the token cookie behind.
async function checkSignIn() {
    cachedAccessToken = null;
    try {
        await fetchPersistedQuery(
            'getNetworthPage',
            CONFIG.NET_WORTH_HASH,
            { input: { queryStringParameters: '' } }
        );
        return { status: 'ok' };
    } catch (error) {
        const signedOut = /access token|logged in|\b40[13]\b/i.test(error.message);
        return { status: signedOut ? 'signedOut' : 'error', message: error.message };
    }
}

// Its own controller: the popup's Stop button has no say over a sync.
let syncCollection = null;

// Listener for messages from the popup script and the background worker
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'checkSignIn') {
        checkSignIn().then(sendResponse);
        return true;
    }
    if (request.action === 'buildBudgetLensBundle') {
        syncCollection = new AbortController();
        collectSyncBundle(request.startDate, request.endDate, syncCollection.signal).then(
            bundle => sendResponse({ status: 'ok', bundle }),
            error => sendResponse({ status: 'error', message: error.message })
        );
        return true;
    }
    if (request.action === 'cancelBudgetLensBundle') {
        syncCollection?.abort();
        sendResponse({ status: 'ok' });
        return false;
    }
    if (request.action === 'debugDumpRaw') {
        const indicator = document.createElement('div');
        indicator.style.cssText = 'position:fixed;top:10px;left:20px;padding:10px 20px;background:rgba(0,0,0,0.8);color:white;border-radius:5px;z-index:9999;font-size:14px;';
        indicator.textContent = 'Dumping raw API responses...';
        document.body.appendChild(indicator);

        debugDumpRawResponses(request.maxHubPages || 5, (msg) => {
            indicator.textContent = msg;
        }).then((result) => {
            indicator.textContent = `Raw dump saved (${result.hubPagesFetched} hub pages).`;
            setTimeout(() => indicator.remove(), 5000);
            sendResponse({ status: 'complete', result });
        }).catch((error) => {
            indicator.textContent = `Raw dump failed: ${error.message}`;
            indicator.style.background = 'rgba(180,0,0,0.85)';
            setTimeout(() => indicator.remove(), 8000);
            sendResponse({ status: 'error', message: error.message });
        });

        return true;
    }
    if (request.action === 'captureTransactions') {
        try {
            const { startDate, endDate, csvTypes, fetchAccountNames = false, useApi = true, columns } = request;
            const needsTransactions =
                csvTypes.budgetLensBundle ||
                csvTypes.allTransactions ||
                csvTypes.income ||
                csvTypes.expenses;
            console.log(csvTypes.wealthAccounts
                ? 'Received export request including current account balances'
                : `Received export request from ${startDate} to ${endDate}`);

            // Create a visual indicator that extraction is in progress - moved to left side
            const indicator = document.createElement('div');
            indicator.id = 'ck-extractor-indicator';
            indicator.style.position = 'fixed';
            indicator.style.top = '10px';
            indicator.style.left = '20px'; // Changed from right to left
            indicator.style.padding = '10px 20px';
            indicator.style.background = 'rgba(0, 0, 0, 0.8)';
            indicator.style.color = 'white';
            indicator.style.borderRadius = '5px';
            indicator.style.zIndex = '9999';
            indicator.style.fontSize = '14px';
            indicator.textContent = 'Exporting selected Credit Karma data...';
            document.body.appendChild(indicator);

            // Immediately respond to avoid connection issues
            sendResponse({ status: 'started', message: 'Data export started' });

            const exportData = async () => {
                let filteredTransactions = [];
                if (needsTransactions) {
                    ({ filteredTransactions } = await captureTransactionsInDateRange(
                        startDate,
                        endDate,
                        fetchAccountNames,
                        useApi
                    ));
                }

                if (needsTransactions && filteredTransactions.length === 0) {
                    console.warn('No transactions found in the specified date range!');
                } else {
                    if (csvTypes.allTransactions) {
                        const allCsvData = convertToCSV(filteredTransactions, columns);
                        saveCSVToFile(allCsvData, `all_transactions_${startDate}_to_${endDate}.csv`);
                    }

                    if (csvTypes.income) {
                        const creditTransactions = filteredTransactions.filter(transaction => transaction.transactionType === 'credit');
                        const creditCsvData = convertToCSV(creditTransactions, columns);
                        saveCSVToFile(creditCsvData, `income_${startDate}_to_${endDate}.csv`);
                    }

                    if (csvTypes.expenses) {
                        const debitTransactions = filteredTransactions.filter(transaction => transaction.transactionType === 'debit');
                        const debitCsvData = convertToCSV(debitTransactions, columns);
                        saveCSVToFile(debitCsvData, `expenses_${startDate}_to_${endDate}.csv`);
                    }
                }

                const graphExports = [];
                if (csvTypes.netWorth || csvTypes.budgetLensBundle) {
                    graphExports.push({
                        type: 'netWorth',
                        fileName: `net_worth_${startDate}_to_${endDate}.csv`,
                        valueColumn: 'Net Worth',
                        saveCSV: csvTypes.netWorth
                    });
                }
                if (csvTypes.investments || csvTypes.budgetLensBundle) {
                    graphExports.push({
                        type: 'investments',
                        fileName: `investments_${startDate}_to_${endDate}.csv`,
                        valueColumn: 'Investment Value',
                        saveCSV: csvTypes.investments
                    });
                }

                const graphResults = await Promise.all(graphExports.map(async exportConfig => ({
                    ...exportConfig,
                    history: await fetchGraphHistory(exportConfig.type, startDate, endDate)
                })));

                for (const result of graphResults) {
                    if (result.history.length === 0) {
                        console.warn(`No ${result.type} graph values found in the selected date range.`);
                        continue;
                    }
                    if (result.saveCSV) {
                        saveCSVToFile(
                            convertGraphHistoryToCSV(result.history, result.valueColumn),
                            result.fileName
                        );
                    }
                }

                let wealthAccountCount = 0;
                let netWorthSegmentCount = 0;
                let breakdownRows = [];
                let accountRows = [];
                if (shouldExportCurrentWealth(csvTypes)) {
                    const asOf = new Date();
                    ({ breakdownRows, accountRows } =
                        await fetchCurrentWealthSnapshots(undefined, asOf));
                    netWorthSegmentCount = breakdownRows.length;
                    wealthAccountCount = accountRows.length;
                    const saveSnapshotCSVs = csvTypes.netWorth || csvTypes.wealthAccounts;

                    if (netWorthSegmentCount === 0) {
                        console.warn('No current net worth segment balances were found.');
                    } else if (saveSnapshotCSVs) {
                        saveCSVToFile(
                            convertNetWorthBreakdownToCSV(breakdownRows),
                            `net_worth_breakdown_${asOf.toISOString().slice(0, 10)}.csv`
                        );
                    }

                    if (wealthAccountCount === 0) {
                        console.warn('No detailed current asset account balances were found.');
                    } else if (saveSnapshotCSVs) {
                        saveCSVToFile(
                            convertWealthAccountsToCSV(accountRows),
                            `wealth_accounts_${asOf.toISOString().slice(0, 10)}.csv`
                        );
                    }
                }

                if (csvTypes.budgetLensBundle) {
                    const histories = new Map(
                        graphResults.map(result => [result.type, result.history])
                    );
                    const bundle = buildBudgetLensBundle({
                        startDate,
                        endDate,
                        exportedAt: new Date(),
                        transactions: filteredTransactions,
                        netWorthHistory: histories.get('netWorth') || [],
                        investmentHistory: histories.get('investments') || [],
                        netWorthBreakdown: breakdownRows,
                        wealthAccounts: accountRows
                    });
                    saveJSONToFile(
                        bundle,
                        `budgetlens_${startDate}_to_${endDate}.json`
                    );
                }

                return {
                    transactionCount: filteredTransactions.length,
                    graphResults,
                    wealthAccountCount,
                    netWorthSegmentCount
                };
            };

            exportData().then(({
                transactionCount,
                graphResults,
                wealthAccountCount,
                netWorthSegmentCount
            }) => {
                if (indicator.parentNode) indicator.parentNode.removeChild(indicator);

                const graphPointCount = graphResults.reduce((count, result) => count + result.history.length, 0);
                const summaryParts = [];
                if (needsTransactions) summaryParts.push(`${transactionCount} transactions`);
                if (graphResults.length) summaryParts.push(`${graphPointCount} graph values`);
                if (shouldExportCurrentWealth(csvTypes)) {
                    summaryParts.push(`${netWorthSegmentCount} net worth segments`);
                    summaryParts.push(`${wealthAccountCount} current account balances`);
                }
                if (csvTypes.budgetLensBundle) summaryParts.push('1 BudgetLens bundle');

                // Show completion notification - moved to left side
                const completionNotice = document.createElement('div');
                completionNotice.style.position = 'fixed';
                completionNotice.style.top = '10px';
                completionNotice.style.left = '20px'; // Changed from right to left
                completionNotice.style.padding = '10px 20px';
                completionNotice.style.background = 'rgba(0, 128, 0, 0.8)';
                completionNotice.style.color = 'white';
                completionNotice.style.borderRadius = '5px';
                completionNotice.style.zIndex = '9999';
                completionNotice.style.fontSize = '14px';
                completionNotice.textContent = `Export complete: ${summaryParts.join(' and ')}.`;
                document.body.appendChild(completionNotice);

                setTimeout(() => {
                    document.body.removeChild(completionNotice);
                }, 5000);

            }).catch(error => {
                // Remove the indicator in case of error
                if (indicator.parentNode) indicator.parentNode.removeChild(indicator);

                console.error('Error during data export:', error);
                alert(`Error during data export: ${error.message}`);
            });

        } catch (error) {
            console.error('Error in message handler:', error);
            sendResponse({ status: 'error', message: error.message });
        }
    }
    // Return true to indicate we'll send a response asynchronously
    return true;
});
