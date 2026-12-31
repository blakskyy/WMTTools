// ==UserScript==
// @name         WMTTools
// @namespace    https://3datc.com
// @version      2026.12.31.7
// @description  Add-ons for WMT Scheduler: next payday, your initials highlighted, Schedule View days-off helper, calendar export (.ics / .csv), and optional auto sign-in.
// @author       3dATC|BLAksky
// @match        https://wmtscheduler.faa.gov/*
// @match        https://workforce.faa.gov/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=faa.gov
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/blakskyy/WMTTools/main/WMTTools.user.js
// @downloadURL  https://raw.githubusercontent.com/blakskyy/WMTTools/main/WMTTools.user.js
// ==/UserScript==

/*
 * HOW THIS FILE IS ORGANIZED
 *
 *   1. CORE      storage, settings, page matching, module runner
 *   2. UI        shared helpers: notices, settings panel, WMT menu link
 *   3. MODULES   one block per feature, each a self-contained defineModule({...})
 *   4. START
 *
 * Nobody needs to edit this file. Every setting lives in the settings panel
 * (the "WMTTools" link in the WMT menu bar, or the userscript manager's menu >
 * WMTTools settings). Settings are kept in the manager's storage (Violentmonkey
 * or Tampermonkey), so they survive updates.
 *
 * ADDING A FEATURE: copy an existing module block and change it:
 *
 *   defineModule({
 *     id: 'myFeature',                         // unique, never change once released (settings are stored under it)
 *     name: 'My feature',                      // shown in the settings panel
 *     description: 'What it does.',
 *     pages: [wmtPage('Views/ScheduleView')],  // where it runs
 *     defaultEnabled: true,
 *     settings: [{ key: 'color', label: 'Highlight color', type: 'color', default: '#d4edda' }],
 *     run(ctx) { ... }                         // ctx.settings.color, ctx.initials, ctx.data, ctx.notice(), ctx.log()
 *   });
 *
 * Setting types: text, password, number, checkbox, color, list (comma separated → array).
 * After a change, raise @version so the userscript manager installs the update.
 * Format: YEAR.MONTH.DAY (2026.11.10); a second release that day adds .1, .2, ...
 * (2026.11.10.1). The number must always go up, never back.
 */

