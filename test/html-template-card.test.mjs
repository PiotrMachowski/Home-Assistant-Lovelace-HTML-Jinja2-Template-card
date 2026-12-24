// Tests for html-template-card without a browser: fake Home Assistant connection, fake clock.
// Usage: node test/html-template-card.test.mjs [path/to/html-template-card.js]
import { mock } from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cardPath = path.resolve(process.argv[2] ?? path.join(here, '..', 'dist', 'html-template-card.js'));
const paced = /PACED_INTERVAL_MS/.test(fs.readFileSync(cardPath, 'utf8')); // paced rendering is an optional feature

mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1e12 });
let Card;
const roots = [];
const doc = {
    visibilityState: 'visible',
    createElement: () => { const el = { style: {}, parentNode: null, innerHTML: '', remove() { this.parentNode = null; } }; roots.push(el); return el; },
};
Object.assign(globalThis, {
    document: doc,
    HTMLElement: class { constructor() { this.isConnected = false; this.children = []; } appendChild(el) { el.parentNode = this; } },
    customElements: { define: (name, cls) => { Card = cls; } },
});
await import(pathToFileURL(cardPath));

const settle = () => new Promise((resolve) => setImmediate(resolve));
let failures = 0;
const check = (ok, what, detail = '') => { if (!ok) failures++; console.log((ok ? 'ok    ' : 'FAIL  ') + what + (detail ? ` (${detail})` : '')); };

// A fake hass.connection that behaves like home-assistant-js-websocket where it matters:
// - a subscription made while the connection is down is not sent;
// - when the connection drops, the server forgets every subscription;
// - after a reconnect the library sends again the subscriptions made without {resubscribe: false};
// - Home Assistant accepts a subscription for a template that fails and then stays silent.
const fakeConnection = () => {
    const listeners = { ready: new Set(), disconnected: new Set() };
    const c = {
        connected: true, attempts: 0, opened: 0, closed: 0, replayed: 0, active: new Set(), kept: [],
        reject: false, failing: false, frozen: false, value: undefined, n: 0,
        result() { return c.value !== undefined ? c.value : c.frozen ? 'same' : `result ${++c.n}`; },
        addEventListener(type, listener) { listeners[type].add(listener); },
        removeEventListener(type, listener) { listeners[type].delete(listener); },
        listenerCount() { return listeners.ready.size + listeners.disconnected.size; },
        deliver(sub) { setImmediate(() => { if (c.active.has(sub) && !c.failing) sub.callback({ result: c.result() }); }); },
        subscribeMessage(callback, message, options = {}) {
            c.attempts++;
            if (!c.connected) return new Promise(() => {});
            if (c.reject) return Promise.reject(new Error('rejected'));
            c.opened++;
            const sub = { callback, message, resubscribe: options.resubscribe !== false };
            c.active.add(sub);
            c.deliver(sub);
            return Promise.resolve(async () => { if (c.active.delete(sub)) c.closed++; });
        },
        push() { for (const sub of [...c.active]) sub.callback({ result: c.result() }); },
        disconnect() { c.connected = false; c.kept = [...c.active].filter((sub) => sub.resubscribe); c.active.clear(); for (const listener of [...listeners.disconnected]) listener(); },
        reconnect() {
            c.connected = true;
            for (const sub of c.kept) { c.replayed++; c.opened++; c.active.add(sub); c.deliver(sub); }
            c.kept = [];
            for (const listener of [...listeners.ready]) listener();
        },
    };
    return c;
};
const TEMPLATE = "{{ states('sensor.a') }}";
const world = () => ({ 'sensor.a': { entity_id: 'sensor.a', attributes: {} }, 'sensor.b': { entity_id: 'sensor.b', attributes: {} } });
// A hass update in which the given entities changed (new state objects), the others did not.
const update = (card, connection, changed = ['sensor.a']) => {
    const states = { ...(card._hass ? card._hass.states : world()) };
    for (const entity of changed) states[entity] = { entity_id: entity, attributes: {} };
    card.hass = { connection, states };
};
const newCard = (connection, config = {}, attached = true) => {
    const card = new Card();
    card.setConfig({ content: TEMPLATE, ignore_line_breaks: true, ...config });
    card.isConnected = attached;
    update(card, connection);
    return card;
};
const attach = (card) => { card.isConnected = true; card.connectedCallback(); };
const detach = (card) => { card.isConnected = false; card.disconnectedCallback(); };
const attachedRoots = (card) => roots.filter((root) => root.parentNode === card);
const shown = (card) => attachedRoots(card).map((root) => root.innerHTML).join('');
const advance = async (ms, step = 2000) => { for (let t = 0; t < ms; t += step) { mock.timers.tick(step); await settle(); await settle(); } };
const quiet = async (fn) => { const error = console.error; console.error = () => {}; try { await fn(); } finally { console.error = error; } };
const burst = async (c) => { for (let i = 0; i < 6; i++) c.push(); await settle(); };

