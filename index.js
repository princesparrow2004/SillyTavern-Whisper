import { eventSource, event_types, chat, chat_metadata, saveChatConditional, saveSettingsDebounced, setExtensionPrompt, extension_prompt_types } from '../../../../script.js';
import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../../extensions.js';
import { loadWorldInfo, saveWorldInfo, createNewWorldInfo, world_names } from '../../../world-info.js';

const MODULE_NAME = 'whoKnowsWhat';
const ICA_MODULE_NAME = 'nexusMemoryInlineAvatars';

function detectExtFolder() {
    try {
        const url = new URL(import.meta.url);
        const marker = '/scripts/extensions/';
        const idx = url.pathname.indexOf(marker);
        if (idx >= 0) {
            return decodeURIComponent(url.pathname.slice(idx + marker.length)).replace(/\/[^/]+$/, '');
        }
    } catch { /* fallback */ }
    return 'third-party/SillyTavern-Whisper';
}
const EXT_FOLDER = detectExtFolder();

let __wkwBooted = false;
let __wkwEventsRegistered = false;
let __wkwSettingsBound = false;
let __icaBound = false;
let __wkwSettingsRetryTimer = null;
let wkwHandlers = null;

const runtime = {
    busy: false,
    chatEpoch: 0,
    // activeAbortController is reserved for fetch-based requests that accept
    // AbortSignal (e.g. ICA /api/images/upload). WKW extraction uses
    // ConnectionManagerRequestService.sendRequest / ctx.generateRaw, neither of
    // which accepts AbortSignal, so WKW stale-request protection relies on the
    // chat-epoch check instead. The controller is cleared after completion and
    // aborted on chat change / disable.
    activeAbortController: null,
    scanRunId: 0,
    scanTimer: null,
    statusText: 'Idle',
    lastError: '',
    pendingScan: false,
    entryEditor: { id: null, fact: '', knownBy: '', unknownTo: '' },
};

// Cached last-injected WKW prompt to avoid rebuilding identical content on
// every generation interceptor call. Invalidated when items, present
// characters, or relevant settings change.
let wkwPromptCache = { text: '', itemsSig: '', presentSig: '', settingsSig: '', depth: 0, role: 0 };

function invalidateWkwPromptCache() {
    wkwPromptCache = { text: '', itemsSig: '', presentSig: '', settingsSig: '', depth: 0, role: 0 };
}

// ============================================================================
// Shared Helpers
// ============================================================================

