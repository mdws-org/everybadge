/* everybadge.org/base/ - pay the gas that stores the next badges on Base.
 *
 * Plain script, no framework, no build step. The page never builds a storage
 * call of its own. Each group of ten badges has a plan file at DATA:
 *   plans/<batch 4 digits>-<group 0..9>.json
 *     { batch, group, files: [{ event, cid, chunkId, nodeId, write, node, file }] }
 * write, node and file are the calldata of ChunkStore.write,
 * FileStore.putChunkNode and FileStore.createFile for one badge file, and
 * cid, chunkId and nodeId are the ids those calls must return. The page wraps
 * them in each store's multicall, simulates the transaction as the sponsor,
 * and sends it only if the stores would return exactly the planned ids.
 *   status.json  { live, from, to }   the batches open for sponsoring
 *
 * Every request to the chain goes through the visitor's own wallet.
 */
(function () {
    'use strict';

    var DATA = (document.currentScript && document.currentScript.dataset.data) || 'https://data.everybadge.org/v1/base/';

    /* ABX FS's stores and storage backends, the same on Base and Base Sepolia.
       The page sends to the two stores and nowhere else, and accepts no other
       backend in a plan. */
    const CHUNK_STORE = '0x56317b1F45E4c15310135Ea72Fa4d768ca902BCc';
    const FILE_STORE = '0x8b6077a1d6953D96687005B9408D56A655b4d155';
    const BACKENDS = ['3c3ae36f5d8aff2dd60c37ca9103d93803c4c844', '80a4ec4a4f98358022a5a060f7cb467188fb68e1'];
    const SEL = { multicall: 'ac9650d8', write: '253c0275', node: '5450817b', file: '07f8c898', chunkExists: '38a699a4', fileExists: '0cec5f62' };
    /* Fixed here, not read from status.json, so a changed status file cannot
       redirect a donation. */
    const DONATE = '0x57177C2D5fF929a67f1B675169829D97Ca2506cF';
    const NETS = {
        base: { id: '0x2105', name: 'Base', tx: 'https://basescan.org/tx/' },
        sepolia: {
            id: '0x14a34', name: 'Base Sepolia', tx: 'https://sepolia.basescan.org/tx/',
            add: {
                chainId: '0x14a34', chainName: 'Base Sepolia',
                nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
                rpcUrls: ['https://sepolia.base.org'], blockExplorerUrls: ['https://sepolia.basescan.org']
            }
        }
    };
    const NET = NETS[new URLSearchParams(location.search).get('net') === 'sepolia' ? 'sepolia' : 'base'];
    const MAX_GAS_PRICE = 200000000n;      // 0.2 gwei: Base runs near 0.006; above this something is off and the page stops
    const FILE_GAS_PER_BADGE = 150000n;    // file-record step, measured at about 136,000 a badge; estimated exactly just before it is sent
    const PER_TX = 10;                     // badges per storage transaction; ten 3 KB files stay under the per-transaction gas cap
    const GROUP = 50;                      // badges whose images, then file records, are stored before the next fifty begin

    const $ = (id) => document.getElementById(id);
    let eth = null, account = null, status = null, chosen = null, busy = false, quoteSeq = 0;

    const HEX = /^0x([0-9a-fA-F]{2})*$/;
    const strip = (h) => h.replace(/^0x/, '');
    const word = (n) => BigInt(n).toString(16).padStart(64, '0');

    /* calldata of <store>.multicall(bytes[]) */
    function multicall(calls) {
        const body = calls.map((c) => {
            const d = strip(c);
            return word(d.length / 2) + d.padEnd(Math.ceil(d.length / 64) * 64, '0');
        });
        let off = BigInt(calls.length * 32), offs = '';
        for (const b of body) { offs += word(off); off += BigInt(b.length / 2); }
        return '0x' + SEL.multicall + word(32) + word(calls.length) + offs + body.join('');
    }

    /* The bytes[] a multicall returns: exactly `want` elements of exactly 32
       bytes each, or an error. Anything else (an empty reply, a short or
       oversized one, a wrong count) is refused, never guessed at. */
    function results(hex, want) {
        const bad = () => new Error('unexpected reply from the network; nothing was sent');
        if (typeof hex !== 'string' || !HEX.test(hex)) throw bad();
        const h = strip(hex), size = h.length / 2;
        const at = (i) => {
            if (i < 0 || i + 32 > size) throw bad();
            const v = BigInt('0x' + h.slice(i * 2, i * 2 + 64));
            if (v > 0xffffffffn) throw bad();
            return Number(v);
        };
        if (at(0) !== 32 || at(32) !== want) throw bad();
        const out = [];
        for (let i = 0; i < want; i++) {
            const o = 64 + at(64 + i * 32);
            if (at(o) !== 32 || o + 64 > size) throw bad();
            out.push('0x' + h.slice((o + 32) * 2, (o + 64) * 2).toLowerCase());
        }
        return out;
    }

    const rpc = (method, params) => eth.request({ method, params });
    const say = (t, bad) => { $('msg').textContent = t; $('msg').className = 'small' + (bad ? ' err' : ''); };
    const fmt = (wei) => (Number(wei) / 1e18).toFixed(6).replace(/0+$/, '').replace(/\.$/, '') + ' ETH';
    const onNet = async () => BigInt(await rpc('eth_chainId', [])) === BigInt(NET.id);
    const picks = () => document.querySelectorAll('.pick button');

    /* A plan is trusted only as far as these checks: every call is well-formed
       hex, goes to a known function, and a storage call names one of the two
       known backends. */
    function checkPlan(p) {
        if (!p || !Array.isArray(p.files)) throw new Error('a plan file is malformed');
        for (const f of p.files) {
            for (const k of ['write', 'node', 'file']) {
                if (typeof f[k] !== 'string' || !HEX.test(f[k])) throw new Error('a plan file holds a malformed call');
            }
            if (!f.write.startsWith('0x' + SEL.write) || !f.node.startsWith('0x' + SEL.node) || !f.file.startsWith('0x' + SEL.file)) {
                throw new Error('a plan file holds a call this page does not send');
            }
            const w = f.write.slice(10, 74).toLowerCase();
            if (w.length !== 64 || !/^0{24}/.test(w) || !BACKENDS.includes(w.slice(24))) {
                throw new Error('a plan file names a storage backend this page does not use');
            }
            for (const k of ['cid', 'chunkId', 'nodeId']) {
                if (typeof f[k] !== 'string' || !/^0x[0-9a-f]{64}$/.test(f[k])) throw new Error('a plan file holds a malformed id');
            }
        }
        return p;
    }

    async function exists(store, sel, ids) {
        if (!ids.length) return [];
        const r = results(await rpc('eth_call', [{ to: store, data: multicall(ids.map((i) => sel + strip(i))) }, 'latest']), ids.length);
        return r.map((x) => {
            const v = BigInt(x);
            if (v > 1n) throw new Error('unexpected reply from the network; nothing was sent');
            return v === 1n;
        });
    }

    /* Simulate a transaction as the sponsor and require that the stores return
       exactly the planned ids. */
    async function simulate(tx, expect) {
        const got = results(await rpc('eth_call', [tx, 'latest']), expect.length);
        if (got.some((g, i) => g !== expect[i].toLowerCase())) {
            throw new Error('the storage contracts would not return the expected ids; nothing was sent');
        }
    }

    /* Choose unstored badges from the open batches, a random group at a time. */
    async function pick(n) {
        const groups = [];
        for (let k = status.from; k <= status.to; k++) for (let g = 0; g < 10; g++) groups.push([k, g]);
        for (let i = groups.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [groups[i], groups[j]] = [groups[j], groups[i]];
        }
        const files = [], seen = new Set();   // two events can share one artwork file; it is stored once
        for (const [k, g] of groups) {
            if (files.length >= n) break;
            const r = await fetch(DATA + 'plans/' + String(k).padStart(4, '0') + '-' + g + '.json');
            if (!r.ok) continue;
            const p = checkPlan(await r.json());
            const have = await exists(FILE_STORE, SEL.fileExists, p.files.map((f) => f.cid));
            const todo = p.files.filter((f, i) => !have[i] && !seen.has(f.cid) && !seen.has(f.chunkId) && seen.add(f.cid) && seen.add(f.chunkId));
            if (!todo.length) continue;
            const chunks = await exists(CHUNK_STORE, SEL.chunkExists, todo.map((f) => f.chunkId));
            todo.forEach((f, i) => { if (files.length < n) files.push({ ...f, chunkStored: chunks[i] }); });
        }
        return files;
    }

    /* A transaction is a list of items; each item is the calls for one badge,
       the ids they must return, and the id whose existence means the item is
       already stored. */
    const build = (t) => ({ from: account, to: t.to, data: multicall(t.items.flatMap((i) => i.calls)), value: '0x0', chainId: NET.id });

    /* Fifty badges at a time: their images, then their file records, so an
       interrupted run leaves little half done. */
    function plan(files) {
        const txs = [];
        for (let i = 0; i < files.length; i += GROUP) {
            const part = files.slice(i, i + GROUP), w = part.filter((f) => !f.chunkStored);
            for (let j = 0; j < w.length; j += PER_TX) {
                txs.push({
                    what: 'badge image', to: CHUNK_STORE, probe: SEL.chunkExists,
                    items: w.slice(j, j + PER_TX).map((f) => ({ calls: [f.write], ids: [f.chunkId], key: f.chunkId }))
                });
            }
            txs.push({
                what: 'file record', to: FILE_STORE, probe: SEL.fileExists, after: true,
                items: part.map((f) => ({ calls: [f.node, f.file], ids: [f.nodeId, f.cid], key: f.cid }))
            });
        }
        for (const t of txs) t.label = 'Store ' + t.items.length + ' ' + t.what + (t.items.length > 1 ? 's' : '');
        return txs;
    }

    async function gasPrice() {
        const price = BigInt(await rpc('eth_gasPrice', []));
        if (price > MAX_GAS_PRICE) throw new Error('gas on ' + NET.name + ' is unusually high right now, so this page will not send. Try again later');
        return price;
    }

    async function quote(n) {
        if (busy) return;
        const seq = ++quoteSeq;
        chosen = null;
        say('Checking what is already stored…');
        $('quote').hidden = true;
        if (!await onNet()) throw new Error('your wallet is not on ' + NET.name);
        const files = await pick(n);
        if (seq !== quoteSeq) return;   // a newer pick replaced this one
        if (!files.length) { say('Everything open for sponsoring is already stored. Thank you; check back tomorrow.'); return; }
        const txs = plan(files), price = await gasPrice();
        let gas = 0n;
        for (const t of txs) gas += t.after ? FILE_GAS_PER_BADGE * BigInt(t.items.length) : BigInt(await rpc('eth_estimateGas', [build(t)]));
        if (seq !== quoteSeq || busy) return;
        chosen = { files, txs };
        $('qn').textContent = files.length + (files.length < n ? ' (all that is left of ' + n + ')' : '');
        $('qtx').textContent = txs.length + ' in your wallet, one after another';
        $('qcost').textContent = fmt(gas * price);
        $('start').textContent = 'Store them';
        $('quote').hidden = false;
        say('');
    }

    async function send(t, li) {
        if (t.to !== CHUNK_STORE && t.to !== FILE_STORE) throw new Error('refusing to send to an unknown address');
        if (!await onNet()) throw new Error('your wallet changed network; nothing was sent');
        /* Someone else may have stored these since the quote: drop what is already there. */
        const have = await exists(t.to, t.probe, t.items.map((i) => i.key));
        t.items = t.items.filter((x, i) => !have[i]);
        if (!t.items.length) { li.textContent = t.label + ': already stored, skipped.'; li.className = 'done'; return; }
        await gasPrice();
        const tx = build(t);
        await simulate(tx, t.items.flatMap((i) => i.ids));
        tx.gas = '0x' + (BigInt(await rpc('eth_estimateGas', [tx])) * 12n / 10n).toString(16);
        if (!await onNet()) throw new Error('your wallet changed network; nothing was sent');
        li.textContent = t.label + ': confirm in your wallet…';
        const hash = await rpc('eth_sendTransaction', [Object.freeze(tx)]);
        const a = document.createElement('a');
        a.href = NET.tx + hash; a.textContent = 'view'; a.target = '_blank'; a.rel = 'noopener';
        li.replaceChildren(t.label + ': sent, waiting… ', a);
        for (let i = 0; ; i++) {
            await new Promise((r) => setTimeout(r, 2000));
            const rc = await rpc('eth_getTransactionReceipt', [hash]);
            if (rc) { if (rc.status !== '0x1') throw new Error('the transaction failed on chain'); break; }
            if (i >= 150) throw new Error('no confirmation after five minutes. If you sped it up or cancelled it in your wallet, wait for that to settle, then continue');
        }
        li.firstChild.textContent = t.label + ': stored. ';
        li.className = 'done';
    }

    async function run() {
        if (busy || !chosen) return;
        busy = true; quoteSeq++;
        const job = chosen;
        $('start').disabled = true;
        picks().forEach((b) => { b.disabled = true; });
        $('steps').replaceChildren();
        const lis = job.txs.map((t) => { const li = document.createElement('li'); li.textContent = t.label; $('steps').append(li); return li; });
        let ok = false;
        try {
            for (let i = 0; i < job.txs.length; i++) { say('Step ' + (i + 1) + ' of ' + job.txs.length); await send(job.txs[i], lis[i]); }
            ok = true;
            say('Done. ' + job.files.length + ' badges are stored on ' + NET.name + (NET === NETS.base
                ? '. They join the on-chain page when the daily job publishes their batch. Thank you.'
                : '. This is test mode: nothing is published from here.'));
        } catch (e) {
            say((e && e.code === 4001 ? 'You declined in your wallet. ' : 'Stopped: ' + (e && e.message || e) + '. ')
                + 'Anything already confirmed stays stored. Press Continue to go on with the rest.', true);
        }
        busy = false;
        $('start').disabled = false;
        picks().forEach((b) => { b.disabled = false; if (ok) b.setAttribute('aria-pressed', 'false'); });
        if (ok) { chosen = null; $('quote').hidden = true; } else $('start').textContent = 'Continue';
    }

    async function connect() {
        eth = window.ethereum;
        if (!eth) {
            say('No browser wallet found. Open this page in a browser with a wallet such as MetaMask or Rabby, or in your wallet app\'s browser.', true);
            return;
        }
        try {
            account = (await rpc('eth_requestAccounts', []))[0];
            if (!await onNet()) {
                try { await rpc('wallet_switchEthereumChain', [{ chainId: NET.id }]); }
                catch (e) { if (e && e.code === 4902 && NET.add) await rpc('wallet_addEthereumChain', [NET.add]); else throw e; }
            }
            if (!await onNet()) throw new Error('wallet is not on ' + NET.name);
            $('acct').textContent = account.slice(0, 6) + '…' + account.slice(-4) + ' on ' + NET.name;
            $('connect').hidden = true;
            $('choose').hidden = false;
            say('');
            /* A quote belongs to one account on one network: drop it when either changes. */
            const drop = () => {
                quoteSeq++;
                if (busy) return;
                chosen = null;
                $('quote').hidden = true;
                picks().forEach((b) => b.setAttribute('aria-pressed', 'false'));
                say('Your wallet changed network or account. Reload this page to start again.', true);
                $('choose').hidden = true;
            };
            if (eth.on) { eth.on('chainChanged', drop); eth.on('accountsChanged', drop); }
        } catch (e) {
            say('Could not connect: ' + (e && e.message || e), true);
        }
    }

    document.querySelectorAll('.netname').forEach((e) => { e.textContent = NET.name; });
    if (NET !== NETS.base) $('net').textContent = 'Test mode: ' + NET.name + '. Check that your wallet shows ' + NET.name + ' before each confirmation.';
    $('connect').onclick = connect;
    $('start').onclick = run;
    picks().forEach((b) => {
        b.onclick = async () => {
            if (busy) return;
            picks().forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
            $('steps').replaceChildren();
            try { await quote(Number(b.dataset.n)); } catch (e) { say('Could not prepare: ' + (e && e.message || e) + '.', true); }
        };
    });

    /* The data host's edge caches JSON by address for an hour; a per-minute query string makes
       each minute's request a new address, so opening or closing shows within a minute. */
    fetch(DATA + 'status.json?m=' + Math.floor(Date.now() / 60000), { cache: 'no-store' }).then((r) => r.json()).then((s) => {
        const int = (v) => Number.isInteger(v) && v >= 0 && v < 2000;
        if (!int(s.from) || !int(s.to) || s.to < s.from || s.to - s.from > 60) throw new Error('bad status');
        status = { from: s.from, to: s.to };
        const live = s.live === true, open = live || NET !== NETS.base;
        $('app').hidden = !open;
        $('closed').hidden = open;
        if (live && NET === NETS.base) {
            $('daddr').textContent = DONATE;
            $('donate').hidden = false;
            $('dcopy').onclick = () => navigator.clipboard.writeText(DONATE).then(() => { $('dcopy').textContent = 'Copied'; });
        }
    }).catch(() => {
        $('app').hidden = true;
        $('closed').hidden = false;
        $('closed').textContent = 'Could not load the sponsoring status.';
    });
})();
