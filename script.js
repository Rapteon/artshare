/*
 * NFC Art Share
 *
 * Reads an NDEF message from a tag and renders the artwork it carries in a
 * sandboxed iframe. Tag content is untrusted (anyone can rewrite a tag), so
 * nothing from a tag is ever executed in this host page or injected into its DOM:
 * records are parsed into {html, css, js, externalCss, externalJs, assets},
 * assembled into a standalone document, and assigned to iframe.srcdoc.
 * Re-scanning simply assigns a new srcdoc, which destroys the old document,
 * its timers and animations included. See README.md for the record format
 * tags must follow.
 */

// ---------------------------------------------------------------------------
// Record decoding / parsing (pure functions -- no DOM access)
// ---------------------------------------------------------------------------

function decodeText(recordOrData) {
    if (recordOrData == null) {
        return '';
    }
    if (typeof recordOrData === 'string') {
        return recordOrData;
    }
    const data = (recordOrData instanceof ArrayBuffer ||
                  ArrayBuffer.isView(recordOrData))
        ? recordOrData
        : recordOrData.data;
    if (data == null) {
        return '';
    }
    if (typeof data === 'string') {
        return data;
    }
    // Web NFC text records may advertise UTF-16; everything we author is UTF-8.
    const encoding = (recordOrData.encoding || '').toLowerCase();
    const decoder = new TextDecoder(encoding === 'utf-16le' || encoding === 'utf-16be'
        ? encoding
        : 'utf-8');
    return decoder.decode(data);
}

// Backwards-compatible alias for the original helper name.
function decodeRecord(record) {
    return decodeText(record);
}

function normalizeMediaType(record) {
    return String((record && record.mediaType) || '')
        .toLowerCase()
        .split(';')[0]
        .trim();
}

const JS_MEDIA_TYPES = new Set([
    'text/javascript',
    'application/javascript',
    'text/ecmascript',
    'application/ecmascript',
]);

function isJavaScriptMediaType(mediaType) {
    return JS_MEDIA_TYPES.has(mediaType);
}

function sniffMediaTypeFromUrl(urlString) {
    let pathname;
    try {
        pathname = new URL(urlString).pathname.toLowerCase();
    } catch {
        return '';
    }
    if (pathname.endsWith('.css')) return 'text/css';
    if (/\.m?js$/.test(pathname)) return 'text/javascript';
    if (/\.(png|jpe?g|gif|webp|avif|svg)$/.test(pathname)) return 'image/*';
    if (/\.(mp3|ogg|wav|m4a)$/.test(pathname)) return 'audio/*';
    if (/\.(mp4|webm|mov)$/.test(pathname)) return 'video/*';
    if (/\.(woff2?|ttf|otf)$/.test(pathname)) return 'font/*';
    return '';
}

function parseAssetUrl(text) {
    const trimmed = text.trim();
    if (!trimmed || /\s/.test(trimmed)) {
        return null;
    }
    let url;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    // Only web URLs (and data: assets) may be loaded; never javascript:, file:, ...
    if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'data:') {
        return null;
    }
    return trimmed;
}

function sanitizeAssetName(rawId, urlString, index, taken) {
    let name = String(rawId || '').trim().replace(/[^A-Za-z0-9_-]+/g, '_');
    if (!name) {
        try {
            const base = new URL(urlString).pathname.split('/').filter(Boolean).pop() || '';
            name = base.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '_');
        } catch {
            name = '';
        }
    }
    if (!name) {
        name = 'asset' + index;
    }
    let candidate = name;
    let suffix = 2;
    while (Object.prototype.hasOwnProperty.call(taken, candidate)) {
        candidate = name + '_' + suffix;
        suffix += 1;
    }
    return candidate;
}

function recordByteLength(record) {
    const data = record && record.data;
    if (data == null) return 0;
    if (typeof data === 'string') return data.length;
    if (data.byteLength != null) return data.byteLength;
    return 0;
}

/*
 * Parse an NDEFMessage (or any object with a `records` array whose records
 * expose recordType/mediaType/id/data) into an artwork payload:
 *   { html: [], css: [], js: [], externalCss: [], externalJs: [],
 *     assets: {name: url}, log: [{index, id, recordType, mediaType, size, disposition}] }
 */