(function () {
    'use strict';

    // ══════════════════════════════════════════════════════════════════════
    //  1. CORE
    // ══════════════════════════════════════════════════════════════════════

    const APP_NAME = 'WMTTools';
    const WMT_HOST = 'wmtscheduler.faa.gov';
    const LOGIN_HOST = 'workforce.faa.gov';

    // Local test copies of WMT pages (served from your own PC) behave like the
    // real site. Has no effect in normal use: @match only allows FAA sites.
    // Add ?wmttHost=workforce.faa.gov to a local test page to act as the sign-in site.
    const DEV_HOSTS = ['localhost', '127.0.0.1'];
    const currentHost = DEV_HOSTS.includes(location.hostname)
        ? (new URLSearchParams(location.search).get('wmttHost') || WMT_HOST)
        : location.hostname;
    const currentPage = currentHost + location.pathname;      // e.g. "wmtscheduler.faa.gov/Views/MySchedule"
    const onWmt = currentHost === WMT_HOST;

    // Page pattern for a WMT path: wmtPage('Views/MySchedule') matches
    // /Views/MySchedule, /Views/MySchedule/ and /Views/MySchedule/anything.
    const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wmtPage = path => new RegExp(`^${escapeRe(WMT_HOST)}/${escapeRe(path)}(/|$)`, 'i');
    const hostPage = host => new RegExp(`^${escapeRe(host)}/`, 'i');

    // ---- Userscript manager compatibility -----------------------------------
    // Violentmonkey and Tampermonkey (desktop, Android, iOS) have everything.
    // Some other managers, mostly on iOS, lack the extras, so each one falls back.
    const addStyle = typeof GM_addStyle === 'function'
        ? GM_addStyle
        : css => { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); return s; };
    const addMenuCommand = typeof GM_registerMenuCommand === 'function' ? GM_registerMenuCommand : () => {};
    const scriptVersion = typeof GM_info !== 'undefined' && GM_info.script ? GM_info.script.version : '';

    // ---- Storage -------------------------------------------------------------
    // The userscript manager's storage belongs to this script, is shared by WMT and the
    // sign-in site, and is untouched by script updates.
    const store = {
        get: (key, fallback) => GM_getValue(key, fallback),
        set: (key, value) => GM_setValue(key, value),
        remove: key => (typeof GM_deleteValue === 'function' ? GM_deleteValue(key) : GM_setValue(key, undefined)),
    };
    const settingKey = (moduleId, key) => `settings.${moduleId}.${key}`;

    // ---- Defaults shared by several features ------------------------------------
    // Each is a setting of one feature that others read too, e.g. with
    // store.get(settingKey('calendarExport', 'midStartHour'), MID_START_HOUR)
    const MOBILE_MAX_WIDTH = 900;   // Mobile layout: phone layouts apply at or below this screen width
    const MID_START_HOUR = 19;      // Calendar export: a shift starting at or after this hour is a MID
    const SWING_START_HOUR = 11;    // Border around my shift: a shift starting at or after this hour is a swing
    const MID_END_HOUR = 5;         // Not a setting: 0000-0459 starts are MIDs too; the first day shifts start at 0500 or later
    const dataKey = (moduleId, key) => `data.${moduleId}.${key}`;

    // ---- Modules -----------------------------------------------------------------
    const modules = [];

    function defineModule(def) {
        if (modules.some(m => m.id === def.id)) throw new Error(`Duplicate module id "${def.id}"`);
        modules.push(Object.assign({ pages: [], settings: [], defaultEnabled: true }, def));
    }

    const isEnabled = mod => !mod.run || store.get(settingKey(mod.id, 'enabled'), mod.defaultEnabled);
    const runsHere = mod => mod.pages.some(re => re.test(currentPage));

    function readSettings(mod) {
        const out = {};
        for (const s of mod.settings) out[s.key] = store.get(settingKey(mod.id, s.key), s.default);
        return out;
    }

    // Shared settings used by several modules (see the "general" module below)
    const getInitials = () => String(store.get(settingKey('general', 'initials'), '')).trim().toUpperCase();

    // Everything a module gets when it runs
    function makeContext(mod) {
        return {
            settings: readSettings(mod),
            initials: getInitials(),
            data: {   // module-private saved data (not shown in the settings panel)
                get: (key, fallback) => store.get(dataKey(mod.id, key), fallback),
                set: (key, value) => store.set(dataKey(mod.id, key), value),
            },
            log: (...args) => console.log(`[${APP_NAME}:${mod.id}]`, ...args),
            notice: (message, options) => ui.notice(`${mod.name}: ${message}`, options),
        };
    }

    // Each module runs on its own: an error in one never stops the others.
    function runModules() {
        for (const mod of modules) {
            if (!mod.run || !runsHere(mod) || !isEnabled(mod)) continue;
            const fail = err => {
                console.error(`[${APP_NAME}:${mod.id}]`, err);
                ui.notice(`${mod.name}: ${err && err.message ? err.message : err}`, { kind: 'error' });
            };
            try {
                Promise.resolve(mod.run(makeContext(mod))).catch(fail);
            } catch (err) {
                fail(err);
            }
        }
    }

    // ══════════════════════════════════════════════════════════════════════
    //  2. UI
    // ══════════════════════════════════════════════════════════════════════

    // Small element builder: h('a', { href: '#', onclick: fn }, 'text', child)
    function h(tag, props = {}, ...children) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (v === null || v === undefined || v === false) continue;
            if (k === 'class') el.className = v;
            else if (k === 'style') el.style.cssText = v;
            else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
            else if (k in el && !k.startsWith('data-')) el[k] = v;
            else el.setAttribute(k, v);
        }
        el.append(...children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false));
        return el;
    }

    // Normalized visible text of an element
    const textOf = el => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');

    // Waits for the first element matching any selector; null after the timeout
    function waitFor(selectors, timeoutSeconds = 120) {
        const list = [].concat(selectors);
        const find = () => list.map(s => document.querySelector(s)).find(Boolean) || null;
        return new Promise(resolve => {
            const hit = find();
            if (hit) return resolve(hit);
            const observer = new MutationObserver(() => {
                const el = find();
                if (el) { observer.disconnect(); clearTimeout(timer); resolve(el); }
            });
            const timer = setTimeout(() => { observer.disconnect(); resolve(null); }, timeoutSeconds * 1000);
            observer.observe(document.documentElement, { childList: true, subtree: true });
        });
    }

    const ui = {
        injectStyles() {
            addStyle(`
                #wmtt-notices { position: fixed; top: 8px; right: 8px; z-index: 100000; width: 380px; max-width: calc(100vw - 16px);
                                font: 13px/1.4 Arial, sans-serif; }
                .wmtt-notice { display: flex; gap: 8px; align-items: flex-start; margin-bottom: 6px; padding: 8px 10px;
                               border: 1px solid; border-radius: 4px; box-shadow: 0 2px 6px rgba(0,0,0,.15); }
                .wmtt-notice > span { flex: 1; }
                .wmtt-notice button { cursor: pointer; font: inherit; }
                .wmtt-notice .wmtt-x { border: 0; background: none; font-size: 16px; line-height: 1; padding: 0 2px; }
                .wmtt-info    { background: #e8f1fb; border-color: #8fb3de; }
                .wmtt-success { background: #e8f5e9; border-color: #81c784; }
                .wmtt-warn    { background: #fff3cd; border-color: #e0b400; }
                .wmtt-error   { background: #fde8e8; border-color: #d66; }

                #wmtt-settings { position: fixed; inset: 0; z-index: 100001; background: rgba(0,0,0,.4);
                                 display: flex; align-items: center; justify-content: center; font: 13px/1.4 Arial, sans-serif; }
                #wmtt-settings .wmtt-panel { background: #fff; color: #222; width: 600px; max-width: calc(100vw - 32px);
                                             max-height: 88vh; display: flex; flex-direction: column; border-radius: 6px;
                                             box-shadow: 0 6px 24px rgba(0,0,0,.3); text-align: left; }
                #wmtt-settings header, #wmtt-settings footer { padding: 10px 16px; background: #f5f8fc; }
                #wmtt-settings header { border-bottom: 1px solid #dde3ea; font-weight: bold; font-size: 15px; }
                #wmtt-settings footer { border-top: 1px solid #dde3ea; text-align: right; }
                #wmtt-settings footer button { padding: 5px 14px; margin-left: 6px; cursor: pointer; }
                #wmtt-settings .wmtt-body { overflow: auto; padding: 4px 16px 12px; }
                #wmtt-settings section { border-bottom: 1px solid #eef1f5; padding: 10px 0; }
                #wmtt-settings section.wmtt-off .wmtt-fields { opacity: .45; }
                #wmtt-settings h3 { margin: 0 0 2px; font-size: 14px; display: flex; align-items: center; gap: 6px; }
                #wmtt-settings .wmtt-desc, #wmtt-settings .wmtt-help { color: #666; font-size: 12px; }
                #wmtt-settings .wmtt-field { display: grid; grid-template-columns: 200px 1fr; gap: 2px 10px;
                                             align-items: center; margin-top: 6px; }
                #wmtt-settings .wmtt-field .wmtt-help { grid-column: 2; }
                #wmtt-settings input[type=text], #wmtt-settings input[type=password], #wmtt-settings input[type=number] {
                    width: 100%; box-sizing: border-box; padding: 3px 5px; }
                #wmtt-settings input[type=checkbox] { justify-self: start; }
                @media (max-width: 560px) {   /* phones: label above its input */
                    #wmtt-settings .wmtt-field { grid-template-columns: 1fr; }
                    #wmtt-settings .wmtt-field .wmtt-help { grid-column: 1; }
                    #wmtt-settings .wmtt-panel { max-height: 94vh; }
                }
                @media print { #wmtt-notices, #wmtt-settings { display: none !important; } }
            `);
        },

        // Message box in the top-right corner.
        // options: kind ('info' | 'success' | 'warn' | 'error'), timeout (seconds),
        //          actions ([{ label, onClick }]), onDismiss
        notice(message, { kind = 'info', timeout = 0, actions = [], onDismiss } = {}) {
            let box = document.getElementById('wmtt-notices');
            if (!box) box = document.body.appendChild(h('div', { id: 'wmtt-notices', class: 'noprint' }));
            const close = () => item.remove();
            const item = h('div', { class: `wmtt-notice wmtt-${kind}` },
                h('span', {}, message),
                actions.map(a => h('button', { type: 'button', onclick: () => { close(); a.onClick(); } }, a.label)),
                h('button', { type: 'button', class: 'wmtt-x', title: 'Dismiss',
                              onclick: () => { close(); if (onDismiss) onDismiss(); } }, '×'));
            box.appendChild(item);
            if (timeout) setTimeout(close, timeout * 1000);
            return item;
        },

        // "WMTTools" entry in WMT's top menu bar
        addMenuLink() {
            const menu = document.querySelector('#chromemenu ul');
            if (!menu || document.getElementById('wmtt-menu-link')) return;
            menu.appendChild(h('li', {},
                h('a', { id: 'wmtt-menu-link', href: '#', title: `${APP_NAME} settings`,
                         onclick: e => { e.preventDefault(); ui.openSettings(); } }, APP_NAME)));
        },

        openSettings() {
            if (document.getElementById('wmtt-settings')) return;

            const field = (mod, s) => {
                const id = `wmtt-${mod.id}-${s.key}`;
                const value = store.get(settingKey(mod.id, s.key), s.default);
                const common = { id, 'data-mod': mod.id, 'data-key': s.key, 'data-type': s.type || 'text' };
                let input;
                switch (s.type) {
                    case 'checkbox': input = h('input', { type: 'checkbox', checked: !!value, ...common }); break;
                    case 'number':   input = h('input', { type: 'number', step: s.step || 'any', min: s.min, max: s.max,
                                                          placeholder: s.placeholder, value: value ?? '', ...common }); break;
                    case 'color':    input = h('input', { type: 'color', value, ...common }); break;
                    case 'password': input = h('input', { type: 'password', autocomplete: 'new-password', value: value || '', ...common }); break;
                    case 'list':     input = h('input', { type: 'text', placeholder: s.placeholder, value: (value || []).join(', '), ...common }); break;
                    default:         input = h('input', { type: 'text', placeholder: s.placeholder, value: value ?? '', ...common });
                }
                return h('div', { class: 'wmtt-field' },
                    h('label', { htmlFor: id }, s.label), input,
                    s.help && h('div', { class: 'wmtt-help' }, s.help));
            };

            const section = mod => {
                const toggle = mod.run && h('input', {
                    type: 'checkbox', checked: isEnabled(mod), 'data-mod': mod.id, 'data-key': 'enabled', 'data-type': 'checkbox',
                    onchange: e => sec.classList.toggle('wmtt-off', !e.target.checked),
                });
                const sec = h('section', { class: isEnabled(mod) ? '' : 'wmtt-off' },
                    h('h3', {}, h('label', {}, toggle, ' ', mod.name)),
                    mod.description && h('div', { class: 'wmtt-desc' }, mod.description),
                    h('div', { class: 'wmtt-fields' }, mod.settings.map(s => field(mod, s))));
                return sec;
            };

            const readInput = input => {
                switch (input.dataset.type) {
                    case 'checkbox': return input.checked;
                    case 'number':   return input.value === '' ? null : Number(input.value);
                    case 'list':     return input.value.split(',').map(v => v.trim()).filter(Boolean);
                    case 'password': return input.value;
                    default:         return input.value.trim();
                }
            };

            // Only values that differ from the default are stored, so a default
            // changed in a later version still reaches everyone who kept it.
            const defaultFor = (modId, key) => {
                const mod = modules.find(m => m.id === modId);
                if (key === 'enabled') return mod.defaultEnabled;
                return mod.settings.find(s => s.key === key).default;
            };
            const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
            const save = () => {
                overlay.querySelectorAll('[data-mod]').forEach(input => {
                    const { mod, key } = input.dataset;
                    const value = readInput(input);
                    if (JSON.stringify(value) === JSON.stringify(defaultFor(mod, key) ?? null)) store.remove(settingKey(mod, key));
                    else store.set(settingKey(mod, key), value);
                });
                close();
                location.reload();
            };
            const onKey = e => { if (e.key === 'Escape') close(); };

            const overlay = h('div', { id: 'wmtt-settings', class: 'noprint',
                                       onclick: e => { if (e.target === overlay) close(); } },
                h('div', { class: 'wmtt-panel', role: 'dialog', 'aria-label': `${APP_NAME} settings` },
                    h('header', {}, `${APP_NAME} settings`,
                        h('span', { style: 'font-weight:normal;color:#888;font-size:12px' }, scriptVersion && `  v${scriptVersion}`)),
                    h('div', { class: 'wmtt-body' }, modules.map(section)),
                    h('footer', {},
                        h('button', { type: 'button', onclick: close }, 'Cancel'),
                        h('button', { type: 'button', onclick: save, style: 'font-weight:bold' }, 'Save and reload'))));
            document.body.appendChild(overlay);
            document.addEventListener('keydown', onKey);
        },
    };

    // ══════════════════════════════════════════════════════════════════════
    //  3. MODULES
    // ══════════════════════════════════════════════════════════════════════

    // ── General (shared settings, no page of its own) ──────────────────────
    defineModule({
        id: 'general',
        name: 'General',
        description: 'Used by several features below.',
        settings: [
            { key: 'initials', label: 'Your WMT initials', type: 'text', default: '', placeholder: 'e.g. XY',
              help: 'Exactly as they appear on the schedule.' },
        ],
    });

    // ── Next payday ───────────────────────────────────────────────────────────
    {
        // FAA paydays are every other Tuesday on a fixed 14-day cadence. Each pay
        // period is a Sunday–Saturday two-week block, paid the Tuesday 10 days
        // after it ends. Pay periods are numbered by the year of their payday:
        // PP1 is the first payday of the year (matches WMT's PayPeriodId, e.g. 242026).
        // Any known payday works as the anchor.
        const ANCHOR_PAYDAY = { y: 2026, m: 1, d: 6 };   // Tue Jan 6, 2026 = PP1 2026
        const CYCLE_DAYS = 14;
        const PERIOD_END_TO_PAYDAY = 10;

        // Whole "day numbers" (days since 1970-01-01 UTC): immune to time of day and DST
        const MS_PER_DAY = 86400000;
        const dayNum = (y, m, d) => Date.UTC(y, m - 1, d) / MS_PER_DAY;
        const toDate = n => new Date(n * MS_PER_DAY);
        const fmt = (n, opts) => toDate(n).toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, opts));
        const anchor = dayNum(ANCHOR_PAYDAY.y, ANCHOR_PAYDAY.m, ANCHOR_PAYDAY.d);

        const paydayOnOrAfter = n => anchor + Math.ceil((n - anchor) / CYCLE_DAYS) * CYCLE_DAYS;

        function payInfo(fromDay) {
            const payday = paydayOnOrAfter(fromDay);
            const year = toDate(payday).getUTCFullYear();
            const periodEnd = payday - PERIOD_END_TO_PAYDAY;
            return {
                payday,
                number: (payday - paydayOnOrAfter(dayNum(year, 1, 1))) / CYCLE_DAYS + 1,
                periodStart: periodEnd - 13,
                periodEnd,
                daysUntil: payday - fromDay,
            };
        }

        defineModule({
            id: 'payday',
            name: 'Next payday',
            description: 'Worksheet View: the next payday, the pay period it covers, and a countdown.',
            pages: [wmtPage('Views/WorksheetView')],
            settings: [
                { key: 'color', label: 'Box color', type: 'color', default: '#c3e6cb' },
            ],
            run(ctx) {
                const header = document.querySelector('#WorksheetViewHeader h2');
                if (!header) return;

                addStyle(`
                    #wmtt-payday { float: left; width: 45%; border: 1px solid #8fd19e; border-collapse: collapse;
                                   background-color: ${ctx.settings.color}; }
                    #wmtt-payday th, #wmtt-payday td { padding: .25rem; text-align: left; }
                    #wmtt-payday td { font-size: .8em; }
                    #wmtt-payday .wmtt-countdown { font-weight: bold; }
                    #wmtt-payday.wmtt-is-payday { background-color: #ffe08a; border-color: #e0b400; }
                `);

                const now = new Date();
                const info = payInfo(dayNum(now.getFullYear(), now.getMonth() + 1, now.getDate()));
                const short = n => fmt(n, { month: 'short', day: 'numeric', year: 'numeric' });
                const countdown = info.daysUntil === 0 ? 'Payday is today!'
                    : info.daysUntil === 1 ? 'Tomorrow' : `${info.daysUntil} days`;

                const table = h('table', { id: 'wmtt-payday', class: info.daysUntil === 0 ? 'wmtt-is-payday' : '' });
                const row = table.insertRow();
                row.append(
                    h('th', { scope: 'row' }, fmt(info.payday, { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' })),
                    h('td', {}, `Pay Period ${info.number}:`, h('br'), `${short(info.periodStart)} – ${short(info.periodEnd)}`));
                table.insertRow().append(h('td', { colSpan: 2, class: 'wmtt-countdown' }, countdown));
                header.before(table);
            },
        });
    }

    // ── Hide Print button ─────────────────────────────────────────────────────
    defineModule({
        id: 'hidePrint',
        name: 'Hide Print button',
        description: 'Worksheet View: hides the Print button next to the date.',
        pages: [wmtPage('Views/WorksheetView')],
        run() {
            addStyle('#WorksheetViewHeader > tbody > tr > td.noprint { display: none; }');
        },
    });

    // ── Hide ? ────────────────────────────────────────────────────────────────
    defineModule({
        id: 'hideHelp',
        name: 'Hide ?',
        description: 'Every WMT page: hides the small help "?" icons. The Help menu isn\'t affected.',
        pages: [hostPage(WMT_HOST)],
        run() {
            // Each one is <a href="javascript:helpwin=window.open(...)"><img src="/images/help.gif"></a>
            addStyle('a[href*="helpwin" i], img[src*="help.gif" i] { display: none !important; }');
        },
    });

    // ── Hide unused Mid Day ───────────────────────────────────────────────────
    defineModule({
        id: 'hideMidDay',
        name: 'Hide unused Mid Day',
        description: 'Worksheet View: hides the Mid Day column in the staffing counts at the top when its guideline is 0 and nobody is working it.',
        pages: [wmtPage('Views/WorksheetView')],
        run() {
            // Rows: shift names, guideline (minimum), actual count (blank when nobody is on it)
            const counts = document.getElementById('tblTopGuidelines');
            if (!counts || counts.rows.length < 2) return;
            const column = [...counts.rows[0].cells].findIndex(c => textOf(c).toLowerCase() === 'mid day');
            if (column === -1) return;
            const [, guideline, actual] = [...counts.rows].map(r => textOf(r.cells[column]));
            if (guideline !== '0' || (actual && actual !== '0')) return;
            for (const row of counts.rows) row.cells[column].style.display = 'none';
        },
    });

    // ── Mobile layout (Worksheet View) ─────────────────────────────────────────
    {
        // The dashboard's sections, by the short names used in the "Table order" setting
        const SECTIONS = {
            shifts: 'ScheduledShifts', rdo: 'ControllersOnRDO', requests: 'tblShiftChange', swaps: 'tblXTECTE',
            sup: 'tblSupRequests', notes: 'ShiftNotesForDay', detail: 'ControllersOnDetailShifts',
            ot: 'ControllersOnOTShifts', brief: 'TeamBrief', furlough: 'ControllersOnFurlough',
        };
        const DEFAULT_ORDER = ['shifts', 'rdo', 'requests', 'swaps', 'sup', 'notes', 'detail', 'ot', 'brief', 'furlough'];

        // The dashboard is two columns of loose headings ("OT", a help icon, <br>)
        // each followed by its table. Wrap every heading + table in its own box so the
        // boxes can be reordered on phones. On desktop the boxes look the same as before.
        function wrapSections(dashboard) {
            for (const column of dashboard.rows[0].cells) {
                let pending = [];
                for (const node of [...column.childNodes]) {
                    pending.push(node);
                    if (node.nodeName === 'TABLE' && node.id) {
                        const box = h('div', { class: 'wmtt-section', 'data-section': node.id });
                        node.before(box);
                        box.append(...pending);
                        pending = [];
                    }
                }
            }
        }

        defineModule({
            id: 'mobileWorksheet',
            name: 'Mobile layout',
            description: 'Worksheet View on narrow screens like phones: one column instead of side by side, ' +
                         'the 14 days in two rows, a cleaner header and menu, and the tables in the order you choose.',
            pages: [wmtPage('Views/WorksheetView')],
            settings: [
                { key: 'maxWidth', label: 'Use when the screen is at most (px) wide', type: 'number', default: MOBILE_MAX_WIDTH, min: 0, step: 10,
                  placeholder: 'blank = always', help: 'Phones are about 360–430 px wide, tablets 768–1024. Blank = always use it.' },
                { key: 'order', label: 'Table order', type: 'list', default: DEFAULT_ORDER,
                  help: 'Comma separated, top to bottom: ' + Object.keys(SECTIONS).join(', ') +
                        '. Tables you leave out go at the end.' },
            ],
            run(ctx) {
                const dashboard = document.getElementById('WorksheetViewDashBoard');
                if (dashboard) wrapSections(dashboard);

                // Each box's place in the list (unlisted ones after, in page order)
                const order = ctx.settings.order.map(k => k.trim().toLowerCase());
                document.querySelectorAll('.wmtt-section').forEach(box => {
                    const key = Object.keys(SECTIONS).find(k => SECTIONS[k] === box.dataset.section);
                    const place = order.indexOf(key);
                    box.style.order = place === -1 ? 100 : place;   // only matters on phones (flex layout below)
                });

                const css = `
                    body { -webkit-text-size-adjust: 100%; }

                    /* ---- Header and menu ----
                       WMT draws them with fixed-size images (a 129px banner strip and corner
                       pieces) that break up once the text wraps. Use plain colors instead. */
                    table[background*="center.jpg"], table[background*="center2.jpg"] { background: none !important; }
                    table[background*="center.jpg"] > tbody > tr > td:first-child,
                    table[background*="center.jpg"] > tbody > tr > td:last-child,
                    table[background*="center2.jpg"] > tbody > tr > td:first-child,
                    table[background*="center2.jpg"] > tbody > tr > td:last-child,
                    td[background*="shadow"] { display: none; }
                    td.title[colspan] { height: auto !important; padding: 10px 12px !important; border-radius: 6px 6px 0 0;
                                        background: linear-gradient(#4a9af0, #1b63c6); }
                    td.title table td { display: block; width: auto !important; white-space: normal !important;
                                        padding: 0 !important; text-indent: 0; }
                    td.title table td.title { font-size: 22px; }
                    td.title table td.footer { font-size: 12px; padding-top: 2px !important; }
                    td.mainlevel-nav { height: auto !important; padding: 6px 4px 4px; background: #eef2f7;
                                       border: 1px solid #d3dbe5; border-top: 0; }
                    /* Menu: an even grid of buttons, two rows on a phone */
                    #chromemenu ul { display: grid !important; grid-template-columns: repeat(var(--wmtt-menu-cols, 5), 1fr);
                                     gap: 4px; height: auto !important; }
                    #chromemenu ul li { display: block !important; float: none !important; }
                    #chromemenu ul li a { float: none !important; display: block; padding: 7px 2px !important; text-align: center;
                                          font-size: 11px !important; color: #1b4f8a !important; background: #fff !important;
                                          border: 1px solid #c9d3df; border-radius: 4px; white-space: nowrap; }
                    table[background*="center2.jpg"] { background: #1b63c6 !important; border-radius: 4px; margin-top: 8px; }

                    /* ---- Top of the page ---- */
                    #WorksheetViewHeader, #WorksheetViewHeader > tbody, #WorksheetViewHeader > tbody > tr,
                    #WorksheetViewHeader > tbody > tr > td { display: block; width: 100% !important; box-sizing: border-box; }
                    #WorksheetViewHeader > tbody > tr > td { margin-bottom: 8px; }
                    #wmtt-payday { float: none !important; width: 100% !important; margin-bottom: 8px; }
                    #tblTopGuidelines { width: 100% !important; margin: 0 !important; }

                    /* 14 days → two rows of 7 */
                    #WorksheetViewDayStrip { width: 100% !important; }
                    #WorksheetViewDayStrip > tbody > tr { display: flex; flex-wrap: wrap; }
                    #WorksheetViewDayStrip > tbody > tr > td { flex: 0 0 calc(100% / 7); min-width: 0; box-sizing: border-box;
                                                               padding: 4px 0; font-size: .75em; overflow-wrap: anywhere; }

                    /* ---- Tables: one column, in the chosen order ----
                       The two column cells step aside (display: contents) so every section
                       box becomes an item of one list that "order" can rearrange. */
                    #WorksheetViewDashBoard, #WorksheetViewDashBoard > tbody { display: block; width: 100% !important; }
                    #WorksheetViewDashBoard > tbody > tr { display: flex; flex-direction: column; }
                    #WorksheetViewDashBoard > tbody > tr > td { display: contents; }
                    #WorksheetViewDashBoard > tbody > tr > td > br { display: none; }
                    .wmtt-section { margin-bottom: 14px; }
                    .wmtt-section > br:first-child { display: none; }
                    #WorksheetViewDashBoard table { width: 100% !important; }
                    /* Long words in OT reasons and notes may break instead of widening the page */
                    #ControllersOnOTShifts td td:nth-child(4), #ShiftNotesForDay td { overflow-wrap: anywhere; }
                    /* Wide Requests tables scroll inside themselves (capped, or they'd widen the page) */
                    #tblShiftChange, #tblXTECTE, #tblSupRequests { display: block; overflow-x: auto; max-width: calc(100vw - 24px); }

                    /* Anything still sticking out sideways (even invisible, like WMT's closed
                       menu dropdowns) makes phone browsers start zoomed out. Clip it instead. */
                    html, body { overflow-x: hidden !important; max-width: 100%; }
                    .dropmenudiv:not([style*="visible"]) { left: 0 !important; }
                `;
                const maxWidth = ctx.settings.maxWidth;
                addStyle(maxWidth ? `@media (max-width: ${maxWidth}px) { ${css} }` : css);

                // WMT's page says width=device-width but not initial-scale=1, so phones
                // are free to open it zoomed out. Asking for 100% makes it open fitted to
                // the screen; pinch-zoom still works. Desktop browsers ignore this tag.
                let viewport = document.querySelector('meta[name="viewport"]');
                if (!viewport) viewport = document.head.appendChild(h('meta', { name: 'viewport' }));
                viewport.setAttribute('content', 'width=device-width, initial-scale=1');
            },
        });
    }

    // ── Hide menu buttons ─────────────────────────────────────────────────────
    defineModule({
        id: 'hideMenuButtons',
        name: 'Hide menu buttons',
        description: 'Every WMT page: hides menu bar buttons you don\'t use. On phones only, unless you choose desktop too. ' +
                     `The ${APP_NAME} button always stays, so you can get back to these settings.`,
        pages: [hostPage(WMT_HOST)],
        settings: [
            { key: 'buttons', label: 'Hide these buttons', type: 'list',
              default: ['Help', 'Bidding', 'Settings', 'Reports', 'Logout'],
              help: 'Comma separated, as written on the button, e.g. Home, Logout, Requests, Views, Reports, Settings, Bidding, Help.' },
            { key: 'desktopToo', label: 'Hide on desktop too', type: 'checkbox', default: false,
              help: `Off: hidden only on screens narrower than the Mobile layout width (${MOBILE_MAX_WIDTH} px unless you changed it).` },
        ],
        run(ctx) {
            const hide = new Set(ctx.settings.buttons.map(b => b.trim().toLowerCase()));
            const items = [...document.querySelectorAll('#chromemenu ul > li')];
            if (!items.length || !hide.size) return;

            let shown = 0;
            for (const li of items) {
                const label = textOf(li).toLowerCase();
                if (hide.has(label) && !li.querySelector('#wmtt-menu-link')) li.classList.add('wmtt-menu-hidden');
                else shown++;
            }
            // The phone menu grid (Mobile layout) uses this to fill its rows evenly
            document.querySelector('#chromemenu ul').style.setProperty('--wmtt-menu-cols', String(Math.min(shown, 5)));

            const rule = '#chromemenu ul > li.wmtt-menu-hidden { display: none !important; }';
            const maxWidth = store.get(settingKey('mobileWorksheet', 'maxWidth'), MOBILE_MAX_WIDTH);
            addStyle(ctx.settings.desktopToo || !maxWidth ? rule : `@media (max-width: ${maxWidth}px) { ${rule} }`);
        },
    });

    // ── Highlight my initials (Worksheet View) ───────────────────────────────
    {
        // The page decorates initials: "XY$" (OT), "(YZ)" (supervisor),
        // "(XZ-OM)" (role suffix), plus trailing &nbsp;. Reduce to bare initials.
        const bareInitials = text => text.replace(/[\s\u00a0$()]/g, '').split('-')[0];

        defineModule({
            id: 'worksheetInitials',
            name: 'Highlight my initials',
            description: 'Worksheet View: your initials in bold, and any row with them in color. ' +
                         'On your RDO the whole RDO table is colored instead, with your initials in white. ' +
                         'In the INI column of Requests, only that cell is colored. ' +
                         'Notes are colored if your initials are anywhere in them. OT reasons are skipped.',
            pages: [wmtPage('Views/WorksheetView')],
            settings: [
                { key: 'rowColor', label: 'Row color', type: 'color', default: '#d4edda' },
                { key: 'textColor', label: 'Initials text color', type: 'text', default: '',
                  placeholder: 'blank = unchanged, or e.g. #155724' },
            ],
            run(ctx) {
                const dashboard = document.getElementById('WorksheetViewDashBoard');
                if (!dashboard || !ctx.initials) return;
                const me = ctx.initials;
                const { rowColor, textColor } = ctx.settings;

                addStyle(`
                    .wmtt-me { font-weight: bold !important; ${textColor ? `color: ${textColor} !important;` : ''} }
                    tr.wmtt-me-row > td, tr.wmtt-me-row > th, .wmtt-me-solo { background-color: ${rowColor} !important; }
                    /* My RDO: colors inverted, so the table stands out and my initials are easy to find in it */
                    table.wmtt-my-rdo > tbody > tr > td { background-color: ${rowColor} !important; }
                    table.wmtt-my-rdo .wmtt-me-solo { background-color: #fff !important; padding: 1px 5px; border-radius: 3px; }
                `);

                // Rows with several columns turn green. Single-cell lists (RDO,
                // Team Brief) hold everyone in one row, so only your entry does.
                // Same for the INI column of the Requests tables: there you only
                // processed someone else's request, so the row isn't about you.
                const mark = el => {
                    el.classList.add('wmtt-me');
                    const row = el.closest('tr');
                    const cell = el.closest('td, th');
                    const heading = row && cell && textOf(row.closest('table').rows[0].cells[cell.cellIndex]);
                    if (heading === 'INI') cell.classList.add('wmtt-me-solo');
                    else if (row && row.cells.length > 1) row.classList.add('wmtt-me-row');
                    else el.classList.add('wmtt-me-solo');
                };

                // Innermost elements whose whole text is your initials
                dashboard.querySelectorAll('a, td, th, div, span').forEach(el => {
                    if (el.closest('#ShiftNotesForDay')) return;   // free text, handled below
                    if (!el.children.length && bareInitials(el.textContent) === me) mark(el);
                });

                // Notes: my initials as a whole word anywhere in the text, e.g.
                // "XY - OT List Exhausted" or "YZ working OT for XY."
                const notes = document.getElementById('ShiftNotesForDay');
                if (notes) {
                    const word = new RegExp(`\\b(${escapeRe(me)})\\b`);
                    const walker = document.createTreeWalker(notes, NodeFilter.SHOW_TEXT);
                    const hits = [];
                    while (walker.nextNode()) if (word.test(walker.currentNode.nodeValue)) hits.push(walker.currentNode);
                    hits.forEach(node => {
                        node.parentElement.closest('tr').classList.add('wmtt-me-row');
                        // split() keeps the captured initials, so every second part is a match
                        node.replaceWith(...node.nodeValue.split(word).map((part, i) =>
                            i % 2 ? h('span', { class: 'wmtt-me' }, part) : part));
                    });
                }
                const rdo = document.getElementById('ControllersOnRDO');
                if (rdo && rdo.querySelector('.wmtt-me')) rdo.classList.add('wmtt-my-rdo');

                // Team Brief is one line of text: " - XY - YZ - XZ - "
                const brief = document.querySelector('#TeamBrief td div');
                if (brief) {
                    const parts = brief.textContent.split(/(\s*-\s*)/);
                    if (parts.some(p => p.trim() === me)) {
                        brief.replaceChildren(...parts.map(p => p.trim() === me
                            ? h('span', { class: 'wmtt-me wmtt-me-solo' }, p)
                            : document.createTextNode(p)));
                    }
                }
            },
        });
    }

    // ── Border around my shift (Worksheet View) ──────────────────────────────
    {
        defineModule({
            id: 'myShift',
            name: 'Border around my shift',
            description: 'Worksheet View: a solid border in Scheduled Shifts around everyone working the same shift as you ' +
                         '(day, swing or MID), and around your shift\'s column in the staffing counts at the top. Nothing shows on your days off.',
            pages: [wmtPage('Views/WorksheetView')],
            settings: [
                { key: 'swingStartHour', label: 'Swing starts at or after hour', type: 'number', default: SWING_START_HOUR, min: 0, max: 23, step: 1,
                  help: 'Earlier shifts are days. MIDs use the Calendar export\'s "MID starts at or after hour". The Shift timeline uses this too.' },
                { key: 'color', label: 'Border color', type: 'color', default: '#000000' },
            ],
            run(ctx) {
                const table = document.getElementById('ScheduledShifts');
                if (!table || !ctx.initials) return;

                // Initials as the page shows them: "XY", "XY$" (OT), "(XY)", "(XY-OM)"
                const hasMe = el => [...el.querySelectorAll('a')]
                    .some(a => a.textContent.replace(/[\s\u00a0$()]/g, '').split('-')[0] === ctx.initials);

                // My shift, from Scheduled Shifts, or from Detail when I'm listed there instead
                const rows = [...table.tBodies[0].rows];
                const detail = [...document.querySelectorAll('#ControllersOnDetailShifts table tr')];
                const mine = rows.find(hasMe);
                const onDetail = !mine && detail.find(hasMe);
                const myShift = mine ? shiftOf(textOf(mine.cells[0])) : onDetail ? shiftOf(textOf(onDetail.cells[1])) : null;
                if (!myShift) return;

                // Draws one box around a block of cells, given as rows of cells
                const drawBox = block => block.forEach((cells, r) => cells.forEach((cell, c) => {
                    cell.classList.add('wmtt-box');
                    if (r === 0) cell.classList.add('wmtt-box-top');
                    if (r === block.length - 1) cell.classList.add('wmtt-box-bottom');
                    if (c === 0) cell.classList.add('wmtt-box-left');
                    if (c === cells.length - 1) cell.classList.add('wmtt-box-right');
                }));

                // Scheduled Shifts: each unbroken run of rows on my shift (normally just one run)
                const boxShifts = () => {
                    table.querySelectorAll('.wmtt-box').forEach(cell =>
                        cell.classList.remove('wmtt-box', 'wmtt-box-top', 'wmtt-box-right', 'wmtt-box-bottom', 'wmtt-box-left'));
                    let run = [];
                    for (const row of [...table.tBodies[0].rows, null]) {
                        if (row && shiftOf(textOf(row.cells[0])) === myShift) run.push([...row.cells]);
                        else if (run.length) { drawBox(run); run = []; }
                    }
                };
                boxShifts();
                document.addEventListener('wmtt:shift-rows-changed', boxShifts);   // sent by Check As Published

                // Staffing counts at the top (Day | Mid Day | Swing | Mid): my shift's column
                const counts = document.getElementById('tblTopGuidelines');
                const column = counts ? [...counts.rows[0].cells].findIndex(c => textOf(c).toLowerCase() === myShift) : -1;
                if (column !== -1) drawBox([...counts.rows].map(r => [r.cells[column]]));

                // The tables keep their own look: each cell has a 1px border with 2px gaps between
                // cells. The box is drawn on top by a layer in each cell that reaches 3px outward,
                // over the cell's border and the gap, so the pieces join into one solid line.
                const line = `3px solid ${ctx.settings.color}`;
                addStyle(`
                    .wmtt-box { position: relative; }
                    .wmtt-box::before { content: ""; position: absolute; top: -3px; right: -3px; bottom: -3px; left: -3px;
                                        pointer-events: none; }
                    .wmtt-box-top::before { border-top: ${line}; }
                    .wmtt-box-right::before { border-right: ${line}; }
                    .wmtt-box-bottom::before { border-bottom: ${line}; }
                    .wmtt-box-left::before { border-left: ${line}; }
                `);
            },
        });
    }

    // ── Check As Published and Get Mid Crew (Worksheet View) ─────────────────
    // Both read another WMT schedule page in the background, so they share the helpers below.
    {
        const PUBLISHED = { path: '/Views/ScheduleAsPublished', name: 'As Published' };
        const LIVE = { path: '/Views/ScheduleView', name: 'Schedule View' };
        const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
                        'september', 'october', 'november', 'december'];

        // ---- Getting the page, without leaving this one ----
        async function request(page, path, options) {
            let res;
            try {
                res = await fetch(new URL(path, location.origin).href, Object.assign({ credentials: 'same-origin' }, options));
            } catch (err) {   // no connection, or signed out (WMT sends you to the sign-in site, which blocks this)
                throw new Error(`couldn't reach the ${page.name} page. Reload this page to make sure you're still signed in.`);
            }
            if (!res.ok) throw new Error(`the ${page.name} page answered with an error (${res.status}).`);
            const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
            if (!doc.getElementById('formScheduleView')) {
                throw new Error(`couldn't read the ${page.name} page. Reload this page to make sure you're still signed in.`);
            }
            return doc;
        }

        // Both pages have the same pay period / area form as the worksheet. WMT remembers the selection for
        // your whole sign-in, not per page, so always ask for what the worksheet is showing: anything else
        // has to be put back afterwards (see getMidCrew).
        async function getPage(page, payPeriod, area) {
            const field = (doc, name) => doc.querySelector(`#formScheduleView select[name="${name}"]`);
            const matches = doc => field(doc, 'PayPeriodId')?.value === payPeriod && field(doc, 'AreaId')?.value === area;

            let doc = await request(page, page.path);
            if (matches(doc)) return doc;
            for (const [name, value, what] of [['PayPeriodId', payPeriod, 'pay period'], ['AreaId', area, 'area']]) {
                if (![...(field(doc, name)?.options || [])].some(o => o.value === value)) {
                    throw new Error(`WMT's ${page.name} page doesn't have this ${what}.`);
                }
            }
            const form = doc.getElementById('formScheduleView');
            doc = await request(page, form.getAttribute('action'), {
                method: 'POST',
                body: new URLSearchParams({
                    PayPeriodId: payPeriod, AreaId: area,
                    __RequestVerificationToken: form.querySelector('[name="__RequestVerificationToken"]')?.value || '',
                }),
            });
            if (!matches(doc)) throw new Error('WMT returned a different pay period or area, so it wasn\'t used.');
            return doc;
        }

        // ---- Reading it ----
        // Where a schedule code puts someone in Scheduled Shifts. null = not there: day off, leave
        // ("A<0600>"), detail ("D0700", "@D0730"), or a code this doesn't know.
        //   "0600" CPC   "T0645" Dev   "C1430" Sup, as "(XY)"   "N2130OM" Sup, as "(XY-OM)"   "1500$" as "XY$"
        function placeOf(initials, code, isSup) {
            const m = code.match(/^([CT]?)([NSMX]?\d{4})(OM)?([$^!]?)$/);
            if (!m) return null;
            const [, role, shift, om, pay] = m;
            const label = om ? `(${initials}-OM)` : role === 'C' ? `(${initials})` : initials;
            return {
                shift, text: label + pay,
                column: om || role === 'C' || isSup ? 1 : role === 'T' ? 3 : 2,
                kind: om || isSup ? 'SUP' : role === 'T' ? 'DEV' : 'CPC',   // a CIC ("C1430") is listed under Sup, but is a CPC
            };
        }

        // The whole pay period, boiled down to what's needed (and small enough to save):
        //   dates:  ["12/27/2026", ...]            the 14 days
        //   people: [["XY", 3, ["0600", ...]]]     initials, group, and a code per day. The grid lists
        //                                          people in groups, with the dates repeated in between
        //   counts: { swing: ["7", ...], ... }     staffing per day
        function readSchedule(doc) {
            const rows = [...doc.querySelectorAll('#tblPayPeriodStatus tr')].filter(r => r.cells.length >= 15);
            const days = row => [...row.cells].slice(1, 15).map(textOf);
            const dateOf = text => (text.match(/\d{2}\/\d{2}\/\d{4}$/) || [''])[0];
            const dates = rows.length ? days(rows[0]).map(dateOf) : [];
            const people = [], counts = {};
            let group = 0;
            for (const row of rows) {
                const first = textOf(row.cells[0]), codes = days(row);
                const count = first.toLowerCase().replace('-', ' ');
                if (dateOf(codes[0])) group++;
                else if (/^\S+ - /.test(first)) people.push([first.split(' - ')[0], group, codes]);
                else if (['day', 'mid day', 'swing', 'mid'].includes(count)) counts[count] ??= codes.map(c => c || '0');
            }
            return { dates, people, counts };
        }

        // One day of it. The date has to be there, year included, so a schedule for the wrong
        // pay period can never be used.
        function dayOf(schedule, date) {
            const i = schedule.dates.indexOf(date);
            if (i === -1) throw new Error(`${date} isn't on the schedule WMT returned.`);
            return {
                people: schedule.people.map(([initials, group, codes]) => ({ initials, group, code: codes[i] })),
                counts: Object.fromEntries(Object.entries(schedule.counts).map(([name, perDay]) => [name, perDay[i]])),
            };
        }

        // ---- Saving it, so each pay period is downloaded only once ----
        // A published schedule doesn't change. Kept: the previous pay period, the current one, and
        // future ones. The previous one ended 1 to 14 days ago, so anything that ended before that goes.
        const DAYS_KEPT_AFTER_END = 14;
        const dayNumber = mdy => { const [m, d, y] = mdy.split('/').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };

        function savedSchedules(ctx) {
            const now = new Date();
            const today = (textOf(document.getElementById('lblMenuTodaysDateValue')).match(/\d{2}\/\d{2}\/\d{4}/) ||
                           [`${now.getMonth() + 1}/${now.getDate()}/${now.getFullYear()}`])[0];
            const isKept = schedule => dayNumber(today) - dayNumber(schedule.dates[13]) <= DAYS_KEPT_AFTER_END;

            const all = ctx.settings.keep ? ctx.data.get('schedules', {}) : {};
            const kept = Object.fromEntries(Object.entries(all).filter(([, schedule]) => isKept(schedule)));
            // Clean up what's too old, or everything when saving is turned off
            if (Object.keys(kept).length !== Object.keys(ctx.data.get('schedules', {})).length) ctx.data.set('schedules', kept);
            return {
                get: key => kept[key],
                add(key, schedule) {
                    if (!ctx.settings.keep || !isKept(schedule)) return;
                    // Read again first: another tab may have saved one in the meantime
                    ctx.data.set('schedules', Object.assign({}, ctx.data.get('schedules', {}), { [key]: schedule }));
                },
            };
        }

        // Initials as the worksheet shows them: "XY", "XY$" (OT), "(XY)", "(XY-OM)"
        const bare = el => el.textContent.replace(/[\s\u00a0$^!()]/g, '').split('-')[0];

        // Which groups of the grid are supervisors. It doesn't say, but it lists them as a group of their own:
        // one that holds a supervisor known from the worksheet, or anyone with an OM code.
        function supervisorGroups(people) {
            const sups = new Set([...document.querySelectorAll('#tblSupRequests tr')].map(r => bare(r.cells[0])));
            for (const a of document.querySelectorAll('#ScheduledShifts a')) {
                if (a.closest('td').cellIndex === 1 && !a.textContent.includes('(')) sups.add(bare(a));
            }
            return new Set(people.filter(p => sups.has(p.initials) || /\dOM/.test(p.code)).map(p => p.group));
        }

        // A shift's place in the worksheet's order, in minutes: MIDs first ("M2130" = -150), then by time
        function shiftOrder(shift) {
            const m = shift.match(/(\d{2})(\d{2})/);
            if (!m) return -Infinity;
            const midStart = store.get(settingKey('calendarExport', 'midStartHour'), MID_START_HOUR) ?? MID_START_HOUR;
            return Number(m[1]) * 60 + Number(m[2]) - (Number(m[1]) >= midStart ? 1440 : 0);
        }
        const isMidShift = shift => shiftOrder(shift) < MID_END_HOUR * 60;

        // What the worksheet is showing: pay period and area from its form, and the day from its title
        function selection() {
            return ['PayPeriodId', 'AreaId'].map(name => {
                const field = document.querySelector(`#formWorksheetViewFilterDropDown select[name="${name}"]`);
                if (!field) throw new Error("couldn't tell which pay period and area this page is showing.");
                return field.value;
            });
        }
        function viewedDate() {
            const m = textOf(document.getElementById('lblSelectedDate')).match(/([A-Za-z]+) (\d{1,2}), (\d{4})/);
            const month = m ? MONTHS.indexOf(m[1].toLowerCase()) + 1 : 0;
            if (!month) throw new Error("couldn't tell which day this page is showing.");
            return `${String(month).padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
        }

        defineModule({
            id: 'checkPublished',
            name: 'Check As Published',
            description: 'Worksheet View: a button under the staffing counts that compares the day you\'re viewing with the schedule as it was published. ' +
                         'Published counts appear in parentheses where they differ, and anyone no longer on their published shift is added back there, crossed out.',
            pages: [wmtPage('Views/WorksheetView')],
            settings: [
                { key: 'auto', label: 'Check automatically', type: 'checkbox', default: false,
                  help: 'Compares every time Worksheet View opens, without clicking the button.' },
                { key: 'keep', label: 'Save published schedules', type: 'checkbox', default: true,
                  help: 'Downloads each pay period only once, by saving its initials and shift codes in this browser. ' +
                        'Older than the previous pay period are deleted. Turning this off deletes them all.' },
            ],
            run(ctx) {
                const table = document.getElementById('ScheduledShifts');
                const counts = document.getElementById('tblTopGuidelines');
                if (!table) return;

                addStyle(`
                    .wmtt-pub-bar { margin: 6px 0; text-align: right; }
                    .wmtt-pub-bar button { cursor: pointer; padding: 3px 10px; font: 12px Arial, sans-serif; }
                    .wmtt-pub-bar span { display: block; margin-top: 3px; font-size: 11px; color: #555; }
                    .wmtt-pub-out { color: #777; margin: 0 4px 0 2px; white-space: nowrap; }
                    .wmtt-pub-out s { font-style: italic; }
                    .wmtt-pub-out b { color: #333; }   /* arrow */
                    .wmtt-pub-count { font-style: italic; color: #555; }
                `);
                const button = h('button', { type: 'button', onclick: () => (undo ? hide() : check(false)) }, 'Check As Published');
                const status = h('span');
                (counts || table)[counts ? 'after' : 'before'](h('div', { class: 'wmtt-pub-bar noprint' }, button, status));

                const saved = savedSchedules(ctx);
                let undo = null;      // list of functions that take the comparison off the page again
                let published = null; // kept after the first check, so showing it again is instant

                async function check(automatic) {
                    button.disabled = true;
                    button.textContent = 'Checking…';
                    try {
                        published = published || dayOf(await getSchedule(), viewedDate());
                        undo = [];
                        const changed = showShifts();
                        showCounts();
                        document.dispatchEvent(new Event('wmtt:shift-rows-changed'));
                        // "7 CPC and 1 DEV no longer on published shift"
                        const parts = ['CPC', 'DEV', 'SUP'].filter(k => changed[k]).map(k => `${changed[k]} ${k}`);
                        status.textContent = parts.length
                            ? `${parts.join(', ').replace(/, ([^,]*)$/, ' and $1')} no longer on published shift`
                            : 'Everyone is on their published shift';
                    } catch (err) {
                        // No pop-up on every page load: an automatic check just says so under the button
                        if (automatic) status.textContent = `Not checked: ${err.message}`;
                        else ctx.notice(err.message, { kind: 'warn' });
                    } finally {
                        button.disabled = false;
                        button.textContent = undo ? 'Hide As Published' : 'Check As Published';
                    }
                }

                if (ctx.settings.auto) check(true);

                // The published pay period on screen: the saved copy, or else from WMT
                async function getSchedule() {
                    const [payPeriod, area] = selection();
                    const key = `${area}/${payPeriod}`;
                    const copy = saved.get(key);
                    if (copy && copy.dates.includes(viewedDate())) return copy;

                    const doc = await getPage(PUBLISHED, payPeriod, area);
                    const schedule = readSchedule(doc);
                    // Save it only if it's complete, for the day on screen, and really published (it has a published date)
                    const isPublished = /\d/.test(textOf(doc.getElementById('lblPublishedDate')));
                    if (isPublished && schedule.people.length && schedule.dates.length === 14 && schedule.dates.every(Boolean) &&
                        schedule.dates.includes(viewedDate())) {
                        saved.add(key, schedule);
                    }
                    return schedule;
                }

                function hide() {
                    undo.forEach(f => f());
                    undo = null;
                    status.textContent = '';
                    button.textContent = 'Check As Published';
                    document.dispatchEvent(new Event('wmtt:shift-rows-changed'));
                }

                // Adds people back to the shift they were published on; returns how many of each kind
                function showShifts() {
                    const rowOf = shift => [...table.tBodies[0].rows].find(r => textOf(r.cells[0]) === shift);
                    const now = new Map();   // initials -> where they are today
                    for (const a of document.querySelectorAll('#ControllersOnRDO a[href*="empid"]')) now.set(bare(a), 'RDO');
                    for (const row of document.querySelectorAll('#ControllersOnDetailShifts table tr')) {
                        const a = row.querySelector('a');
                        if (a) now.set(bare(a), `Detail ${textOf(row.cells[1])}`);
                    }
                    for (const a of table.querySelectorAll('a')) now.set(bare(a), textOf(a.closest('tr').cells[0]));

                    const supGroups = supervisorGroups(published.people);
                    const changed = { CPC: 0, DEV: 0, SUP: 0 };
                    for (const p of published.people) {
                        const place = placeOf(p.initials, p.code, supGroups.has(p.group));
                        if (!place || now.get(p.initials) === place.shift) continue;
                        const row = rowOf(place.shift) || addRow(place.shift);
                        const cell = row.cells[place.column];
                        const mark = h('span', { class: 'wmtt-pub-out',
                            title: `${p.initials} was published on ${p.code}. Now: ${now.get(p.initials) || 'not on a shift'}` },
                            h('s', {}, place.text));
                        (cell.querySelector('div') || cell).append(mark);
                        // On another shift now: an arrow, right against the initials, points to its row
                        const newRow = now.has(p.initials) && rowOf(now.get(p.initials));
                        if (newRow) mark.append(h('b', {}, newRow.rowIndex < row.rowIndex ? '↑' : '↓'));
                        undo.push(() => mark.remove());
                        changed[place.kind]++;
                    }
                    return changed;
                }

                // A published shift nobody has now: add its row where WMT would list it (MIDs first, then by time)
                function addRow(shift) {
                    const row = h('tr', {}, [shift, '', '', ''].map(t => h('td', {}, h('div', { style: 'text-align:left;' }, t))));
                    const next = [...table.tBodies[0].rows].find(r => shiftOrder(textOf(r.cells[0])) > shiftOrder(shift));
                    if (next) next.before(row); else table.tBodies[0].append(row);
                    undo.push(() => row.remove());
                    return row;
                }

                // Published count in parentheses before the current one, if they differ: "(8) 7"
                function showCounts() {
                    if (!counts || counts.rows.length < 3) return;
                    [...counts.rows[0].cells].forEach((heading, i) => {
                        const count = published.counts[textOf(heading).toLowerCase()];
                        const cells = [...counts.rows].map(r => r.cells[i]);
                        const hidden = cells[0].style.display === 'none';   // unused Mid Day
                        if (count === undefined || count === (textOf(cells[2]) || '0')) return;   // blank means 0
                        const span = h('span', { class: 'wmtt-pub-count', title: 'As published' }, `(${count}) `);
                        cells[2].prepend(span);
                        undo.push(() => span.remove());
                        if (hidden) {
                            cells.forEach(c => (c.style.display = ''));
                            undo.push(() => cells.forEach(c => (c.style.display = 'none')));
                        }
                    });
                }
            },
        });

        // Everyone on the MID in the night after `date`. WMT lists a MID on the day it ends, so
        // that's the next day's MIDs, taken from the live schedule.
        async function getMidCrew(date) {
            const [payPeriod, area] = selection();
            const [month, day, year] = date.split('/').map(Number);
            const next = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().replace(/^(\d+)-(\d+)-(\d+).*/, '$2/$3/$1');

            let schedule = readSchedule(await getPage(LIVE, payPeriod, area));
            if (!schedule.dates.includes(next)) {
                // The last day of the pay period: the next day is in the next one
                const options = [...document.querySelector('#formWorksheetViewFilterDropDown select[name="PayPeriodId"]').options];
                const after = options[options.findIndex(o => o.value === payPeriod) + 1];
                if (!after) throw new Error("tonight's MID is in the next pay period, which WMT doesn't have yet.");
                try {
                    schedule = readSchedule(await getPage(LIVE, after.value, area));
                } finally {
                    // Put WMT back on the pay period you're viewing, whatever happened
                    await getPage(LIVE, payPeriod, area).catch(() => ui.notice(
                        `Get Mid Crew: WMT may now be on pay period ${after.value}. Choose ${payPeriod} again at the top of the page.`, { kind: 'warn' }));
                }
            }

            const { people } = dayOf(schedule, next);
            const supGroups = supervisorGroups(people);
            const crew = people
                .map(p => Object.assign({ initials: p.initials, name: `${p.initials}: ${p.code}` }, placeOf(p.initials, p.code, supGroups.has(p.group))))
                .filter(p => p.shift && isMidShift(p.shift));
            // Same layout as the worksheet: a row per shift, in its order
            const shifts = [...new Set(crew.map(p => p.shift))]
                .sort((a, b) => shiftOrder(a) - shiftOrder(b) || b.localeCompare(a));   // N2130 before M2130, like WMT
            return shifts.map(shift => ({ shift, people: crew.filter(p => p.shift === shift) }));
        }

        defineModule({
            id: 'midCrew',
            name: 'Get Mid Crew',
            description: 'Worksheet View: a button at the bottom of Scheduled Shifts that lists who is coming in for the MID that night, ' +
                         'without changing the date.',
            pages: [wmtPage('Views/WorksheetView')],
            run(ctx) {
                const table = document.getElementById('ScheduledShifts');
                if (!table) return;

                addStyle(`
                    .wmtt-mid-crew button { cursor: pointer; padding: 3px 10px; font: 12px Arial, sans-serif; }
                    .wmtt-mid-bar { text-align: left; }
                    .wmtt-mid-bar button { margin-right: 8px; }
                    .wmtt-mid-bar span { font-size: 11px; color: #555; }
                    .wmtt-mid-name { font-weight: bold; font-size: 11px; margin-right: 6px; }
                `);
                const button = h('button', { type: 'button', onclick: show }, 'Get Mid Crew');
                const status = h('span');
                // A <tbody> of its own keeps these rows apart from WMT's, for the features that read or box them
                const body = h('tbody', { class: 'wmtt-mid-crew' },
                    h('tr', {}, h('td', { colSpan: 4, class: 'wmtt-mid-bar' }, button, status)));
                table.append(body);

                async function show() {
                    button.disabled = true;
                    button.textContent = 'Getting…';
                    status.textContent = '';
                    try {
                        const date = viewedDate();
                        const night = `the night of ${date.slice(0, 5)}`;
                        const shifts = await getMidCrew(date);
                        // Colored like the rest of the page, if those features are on
                        const favorites = store.get(settingKey('favorites', 'initials'), []).map(i => i.trim().toUpperCase());
                        const rows = shifts.map(({ shift, people }) => h('tr', { class: people.some(p => p.initials === ctx.initials) ? 'wmtt-me-row' : '' },
                            [0, 1, 2, 3].map(column => h('td', { style: 'text-align:left' }, column === 0 ? shift
                                : people.filter(p => p.column === column).map(p => h('span', { title: p.name,
                                    class: `wmtt-mid-name${p.initials === ctx.initials ? ' wmtt-me' : favorites.includes(p.initials) ? ' wmtt-fav' : ''}` }, p.text))))));
                        body.append(...rows);
                        if (rows.length) document.dispatchEvent(new CustomEvent('wmtt:mid-crew', { detail: shifts }));   // for the Shift timeline
                        status.textContent = rows.length ? `Coming in ${night}` : `Nobody is scheduled for the MID on ${night}`;
                        if (rows.length) button.remove();   // done; it's back when the page is opened again
                    } catch (err) {
                        ctx.notice(err.message, { kind: 'warn' });
                    } finally {
                        button.disabled = false;
                        button.textContent = 'Get Mid Crew';
                    }
                }
            },
        });
    }

    // ── Shift times (shared by Calendar export and Shift timeline) ───────────
    // Only for a code missing from the legend: the letter picks the length in hours
    const FALLBACK_HOURS = { '': 8, N: 9, S: 7, M: 10, X: 6 };
    // Shift times copied from Views → Shift Legend (F Area, 11/09/2026). Opening
    // the Shift Legend page saves a fresh copy, so this list rarely matters.
    const BUILT_IN_LEGEND = `
        2330=2330-0730 X0530=0530-1130 N0800=0800-1700 N0900=0900-1800 0000=0000-0800 0600=0600-1400
        0700=0700-1500 0800=0800-1600 1330=1330-2130 1500=1500-2300 1600=1600-0000 0630=0630-1430
        0615=0615-1415 1430=1430-2230 S0700=0700-1400 S0800=0800-1500 N1100=1100-2000 1200=1200-2000
        N1300=1300-2200 N1400=1400-2300 N1500=1500-0000 2230=2230-0630 0645=0645-1445 N1200=1200-2100
        S0745=0745-1445 N1230=1230-2130 1300=1300-2100 1000=1000-1800 S0715=0715-1415 S0730=0730-1430
        N1330=1330-2230 S0900=0900-1600 S0000=0000-0700 0900=0900-1700 S1300=1300-2000 2200=2200-0600
        1130=1130-1930 1230=1230-2030 1100=1100-1900 M2130=2130-0730 0730=0730-1530 M1100=1100-2100
        S1200=1200-1900 M0900=0900-1900 M1200=1200-2200 M2100=2100-0700 M1300=1300-2300 M1000=1000-2000
        N1000=1000-1900 M2230=2230-0830 M0000=0000-1000 N0600=0600-1500 N0630=0630-1530 N0730=0730-1630
        M0700=0700-1500 N0700=0700-1600 M0600=0600-1600 N2130=2130-0630 S0615=0615-1315 2130=2130-0530
        0530=0530-1330 S0530=0530-1230 N1130=1130-2030 M1930=1930-0530 N1930=1930-0430 0830=0830-1630
        S0830=0830-1530 1400=1400-2200 1030=1030-1830 M1400=1400-0000 0930=0930-1730
    `;
    const BUILT_IN_REMARKS = {
        '0000': 'No Flex', '0800': 'No Flex', '1600': 'No Flex', N1400: 'No Flex', M1400: 'NO FLEX', '2200': 'OS MID ONLY',
    };
    const OLD_LEGEND_KEY = 'wmtCalendarExport.legend';   // where the stand-alone script kept it
    const LEGEND_DATA = dataKey('calendarExport', 'legend');   // saved from the Shift Legend page by Calendar export

    // "N1230" → 'swing', "0700" → 'day', "M2130" → 'mid'; null when there's no time in the text
    function shiftOf(text) {
        const m = text.match(/(\d{2})\d{2}/);
        if (!m) return null;
        const hour = Number(m[1]);
        const midStart = store.get(settingKey('calendarExport', 'midStartHour'), MID_START_HOUR) ?? MID_START_HOUR;
        const swingStart = store.get(settingKey('myShift', 'swingStartHour'), SWING_START_HOUR) ?? SWING_START_HOUR;
        if (hour >= midStart || hour < MID_END_HOUR) return 'mid';
        return hour >= swingStart ? 'swing' : 'day';
    }

    const pad = n => String(n).padStart(2, '0');
    const toMinutes = t => { const d = t.replace(':', ''); return +d.slice(0, 2) * 60 + +d.slice(2, 4); };

    function parseLegendText(text) {
        const shifts = {};
        for (const item of text.trim().split(/\s+/)) {
            const m = item.match(/^(.+)=(\d{4})-(\d{4})$/);
            if (m) shifts[m[1]] = [toMinutes(m[2]), toMinutes(m[3])];
        }
        return shifts;
    }

    function loadLegend() {
        const legend = { shifts: parseLegendText(BUILT_IN_LEGEND), source: 'built-in list (11/09/2026)' };
        for (const [code, remark] of Object.entries(BUILT_IN_REMARKS)) {
            if (legend.shifts[code]) legend.shifts[code][2] = remark;
        }
        let saved = store.get(LEGEND_DATA, null);
        if (!saved) {   // one-time move from the old stand-alone script
            try { saved = JSON.parse(localStorage.getItem(OLD_LEGEND_KEY) || 'null'); } catch (e) { /* ignore */ }
            if (saved) store.set(LEGEND_DATA, saved);
        }
        if (saved && saved.shifts) {
            Object.assign(legend.shifts, saved.shifts);   // each entry: [start, end, remark]
            legend.source = `your Shift Legend page, saved ${new Date(saved.savedAt).toLocaleDateString()}`;
        }
        return legend;
    }

    // "6" → "0600", "N7" → "N0700", "730" → "0730"
    function normalizeShorthand(code) {
        const m = code.match(/^([NSMX]?)(\d{1,4})$/);
        if (!m) return code;
        return m[1] + (m[2].length <= 2 ? pad(m[2]) + '00' : m[2].padStart(4, '0'));
    }

    function shiftTimes(code, legend) {
        const fromLegend = legend.shifts[code] || legend.shifts[normalizeShorthand(code)];
        if (fromLegend) {
            const [start, end, remark = ''] = fromLegend;
            return { start, length: end > start ? end - start : end + 1440 - start, fromLegend: true, remark };
        }
        const m = normalizeShorthand(code).match(/^([NSMX]?)(\d{2})(\d{2})$/);
        if (!m) return null;
        return { start: +m[2] * 60 + +m[3], length: (FALLBACK_HOURS[m[1]] ?? FALLBACK_HOURS['']) * 60, fromLegend: false };
    }

    // ── Shift timeline (Worksheet View) ───────────────────────────────────────
    defineModule({
        id: 'shiftTimeline',
        name: 'Shift timeline',
        description: 'Worksheet View: a chart at the bottom of the page with everyone in Scheduled Shifts as a bar from start to end, ' +
                     'with approved partial leave marked, and how many CPCs are on shift each hour. Developmentals have a chart of their own. ' +
                     'Get Mid Crew adds that night\'s MID, up to midnight.',
        pages: [wmtPage('Views/WorksheetView')],
        run(ctx) {
            const table = document.getElementById('ScheduledShifts');
            if (!table) return;
            const DAY = 1440;
            const KINDS = [null, 'SUP', 'CPC', 'DEV'];   // by column of Scheduled Shifts
            const bare = text => text.replace(/[\s\u00a0$^!()]/g, '').split('-')[0];
            const clock = min => { const m = ((min % DAY) + DAY) % DAY; return pad(Math.floor(m / 60)) + pad(m % 60); };
            const hoursText = min => `${Math.round(min / 6) / 10} h`;

            // ---- Who works when, in minutes from midnight of the day shown ----
            // A MID is listed on the day it ends, so it starts the evening before (a negative time)
            const legend = loadLegend();
            const midStart = store.get(settingKey('calendarExport', 'midStartHour'), MID_START_HOUR) ?? MID_START_HOUR;
            const people = [];
            for (const row of [...table.tBodies[0].rows].slice(1)) {
                const shift = textOf(row.cells[0]);
                const t = shiftTimes(shift, legend);
                if (!t) continue;
                const start = t.start - (t.start >= midStart * 60 ? DAY : 0);
                [...row.cells].slice(1).forEach((cell, i) => cell.querySelectorAll('a').forEach(a => {
                    people.push({ text: textOf(a), initials: bare(a.textContent), kind: KINDS[i + 1], crew: shiftOf(shift), shift, start, end: start + t.length, off: [], extra: [] });
                }));
            }
            if (!people.length) return;

            // ---- Approved requests with times: "LV 11:30 15:30" takes hours away, "XTE" / "CTE" adds some ----
            for (const row of document.querySelectorAll('#tblShiftChange tr, #tblXTECTE tr, #tblSupRequests tr')) {
                const [who, type, from, to, , status] = [...row.cells].map(textOf);
                const isTime = x => /^\d{2}:\d{2}$/.test(x);
                if (!/^approved/i.test(status) || !isTime(from) || !isTime(to) || !['LV', 'XTE', 'CTE'].includes(type)) continue;
                for (const p of people.filter(x => x.initials === bare(who))) {
                    const length = (toMinutes(to) - toMinutes(from) + DAY) % DAY;
                    // The request has no date: take the day that puts it on (or nearest to) the shift
                    const gap = a => Math.max(p.start - (a + length), a - p.end, 0) * DAY - Math.max(0, Math.min(p.end, a + length) - Math.max(p.start, a));
                    const a = [-DAY, 0, DAY].map(k => toMinutes(from) + k).sort((x, y) => gap(x) - gap(y))[0];
                    if (type === 'LV') {
                        const span = [Math.max(a, p.start), Math.min(a + length, p.end)];
                        if (span[1] > span[0]) p.off.push(span);
                    } else {
                        p.extra.push([a, a + length, type]);
                    }
                }
            }
            // Leave asked for in pieces becomes one stretch
            for (const p of people) {
                p.off.sort((x, y) => x[0] - y[0]);
                p.off = p.off.reduce((all, [a, b]) => {
                    const last = all[all.length - 1];
                    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else all.push([a, b]);
                    return all;
                }, []);
            }
            people.sort((x, y) => x.start - y.start);   // same start: stays in WMT's order
            const isHere = (p, m) => (m >= p.start && m < p.end && !p.off.some(([a, b]) => m >= a && m < b)) ||
                                     p.extra.some(([a, b]) => m >= a && m < b);

            addStyle(`
                #wmtt-timeline { --mid: #4a3aa7; --day: #f2a600; --swing: #257de0; --sup: #00b894; --ink: #191919; --soft: #666; --line: #e6e6e6;
                    max-width: 1200px; margin: 18px auto 24px; padding: 0 10px; box-sizing: border-box; color: var(--ink);
                    font: 12px Arial, Helvetica, sans-serif; text-align: left; }
                #wmtt-timeline div { font-size: inherit; color: inherit; }
                #wmtt-timeline h3 { margin: 22px 0 6px; font-size: 14px; }
                #wmtt-timeline h3:first-child { margin-top: 0; }
                .wmtt-tl-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-bottom: 8px; color: var(--soft) !important; }
                .wmtt-tl-legend i { display: inline-block; width: 14px; height: 10px; margin-right: 5px; border-radius: 2px; }
                .wmtt-tl-row { display: grid; grid-template-columns: 44px 58px 1fr; align-items: center; height: 20px; }
                .wmtt-tl-row.wmtt-tl-first { border-top: 1px solid var(--line); }
                .wmtt-tl-row.wmtt-tl-crew { border-top: 2px solid #b0b0b0; }   /* mid | day | swing */
                .wmtt-tl-shift { color: var(--soft) !important; }
                .wmtt-tl-who { font-weight: bold; align-self: stretch; line-height: 20px; margin: 0 3px 0 -4px; padding-left: 4px; border-radius: 3px; }
                .wmtt-tl-active .wmtt-tl-who { background: color-mix(in srgb, var(--color) 22%, #fff); }
                .wmtt-tl-mine { background: ${store.get(settingKey('worksheetInitials', 'rowColor'), '#d4edda')}; }
                .wmtt-tl-track { position: relative; height: 100%; }
                .wmtt-tl-track > * { position: absolute; }
                .wmtt-tl-hour { top: 0; bottom: 0; width: 1px; background: var(--line); }
                .wmtt-tl-bar { top: 3px; height: 14px; border-radius: 4px; background: var(--color); }
                .wmtt-tl-mid { --color: var(--mid); } .wmtt-tl-day { --color: var(--day); }
                .wmtt-tl-swing { --color: var(--swing); } .wmtt-tl-sup { --color: var(--sup); }
                .wmtt-tl-off { background: repeating-linear-gradient(135deg, #bdbdbd 0 2px, #f3f3f3 2px 6px) !important; }
                .wmtt-tl-extra { opacity: .55; }
                .wmtt-tl-axis { bottom: 2px; transform: translateX(-50%); font-size: 10px !important; color: var(--soft) !important; }
                .wmtt-tl-count { top: 3px; min-width: 14px; transform: translateX(-50%); font-size: 11px !important; text-align: center; }
                .wmtt-tl-now { top: 0; bottom: 0; width: 0; border-left: 1.5px dashed #444; z-index: 1; }
                .wmtt-tl-tip { position: fixed; z-index: 100000; max-width: 240px; padding: 6px 9px; background: #222; color: #fff !important;
                    border-radius: 4px; font-size: 12px !important; line-height: 1.45; white-space: pre-line; pointer-events: none; }
                @media (max-width: 700px) {
                    .wmtt-tl-row { grid-template-columns: 43px 52px 1fr; }
                    .wmtt-tl-narrow { display: none; }
                }
            `);

            // ---- Drawing (again once Get Mid Crew has found who comes in that night) ----
            const chart = h('div', { id: 'wmtt-timeline' });
            function draw(tonight) {
                // Starts when the day shifts do: overnight there's only the MID, which would take up a third of the chart
                const from = MID_END_HOUR * 60;
                const lastEnd = Math.ceil(Math.max(...people.flatMap(p => [p.end, ...p.extra.map(x => x[1])])) / 60) * 60;
                const to = tonight.length ? Math.max(lastEnd, DAY) : lastEnd;   // tonight's MIDs: until midnight
                const everyone = [...people, ...tonight].sort((x, y) => x.start - y.start);
                const x = m => (m - from) / (to - from) * 100;
                // A bar from a to b, cut off (with a square edge) where it goes past either end of the chart
                const at = (a, b) => `left:${x(Math.max(a, from))}%;width:${x(Math.min(b, to)) - x(Math.max(a, from))}%;` +
                    (a < from ? 'border-top-left-radius:0;border-bottom-left-radius:0;' : '') + (b > to ? 'border-top-right-radius:0;border-bottom-right-radius:0;' : '');
                const hours = [];
                for (let m = from; m <= to; m += 60) hours.push(m);

                // Now, when the page shows today
                const now = new Date();
                const isToday = textOf(document.getElementById('lblSelectedDate')).includes(
                    now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }));
                const minute = now.getHours() * 60 + now.getMinutes();
                const nowLine = () => isToday && minute >= from && minute <= to && h('div', { class: 'wmtt-tl-now', style: `left:${x(minute)}%` });

                const grid = () => hours.map(m => h('div', { class: 'wmtt-tl-hour', style: `left:${x(m)}%` }));
                const row = (shift, who, cls, ...track) => h('div', { class: `wmtt-tl-row ${cls}` },
                    h('div', { class: 'wmtt-tl-shift' }, shift), h('div', { class: 'wmtt-tl-who' }, who), h('div', { class: 'wmtt-tl-track' }, ...track));

                const favorites = store.get(settingKey('favorites', 'initials'), []).map(i => i.trim().toUpperCase());
                const colorOf = p => (p.kind === 'SUP' ? 'sup' : p.crew);
                const bars = group => group.map((p, i) => {
                    const isFirst = !i || group[i - 1].shift !== p.shift;
                    // The shift minus the leave, in pieces, with a small gap between touching ones
                    const pieces = [];
                    let start = p.start;
                    for (const [a, b] of [...p.off, [p.end, p.end]]) {
                        if (a > start) pieces.push([start, a, '']);
                        if (b > a) pieces.push([a, b, ' wmtt-tl-off']);
                        start = b;
                    }
                    p.extra.forEach(([a, b]) => pieces.push([a, b, ' wmtt-tl-extra']));
                    const worked = p.end - p.start - p.off.reduce((n, [a, b]) => n + b - a, 0) + p.extra.reduce((n, [a, b]) => n + b - a, 0);
                    const role = p.kind === 'SUP' && /^\([^-]+\)$/.test(p.text) ? 'CIC' : p.kind;   // "(XY)"
                    const tip = [`${p.text} · ${role} · ${p.shift}`, `Shift ${clock(p.start)}–${clock(p.end)}`,
                        ...p.off.map(([a, b]) => `Leave ${clock(a)}–${clock(b)} (${hoursText(b - a)})`),
                        ...p.extra.map(([a, b, type]) => `${type} ${clock(a)}–${clock(b)} (${hoursText(b - a)})`),
                        p.isTonight ? 'Coming in that night (leave not checked)' : `Here for ${hoursText(worked)}`].join('\n');
                    const line = row(isFirst ? p.shift : '', h('span', { class: favorites.includes(p.initials) ? 'wmtt-fav' : '' }, p.text),
                        (i && group[i - 1].crew !== p.crew ? 'wmtt-tl-crew ' : isFirst ? 'wmtt-tl-first ' : '') + (p.initials === ctx.initials ? 'wmtt-tl-mine' : ''),
                        grid(), pieces.filter(([, b]) => b > from).map(([a, b, cls]) => h('div', { class: `wmtt-tl-bar wmtt-tl-${colorOf(p)}${cls}`,
                            style: at(a, b) + (pieces.length > 1 ? 'box-shadow: 0 0 0 1px #fff;' : '') })), nowLine());
                    line.dataset.tip = tip;
                    line.classList.add(`wmtt-tl-${colorOf(p)}`);   // its color, for the initials when highlighted
                    return line;
                });

                const key = (label, cls) => h('span', {}, h('i', { class: cls, style: 'background:var(--color)' }), label);
                const wide = m => (m / 60) % 3 === 0;   // every 3 hours always, the others only where there's room
                const axis = () => row('', '', '', hours.map(m =>
                    h('div', { class: `wmtt-tl-axis${wide(m) ? '' : ' wmtt-tl-narrow'}`, style: `left:${x(m)}%` }, wide(m) ? clock(m) : clock(m).slice(0, 2))));
                // Developmentals (trainees) don't count for staffing, so they're apart, on the same hours
                const staff = everyone.filter(p => p.kind !== 'DEV'), devs = everyone.filter(p => p.kind === 'DEV');
                const legendOf = group => h('div', { class: 'wmtt-tl-legend' },
                    [['mid', 'Mid'], ['day', 'Day'], ['swing', 'Swing'], ['sup', 'SUP / CIC']]
                        .filter(([color]) => group.some(p => colorOf(p) === color)).map(([color, label]) => key(label, `wmtt-tl-${color}`)),
                    group.some(p => p.off.some(([, b]) => b > from)) && key('Leave', 'wmtt-tl-off'),
                    group.some(p => p.extra.length) && key('Extra time (XTE / CTE)', `wmtt-tl-${colorOf(group.find(p => p.extra.length))} wmtt-tl-extra`));
                chart.replaceChildren(...[
                    staff.length && [
                        h('h3', {}, 'Shift timeline'),
                        legendOf(staff),
                        axis(), bars(staff),
                        // Without tonight's MIDs (they're on tomorrow's worksheet) only up to 2100: after that they're here too
                        row('CPCs', 'on shift', 'wmtt-tl-first', nowLine(), hours.filter(m => (tonight.length ? m < to : m <= 21 * 60)).map(m =>
                            h('div', { class: 'wmtt-tl-count', style: `left:${x(m)}%` }, String(staff.filter(p => p.kind === 'CPC' && isHere(p, m)).length)))),
                    ],
                    devs.length && [h('h3', {}, 'Developmental'), legendOf(devs), axis(), bars(devs)],
                ].flat(Infinity).filter(Boolean));
            }
            draw([]);

            // Details for a row, with its initials tinted: on hover, or on tap until the next tap or scroll
            const tip = h('div', { class: 'wmtt-tl-tip', style: 'display:none' });
            let active = null;
            const showTip = e => {
                const line = chart.contains(e.target) ? e.target.closest('[data-tip]') : null;
                if (active !== line) {
                    if (active) active.classList.remove('wmtt-tl-active');
                    if (line) line.classList.add('wmtt-tl-active');
                    active = line;
                }
                tip.style.display = line ? '' : 'none';
                if (!line) return;
                tip.textContent = line.dataset.tip;
                tip.style.left = `${Math.max(6, Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 6))}px`;
                tip.style.top = `${e.clientY + 16 + tip.offsetHeight > innerHeight ? e.clientY - tip.offsetHeight - 10 : e.clientY + 16}px`;
            };
            const hideTip = () => showTip({ target: document.body });
            chart.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') showTip(e); });
            chart.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') hideTip(); });
            document.addEventListener('click', e => { if (active || chart.contains(e.target)) showTip(e); });
            document.addEventListener('scroll', () => { if (active) hideTip(); }, { passive: true });
            document.body.append(chart, tip);   // after WMT's footer

            // Tonight's MIDs start this evening. One starting at midnight or later has nothing to show here.
            document.addEventListener('wmtt:mid-crew', e => {
                hideTip();
                draw(e.detail.flatMap(({ shift, people: crew }) => {
                    const t = shiftTimes(shift, legend);
                    if (!t || t.start < midStart * 60) return [];
                    return crew.map(p => ({ text: p.text, initials: p.initials, kind: KINDS[p.column], crew: 'mid', shift,
                                            start: t.start, end: t.start + t.length, off: [], extra: [], isTonight: true }));
                }));
            });
        },
    });

    // ── Schedule View: my row and who's off with me ──────────────────────────
    defineModule({
        id: 'scheduleView',
        name: 'Schedule View helper',
        description: 'Schedule View: highlights your row, today\'s shift, your days off and leave, everyone off on the same days, ' +
                     'and overstaffed Day / Swing counts. Adds an "Off with me" summary.',
        pages: [wmtPage('Views/ScheduleView')],
        settings: [
            { key: 'offCodes', label: 'Codes that mean "off"', type: 'list', default: ['X', 'LV'],
              help: 'For other people, comma separated.' },
            { key: 'showInitials', label: 'Initials in matching cells', type: 'checkbox', default: true,
              help: 'Replace their X / LV with their initials on your days off.' },
            { key: 'showSummary', label: '"Off with me" table', type: 'checkbox', default: true },
            { key: 'overstaffCount', label: 'Highlight Overstaff', type: 'number', default: 10, min: 1, step: 1,
              placeholder: 'blank = off',
              help: 'Number of people on a Day / Swing shift that makes it overstaffed. Counts at or above it are highlighted.' },
            { key: 'colorOverstaff',  label: 'Overstaff color',          type: 'color', default: '#00ff00' },
            { key: 'colorMyRow',      label: 'My row',                   type: 'color', default: '#e3f8e3' },
            { key: 'colorToday',      label: 'Outline around today',     type: 'color', default: '#f5b800',
              help: 'Around your shift for today and today\'s date at the top of the column.' },
            { key: 'colorMyOff',      label: 'My days off (X)',          type: 'color', default: '#6fcf6f' },
            { key: 'colorMyLeave',    label: 'My leave days',            type: 'color', default: '#ffd966' },
            { key: 'colorShareName',  label: 'Name of someone off with me', type: 'color', default: '#dcecff' },
            { key: 'colorShareOff',   label: 'Their X on my days off',   type: 'color', default: '#7fb3ea' },
            { key: 'colorShareLeave', label: 'Their LV on my days off',  type: 'color', default: '#b9d6f5' },
            { key: 'colorMidOff',     label: 'Their MID ending on my day off', type: 'color', default: '#fff3a8',
              help: 'WMT lists a MID on the day it ends, so they\'re off that morning. A MID is a shift starting at or after ' +
                    'the Calendar export\'s "MID starts at or after hour".' },
        ],
        run(ctx) {
            const table = document.getElementById('tblPayPeriodStatus');
            if (!table) return;
            const S = ctx.settings;
            const MY_LEAVE = /^A<\d{4}>/;   // annual leave, e.g. A<0630>

            const rows = [...table.rows].map(tr => ({ tr, cells: [...tr.cells] }));
            const isPerson = r => r.cells.length === 15 && /^\S+ - /.test(textOf(r.cells[0]));
            const initialsOf = r => textOf(r.cells[0]).split(' - ')[0];

            // 1) Overstaffed counts in the Day and Swing rows
            if (S.overstaffCount) {
                rows.filter(r => ['Day', 'Swing'].includes(textOf(r.cells[0] || r.tr)))
                    .forEach(r => r.cells.slice(1).forEach(td => {
                        const count = textOf(td);
                        if (/^\d+$/.test(count) && Number(count) >= S.overstaffCount) td.style.backgroundColor = S.colorOverstaff;
                    }));
            }

            // Today's column: the date header cells read like "Sun 11/01/2026". "Today"
            // comes from WMT's own "Today's date" label so it always agrees with WMT.
            const pad2 = n => String(n).padStart(2, '0');
            const now = new Date();
            const today = (textOf(document.getElementById('lblMenuTodaysDateValue')).match(/\d{2}\/\d{2}\/\d{4}/) ||
                           [`${pad2(now.getMonth() + 1)}/${pad2(now.getDate())}/${now.getFullYear()}`])[0];
            const headers = rows.filter(r => r.cells.length === 15 && textOf(r.cells[0]) === 'Name');
            const todayCol = headers.length ? headers[0].cells.findIndex(c => textOf(c).endsWith(today)) : -1;
            const outlineToday = td => {
                td.style.outline = `3px solid ${S.colorToday}`;
                td.style.outlineOffset = '-3px';   // drawn inside the cell, so neighbors can't cover it
            };
            if (todayCol > 0) headers.forEach(r => outlineToday(r.cells[todayCol]));

            // 2) my row, today's shift, my X days and my leave days
            const me = ctx.initials && rows.find(r => isPerson(r) && initialsOf(r) === ctx.initials);
            if (!me) return;
            if (todayCol > 0) outlineToday(me.cells[todayCol]);

            me.tr.style.backgroundColor = S.colorMyRow;
            const myOff = new Map();   // column -> 'X' | 'leave'
            me.cells.forEach((td, i) => {
                if (i === 0) return;
                const v = textOf(td);
                if (v === 'X') { td.style.backgroundColor = S.colorMyOff; myOff.set(i, 'X'); }
                else if (MY_LEAVE.test(v)) { td.style.backgroundColor = S.colorMyLeave; myOff.set(i, 'leave'); }
            });

            // A MID: a worked shift starting at or after the MID hour ("2330", "M2130", "N1930$").
            // Leave that covers a shift ("A<2330>") isn't a worked MID.
            const midStart = store.get(settingKey('calendarExport', 'midStartHour'), MID_START_HOUR) ?? MID_START_HOUR;
            const isMid = code => {
                if (/^[A-Z]+<[^>]*>$/.test(code)) return false;
                const m = code.match(/(\d{2})\d{2}/);
                return !!m && Number(m[1]) >= midStart;
            };

            // 3) other people off on any of my days off, or coming off a MID that morning
            const offByCol = new Map([...myOff.keys()].map(i => [i, []]));
            rows.filter(r => isPerson(r) && r !== me).forEach(r => {
                let shares = false;
                myOff.forEach((_, i) => {
                    const td = r.cells[i];
                    const code = textOf(td);
                    if (isMid(code)) {
                        td.style.backgroundColor = S.colorMidOff;
                        td.title = `${textOf(r.cells[0])}: MID ${code}, off that morning`;
                        offByCol.get(i).push({ row: r, initials: initialsOf(r), name: textOf(r.cells[0]), code: 'MID', shift: code });
                        return;
                    }
                    if (!S.offCodes.includes(code)) return;
                    shares = true;
                    td.style.backgroundColor = code === 'LV' ? S.colorShareLeave : S.colorShareOff;
                    offByCol.get(i).push({ row: r, initials: initialsOf(r), name: textOf(r.cells[0]), code });
                    if (S.showInitials) {
                        const target = td.querySelector('a') || td.querySelector('div') || td;
                        target.textContent = initialsOf(r);
                        target.style.fontWeight = 'bold';
                        td.title = `${textOf(r.cells[0])}: ${code}`;
                    }
                });
                if (shares) r.cells[0].style.backgroundColor = S.colorShareName;
            });

            // 4) "Off with me" summary
            if (!S.showSummary || !myOff.size) return;
            const header = headers[0];
            const dayLabel = i => (header ? textOf(header.cells[i]).replace(/\/\d{4}$/, '') : `Day ${i}`);
            const baseCss = 'padding:4px 8px; vertical-align:top; min-width:80px;';

            const summary = h('table', { border: '1', style: 'margin:0 auto; border-collapse:collapse; text-align:center;' });
            const [trHead, trCount, trList] = [summary.insertRow(), summary.insertRow(), summary.insertRow()];
            // How each kind of entry looks: off (X), on leave (LV), coming off a MID that morning
            const CHIP = {
                X:   { color: S.colorShareOff,   font: 'font-weight:bold;', suffix: '',       note: p => p.code },
                LV:  { color: S.colorShareLeave, font: 'font-style:italic;', suffix: ' (LV)', note: p => p.code },
                MID: { color: S.colorMidOff,     font: '',                  suffix: ' (MID)', note: p => `MID ${p.shift}, off that morning` },
            };
            const chipOf = p => CHIP[p.code] || CHIP.X;

            myOff.forEach((kind, i) => {
                // Fully off first, then MIDs
                const people = offByCol.get(i).sort((a, b) => (a.code === 'MID') - (b.code === 'MID'));
                const mids = people.filter(p => p.code === 'MID').length;
                // Today's column gets a bold border, nothing more
                const cellCss = baseCss + (i === todayCol ? 'border:3px solid #333;' : '');
                trHead.append(h('td', { style: `${cellCss} font-weight:bold; background:${kind === 'leave' ? S.colorMyLeave : S.colorMyOff}` },
                    dayLabel(i) + (kind === 'leave' ? ' (A)' : '')));
                trCount.append(h('td', { style: cellCss }, `${people.length - mids} off` + (mids ? ` + ${mids} MID` : '')));
                trList.append(h('td', { style: cellCss }, people.map(p => h('div', {
                    title: `${p.name}: ${chipOf(p).note(p)} (click to jump to row)`,
                    style: 'margin:2px 0; padding:1px 4px; cursor:pointer; border-radius:3px;' +
                           `background:${chipOf(p).color};` + chipOf(p).font,
                    onclick: () => {
                        p.row.tr.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        p.row.tr.style.outline = '3px solid #ff9800';
                        setTimeout(() => (p.row.tr.style.outline = ''), 2000);
                    },
                }, p.initials + chipOf(p).suffix))));
            });

            table.before(h('div', { style: 'margin:8px auto 12px; width:98%; text-align:center;' },
                h('div', { style: 'font-weight:bold; margin-bottom:4px;' }, 'Off with me'), summary));
        },
    });

    // ── Favorite co-workers ───────────────────────────────────────────────────
    // Registered after the Schedule View helper on purpose: it then also colors
    // the initials that helper writes into cells and its "Off with me" table.
    {
        const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'OPTION', 'SELECT', 'TEXTAREA', 'INPUT']);
        const SKIP_INSIDE = '#wmtt-settings, #wmtt-notices';

        // Three places initials appear in WMT, from most to least common:
        //  1. A cell or link that is just the initials, maybe decorated:
        //     "XY", "YZ$", "(XZ)", "(ZX-OM)", "XZ (LV)", "XZ (MID)". It must be the element's
        //     whole content, so section headings like "OT" aren't matched.
        const SOLO = /^\(?([A-Z]{2,3})(?:-[A-Z]+)?\)?\$?(?:\s*\((?:LV|MID)\))?$/;
        //  2. Text that starts with "XY - ": Schedule View names
        //     ("XY - Lastname, First") and shift notes ("YZ - OT List Exhausted")
        const PREFIX = /^\s*([A-Z]{2,3}) - /;
        //  3. A dash-separated list of initials: Team Brief " - XY - YZ - XZ - "
        const LIST = /^[\s-]*[A-Z]{2,3}(?:\s*-\s*[A-Z]{2,3})+[\s-]*$/;
        // Anything else (free text like "XY working OT for YZ.") is left alone,
        // so favorites whose initials are also words (OT, IN, TO) don't match there.

        // [start, end] positions of favorite initials inside one text node
        function findRanges(node, favorites) {
            const text = node.nodeValue;
            const trimmed = text.trim();
            let m = trimmed.match(SOLO);
            if (m) {
                if (node.parentElement.textContent.trim() !== trimmed) return [];
                if (!favorites.has(m[1])) return [];
                const start = text.indexOf(m[1]);
                return [[start, start + m[1].length]];
            }
            m = text.match(PREFIX);
            if (m) {
                if (!favorites.has(m[1])) return [];
                const start = text.indexOf(m[1]);
                return [[start, start + m[1].length]];
            }
            if (LIST.test(text)) {
                return [...text.matchAll(/[A-Z]{2,3}/g)]
                    .filter(x => favorites.has(x[0]))
                    .map(x => [x.index, x.index + x[0].length]);
            }
            return [];
        }

        // Wraps each range in <span class="wmtt-fav">, last first so earlier positions stay valid
        function wrapRanges(node, ranges) {
            for (const [start, end] of ranges.reverse()) {
                const middle = node.splitText(start);
                middle.splitText(end - start);
                middle.replaceWith(h('span', { class: 'wmtt-fav' }, middle.textContent));
            }
        }

        defineModule({
            id: 'favorites',
            name: 'Favorite co-workers',
            description: 'Every WMT page: shows the initials of the people you list in their own color.',
            pages: [hostPage(WMT_HOST)],
            settings: [
                { key: 'initials', label: 'Initials', type: 'list', default: [], placeholder: 'e.g. XY, YZ, XZ',
                  help: 'Comma separated.' },
                { key: 'color', label: 'Color', type: 'color', default: '#ff0000' },
                { key: 'bold', label: 'Also bold', type: 'checkbox', default: false },
            ],
            run(ctx) {
                const favorites = new Set(ctx.settings.initials.map(i => i.trim().toUpperCase()).filter(Boolean));
                if (!favorites.size) return;

                addStyle(`.wmtt-fav { color: ${ctx.settings.color} !important;` +
                            `${ctx.settings.bold ? ' font-weight: bold !important;' : ''} }`);

                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
                    acceptNode: node => {
                        const parent = node.parentElement;
                        if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest(SKIP_INSIDE)) return NodeFilter.FILTER_REJECT;
                        return /[A-Z]{2}/.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
                    },
                });
                // Collect first, then change: editing while walking confuses the walker
                const hits = [];
                for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                    const ranges = findRanges(node, favorites);
                    if (ranges.length) hits.push([node, ranges]);
                }
                hits.forEach(([node, ranges]) => wrapRanges(node, ranges));
            },
        });
    }

    // ── Calendar export (My Schedule → .ics / .csv) ──────────────────────────
    {
        // Calendar titles for leave and days off (from WMT's Shift Legend page)
        const LEAVE_TITLES = {
            X: 'RDO', A: 'VACATION', HL: 'HOLIDAY LEAVE', SL: 'SL', FSL: 'FAMILY SICK LEAVE', ADMIN: 'ADMIN LEAVE',
            AWOL: 'AWOL', TRNG: 'TRAINING', BL: 'BLOOD LEAVE', CL: 'COURT LEAVE', COS: 'CHANGE OF STATION',
            CTU: 'COMP TIME', XTU: 'CREDIT TIME', FL: 'FUNERAL LEAVE', FRLO: 'FURLOUGH', JURY: 'JURY DUTY',
            LWOP: 'LWOP', MIL: 'MILITARY LEAVE', TOA: 'TIME OFF AWARD', WX: 'WEATHER LEAVE',
        };
        // Symbol at the end of a shift ("1500$" → "OT 1500")
        const PAY_LABELS = { '$': 'OT', '^': 'CREDIT', '!': 'COMP' };
        const PAY_CATEGORY = { '$': 'ot', '^': 'credit', '!': 'comp' };
        // Special assignments ("C0600" → "XY CIC 0600")
        const ROLE_LABELS = {
            '@': 'ADMIN', '@D': 'ADMIN DETAIL', '@T': 'ADMIN TRNG', C: 'CIC', D: 'DETAIL',
            T: 'TRNG', AREA: 'TMU', TMC: 'TMC', OM: 'OMIC',
        };
        // Shift Legend remarks added to the calendar title, e.g. "XY 0800 (No Flex)"
        const TITLE_REMARKS = ['No Flex'];
        const ADMIN_SHIFT_HOURS = 8.5;   // WMT: "@ + shift = Administrative Shift 8.5 hours"

        let S;   // this run's settings plus initials, set in run()

        const titleWithMe = (...parts) => [S.initials, ...parts].filter(Boolean).join(' ');

        // ---- Shift legend page ----
        // On Views → Shift Legend: remember every shift's times
        function saveLegendFromPage(ctx) {
            const table = document.getElementById('tblShiftLegendAreaShifts');
            if (!table) return;
            const shifts = {};
            for (const row of [...table.rows].slice(1)) {
                const cells = [...row.cells].map(textOf);
                const [code, start, end] = cells;
                if (code && /^\d{1,2}:\d{2}$/.test(start) && /^\d{1,2}:\d{2}$/.test(end)) {
                    shifts[code.toUpperCase()] = [toMinutes(start.padStart(5, '0')), toMinutes(end.padStart(5, '0')), cells[5] || ''];
                }
            }
            const count = Object.keys(shifts).length;
            if (!count) return;
            store.set(LEGEND_DATA, { savedAt: Date.now(), shifts });
            ctx.notice(`saved times for ${count} shifts. My Schedule exports will use them.`, { kind: 'success', timeout: 8 });
        }

        // ---- Reading My Schedule ----
        const cellLines = cell => (cell.innerText || cell.textContent || '').split('\n').map(s => s.trim()).filter(Boolean);

        // The schedule is the table with the most of its own cells holding a date.
        // (Only its own rows: the page-layout tables around it contain the same
        // cells as descendants and would otherwise win.)
        function findScheduleTable() {
            let best = null, bestCount = 0;
            for (const t of document.querySelectorAll('table')) {
                let count = 0;
                for (const row of t.rows) {
                    for (const cell of row.cells) {
                        if (!cell.querySelector('table') && cellLines(cell).some(parseDate)) count++;
                    }
                }
                if (count > bestCount) { best = t; bestCount = count; }
            }
            return bestCount >= 3 ? best : null;
        }

        // Each day cell is: weekday / date / code
        function readSchedule(table, legend) {
            const events = [];
            for (const row of table.rows) {
                for (const cell of row.cells) {
                    const lines = cellLines(cell);
                    const i = lines.findIndex(l => parseDate(l));
                    if (i !== -1 && lines[i + 1]) events.push(buildEvent(parseDate(lines[i]), lines[i + 1], legend));
                }
            }
            return events.sort((a, b) => a.date - b.date);
        }

        // Accepts 11/09/2026, 11/9/26, 11/09 (year guessed), 2026-11-09
        function parseDate(text) {
            let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
            if (m) return makeDate(+m[1], +m[2] - 1, +m[3]);
            m = text.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/);
            if (!m) return null;
            let y = m[3] ? +m[3] : null;
            if (y !== null && y < 100) y += 2000;
            return makeDate(y, +m[1] - 1, +m[2]);
        }

        function makeDate(year, month, day) {
            if (month < 0 || month > 11 || day < 1 || day > 31) return null;
            if (year === null) {
                const now = new Date();
                return [-1, 0, 1].map(o => new Date(now.getFullYear() + o, month, day))
                    .reduce((a, b) => (Math.abs(a - now) <= Math.abs(b - now) ? a : b));
            }
            const d = new Date(year, month, day);
            return d.getMonth() === month ? d : null;
        }

        // ---- Decoding a WMT code ----
        //  0600  N0700  M2130  X0530  1500$  C0600  @0600  T0730  0600TMC$  0600OM^  AREA0700  D  D<0600>  A<0600>  SL  X
        function decodeCode(raw) {
            let code = raw.toUpperCase().replace(/\s+/g, '');
            const pay = (code.match(/[$^!]$/) || [''])[0];
            if (pay) code = code.slice(0, -1);

            // Leave / day off, sometimes with the shift it covers: "A<0600>"
            let m = code.match(/^([A-Z]+)(?:<([^>]*)>?)?$/);
            if (m && LEAVE_TITLES[m[1]]) return { type: 'leave', leave: m[1], covers: (m[2] || '').trim() };

            let role = '';
            for (const p of ['AREA', '@D', '@T', '@', 'C', 'D', 'T']) {
                if (code.startsWith(p)) { role = p; code = code.slice(p.length); break; }
            }
            m = code.match(/(TMC|OM)$/);
            if (m) { role = role || m[1]; code = code.slice(0, -m[1].length); }

            code = code.replace(/^<|>$/g, '');   // "D<0600>" → "0600"
            if (!code) return role ? { type: 'role-only', role } : { type: 'unknown' };
            return { type: 'shift', shift: code, role, pay };
        }

        function buildEvent(date, rawText, legend) {
            const raw = rawText.trim();
            const d = decodeCode(raw);

            if (d.type === 'leave') {
                const covered = d.covers ? shiftTimes(d.covers, legend) : null;
                return {
                    date, raw, allDay: true, category: d.leave === 'X' ? 'off' : 'leave',
                    title: titleWithMe(LEAVE_TITLES[d.leave]),
                    hours: covered ? covered.length / 60 : 0,
                    note: d.covers ? `Covers the ${d.covers} shift` : '',
                };
            }

            if (d.type === 'shift') {
                const t = shiftTimes(d.shift, legend);
                if (t) {
                    const length = d.role.startsWith('@') ? ADMIN_SHIFT_HOURS * 60 : t.length;
                    const isMid = Math.floor(t.start / 60) >= S.midStartHour;
                    const dayShift = isMid && S.midStartsPreviousDay ? -1 : 0;
                    // Built from the clock so 2330 + 8h correctly ends 0730 the next day
                    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() + dayShift, 0, t.start);
                    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, t.start + length);

                    const payLabel = d.pay ? PAY_LABELS[d.pay] : '';
                    const roleLabel = d.role ? ROLE_LABELS[d.role] || d.role : '';
                    const remark = TITLE_REMARKS.find(r => r.toLowerCase() === (t.remark || '').toLowerCase());
                    // Initials on regular shifts; "OT …" / "MID …" instead of initials otherwise
                    const title = [(payLabel || isMid) ? '' : S.initials, payLabel, isMid ? 'MID' : '', roleLabel, d.shift,
                                   remark ? `(${remark})` : ''].filter(Boolean).join(' ');
                    return {
                        date, raw, allDay: false, start, end, title, hours: length / 60,
                        note: t.remark ? `Shift Legend remark: ${t.remark}` : '',
                        category: d.pay ? PAY_CATEGORY[d.pay] : 'worked',
                        guessed: !t.fromLegend,
                    };
                }
            }

            if (d.type === 'role-only') {
                return { date, raw, allDay: true, category: 'worked', hours: 0,
                         title: titleWithMe(ROLE_LABELS[d.role] || d.role), note: 'No shift time given' };
            }

            // Unknown code: still exported so nothing silently disappears
            return { date, raw, allDay: true, category: 'unknown', hours: 0, title: titleWithMe(raw), unknown: true };
        }

        // ---- File builders ----
        const ymd = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
        const icsLocal = d => `${ymd(d)}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
        const icsUTC = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
        const icsText = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

        function fold(line) {
            const out = [];
            while (line.length > 75) { out.push(line.slice(0, 75)); line = ' ' + line.slice(75); }
            out.push(line);
            return out.join('\r\n');
        }

        function describe(e, payPeriod) {
            const parts = [`WMT code: ${e.raw}`];
            if (e.note) parts.push(e.note);
            if (!e.allDay && e.start.getDate() !== e.date.getDate()) {
                parts.push(`Listed in WMT on ${e.date.toLocaleDateString(undefined, { weekday: 'long', month: 'numeric', day: 'numeric', year: 'numeric' })}`);
            }
            if (e.guessed) parts.push('Shift length estimated (code not in Shift Legend)');
            if (payPeriod) parts.push(`Pay period: ${payPeriod}`);
            return parts.join('\n');
        }

        function buildICS(events, payPeriod) {
            const now = new Date();
            const stamp = icsUTC(now);
            // Goes up with every export, so calendars treat a re-import as the newer version
            const sequence = Math.floor((now - Date.UTC(2024, 0, 1)) / 60000);
            const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//WMTTools//Calendar Export//EN',
                           'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${icsText(S.calendarName)}`];
            for (const e of events) {
                lines.push('BEGIN:VEVENT',
                    // One permanent ID per WMT day: re-importing updates instead of duplicating
                    `UID:wmt-${ymd(e.date)}-${S.initials}@wmt-calendar-export`,
                    `DTSTAMP:${stamp}`, `LAST-MODIFIED:${stamp}`, `SEQUENCE:${sequence}`,
                    `SUMMARY:${icsText(e.title)}`, `DESCRIPTION:${icsText(describe(e, payPeriod))}`);
                if (e.allDay) {
                    const next = new Date(e.date.getFullYear(), e.date.getMonth(), e.date.getDate() + 1);
                    lines.push(`DTSTART;VALUE=DATE:${ymd(e.date)}`, `DTEND;VALUE=DATE:${ymd(next)}`, 'TRANSP:TRANSPARENT');
                } else {
                    lines.push(`DTSTART:${icsLocal(e.start)}`, `DTEND:${icsLocal(e.end)}`, 'TRANSP:OPAQUE');
                    // OT shifts can have a reminder of their own, on top of the regular one
                    // (a Set, so two reminders at the same time become one)
                    const reminders = new Set([S.reminderMinutes, e.category === 'ot' ? Math.round(S.otReminderHours * 60) : 0]);
                    for (const minutes of reminders) {
                        if (!(minutes > 0)) continue;
                        lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(e.title)}`,
                                   `TRIGGER:-PT${minutes}M`, 'END:VALARM');
                    }
                }
                lines.push('END:VEVENT');
            }
            lines.push('END:VCALENDAR');
            return lines.map(fold).join('\r\n') + '\r\n';
        }

        function buildCSV(events) {
            const mdy = d => `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`;
            const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
            const q = s => `"${String(s).replace(/"/g, '""')}"`;
            const rows = ['Subject,Start Date,Start Time,End Date,End Time,All Day Event,Description'];
            for (const e of events) {
                rows.push(e.allDay
                    ? [q(e.title), mdy(e.date), '', '', '', 'True', q(`WMT code: ${e.raw}`)].join(',')
                    : [q(e.title), mdy(e.start), hm(e.start), mdy(e.end), hm(e.end), 'False', q(`WMT code: ${e.raw}`)].join(','));
            }
            return rows.join('\r\n') + '\r\n';
        }

        function download(content, fileName, mimeType) {
            const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
            const link = h('a', { href: url, download: fileName });
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        // ---- On-page panel ----
        // "242026" → "PP24 2026"
        function getPayPeriod() {
            const sel = document.getElementById('PayPeriodId');
            if (!sel || sel.selectedIndex < 0) return '';
            const text = sel.options[sel.selectedIndex].text.trim();
            const m = text.match(/^(\d{1,2})(\d{4})$/);
            return m ? `PP${pad(m[1])} ${m[2]}` : text;
        }

        function renderPanel(table, events, legend) {
            const payPeriod = getPayPeriod();
            const baseName = 'WMT_' + (payPeriod || 'schedule').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '');

            const sum = cat => events.filter(e => e.category === cat).reduce((s, e) => s + e.hours, 0);
            const num = n => (Number.isInteger(n) ? n : n.toFixed(1));
            const totals = [['worked', 'hrs worked'], ['leave', 'hrs leave'], ['ot', 'hrs OT'], ['credit', 'hrs credit'], ['comp', 'hrs comp']]
                .map(([cat, label]) => [sum(cat), label]).filter(([hrs]) => hrs > 0);

            const unknown = events.filter(e => e.unknown);
            const guessed = events.filter(e => e.guessed);

            const hhmm = d => pad(d.getHours()) + pad(d.getMinutes());
            const wd = d => d.toLocaleDateString(undefined, { weekday: 'short' });
            const timeText = e => {
                if (e.allDay) return e.note ? `All day · ${e.note.toLowerCase()}` : 'All day';
                const lastMinute = new Date(e.end.getTime() - 60000);   // ending exactly at 0000 isn't "overnight"
                if (lastMinute.getDate() === e.start.getDate()) return `${hhmm(e.start)}–${hhmm(e.end)}`;
                return `${wd(e.start)} ${hhmm(e.start)} → ${wd(e.end)} ${hhmm(e.end)}`;
            };
            const dayText = d => d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
            const warn = (...content) => h('div', { style: 'margin-bottom:10px;padding:6px 8px;background:#fff4d6;border:1px solid #e0b84c;border-radius:4px' }, ...content);
            const td = (content, extra = '') => h('td', { style: 'padding:3px 8px;' + extra }, content);
            const th = content => h('th', { style: 'padding:4px 8px' }, content);
            const btn = (label, onclick, extra = '') => h('button', { type: 'button', onclick, style: 'padding:6px 14px;cursor:pointer;' + extra }, label);

            const panel = h('div', { id: 'wmtt-export-panel', class: 'noprint',
                    style: 'margin:30px auto;text-align:left;padding:14px 16px;border:1px solid #9aa9bd;border-radius:6px;background:#f5f8fc;font:13px/1.4 Arial,sans-serif;max-width:760px' },
                h('div', { style: 'font-weight:bold;font-size:15px;margin-bottom:4px' }, 'Calendar export' + (payPeriod ? ' — ' + payPeriod : '')),
                h('div', { style: 'margin-bottom:10px;color:#333' }, `${events.length} days`,
                    totals.map(([hrs, label]) => [' · ', h('b', {}, String(num(hrs))), ` ${label}`])),
                unknown.length && warn(`⚠ Unrecognized code${unknown.length > 1 ? 's' : ''}: `,
                    h('b', {}, unknown.map(e => e.raw).join(', ')), ' — exported as all-day events.'),
                guessed.length && warn('⚠ Not in the Shift Legend: ', h('b', {}, guessed.map(e => e.raw).join(', ')),
                    ' — length estimated. Open ', h('i', {}, 'Views → Shift Legend'), ' once to update the shift list, then reload this page.'),
                !S.initials && warn('Tip: set your initials in WMTTools settings to put them in event titles.'),
                h('div', { style: 'margin-bottom:12px' },
                    btn('Download .ics', () => download(buildICS(events, payPeriod), baseName + '.ics', 'text/calendar;charset=utf-8'), 'font-weight:bold'),
                    btn('Download CSV', () => download(buildCSV(events), baseName + '.csv', 'text/csv;charset=utf-8'), 'margin-left:6px')),
                h('table', { style: 'border-collapse:collapse;width:100%;background:#fff' },
                    h('thead', {}, h('tr', { style: 'background:#e3eaf3;text-align:left' },
                        th('Day'), th('WMT code'), th('Calendar title'), th('Time'))),
                    h('tbody', {}, events.map(e => h('tr', { style: 'border-top:1px solid #e3e7ec' + (e.unknown || e.guessed ? ';background:#fff4d6' : '') },
                        td(dayText(e.date)), td(e.raw, 'font-family:monospace'), td(e.title), td(timeText(e)))))),
                h('div', { style: 'margin-top:8px;font-size:11px;color:#777' }, `Shift times from ${legend.source}.`));

            const anchor = table.parentElement && table.parentElement.tagName === 'DIV' ? table.parentElement : table;
            anchor.after(panel);
        }

        defineModule({
            id: 'calendarExport',
            name: 'Calendar export',
            description: 'My Schedule: preview your pay period and download it as .ics (Google, Outlook, Apple) or .csv. ' +
                         'Opening Views → Shift Legend saves the exact shift times it uses.',
            pages: [wmtPage('Views/MySchedule'), wmtPage('Views/ShiftLegend')],
            settings: [
                { key: 'midStartHour', label: 'MID starts at or after hour', type: 'number', default: MID_START_HOUR, min: 0, max: 23, step: 1,
                  help: 'Shifts starting at this hour or later count as MIDs (here and in the Schedule View helper). 19 also covers 1930 shifts.' },
                { key: 'midStartsPreviousDay', label: 'Put MIDs on the night you go in', type: 'checkbox', default: true,
                  help: 'WMT lists a MID on the day it ends (Monday 2330 = in Sunday night).' },
                { key: 'reminderMinutes', label: 'Reminder before shifts (minutes)', type: 'number', default: null, min: 0, step: 5,
                  placeholder: 'blank = no reminder' },
                { key: 'otReminderHours', label: 'OT shift reminder (hours before)', type: 'number', default: 0, min: 0, step: 1,
                  help: '0 = none. Only for OT shifts ($), in addition to the reminder above. In the .ics file only, ' +
                        'and some apps (Google Calendar) use their own reminders instead when importing a file.' },
                { key: 'calendarName', label: 'Calendar name', type: 'text', default: 'WMT Schedule' },
            ],
            run(ctx) {
                S = Object.assign({}, ctx.settings, { initials: ctx.initials });
                if (wmtPage('Views/ShiftLegend').test(currentPage)) return saveLegendFromPage(ctx);

                const table = findScheduleTable();
                if (!table) throw new Error("couldn't find the schedule table. The WMT layout may have changed.");
                const legend = loadLegend();
                const events = readSchedule(table, legend);
                if (!events.length) throw new Error('found the schedule table, but no days in it could be read.');
                renderPanel(table, events, legend);
            },
        });
    }

    // ── Auto sign-in ───────────────────────────────────────────────────────────
    {
        // The FAA sign-in (MyAccess, built on Okta's sign-in widget) is one page
        // that redraws itself for each step:
        //   1. "Sign in using MyAccess"                   email → Next
        //   2. "Verify it's you with a security method"   Password → Select
        //   3. "Verify with your password"                password → Verify
        // Each new form is recognized by what's on it, not by order or by Okta's
        // numbered IDs (form19, input27, ...), which change between visits. Okta
        // skips step 1 when it remembers you and step 2 for some accounts; both are fine.
        const SEL = {
            gatekeeperButton: '#btnLogin',
            form: '#okta-sign-in form, form[data-se="o-form"]',
            email: 'input[name="identifier"], input[name="username"]',
            password: 'input[name="credentials.passcode"], input[name="password"]',
            authenticatorList: '.authenticator-list, .authenticator-verify-list',
            choosePassword: '[data-se="okta_password"] [data-se="button"], [data-se="okta_password"] .select-factor',
            submit: '.o-form-button-bar [type="submit"], [type="submit"]',
            error: '.o-form-error-container, .okta-form-infobox-error',
        };
        const GUARD_KEY = 'wmttLoginLastPasswordSubmit';   // sessionStorage, sign-in site only
        const GIVE_UP_SECONDS = 180;                         // stop watching the page after this

        const sleep = seconds => new Promise(r => setTimeout(r, seconds * 1000));
        const errorText = () => [...document.querySelectorAll(SEL.error)].map(textOf).find(Boolean) || '';

        // Sets a value so the sign-in widget notices the change
        function fill(input, value) {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
            for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, { bubbles: true }));
        }

        async function click(el, ctx) {
            if (ctx.settings.delaySeconds) await sleep(ctx.settings.delaySeconds);
            el.click();
        }

        async function submit(form, ctx) {
            const button = form.querySelector(SEL.submit);
            if (!button) throw new Error("couldn't find the form's button.");
            await click(button, ctx);
        }

        // ---- The steps. Each returns a message to stop with, or nothing to carry on. ----
        const STEPS = [
            {
                label: 'password',
                matches: form => form.querySelector(SEL.password),
                async run(form, ctx) {
                    // Password page came back soon after a submit (e.g. after a reload):
                    // it was probably rejected. Don't retry, so the account can't lock.
                    const last = Number(sessionStorage.getItem(GUARD_KEY) || 0);
                    if (Date.now() - last < ctx.settings.retryGuardSeconds * 1000) {
                        return 'paused because the password page came back. If your password changed, update it in settings.';
                    }
                    const email = form.querySelector(SEL.email);   // some layouts ask for both at once
                    if (email && ctx.settings.email && email.value !== ctx.settings.email) fill(email, ctx.settings.email);
                    fill(form.querySelector(SEL.password), ctx.settings.password);
                    sessionStorage.setItem(GUARD_KEY, String(Date.now()));
                    await submit(form, ctx);
                },
            },
            {
                label: 'email',
                matches: form => form.querySelector(SEL.email),
                async run(form, ctx) {
                    const input = form.querySelector(SEL.email);
                    if (ctx.settings.email && input.value !== ctx.settings.email) fill(input, ctx.settings.email);
                    if (!input.value) return 'no sign-in email saved. Add it in settings.';
                    await submit(form, ctx);
                },
            },
            {
                label: 'security method',
                matches: form => form.querySelector(SEL.authenticatorList),
                async run(form, ctx) {
                    const choose = form.querySelector(SEL.choosePassword);
                    if (!choose) return 'Password isn\'t offered as a sign-in method here. Finish signing in yourself.';
                    await click(choose, ctx);
                },
            },
        ];

        // Watches the page and handles each new sign-in form once
        function runSignIn(ctx) {
            const handled = new WeakSet();   // forms already dealt with
            const done = new Set();          // steps already done on this page load
            let pending = 0, stopped = false;

            const stop = (message, kind = 'warn') => {
                if (stopped) return;
                stopped = true;
                observer.disconnect();
                clearTimeout(giveUp);
                if (message) ctx.notice(message, { kind, actions: [{ label: 'Settings', onClick: ui.openSettings }] });
            };

            const check = () => {
                if (stopped) return;
                // An error after one of our steps (wrong password, locked account, ...): stop
                const error = done.size && errorText();
                if (error) return stop(`stopped. The sign-in page says: "${error}"`);

                const form = document.querySelector(SEL.form);
                if (!form || handled.has(form)) return;
                const step = STEPS.find(s => s.matches(form));
                if (!step) return;                 // a step we don't handle (e.g. a code prompt): leave it to the user
                handled.add(form);
                if (done.has(step.label)) return stop(`stopped because the ${step.label} step came back. Finish signing in yourself.`);
                done.add(step.label);
                ctx.log(`step: ${step.label}`);
                Promise.resolve(step.run(form, ctx))
                    .then(message => message && stop(message))
                    .catch(err => stop(err.message, 'error'));
            };

            // Let each redraw settle before looking at it
            const observer = new MutationObserver(() => { clearTimeout(pending); pending = setTimeout(check, 150); });
            observer.observe(document.documentElement, { childList: true, subtree: true });
            const giveUp = setTimeout(() => stop(), GIVE_UP_SECONDS * 1000);
            check();
        }

        defineModule({
            id: 'autoLogin',
            name: 'Auto sign-in',
            description: 'Clicks through the WMT warning page and fills in the FAA sign-in pages. ' +
                         'Your password is saved unencrypted in your userscript manager\'s storage on this computer.',
            pages: [wmtPage('gatekeeper'), hostPage(LOGIN_HOST)],
            defaultEnabled: false,
            settings: [
                { key: 'email', label: 'Sign-in email', type: 'text', default: '' },
                { key: 'password', label: 'Password', type: 'password', default: '' },
                { key: 'delaySeconds', label: 'Pause before each click (seconds)', type: 'number', default: 0, min: 0, step: 1,
                  help: 'Raise it if you get "HTTP Status 400 – Bad Request".' },
                { key: 'retryGuardSeconds', label: 'Stop retrying for (seconds)', type: 'number', default: 120, min: 0, step: 10,
                  help: 'If the password page returns this soon after a submit, don\'t try again.' },
            ],
            async run(ctx) {
                if (currentHost === WMT_HOST) {   // WMT's warning page: click Login
                    const btn = await waitFor(SEL.gatekeeperButton, 10);
                    if (btn) await click(btn, ctx);
                    return;
                }
                if (!ctx.settings.password) {
                    ctx.notice('no password saved yet.', { kind: 'warn', actions: [{ label: 'Settings', onClick: ui.openSettings }] });
                    return;
                }
                runSignIn(ctx);
            },
        });
    }

    // ══════════════════════════════════════════════════════════════════════
    //  4. START
    // ══════════════════════════════════════════════════════════════════════

    function start() {
        ui.injectStyles();
        addMenuCommand(`${APP_NAME} settings`, ui.openSettings);

        if (onWmt) {
            ui.addMenuLink();
            // First run: ask for initials until set or dismissed
            if (!getInitials() && !store.get('ui.initialsHintDismissed', false) && document.getElementById('chromemenu')) {
                ui.notice(`${APP_NAME}: set your initials to turn on highlighting.`, {
                    actions: [{ label: 'Open settings', onClick: ui.openSettings }],
                    onDismiss: () => store.set('ui.initialsHintDismissed', true),
                });
            }
        }
        runModules();
    }

    start();
})();
