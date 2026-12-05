// ==UserScript==
// @name         LEV_WEB MaxColor - Monitor de alavancagem XM
// @namespace    maxcolor.levweb
// @version      1.0.2
// @description  Le o "Requisito de margem" do bilhete de ordens da XM (area de membros), estima a alavancagem, alarma quando reduzida e grava relatorio CSV. Nao clica, nao faz login, nao envia ordens.
// @match        https://my.xm.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      ntfy.sh
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* =====================  CONFIGURACAO  ===================== */
  var CFG = {
    NORMAL_LEVERAGE: 1000,   // alavancagem normal da sua conta (pode mudar no painel)
    WARN_PCT: 90,            // abaixo disso (% do normal) = ATENCAO
    RED_PCT: 80,             // abaixo disso (% do normal) = REDUZIDA
    CONFIRM_READS: 2,        // leituras seguidas iguais para confirmar mudanca de estado
    READ_MS: 1000,           // intervalo de leitura da pagina
    LOG_EVERY_S: 5,          // grava uma linha no relatorio a cada N segundos
    STALE_S: 45,             // sem leitura valida por mais que isso = SEM LEITURA
    QTY_OVERRIDE: null,      // ex.: 0.1 para forcar a quantidade, em vez de ler da tela
    SERVER_OFFSET_H: 2,      // fuso do servidor XM em relacao ao GMT (inverno +2, verao +3)
    KEEP_DAYS: 14,           // dias de leituras mantidos no navegador
    NTFY_BASE: 'https://ntfy.sh',
    HEARTBEAT_S: 15          // envio periodico ao EA (so se o envio estiver ligado)
  };
  var STATE_NAME = ['NORMAL', 'ATENCAO', 'REDUZIDA', 'SEM LEITURA'];
  var STATE_COL = ['#2fbf5b', '#f2b01e', '#e5484d', '#8b95a5'];

  /* =====================  UTILIDADES  ===================== */
  var pad = function (n) { return String(n).padStart(2, '0'); };
  function gmGet(k, d) { try { var v = GM_getValue(k); return v === undefined ? d : v; } catch (e) { return d; } }
  function gmSet(k, v) { try { GM_setValue(k, v); } catch (e) { /* ignora */ } }
  function parseNum(s) {
    s = String(s).trim();
    if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s)) return parseFloat(s.replace(/\./g, '').replace(',', '.'));
    if (/^\d+,\d{1,2}$/.test(s)) return parseFloat(s.replace(',', '.'));
    return parseFloat(s.replace(/,/g, ''));
  }
  function utcStr(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '.' + pad(d.getUTCMonth() + 1) + '.' + pad(d.getUTCDate()) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
  }
  function localStr(ms) {
    var d = new Date(ms);
    return d.getFullYear() + '.' + pad(d.getMonth() + 1) + '.' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function srvStr(ms) { return utcStr(ms + CFG.SERVER_OFFSET_H * 36e5); }
  function hms(ms) { var d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function fmtLev(v) { if (!(v > 0) || !isFinite(v)) return '--'; return '~1:' + (v >= 100 ? Math.round(v / 10) * 10 : Math.round(v)); }
  function fmtDur(s) { s = Math.round(s); var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return h ? h + 'h ' + pad(m) + 'm' : (m ? m + 'm ' + pad(x) + 's' : x + 's'); }
  function symbolName() {
    try { var m = /symbol-info\/([^/?#]+)/.exec(location.pathname); return m ? decodeURIComponent(m[1]) : 'SYMBOL'; } catch (e) { return 'SYMBOL'; }
  }

  /* =====================  ESTADO  ===================== */
  var ST = {
    sym: symbolName() + '@WEB',
    start: Date.now(),
    state: 3, pending: 3, pendCount: 0,
    last: null,          // ultima leitura valida {t, margin, price, qty, impl, rel}
    lastLogT: 0, lastBeatT: 0,
    todayReads: 0, todayEpisodes: 0,
    cur: null,           // episodio em andamento
    muted: false,        // alarme silenciado neste episodio
    soundOn: gmGet('soundOn', true),
    ntfyOn: gmGet('ntfyOn', false),
    topic: gmGet('topic', ''),
    normal: gmGet('normal', CFG.NORMAL_LEVERAGE),
    qtyManual: gmGet('qtyManual', 0),
    why: 'aguardando',
    staleWarnT: 0
  };
  if (!ST.topic) { ST.topic = 'levweb-' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10); gmSet('topic', ST.topic); }

  /* =====================  ARMAZENAMENTO (IndexedDB)  ===================== */
  var dbp = null, mem = { r: [], ev: [] };
  function openDb() {
    if (dbp) return dbp;
    dbp = new Promise(function (res) {
      try {
        var q = indexedDB.open('levweb_v1', 1);
        q.onupgradeneeded = function () { var d = q.result; d.createObjectStore('r', { keyPath: 't' }); d.createObjectStore('ev', { keyPath: 't0' }); };
        q.onsuccess = function () { res(q.result); };
        q.onerror = function () { res(null); };
      } catch (e) { res(null); }
    });
    return dbp;
  }
  function dbPut(store, obj) {
    return openDb().then(function (db) {
      if (!db) { mem[store].push(obj); return; }
      return new Promise(function (res) { var tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(obj); tx.oncomplete = res; tx.onerror = res; });
    });
  }
  function dbRange(store, a, b) {
    return openDb().then(function (db) {
      if (!db) return mem[store].filter(function (x) { var k = store === 'r' ? x.t : x.t0; return k >= a && k <= b; });
      return new Promise(function (res) {
        var out = [], tx = db.transaction(store, 'readonly'), rq = tx.objectStore(store).openCursor(IDBKeyRange.bound(a, b));
        rq.onsuccess = function () { var c = rq.result; if (c) { out.push(c.value); c.continue(); } else res(out); };
        rq.onerror = function () { res(out); };
      });
    });
  }
  function dbPurge() {
    var lim = Date.now() - CFG.KEEP_DAYS * 864e5;
    openDb().then(function (db) {
      if (!db) return;
      ['r', 'ev'].forEach(function (s) { var tx = db.transaction(s, 'readwrite'); tx.objectStore(s).delete(IDBKeyRange.upperBound(lim)); });
    });
  }

  /* =====================  LEITURA DA PAGINA  ===================== */
  function readPage() {
    var txt = document.body ? document.body.innerText : '';
    var mm = /(?:Requisito de margem|Margin requirement|Margen requerida|Margem necess[aá]ria)\s*:?\s*\$?\s*([\d.,]+)/i.exec(txt);
    if (!mm) return { ok: false, why: 'nao achei "Requisito de margem" na tela' };
    var margin = parseNum(mm[1]);
    if (!(margin > 0)) return { ok: false, why: 'margem invalida' };
    var pm = /COMPRAR\s*([\d.,]+)/i.exec(txt) || /VENDER\s*([\d.,]+)/i.exec(txt) || /BUY\s*([\d.,]+)/i.exec(txt) || /SELL\s*([\d.,]+)/i.exec(txt);
    var price = pm ? parseNum(pm[1]) : null;
    if (!(price > 0)) return { ok: false, why: 'nao achei o preco (COMPRAR/VENDER)' };
    var qty = null, seen = [];
    if (CFG.QTY_OVERRIDE) qty = CFG.QTY_OVERRIDE;
    else if (ST.qtyManual > 0) qty = ST.qtyManual;
    else {
      var qm = /([\d]+(?:[.,]\d+)?)\s*(?:Troy\s*Ounce|oz\b|on[cç]a)/i.exec(txt);
      if (qm) qty = parseNum(qm[1]);
      else {
        var ins = document.querySelectorAll('input,textarea,[contenteditable="true"]');
        for (var i = 0; i < ins.length && qty === null; i++) {
          var v = ('value' in ins[i] && ins[i].value !== undefined) ? ins[i].value : ins[i].textContent;
          v = String(v || '').trim();
          if (!v) continue;
          if (seen.length < 4) seen.push('"' + v.slice(0, 24) + '"');
          var vm = /^(\d+(?:[.,]\d+)?)\s*(troy|ounce|oz|onça|onca|lotes?)?/i.exec(v);
          if (!vm) continue;
          var ctx = v, e = ins[i];
          for (var k = 0; k < 3 && e; k++) { e = e.parentElement; if (e) ctx += ' ' + e.innerText; }
          if (vm[2] || /troy|quantidade|ounce/i.test(ctx)) qty = parseNum(vm[1]);
        }
      }
    }
    if (!(qty > 0)) return { ok: false, why: 'nao achei a quantidade. Preencha "Quantidade manual" em Config. Campos vistos: ' + (seen.join(', ') || 'nenhum') };
    var impl = qty * price / margin;
    return { ok: true, margin: margin, price: price, qty: qty, impl: impl, rel: impl / ST.normal * 100 };
  }
  function classify(rel) { return rel < CFG.RED_PCT ? 2 : (rel < CFG.WARN_PCT ? 1 : 0); }

  /* =====================  ALARME  ===================== */
  var audio = null, sirenT = null, flashT = null, origTitle = document.title;
  function ensureAudio() {
    try {
      if (!audio) { var AC = window.AudioContext || window.webkitAudioContext; if (AC) audio = new AC(); }
      if (audio && audio.state === 'suspended') audio.resume();
    } catch (e) { /* ignora */ }
    return audio;
  }
  function beep(f, d, v) {
    var a = ST.soundOn ? ensureAudio() : null; if (!a) return;
    try {
      var o = a.createOscillator(), g = a.createGain();
      o.type = 'square'; o.frequency.value = f; g.gain.value = v || 0.12;
      o.connect(g); g.connect(a.destination); o.start(); o.stop(a.currentTime + d);
    } catch (e) { /* ignora */ }
  }
  function siren() { beep(880, 0.25); setTimeout(function () { beep(660, 0.25); }, 300); }
  function startSiren() { if (!sirenT) { siren(); sirenT = setInterval(siren, 900); } }
  function stopSiren() { if (sirenT) { clearInterval(sirenT); sirenT = null; } }
  function startFlash(txt) {
    if (flashT) return; var on = false;
    flashT = setInterval(function () { on = !on; document.title = on ? txt : origTitle; }, 800);
  }
  function stopFlash() { if (flashT) { clearInterval(flashT); flashT = null; } document.title = origTitle; }
  function sysNotify(title, body) {
    try { if (window.Notification && Notification.permission === 'granted') new Notification(title, { body: body }); } catch (e) { /* ignora */ }
  }

  /* =====================  ENVIO AO EA / CELULAR (ntfy)  ===================== */
  function ntfyPost(suffix, body, headers) {
    if (!ST.ntfyOn) return;
    try {
      GM_xmlhttpRequest({ method: 'POST', url: CFG.NTFY_BASE + '/' + ST.topic + suffix, data: body, headers: headers || {}, timeout: 8000, onerror: function () { ST.ntfyErr = Date.now(); }, ontimeout: function () { ST.ntfyErr = Date.now(); } });
    } catch (e) { ST.ntfyErr = Date.now(); }
  }
  function sendBeat(force) {
    var now = Date.now();
    if (!force && now - ST.lastBeatT < CFG.HEARTBEAT_S * 1000) return;
    ST.lastBeatT = now;
    var r = ST.last;
    var body = 'LEVWEB|1|' + now + '|' + ST.state + '|' + (r ? r.impl.toFixed(1) : 0) + '|' + (r ? r.margin.toFixed(4) : 0) + '|' + (r ? r.price : 0) + '|' + (r ? r.qty : 0) + '|' + ST.normal;
    ntfyPost('-d', body);
  }
  function sendAlert(title, msg, prio, tag) {
    ntfyPost('-a', msg, { Title: title, Priority: String(prio), Tags: tag });
  }

  /* =====================  REGISTRO E EPISODIOS  ===================== */
  function logRow(tag) {
    var r = ST.last; if (!r) return;
    var rec = { t: Date.now(), st: ST.state, impl: r.impl, margin: r.margin, price: r.price, qty: r.qty, rel: r.rel, tag: tag };
    if (rec.t <= ST.lastLogT) rec.t = ST.lastLogT + 1;
    ST.lastLogT = rec.t; ST.todayReads++;
    dbPut('r', rec);
  }
  function onTransition(from, to, r) {
    var now = Date.now();
    if (to === 2) {
      ST.cur = { t0: now, minImpl: r ? r.impl : 0, minRel: r ? r.rel : 0 };
      ST.muted = false; ST.todayEpisodes++;
      logRow('REDUCAO_DETECTADA');
      var m = 'ALAVANCAGEM REDUZIDA ' + fmtLev(r.impl) + ' (' + r.rel.toFixed(0) + '% do normal ' + fmtLev(ST.normal) + ') | margem ' + r.margin + ' | ' + ST.sym;
      sendAlert('LEV_WEB REDUZIDA ' + fmtLev(r.impl), m, 5, 'rotating_light');
      sysNotify('Alavancagem REDUZIDA ' + fmtLev(r.impl), m);
    } else if (from === 2) {
      var c = ST.cur;
      if (c) {
        var ev = { t0: c.t0, t1: now, dur: (now - c.t0) / 1000, minImpl: c.minImpl, minRel: c.minRel, st: 2 };
        dbPut('ev', ev);
        ST.cur = null;
        logRow('REDUCAO_ENCERRADA');
        var m2 = 'ALAVANCAGEM NORMALIZADA ' + (r ? fmtLev(r.impl) : '') + ' | durou ' + fmtDur(ev.dur) + ' | minima ' + fmtLev(ev.minImpl);
        sendAlert('LEV_WEB NORMALIZADA', m2, 3, 'white_check_mark');
        sysNotify('Alavancagem normalizada', m2);
      }
    } else if (to === 1) {
      logRow('ATENCAO_ABAIXO_DO_NORMAL');
      sendAlert('LEV_WEB ATENCAO ' + fmtLev(r.impl), 'Alavancagem abaixo do normal: ' + fmtLev(r.impl) + ' (' + r.rel.toFixed(0) + '%)', 4, 'warning');
    } else if (to === 3) {
      logRow('SEM_LEITURA');
      sendAlert('LEV_WEB SEM LEITURA', 'O script nao esta lendo a margem na pagina: ' + ST.why, 4, 'question');
    } else if (to === 0) {
      logRow(from === 3 ? 'INICIO' : 'VOLTOU_AO_NORMAL');
    }
    sendBeat(true);
    applyAlarm();
  }
  function applyAlarm() {
    if (ST.state === 2) {
      if (!ST.muted) startSiren();
      startFlash('!! REDUZIDA ' + (ST.last ? fmtLev(ST.last.impl) : ''));
    } else {
      stopSiren();
      if (ST.state === 1) startFlash('! ATENCAO ' + (ST.last ? fmtLev(ST.last.impl) : '')); else stopFlash();
      if (ST.state === 0) { beep(660, 0.15); setTimeout(function () { beep(880, 0.2); }, 220); }
    }
    render();
  }

  /* =====================  LOOP PRINCIPAL  ===================== */
  function tick() {
    var now = Date.now(), res;
    try { res = readPage(); } catch (e) { res = { ok: false, why: 'erro de leitura: ' + e.message }; }
    var newState;
    if (res.ok) {
      ST.last = { t: now, margin: res.margin, price: res.price, qty: res.qty, impl: res.impl, rel: res.rel };
      ST.why = 'ok';
      newState = classify(res.rel);
      if (ST.cur && res.impl < ST.cur.minImpl) { ST.cur.minImpl = res.impl; ST.cur.minRel = res.rel; }
    } else {
      ST.why = res.why;
      var age = ST.last ? (now - ST.last.t) / 1000 : (now - ST.start) / 1000;
      newState = (age > CFG.STALE_S && (now - ST.start) > 90000) ? 3 : ST.state;
    }
    if (newState !== ST.state) {
      if (newState === ST.pending) ST.pendCount++; else { ST.pending = newState; ST.pendCount = 1; }
      if (ST.pendCount >= CFG.CONFIRM_READS || newState === 3) {
        var from = ST.state; ST.state = newState; ST.pendCount = 0;
        onTransition(from, newState, ST.last);
      }
    } else { ST.pending = ST.state; ST.pendCount = 0; }
    if (res.ok && now - ST.lastLogT >= CFG.LOG_EVERY_S * 1000) logRow('LEITURA');
    sendBeat(false);
    render();
  }

  /* =====================  RELATORIOS  ===================== */
  function download(name, text) {
    var b = new Blob([text], { type: 'text/csv;charset=utf-8' }), a = document.createElement('a');
    a.href = URL.createObjectURL(b); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }
  function csvOfReads(rows) {
    var h = 'hora_servidor;hora_local;hora_gmt;simbolo;alav_conta;lote;margem;alav_implicita;relativa_pct;tag';
    var out = [h];
    rows.forEach(function (x) {
      out.push([srvStr(x.t), localStr(x.t), utcStr(x.t), ST.sym, 0, x.qty, x.margin.toFixed(4), x.impl.toFixed(1), x.rel.toFixed(1), x.tag].join(';'));
    });
    return out.join('\r\n') + '\r\n';
  }
  function csvOfEpisodes(evs) {
    var out = ['simbolo;evento;inicio_servidor;fim_servidor;duracao_s;relativa_min_pct;alav_conta'];
    evs.forEach(function (e) { out.push([ST.sym, 'FIM', srvStr(e.t0), srvStr(e.t1), Math.round(e.dur), e.minRel.toFixed(1), 0].join(';')); });
    return out.join('\r\n') + '\r\n';
  }
  function dayStart(off) { var d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() - (off || 0) * 864e5; }
  function reportReads(kind) {
    var a = kind === 'today' ? dayStart(0) : (kind === '24h' ? Date.now() - 864e5 : 0), b = Date.now() + 1000;
    var d = new Date(), tag = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate());
    return dbRange('r', a, b).then(function (rows) {
      download('LEV_WEB_' + (kind === 'today' ? tag : kind === '24h' ? '24h_' + tag : 'tudo_' + tag) + '.csv', csvOfReads(rows));
      return rows.length;
    });
  }
  function reportEpisodes() {
    return dbRange('ev', 0, Date.now() + 1000).then(function (evs) {
      var d = new Date(), tag = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate());
      download('LEV_WEB_EPISODIOS_' + tag + '.csv', csvOfEpisodes(evs));
      return evs.length;
    });
  }
  function reportSummary() {
    return Promise.all([dbRange('r', 0, Date.now() + 1000), dbRange('ev', 0, Date.now() + 1000)]).then(function (p) {
      var rows = p[0], evs = p[1], t = [];
      var cnt = [0, 0, 0, 0]; rows.forEach(function (x) { cnt[x.st] = (cnt[x.st] || 0) + 1; });
      t.push('RELATORIO LEV_WEB (' + ST.sym + ')');
      t.push('gerado em: local ' + localStr(Date.now()) + ' | servidor ' + srvStr(Date.now()) + ' | gmt ' + utcStr(Date.now()));
      t.push('normal configurado: 1:' + ST.normal + ' | atencao < ' + CFG.WARN_PCT + '% | reduzida < ' + CFG.RED_PCT + '%');
      if (rows.length) t.push('periodo: ' + srvStr(rows[0].t) + ' ate ' + srvStr(rows[rows.length - 1].t) + ' (servidor)');
      t.push('linhas gravadas: ' + rows.length + ' (normal ' + cnt[0] + ', atencao ' + cnt[1] + ', reduzida ' + cnt[2] + ', sem leitura ' + cnt[3] + ')');
      t.push('episodios de reducao: ' + evs.length);
      evs.forEach(function (e) { t.push('  ' + srvStr(e.t0) + ' -> ' + srvStr(e.t1) + ' (servidor) | durou ' + fmtDur(e.dur) + ' | minima ' + fmtLev(e.minImpl) + ' (' + e.minRel.toFixed(0) + '%)'); });
      var d = new Date(); download('LEV_WEB_RESUMO_' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.txt', t.join('\r\n') + '\r\n');
      return rows.length;
    });
  }

  /* =====================  PAINEL (Shadow DOM)  ===================== */
  var host = null, sh = null, ui = {};
  function build() {
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;left:12px;bottom:12px;z-index:2147483647;';
    sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML = '<style>' +
      '*{box-sizing:border-box;font-family:Inter,system-ui,Segoe UI,sans-serif}' +
      '.card{width:292px;background:#10151c;color:#e8edf3;border:1px solid #2a3340;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.45);font-size:12px;overflow:hidden}' +
      '.hd{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;background:#161d27;border-bottom:1px solid #2a3340;font-weight:600}' +
      '.hd button{all:unset;cursor:pointer;padding:0 6px;color:#98a3b2}' +
      '.bd{padding:10px}' +
      '.st{display:flex;align-items:baseline;gap:8px}' +
      '.stn{font-size:18px;font-weight:700}.stl{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}' +
      '.sub{color:#98a3b2;margin-top:2px}' +
      '.grid{display:grid;grid-template-columns:1fr 1fr;gap:4px 10px;margin:8px 0;color:#98a3b2;font-variant-numeric:tabular-nums}.grid b{color:#e8edf3;font-weight:500}' +
      '.row{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}' +
      'button.b{background:#1d2530;color:#e8edf3;border:1px solid #2f3a49;border-radius:7px;padding:5px 8px;cursor:pointer;font-size:12px}button.b:hover{border-color:#4c8dff}' +
      'label{display:flex;align-items:center;gap:6px;margin-top:6px;color:#c6cfda}' +
      'input[type=text],input[type=number]{width:100%;background:#0b0f14;color:#e8edf3;border:1px solid #2f3a49;border-radius:6px;padding:4px 6px;font-size:11px}' +
      '.cfg{display:none;margin-top:8px;border-top:1px solid #2a3340;padding-top:8px}.cfg.on{display:block}' +
      '.note{color:#7e8a9a;font-size:11px;margin-top:6px;line-height:1.35}' +
      '.ban{position:fixed;left:0;right:0;top:0;padding:14px 16px;text-align:center;font-weight:700;font-size:20px;color:#fff;display:none;z-index:2147483647}' +
      '.ban button{margin-left:14px;padding:5px 12px;border-radius:8px;border:2px solid #fff;background:transparent;color:#fff;font-weight:700;cursor:pointer}' +
      '</style>' +
      '<div class="ban" id="ban"><span id="bant"></span><button id="mute">Silenciar</button></div>' +
      '<div class="card"><div class="hd"><span>LEV_WEB &middot; <span id="sym"></span></span><button id="col" title="Recolher">&#8211;</button></div>' +
      '<div class="bd" id="bd">' +
      '<div class="st"><span class="stn" id="stn">--</span><span class="stl" id="stl"></span></div><div class="sub" id="sub"></div>' +
      '<div class="grid"><span>Margem</span><b id="mg">--</b><span>Preco</span><b id="pr">--</b><span>Quantidade</span><b id="qt">--</b><span>Ultima leitura</span><b id="lt">--</b><span>Linhas hoje</span><b id="nr">0</b><span>Episodios hoje</span><b id="ne">0</b></div>' +
      '<div class="row"><button class="b" id="snd">Som: --</button><button class="b" id="tst">Testar alarme</button><button class="b" id="cfgb">Config</button></div>' +
      '<div class="row"><button class="b" id="r1">CSV hoje</button><button class="b" id="r2">CSV 24h</button><button class="b" id="r3">Episodios</button><button class="b" id="r4">Resumo</button></div>' +
      '<div class="cfg" id="cfg">' +
      '<label>Alavancagem normal <input type="number" id="nrm" min="1" step="1" style="width:80px"></label>' +
      '<label>Quantidade manual (0 = automatica) <input type="number" id="qtm" min="0" step="0.01" style="width:70px"></label>' +
      '<label><input type="checkbox" id="ntf"> Enviar ao EA e ao celular (ntfy)</label>' +
      '<div class="note">Topico (copie para o EA e para o app ntfy):</div><input type="text" id="top" readonly>' +
      '<div class="note" id="ntfinfo"></div></div>' +
      '<div class="note" id="why"></div></div></div>';
    ['ban', 'bant', 'mute', 'sym', 'col', 'bd', 'stn', 'stl', 'sub', 'mg', 'pr', 'qt', 'lt', 'nr', 'ne', 'snd', 'tst', 'cfgb', 'r1', 'r2', 'r3', 'r4', 'cfg', 'nrm', 'qtm', 'ntf', 'top', 'ntfinfo', 'why'].forEach(function (id) { ui[id] = sh.getElementById(id); });
    ui.sym.textContent = ST.sym;
    ui.nrm.value = ST.normal; ui.qtm.value = ST.qtyManual; ui.ntf.checked = ST.ntfyOn; ui.top.value = ST.topic;
    ui.col.onclick = function () { ui.bd.style.display = ui.bd.style.display === 'none' ? '' : 'none'; };
    ui.cfgb.onclick = function () { ui.cfg.classList.toggle('on'); };
    ui.snd.onclick = function () {
      ST.soundOn = !ST.soundOn; gmSet('soundOn', ST.soundOn);
      if (ST.soundOn) { ensureAudio(); beep(880, 0.15); try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* ignora */ } }
      render();
    };
    ui.tst.onclick = function () { ensureAudio(); ST.test = Date.now(); startSiren(); render(); setTimeout(function () { ST.test = 0; if (ST.state !== 2) stopSiren(); render(); }, 4000); };
    ui.mute.onclick = function () { ST.muted = true; stopSiren(); render(); };
    ui.nrm.onchange = function () { var v = parseFloat(ui.nrm.value); if (v > 0) { ST.normal = v; gmSet('normal', v); } };
    ui.qtm.onchange = function () { var v = parseFloat(ui.qtm.value); ST.qtyManual = v > 0 ? v : 0; gmSet('qtyManual', ST.qtyManual); };
    ui.ntf.onchange = function () { ST.ntfyOn = ui.ntf.checked; gmSet('ntfyOn', ST.ntfyOn); if (ST.ntfyOn) sendBeat(true); render(); };
    ui.top.onclick = function () { ui.top.select(); };
    ui.r1.onclick = function () { reportReads('today'); };
    ui.r2.onclick = function () { reportReads('24h'); };
    ui.r3.onclick = function () { reportEpisodes(); };
    ui.r4.onclick = function () { reportSummary(); };
    document.documentElement.appendChild(host);
    document.addEventListener('click', function () { if (ST.soundOn) ensureAudio(); }, true);
  }
  function render() {
    if (!ui.stn) return;
    var s = ST.state, r = ST.last, col = STATE_COL[s];
    ui.stn.textContent = STATE_NAME[s]; ui.stn.style.color = col;
    ui.stl.textContent = r ? fmtLev(r.impl) : ''; ui.stl.style.color = col;
    ui.sub.textContent = r ? (r.rel.toFixed(0) + '% do normal (' + fmtLev(ST.normal) + ')') : 'sem leitura ainda';
    ui.mg.textContent = r ? '$' + r.margin : '--'; ui.pr.textContent = r ? r.price : '--'; ui.qt.textContent = r ? r.qty : '--';
    ui.lt.textContent = r ? hms(r.t) : '--'; ui.nr.textContent = ST.todayReads; ui.ne.textContent = ST.todayEpisodes;
    ui.snd.textContent = ST.soundOn ? 'Som: ligado' : 'Som: desligado';
    ui.why.textContent = ST.why === 'ok' ? '' : 'Aviso: ' + ST.why;
    ui.ntfinfo.textContent = ST.ntfyOn ? ('Envio ligado' + (ST.ntfyErr && Date.now() - ST.ntfyErr < 60000 ? ' (falha recente de rede)' : '') + '. Alertas: ' + ST.topic + '-a | dados: ' + ST.topic + '-d') : 'Envio desligado.';
    var showBan = (s === 2 && !ST.muted) || s === 3 || ST.test;
    ui.ban.style.display = (s === 2 || s === 3 || ST.test) ? 'block' : 'none';
    if (ST.test) { ui.ban.style.background = STATE_COL[2]; ui.bant.textContent = 'TESTE DE ALARME'; ui.mute.style.display = 'none'; }
    else if (s === 2) { ui.ban.style.background = STATE_COL[2]; ui.bant.textContent = 'ALAVANCAGEM REDUZIDA ' + (r ? fmtLev(r.impl) : '') + (ST.muted ? ' (silenciado)' : ''); ui.mute.style.display = ST.muted ? 'none' : ''; }
    else if (s === 3) { ui.ban.style.background = '#6b7686'; ui.bant.textContent = 'SEM LEITURA DO SITE: ' + ST.why; ui.mute.style.display = 'none'; }
    void showBan;
  }

  /* =====================  INICIO  ===================== */
  function init() {
    build(); render(); dbPurge();
    // contadores do dia
    dbRange('r', dayStart(0), Date.now() + 1000).then(function (rows) { ST.todayReads = rows.length; render(); });
    dbRange('ev', dayStart(0), Date.now() + 1000).then(function (evs) { ST.todayEpisodes = evs.length; render(); });
    setInterval(tick, CFG.READ_MS);
    // v1.0.2: o site da XM recria a pagina (troca de conta, navegacao interna). Este vigia traz o painel de volta
    // e so o mostra nas paginas de simbolo (symbol-info).
    setInterval(function () {
      try {
        if (host && !document.documentElement.contains(host)) document.documentElement.appendChild(host);
        if (host) host.style.display = /symbol-info/.test(location.href) ? '' : 'none';
      } catch (e) { }
    }, 1500);
    window.addEventListener('beforeunload', function () { if (ST.cur) { dbPut('ev', { t0: ST.cur.t0, t1: Date.now(), dur: (Date.now() - ST.cur.t0) / 1000, minImpl: ST.cur.minImpl, minRel: ST.cur.minRel, st: 2 }); } });
    if (window.__LEVWEB_TEST) window.__LEVWEB_TEST.api = { ST: ST, CFG: CFG, tick: tick, readPage: readPage, csvOfReads: csvOfReads, csvOfEpisodes: csvOfEpisodes, dbRange: dbRange, parseNum: parseNum };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