function parseRecords(message) {
    const payload = {
        html: [],
        css: [],
        js: [],
        externalCss: [],
        externalJs: [],
        assets: {},
        log: [],
    };
    const records = (message && message.records) || [];

    records.forEach((record, index) => {
        const entry = {
            index: index + 1,
            id: String(record.id || ''),
            recordType: String(record.recordType || ''),
            mediaType: normalizeMediaType(record),
            size: recordByteLength(record),
            disposition: 'ignored',
        };
        payload.log.push(entry);

        const type = entry.recordType.toLowerCase();
        const media = entry.mediaType;
        const text = decodeText(record);
        const assetUrl = parseAssetUrl(text);

        // URL asset records: a URL payload under a 'url' record, or a URL
        // payload under a binary-asset MIME type (image/*, audio/*, ...).
        // The mediaType declares the kind; extension sniffing is only a
        // fallback when the writer left mediaType empty. A url/text/asset
        // record whose payload is not an allowed URL is rejected here and
        // never falls through to the inline html/css/js handling below.
        const isBinaryAssetKind = media.startsWith('image/') || media.startsWith('audio/') ||
            media.startsWith('video/') || media.startsWith('font/');
        const intendedAsAsset = type === 'url' || type === 'text' ||
            (type === 'mime' && isBinaryAssetKind);
        if (intendedAsAsset && !assetUrl) {
            entry.disposition = (type === 'url' ? 'rejected url (only https:, http: and data: are allowed)'
                : type === 'text' ? 'ignored text record (payload is not a URL asset)'
                : 'ignored binary asset record (only URL payloads are supported)') +
                ': ' + text.trim().slice(0, 80);
            return;
        }
        if (assetUrl && intendedAsAsset) {
            const kind = media || sniffMediaTypeFromUrl(assetUrl);
            const name = sanitizeAssetName(record.id, assetUrl, index + 1, payload.assets);
            payload.assets[name] = assetUrl;
            if (kind === 'text/css') {
                payload.externalCss.push(assetUrl);
                entry.disposition = 'asset url (stylesheet): ' + assetUrl;
            } else if (isJavaScriptMediaType(kind)) {
                payload.externalJs.push(assetUrl);
                entry.disposition = 'asset url (script): ' + assetUrl;
            } else {
                entry.disposition = 'asset url (' + (kind || 'unknown') + ') as ASSETS.' + name + ': ' + assetUrl;
            }
            return;
        }

        if (media === 'text/html' || type === 'text/html') {
            payload.html.push(text);
            entry.disposition = 'html';
        } else if (media === 'text/css') {
            payload.css.push(text);
            entry.disposition = 'css';
        } else if (isJavaScriptMediaType(media)) {
            payload.js.push(text);
            entry.disposition = 'javascript';
        } else if (type === 'url') {
            entry.disposition = 'rejected url (only https:, http: and data: are allowed): ' + text.trim().slice(0, 80);
        } else {
            entry.disposition = 'ignored (unsupported recordType/mediaType)';
        }
    });

    return payload;
}

// ---------------------------------------------------------------------------
// Artwork document assembly
// ---------------------------------------------------------------------------

function escapeClosingTag(code, tagName) {
    // A literal "</script>" / "</style>" inside a payload would close the
    // element we embed it in. Escaping the slash keeps the payload intact
    // when the *artwork's* parser/script engine later reads it.
    return String(code).replace(new RegExp('</' + tagName, 'gi'), '<\\/' + tagName);
}