console.log('# one subscription per card');
{
    const c = fakeConnection(), card = newCard(c); await settle();
    for (let i = 0; i < 20; i++) { mock.timers.tick(5000); c.push(); update(card, c); await settle(); }
    check(c.opened === 1 && c.active.size === 1, 'slow template: still one subscription after 20 results and 20 state changes', `${c.opened} opened, ${c.active.size} active`);
    check(shown(card).includes('result 21') && attachedRoots(card).length === 1, 'the latest result is rendered, in a single root element');
    check([...c.active][0].resubscribe === false, 'the subscription is not left to the library to re-send after a reconnect');
    detach(card); await settle();
    check(c.active.size === 0 && c.closed === 1 && c.listenerCount() === 0, 'card removed from the page: subscription closed, connection listeners removed');
    c.push(); update(card, c); await settle();
    check(c.attempts === 1, 'card not on the page: no subscription is opened');
    attach(card); await settle();
    check(c.active.size === 1 && c.opened === 2, 'card attached again: one subscription again');
}
{
    const c = fakeConnection(), card = newCard(c, {}, false); await settle();
    check(c.attempts === 0, 'hass set before the card is attached: nothing subscribed yet');
    attach(card); await settle();
    check(c.active.size === 1 && shown(card).includes('result'), 'attached: one subscription, content rendered');
}
{
    const c = fakeConnection(); c.failing = true; const card = newCard(c); await settle(); c.failing = false;
    const [sub] = [...c.active]; detach(card); sub.callback({ result: 'late result' }); await settle();
    check(!roots.some((root) => root.innerHTML.includes('late result')), 'a result arriving after the card left the page is not rendered');
}

console.log('# configuration');
{
    const c = fakeConnection(), card = newCard(c); await settle();
    card.setConfig({ content: TEMPLATE + ' new', ignore_line_breaks: true }); await settle();
    check(c.active.size === 1 && [...c.active][0].message.template === TEMPLATE + ' new' && c.closed === 1, 'template changed: old subscription closed, one subscription for the new template');
    check(attachedRoots(card).length === 1 && shown(card).includes('result'), 'template changed: one root element, with content');
    const opened = c.opened; c.frozen = true;
    card.setConfig({ content: TEMPLATE + ' new', ignore_line_breaks: true }); await settle();
    check(attachedRoots(card).length === 1 && shown(card).includes('same') && c.active.size === 1 && c.opened === opened + 1, 'same configuration set again on a displayed card: its new root element gets the content');
}
{
    const c = fakeConnection(), card = newCard(c, { content: '<b>static</b>', do_not_parse: true }); await settle();
    check(c.attempts === 0 && shown(card).includes('<b>static</b>'), 'do_not_parse: content rendered without any subscription');
}