function isPlainObj(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepClone(obj) {
    return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function deepMerge(target, source) {
    const out = isPlainObj(target) ? deepClone(target) : {};
    if (!isPlainObj(source)) return out;
    for (const key of Object.keys(source)) {
        const sv = source[key];
        if (isPlainObj(sv) && isPlainObj(out[key])) {
            out[key] = deepMerge(out[key], sv);
        } else if (sv !== undefined) {
            out[key] = Array.isArray(sv) ? deepClone(sv) : sv;
        }
    }
    return out;
}

function uid(prefix = 'wkw') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function toSafeInt(value, fallback, min = -Infinity, max = Infinity) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textContainsTerm(haystackLower, term) {
    const t = String(term || '').trim().toLowerCase();
    if (!t || !haystackLower) return false;
    if (/^[a-z0-9_ ]+$/i.test(t)) {
        try {
            const re = new RegExp(`(^|[^a-z0-9_])${escapeRegex(t)}($|[^a-z0-9_])`, 'i');
            return re.test(haystackLower);
        } catch {
            return haystackLower.includes(t);
        }
    }
    return haystackLower.includes(t);
}

function hashString(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

function tokenizeWords(text) {
    return new Set(
        String(text || '')
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length > 2 || /^\d+$/.test(w)),
    );
}

function jaccardSim(a, b) {
    const setA = tokenizeWords(a);
    const setB = tokenizeWords(b);
    if (!setA.size && !setB.size) return 1;
    if (!setA.size || !setB.size) return 0;
    let inter = 0;
    for (const w of setA) {
        if (setB.has(w)) inter++;
    }
    return inter / (setA.size + setB.size - inter);
}

function getByPath(obj, path) {
    return String(path).split('.').reduce((acc, k) => (acc && acc[k] !== undefined ? acc[k] : undefined), obj);
}

function setByPath(obj, path, value) {
    const parts = String(path).split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!isPlainObj(cur[parts[i]])) cur[parts[i]] = {};
        cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
}

function getActiveContext() {
    try {
        return getContext() || {};
    } catch {
        return {};
    }
}

function getActiveChat() {
    const ctx = getActiveContext();
    return Array.isArray(ctx.chat) ? ctx.chat : (Array.isArray(chat) ? chat : []);
}

function getActiveChatMetadata() {
    const ctx = getActiveContext();
    return isPlainObj(ctx.chatMetadata) ? ctx.chatMetadata : chat_metadata;
}

function getActiveExtensionSettings() {
    const ctx = getActiveContext();
    return isPlainObj(ctx.extensionSettings) ? ctx.extensionSettings : extension_settings;
}

async function saveActiveChatMetadata() {
    const ctx = getActiveContext();
    if (typeof ctx.saveMetadata === 'function') {
        return await ctx.saveMetadata();
    } else {
        return await saveChatConditional();
    }
}

function saveActiveSettings() {
    const ctx = getActiveContext();
    if (typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    } else {
        saveSettingsDebounced();
    }
}

function getEventSource() {
    const ctx = getActiveContext();
    return ctx.eventSource || eventSource;
}

function getEventTypes() {
    const ctx = getActiveContext();
    return ctx.eventTypes || event_types;
}

function getPromptTypes() {
    const ctx = getActiveContext();
    return ctx.extension_prompt_types || ctx.extensionPromptTypes || extension_prompt_types
        || { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
}

function getStHeaders(extra = {}) {
    try {
        const ctx = getActiveContext();
        if (typeof ctx.getRequestHeaders === 'function') {
            return { ...ctx.getRequestHeaders(), ...extra };
        }
    } catch { /* fallback */ }
    return { 'Content-Type': 'application/json', ...extra };
}

function sanitizeWorldInfoName(name) {
    return String(name || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
}

function getActiveGroup(ctx) {
    if (!ctx?.groupId || !Array.isArray(ctx?.groups)) return null;
    return ctx.groups.find(g => g.id === ctx.groupId) || null;
}

function getKnownChatCharacters(ctx) {
    const c = ctx || getActiveContext();
    const names = new Set();
    if (c.name1) names.add(c.name1);
    const activeGroup = getActiveGroup(c);
    if (activeGroup) {
        if (Array.isArray(activeGroup.members)) {
            for (const m of activeGroup.members) {
                if (typeof m === 'string') {
                    const ch = Array.isArray(c.characters) ? c.characters.find(x => x.avatar === m || x.name === m) : null;
                    names.add(ch?.name || m.replace(/\.(png|webp|jpe?g)$/i, ''));
                } else if (m?.name) {
                    names.add(m.name);
                }
            }
        }
    } else if (c.name2) {
        names.add(c.name2);
    }
    if (Array.isArray(c.characters)) {
        for (const ch of c.characters) if (ch?.name) names.add(ch.name);
    }
    return [...names].filter(Boolean);
}

function normalizeName(name) {
    return String(name || '').trim().toLowerCase();
}

function dedupeNames(arr) {
    const seen = new Set();
    const out = [];
    for (const n of arr) {
        const nn = String(n || '').trim();
        if (!nn) continue;
        const key = normalizeName(nn);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(nn);
    }
    return out;
}

function separateKnownUnknown(knownBy, unknownTo) {
    const kb = dedupeNames(knownBy || []);
    const ut = dedupeNames(unknownTo || []);
    const kbLower = new Set(kb.map(normalizeName));
    const utClean = ut.filter(n => !kbLower.has(normalizeName(n)));
    return { knownBy: kb, unknownTo: utClean };
}

function entryValid(entry) {
    if (!isPlainObj(entry)) return false;
    if (typeof entry.id !== 'string' || !entry.id.trim()) return false;
    if (typeof entry.fact !== 'string' || !entry.fact.trim()) return false;
    if (!Array.isArray(entry.knownBy)) return false;
    if (!Array.isArray(entry.unknownTo)) return false;
    if (typeof entry.manualEdited !== 'boolean') return false;
    return true;
}

// ============================================================================
// WKW Settings
// ============================================================================

const WKW_DEFAULT_SETTINGS = {
    enablePromptInjection: true,
    autoExtractOnAi: true,
    autoExtractOnUser: false,
    filterByPresentChars: true,
    hideUnknownFacts: true,
    maxOutputTokens: 1600,
    batchSize: 4,
    lookbackWindow: 8,
    maxTokenBudget: 2000,
    injectionDepth: 2,
    connectionProfileId: '',
};

function hydrateWkwSettings() {
    const extSettings = getActiveExtensionSettings();
    const existing = extSettings[MODULE_NAME];
    const merged = deepMerge(deepMerge(WKW_DEFAULT_SETTINGS, {}), isPlainObj(existing) ? existing : {});
    merged.maxOutputTokens = toSafeInt(merged.maxOutputTokens, WKW_DEFAULT_SETTINGS.maxOutputTokens, 64, 65536);
    merged.batchSize = toSafeInt(merged.batchSize, WKW_DEFAULT_SETTINGS.batchSize, 1, 100);
    merged.lookbackWindow = toSafeInt(merged.lookbackWindow, WKW_DEFAULT_SETTINGS.lookbackWindow, 1, 10000);
    merged.maxTokenBudget = toSafeInt(merged.maxTokenBudget, WKW_DEFAULT_SETTINGS.maxTokenBudget, 0, 200000);
    merged.injectionDepth = toSafeInt(merged.injectionDepth, WKW_DEFAULT_SETTINGS.injectionDepth, 0, 99);
    extSettings[MODULE_NAME] = merged;
    return merged;
}

function getWkwSettings() {
    const extSettings = getActiveExtensionSettings();
    return isPlainObj(extSettings[MODULE_NAME]) ? extSettings[MODULE_NAME] : hydrateWkwSettings();
}

function persistWkwSettings(showMsg = false) {
    const s = getWkwSettings();
    getActiveExtensionSettings()[MODULE_NAME] = s;
    saveActiveSettings();
    if (showMsg) setWkwStatus('Settings saved.', false);
}

function setWkwStatus(msg, isError = false) {
    runtime.statusText = String(msg || '');
    runtime.lastError = isError ? String(msg || '') : '';
    const pill = document.getElementById('wkw-status-pill');
    if (pill) {
        pill.classList.remove('is-error');
        pill.textContent = isError ? `Error • ${runtime.lastError.slice(0, 90)}` : (runtime.statusText || 'Idle');
        if (isError) pill.classList.add('is-error');
    }
    const errorBanner = document.getElementById('wkw-error-banner');
    const errorText = document.getElementById('wkw-error-text');
    if (errorBanner) {
        if (isError) {
            if (errorText) errorText.textContent = runtime.lastError;
            errorBanner.style.display = 'flex';
        } else {
            errorBanner.style.display = 'none';
        }
    }
}

function clearWkwStatus() {
    runtime.statusText = 'Idle';
    runtime.lastError = '';
    const pill = document.getElementById('wkw-status-pill');
    if (pill) { pill.textContent = 'Idle'; pill.classList.remove('is-error'); }
    const errorBanner = document.getElementById('wkw-error-banner');
    if (errorBanner) errorBanner.style.display = 'none';
    const successBanner = document.getElementById('wkw-success-banner');
    if (successBanner) successBanner.style.display = 'none';
}

// ============================================================================
// WKW Chat Metadata
// ============================================================================

function getDefaultWkwChatData() {
    return {
        lastProcessedMsgIdx: -1,
        lastProcessedMsgHash: 'empty',
        items: [],
    };
}

function getWkwChatData() {
    const meta = getActiveChatMetadata();
    if (!isPlainObj(meta.whoKnowsWhat)) {
        meta.whoKnowsWhat = getDefaultWkwChatData();
    } else {
        const cur = meta.whoKnowsWhat;
        if (typeof cur.lastProcessedMsgIdx !== 'number') cur.lastProcessedMsgIdx = -1;
        if (typeof cur.lastProcessedMsgHash !== 'string') cur.lastProcessedMsgHash = 'empty';
        if (!Array.isArray(cur.items)) cur.items = [];
        // Sanitize existing entries without dropping legacy records that
        // predate fields such as manualEdited or a stable id.
        cur.items = cur.items.filter(e => isPlainObj(e) && String(e.fact || '').trim()).map(e => {
            const kb = Array.isArray(e.knownBy) ? e.knownBy
                : (typeof e.knownBy === 'string' ? e.knownBy.split(/[,;]/) : []);
            const ut = Array.isArray(e.unknownTo) ? e.unknownTo
                : (typeof e.unknownTo === 'string' ? e.unknownTo.split(/[,;]/) : []);
            const sep = separateKnownUnknown(kb, ut);
            return {
                id: (typeof e.id === 'string' && e.id.trim()) ? e.id : uid('wkw_item'),
                fact: String(e.fact || '').trim(),
                knownBy: sep.knownBy,
                unknownTo: sep.unknownTo,
                manualEdited: Boolean(e.manualEdited),
                ...(typeof e.status === 'string' ? { status: e.status } : {}),
                ...(typeof e.knowledgeCategory === 'string' ? { knowledgeCategory: e.knowledgeCategory } : {}),
                ...(typeof e.acquisitionMethod === 'string' ? { acquisitionMethod: e.acquisitionMethod } : {}),
                ...(isPlainObj(e.evidence) ? { evidence: deepClone(e.evidence) } : {}),
                ...(Array.isArray(e.revisions) ? { revisions: deepClone(e.revisions) } : {}),
            };
        });
    }
    return meta.whoKnowsWhat;
}

async function saveWkwChatData() {
    getWkwChatData();
    try {
        const res = await saveActiveChatMetadata();
        if (res === false) throw new Error('Failed to save chat metadata.');
        return true;
    } catch (err) {
        throw err;
    }
}

function computeWkwTailHash(upToIdx) {
    const activeChat = getActiveChat();
    const end = Math.min(activeChat.length - 1, upToIdx);
    if (end < 0) return 'empty';
    let sample = '';
    const start = Math.max(0, end - 3);
    for (let i = start; i <= end; i++) {
        sample += `${i}:${activeChat[i]?.name || ''}:${String(activeChat[i]?.mes || '').slice(0, 80)}|`;
    }
    return hashString(sample);
}

// ============================================================================
// WKW Token Counting
// ============================================================================

async function countTokens(text) {
    if (!text) return 0;
    const ctx = getActiveContext();
    if (typeof ctx.getTokenCountAsync === 'function') {
        try { return await ctx.getTokenCountAsync(String(text)); } catch { /* fall through */ }
    }
    if (typeof ctx.getTokenCount === 'function') {
        try { return ctx.getTokenCount(String(text)); } catch { /* fall through */ }
    }
    return Math.ceil(String(text).length / 3.5);
}

// ============================================================================
// WKW Connection Manager / API Routing
// ============================================================================

function getConnectionProfiles() {
    const raw = getActiveExtensionSettings()?.connectionManager?.profiles;
    const list = [];
    if (Array.isArray(raw)) {
        for (const p of raw) {
            if (p && (p.id || p.name)) {
                list.push({
                    id: p.id || p.name,
                    name: p.name || p.id,
                    api: p.api || '',
                    model: p.model || '',
                    secretId: p['secret-id'] || p.secret_id || '',
                    apiUrl: p['api-url'] || p['base-url'] || p.apiUrl || '',
                    raw: p,
                });
            }
        }
    } else if (isPlainObj(raw)) {
        for (const [k, p] of Object.entries(raw)) {
            if (p && typeof p === 'object') {
                list.push({
                    id: p.id || k,
                    name: p.name || p.id || k,
                    api: p.api || '',
                    model: p.model || '',
                    secretId: p['secret-id'] || p.secret_id || '',
                    apiUrl: p['api-url'] || p['base-url'] || p.apiUrl || '',
                    raw: p,
                });
            }
        }
    }
    return list;
}

function populateWkwProfileDropdown() {
    const profiles = getConnectionProfiles();
    const s = getWkwSettings();
    const selects = document.querySelectorAll('[data-wkw-setting="connectionProfileId"]');
    selects.forEach(sel => {
        const currentVal = sel.value || s.connectionProfileId || '';
        const frag = document.createDocumentFragment();
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = profiles.length ? 'Use Active SillyTavern API' : 'Use Active SillyTavern API (no CM profiles)';
        frag.appendChild(emptyOpt);
        for (const p of profiles) {
            const opt = document.createElement('option');
            opt.value = p.id;
            const labelModel = p.model ? ` (${p.model})` : '';
            opt.textContent = `${p.name}${labelModel}`;
            frag.appendChild(opt);
        }
        sel.innerHTML = '';
        sel.appendChild(frag);
        sel.value = currentVal;
        if (sel.value !== currentVal && currentVal) {
            const extraOpt = document.createElement('option');
            extraOpt.value = currentVal;
            extraOpt.textContent = `${currentVal} (missing)`;
            sel.appendChild(extraOpt);
            sel.value = currentVal;
        }
    });
}

async function resolveWkwProfile(profileId) {
    const profiles = getConnectionProfiles();
    const s = getWkwSettings();
    const pid = profileId || s.connectionProfileId || '';
    const profile = profiles.find(p => p.id === pid || p.name === pid);
    if (!profile) return null;
    return {
        id: profile.id,
        name: profile.name,
        api: profile.api || '',
        model: profile.model || '',
        secretId: profile.secretId || '',
        apiUrl: profile.apiUrl || '',
        raw: profile.raw,
    };
}

async function callWkwApi(messages, maxTokens) {
    const s = getWkwSettings();
    const profile = await resolveWkwProfile(s.connectionProfileId);
    const ctx = getActiveContext();

    // Neither ConnectionManagerRequestService.sendRequest nor ctx.generateRaw
    // accepts an AbortSignal, so WKW extraction cannot be signal-cancelled.
    // Stale-request protection is provided by the chat-epoch check in
    // runWkwExtraction() instead. activeAbortController is reserved for
    // fetch-based image uploads (ICA).

    if (profile) {
        const cmService = ctx.ConnectionManagerRequestService;
        if (!cmService || typeof cmService.sendRequest !== 'function') {
            throw new Error('Connection Manager profile selected but ConnectionManagerRequestService.sendRequest is unavailable.');
        }
        const custom = { stream: false, extractData: true, includePreset: false, includeInstruct: false };
        const overridePayload = {
            temperature: 0.2,
            max_tokens: Math.max(64, Math.min(65536, Number(maxTokens || 1600))),
        };
        if (profile.model) overridePayload.model = profile.model;
        try {
            const result = await cmService.sendRequest(profile.id, messages, Number(maxTokens || 1600), custom, overridePayload);
            const text = extractTextFromApiResponse(result);
            if (!text) throw new Error('Connection Manager returned empty content.');
            return text;
        } catch (err) {
            throw new Error(`Connection Manager error: ${err?.message || err}`);
        }
    }

    if (typeof ctx.generateRaw === 'function') {
        const sys = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
        const userPrompt = messages.filter(m => m.role !== 'system').map(m => m.content).join('\n\n');
        const responseLength = Math.max(64, Math.min(65536, Number(maxTokens || 1600)));
        let res;
        if (ctx.generateRaw.length >= 2) {
            res = await ctx.generateRaw(userPrompt, null, false, false, sys, responseLength);
        } else {
            res = await ctx.generateRaw({ prompt: userPrompt, systemPrompt: sys, responseLength, quietToLoud: false });
        }
        if (!res) throw new Error('SillyTavern generateRaw returned empty output.');
        return String(res);
    }

    throw new Error('No Connection Manager profile selected and generateRaw is unavailable.');
}

function extractTextFromApiResponse(data) {
    if (typeof data === 'string') return data;
    if (Array.isArray(data?.content)) {
        return data.content.map(b => (typeof b === 'string' ? b : b?.text || '')).join('');
    }
    if (data?.content && typeof data.content === 'string') return data.content;
    const msgContent = data?.choices?.[0]?.message?.content;
    if (Array.isArray(msgContent)) {
        return msgContent.map(b => (typeof b === 'string' ? b : b?.text || '')).join('');
    }
    if (typeof msgContent === 'string') return msgContent;
    if (typeof data?.message?.content === 'string') return data.message.content;
    if (data?.choices?.[0]?.text) return data.choices[0].text;
    if (data?.candidates?.[0]?.content?.parts) {
        return data.candidates[0].content.parts
            .filter(p => !p.thought)
            .map(p => p.text || '')
            .join('');
    }
    if (data?.response) return String(data.response);
    return '';
}

function abortWkwRequest() {
    if (runtime.activeAbortController) {
        try { runtime.activeAbortController.abort(); } catch { /* ignore */ }
        runtime.activeAbortController = null;
    }
}

// ============================================================================
// WKW Extraction Prompt
// ============================================================================

const EPISTEMIC_PREFIX = '[EPISTEMIC RULE: Characters may ONLY act on facts listed under Known By for them. Never leak facts to characters in Unknown To.]';

function invalidateWkwScanForChatMutation() {
    if (runtime.scanTimer) { clearTimeout(runtime.scanTimer); runtime.scanTimer = null; }
    abortWkwRequest();
    runtime.chatEpoch++;
    runtime.scanRunId++;
    runtime.busy = false;
    runtime.pendingScan = false;
    runtime.activeAbortController = null;
}

function buildWkwExtractionPrompt(transcript, presentChars, allChars, existingItems) {
    const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
    const MAX_EXISTING_CONTEXT_CHARS = 12000;
    const existingText = existingItems && existingItems.length
        ? existingItems.map(e => `- Fact: ${oneLine(e.fact)} | Known By: ${oneLine((e.knownBy || []).join(', ')) || 'None'} | Unknown To: ${oneLine((e.unknownTo || []).join(', ')) || 'None'}`).join('\n')
        : '(none yet)';
    const existingSummary = existingText.length > MAX_EXISTING_CONTEXT_CHARS
        ? existingText.slice(0, MAX_EXISTING_CONTEXT_CHARS) + '\n[Existing knowledge context truncated to a bounded window.]'
        : existingText;
    const presentList = presentChars.length ? presentChars.join(', ') : '(none detected)';
    const allList = allChars.length ? allChars.join(', ') : '(none known)';
    return [
        EPISTEMIC_PREFIX,
        '',
        'You are a careful knowledge-tracking archivist. Read the transcript below and extract ONLY meaningful knowledge distinctions:',
        'private facts, secrets, hidden motives, witnessed events, disclosures, overheard information, and discovered information.',
        '',
        'DO NOT extract: general summaries, ordinary character profiles, general world lore, or unnecessary descriptions.',
        'A character appearing in a message does NOT prove they know its contents. The narrator is not every character.',
        'Distinguish: (1) witnessing an event, (2) being told something, (3) overhearing, (4) independently discovering.',
        '',
        'Present characters in this scene: ' + presentList,
        'All known characters in this chat: ' + allList,
        '',
        'Existing extracted knowledge (do not duplicate):',
        existingSummary,
        '',
        'Transcript:',
        transcript,
        '',
        'For EVERY item, include sourceMsgIdx: an array of the exact 1-based transcript message numbers (the numbers inside [#...]) that directly support this fact. Never cite a message that does not support it. Do not omit sourceMsgIdx.',
        'Return strict JSON ONLY:',
        JSON.stringify({
            items: [
                { fact: 'Short one-line fact or secret', knownBy: ['CharA'], unknownTo: ['CharB'], sourceMsgIdx: [1] }
            ]
        }, null, 2),
        '',
        'If no new meaningful knowledge is found, return: {"items": []}',
    ].join('\n');
}

function estimateWkwTokens(text) {
    return Math.ceil(String(text || '').length / 3.5);
}

function buildWkwInjectionText(items, presentChars, s) {
    if (!items || !items.length) return '';
    const presentLower = new Set(presentChars.map(c => normalizeName(c)));
    const filterByPresent = s.filterByPresentChars !== false;
    const knownSection = [];
    const unknownSection = [];
    for (const item of items) {
        if (!entryValid(item)) continue;
        const kb = (item.knownBy || []).filter(n => presentLower.has(normalizeName(n)));
        const ut = (item.unknownTo || []).filter(n => presentLower.has(normalizeName(n)));
        // If any present character is in unknownTo, never leak.
        if (ut.length) continue;
        // Known section: facts relevant to present characters, or all facts
        // when the user explicitly disables present-character filtering.
        if (kb.length || !filterByPresent) {
            knownSection.push(`- Fact: ${item.fact}\n  Known By: ${(item.knownBy || []).join(', ') || 'None'}`);
        } else if (!s.hideUnknownFacts) {
            unknownSection.push(`- Fact: ${item.fact}\n  Unknown To: ${(item.unknownTo || []).join(', ') || 'Others'}`);
        }
    }
    const budget = toSafeInt(s.maxTokenBudget, 2000, 0, 200000);
    let used = estimateWkwTokens(EPISTEMIC_PREFIX);
    const takeWithinBudget = (lines, header) => {
        if (!lines.length) return [];
        const kept = [];
        if (budget > 0) used += estimateWkwTokens(header);
        for (const line of lines) {
            const lineTokens = estimateWkwTokens(line);
            if (budget > 0 && used + lineTokens > budget) break;
            kept.push(line);
            if (budget > 0) used += lineTokens;
        }
        return kept;
    };
    const knownLines = takeWithinBudget(knownSection, '### Known Facts\n');
    const unknownLines = s.hideUnknownFacts
        ? []
        : takeWithinBudget(unknownSection, '### Unknown to Present Characters (Do Not Leak)\n');
    const parts = [];
    parts.push(EPISTEMIC_PREFIX);
    if (knownLines.length) parts.push('### Known Facts\n' + knownLines.join('\n'));
    if (unknownLines.length) parts.push('### Unknown to Present Characters (Do Not Leak)\n' + unknownLines.join('\n'));
    return parts.filter(Boolean).join('\n\n');
}

// ============================================================================
// WKW Present Character Detection
// ============================================================================

function getWkwPresentChars(lookbackWindow, upToIdx = null) {
    const ctx = getActiveContext();
    const msgs = getActiveChat();
    const lookback = toSafeInt(lookbackWindow, 8, 1, 10000);
    const maxIdx = upToIdx === null ? msgs.length - 1 : Math.min(msgs.length - 1, toSafeInt(upToIdx, msgs.length - 1, -1, 1000000));
    const start = Math.max(0, maxIdx - lookback + 1);
    const allChars = getKnownChatCharacters(ctx);
    const presence = {};
    const physicalAction = /\b(?:walk(?:s|ed|ing)?|run(?:s|ning)?|stand(?:s|ing)?|sit(?:s|ting)?|enter(?:s|ed|ing)?|leave(?:s|ing)?|arrive(?:s|d)?|approach(?:es|ed|ing)?|attack(?:s|ed|ing)?|throw(?:s|n|ing)?|grab(?:s|bed|bing)?|touch(?:es|ed|ing)?|hold(?:s|ing)?|speak(?:s|ing)?|say(?:s|ing)?|shout(?:s|ing)?|look(?:s|ing)?|turn(?:s|ing)?|smile(?:s|d)?|frown(?:s|ed)?|nod(?:s|ding)?|fall(?:s|en|ing)?)\b/i;
    for (let i = start; i <= maxIdx; i++) {
        const m = msgs[i];
        if (!m) continue;
        const speaker = String(m.name || '').trim();
        if (speaker && allChars.includes(speaker)) presence[normalizeName(speaker)] = i;
        const text = String(m.mes || '');
        if (!text.trim()) continue;
        const lower = text.toLowerCase();
        for (const character of allChars) {
            const name = normalizeName(character);
            if (!name || !textContainsTerm(lower, name)) continue;
            const mentionAt = lower.indexOf(name);
            const context = lower.slice(Math.max(0, mentionAt - 80), Math.min(lower.length, mentionAt + name.length + 120));
            if (physicalAction.test(context)) presence[name] = i;
        }
    }
    const presentChars = allChars.filter(character => presence[normalizeName(character)] !== undefined);
    return { presentChars, allChars, maxIdx };
}

async function runWkwExtraction({ manual = false } = {}) {
    if (runtime.busy) {
        if (manual) setWkwStatus('Scan already in progress.', false);
        return { ok: false, reason: 'busy' };
    }
    const s = getWkwSettings();
    // Automatic extraction is controlled by its own toggles; prompt injection
    // is an independent feature and must not disable knowledge extraction.
    if (!manual && !s.autoExtractOnAi && !s.autoExtractOnUser) return { ok: false, reason: 'disabled' };

    const epoch = runtime.chatEpoch;
    const runId = ++runtime.scanRunId;
    runtime.busy = true;
    setWkwStatus('Scanning...');

    try {
        const activeChat = getActiveChat();
        if (!activeChat.length) {
            setWkwStatus('Idle');
            return { ok: true, processed: 0 };
        }

        const mem = getWkwChatData();
        const maxProcessable = activeChat.length - 1;
        if (maxProcessable <= mem.lastProcessedMsgIdx) {
            setWkwStatus('Idle');
            return { ok: true, processed: 0 };
        }

        const batchSize = toSafeInt(s.batchSize, 4, 1, 100);
        const candidates = [];
        for (let i = mem.lastProcessedMsgIdx + 1; i <= maxProcessable; i++) {
            const msg = activeChat[i];
            if (!msg) continue;
            if (msg.is_system) continue;
            const text = String(msg.mes || '').trim();
            if (!text) continue;
            candidates.push({ idx: i, name: msg.name || (msg.is_user ? 'User' : 'Char'), text });
        }

        if (!candidates.length) {
            const meta = getActiveChatMetadata();
            const nextHash = computeWkwTailHash(maxProcessable);
            setByPath(meta, 'whoKnowsWhat', {
                ...mem,
                lastProcessedMsgIdx: maxProcessable,
                lastProcessedMsgHash: nextHash,
            });
            try {
                await saveWkwChatData();
            } catch (saveErr) {
                setByPath(meta, 'whoKnowsWhat', mem);
                throw saveErr;
            }
            mem.lastProcessedMsgIdx = maxProcessable;
            mem.lastProcessedMsgHash = nextHash;
            setWkwStatus('Idle');
            return { ok: true, processed: 0 };
        }

        const batches = [];
        for (let i = 0; i < candidates.length; i += batchSize) {
            batches.push(candidates.slice(i, i + batchSize));
        }

        // Transactional: stage all results, commit only if all succeed
        const stagedItems = [];
        let cursorIdx = mem.lastProcessedMsgIdx;

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            if (epoch !== runtime.chatEpoch || runtime.activeAbortController?.signal?.aborted) {
                setWkwStatus('Idle');
                return { ok: false, reason: 'chat-changed' };
            }

            const batch = batches[bIdx];
            const startMsg = batch[0].idx;
            const endMsg = batch[batch.length - 1].idx;
            runtime.statusText = `Scanning batch ${bIdx + 1}/${batches.length} (#${startMsg + 1}-#${endMsg + 1})`;
            setWkwStatus(runtime.statusText);

            const transcript = batch.map(m => `[#${m.idx + 1}] ${m.name}: ${m.text}`).join('\n\n');
            const { presentChars, allChars } = getWkwPresentChars(s.lookbackWindow, endMsg);

            // Check tail hash for changes to already-processed messages
            const currentHash = computeWkwTailHash(mem.lastProcessedMsgIdx);
            if (mem.lastProcessedMsgHash !== 'empty' && mem.lastProcessedMsgHash !== currentHash && mem.lastProcessedMsgIdx >= 0) {
                // Tail changed; preserve existing entries and require rescan
                setWkwStatus('Idle');
                return { ok: false, reason: 'tail-changed' };
            }

            const prompt = buildWkwExtractionPrompt(transcript, presentChars, allChars, mem.items);
            let raw;
            try {
                raw = await callWkwApi(
                    [
                        { role: 'system', content: 'You are a precise JSON knowledge extractor. Output strict JSON only.' },
                        { role: 'user', content: prompt },
                    ],
                    toSafeInt(s.maxOutputTokens, 1600, 64, 65536),
                );
            } catch (err) {
                setWkwStatus(`Extraction failed: ${err?.message || err}`, true);
                return { ok: false, reason: 'api-error', error: err?.message || err };
            }

            if (epoch !== runtime.chatEpoch) {
                setWkwStatus('Idle');
                return { ok: false, reason: 'chat-changed' };
            }

            let parsed;
            try {
                const cleaned = String(raw || '')
                    .replace(/\x60\x60\x60(?:json)?/gi, '')
                    .replace(/\x60\x60\x60/g, '')
                    .trim();
                const firstBrace = cleaned.indexOf('{');
                const lastBrace = cleaned.lastIndexOf('}');
                if (firstBrace >= 0 && lastBrace > firstBrace) {
                    parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
                } else {
                    parsed = JSON.parse(cleaned);
                }
            } catch (err) {
                setWkwStatus('Malformed JSON from extraction; aborting scan (no changes committed).', true);
                return { ok: false, reason: 'malformed-json', error: err?.message || err };
            }

            if (!isPlainObj(parsed) || !Array.isArray(parsed.items)) {
                setWkwStatus('Unusable extraction output; aborting scan (no changes committed).', true);
                return { ok: false, reason: 'unusable-output' };
            }

            // Validate and normalize each extracted item
            const newItems = [];
            for (const it of parsed.items) {
                if (!isPlainObj(it)) continue;
                const fact = String(it.fact || '').trim();
                if (!fact) continue;
                let knownBy = Array.isArray(it.knownBy) ? it.knownBy.filter(n => String(n).trim()) : [];
                let unknownTo = Array.isArray(it.unknownTo) ? it.unknownTo.filter(n => String(n).trim()) : [];
                knownBy = dedupeNames(knownBy);
                unknownTo = dedupeNames(unknownTo);
                const sep = separateKnownUnknown(knownBy, unknownTo);
                knownBy = sep.knownBy;
                unknownTo = sep.unknownTo;

                // Keep observations staged so repeated facts can update who knows them
                // and accumulate source evidence during the transactional commit.
                newItems.push({
                    id: uid('wkw_item'),
                    fact,
                    knownBy,
                    unknownTo,
                    status: 'active',
                    evidence: {
                        sourceMsgRefs: getWkwSourceRefsForItem(it, batch, activeChat),
                        sourceText: fact,
                    },
                    manualEdited: false,
                });
            }

            stagedItems.push(...newItems);
            cursorIdx = endMsg;
        }

        // All batches succeeded - commit transactionally.
        // Build the complete next state locally, persist it, and only then
        // update the live in-memory reference. On save failure the live state
        // is preserved and the cursor/hash are not advanced.
        const epochCheck = epoch === runtime.chatEpoch && runtime.scanRunId === runId;
        if (!epochCheck) {
            setWkwStatus('Idle');
            return { ok: false, reason: 'chat-changed' };
        }

        const meta = getActiveChatMetadata();
        // Re-read live items at commit time. A manual import may have replaced
        // the metadata object while the extraction request was in flight; using
        // the stale snapshot here would silently discard that import.
        const live = getWkwChatData();
        const nextItems = [...live.items];
        let committed = 0;
        for (const item of stagedItems) {
            const match = nextItems.find(existing => {
                if (Boolean(existing.manualEdited)) return false;
                return jaccardSim(item.fact, existing.fact || '') >= 0.8;
            });
            if (match) {
                const sep = separateKnownUnknown(
                    [...(match.knownBy || []), ...(item.knownBy || [])],
                    [...(match.unknownTo || []), ...(item.unknownTo || [])],
                );
                match.knownBy = sep.knownBy;
                match.unknownTo = sep.unknownTo;
                const oldRefs = Array.isArray(match.evidence?.sourceMsgRefs) ? match.evidence.sourceMsgRefs : [];
                const newRefs = Array.isArray(item.evidence?.sourceMsgRefs) ? item.evidence.sourceMsgRefs : [];
                if (newRefs.length) {
                    match.evidence = {
                        ...(match.evidence || {}),
                        ...(item.evidence || {}),
                        sourceMsgRefs: [...new Map([...oldRefs, ...newRefs].filter(ref => ref?.key).map(ref => [ref.key, ref])).values()],
                    };
                }
                continue;
            }
            nextItems.push(item);
            committed++;
        }
        const nextHash = computeWkwTailHash(cursorIdx);
        const nextState = {
            lastProcessedMsgIdx: cursorIdx,
            lastProcessedMsgHash: nextHash,
            items: nextItems,
        };

        // Stage the new metadata in the live metadata object, then persist.
        setByPath(meta, 'whoKnowsWhat', nextState);
        try {
            await saveWkwChatData();
        } catch (saveErr) {
            // Persistence failed: restore the previous live state so the
            // cursor, hash, and items are unchanged from the caller's view.
            setByPath(meta, 'whoKnowsWhat', live);
            setWkwStatus(`Save failed: ${saveErr?.message || saveErr}`, true);
            return { ok: false, reason: 'save-failed', error: saveErr?.message || saveErr };
        }

        // Persistence succeeded: keep the live reference in sync for callers
        // that captured it before the commit.
        live.lastProcessedMsgIdx = cursorIdx;
        live.lastProcessedMsgHash = nextHash;
        live.items = nextItems;

        setWkwStatus(`Scan complete (${committed} new fact(s)).`);
        refreshWkwEntryList();
        injectWkwPrompt();
        return { ok: true, processed: committed };
    } catch (err) {
        setWkwStatus(`Scan error: ${err?.message || err}`, true);
        return { ok: false, reason: 'exception', error: err?.message || err };
    } finally {
        // A chat change (or a newer scan) supersedes this run. Only the current
        // run may clear busy state or schedule a follow-up, otherwise a stale
        // in-flight request could clobber the new chat's scan.
        if (runtime.scanRunId === runId) {
            runtime.busy = false;
            runtime.activeAbortController = null;
            // Preserve the completion/error status instead of overwriting it with
            // "Idle" in finally. Queue one follow-up scan if an auto event arrived
            // while the previous scan was busy.
            const shouldRescan = runtime.pendingScan;
            runtime.pendingScan = false;
            if (shouldRescan) {
                if (runtime.scanTimer) clearTimeout(runtime.scanTimer);
                runtime.scanTimer = setTimeout(() => {
                    runtime.scanTimer = null;
                    if (!runtime.busy && __wkwBooted) {
                        runWkwExtraction({ manual: false }).catch(err => setWkwStatus(`Rescan error: ${err?.message || err}`, true));
                    }
                }, 200);
            }
        }
    }
}

// ============================================================================
// WKW Prompt Injection
// ============================================================================

function applyWkwExtensionPrompt(text, depth, role) {
    const ctx = getActiveContext();
    const fn = typeof ctx.setExtensionPrompt === 'function' ? ctx.setExtensionPrompt : setExtensionPrompt;
    const promptTypes = getPromptTypes();
    const placement = promptTypes.IN_CHAT ?? 1;
    fn('wkw_dynamic', text, placement, depth, false, role);
}

function clearWkwInjectedPrompt() {
    const ctx = getActiveContext();
    const fn = typeof ctx.setExtensionPrompt === 'function' ? ctx.setExtensionPrompt : setExtensionPrompt;
    const promptTypes = getPromptTypes();
    const placement = promptTypes.IN_CHAT ?? 1;
    fn('wkw_dynamic', '', placement, 0, false, 0);
    invalidateWkwPromptCache();
}

function injectWkwPrompt() {
    const s = getWkwSettings();
    if (!s.enablePromptInjection) {
        clearWkwInjectedPrompt();
        wkwPromptCache = { text: '', itemsSig: '', presentSig: '', settingsSig: '', depth: 0, role: 0 };
        return;
    }
    const mem = getWkwChatData();
    const { presentChars } = getWkwPresentChars(s.lookbackWindow);
    const depth = toSafeInt(s.injectionDepth, 2, 0, 99);
    const role = 0;
    // Build signatures for change detection: skip rebuild when nothing changed.
    const itemsSig = hashString(JSON.stringify(mem.items.map(i => [i.id, i.fact, i.knownBy.join(','), i.unknownTo.join(','), i.manualEdited].join('|'))));
    const presentSig = hashString(presentChars.sort().join(','));
    const settingsSig = hashString(`${s.enablePromptInjection}|${s.hideUnknownFacts}|${s.filterByPresentChars}|${s.maxTokenBudget}`);
    if (wkwPromptCache.text && wkwPromptCache.itemsSig === itemsSig && wkwPromptCache.presentSig === presentSig && wkwPromptCache.settingsSig === settingsSig && wkwPromptCache.depth === depth && wkwPromptCache.role === role) {
        return; // Prompt unchanged; skip redundant DOM/API call.
    }
    const text = buildWkwInjectionText(mem.items, presentChars, s);
    wkwPromptCache = { text, itemsSig, presentSig, settingsSig, depth, role };
    if (text) {
        applyWkwExtensionPrompt(text, depth, role);
    } else {
        clearWkwInjectedPrompt();
    }
}

// ============================================================================
// WKW UI Rendering
// ============================================================================

function renderWkwEntryList() {
    const listEl = document.getElementById('wkw-entry-list');
    const countEl = document.getElementById('wkw-entry-count');
    if (!listEl) return;
    const mem = getWkwChatData();
    const items = mem.items || [];
    if (countEl) countEl.textContent = `${items.length} entr${items.length === 1 ? 'y' : 'ies'}`;
    if (!items.length) {
        listEl.innerHTML = '<div class="nm-hint">No entries yet. Run "Scan Now" or add entries manually.</div>';
        return;
    }
    listEl.innerHTML = items.map(item => {
        const manualCls = item.manualEdited ? 'nm-pill-manual' : 'nm-pill-auto';
        const manualLabel = item.manualEdited ? 'MANUAL' : 'AUTO';
        return [
            '<div class="nm-entry-card">',
            '  <div class="nm-entry-head">',
            `    <div><b>${escapeHtml(item.fact)}</b></div>`,
            `    <span class="nm-pill ${manualCls}">${manualLabel}</span>`,
            '  </div>',
            `  <div class="nm-hint"><b>Known By:</b> ${escapeHtml((item.knownBy || []).join(', ') || 'None')} &nbsp;|&nbsp; <b>Unknown To:</b> ${escapeHtml((item.unknownTo || []).join(', ') || 'None')}</div>`,
            '  <div class="nm-entry-actions">',
            `    <button type="button" class="menu_button wkw-btn-edit" data-id="${escapeHtml(item.id)}">Edit</button>`,
            `    <button type="button" class="menu_button wkw-btn-delete" data-id="${escapeHtml(item.id)}">Delete</button>`,
            '  </div>',
            '</div>',
        ].join('');
    }).join('');
}

function refreshWkwEntryList() {
    renderWkwEntryList();
}

// ============================================================================
// WKW Manual Entry Editor
// ============================================================================

function openWkwEntryEditor(entryId = null) {
    const mem = getWkwChatData();
    const entry = entryId ? mem.items.find(i => i.id === entryId) : null;
    const factInp = document.getElementById('wkw-edit-fact');
    const knownInp = document.getElementById('wkw-edit-knownby');
    const unkInp = document.getElementById('wkw-edit-unknownto');
    const idInp = document.getElementById('wkw-edit-entry-id');
    const saveBtn = document.getElementById('wkw-btn-save-entry');
    const delBtn = document.getElementById('wkw-btn-delete-entry');
    runtime.entryEditor = { id: entryId, fact: '', knownBy: '', unknownTo: '' };
    if (entry) {
        runtime.entryEditor = { id: entry.id, fact: entry.fact, knownBy: (entry.knownBy || []).join(', '), unknownTo: (entry.unknownTo || []).join(', ') };
        if (saveBtn) saveBtn.textContent = 'Save Entry';
        if (delBtn) { delBtn.style.display = 'inline-block'; delBtn.dataset.id = entry.id; }
    } else {
        if (saveBtn) saveBtn.textContent = 'Add Entry';
        if (delBtn) { delBtn.style.display = 'none'; }
    }
    if (idInp) idInp.value = entryId || '';
    if (factInp) factInp.value = runtime.entryEditor.fact;
    if (knownInp) knownInp.value = runtime.entryEditor.knownBy;
    if (unkInp) unkInp.value = runtime.entryEditor.unknownTo;
}

function saveWkwManualEntry() {
    const factInp = document.getElementById('wkw-edit-fact');
    const knownInp = document.getElementById('wkw-edit-knownby');
    const unkInp = document.getElementById('wkw-edit-unknownto');
    const idInp = document.getElementById('wkw-edit-entry-id');
    const fact = String(factInp ? factInp.value : '').trim();
    if (!fact) { setWkwStatus('Enter a fact/secret.', true); return; }
    const knownBy = dedupeNames(String(knownInp ? knownInp.value : '').split(/[,;]/));
    const unknownTo = dedupeNames(String(unkInp ? unkInp.value : '').split(/[,;]/));
    const sep = separateKnownUnknown(knownBy, unknownTo);
    const id = idInp ? idInp.value : '';
    const mem = getWkwChatData();
    const previousItems = deepClone(mem.items);
    if (id) {
        const idx = mem.items.findIndex(i => i.id === id);
        if (idx < 0) { setWkwStatus('Entry not found.', true); return; }
        const existing = mem.items[idx];
        if (!existing.manualEdited) {
            setWkwStatus('Cannot overwrite an automatic entry manually. Delete it first, then re-add.', true);
            return;
        }
        mem.items[idx] = { id: existing.id, fact, knownBy: sep.knownBy, unknownTo: sep.unknownTo, manualEdited: true };
    } else {
        if (mem.items.some(i => jaccardSim(i.fact, fact) >= 0.8 && !i.manualEdited)) {
            setWkwStatus('A similar automatic entry already exists.', true);
            return;
        }
        mem.items.push({ id: uid('wkw_item'), fact, knownBy: sep.knownBy, unknownTo: sep.unknownTo, manualEdited: true });
    }
    saveWkwChatData().then(() => {
        refreshWkwEntryList();
        injectWkwPrompt();
        closeWkwEntryEditor();
        setWkwStatus('Entry saved.', false);
    }).catch(err => {
        mem.items = previousItems;
        refreshWkwEntryList();
        setWkwStatus(`Save failed: ${err?.message || err}`, true);
    });
}

function deleteWkwManualEntry(entryId) {
    const mem = getWkwChatData();
    const idx = mem.items.findIndex(i => i.id === entryId);
    if (idx < 0) return;
    const previousItems = deepClone(mem.items);
    mem.items.splice(idx, 1);
    saveWkwChatData().then(() => {
        refreshWkwEntryList();
        injectWkwPrompt();
        if (runtime.entryEditor.id === entryId) closeWkwEntryEditor();
        setWkwStatus('Entry deleted.', false);
    }).catch(err => {
        mem.items = previousItems;
        refreshWkwEntryList();
        setWkwStatus(`Delete failed: ${err?.message || err}`, true);
    });
}

function closeWkwEntryEditor() {
    runtime.entryEditor = { id: null, fact: '', knownBy: '', unknownTo: '' };
    const factInp = document.getElementById('wkw-edit-fact');
    const knownInp = document.getElementById('wkw-edit-knownby');
    const unkInp = document.getElementById('wkw-edit-unknownto');
    const idInp = document.getElementById('wkw-edit-entry-id');
    if (factInp) factInp.value = '';
    if (knownInp) knownInp.value = '';
    if (unkInp) unkInp.value = '';
    if (idInp) idInp.value = '';
}

// ============================================================================
// WKW Import / Export
// ============================================================================

function isExporterJson(data) {
    return isPlainObj(data)
        && isPlainObj(data.exportMeta)
        && ('fullLoreAndCharacters' in data || 'openedModalLore' in data || 'apiPackets' in data);
}

function exportWkwJson() {
    const mem = getWkwChatData();
    const s = getWkwSettings();
    const payload = {
        exportedAt: new Date().toISOString(),
        version: 1,
        exportType: 'wkw-knowledge',
        settings: deepClone(s),
        chatData: deepClone(mem),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `whisper-knowledge-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setWkwStatus('Exported WKW JSON.', false);
}

function validateWkwImport(data) {
    if (!isPlainObj(data)) throw new Error('Invalid Whisper WKW JSON export file.');
    if (!Array.isArray(data.items)) throw new Error('Invalid WKW JSON: missing items array.');
    const seenIds = new Set();
    const seenFacts = new Set();
    for (let i = 0; i < data.items.length; i++) {
        const it = data.items[i];
        if (!isPlainObj(it)) throw new Error(`Invalid WKW JSON: item ${i} is not an object.`);
        const fact = String(it.fact || '').trim();
        if (!fact) throw new Error(`Invalid WKW JSON: item ${i} has no fact.`);
        const id = String(it.id || '').trim() || uid('wkw_import');
        if (seenIds.has(id)) throw new Error(`Invalid WKW JSON: duplicate id "${id}".`);
        seenIds.add(id);
        const factKey = fact.toLowerCase();
        if (seenFacts.has(factKey)) throw new Error(`Invalid WKW JSON: duplicate fact "${fact}".`);
        seenFacts.add(factKey);
        if (!Array.isArray(it.knownBy)) throw new Error(`Invalid WKW JSON: item ${i} knownBy must be an array.`);
        if (!Array.isArray(it.unknownTo)) throw new Error(`Invalid WKW JSON: item ${i} unknownTo must be an array.`);
        const kb = dedupeNames(it.knownBy);
        const ut = dedupeNames(it.unknownTo);
        const kbLower = new Set(kb.map(normalizeName));
        const overlap = ut.filter(n => kbLower.has(normalizeName(n)));
        if (overlap.length) throw new Error(`Invalid WKW JSON: item ${i} has characters in both knownBy and unknownTo: ${overlap.join(', ')}.`);
        for (const n of [...kb, ...ut]) {
            if (!String(n).trim()) throw new Error(`Invalid WKW JSON: item ${i} has an empty character name.`);
        }
    }
    return true;
}

async function importWkwJson(file) {
    if (!file) return;
    const epoch = runtime.chatEpoch;
    try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!isPlainObj(data)) throw new Error('Invalid Whisper WKW JSON export file.');
        if (epoch !== runtime.chatEpoch) throw new Error('Chat changed during import; import cancelled.');
        if (isExporterJson(data)) {
            return await importWkwFromExporter(data);
        }
        // Whisper's own export wraps the item list in chatData. Accept both
        // the wrapper format and a bare { items: [...] } payload so exports
        // round-trip correctly.
        const payload = (isPlainObj(data.chatData) && Array.isArray(data.chatData.items))
            ? data.chatData
            : data;
        validateWkwImport(payload);
        const mem = getWkwChatData();
        const meta = getActiveChatMetadata();
        // Build the complete next state locally before persisting.
        const nextItems = [...mem.items];
        let imported = 0, skipped = 0;
        for (const it of payload.items) {
            const id = String(it.id || '').trim() || uid('wkw_import');
            const fact = String(it.fact || '').trim();
            const knownBy = dedupeNames(it.knownBy || []);
            const unknownTo = dedupeNames(it.unknownTo || []);
            const sep = separateKnownUnknown(knownBy, unknownTo);
            const manual = Boolean(it.manualEdited);
            // Skip exact duplicates of existing entries (id or fact).
            if (mem.items.some(existing => existing.id === id || String(existing.fact || '').trim().toLowerCase() === fact.toLowerCase())) {
                skipped++;
                continue;
            }
            nextItems.push({ id, fact, knownBy: sep.knownBy, unknownTo: sep.unknownTo, manualEdited: manual });
            imported++;
        }

        // Persist the staged state first; only update live memory on success.
        setByPath(meta, 'whoKnowsWhat', { ...mem, items: nextItems });
        try {
            await saveWkwChatData();
        } catch (saveErr) {
            // Persistence failed: restore the previous live state.
            setByPath(meta, 'whoKnowsWhat', mem);
            setWkwStatus(`Import failed to save: ${saveErr?.message || saveErr}`, true);
            throw saveErr;
        }

        // Persistence succeeded: update the live in-memory reference.
        mem.items = nextItems;

        refreshWkwEntryList();
        injectWkwPrompt();
        setWkwStatus(`Imported ${imported} entry(s)${skipped ? ` (${skipped} skipped)` : ''}.`, false);
        return { imported, skipped };
    } catch (err) {
        setWkwStatus(`Import failed: ${err?.message || err}`, true);
        throw err;
    }
}

async function importWkwFromExporter(data) {
    if (!isExporterJson(data)) throw new Error('Not a Scenario Exporter JSON file.');
    const mem = getWkwChatData();
    let imported = 0, skipped = 0;
    const collectCandidates = (obj, depth = 0) => {
        const out = [];
        if (!obj || typeof obj !== 'object' || depth > 8) return out;
        if (Array.isArray(obj)) {
            for (const child of obj) out.push(...collectCandidates(child, depth + 1));
            return out;
        }
        const category = String(obj.category || obj.type || '').toLowerCase();
        const isSecretCat = /secret|hidden information|clue|mystery/.test(category);
        if (isSecretCat && (obj.description || obj.content || obj.secret || obj.entry || obj.text)) {
            out.push(obj);
        }
        for (const [k, v] of Object.entries(obj)) {
            if (v && typeof v === 'object') out.push(...collectCandidates(v, depth + 1));
        }
        return out;
    };
    const candidates = [];
    if (Array.isArray(data.fullLoreAndCharacters)) {
        for (const item of data.fullLoreAndCharacters) candidates.push(...collectCandidates(item));
    }
    if (Array.isArray(data.openedModalLore)) {
        for (const item of data.openedModalLore) candidates.push(...collectCandidates(item));
    }
    if (Array.isArray(data.apiPackets)) {
        for (const packet of data.apiPackets) candidates.push(...collectCandidates(packet?.data ?? packet));
    }
    const meta = getActiveChatMetadata();
    // Build the complete next state locally before persisting.
    const nextItems = [...mem.items];
    const seenFacts = new Set(mem.items.map(existing => String(existing.fact || '').trim().toLowerCase()).filter(Boolean));
    for (const item of candidates) {
        const fact = String(item.description || item.content || item.secret || item.entry || item.text || '').trim();
        if (!fact) continue;
        const knownBy = dedupeNames(item.knownBy);
        const unknownTo = dedupeNames(item.unknownTo);
        const sep = separateKnownUnknown(knownBy, unknownTo);
        const factKey = fact.toLowerCase();
        if (seenFacts.has(factKey)) {
            skipped++;
            continue;
        }
        seenFacts.add(factKey);
        nextItems.push({ id: uid('wkw_exp'), fact, knownBy: sep.knownBy, unknownTo: sep.unknownTo, manualEdited: false });
        imported++;
    }

    // Persist the staged state first; only update live memory on success.
    setByPath(meta, 'whoKnowsWhat', { ...mem, items: nextItems });
    try {
        await saveWkwChatData();
    } catch (saveErr) {
        // Persistence failed: restore the previous live state.
        setByPath(meta, 'whoKnowsWhat', mem);
        setWkwStatus(`Import failed to save: ${saveErr?.message || saveErr}`, true);
        throw saveErr;
    }

    // Persistence succeeded: update the live in-memory reference.
    mem.items = nextItems;
    refreshWkwEntryList();
    injectWkwPrompt();
    setWkwStatus(`Imported ${imported} secret(s) from Scenario Exporter${skipped ? ` (${skipped} skipped)` : ''}.`, false);
    return { imported, skipped };
}

// Nexus Memory current WKW additions: stable source references, safe incremental commits, and adaptive full-chat scanning.

function buildWkwSourceRef(message, messageIndex) {
    if (!message || message.is_system) return null;
    const text = String(message.mes || '').trim();
    if (!text) return null;
    const textHash = hashString(text);
    const identity = JSON.stringify([String(message.send_date ?? message.gen_started ?? ''), String(message.name || (message.is_user ? 'User' : 'Char')), Boolean(message.is_user), textHash]);
    return { key: hashString(identity), sourceMsgIdx: Number(messageIndex), textHash };
}

function getWkwSourceRefsForItem(item, batch, activeChat) {
    const raw = Array.isArray(item?.sourceMsgIdx) ? item.sourceMsgIdx : (item?.sourceMsgIdx !== undefined ? [item.sourceMsgIdx] : []);
    const refs = [], seen = new Set();
    for (const value of raw) {
        const oneBased = Number(value);
        if (!Number.isInteger(oneBased) || oneBased < 1) continue;
        const idx = oneBased - 1;
        if (!batch.some(message => message.idx === idx) || seen.has(idx)) continue;
        const ref = buildWkwSourceRef(activeChat[idx], idx);
        if (ref) { refs.push(ref); seen.add(idx); }
    }
    return refs;
}

async function commitWkwItemsIncrementally(stagedItems, mem, cursorIdx = mem.lastProcessedMsgIdx, cursorHash = mem.lastProcessedMsgHash) {
    const meta = getActiveChatMetadata();
    const live = getWkwChatData();
    const nextItems = deepClone(live.items);
    let committed = 0;
    for (const item of stagedItems) {
        const match = nextItems.find(existing => !Boolean(existing.manualEdited) && jaccardSim(item.fact, existing.fact || '') >= 0.8);
        if (match) {
            const sep = separateKnownUnknown(
                [...(match.knownBy || []), ...(item.knownBy || [])],
                [...(match.unknownTo || []), ...(item.unknownTo || [])],
            );
            match.knownBy = sep.knownBy;
            match.unknownTo = sep.unknownTo;
            const oldRefs = Array.isArray(match.evidence?.sourceMsgRefs) ? match.evidence.sourceMsgRefs : [];
            const newRefs = Array.isArray(item.evidence?.sourceMsgRefs) ? item.evidence.sourceMsgRefs : [];
            if (newRefs.length) match.evidence = { ...(match.evidence || {}), ...(item.evidence || {}), sourceMsgRefs: [...new Map([...oldRefs, ...newRefs].filter(ref => ref?.key).map(ref => [ref.key, ref])).values()] };
            continue;
        }
        nextItems.push(deepClone(item));
        committed++;
    }
    const nextState = { lastProcessedMsgIdx: cursorIdx, lastProcessedMsgHash: cursorHash, items: nextItems };
    setByPath(meta, 'whoKnowsWhat', nextState);
    try {
        await saveWkwChatData();
    } catch (saveErr) {
        setByPath(meta, 'whoKnowsWhat', live);
        throw saveErr;
    }
    live.items = nextItems;
    return committed;
}


async function runWkwFullChatScan({ manual = false } = {}) {
    if (runtime.busy) {
        if (manual) setWkwStatus('A WKW scan is already in progress.', false);
        return { ok: false, reason: 'busy' };
    }
    const s = getWkwSettings();
    if (!manual && !s.autoExtractOnAi && !s.autoExtractOnUser) return { ok: false, reason: 'disabled' };

    const epoch = runtime.chatEpoch;
    const runId = ++runtime.scanRunId;
    runtime.busy = true;
    runtime.pendingScan = false;

    // Track whether the page is visible so we can pause safely when the user
    // backgrounds the tab/app (Android suspension, browser tab switch, etc.).
    let wasVisible = typeof document !== 'undefined' && document.visibilityState !== 'hidden';
    const visibilityHandler = () => {
        runtime._visibilityHidden = document.visibilityState === 'hidden';
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', visibilityHandler, { passive: true });
    }

    // ----------------------------- Adaptive batch sizing -----------------------------
    // Determine a per-batch message count that keeps the INPUT prompt small enough
    // to avoid "no message generated" / timeout failures on long conversations.
    // Bases the size on the average message length rather than the output-token
    // budget, so oversized inputs are avoided without manual token adjustments.
    function adaptiveBatchSize(candidates) {
        if (!candidates.length) return 1;
        let totalTokens = 0;
        for (const c of candidates) totalTokens += estimateWkwTokens(c.text);
        const avgTokens = Math.ceil(totalTokens / candidates.length);
        // Target each batch's input to roughly 400-800 tokens; clamp to [1, 50].
        let size = Math.max(1, Math.floor(600 / Math.max(1, avgTokens)));
        size = Math.min(size, 50);
        size = Math.max(size, 1);
        return size;
    }

    const MAX_BATCH_RETRIES = 3;

    try {
        const activeChat = getActiveChat();
        if (!activeChat.length) {
            setWkwStatus('Idle');
            return { ok: true, processed: 0 };
        }

        const mem = getWkwChatData();
        const totalMsgs = activeChat.length;

        // Build candidate list from the ENTIRE conversation (index 0 to last),
        // not just newly added messages. This is the key difference from
        // incremental runWkwExtraction.
        const candidates = [];
        for (let i = 0; i < totalMsgs; i++) {
            const msg = activeChat[i];
            if (!msg) continue;
            if (msg.is_system) continue;
            const text = String(msg.mes || '').trim();
            if (!text) continue;
            candidates.push({ idx: i, name: msg.name || (msg.is_user ? 'User' : 'Char'), text });
        }

        if (!candidates.length) {
            setWkwStatus('Idle - no extractable messages found.');
            return { ok: true, processed: 0 };
        }

        // Initial adaptive batch size; may shrink further after failures.
        let batchSize = adaptiveBatchSize(candidates);
        const batches = [];
        for (let i = 0; i < candidates.length; i += batchSize) {
            batches.push(candidates.slice(i, i + batchSize));
        }
        const totalBatches = batches.length;

        // Staged results merged with existing WKW data at commit time.
        const stagedItems = [];
        const failedBatches = []; // { batch, startIdx, endIdx, attempts, error }
        let completedBatches = 0;
        let retryCount = 0;
        let processedCount = 0;
        let totalCommitted = 0;
        let consecutiveNetworkFailures = 0;
        const MAX_CONSECUTIVE_NETWORK_FAILURES = 3;

        // --------------------------- Sequential batch processing ---------------------------
        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            // Stale-request guard: abort if chat changed or scan was cancelled.
            if (epoch !== runtime.chatEpoch || runtime.activeAbortController?.signal?.aborted) {
                setWkwStatus('Idle - scan cancelled (chat changed).');
                return { ok: false, reason: 'chat-changed', completedBatches, failedBatches };
            }

            // If the page/tab is hidden (Android backgrounded, browser tab switched),
            // pause rather than burn CPU/network. Resume automatically when visible.
            if (runtime._visibilityHidden) {
                setWkwStatus('Paused (app backgrounded) — will resume when visible.');
                await new Promise(r => {
                    const check = () => {
                        if (!runtime._visibilityHidden) r();
                        else setTimeout(check, 200);
                    };
                    check();
                });
                setWkwStatus(`Resuming batch ${bIdx + 1}/${batches.length}…`);
            }

            const batch = batches[bIdx];
            const startMsg = batch[0].idx;
            const endMsg = batch[batch.length - 1].idx;
            processedCount = endMsg + 1;

            let batchOk = false;
            let lastErr = null;
            let attempts = 0;

            // Retry loop: on failure, reduce batch size and re-slice the remaining work.
            while (attempts <= MAX_BATCH_RETRIES && !batchOk) {
                attempts++;
                if (attempts > 1) {
                    retryCount++;
                    // Shrink the batch for the retry: re-slice from this batch onward.
                    const smaller = Math.max(1, Math.floor(batchSize / 2));
                    batchSize = smaller;
                    const remaining = candidates.filter(candidate => candidate.idx >= startMsg);
                    const rebuilt = [];
                    for (let i = 0; i < remaining.length; i += batchSize) {
                        rebuilt.push(remaining.slice(i, i + batchSize));
                    }
                    // Replace current and all subsequent batches with the smaller slices.
                    batches.splice(bIdx, batches.length - bIdx, ...rebuilt);
                    // Adjust total and current index so we re-process the (now smaller) batch.
                    // We do NOT adjust bIdx; the spliced-in first slice is at position bIdx.
                }

                const currentBatch = batches[bIdx];
                const curStart = currentBatch[0].idx;
                const curEnd = currentBatch[currentBatch.length - 1].idx;
                processedCount = curEnd + 1;

                runtime.statusText = `Batch ${bIdx + 1}/${batches.length} • attempt ${attempts}/${MAX_BATCH_RETRIES + 1} • ${processedCount}/${totalMsgs} msgs`;
                setWkwStatus(runtime.statusText);

                const transcript = currentBatch.map(m => `[#${m.idx + 1}] ${m.name}: ${m.text}`).join('\n\n');
                const { presentChars, allChars } = getWkwPresentChars(s.lookbackWindow, curEnd);

                const prompt = buildWkwExtractionPrompt(transcript, presentChars, allChars, mem.items);
                let raw;
                try {
                    raw = await callWkwApi(
                        [
                            { role: 'system', content: 'You are a precise JSON knowledge extractor. Output strict JSON only.' },
                            { role: 'user', content: prompt },
                        ],
                        toSafeInt(s.maxOutputTokens, 1600, 64, 65536),
                    );
                } catch (err) {
                    lastErr = err;
                    // Network-level failure (callWkwApi threw). Track consecutive failures
                    // and stop the scan after N in a row rather than hammering an
                    // unreachable endpoint through hundreds of batches.
                    consecutiveNetworkFailures++;
                    if (consecutiveNetworkFailures >= MAX_CONSECUTIVE_NETWORK_FAILURES) {
                        setWkwStatus(`Scan stopped: ${consecutiveNetworkFailures} consecutive network failures at batch ${bIdx + 1} (${err?.message || err})`, true);
                        return {
                            ok: false,
                            reason: 'network-failure',
                            failedBatch: bIdx + 1,
                            startIdx: startMsg,
                            endIdx: endMsg,
                            error: err?.message || err,
                            completedBatches,
                            failedBatches,
                            consecutiveNetworkFailures,
                        };
                    }
                    setWkwStatus(`Batch ${bIdx + 1} attempt ${attempts} failed: ${err?.message || err} (retrying…)`, false);
                    // Small delay before retry to avoid hammering a flaky backend.
                    if (attempts <= MAX_BATCH_RETRIES) {
                        await new Promise(r => setTimeout(r, 300 * attempts));
                    }
                    continue;
                }

                // A successful callWkwApi response (even with zero items) resets the
                // consecutive-network-failure counter: the backend is reachable.
                consecutiveNetworkFailures = 0;

                if (epoch !== runtime.chatEpoch || runtime.scanRunId !== runId) {
                    setWkwStatus('Idle - scan superseded.');
                    return { ok: false, reason: 'chat-changed', completedBatches, failedBatches };
                }

                // --------------------------- Response classification ---------------------------
                // Empty response.
                if (!raw || String(raw).trim() === '') {
                    lastErr = new Error('Empty response from backend.');
                    setWkwStatus(`Batch ${bIdx + 1} attempt ${attempts}: empty response (retrying…)`, false);
                    if (attempts <= MAX_BATCH_RETRIES) {
                        await new Promise(r => setTimeout(r, 300 * attempts));
                    }
                    continue;
                }

                let parsed;
                let parseErr = null;
                try {
                    const cleaned = String(raw || '')
                        .replace(/\x60\x60\x60(?:json)?/gi, '')
                        .replace(/\x60\x60\x60/g, '')
                        .trim();
                    const firstBrace = cleaned.indexOf('{');
                    const lastBrace = cleaned.lastIndexOf('}');
                    if (firstBrace >= 0 && lastBrace > firstBrace) {
                        parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
                    } else {
                        parsed = JSON.parse(cleaned);
                    }
                } catch (err) {
                    parseErr = err;
                }

                // Malformed / unusable structured output.
                if (parseErr || !isPlainObj(parsed) || !Array.isArray(parsed.items)) {
                    lastErr = parseErr || new Error('Unusable structured output from backend.');
                    setWkwStatus(`Batch ${bIdx + 1} attempt ${attempts}: malformed output (retrying…)`, false);
                    if (attempts <= MAX_BATCH_RETRIES) {
                        await new Promise(r => setTimeout(r, 300 * attempts));
                    }
                    continue;
                }

                // --------------------------- Merge batch results ---------------------------
                let batchAdded = 0;
                for (const it of parsed.items) {
                    if (!isPlainObj(it)) continue;
                    const fact = String(it.fact || '').trim();
                    if (!fact) continue;
                    let knownBy = Array.isArray(it.knownBy) ? it.knownBy.filter(n => String(n).trim()) : [];
                    let unknownTo = Array.isArray(it.unknownTo) ? it.unknownTo.filter(n => String(n).trim()) : [];
                    knownBy = dedupeNames(knownBy);
                    unknownTo = dedupeNames(unknownTo);
                    const sep = separateKnownUnknown(knownBy, unknownTo);
                    knownBy = sep.knownBy;
                    unknownTo = sep.unknownTo;

                    // Prevent duplicate facts (Jaccard >= 0.8) against staged + existing.
                    // Keep duplicate observations staged as well: the commit layer
                    // merges their source references into the existing knowledge item.
                    stagedItems.push({
                        id: uid('wkw_item'),
                        fact,
                        knownBy,
                        unknownTo,
                        status: 'active',
                        evidence: { sourceMsgRefs: getWkwSourceRefsForItem(it, currentBatch, activeChat), sourceText: fact },
                        manualEdited: false,
                    });
                    batchAdded++;
                }

                // Persist the new cursor and facts in one save. A failed save must leave
                // the prior cursor intact so the batch can be retried safely.
                try {
                    const nextHash = computeWkwTailHash(curEnd);
                    const justCommitted = await commitWkwItemsIncrementally(stagedItems, mem, curEnd, nextHash);
                    mem.lastProcessedMsgIdx = curEnd;
                    mem.lastProcessedMsgHash = nextHash;
                    completedBatches++;
                    batchOk = true;
                    stagedItems.length = 0;
                    totalCommitted += justCommitted;
                } catch (saveErr) {
                    lastErr = saveErr;
                    batchOk = false;
                    setWkwStatus(`Batch ${bIdx + 1} save failed: ${saveErr?.message || saveErr} (retrying if possible)`, true);
                }

                setWkwStatus(`Batch ${bIdx + 1}/${batches.length} complete (+${batchAdded} facts, ${totalCommitted} total) • ${processedCount}/${totalMsgs} msgs`);
            }

            // --------------------------- Permanent batch failure ---------------------------
            if (!batchOk) {
                failedBatches.push({
                    batch: bIdx + 1,
                    startIdx: startMsg,
                    endIdx: endMsg,
                    attempts,
                    error: lastErr ? lastErr.message : 'Unknown failure',
                });
                setWkwStatus(`Batch ${bIdx + 1} failed after ${attempts} attempt(s): ${lastErr?.message || 'unknown'}`, true);
                // Continue with remaining batches rather than aborting the whole scan.
            }
        }

        // ----------------------------- Stale-request guard before commit -----------------------------
        if (epoch !== runtime.chatEpoch || runtime.scanRunId !== runId) {
            setWkwStatus('Idle - scan superseded.');
            return { ok: false, reason: 'chat-changed', completedBatches, failedBatches };
        }

        // ----------------------------- Final status report -----------------------------
        const hasFailures = failedBatches.length > 0;
        const summaryParts = [
            `Entire chat inspected (${totalMsgs} messages, ${completedBatches}/${totalBatches} batches)`,
            `+${totalCommitted} new fact(s)`,
        ];
        if (retryCount) summaryParts.push(`${retryCount} retry(ies)`);
        if (hasFailures) summaryParts.push(`${failedBatches.length} failed batch(es)`);

        // Diagnostics for zero extracted entries: never report success without explaining why.
        let zeroFactHint = '';
        if (totalCommitted === 0) {
            if (failedBatches.length === totalBatches) {
                zeroFactHint = ' All batches failed — check backend and token budget.';
            } else if (completedBatches > 0) {
                zeroFactHint = ' All extracted facts were duplicates of existing WKW data.';
            } else {
                zeroFactHint = ' No facts were extracted — check backend response.';
            }
        }
        const finalMsg = summaryParts.join(' • ') + zeroFactHint;
        setWkwStatus(hasFailures ? finalMsg + ' (partial)' : finalMsg, false);
        refreshWkwEntryList();
        injectWkwPrompt();
        return {
            ok: !hasFailures,
            processed: totalCommitted,
            totalMessages: totalMsgs,
            completedBatches,
            totalBatches,
            retryCount,
            failedBatches,
            partial: hasFailures,
        };
    } catch (err) {
        setWkwStatus(`Full-chat scan error: ${err?.message || err}`, true);
        return { ok: false, reason: 'exception', error: err?.message || err };
    } finally {
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', visibilityHandler);
        }
        if (runtime.scanRunId === runId) {
            runtime.busy = false;
            runtime.activeAbortController = null;
            runtime._visibilityHidden = false;
            // Preserve the final scan summary/error for the user.
        }
    }
}