function escapeAttribute(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

const ARTWORK_CSP = [
    "default-src 'unsafe-inline' https: data: blob:",
    "script-src 'unsafe-inline' 'unsafe-eval' https: data: blob:",
    "style-src 'unsafe-inline' https: data:",
    "img-src https: data: blob:",
    "media-src https: data: blob:",
    "font-src https: data:",
    "connect-src https: data: blob:",
    "worker-src blob:",
].join('; ');

function buildDocument(payload) {
    const externalCss = (payload.externalCss || [])
        .map((url) => '    <link rel="stylesheet" href="' + escapeAttribute(url) + '">')
        .join('\n');
    const inlineCss = (payload.css || []).map((css) => escapeClosingTag(css, 'style')).join('\n');
    const html = (payload.html || []).join('\n');
    // '<' is escaped so an asset name/URL can never break out of the script tag.
    const assetsJson = JSON.stringify(payload.assets || {})
        .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
    const externalJs = (payload.externalJs || [])
        .map((url) => '    <script src="' + escapeAttribute(url) + '"></script>')
        .join('\n');
    const inlineJs = (payload.js || []).map((js) => escapeClosingTag(js, 'script')).join('\n');

    return [
        '<!DOCTYPE html>',
        '<html lang="en">',
        '<head>',
        '    <meta charset="utf-8">',
        '    <meta name="viewport" content="width=device-width,initial-scale=1.0">',
        '    <meta http-equiv="Content-Security-Policy" content="' + escapeAttribute(ARTWORK_CSP) + '">',
        '    <style>html,body{margin:0;padding:0}</style>',
        externalCss,
        '    <style>',
        inlineCss,
        '    </style>',
        '</head>',
        '<body>',
        html,
        '    <script>window.ASSETS = ' + assetsJson + ';</script>',
        externalJs,
        '    <script>',
        inlineJs,
        '    </script>',
        '</body>',
        '</html>',
    ].join('\n');
}

// ---------------------------------------------------------------------------
// Demo fixture: the bouncing ball from t.html, split into separate records,
// plus an image URL record -- so the full pipeline is testable without a tag.
// ---------------------------------------------------------------------------

function encRecord(recordType, mediaType, id, text) {
    return {
        recordType: recordType,
        mediaType: mediaType,
        id: id,
        encoding: 'utf-8',
        lang: 'en',
        data: new TextEncoder().encode(text),
    };
}

function makeDemoMessage() {
    const css = [
        'body {',
        '    background: #f0f0f0;',
        '    display: flex;',
        '    flex-direction: column;',
        '    justify-content: center;',
        '    align-items: center;',
        '    gap: 24px;',
        '    height: 100vh;',
        '    margin: 0;',
        '    font-family: system-ui, sans-serif;',
        '}',
        '#ball {',
        '    width: 50px;',
        '    height: 50px;',
        '    background: red;',
        '    border-radius: 50%;',
        '    position: relative;',
        '    animation: bounce 1s infinite alternate ease-in-out;',
        '}',
        '@keyframes bounce { from { top: 0px; } to { top: 200px; } }',
        '#hero { max-width: 320px; border-radius: 8px; }',
        'figcaption { text-align: center; color: #333; }',
    ].join('\n');
    const html = [
        '<div id="ball"></div>',
        '<figure>',
        '    <img id="hero" alt="Sample asset loaded from a URL record">',
        '    <figcaption id="label">JavaScript has not run yet</figcaption>',
        '</figure>',
    ].join('\n');
    const js = [
        "document.getElementById('hero').src = window.ASSETS.hero;",
        "var label = document.getElementById('label');",
        "var ticks = 0;",
        "setInterval(function () {",
        "    ticks += 1;",
        "    label.textContent = 'JavaScript record is running (tick ' + ticks + ')';",
        "}, 1000);",
    ].join('\n');
    return {
        serialNumber: 'DEMO',
        records: [
            encRecord('mime', 'text/css', '', css),
            encRecord('mime', 'text/html', '', html),
            encRecord('mime', 'text/javascript', '', js),
            encRecord('url', 'image/jpeg', 'hero', 'https://picsum.photos/seed/nfc-art/320/200'),
        ],
    };
}

// ---------------------------------------------------------------------------
// Host page wiring
// ---------------------------------------------------------------------------

const host = {
    frame: null,
    scanButton: null,
    demoButton: null,
    fullscreenButton: null,
    output: null,
    unsupported: null,
    serialNum: null,
    recordCount: null,
    recordsContainer: null,
    ndef: null,
    abortController: null,
    scanning: false,
    awaitingRender: false,
};

function setStatus(message, isError) {
    if (!host.output) return;
    host.output.textContent = message;
    host.output.classList.toggle('error', Boolean(isError));
}

function updateTagDisplay(serialNumber, payload) {
    if (host.serialNum) {
        host.serialNum.textContent = serialNumber || '';
    }
    if (host.recordCount) {
        host.recordCount.textContent = String(payload.log.length);
    }
    if (host.recordsContainer) {
        host.recordsContainer.replaceChildren();
        for (const entry of payload.log) {
            const li = document.createElement('li');
            const parts = [entry.index, entry.id, entry.recordType, entry.mediaType,
                           entry.size + ' bytes', entry.disposition]
                .filter((part) => part !== '');
            li.textContent = parts.join(': ');
            host.recordsContainer.appendChild(li);
        }
    }
}

function renderPayload(serialNumber, payload) {
    host.frame.srcdoc = buildDocument(payload);
    host.awaitingRender = true;
    if (host.fullscreenButton) {
        host.fullscreenButton.disabled = false;
    }
    updateTagDisplay(serialNumber, payload);
}

function renderDemo() {
    const message = makeDemoMessage();
    renderPayload(message.serialNumber, parseRecords(message));
    setStatus('Loaded sample artwork (no NFC tag needed). JS runs with ASSETS.hero set from the URL record.');
}

function setScanningUI(scanning) {
    host.scanning = scanning;
    if (host.scanButton) {
        host.scanButton.textContent = scanning ? 'Stop scanning' : 'Scan tag';
    }
}

function handleReading(event) {
    const serialNumber = event && event.serialNumber;
    const payload = parseRecords(event && event.message);
    renderPayload(serialNumber, payload);
    setStatus('Rendering tag with ' + payload.log.length + ' record(s). Scan another tag to replace it.');
}

function handleReadingError() {
    // Keep the previous artwork on screen; only report the failure.
    setStatus('Argh! Cannot read data from the NFC tag. Try another one?', true);
}

async function toggleScan() {
    try {
        if (host.scanning) {
            if (host.abortController) host.abortController.abort();
            setScanningUI(false);
            setStatus('Scan stopped');
            return;
        }
        if (!host.ndef) {
            host.ndef = new NDEFReader();
            host.ndef.addEventListener('reading', handleReading);
            host.ndef.addEventListener('readingerror', handleReadingError);
        }
        host.abortController = new AbortController();
        await host.ndef.scan({ signal: host.abortController.signal });
        setScanningUI(true);
        setStatus('Scan started — hold a tag against the phone. Press Stop scanning to cancel.');
    } catch (error) {
        setScanningUI(false);
        if (error && error.name === 'AbortError') {
            setStatus('Scan stopped');
        } else {
            setStatus('Argh! ' + (error && (error.name + ': ' + error.message) || error), true);
        }
    }
}

function initArtShare() {
    host.frame = document.getElementById('art-frame');
    host.scanButton = document.getElementById('scan-button');
    host.demoButton = document.getElementById('demo-button');
    host.fullscreenButton = document.getElementById('fullscreen-button');
    host.output = document.getElementById('output');
    host.unsupported = document.getElementById('unsupported');
    host.serialNum = document.querySelector('#serial-num');
    host.recordCount = document.querySelector('#record-count');
    host.recordsContainer = document.querySelector('#records-container');

    const params = new URLSearchParams(window.location.search);
    if (params.has('scan')) {
        // Opened from the printed QR code: a user gesture is required before
        // Web NFC can scan, so point at the button instead of auto-scanning.
        if (host.scanButton) host.scanButton.classList.add('pulse');
        setStatus('Tap “Scan tag”, then hold the tag against the phone.');
    }

    const nfcSupported = window.isSecureContext && 'NDEFReader' in window;
    if (!nfcSupported) {
        if (host.unsupported) host.unsupported.hidden = false;
        if (host.scanButton) host.scanButton.disabled = true;
        if (!window.isSecureContext) {
            setStatus('Please open this page over HTTPS (or http://localhost) — Web NFC needs a secure context.', true);
        } else {
            setStatus('Web NFC is not available in this browser. Try Chrome on Android, or load the sample artwork.', true);
        }
    }

    if (host.scanButton) {
        host.scanButton.addEventListener('click', toggleScan);
    }
    if (host.demoButton) {
        host.demoButton.addEventListener('click', renderDemo);
    }
    if (host.fullscreenButton) {
        host.fullscreenButton.addEventListener('click', () => {
            if (host.frame && document.fullscreenElement !== host.frame) {
                const promise = host.frame.requestFullscreen && host.frame.requestFullscreen();
                if (promise && promise.catch) promise.catch(() => {});
            } else if (document.fullscreenElement) {
                document.exitFullscreen();
            }
        });
    }
    if (host.frame) {
        host.frame.addEventListener('load', () => {
            if (host.awaitingRender) {
                host.awaitingRender = false;
                if (host.scanButton) host.scanButton.classList.remove('pulse');
            }
        });
    }

    if (params.has('demo')) {
        renderDemo();
    }
}

window.addEventListener('load', initArtShare);