console.log('# entities and always_update');
{
    const c = fakeConnection(), card = newCard(c, { entities: ['sensor.b', 'sensor.missing'] }); await settle();
    for (let i = 0; i < 5; i++) { mock.timers.tick(100); update(card, c, ['sensor.b']); await settle(); }
    check(c.opened === 1, 'entity listed in entities changes 5 times right after the first render: no refresh yet', `${c.opened} opened`);
    mock.timers.tick(600); await settle();
    check(c.opened === 2 && c.closed === 1 && c.active.size === 1, 'once the second is over, with no further change: one fresh render, old subscription closed', `${c.opened} opened, ${c.closed} closed`);
    mock.timers.tick(5000); update(card, c, ['sensor.b']); await settle();
    check(c.opened === 3, 'later change of a listed entity: fresh render at once');
    mock.timers.tick(400); update(card, c, ['sensor.b']); await settle(); mock.timers.tick(700); await settle();
    check(c.opened === 4 && c.active.size === 1, 'second change 400 ms after the first, then nothing: rendered too, 600 ms later', `${c.opened} opened`);
    mock.timers.tick(30000); await settle();
    check(c.opened === 4, 'no change: no refresh');
    mock.timers.tick(5000); update(card, c, ['sensor.a']); await settle();
    check(c.opened === 4, 'entity used by the template but not listed: no refresh, Home Assistant pushes the result');
    mock.timers.tick(100); update(card, c, ['sensor.b']); await settle(); detach(card); mock.timers.tick(5000); await settle();
    check(c.active.size === 0 && c.opened === 5, 'card removed with a refresh still pending: the refresh is dropped', `${c.opened} opened`);
    attach(card); await settle(); mock.timers.tick(5000); let threw = false; try { update(card, c, []); } catch { threw = true; }
    check(!threw, 'an entity listed in entities that does not exist does not break the card');
}
{
    const c = fakeConnection(), card = newCard(c, { always_update: true }); await settle();
    for (let i = 0; i < 30; i++) { mock.timers.tick(100); update(card, c, []); await settle(); }
    check(c.opened >= 3 && c.opened <= 5 && c.active.size === 1, 'always_update: a refresh on every update, limited to one a second', `${c.opened} opened in 3 s, ${c.active.size} active`);
}

console.log('# connection lost and back');
{
    const c = fakeConnection(), card = newCard(c); await settle();
    c.disconnect(); const attempts = c.attempts;
    for (let i = 0; i < 5; i++) { mock.timers.tick(1000); update(card, c); await settle(); }
    check(c.attempts === attempts, 'connection lost: nothing is sent');
    c.reconnect(); await settle();
    check(c.active.size === 1 && c.replayed === 0 && shown(card).includes('result'), 'connection back: exactly one subscription, none re-sent by the library', `${c.active.size} active, ${c.replayed} re-sent`);
    c.disconnect(); detach(card); c.reconnect(); await settle();
    check(c.active.size === 0 && c.replayed === 0, 'card removed while the connection was down: nothing is left after the reconnect');
}
{
    const c = fakeConnection(); c.disconnect(); const card = newCard(c); await settle();
    check(c.attempts === 0, 'card attached while the connection is down: nothing is sent');
    c.reconnect(); await settle();
    check(c.active.size === 1 && shown(card).includes('result'), 'connection back: the card subscribes and renders');
}
await quiet(async () => {
    const c = fakeConnection(); c.reject = true; const card = newCard(c); await settle();
    for (let i = 0; i < 50; i++) { mock.timers.tick(500); update(card, c); await settle(); }
    check(c.attempts === 1 && c.active.size === 0, 'subscription rejected: no new attempt for 30 s, despite 50 state changes', `${c.attempts} attempt(s)`);
    c.reject = false; mock.timers.tick(10000); update(card, c, []); await settle();
    check(c.active.size === 1, 'after the delay: next attempt succeeds, even without a change of a tracked entity');
});
{
    const c = fakeConnection(); c.failing = true; const card = newCard(c); await settle();
    for (let i = 0; i < 50; i++) { mock.timers.tick(500); update(card, c); await settle(); }
    check(c.opened === 1 && c.active.size === 1, 'template that fails (accepted, no result): one subscription, kept', `${c.opened} opened`);
    c.failing = false; c.push(); await settle();
    check(shown(card).includes('result'), 'template renders again: the result is shown');
}