// ============================================================================
// WKW Event Registration & Lifecycle
// ============================================================================

function registerWkwEvents() {
    if (__wkwEventsRegistered) return;
    const evSource = getEventSource();
    const evTypes = getEventTypes();
    if (!evSource || !evTypes) return;

    const triggerAutoScan = async () => {
        if (runtime.busy) {
            runtime.pendingScan = true;
            return;
        }
        await runWkwExtraction({ manual: false });
    };

    wkwHandlers = [];

    if (evTypes.MESSAGE_RECEIVED) {
        wkwHandlers.push([evTypes.MESSAGE_RECEIVED, async () => {
            const s = getWkwSettings();
            if (!s.autoExtractOnAi) return;
            try { await triggerAutoScan(); } catch (err) { setWkwStatus(`AI scan error: ${err?.message || err}`, true); }
        }]);
    }
    if (evTypes.MESSAGE_SENT) {
        wkwHandlers.push([evTypes.MESSAGE_SENT, async () => {
            const s = getWkwSettings();
            if (!s.autoExtractOnUser) return;
            try { await triggerAutoScan(); } catch (err) { setWkwStatus(`User scan error: ${err?.message || err}`, true); }
        }]);
    }
    if (evTypes.MESSAGE_DELETED) {
        wkwHandlers.push([evTypes.MESSAGE_DELETED, async () => {
            invalidateWkwScanForChatMutation();
            try { await reconcileWkwOnMessageChange(); } catch (err) { setWkwStatus(`Delete reconciliation error: ${err?.message || err}`, true); }
        }]);
    }
    if (evTypes.MESSAGE_SWIPE_DELETED) {
        wkwHandlers.push([evTypes.MESSAGE_SWIPE_DELETED, async () => {
            invalidateWkwScanForChatMutation();
            try { await reconcileWkwOnMessageChange(); } catch (err) { setWkwStatus(`Swipe-delete reconciliation error: ${err?.message || err}`, true); }
        }]);
    }
    if (evTypes.MESSAGE_SWIPED) {
        wkwHandlers.push([evTypes.MESSAGE_SWIPED, async (idx) => {
            invalidateWkwScanForChatMutation();
            try { await reconcileWkwOnSwipe(idx); } catch (err) { setWkwStatus(`Swipe reconciliation error: ${err?.message || err}`, true); }
        }]);
    }
    if (evTypes.MESSAGE_UPDATED) {
        wkwHandlers.push([evTypes.MESSAGE_UPDATED, async () => {
            invalidateWkwScanForChatMutation();
            try { await reconcileWkwOnMessageChange(); } catch (err) { setWkwStatus(`Update reconciliation error: ${err?.message || err}`, true); }
        }]);
    }
    if (evTypes.CHAT_CHANGED) {
        wkwHandlers.push([evTypes.CHAT_CHANGED, () => {
            abortWkwRequest();
            runtime.chatEpoch++;
            runtime.scanRunId++;
            runtime.busy = false;
            runtime.pendingScan = false;
            if (runtime.scanTimer) { clearTimeout(runtime.scanTimer); runtime.scanTimer = null; }
            runtime.activeAbortController = null;
            clearWkwInjectedPrompt();
            setWkwStatus('Idle');
            injectWkwPrompt();
            refreshWkwEntryList();
        }]);
    }

    for (const [evName, fn] of wkwHandlers) {
        try { evSource.on(evName, fn); } catch { /* ignore */ }
    }
    __wkwEventsRegistered = true;
}

async function reconcileWkwOnMessageChange() {
    const mem = getWkwChatData();
    const activeChat = getActiveChat();
    const currentByKey = new Map();
    for (let idx = 0; idx < activeChat.length; idx++) {
        const ref = buildWkwSourceRef(activeChat[idx], idx);
        if (ref) currentByKey.set(ref.key, ref);
    }
    let changed = false;
    let earliestStaleIdx = Infinity;
    const nextItems = [];
    for (const item of mem.items) {
        const refs = Array.isArray(item?.evidence?.sourceMsgRefs) ? item.evidence.sourceMsgRefs : null;
        // Preserve legacy/manual entries whose source messages cannot be identified safely.
        if (!refs || !refs.length || item.manualEdited) { nextItems.push(item); continue; }
        const kept = [];
        for (const oldRef of refs) {
            const current = currentByKey.get(oldRef?.key);
            if (current) kept.push(current);
            else {
                changed = true;
                const oldIdx = Number(oldRef?.sourceMsgIdx);
                if (Number.isFinite(oldIdx) && oldIdx >= 0) earliestStaleIdx = Math.min(earliestStaleIdx, oldIdx);
            }
        }
        if (!kept.length) { changed = true; continue; }
        if (kept.length !== refs.length) item.evidence = { ...(item.evidence || {}), sourceMsgRefs: kept, sourceMsgIdx: kept[0].sourceMsgIdx };
        else item.evidence = { ...(item.evidence || {}), sourceMsgRefs: kept };
        nextItems.push(item);
    }
    const oldCursor = Number(mem.lastProcessedMsgIdx);
    // A chat mutation can shift indices even when it did not support a WKW fact.
    // If we cannot pinpoint a stale source, rewind fully rather than skip messages.
    let nextCursor = -1;
    if (Number.isFinite(earliestStaleIdx)) {
        nextCursor = Math.min(Number.isFinite(oldCursor) ? oldCursor : -1, earliestStaleIdx - 1);
    }
    const nextHash = nextCursor >= 0 ? computeWkwTailHash(nextCursor) : 'empty';
    if (nextCursor !== mem.lastProcessedMsgIdx || nextHash !== mem.lastProcessedMsgHash || nextItems.length !== mem.items.length) changed = true;
    if (changed) {
        const previous = deepClone(mem);
        mem.items = nextItems;
        mem.lastProcessedMsgIdx = nextCursor;
        mem.lastProcessedMsgHash = nextHash;
        try { await saveWkwChatData(); }
        catch (err) { Object.assign(mem, previous); throw err; }
        refreshWkwEntryList();
        setWkwStatus('WKW reconciled with the current chat. Unsupported automatic entries removed; surviving evidence retained.', false);
    } else setWkwStatus('Chat changed; no source-backed WKW entries required removal.', false);
    injectWkwPrompt();
}

async function reconcileWkwOnSwipe() {
    await reconcileWkwOnMessageChange();
}

function unregisterWkwEvents() {
    if (!__wkwEventsRegistered || !wkwHandlers) return;
    const evSource = getEventSource();
    if (evSource) {
        for (const [evName, fn] of wkwHandlers) {
            try {
                if (typeof evSource.removeListener === 'function') evSource.removeListener(evName, fn);
                else if (typeof evSource.off === 'function') evSource.off(evName, fn);
            } catch { /* ignore */ }
        }
    }
    wkwHandlers = null;
    __wkwEventsRegistered = false;
}

// ============================================================================
// Inline Character Name Avatars (Self-Contained Independent Module)
// Settings namespace: nexusMemoryInlineAvatars
// ============================================================================

const ICA_LS_BACKUP_KEY = 'nm_inline_avatars_backup';
const ICA_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const ICA_SUPPORTED_IMAGE_EXTS = new Set(['webp', 'png', 'jpg', 'jpeg']);
const ICA_VARIANT_TAGS = ['intimacy', 'intimate', 'alt', 'nsfw', 'affection', 'romance', 'romantic', 'blush', 'lewd', 'spicy'];
const ICA_MAX_INLINE_DATA_URL_LEN = 65536;
const ICA_MIN_AVATAR_SIZE = 18;
const ICA_MAX_AVATAR_SIZE = 36;
const ICA_DEFAULT_AVATAR_SIZE = 36;

const ICA_DEFAULT_SETTINGS = {
    enabled: true,
    displayFrequency: 'every',
    messageScope: 'both',
    variantMode: 'default',
    avatarSize: ICA_DEFAULT_AVATAR_SIZE,
    // Marker so a future explicit choice of 22px is not silently migrated.
    avatarSizeUserSet: false,
    badgeShape: 'circle',
    autoScanPngCard: false,
    intimacyKeywords: 'kiss, embrace, blush, intimate, intimacy, caress, whisper, heartbeat, love, affection, tender, cuddle, hold hands, romantic, seduce, moan, breathlessly',
    characters: {},
    uploadedAssets: {},
};

const icaRuntime = {
    eventsRegistered: false,
    handlers: null,
    observers: [],
    pendingTimers: new Set(),
    pendingRafs: new Set(),
    objectUrls: new Set(),
    pendingZipAssets: [],
    pendingUploadTarget: null,
    statusMsg: '',
    statusIsError: false,
    lastAutoScannedKey: '',
    // Cached compiled avatar matchers. Keyed by the ICA config signature so
    // they are rebuilt only when settings or character data actually change.
    matcherCache: null,
    matcherCacheSig: '',
    // Cached scene context, invalidated on chat change or new/edited messages.
    sceneCtxCache: null,
    sceneCtxKey: '',
};