if (paced) {
    console.log('# paced rendering');
    {
        const c = fakeConnection(), card = newCard(c); await settle(); await burst(c);
        check(c.active.size === 0, 'burst of 6 results: live subscription closed, paced rendering starts');
        const opened = c.opened; let most = 0;
        for (let i = 0; i < 10; i++) { mock.timers.tick(2000); most = Math.max(most, c.active.size); await settle(); await settle(); c.push(); }
        check(c.opened - opened === 10 && most <= 1 && c.active.size === 0, 'paced: one render every 2 s, each subscription closed after its result', `${c.opened - opened} renders in 20 s, at most ${most} open at a time`);
        check(shown(card).includes('result ' + c.n), 'paced: the latest result is rendered');
        doc.visibilityState = 'hidden'; const hidden = c.opened; await advance(20000);
        check(c.opened === hidden, 'tab hidden: nothing is requested');
        doc.visibilityState = 'visible'; await advance(4000);
        check(c.opened === hidden + 2, 'tab visible again: rendering resumes');
        c.frozen = true; await advance(40000); await settle();
        check(c.active.size === 1, 'output unchanged 15 times in a row: back to one live subscription');
        const live = c.opened; await advance(20000);
        check(c.opened === live, 'back to live: no more paced requests');
        c.frozen = false; await burst(c);
        check(c.active.size === 0, 'another burst: paced again');
        detach(card); const gone = c.opened; await advance(10000);
        check(c.opened === gone && c.active.size === 0 && c.listenerCount() === 0, 'card removed while paced: nothing more is requested');
    }
    {
        const c = fakeConnection(), card = newCard(c); await settle(); await burst(c);
        c.value = [1, 2]; await advance(40000); await settle();
        check(c.active.size === 1, 'result that is a list, unchanged: recognised as unchanged, back to live');
        void card;
    }
    {
        const c = fakeConnection(), card = newCard(c); await settle(); await burst(c);
        c.failing = true; const opened = c.opened; await advance(600000);
        check(c.opened - opened <= 2 && c.active.size === 1, 'template starts failing while paced: one live subscription waits, no request is repeated', `${c.opened - opened} subscriptions in 10 minutes`);
        c.failing = false; c.push(); await settle();
        check(shown(card).includes('result ' + c.n), 'template renders again: the result is shown');
    }
    {
        const c = fakeConnection(), card = newCard(c); await settle(); await burst(c);
        c.disconnect(); const attempts = c.attempts; await advance(60000);
        check(c.attempts === attempts, 'connection lost while paced: nothing is sent for 60 s');
        c.reconnect(); const back = c.opened; await advance(10000);
        check(c.opened > back && c.replayed === 0 && c.active.size <= 1 && shown(card).includes('result ' + c.n), 'connection back: paced rendering resumes, nothing re-sent by the library', `${c.opened - back} renders in 10 s`);
    }
    {
        const c = fakeConnection(), card = newCard(c); await settle(); await burst(c);
        card.setConfig({ content: TEMPLATE + ' new', ignore_line_breaks: true }); await settle();
        check(c.active.size === 1 && [...c.active][0].message.template === TEMPLATE + ' new', 'template changed while paced: one live subscription for the new template');
    }
    await quiet(async () => {
        const c = fakeConnection(), card = newCard(c); await settle(); await burst(c);
        c.reject = true; const attempts = c.attempts; await advance(20000);
        check(c.attempts === attempts + 1 && c.active.size === 0, 'request rejected while paced: paced rendering stops, no attempt for 30 s', `${c.attempts - attempts} attempt(s) in 20 s`);
        c.reject = false; mock.timers.tick(15000); update(card, c, []); await settle();
        check(c.active.size === 1, 'after the delay: one live subscription again');
    });
}
console.log(failures ? `${failures} FAILURE(S)` : 'all good');
process.exit(failures ? 1 : 0);