function readIcaLocalBackup() {
    try { const raw = localStorage.getItem(ICA_LS_BACKUP_KEY); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
function writeIcaLocalBackup(data) {
    try { localStorage.setItem(ICA_LS_BACKUP_KEY, JSON.stringify(data)); } catch (err) { /* ignore */ }
}
function clampIcaAvatarSize(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return ICA_DEFAULT_AVATAR_SIZE;
    return Math.min(ICA_MAX_AVATAR_SIZE, Math.max(ICA_MIN_AVATAR_SIZE, Math.round(n)));
}
function applyIcaAvatarSizeToDom(size) {
    const px = clampIcaAvatarSize(size);
    if (typeof document === 'undefined') return px;
    try {
        document.documentElement?.style?.setProperty('--wkw-ica-avatar-size', `${px}px`);
        const root = document.getElementById('chat') || document;
        const avatars = root?.querySelectorAll?.('.wkw-ica-avatar');
        if (avatars) {
            avatars.forEach(img => {
                img.style.width = `${px}px`;
                img.style.height = `${px}px`;
            });
        }
    } catch { /* ignore DOM sizing failures */ }
    return px;
}
let icaAvatarSizeMigrationLogged = false;
function pruneIcaSecondaryCharacterDuplicates(characters) {
    if (!isPlainObj(characters)) return false;
    let pruned = 0;
    const stripSecondaryPrefix = value => String(value || '').normalize('NFKC').trim()
        .replace(/^(?:(?:intimacy|alternate|secondary|alt)[ _-]+)+/i, '')
        .replace(/\s+/g, ' ').trim();
    const normalizeIcaName = value => stripSecondaryPrefix(value).toLocaleLowerCase()
        .replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const safeAliases = values => [...new Set((Array.isArray(values) ? values : String(values || '').split(/[,;]/))
        .map(value => String(value || '').trim())
        .filter(value => value && !/^(?:(?:intimacy|intimate|alternate|secondary|alt)(?:[ _-]+|$))/i.test(value)))];
    for (const [duplicateId, duplicate] of Object.entries({ ...characters })) {
        if (!isPlainObj(duplicate)) continue;
        const cleanName = stripSecondaryPrefix(duplicate.name);
        if (!cleanName || cleanName === String(duplicate.name || '').trim()) continue;
        const target = Object.entries(characters).find(([id, entry]) => id !== duplicateId
            && normalizeIcaName(entry?.name) === normalizeIcaName(cleanName));
        if (target) {
            const base = target[1];
            const secondary = duplicate.altAvatar?.url ? duplicate.altAvatar : duplicate.defaultAvatar?.url ? duplicate.defaultAvatar : null;
            if (secondary && !base.altAvatar?.url) base.altAvatar = deepClone(secondary);
            base.aliases = safeAliases([...(Array.isArray(base.aliases) ? base.aliases : String(base.aliases || '').split(/[,;]/)),
                ...(Array.isArray(duplicate.aliases) ? duplicate.aliases : String(duplicate.aliases || '').split(/[,;]/))])
                .filter(value => normalizeIcaName(value) !== normalizeIcaName(duplicate.name)).join(', ');
            delete characters[duplicateId];
        } else {
            duplicate.name = cleanName;
            duplicate.aliases = safeAliases(duplicate.aliases).join(', ');
            if (duplicate.defaultAvatar?.url && !duplicate.altAvatar?.url) {
                duplicate.altAvatar = deepClone(duplicate.defaultAvatar);
                duplicate.defaultAvatar = null;
            }
        }
        pruned++;
    }
    return pruned > 0;
}

function hydrateInlineAvatarSettings() {
    const extSettings = getActiveExtensionSettings();
    const existing = extSettings[ICA_MODULE_NAME];
    const backup = readIcaLocalBackup();
    const merged = deepMerge(deepMerge(ICA_DEFAULT_SETTINGS, isPlainObj(backup) ? backup : {}), isPlainObj(existing) ? existing : {});
    if (!isPlainObj(merged.characters)) merged.characters = {};
    if (!isPlainObj(merged.uploadedAssets)) merged.uploadedAssets = {};
    // Legacy default 22px is migrated only when the user has not explicitly
    // chosen a size. The marker is set the first time the control is changed.
    if (merged.avatarSizeUserSet !== true && Number(merged.avatarSize) === 22) {
        merged.avatarSize = ICA_DEFAULT_AVATAR_SIZE;
        if (!icaAvatarSizeMigrationLogged) {
            icaAvatarSizeMigrationLogged = true;
            console.info('[Whisper] Migrated ICA avatar size default from 22px to 36px.');
        }
    }
    merged.avatarSize = clampIcaAvatarSize(merged.avatarSize);
    if (typeof merged.avatarSizeUserSet !== 'boolean') merged.avatarSizeUserSet = false;
    pruneIcaSecondaryCharacterDuplicates(merged.characters);
    extSettings[ICA_MODULE_NAME] = merged;
    writeIcaLocalBackup(merged);
    return merged;
}
function getInlineAvatarSettings() {
    const extSettings = getActiveExtensionSettings();
    const settings = isPlainObj(extSettings[ICA_MODULE_NAME]) ? extSettings[ICA_MODULE_NAME] : hydrateInlineAvatarSettings();
    if (pruneIcaSecondaryCharacterDuplicates(settings.characters)) {
        extSettings[ICA_MODULE_NAME] = settings;
        writeIcaLocalBackup(settings);
        saveActiveSettings();
    }
    return settings;
}
function persistInlineAvatarSettings(showMsg = false) {
    const s = getInlineAvatarSettings();
    getActiveExtensionSettings()[ICA_MODULE_NAME] = s;
    writeIcaLocalBackup(s);
    saveActiveSettings();
    if (showMsg) setIcaStatus('Inline avatar settings saved.', false);
}
function setIcaStatus(msg, isError = false) {
    icaRuntime.statusMsg = String(msg || '');
    icaRuntime.statusIsError = Boolean(isError);
    if (typeof document === 'undefined') return;
    const box = document.getElementById('wkw-ica-status');
    const txt = document.getElementById('wkw-ica-status-text');
    if (box && txt) {
        txt.textContent = icaRuntime.statusMsg;
        box.classList.remove('nm-banner-success', 'nm-banner-error');
        box.classList.add(isError ? 'nm-banner-error' : 'nm-banner-success');
        box.style.display = icaRuntime.statusMsg ? 'flex' : 'none';
    }
}
function clearIcaStatus() {
    icaRuntime.statusMsg = '';
    icaRuntime.statusIsError = false;
    if (typeof document === 'undefined') return;
    const box = document.getElementById('wkw-ica-status');
    if (box) box.style.display = 'none';
}

function normalizeCharacterMatchKey(name) {
    return String(name || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim();
}
function generateDefaultTriggersForCharacter(name) {
    const clean = String(name || '').replace(/\s+/g, ' ').trim();
    if (!clean) return { full: '', first: '', last: '' };
    const tokens = clean.split(/\s+/).filter(Boolean);
    const full = clean;
    const first = (tokens.length >= 2 && tokens[0].length >= 2) ? tokens[0] : '';
    const lastCand = tokens.length >= 2 ? tokens[tokens.length - 1] : '';
    const last = (lastCand.length >= 2 && lastCand.toLowerCase() !== first.toLowerCase() && lastCand.toLowerCase() !== full.toLowerCase()) ? lastCand : '';
    return { full, first, last };
}
function parseCommaList(raw) {
    return String(raw || '').split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
}
function getEffectiveTriggersForChar(charEntry) {
    if (!charEntry || charEntry.matchMode === 'disabled') return [];
    const mode = charEntry.matchMode || 'default';
    const { full, first, last } = generateDefaultTriggersForCharacter(charEntry.name || '');
    const customAliases = parseCommaList(charEntry.aliases || '');
    const map = new Map();
    const addTrig = (text, source, priority) => {
        const clean = String(text || '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        const prev = map.get(key);
        if (!prev || priority > prev.priority) map.set(key, { text: clean, lowerText: key, source, priority });
    };
    if (mode === 'custom_only') {
        for (const a of customAliases) addTrig(a, 'custom', 4);
    } else {
        if (mode === 'include_last' && last) addTrig(last, 'last', 1);
        if (first) addTrig(first, 'first', 2);
        if (full) addTrig(full, 'full', 3);
        for (const a of customAliases) addTrig(a, 'custom', 4);
    }
    return [...map.values()];
}
function isWordCharAt(str, idx) {
    return Boolean(str && idx >= 0 && idx < str.length && ICA_WORD_CHAR_RE.test(str[idx]));
}
function buildCompiledAvatarMatchers(icaSettings, contextInfo = {}) {
    const charsObj = isPlainObj(icaSettings?.characters) ? icaSettings.characters : {};
    const toLowerSet = s => (s instanceof Set ? new Set([...s].map(x => String(x || '').toLowerCase())) : new Set());
    const activeSet = toLowerSet(contextInfo.activeCharNames);
    const sceneSet = toLowerSet(contextInfo.sceneCharNames);
    const displayFrequency = icaSettings?.displayFrequency || 'every';
    const byLowerTrigger = new Map();
    for (const [charId, entry] of Object.entries(charsObj)) {
        if (!entry || entry.matchMode === 'disabled' || (!entry.defaultAvatar?.url && !entry.altAvatar?.url)) continue;
        const normName = String(entry.name || '').trim().toLowerCase();
        const aliasesLower = parseCommaList(entry.aliases || '').map(a => a.toLowerCase());
        const isInActiveChat = activeSet.has(normName) || aliasesLower.some(a => activeSet.has(a));
        const isInScene = isInActiveChat || sceneSet.has(normName) || aliasesLower.some(a => sceneSet.has(a));
        if (displayFrequency === 'active_scene' && (sceneSet.size > 0 || activeSet.size > 0) && !isInScene) continue;
        for (const trig of getEffectiveTriggersForChar(entry)) {
            const list = byLowerTrigger.get(trig.lowerText) || [];
            list.push({ charId, charEntry: entry, ...trig, isInActiveChat });
            byLowerTrigger.set(trig.lowerText, list);
        }
    }
    const compiled = [];
    for (const candidates of byLowerTrigger.values()) {
        if (candidates.length === 1) { compiled.push(candidates[0]); continue; }
        const maxPrio = Math.max(...candidates.map(c => c.priority));
        let top = candidates.filter(c => c.priority === maxPrio);
        if (top.length > 1) {
            const activeTop = top.filter(c => c.isInActiveChat);
            if (activeTop.length >= 1) top = activeTop;
        }
        if (top.length === 1 || top[0].source === 'custom' || top[0].source === 'full') compiled.push(top[0]);
    }
    compiled.sort((a, b) => (b.text.length - a.text.length) || (b.priority - a.priority) || a.lowerText.localeCompare(b.lowerText));
    return compiled;
}
function findAvatarMatchesInText(text, compiledMatchers) {
    const raw = String(text || '');
    if (!raw || !Array.isArray(compiledMatchers) || !compiledMatchers.length) return [];
    const lower = raw.toLowerCase();
    const candidates = [];
    for (const matcher of compiledMatchers) {
        const needle = matcher.lowerText;
        if (!needle) continue;
        const nLen = needle.length;
        const startsWord = isWordCharAt(needle, 0);
        const endsWord = isWordCharAt(needle, nLen - 1);
        let from = 0;
        while (from <= lower.length - nLen) {
            const idx = lower.indexOf(needle, from);
            if (idx < 0) break;
            const end = idx + nLen;
            if ((!startsWord || !isWordCharAt(raw, idx - 1)) && (!endsWord || !isWordCharAt(raw, end))) {
                candidates.push({ start: idx, end, length: nLen, priority: matcher.priority || 0, matcher });
            }
            from = idx + 1;
        }
    }
    if (!candidates.length) return [];
    candidates.sort((a, b) => (b.length - a.length) || (b.priority - a.priority) || (a.start - b.start));
    const accepted = [];
    for (const cand of candidates) {
        if (!accepted.some(acc => !(cand.end <= acc.start || cand.start >= acc.end))) accepted.push(cand);
    }
    return accepted.sort((a, b) => a.start - b.start);
}
function getCharacterMoodStateText(charName) {
    try {
        const states = getActiveChatMetadata()?.[MODULE_NAME]?.tiers?.states;
        if (!Array.isArray(states) || !charName) return '';
        const target = String(charName).trim().toLowerCase();
        return states
            .filter(st => { const c = String(st?.character || '').trim().toLowerCase(); return c && (c === target || target.startsWith(c + ' ') || c.startsWith(target + ' ')); })
            .map(st => [st.mood, st.status, st.relationships, st.content].filter(Boolean).join(' '))
            .join(' ');
    } catch { return ''; }
}
function resolveAvatarForMatch(charEntry, matchContext = {}, icaSettings = {}) {
    const defaultUrl = charEntry?.defaultAvatar?.url || '';
    const altUrl = charEntry?.altAvatar?.url || '';
    const mode = charEntry?.action === 'switch_variant' ? 'auto' : (icaSettings?.variantMode || 'default');
    if (mode === 'alt') return altUrl || defaultUrl;
    if (mode === 'auto') {
        if (!altUrl) return defaultUrl;
        const keywords = [...parseCommaList(icaSettings?.intimacyKeywords || ''), ...parseCommaList(charEntry?.variantKeywords || '')];
        if (!keywords.length) return defaultUrl;
        const haystack = [matchContext.messageTextLower || '', matchContext.surroundingTextLower || ''].filter(Boolean).join('\n');
        return keywords.some(kw => textContainsTerm(haystack, kw)) ? altUrl : defaultUrl;
    }
    return defaultUrl || altUrl;
}

function uint8ToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return btoa(bin);
}
function base64ToUint8(b64) {
    const clean = String(b64 || '').replace(/[\r\n\s]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}
function computeBytesHash(bytes) {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 16777619); }
    return `${(h >>> 0).toString(16)}_${bytes.length}`;
}

function inflateRawBytes(src) {
    const out = [];
    let pos = 0, bitBuf = 0, bitCnt = 0;
    const ensureBits = n => { while (bitCnt < n) { if (pos >= src.length) throw new Error('Unexpected EOF in deflate stream'); bitBuf |= src[pos++] << bitCnt; bitCnt += 8; } };
    const readBits = n => { ensureBits(n); const v = bitBuf & ((1 << n) - 1); bitBuf >>>= n; bitCnt -= n; return v; };
    const buildTree = lengths => {
        const maxBits = lengths.reduce((m, v) => Math.max(m, v), 0);
        if (!maxBits) return null;
        const blCount = new Int32Array(maxBits + 1);
        for (const l of lengths) if (l > 0) blCount[l]++;
        const nextCode = new Int32Array(maxBits + 1);
        for (let bits = 1, code = 0; bits <= maxBits; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
        const map = new Map();
        for (let sym = 0; sym < lengths.length; sym++) if (lengths[sym] > 0) map.set((lengths[sym] << 16) | nextCode[lengths[sym]]++, sym);
        return { map, maxBits };
    };
    const decodeSym = tree => {
        if (!tree) throw new Error('Empty Huffman tree');
        for (let len = 1, code = 0; len <= tree.maxBits; len++) {
            code = (code << 1) | readBits(1);
            const sym = tree.map.get((len << 16) | code);
            if (sym !== undefined) return sym;
        }
        throw new Error('Invalid Huffman symbol');
    };
    const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    const fixedLitLengths = Array.from({ length: 288 }, (_, i) => (i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8));
    const fixedLitTree = buildTree(fixedLitLengths);
    const fixedDistTree = buildTree(new Array(32).fill(5));
    let bfinal = 0;
    do {
        bfinal = readBits(1);
        const btype = readBits(2);
        if (btype === 0) {
            bitBuf = 0; bitCnt = 0;
            if (pos + 4 > src.length) throw new Error('Truncated stored block');
            const len = src[pos] | (src[pos + 1] << 8), nlen = src[pos + 2] | (src[pos + 3] << 8);
            pos += 4;
            if ((len ^ 0xffff) !== nlen || pos + len > src.length) throw new Error('Corrupt stored block');
            for (let i = 0; i < len; i++) out.push(src[pos++]);
        } else if (btype === 1 || btype === 2) {
            let litTree = fixedLitTree, distTree = fixedDistTree;
            if (btype === 2) {
                const hlit = readBits(5) + 257, hdist = readBits(5) + 1, hclen = readBits(4) + 4;
                const clLens = new Array(19).fill(0);
                for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
                const clTree = buildTree(clLens);
                const allLens = [];
                while (allLens.length < hlit + hdist) {
                    const sym = decodeSym(clTree);
                    if (sym < 16) allLens.push(sym);
                    else {
                        const rep = sym === 16 ? 3 + readBits(2) : sym === 17 ? 3 + readBits(3) : 11 + readBits(7);
                        const val = sym === 16 ? (allLens[allLens.length - 1] ?? 0) : 0;
                        for (let i = 0; i < rep; i++) allLens.push(val);
                    }
                }
                litTree = buildTree(allLens.slice(0, hlit));
                distTree = buildTree(allLens.slice(hlit, hlit + hdist));
            }
            for (;;) {
                const sym = decodeSym(litTree);
                if (sym < 256) out.push(sym);
                else if (sym === 256) break;
                else {
                    const lIdx = sym - 257;
                    if (lIdx < 0 || lIdx >= LEN_BASE.length) throw new Error('Invalid length symbol');
                    const length = LEN_BASE[lIdx] + (LEN_EXTRA[lIdx] ? readBits(LEN_EXTRA[lIdx]) : 0);
                    const dSym = decodeSym(distTree);
                    if (dSym < 0 || dSym >= DIST_BASE.length) throw new Error('Invalid distance symbol');
                    const dist = DIST_BASE[dSym] + (DIST_EXTRA[dSym] ? readBits(DIST_EXTRA[dSym]) : 0);
                    if (dist <= 0 || dist > out.length) throw new Error('Invalid back-reference distance');
                    for (let i = 0; i < length; i++) out.push(out[out.length - dist]);
                }
            }
        } else {
            throw new Error('Reserved deflate block type');
        }
    } while (!bfinal);
    return new Uint8Array(out);
}

async function decompressRawDeflateBytes(compBytes) {
    if (typeof DecompressionStream === 'function') {
        try {
            const ds = new DecompressionStream('deflate-raw');
            const w = ds.writable.getWriter(); w.write(compBytes); w.close();
            return new Uint8Array(await new Response(ds.readable).arrayBuffer());
        } catch { /* fallback */ }
    }
    return inflateRawBytes(compBytes);
}

async function decompressZlibBytes(zlibBytes) {
    if (typeof DecompressionStream === 'function') {
        try {
            const ds = new DecompressionStream('deflate');
            const w = ds.writable.getWriter(); w.write(zlibBytes); w.close();
            return new Uint8Array(await new Response(ds.readable).arrayBuffer());
        } catch { /* fallback */ }
    }
    if (zlibBytes.length < 6) throw new Error('Truncated zlib stream');
    const headerLen = (zlibBytes[1] & 0x20) ? 6 : 2;
    return inflateRawBytes(zlibBytes.subarray(headerLen, zlibBytes.length - 4));
}

async function readZipArchiveEntries(arrayBuffer) {
    const JSZipCtor = globalThis.JSZip || (typeof window !== 'undefined' ? window.JSZip : null);
    if (JSZipCtor && typeof JSZipCtor.loadAsync === 'function') {
        const zip = await JSZipCtor.loadAsync(arrayBuffer);
        const entries = [];
        for (const [name, obj] of Object.entries(zip.files || {})) {
            if (obj && !obj.dir) entries.push({ name, data: await obj.async('uint8array') });
        }
        return entries;
    }
    const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    if (bytes.length < 22) throw new Error('File is too small to be a valid ZIP archive.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocdOffset = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
        if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
            if (i + 22 + view.getUint16(i + 20, true) === bytes.length) { eocdOffset = i; break; }
        }
    }
    if (eocdOffset < 0) throw new Error('Invalid ZIP archive: End of Central Directory not found.');
    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (totalEntries === 0xffff || cdOffset === 0xffffffff) throw new Error('Zip64 archives are not supported without JSZip.');
    const entries = [], utf8Dec = new TextDecoder('utf-8'), latinDec = new TextDecoder('latin1');
    let ptr = cdOffset;
    for (let idx = 0; idx < totalEntries; idx++) {
        if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014b50) break;
        const flags = view.getUint16(ptr + 8, true), method = view.getUint16(ptr + 10, true);
        const compSize = view.getUint32(ptr + 20, true), nameLen = view.getUint16(ptr + 28, true);
        const extraLen = view.getUint16(ptr + 30, true), commentLen = view.getUint16(ptr + 32, true);
        const localOff = view.getUint32(ptr + 42, true);
        if (ptr + 46 + nameLen > bytes.length) break;
        const name = (flags & 0x0800 ? utf8Dec : latinDec).decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
        ptr += 46 + nameLen + extraLen + commentLen;
        if (name.endsWith('/') || localOff + 30 > bytes.length || view.getUint32(localOff, true) !== 0x04034b50) continue;
        const dataStart = localOff + 30 + view.getUint16(localOff + 26, true) + view.getUint16(localOff + 28, true);
        if (dataStart + compSize > bytes.length) continue;
        const compBytes = bytes.subarray(dataStart, dataStart + compSize);
        let data;
        if (method === 0) data = new Uint8Array(compBytes);
        else if (method === 8) data = await decompressRawDeflateBytes(compBytes);
        else { /* skip unsupported */ continue; }
        entries.push({ name, data });
    }
    return entries;
}

function parseZipAssetFilename(filePath) {
    const rawPath = String(filePath || '').trim();
    const base = rawPath.split(/[/\\]/).pop() || '';
    const invalid = { validImage: false, rawPath, filename: base, ext: '', variant: 'default', variantTag: '', isNumberedDuplicate: false, duplicateIndex: null, normalizedName: '', displayName: '' };
    if (!base || base.startsWith('.') || /(^|[/\\])__MACOSX([/\\]|$)/i.test(rawPath) || base.startsWith('._')) return invalid;
    const extMatch = base.match(/\.([a-z0-9]+)$/i);
    if (!extMatch) return invalid;
    const ext = extMatch[1].toLowerCase();
    if (!ICA_SUPPORTED_IMAGE_EXTS.has(ext)) return { ...invalid, ext };
    let stem = base.slice(0, -(ext.length + 1)).trim();
    if (!stem) return { ...invalid, ext };
    let isNumberedDuplicate = false, duplicateIndex = null;
    const dupMatch = stem.match(/^(.*?)(?:[_\-\s]+0*([2-9]\d*)|\s*\(0*([2-9]\d*)\))$/);
    if (dupMatch && dupMatch[1]?.trim()) {
        isNumberedDuplicate = true;
        duplicateIndex = Number(dupMatch[2] || dupMatch[3]);
        stem = dupMatch[1].trim();
    }
    let variant = 'default', variantTag = '';
    const tagAlt = ICA_VARIANT_TAGS.join('|');
    const pm = stem.match(new RegExp(`^(${tagAlt})[_\\-\\s]+(.+)$`, 'i'));
    const sm = !pm ? stem.match(new RegExp(`^(.+?)[_\\-\\s]+(${tagAlt})$`, 'i')) : null;
    if (pm) { variant = 'alt'; variantTag = pm[1].toLowerCase(); stem = pm[2].trim(); }
    else if (sm) { variant = 'alt'; variantTag = sm[2].toLowerCase(); stem = sm[1].trim(); }
    const spaced = stem.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const normalizedName = normalizeCharacterMatchKey(spaced);
    const displayName = spaced.split(/\s+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    return { validImage: Boolean(normalizedName), rawPath, filename: base, ext, variant, variantTag, isNumberedDuplicate, duplicateIndex, normalizedName, displayName };
}
function isNonCharacterZipAssetPath(filePath) {
    const rawPath = String(filePath || '').replace(/\\/g, '/');
    const base = rawPath.split('/').pop() || '';
    if (/^neutral\./i.test(base)) return true;
    if (/^cover_/i.test(base)) return true;
    if (/(^|\/)lore\//i.test(rawPath)) return true;
    if (/^lore_/i.test(base)) return true;
    return false;
}
function isAutoCreatableCharacterPortrait(parsed) {
    if (!parsed || !parsed.validImage || parsed.isNumberedDuplicate) return false;
    const norm = parsed.normalizedName || '';
    if (norm.length < 2 || norm.length > 80) return false;
    if (!/\p{L}/u.test(norm)) return false;
    if (/^\d+$/.test(norm.replace(/\s+/g, ''))) return false;
    return true;
}
function mapZipAssetToCharacter(parsed, candidates = []) {
    if (!parsed || !parsed.validImage) return { matched: false, reason: 'invalid-image', characterName: null, charId: null, variant: 'default' };
    if (parsed.isNumberedDuplicate) return { matched: false, reason: 'numbered-duplicate', characterName: null, charId: null, variant: parsed.variant };
    const normTarget = parsed.normalizedName;
    const prepared = [];
    for (const c of candidates) {
        const name = typeof c === 'string' ? c : c?.name;
        const id = typeof c === 'string' ? c : (c?.id || c?.name);
        if (!name) continue;
        const normFull = normalizeCharacterMatchKey(name);
        const tokens = normFull.split(/\s+/).filter(Boolean);
        const firstToken = tokens.length >= 2 && tokens[0].length >= 3 ? tokens[0] : '';
        const aliases = typeof c === 'object' && c?.aliases ? parseCommaList(c.aliases).map(a => normalizeCharacterMatchKey(a)).filter(Boolean) : [];
        prepared.push({ id, name, normFull, firstToken, aliases });
    }
    const exact = prepared.filter(c => c.normFull === normTarget);
    if (exact.length === 1) return { matched: true, reason: 'exact-full', characterName: exact[0].name, charId: exact[0].id, variant: parsed.variant };
    if (exact.length > 1) return { matched: false, reason: 'ambiguous-full', characterName: null, charId: null, variant: parsed.variant };
    const aliasM = prepared.filter(c => c.aliases.includes(normTarget));
    if (aliasM.length === 1) return { matched: true, reason: 'alias', characterName: aliasM[0].name, charId: aliasM[0].id, variant: parsed.variant };
    if (aliasM.length > 1) return { matched: false, reason: 'ambiguous-alias', characterName: null, charId: null, variant: parsed.variant };
    if (!normTarget.includes(' ') && normTarget.length >= 3) {
        const firstM = prepared.filter(c => c.firstToken === normTarget);
        if (firstM.length === 1) return { matched: true, reason: 'unique-first', characterName: firstM[0].name, charId: firstM[0].id, variant: parsed.variant };
        if (firstM.length > 1) return { matched: false, reason: 'ambiguous-first', characterName: null, charId: null, variant: parsed.variant };
    }
    return { matched: false, reason: 'unmatched', characterName: null, charId: null, variant: parsed.variant };
}

async function parsePngMetadataChunks(arrayBuffer) {
    const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    const sig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) throw new Error('Invalid PNG signature.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const latinDec = new TextDecoder('latin1'), utf8Dec = new TextDecoder('utf-8');
    const chunks = [];
    let offset = 8;
    while (offset + 12 <= bytes.length) {
        const len = view.getUint32(offset, false);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const dStart = offset + 8, dEnd = dStart + len;
        if (dEnd + 4 > bytes.length) break;
        const data = bytes.subarray(dStart, dEnd);
        if (type === 'tEXt') {
            const nul = data.indexOf(0);
            if (nul >= 0) chunks.push({ type, keyword: latinDec.decode(data.subarray(0, nul)), text: latinDec.decode(data.subarray(nul + 1)) });
        } else if (type === 'zTXt') {
            const nul = data.indexOf(0);
            if (nul >= 0 && nul + 2 <= data.length && data[nul + 1] === 0) {
                try { chunks.push({ type, keyword: latinDec.decode(data.subarray(0, nul)), text: latinDec.decode(await decompressZlibBytes(data.subarray(nul + 2))) }); } catch { /* skip corrupt */ }
            }
        } else if (type === 'iTXt') {
            const nul1 = data.indexOf(0);
            if (nul1 >= 0 && nul1 + 3 <= data.length) {
                const keyword = utf8Dec.decode(data.subarray(0, nul1)), compFlag = data[nul1 + 1], compMethod = data[nul1 + 2];
                const nul2 = data.indexOf(0, nul1 + 3), nul3 = nul2 >= 0 ? data.indexOf(0, nul2 + 1) : -1;
                if (nul3 >= 0) {
                    try {
                        const rawB = data.subarray(nul3 + 1);
                        const decB = (compFlag === 1 && compMethod === 0) ? await decompressZlibBytes(rawB) : rawB;
                        chunks.push({ type, keyword, text: utf8Dec.decode(decB) });
                    } catch { /* skip corrupt */ }
                }
            }
        }
        offset = dEnd + 4;
        if (type === 'IEND') break;
    }
    return chunks;
}

function decodeCardMetadataJson(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return null;
    try {
        const obj = trimmed.startsWith('{') ? JSON.parse(trimmed) : JSON.parse(new TextDecoder('utf-8').decode(base64ToUint8(trimmed)));
        return isPlainObj(obj) ? obj : null;
    } catch { return null; }
}

async function extractCardInfoFromPngBytes(arrayBuffer, fallbackName = '') {
    const chunks = await parsePngMetadataChunks(arrayBuffer);
    let charaCard = null, ccv3Card = null;
    const foundKeywords = [];
    for (const ch of chunks) {
        const kw = String(ch.keyword || '').trim().toLowerCase();
        if (kw === 'ccv3') { foundKeywords.push('ccv3'); const p = decodeCardMetadataJson(ch.text); if (p) ccv3Card = p; }
        else if (kw === 'chara') { foundKeywords.push('chara'); const p = decodeCardMetadataJson(ch.text); if (p) charaCard = p; }
    }
    const card = ccv3Card || charaCard;
    const cardData = (card && isPlainObj(card.data)) ? card.data : (card || {});
    const characterName = String(cardData.name || card?.name || fallbackName || '').trim();
    const embeddedImages = [], unsupportedRefs = [];
    for (const asset of (Array.isArray(cardData.assets) ? cardData.assets : [])) {
        if (!isPlainObj(asset) || typeof asset.uri !== 'string') continue;
        const uri = asset.uri.trim(), assetName = String(asset.name || asset.type || 'asset').trim(), assetType = String(asset.type || '').trim().toLowerCase();
        const suggestedSlot = ICA_VARIANT_TAGS.some(tag => assetName.toLowerCase().includes(tag) || assetType.includes(tag)) ? 'alt' : 'default';
        const dataM = uri.match(/^data:image\/(png|webp|jpeg|jpg);base64,(.+)$/i);
        if (dataM) {
            try {
                const ext = dataM[1].toLowerCase() === 'jpeg' ? 'jpg' : dataM[1].toLowerCase();
                embeddedImages.push({ source: 'ccv3-data-uri', name: assetName, type: assetType || 'asset', ext, bytes: base64ToUint8(dataM[2]), suggestedSlot });
            } catch { unsupportedRefs.push({ name: assetName, uri: 'invalid data URI' }); }
        } else if (/^(https?:\/\/|\/)/i.test(uri)) {
            embeddedImages.push({ source: 'url-ref', name: assetName, type: assetType || 'asset', ext: String(asset.ext || 'png').toLowerCase(), url: uri, suggestedSlot });
        } else if (/^(embeded|ccres):\/\//i.test(uri)) {
            unsupportedRefs.push({ name: assetName, uri });
        }
    }
    return { foundKeywords: [...new Set(foundKeywords)], hasValidCardJson: Boolean(card), characterName, embeddedImages, unsupportedRefs };
}

async function tryMakeCompactInlineFallback(bytes, ext) {
    const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
    if (bytes.length <= 46000) {
        const direct = `data:${mime};base64,${uint8ToBase64(bytes)}`;
        if (direct.length <= ICA_MAX_INLINE_DATA_URL_LEN) return direct;
    }
    if (typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof createImageBitmap === 'function') {
        try {
            const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
            const scale = Math.min(1, 96 / Math.max(bitmap.width || 1, bitmap.height || 1));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(16, Math.round((bitmap.width || 96) * scale));
            canvas.height = Math.max(16, Math.round((bitmap.height || 96) * scale));
            const ctx2d = canvas.getContext('2d');
            if (ctx2d) {
                ctx2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                if (typeof bitmap.close === 'function') bitmap.close();
                for (const u of [canvas.toDataURL('image/webp', 0.8), canvas.toDataURL('image/png')]) {
                    if (u.startsWith('data:image/') && u.length <= ICA_MAX_INLINE_DATA_URL_LEN) return u;
                }
            } else if (typeof bitmap.close === 'function') bitmap.close();
        } catch { /* fallback failed */ }
    }
    return null;
}

async function uploadPersistentImage(bytes, ext, filenameStem, charName = 'nexus_memory_avatars') {
    const cleanExt = ext === 'jpeg' ? 'jpg' : (ICA_SUPPORTED_IMAGE_EXTS.has(ext) ? ext : 'png');
    const hash = computeBytesHash(bytes);
    const ica = getInlineAvatarSettings();
    if (!isPlainObj(ica.uploadedAssets)) ica.uploadedAssets = {};
    const existing = ica.uploadedAssets[hash];
    if (existing?.url && (existing.storageType === 'server' || existing.storageType === 'data-url-fallback')) {
        return { ok: true, url: existing.url, storageType: existing.storageType, deduplicated: true, hash, filename: existing.filename || `${filenameStem}.${cleanExt}` };
    }
    const safeFolder = sanitizeWorldInfoName(charName || 'nexus_memory_avatars') || 'nexus_memory_avatars';
    const safeStem = sanitizeWorldInfoName(filenameStem || `avatar_${Date.now()}`) || `avatar_${Date.now()}`;
    try {
        const res = await fetch('/api/images/upload', {
            method: 'POST',
            headers: getStHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ image: uint8ToBase64(bytes), format: cleanExt, ch_name: safeFolder, filename: `${safeStem}_${hash.slice(0, 6)}` }),
        });
        if (!res.ok) throw new Error(`/api/images/upload HTTP ${res.status}`);
        const json = await res.json().catch(() => ({}));
        let path = typeof json?.path === 'string' ? json.path.trim() : '';
        if (!path) throw new Error('/api/images/upload returned no persistent path.');
        if (!path.startsWith('/') && !/^https?:\/\//i.test(path)) path = `/${path}`;
        ica.uploadedAssets[hash] = { hash, url: path, storageType: 'server', format: cleanExt, filename: `${safeStem}.${cleanExt}`, size: bytes.length, createdAt: Date.now() };
        persistInlineAvatarSettings(false);
        return { ok: true, url: path, storageType: 'server', deduplicated: false, hash, filename: `${safeStem}.${cleanExt}` };
    } catch (uploadErr) {
        const fallbackUrl = await tryMakeCompactInlineFallback(bytes, cleanExt);
        if (fallbackUrl) {
            ica.uploadedAssets[hash] = { hash, url: fallbackUrl, storageType: 'data-url-fallback', format: cleanExt, filename: `${safeStem}.${cleanExt}`, size: fallbackUrl.length, createdAt: Date.now() };
            persistInlineAvatarSettings(false);
            return { ok: true, url: fallbackUrl, storageType: 'data-url-fallback', warning: `${uploadErr?.message || uploadErr}; saved compact inline fallback.`, deduplicated: false, hash, filename: `${safeStem}.${cleanExt}` };
        }
        return { ok: false, error: `Upload failed (${uploadErr?.message || uploadErr}) and image is too large for reliable inline fallback.` };
    }
}

function findIcaCharByName(name) {
    const ica = getInlineAvatarSettings();
    const norm = normalizeCharacterMatchKey(name);
    if (!norm) return null;
    for (const [id, entry] of Object.entries(ica.characters || {})) {
        if (normalizeCharacterMatchKey(entry?.name) === norm) return [id, entry];
    }
    return null;
}
function upsertIcaCharacter(name, initial = {}) {
    const cleanName = String(name || '').replace(/\s+/g, ' ').trim();
    if (!cleanName) return null;
    const ica = getInlineAvatarSettings();
    if (!isPlainObj(ica.characters)) ica.characters = {};
    const found = findIcaCharByName(cleanName);
    if (found) return { id: found[0], entry: found[1], created: false };
    const id = uid('ica_char');
    const entry = {
        id, name: cleanName, aliases: initial.aliases || '', matchMode: initial.matchMode || 'default',
        action: initial.action || 'badge', variantKeywords: initial.variantKeywords || '',
        defaultAvatar: initial.defaultAvatar || null, altAvatar: initial.altAvatar || null,
        manualDefault: Boolean(initial.manualDefault), manualAlt: Boolean(initial.manualAlt), updatedAt: Date.now(),
    };
    ica.characters[id] = entry;
    return { id, entry, created: true };
}
function getAllKnownCharacterCandidates() {
    const ica = getInlineAvatarSettings(), map = new Map(), ctx = getActiveContext();
    for (const [id, e] of Object.entries(ica.characters || {})) if (e?.name) map.set(normalizeCharacterMatchKey(e.name), { id, name: e.name, aliases: e.aliases || '' });
    const addName = raw => { const c = String(raw || '').trim(); const k = normalizeCharacterMatchKey(c); if (k && !map.has(k)) map.set(k, { id: null, name: c, aliases: '' }); };
    if (ctx.name2) addName(ctx.name2);
    const grp = getActiveGroup(ctx);
    if (grp && Array.isArray(grp.members)) {
        for (const m of grp.members) {
            if (typeof m === 'string') {
                const c = Array.isArray(ctx.characters) ? ctx.characters.find(ch => ch.avatar === m || ch.name === m) : null;
                addName(c?.name || m.replace(/\.(png|webp|jpe?g)$/i, ''));
            } else if (m?.name) addName(m.name);
        }
    }
    if (Array.isArray(ctx.characters)) for (const ch of ctx.characters) if (ch?.name) addName(ch.name);
    return [...map.values()];
}
function syncCharactersFromCurrentChat() {
    const ctx = getActiveContext(), names = [];
    let changed = false;
    if (ctx.name2 && !getActiveGroup(ctx)) names.push(ctx.name2);
    const grp = getActiveGroup(ctx);
    if (grp && Array.isArray(grp.members)) {
        for (const m of grp.members) {
            if (typeof m === 'string') {
                const c = Array.isArray(ctx.characters) ? ctx.characters.find(ch => ch.avatar === m || ch.name === m) : null;
                names.push(c?.name || m.replace(/\.(png|webp|jpe?g)$/i, ''));
            } else if (m?.name) names.push(m.name);
        }
    }
    for (const n of names) if (upsertIcaCharacter(n)?.created) changed = true;
    if (changed) persistInlineAvatarSettings(false);
    return names;
}

function registerTempObjectUrl(blob) {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return '';
    const url = URL.createObjectURL(blob);
    icaRuntime.objectUrls.add(url);
    return url;
}
function revokeAllIcaObjectUrls() {
    for (const url of icaRuntime.objectUrls) { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }
    icaRuntime.objectUrls.clear();
}
function revokeIcaObjectUrl(url) {
    if (!url || !icaRuntime.objectUrls.has(url)) return;
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    icaRuntime.objectUrls.delete(url);
}
function removePendingZipAsset(zipId) {
    const item = icaRuntime.pendingZipAssets.find(x => x.id === zipId);
    icaRuntime.pendingZipAssets = icaRuntime.pendingZipAssets.filter(x => x.id !== zipId);
    if (item) revokeIcaObjectUrl(item.previewUrl);
}
function clearPendingZipTray() {
    icaRuntime.pendingZipAssets = [];
    revokeAllIcaObjectUrls();
    renderIcaZipTrayUI();
}
function addPendingZipAsset(item) {
    let previewUrl = item.url || '';
    if (item.bytes && typeof Blob !== 'undefined') {
        previewUrl = registerTempObjectUrl(new Blob([item.bytes], { type: item.ext === 'jpg' ? 'image/jpeg' : `image/${item.ext || 'png'}` }));
    }
    icaRuntime.pendingZipAssets.push({ id: uid('ica_zip'), ...item, previewUrl });
}

async function assignImageToCharacterSlot(charId, slot, assetPayload, { manual = true, confirmOverwrite = true } = {}) {
    const ica = getInlineAvatarSettings(), charEntry = ica.characters?.[charId];
    if (!charEntry) throw new Error('Target character entry not found.');
    const targetKey = slot === 'alt' ? 'altAvatar' : 'defaultAvatar', manualKey = slot === 'alt' ? 'manualAlt' : 'manualDefault';
    if (charEntry[targetKey]?.url && confirmOverwrite) {
        const ok = typeof globalThis.confirm === 'function' ? globalThis.confirm(`Overwrite existing ${slot === 'alt' ? 'Intimacy/Alt' : 'Default'} avatar for "${charEntry.name}"?`) : true;
        if (!ok) return { assigned: false, cancelled: true };
    }
    charEntry[targetKey] = { url: assetPayload.url, storageType: assetPayload.storageType || 'server', filename: assetPayload.filename || '', hash: assetPayload.hash || '', updatedAt: Date.now() };
    if (manual) charEntry[manualKey] = true;
    charEntry.updatedAt = Date.now();
    persistInlineAvatarSettings(false);
    invalidateIcaMatcherCache();
    renderInlineAvatarManagerUI();
    if (ica.enabled) reprocessAllRenderedMessages({ force: true });
    return { assigned: true, cancelled: false };
}

async function processExtractedPngCard(arrayBuffer, { charHintName = '', cardAvatarUrl = '', auto = false, localFileName = '' } = {}) {
    const info = await extractCardInfoFromPngBytes(arrayBuffer, charHintName);
    const targetName = info.characterName || charHintName;
    if (!targetName) { setIcaStatus('PNG parsed, but could not determine character name.', true); return { ok: false }; }
    const { id: charId, entry: charEntry } = upsertIcaCharacter(targetName);
    let extractedCount = 0, skippedExisting = 0, portraitMapped = false;
    for (const img of info.embeddedImages) {
        const slot = img.suggestedSlot || 'default', slotKey = slot === 'alt' ? 'altAvatar' : 'defaultAvatar';
        const uploaded = img.bytes
            ? await uploadPersistentImage(img.bytes, img.ext, `${targetName}_${img.name}`, targetName)
            : (img.url ? { ok: true, url: img.url, storageType: 'external-ref', filename: img.name } : null);
        if (!uploaded?.ok) continue;
        if (charEntry[slotKey]?.url) {
            if (auto) { skippedExisting++; continue; }
            const res = await assignImageToCharacterSlot(charId, slot, uploaded, { manual: false, confirmOverwrite: true });
            if (res.assigned) extractedCount++; else skippedExisting++;
        } else {
            await assignImageToCharacterSlot(charId, slot, uploaded, { manual: false, confirmOverwrite: false });
            extractedCount++;
        }
    }
    if (cardAvatarUrl) {
        const payload = { url: cardAvatarUrl, storageType: 'character-card', filename: localFileName || targetName };
        if (!charEntry.defaultAvatar?.url) {
            await assignImageToCharacterSlot(charId, 'default', payload, { manual: false, confirmOverwrite: false });
            portraitMapped = true;
        } else if (!auto) {
            const res = await assignImageToCharacterSlot(charId, 'default', payload, { manual: false, confirmOverwrite: true });
            if (res.assigned) portraitMapped = true; else skippedExisting++;
        }
    } else if (!charEntry.defaultAvatar?.url && !auto) {
        const up = await uploadPersistentImage(new Uint8Array(arrayBuffer), 'png', `${targetName}_card`, targetName);
        if (up.ok) { await assignImageToCharacterSlot(charId, 'default', up, { manual: false, confirmOverwrite: false }); portraitMapped = true; }
    }
    persistInlineAvatarSettings(false);
    renderInlineAvatarManagerUI();
    renderIcaZipTrayUI();
    const metaDesc = info.foundKeywords.length ? `chunks: ${info.foundKeywords.join(', ')}` : 'no chara/ccv3 text chunks';
    const unsupNote = info.unsupportedRefs.length ? ` (${info.unsupportedRefs.length} unresolvable internal URI ref(s) skipped)` : '';
    const msg = `PNG scan for "${targetName}" (${metaDesc}): ${extractedCount} embedded asset(s) mapped${portraitMapped ? ', card portrait mapped' : ''}${skippedExisting ? `, ${skippedExisting} existing kept` : ''}${unsupNote}.`;
    if (!auto || extractedCount > 0 || portraitMapped) setIcaStatus(msg, false);
    return { ok: true, extractedCount, portraitMapped, skippedExisting, unsupportedCount: info.unsupportedRefs.length };
}

async function scanActivePngCard({ auto = false } = {}) {
    const ctx = getActiveContext(), activeGroup = getActiveGroup(ctx);
    let charObj = null;
    if (!activeGroup) {
        if (ctx.characterId !== undefined && Array.isArray(ctx.characters) && ctx.characters[ctx.characterId]) charObj = ctx.characters[ctx.characterId];
        else if (ctx.name2 && Array.isArray(ctx.characters)) charObj = ctx.characters.find(c => c?.name === ctx.name2);
    } else if (Array.isArray(activeGroup.members) && activeGroup.members.length && Array.isArray(ctx.characters)) {
        const firstM = activeGroup.members[0], mKey = typeof firstM === 'string' ? firstM : firstM?.avatar || firstM?.name;
        charObj = ctx.characters.find(c => c?.avatar === mKey || c?.name === mKey);
    }
    if (!charObj?.avatar) {
        if (!auto) setIcaStatus('Active character card file is not exposed by SillyTavern for this chat. Use "Inspect Local PNG Card" or "Import .zip Asset Pack".', true);
        return { ok: false, reason: 'no-active-avatar' };
    }
    if (!/\.png$/i.test(charObj.avatar)) {
        if (!auto) setIcaStatus(`Active character avatar "${charObj.avatar}" is not a PNG file, so PNG tEXt/iTXt chunks cannot be read. Use "Inspect Local PNG Card" or import a ZIP pack.`, true);
        return { ok: false, reason: 'not-png' };
    }
    const cardUrl = `/characters/${encodeURIComponent(charObj.avatar)}`;
    try {
        const res = await fetch(cardUrl, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${cardUrl}`);
        const buf = await res.arrayBuffer(), b = new Uint8Array(buf);
        if (b.length < 8 || b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4E || b[3] !== 0x47) throw new Error('Server did not return raw PNG bytes.');
        return await processExtractedPngCard(buf, { charHintName: charObj.name || ctx.name2 || '', cardAvatarUrl: cardUrl, auto });
    } catch (err) {
        if (!auto) setIcaStatus(`Could not read original PNG bytes from SillyTavern (${err?.message || err}). Use "Inspect Local PNG Card" to select the PNG file directly from disk.`, true);
        return { ok: false, reason: err?.message || 'fetch-failed' };
    }
}

async function inspectLocalPngFile(file) {
    if (!file) return;
    try {
        setIcaStatus(`Inspecting PNG "${file.name}"...`, false);
        const buf = await file.arrayBuffer();
        await processExtractedPngCard(buf, { charHintName: file.name.replace(/\.png$/i, '').replace(/[_-]+/g, ' ').trim(), auto: false, localFileName: file.name });
    } catch (err) {
        setIcaStatus(`PNG inspection failed: ${err?.message || err}`, true);
    }
}

function parseIcaPackageManifestAssets(entries) {
    const normalizePath = value => {
        const raw = String(value || '').replace(/\\/g, '/').trim();
        if (!raw || raw.startsWith('/') || /^[a-z]:/i.test(raw)) return '';
        const parts = raw.split('/').filter(part => part && part !== '.');
        if (parts.some(part => part === '..')) return '';
        return parts.join('/').toLowerCase();
    };
    const byPath = new Map();
    for (const entry of entries || []) {
        const key = normalizePath(entry?.name);
        if (key && entry?.data instanceof Uint8Array) byPath.set(key, entry);
    }
    const manifestEntry = byPath.get('ica/manifest.json');
    if (!manifestEntry) return null;
    let manifest;
    try {
        manifest = JSON.parse(new TextDecoder('utf-8').decode(manifestEntry.data));
    } catch {
        throw new Error('ICA package manifest is not valid JSON.');
    }
    if (manifest?.format !== 'nexus-memory-ica-package' || Number(manifest.formatVersion) !== 2 || !Array.isArray(manifest.assets)) {
        throw new Error('Unsupported ICA package manifest. Expected Scenario Importer ICA package format v2.');
    }
    const records = [];
    let skipped = 0;
    for (const asset of manifest.assets) {
        const type = String(asset?.assetType || '').toLowerCase();
        if (type !== 'character_avatar' && type !== 'intimacy_portrait') { skipped++; continue; }
        const key = normalizePath(asset?.path);
        const entry = key ? byPath.get(key) : null;
        if (!entry) { skipped++; continue; }
        const filename = String(entry.name).replace(/\\/g, '/').split('/').pop() || '';
        const ext = (filename.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
        if (!ICA_SUPPORTED_IMAGE_EXTS.has(ext)) { skipped++; continue; }
        let characterName = String(asset.characterName || '').trim();
        if (!characterName) {
            characterName = String(asset.label || '').trim();
            const category = String(asset.category || '').trim();
            const categoryPrefix = category ? '[' + category + ']' : '';
            if (categoryPrefix && characterName.toLowerCase().startsWith(categoryPrefix.toLowerCase())) {
                characterName = characterName.slice(categoryPrefix.length).trim();
            }
            characterName = characterName.replace(/^(?:intimacy|intimate|alternate|alt)[ _:-]+/i, '').trim();
        }
        if (!characterName) { skipped++; continue; }
        records.push({
            rawPath: entry.name, filename, ext, bytes: entry.data,
            validImage: true, normalizedName: normalizeCharacterMatchKey(characterName),
            displayName: characterName, variant: type === 'intimacy_portrait' ? 'alt' : 'default',
            variantTag: type === 'intimacy_portrait' ? 'intimacy' : '',
            isNumberedDuplicate: false, duplicateIndex: null,
            suggestedName: characterName, manifestAssetId: String(asset.id || ''),
        });
    }
    return { records, skipped, manifest };
}

async function importZipAssetPack(file) {
    if (!file) return;
    try {
        setIcaStatus(`Reading ZIP "${file.name}"...`, false);
        clearPendingZipTray();
        const entries = await readZipArchiveEntries(await file.arrayBuffer());
        const candidates = getAllKnownCharacterCandidates();
        const packageAssets = parseIcaPackageManifestAssets(entries);
        const parsedAll = entries.map(e => ({ ...parseZipAssetFilename(e.name), bytes: e.data }));
        const skippedNonCharacter = parsedAll.filter(p => isNonCharacterZipAssetPath(p.rawPath)).length;
        const parsedEntries = packageAssets
            ? packageAssets.records
            : parsedAll.filter(p => p.validImage && !isNonCharacterZipAssetPath(p.rawPath));
        if (!parsedEntries.length) {
            const skipNote = packageAssets ? ` (${packageAssets.skipped} package asset(s) skipped)` : (skippedNonCharacter ? ` (${skippedNonCharacter} non-character file(s) skipped)` : '');
            setIcaStatus(`ZIP "${file.name}" contained no supported character images (.webp, .png, .jpg, .jpeg)${skipNote}.`, true);
            return;
        }
        parsedEntries.sort((a, b) => Number(a.isNumberedDuplicate) - Number(b.isNumberedDuplicate));
        let autoMapped = 0, autoCreated = 0, ignoredDuplicates = 0, conflicts = 0, unassigned = 0, uploadErrors = 0;
        for (const item of parsedEntries) {
            if (item.isNumberedDuplicate) {
                ignoredDuplicates++;
                addPendingZipAsset({ filename: item.filename, ext: item.ext, bytes: item.bytes, variant: item.variant, suggestedName: item.displayName, reason: `Ignored numbered duplicate (_${item.duplicateIndex})` });
                continue;
            }
            let mapping = packageAssets
                ? { matched: true, reason: 'manifest', characterName: item.suggestedName, variant: item.variant }
                : mapZipAssetToCharacter(item, candidates);
            if (!mapping.matched && mapping.reason === 'unmatched' && isAutoCreatableCharacterPortrait(item)) {
                const created = upsertIcaCharacter(item.displayName);
                if (created) {
                    if (created.created) {
                        autoCreated++;
                        candidates.push({ id: created.id, name: created.entry.name, aliases: created.entry.aliases || '' });
                    }
                    mapping = { matched: true, reason: 'auto-created', characterName: created.entry.name, charId: created.id, variant: item.variant };
                }
            }
            if (!mapping.matched) {
                unassigned++;
                addPendingZipAsset({ filename: item.filename, ext: item.ext, bytes: item.bytes, variant: item.variant, suggestedName: item.displayName, reason: mapping.reason.startsWith('ambiguous') ? 'Ambiguous character match' : 'Unmapped filename' });
                continue;
            }
            const { id: charId, entry: charEntry } = upsertIcaCharacter(mapping.characterName);
            const slotKey = mapping.variant === 'alt' ? 'altAvatar' : 'defaultAvatar';
            if (charEntry[slotKey]?.url) {
                conflicts++;
                addPendingZipAsset({ filename: item.filename, ext: item.ext, bytes: item.bytes, variant: mapping.variant, suggestedCharId: charId, suggestedName: mapping.characterName, reason: `Existing ${mapping.variant === 'alt' ? 'Alt' : 'Default'} avatar preserved` });
                continue;
            }
            const up = await uploadPersistentImage(item.bytes, item.ext, item.filename.replace(/\.[^.]+$/, ''), mapping.characterName);
            if (!up.ok) {
                uploadErrors++;
                addPendingZipAsset({ filename: item.filename, ext: item.ext, bytes: item.bytes, variant: mapping.variant, suggestedCharId: charId, suggestedName: mapping.characterName, reason: up.error || 'Upload failed' });
                continue;
            }
            await assignImageToCharacterSlot(charId, mapping.variant, up, { manual: false, confirmOverwrite: false });
            autoMapped++;
        }
        persistInlineAvatarSettings(false);
        invalidateIcaMatcherCache();
        renderInlineAvatarManagerUI();
        renderIcaZipTrayUI();
        if (getInlineAvatarSettings().enabled) reprocessAllRenderedMessages({ force: true });
        const skippedNote = packageAssets ? `, ${packageAssets.skipped} non-character/invalid package asset(s) skipped` : (skippedNonCharacter ? `, ${skippedNonCharacter} non-character file(s) skipped` : '');
        setIcaStatus(`ZIP "${file.name}"${packageAssets ? ' (Scenario Importer v2 ICA package)' : ''}: ${autoMapped} auto-mapped${autoCreated ? ` (${autoCreated} new character(s) created)` : ''}, ${ignoredDuplicates} numbered duplicate(s) ignored (available below), ${unassigned} unassigned, ${conflicts} existing preserved${skippedNote}${uploadErrors ? `, ${uploadErrors} upload error(s)` : ''}.`, uploadErrors > 0 && autoMapped === 0);
    } catch (err) {
        setIcaStatus(`ZIP import failed: ${err?.message || err}`, true);
    }
}

function unwrapIcaDecorations(container) {
    if (!container) return;
    const wraps = container.querySelectorAll('.wkw-ica-wrap');
    if (wraps.length) {
        wraps.forEach(wrap => {
            const nameEl = wrap.querySelector('.wkw-ica-name');
            wrap.replaceWith(document.createTextNode((nameEl ? nameEl.textContent : wrap.textContent) || ''));
        });
        if (typeof container.normalize === 'function') container.normalize();
    }
    container.querySelectorAll('.wkw-ica-avatar').forEach(img => img.remove());
    if (container.dataset) delete container.dataset.wkwIcaSig;
}
function clearAllIcaDecorations() {
    if (typeof document !== 'undefined') document.querySelectorAll('#chat .mes .mes_text').forEach(el => unwrapIcaDecorations(el));
}

function getIcaSceneContext() {
    const ctx = getActiveContext(), activeCharNames = new Set(), sceneCharNames = new Set();
    if (ctx.name2 && !getActiveGroup(ctx)) { activeCharNames.add(ctx.name2); sceneCharNames.add(ctx.name2); }
    const grp = getActiveGroup(ctx);
    if (grp && Array.isArray(grp.members)) {
        for (const m of grp.members) {
            const n = typeof m === 'string'
                ? (ctx.characters?.find(ch => ch.avatar === m || ch.name === m)?.name || m.replace(/\.(png|webp|jpe?g)$/i, ''))
                : m?.name;
            if (n) { activeCharNames.add(n); sceneCharNames.add(n); }
        }
    }
    const recentSlice = getActiveChat().slice(-10);
    const combinedRecent = recentSlice.map(m => `${m?.name || ''}: ${m?.mes || ''}`).join('\n').toLowerCase();
    for (const m of recentSlice) if (m?.name && !m.is_user) activeCharNames.add(m.name);
    for (const entry of Object.values(getInlineAvatarSettings().characters || {})) {
        if (entry?.name && [entry.name, ...parseCommaList(entry.aliases || '')].some(t => textContainsTerm(combinedRecent, t))) {
            sceneCharNames.add(entry.name);
        }
    }
    return { activeCharNames, sceneCharNames, combinedRecent };
}

function getIcaSceneContextCached() {
    const activeChat = getActiveChat();
    const recentSig = activeChat.slice(-10).map(m => `${m?.name || ''}:${m?.mes || ''}`).join('\n');
    const cacheKey = `${runtime.chatEpoch}:${activeChat.length}:${hashString(recentSig)}`;
    if (icaRuntime.sceneCtxCache && icaRuntime.sceneCtxKey === cacheKey) {
        return icaRuntime.sceneCtxCache;
    }
    const ctx = getIcaSceneContext();
    icaRuntime.sceneCtxCache = ctx;
    icaRuntime.sceneCtxKey = cacheKey;
    return ctx;
}

function sceneCtxHash(sceneCtx) {
    const active = [...sceneCtx.activeCharNames].sort().join(',');
    const scene = [...sceneCtx.sceneCharNames].sort().join(',');
    return hashString(`${active}|${scene}`);
}

function getCompiledAvatarMatchersCached(settings, sceneCtx) {
    const sig = computeIcaConfigSig(settings) + '|' + sceneCtxHash(sceneCtx);
    if (icaRuntime.matcherCache && icaRuntime.matcherCacheSig === sig) {
        return icaRuntime.matcherCache;
    }
    const compiled = buildCompiledAvatarMatchers(settings, sceneCtx);
    icaRuntime.matcherCache = compiled;
    icaRuntime.matcherCacheSig = sig;
    return compiled;
}

function invalidateIcaMatcherCache() {
    icaRuntime.matcherCache = null;
    icaRuntime.matcherCacheSig = '';
    icaRuntime.sceneCtxCache = null;
    icaRuntime.sceneCtxKey = '';
}

function computeIcaConfigSig(icaSettings) {
    return hashString(JSON.stringify({
        e: icaSettings.enabled, f: icaSettings.displayFrequency, s: icaSettings.messageScope,
        v: icaSettings.variantMode, sz: icaSettings.avatarSize, sh: icaSettings.badgeShape, k: icaSettings.intimacyKeywords,
        c: Object.values(icaSettings.characters || {}).map(c => [c.id, c.name, c.aliases, c.matchMode, c.action, c.variantKeywords, c.defaultAvatar?.url || '', c.altAvatar?.url || '']),
    }));
}

function decorateMessageElement(mesEl, compiledMatchers = null, icaSettings = null, sceneCtx = null, force = false) {
    if (!mesEl || typeof document === 'undefined') return false;
    const settings = icaSettings || getInlineAvatarSettings();
    const mesText = mesEl.querySelector('.mes_text');
    if (!mesText) return false;
    if (!settings.enabled || mesEl.getAttribute('is_system') === 'true') { unwrapIcaDecorations(mesText); return false; }
    const rawIsUser = mesEl.getAttribute('is_user');
    const mesIdxAttr = mesEl.getAttribute('mesid');
    const isUser = rawIsUser !== null ? rawIsUser === 'true' : Boolean(mesIdxAttr !== null && getActiveChat()[Number(mesIdxAttr)]?.is_user);
    const scope = settings.messageScope || 'both';
    if ((scope === 'ai' && isUser) || (scope === 'user' && !isUser)) { unwrapIcaDecorations(mesText); return false; }
    const rawText = mesText.textContent || '';
    const expectedSig = hashString(`${computeIcaConfigSig(settings)}|${isUser ? 'U' : 'A'}|${rawText}`);
    if (!force && mesText.dataset?.wkwIcaSig === expectedSig) return false;
    unwrapIcaDecorations(mesText);
    const ctxScene = sceneCtx || getIcaSceneContext();
    const matchers = compiledMatchers || buildCompiledAvatarMatchers(settings, ctxScene);
    if (!matchers.length) { if (mesText.dataset) mesText.dataset.wkwIcaSig = expectedSig; return false; }
    const walker = document.createTreeWalker(mesText, typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4);
    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) {
        if (!node.nodeValue?.trim()) continue;
        const parent = node.parentElement;
        if (!parent || parent.closest('code, pre, a, script, style, textarea, input, select, button, .wkw-ica-wrap, .wkw-ica-avatar, .wkw-ica-name')) continue;
        textNodes.push(node);
    }
    if (!textNodes.length) { if (mesText.dataset) mesText.dataset.wkwIcaSig = expectedSig; return false; }
    const firstOnly = settings.displayFrequency === 'first', seenChars = new Set();
    const avatarSize = clampIcaAvatarSize(settings.avatarSize);
    const shapeCls = settings.badgeShape === 'rounded' ? 'wkw-ica-shape-rounded' : 'wkw-ica-shape-circle';
    const matchContext = { messageTextLower: rawText.toLowerCase(), surroundingTextLower: ctxScene.combinedRecent || '' };
    let changed = false;
    for (const tNode of textNodes) {
        const val = tNode.nodeValue, matches = findAvatarMatchesInText(val, matchers);
        if (!matches.length) continue;
        const picked = [];
        for (const m of matches) {
            if (firstOnly && seenChars.has(m.matcher.charId)) continue;
            const imgUrl = resolveAvatarForMatch(m.matcher.charEntry, matchContext, settings);
            if (!imgUrl) continue;
            if (firstOnly) seenChars.add(m.matcher.charId);
            picked.push({ ...m, imgUrl });
        }
        if (!picked.length) continue;
        const frag = document.createDocumentFragment();
        let cursor = 0;
        for (const m of picked) {
            if (m.start > cursor) frag.appendChild(document.createTextNode(val.slice(cursor, m.start)));
            const wrap = document.createElement('span');
            wrap.className = 'wkw-ica-wrap';
            const img = document.createElement('img');
            img.className = `wkw-ica-avatar ${shapeCls}`;
            img.src = m.imgUrl;
            img.alt = '';
            img.setAttribute('aria-hidden', 'true');
            img.loading = 'lazy';
            img.decoding = 'async';
            img.style.width = `${avatarSize}px`;
            img.style.height = `${avatarSize}px`;
            img.addEventListener('error', () => { img.style.display = 'none'; }, { once: true });
            const nameSpan = document.createElement('span');
            nameSpan.className = m.matcher.charEntry?.action === 'highlight' ? 'wkw-ica-name wkw-ica-highlight' : 'wkw-ica-name';
            nameSpan.textContent = val.slice(m.start, m.end);
            wrap.appendChild(img);
            wrap.appendChild(nameSpan);
            frag.appendChild(wrap);
            cursor = m.end;
        }
        if (cursor < val.length) frag.appendChild(document.createTextNode(val.slice(cursor)));
        tNode.parentNode.replaceChild(frag, tNode);
        changed = true;
    }
    if (mesText.dataset) mesText.dataset.wkwIcaSig = expectedSig;
    return changed;
}

let icaReprocessTimer = null;
function reprocessAllRenderedMessages({ force = false } = {}) {
    if (typeof document === 'undefined') return 0;
    // Genuine 150ms trailing-edge debounce: repeated calls reset the timer;
    // only one final operation executes after the debounce period.
    // The return value is not meaningful (the work runs asynchronously);
    // callers needing a count should invoke runIcaReprocess() directly.
    if (icaReprocessTimer) clearTimeout(icaReprocessTimer);
    icaReprocessTimer = setTimeout(() => {
        icaReprocessTimer = null;
        runIcaReprocess({ force });
    }, 150);
    return 0;
}
function runIcaReprocess({ force = false } = {}) {
    const settings = getInlineAvatarSettings();
    if (!settings.enabled) { clearAllIcaDecorations(); return 0; }
    const sceneCtx = getIcaSceneContextCached(), compiled = getCompiledAvatarMatchersCached(settings, sceneCtx);
    let count = 0;
    document.querySelectorAll('#chat .mes').forEach(mesEl => { if (decorateMessageElement(mesEl, compiled, settings, sceneCtx, force)) count++; });
    return count;
}
function scheduleIcaReprocess({ force = false } = {}) {
    if (typeof document === 'undefined') return;
    reprocessAllRenderedMessages({ force });
}

function findMessageElementByEventArg(arg) {
    if (typeof document === 'undefined') return null;
    const raw = (arg && typeof arg === 'object') ? (arg.messageId ?? arg.id ?? arg.mesid) : arg;
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    const key = String(raw);
    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(key) : key.replace(/"/g, '\\"');
    return document.querySelector(`#chat .mes[mesid="${esc}"]`);
}

function scheduleIcaTimer(fn, delayMs) {
    const id = setTimeout(() => { icaRuntime.pendingTimers.delete(id); fn(); }, delayMs);
    icaRuntime.pendingTimers.add(id);
    return id;
}
function clearPendingIcaAsync() {
    if (icaReprocessTimer) { clearTimeout(icaReprocessTimer); icaReprocessTimer = null; }
    for (const tid of icaRuntime.pendingTimers) clearTimeout(tid);
    icaRuntime.pendingTimers.clear();
    if (typeof cancelAnimationFrame === 'function') for (const rid of icaRuntime.pendingRafs) cancelAnimationFrame(rid);
    icaRuntime.pendingRafs.clear();
    for (const obs of icaRuntime.observers) { try { obs.disconnect(); } catch { /* ignore */ } }
    icaRuntime.observers = [];
}

function registerInlineAvatarEvents() {
    if (icaRuntime.eventsRegistered) return;
    const evSource = getEventSource(), evTypes = getEventTypes();
    if (!evSource || !evTypes) return;
    const processRendered = (arg, expectedIsUser, force = false) => {
        const s = getInlineAvatarSettings();
        if (!s.enabled) return;
        const scope = s.messageScope || 'both';
        if (!force && ((scope === 'ai' && expectedIsUser) || (scope === 'user' && !expectedIsUser))) return;
        const mesEl = findMessageElementByEventArg(arg);
        if (force) {
            // Refresh the scene context on forced updates (message edits/updates) so
            // recent-message info (combinedRecent) is never stale. The matcher cache
            // is intentionally left intact: unchanged matchers are served from cache
            // and only recompiled when the scene/config signature actually changes.
            icaRuntime.sceneCtxCache = null;
            icaRuntime.sceneCtxKey = '';
        }
        const sceneCtx = getIcaSceneContextCached();
        const compiled = getCompiledAvatarMatchersCached(s, sceneCtx);
        if (mesEl) decorateMessageElement(mesEl, compiled, s, sceneCtx, force);
        else scheduleIcaReprocess({ force });
    };
    const onChatChanged = () => {
        clearPendingIcaAsync();
        invalidateIcaMatcherCache();
        clearAllIcaDecorations();
        const s = getInlineAvatarSettings();
        if (!s.enabled) return;
        syncCharactersFromCurrentChat();
        renderInlineAvatarManagerUI();
        scheduleIcaTimer(() => { if (getInlineAvatarSettings().enabled) scheduleIcaReprocess({ force: true }); }, 100);
        if (s.autoScanPngCard) {
            const ctx = getActiveContext(), key = `${ctx.chatId || ''}:${ctx.characterId || ctx.name2 || ''}`;
            if (key && icaRuntime.lastAutoScannedKey !== key) {
                icaRuntime.lastAutoScannedKey = key;
                scanActivePngCard({ auto: true }).catch(err => console.warn('[Whisper] Auto PNG scan error:', err?.message));
            }
        }
    };
    icaRuntime.handlers = [
        [evTypes.CHARACTER_MESSAGE_RENDERED, arg => processRendered(arg, false, false)],
        [evTypes.USER_MESSAGE_RENDERED, arg => processRendered(arg, true, false)],
        [evTypes.MESSAGE_UPDATED, arg => processRendered(arg, false, true)],
        [evTypes.CHAT_CHANGED, onChatChanged],
    ].filter(([evName]) => Boolean(evName));
    for (const [evName, fn] of icaRuntime.handlers) evSource.on(evName, fn);
    icaRuntime.eventsRegistered = true;
}
function unregisterInlineAvatarEvents() {
    if (!icaRuntime.eventsRegistered || !icaRuntime.handlers) return;
    const evSource = getEventSource();
    if (evSource) {
        for (const [evName, fn] of icaRuntime.handlers) {
            try {
                if (typeof evSource.removeListener === 'function') evSource.removeListener(evName, fn);
                else if (typeof evSource.off === 'function') evSource.off(evName, fn);
            } catch { /* ignore */ }
        }
    }
    icaRuntime.handlers = null;
    icaRuntime.eventsRegistered = false;
}
function enableInlineAvatars() {
    hydrateInlineAvatarSettings();
    applyIcaAvatarSizeToDom(getInlineAvatarSettings().avatarSize);
    invalidateIcaMatcherCache();
    registerInlineAvatarEvents();
    syncCharactersFromCurrentChat();
    renderInlineAvatarManagerUI();
    runIcaReprocess({ force: true });
}
function disableInlineAvatars() {
    unregisterInlineAvatarEvents();
    clearPendingIcaAsync();
    clearAllIcaDecorations();
    revokeAllIcaObjectUrls();
    icaRuntime.pendingZipAssets = [];
    icaRuntime.pendingUploadTarget = null;
}

function renderIcaZipTrayUI() {
    if (typeof document === 'undefined') return;
    const tray = document.getElementById('wkw-ica-zip-tray');
    if (!tray) return;
    const items = icaRuntime.pendingZipAssets || [];
    if (!items.length) { tray.style.display = 'none'; tray.innerHTML = ''; return; }
    const charEntries = Object.values(getInlineAvatarSettings().characters || {});
    const rowsHtml = items.map(it => {
        const selId = it.suggestedCharId || (charEntries.find(c => normalizeCharacterMatchKey(c.name) === normalizeCharacterMatchKey(it.suggestedName))?.id || '');
        const opts = [
            `<option value="">-- Pick or Create "${escapeHtml(it.suggestedName || it.filename)}" --</option>`,
            ...charEntries.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === selId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`),
            ...(it.suggestedName && !charEntries.some(c => normalizeCharacterMatchKey(c.name) === normalizeCharacterMatchKey(it.suggestedName))
                ? [`<option value="__new__:${escapeHtml(it.suggestedName)}" ${!selId ? 'selected' : ''}>+ New: ${escapeHtml(it.suggestedName)}</option>`] : []),
        ].join('');
        return `<div class="wkw-ica-tray-item" data-zip-id="${escapeHtml(it.id)}">${it.previewUrl ? `<img class="wkw-ica-tray-thumb" src="${escapeHtml(it.previewUrl)}" alt="">` : ''}<div class="wkw-ica-slot-info" style="min-width:120px;"><b>${escapeHtml(it.filename)}</b><span class="nm-hint">${escapeHtml(it.reason || '')}</span></div><div class="wkw-ica-tray-controls"><select class="text_pole wkw-ica-tray-char">${opts}</select><select class="text_pole wkw-ica-tray-slot" style="max-width:115px;"><option value="default" ${it.variant !== 'alt' ? 'selected' : ''}>Default</option><option value="alt" ${it.variant === 'alt' ? 'selected' : ''}>Intimacy/Alt</option></select><button type="button" class="menu_button nm-btn-save wkw-ica-tray-assign">Assign</button><button type="button" class="menu_button wkw-ica-tray-dismiss" title="Dismiss">×</button></div></div>`;
    }).join('');
    tray.innerHTML = `<div class="nm-row-between"><b>Pending / Unassigned & Numbered Duplicate Assets (${items.length})</b><button type="button" id="wkw-ica-tray-clear" class="menu_button">Clear Tray</button></div><div class="wkw-ica-tray-list">${rowsHtml}</div>`;
    tray.style.display = 'flex';
}

function renderInlineAvatarManagerUI() {
    if (typeof document === 'undefined') return;
    const listEl = document.getElementById('wkw-ica-char-list');
    if (!listEl) return;
    const entries = Object.values(getInlineAvatarSettings().characters || {});
    if (!entries.length) {
        listEl.innerHTML = '<div class="nm-hint">No characters added yet. Add a character above, click "Sync Chat Characters", or import a PNG/ZIP pack.</div>';
        return;
    }
    const renderSlot = (entry, slotKey, label, manualFlag) => {
        const av = entry[slotKey], slotName = slotKey === 'altAvatar' ? 'alt' : 'default';
        const thumb = av?.url ? `<img class="wkw-ica-thumb" src="${escapeHtml(av.url)}" alt="">` : '<div class="wkw-ica-thumb wkw-ica-thumb-empty">None</div>';
        const tag = av?.url ? `${av.storageType === 'data-url-fallback' ? 'inline' : av.storageType === 'character-card' ? 'card' : 'saved'}${manualFlag ? ' • manual' : ''}` : 'empty';
        return `<div class="wkw-ica-slot">${thumb}<div class="wkw-ica-slot-info"><span class="nm-hint"><b>${escapeHtml(label)}</b> (${escapeHtml(tag)})</span><div class="wkw-ica-slot-actions"><button type="button" class="menu_button wkw-ica-upload-slot" data-char-id="${escapeHtml(entry.id)}" data-slot="${slotName}">${av?.url ? 'Replace' : 'Upload'}</button>${av?.url ? `<button type="button" class="menu_button wkw-ica-clear-slot" data-char-id="${escapeHtml(entry.id)}" data-slot="${slotName}">Remove</button>` : ''}</div></div></div>`;
    };
    listEl.innerHTML = entries.map(entry => {
        const d = generateDefaultTriggersForCharacter(entry.name);
        const hint = d.first ? `Auto triggers: "${d.full}", "${d.first}"` : `Auto trigger: "${d.full}"`;
        return `<div class="wkw-ica-char-card" data-char-id="${escapeHtml(entry.id)}"><div class="wkw-ica-char-top"><div><b>${escapeHtml(entry.name)}</b><div class="nm-hint">${escapeHtml(hint)}</div></div><button type="button" class="menu_button wkw-ica-del-char" data-char-id="${escapeHtml(entry.id)}" title="Delete character rule">Delete</button></div><div class="wkw-ica-slots">${renderSlot(entry, 'defaultAvatar', 'Default Avatar', entry.manualDefault)}${renderSlot(entry, 'altAvatar', 'Intimacy / Alt', entry.manualAlt)}</div><label class="nm-field"><span>Custom Trigger Aliases (comma-separated, e.g., Seraphine Rothwell, Seraphine, Lady Sera)</span><input type="text" class="text_pole wkw-ica-char-aliases" data-char-id="${escapeHtml(entry.id)}" value="${escapeHtml(entry.aliases || '')}" placeholder="Add aliases, nicknames, or explicit last name"></label><div class="nm-grid-2"><label class="nm-field"><span>Match Mode</span><select class="text_pole wkw-ica-char-mode" data-char-id="${escapeHtml(entry.id)}"><option value="default" ${(!entry.matchMode || entry.matchMode === 'default') ? 'selected' : ''}>Default (Full + First)</option><option value="custom_only" ${entry.matchMode === 'custom_only' ? 'selected' : ''}>Custom Aliases Only</option><option value="include_last" ${entry.matchMode === 'include_last' ? 'selected' : ''}>Include Last Name</option><option value="disabled" ${entry.matchMode === 'disabled' ? 'selected' : ''}>Disabled</option></select></label><label class="nm-field"><span>Action / Behavior</span><select class="text_pole wkw-ica-char-action" data-char-id="${escapeHtml(entry.id)}"><option value="badge" ${(!entry.action || entry.action === 'badge') ? 'selected' : ''}>Inline Avatar Badge</option><option value="highlight" ${entry.action === 'highlight' ? 'selected' : ''}>Avatar + Highlight Name</option><option value="switch_variant" ${entry.action === 'switch_variant' ? 'selected' : ''}>Switch Variant on Keyword</option></select></label></div><label class="nm-field"><span>Per-Character Variant Keywords (optional, comma-separated)</span><input type="text" class="text_pole wkw-ica-char-vkw" data-char-id="${escapeHtml(entry.id)}" value="${escapeHtml(entry.variantKeywords || '')}" placeholder="Optional extra keywords for switching to Alt"></label></div>`;
    }).join('');
}

function syncInlineAvatarSettingsToUI() {
    if (typeof document === 'undefined') return;
    const ica = getInlineAvatarSettings(), section = document.getElementById('wkw-ica-section');
    if (!section) return;
    for (const el of section.querySelectorAll('[data-wkw-ica-setting]')) {
        const val = getByPath(ica, el.dataset.wkwIcaSetting);
        if (el.type === 'checkbox') el.checked = Boolean(val);
        else el.value = val ?? '';
    }
}

function bindInlineAvatarUIEvents() {
    if (typeof document === 'undefined') return;
    const section = document.getElementById('wkw-ica-section');
    if (!section || section.dataset.wkwIcaBound) return;
    section.dataset.wkwIcaBound = '1';

    const onChange = async (e) => {
        const t = e.target;
        if (!t) return;
        const settingEl = t.closest?.('[data-wkw-ica-setting]');
        if (settingEl) {
            const ica = getInlineAvatarSettings(), path = settingEl.dataset.wkwIcaSetting;
            const val = settingEl.type === 'checkbox' ? settingEl.checked : (path === 'avatarSize' ? clampIcaAvatarSize(settingEl.value) : settingEl.value);
            setByPath(ica, path, val);
            if (path === 'avatarSize') {
                // Global display size only: update existing avatars in place.
                // No matcher invalidation or chat reprocess is needed here.
                ica.avatarSizeUserSet = true;
                applyIcaAvatarSizeToDom(val);
                persistInlineAvatarSettings(false);
                return;
            }
            persistInlineAvatarSettings(false);
            invalidateIcaMatcherCache();
            if (path === 'enabled') { if (val) enableInlineAvatars(); else disableInlineAvatars(); }
            else if (ica.enabled) scheduleIcaReprocess({ force: true });
            return;
        }
        if (t.classList?.contains('wkw-ica-char-aliases') || t.classList?.contains('wkw-ica-char-mode') || t.classList?.contains('wkw-ica-char-action') || t.classList?.contains('wkw-ica-char-vkw')) {
            const ica = getInlineAvatarSettings(), entry = ica.characters?.[t.dataset.charId];
            if (!entry) return;
            if (t.classList.contains('wkw-ica-char-aliases')) entry.aliases = t.value;
            else if (t.classList.contains('wkw-ica-char-mode')) entry.matchMode = t.value;
            else if (t.classList.contains('wkw-ica-char-action')) entry.action = t.value;
            else if (t.classList.contains('wkw-ica-char-vkw')) entry.variantKeywords = t.value;
            entry.updatedAt = Date.now();
            persistInlineAvatarSettings(false);
            invalidateIcaMatcherCache();
            if (ica.enabled) scheduleIcaReprocess({ force: true });
            return;
        }
        if (t.id === 'wkw-ica-png-file' || t.id === 'wkw-ica-zip-file') {
            const file = t.files?.[0]; t.value = '';
            if (file) await (t.id === 'wkw-ica-png-file' ? inspectLocalPngFile(file) : importZipAssetPack(file));
            return;
        }
        if (t.id === 'wkw-ica-single-img-file') {
            const file = t.files?.[0]; t.value = '';
            const target = icaRuntime.pendingUploadTarget; icaRuntime.pendingUploadTarget = null;
            if (file && target) {
                const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || 'png').toLowerCase();
                if (!ICA_SUPPORTED_IMAGE_EXTS.has(ext)) { setIcaStatus(`Unsupported image format "${ext}". Use .webp, .png, .jpg, or .jpeg.`, true); return; }
                const charEntry = getInlineAvatarSettings().characters?.[target.charId];
                if (!charEntry) return;
                const up = await uploadPersistentImage(new Uint8Array(await file.arrayBuffer()), ext, `${charEntry.name}_${target.slot}`, charEntry.name);
                if (!up.ok) { setIcaStatus(up.error || 'Image upload failed.', true); return; }
                await assignImageToCharacterSlot(target.charId, target.slot, up, { manual: true, confirmOverwrite: false });
                setIcaStatus(`Saved ${target.slot === 'alt' ? 'Intimacy/Alt' : 'Default'} avatar for "${charEntry.name}".`, false);
            }
        }
    };
    section.addEventListener('change', (e) => {
        onChange(e).catch(err => setIcaStatus(err?.message || String(err), true));
    });

    section.addEventListener('click', async (e) => {
        const t = e.target;
        if (!t) return;
        try {
            if (t.closest?.('#wkw-ica-clear-status')) { clearIcaStatus(); return; }
            if (t.closest?.('#wkw-ica-btn-scan-png')) { await scanActivePngCard({ auto: false }); return; }
            if (t.closest?.('#wkw-ica-btn-pick-png')) { document.getElementById('wkw-ica-png-file')?.click(); return; }
            if (t.closest?.('#wkw-ica-btn-import-zip')) { document.getElementById('wkw-ica-zip-file')?.click(); return; }
            if (t.closest?.('#wkw-ica-btn-sync-chars')) { syncCharactersFromCurrentChat(); renderInlineAvatarManagerUI(); setIcaStatus('Synced active chat character(s) into Inline Avatar Manager.', false); return; }
            if (t.closest?.('#wkw-ica-btn-reprocess')) { const n = runIcaReprocess({ force: true }); setIcaStatus(`Reprocessed chat messages (${n} decorated).`, false); return; }
            if (t.closest?.('#wkw-ica-tray-clear')) { clearPendingZipTray(); return; }
            if (t.closest?.('#wkw-ica-btn-add-char')) {
                const inp = document.getElementById('wkw-ica-new-char-name'), name = (inp?.value || '').trim();
                if (!name) { setIcaStatus('Enter a character name first.', true); return; }
                upsertIcaCharacter(name); persistInlineAvatarSettings(false);
                if (inp) inp.value = '';
                renderInlineAvatarManagerUI(); renderIcaZipTrayUI();
                setIcaStatus(`Added "${name}" to Inline Avatar Manager.`, false);
                return;
            }
            const uploadBtn = t.closest?.('.wkw-ica-upload-slot');
            if (uploadBtn) { icaRuntime.pendingUploadTarget = { charId: uploadBtn.dataset.charId, slot: uploadBtn.dataset.slot || 'default' }; document.getElementById('wkw-ica-single-img-file')?.click(); return; }
            const clearBtn = t.closest?.('.wkw-ica-clear-slot');
            if (clearBtn) {
                const ica = getInlineAvatarSettings(), entry = ica.characters?.[clearBtn.dataset.charId];
                if (!entry) return;
                if (clearBtn.dataset.slot === 'alt') { entry.altAvatar = null; entry.manualAlt = false; } else { entry.defaultAvatar = null; entry.manualDefault = false; }
                entry.updatedAt = Date.now(); persistInlineAvatarSettings(false); renderInlineAvatarManagerUI();
                if (ica.enabled) scheduleIcaReprocess({ force: true });
                return;
            }
            const delBtn = t.closest?.('.wkw-ica-del-char');
            if (delBtn) {
                const ica = getInlineAvatarSettings(), id = delBtn.dataset.charId, name = ica.characters?.[id]?.name || 'character';
                if (ica.characters?.[id]) {
                    delete ica.characters[id]; persistInlineAvatarSettings(false); renderInlineAvatarManagerUI(); renderIcaZipTrayUI();
                    if (ica.enabled) scheduleIcaReprocess({ force: true });
                    setIcaStatus(`Removed "${name}" from Inline Avatar Manager.`, false);
                }
                return;
            }
            const assignBtn = t.closest?.('.wkw-ica-tray-assign');
            if (assignBtn) {
                const itemEl = assignBtn.closest('.wkw-ica-tray-item'), zipId = itemEl?.dataset?.zipId;
                const asset = icaRuntime.pendingZipAssets.find(x => x.id === zipId);
                if (!asset) return;
                const charSelVal = itemEl.querySelector('.wkw-ica-tray-char')?.value || '', slotVal = itemEl.querySelector('.wkw-ica-tray-slot')?.value || 'default';
                if (!charSelVal) { setIcaStatus('Select a target character before assigning.', true); return; }
                let charId = charSelVal, charName = '';
                if (charSelVal.startsWith('__new__:')) {
                    charName = charSelVal.slice(8).trim();
                    const res = upsertIcaCharacter(charName);
                    if (!res) return;
                    charId = res.id;
                } else {
                    charName = getInlineAvatarSettings().characters?.[charId]?.name || asset.suggestedName || 'Character';
                }
                const up = asset.bytes ? await uploadPersistentImage(asset.bytes, asset.ext, asset.filename.replace(/\.[^.]+$/, ''), charName) : { ok: true, url: asset.url, storageType: 'external-ref', filename: asset.filename };
                if (!up.ok) { setIcaStatus(up.error || 'Failed to upload asset.', true); return; }
                const res = await assignImageToCharacterSlot(charId, slotVal, up, { manual: true, confirmOverwrite: true });
                if (res.assigned) {
                    removePendingZipAsset(zipId);
                    renderIcaZipTrayUI();
                    setIcaStatus(`Assigned "${asset.filename}" as ${slotVal === 'alt' ? 'Intimacy/Alt' : 'Default'} avatar for "${charName}".`, false);
                }
                return;
            }
            const dismissBtn = t.closest?.('.wkw-ica-tray-dismiss');
            if (dismissBtn) {
                const zipId = dismissBtn.closest('.wkw-ica-tray-item')?.dataset?.zipId;
                removePendingZipAsset(zipId);
                renderIcaZipTrayUI();
            }
        } catch (err) {
            setIcaStatus(err?.message || String(err), true);
        }
    });
}

// ============================================================================
// WKW Settings UI Binding
// ============================================================================

function bindWkwSettingsUIEvents() {
    if (__wkwSettingsBound) return;
    const root = document.getElementById('wkw-settings');
    if (!root) return;
    root.dataset.wkwBound = '1';
    __wkwSettingsBound = true;

    root.addEventListener('change', async (e) => {
        const el = e.target?.closest?.('[data-wkw-setting]');
        if (el) {
            const s = getWkwSettings();
            const path = el.dataset.wkwSetting;
            let val;
            if (el.type === 'checkbox') {
                val = el.checked;
            } else if (el.type === 'number') {
                const raw = el.value === '' ? NaN : Number(el.value);
                const fallback = WKW_DEFAULT_SETTINGS[path] ?? 0;
                val = Number.isFinite(raw) ? Math.round(raw) : fallback;
                if (el.min !== '' && Number.isFinite(Number(el.min))) val = Math.max(Number(el.min), val);
                if (el.max !== '' && Number.isFinite(Number(el.max))) val = Math.min(Number(el.max), val);
            } else {
                val = el.value;
            }
            setByPath(s, path, val);
            persistWkwSettings(false);
            if (path === 'connectionProfileId') populateWkwProfileDropdown();
            injectWkwPrompt();
            return;
        }
        if (e.target?.id === 'wkw-import-file' || e.target?.id === 'wkw-import-file-b') {
            const file = e.target.files?.[0];
            if (e.target) e.target.value = '';
            if (file) {
                try { await importWkwJson(file); } catch (err) { setWkwStatus(`Import failed: ${err?.message || err}`, true); }
            }
            return;
        }
    });

    root.addEventListener('click', async (e) => {
        const t = e.target;
        if (!t) return;
        try {
            const btn = t.closest?.('button');
            if (!btn) return;
            switch (btn.id) {
                case 'wkw-btn-scan-now':
                case 'wkw-btn-scan-now-b':
                    await runWkwExtraction({ manual: true });
                    break;
                case 'wkw-btn-scan-all':
                    await runWkwFullChatScan({ manual: true });
                    break;
                case 'wkw-btn-add-entry':
                case 'wkw-btn-add-entry-b':
                    openWkwEntryEditor(null);
                    break;
                case 'wkw-btn-export-json':
                case 'wkw-btn-export-json-b':
                    exportWkwJson();
                    break;
                case 'wkw-btn-import-json':
                case 'wkw-btn-import-json-b':
                    document.getElementById('wkw-import-file')?.click();
                    break;
                case 'wkw-btn-save-settings':
                    persistWkwSettings(true);
                    injectWkwPrompt();
                    break;
                case 'wkw-clear-error':
                case 'wkw-btn-clear-error':
                    clearWkwStatus();
                    break;
                case 'wkw-btn-refresh-profiles':
                    populateWkwProfileDropdown();
                    setWkwStatus('Connection profiles refreshed.', false);
                    break;
                case 'wkw-btn-save-entry':
                    saveWkwManualEntry();
                    break;
                case 'wkw-btn-cancel-entry':
                    closeWkwEntryEditor();
                    break;
                case 'wkw-btn-delete-entry':
                    if (runtime.entryEditor.id) {
                        if (typeof globalThis.confirm === 'function' && !globalThis.confirm('Delete this entry?')) return;
                        deleteWkwManualEntry(runtime.entryEditor.id);
                    }
                    break;
            }
        } catch (err) {
            setWkwStatus(err?.message || err, true);
        }
    });

    // Delegated edit/delete for entry list
    root.addEventListener('click', async (e) => {
        const t = e.target;
        if (!t) return;
        const editBtn = t.closest?.('.wkw-btn-edit');
        if (editBtn) { openWkwEntryEditor(editBtn.dataset.id); return; }
        const delBtn = t.closest?.('.wkw-btn-delete');
        if (delBtn) {
            if (typeof globalThis.confirm === 'function' && !globalThis.confirm('Delete this entry?')) return;
            deleteWkwManualEntry(delBtn.dataset.id);
            return;
        }
    });
}

function syncWkwSettingsToUI() {
    const s = getWkwSettings();
    const root = document.getElementById('wkw-settings');
    if (!root) return;
    for (const el of root.querySelectorAll('[data-wkw-setting]')) {
        const path = el.dataset.wkwSetting;
        const val = getByPath(s, path);
        if (el.type === 'checkbox') {
            el.checked = Boolean(val);
        } else {
            el.value = val ?? '';
        }
    }
    populateWkwProfileDropdown();
}

// ============================================================================
// Generation Interceptor
// ============================================================================

globalThis.whoKnowsWhatGenerateInterceptor = async function (_chat, _contextSize, _abort, type) {
    try {
        const s = getWkwSettings();
        if (!s.enablePromptInjection) return;
        injectWkwPrompt();
    } catch (err) {
        /* ignore interceptor errors */
    }
};

// ============================================================================
// Boot & Lifecycle
// ============================================================================

async function renderWkwSettingsPanel() {
    if (typeof document === 'undefined' || typeof jQuery !== 'function') return false;
    if (document.getElementById('wkw-settings')) return true;
    try {
        const settingsHtml = await renderExtensionTemplateAsync(EXT_FOLDER, 'settings');
        if (!settingsHtml || !String(settingsHtml).trim()) {
            console.error('[Whisper] renderExtensionTemplateAsync returned empty settings HTML.');
            return false;
        }
        const target = jQuery('#extensions_settings2').length
            ? jQuery('#extensions_settings2')
            : jQuery('#extensions_settings');
        if (!target || !target.length) {
            console.error('[Whisper] Settings container (#extensions_settings2 or #extensions_settings) not found.');
            return false;
        }
        target.append(settingsHtml);
        if (!document.getElementById('wkw-settings')) {
            console.error('[Whisper] Settings HTML was appended but #wkw-settings is still missing.');
            return false;
        }
        return true;
    } catch (err) {
        console.error('[Whisper] Failed to render settings template:', err);
        return false;
    }
}

function bindWkwSettingsUiIfPresent() {
    if (typeof document === 'undefined' || !document.getElementById('wkw-settings')) return false;
    try { syncWkwSettingsToUI(); } catch (err) { console.error('[Whisper] WKW settings sync failed:', err); }
    try { bindWkwSettingsUIEvents(); } catch (err) { console.error('[Whisper] WKW settings binding failed:', err); }
    try { syncInlineAvatarSettingsToUI(); } catch (err) { console.error('[Whisper] ICA settings sync failed:', err); }
    try { bindInlineAvatarUIEvents(); } catch (err) { console.error('[Whisper] ICA settings binding failed:', err); }
    return true;
}

function scheduleWkwSettingsRetry(attempt = 1) {
    if (__wkwSettingsRetryTimer || attempt > 3) return;
    __wkwSettingsRetryTimer = setTimeout(async () => {
        __wkwSettingsRetryTimer = null;
        if (!__wkwBooted) return;
        if (document.getElementById('wkw-settings')) {
            bindWkwSettingsUiIfPresent();
            return;
        }
        if (await renderWkwSettingsPanel()) {
            bindWkwSettingsUiIfPresent();
        } else {
            scheduleWkwSettingsRetry(attempt + 1);
        }
    }, 1000);
}

async function bootExtension() {
    if (__wkwBooted) return;

    // Hydration is mandatory for normal operation, but a malformed chat/settings
    // object must not prevent the settings panel from rendering.
    try { hydrateWkwSettings(); } catch (err) { console.error('[Whisper] WKW settings hydration failed:', err); }
    try { hydrateInlineAvatarSettings(); } catch (err) { console.error('[Whisper] ICA settings hydration failed:', err); }
    try { getWkwChatData(); } catch (err) { console.error('[Whisper] WKW chat data hydration failed:', err); }

    // Settings template rendering is recoverable and retried without
    // re-running WKW/ICA initialization.
    if (await renderWkwSettingsPanel()) {
        bindWkwSettingsUiIfPresent();
    } else {
        scheduleWkwSettingsRetry(1);
    }

    try { applyIcaAvatarSizeToDom(getInlineAvatarSettings().avatarSize); } catch (err) { console.error('[Whisper] ICA size apply failed:', err); }
    try { registerWkwEvents(); } catch (err) { console.error('[Whisper] WKW event registration failed:', err); }
    try { initIcaOnBoot(); } catch (err) { console.error('[Whisper] ICA initialization failed:', err); }
    try { refreshWkwEntryList(); } catch (err) { console.error('[Whisper] WKW entry list render failed:', err); }
    try { injectWkwPrompt(); } catch (err) { console.error('[Whisper] WKW prompt injection failed:', err); }
    try { setWkwStatus('Idle'); } catch (err) { console.error('[Whisper] WKW status update failed:', err); }

    __wkwBooted = true;
}

function initIcaOnBoot() {
    const ica = getInlineAvatarSettings();
    if (ica.enabled) {
        enableInlineAvatars();
        if (ica.autoScanPngCard) {
            const ctx = getActiveContext(), key = `${ctx.chatId || ''}:${ctx.characterId || ctx.name2 || ''}`;
            if (key && icaRuntime.lastAutoScannedKey !== key) {
                icaRuntime.lastAutoScannedKey = key;
                scanActivePngCard({ auto: true }).catch(() => { /* ignore */ });
            }
        }
    } else {
        disableInlineAvatars();
        renderInlineAvatarManagerUI();
    }
}

export async function onDisable() {
    // Idempotent: guard against multiple concurrent/sequential disable calls.
    if (__wkwBooted === false && runtime.busy === false && !wkwHandlers && !icaRuntime.eventsRegistered) {
        return;
    }
    __wkwBooted = false;
    runtime.chatEpoch++;
    runtime.scanRunId++;
    runtime.stopRequested = true;
    runtime.busy = false;
    runtime.pendingScan = false;
    if (runtime.scanTimer) { clearTimeout(runtime.scanTimer); runtime.scanTimer = null; }
    if (__wkwSettingsRetryTimer) { clearTimeout(__wkwSettingsRetryTimer); __wkwSettingsRetryTimer = null; }
    abortWkwRequest();
    invalidateWkwPromptCache();
    invalidateIcaMatcherCache();
    if (icaReprocessTimer) { clearTimeout(icaReprocessTimer); icaReprocessTimer = null; }
    clearPendingIcaAsync();
    disableInlineAvatars();
    clearWkwInjectedPrompt();
    unregisterInlineAvatarEvents();
    unregisterWkwEvents();
    __wkwEventsRegistered = false;
    clearAllIcaDecorations();
    revokeAllIcaObjectUrls();
    icaRuntime.pendingZipAssets = [];
    icaRuntime.pendingUploadTarget = null;
    try {
        const ctx = getActiveContext();
        const fn = typeof ctx.setExtensionPrompt === 'function' ? ctx.setExtensionPrompt : setExtensionPrompt;
        const promptTypes = getPromptTypes();
        fn('wkw_dynamic', '', promptTypes.IN_CHAT ?? 1, 0, false, 0);
    } catch { /* ignore */ }
}

if (typeof jQuery === 'function') {
    jQuery(async () => {
        await bootExtension();
    });
}

export {
    getWkwSettings,
    getInlineAvatarSettings,
    runWkwExtraction,
    injectWkwPrompt,
    clearWkwInjectedPrompt,
    refreshWkwEntryList,
    openWkwEntryEditor,
    saveWkwManualEntry,
    deleteWkwManualEntry,
    exportWkwJson,
    importWkwJson,
    enableInlineAvatars,
    disableInlineAvatars,
    runIcaReprocess,
    scheduleIcaReprocess,
    decorateMessageElement,
    unwrapIcaDecorations,
    clearAllIcaDecorations,
    parsePngMetadataChunks,
    readZipArchiveEntries,
    decompressRawDeflateBytes,
    inflateRawBytes,
    parseZipAssetFilename,
    mapZipAssetToCharacter,
    uploadPersistentImage,
    getConnectionProfiles,
    isExporterJson,
    buildWkwInjectionText,
    EPISTEMIC_PREFIX,
};
