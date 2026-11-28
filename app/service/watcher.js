/* CleanFrame Home watcher: a Tizen web service bundled with the launcher.
 *
 * No root and no system settings. It polls the TV's local API on port 8001 and reopens
 * CleanFrame when Samsung Home has replaced it, so the remote's Home button behaves like a
 * CleanFrame button. Design follows AeroTizen's watcher (github.com/helalaou/AeroTizen).
 *
 * Reopening is skipped while:
 *  - an app CleanFrame opened is still on screen (or running but never reports visibility),
 *  - another installed app reports itself on screen,
 *  - CleanFrame was covered again within seconds of a reopen (Home pressed twice, or an app
 *    button pressed twice): the viewer meant to leave, so it waits until CleanFrame is back,
 *  - CleanFrame asked to step aside (Samsung Home, Settings, an input source),
 *  - Art Mode is on, or the TV is not powered on.
 *
 * The launcher sends service app controls (command=watch|pause). A loopback-only /status page
 * helps debugging over `sdb forward tcp:47791 tcp:47791`.
 */
/* global require, module, tizen, Buffer, setInterval, clearInterval */
'use strict';

var http = require('http');
var crypto = require('crypto');

var HOST = '127.0.0.1', TV_PORT = 8001, PORT = 47791;
var POLL_MS = 500, HIDDEN_GRACE_MS = 1500, WATCH_HIDDEN_GRACE_MS = 1500, COVER_GRACE_MS = 10000;
var REPEAT_LEAVE_MS = 8000, LAUNCH_COOLDOWN_MS = 4000, ART_BACKOFF_MS = 3000, REQUEST_TIMEOUT_MS = 1500;

var SELF = null, inventory = [], server = null, timer = null, busy = false;
var state = {
  selfVisible: null, hiddenSince: 0, paused: false, lastLaunch: 0, blockedUntil: 0,
  watched: null, log: []
};

function note(text) {
  state.log.push(new Date().toISOString().slice(11, 19) + ' ' + text);
  if (state.log.length > 40) state.log.shift();
}

/* The service shares the launcher's package: <package>.HomeWatcher beside <package>.<launcher>. */
function ownPackage() {
  try {
    var own = tizen.application.getCurrentApplication().appInfo;
    return own.packageId || own.id.split('.')[0];
  } catch (e) { return null; }
}

function getJson(path, done) {
  var finished = false, req;
  function finish(value) { if (!finished) { finished = true; clearTimeout(t); done(value); } }
  var t = setTimeout(function () { if (req) req.abort(); finish(null); }, REQUEST_TIMEOUT_MS);
  try {
    req = http.get({ host: HOST, port: TV_PORT, path: path }, function (res) {
      var body = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { body += c; if (body.length > 65536) { req.abort(); finish(null); } });
      res.on('end', function () {
        if (res.statusCode !== 200) { finish(null); return; }
        try { finish(JSON.parse(body)); } catch (e) { finish(null); }
      });
      res.on('error', function () { finish(null); });
    });
    req.on('error', function () { finish(null); });
  } catch (e) { finish(null); }
}

function appStatus(id, done) {
  getJson('/api/v2/applications/' + encodeURIComponent(id), function (v) {
    done(v && typeof v.visible === 'boolean' && typeof v.running === 'boolean' ? v : null);
  });
}

function powerOn(done) {
  getJson('/api/v2/', function (v) {
    var power = v && v.device && v.device.PowerState;
    done(!power || power === 'on');
  });
}

/* Ask the art-app channel for Art Mode status. Anything but a clear "off" blocks a relaunch. */
function artOff(done) {
  var finished = false, sock = null, input = Buffer.alloc(0), sent = false;
  var id = 'cleanframe-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  function finish(off, why) {
    if (finished) return;
    finished = true; clearTimeout(t);
    state.artLast = (off ? 'off' : 'blocked') + ': ' + (why || '?');
    try { if (sock) sock.destroy(); } catch (e) { /* closed */ }
    done(off);
  }
  var t = setTimeout(function () { finish(false, 'timeout, sent=' + sent); }, 2500);
  function sendText(text) {
    var data = Buffer.from(text, 'utf8'), mask = crypto.randomBytes(4), header, i;
    header = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length])
      : Buffer.from([0x81, 0x80 | 126, data.length >> 8, data.length & 255]);
    for (i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    sock.write(Buffer.concat([header, mask, data]));
  }
  function handle(text) {
    var msg;
    try { msg = JSON.parse(text); } catch (e) { return; }
    // The channel accepts requests once it reports ready.
    if (msg.event === 'ms.channel.ready' && !sent) {
      sent = true;
      sendText(JSON.stringify({ method: 'ms.channel.emit', params: { event: 'art_app_request', to: 'broadcast',
        data: JSON.stringify({ request: 'get_artmode_status', id: id, request_id: id }) } }));
    } else if (msg.event === 'd2d_service_message') {
      var reply;
      try { reply = typeof msg.data === 'string' ? JSON.parse(msg.data) : msg.data; } catch (e) { return; }
      if (reply && (reply.request_id === id || reply.id === id)) finish(reply.value === 'off', 'reply ' + reply.value);
      else if (reply && reply.value === 'on') finish(false, 'art event on');
    }
  }
  function receive(chunk) {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 2) {
      var len = input[1] & 0x7F, offset = 2;
      if (len === 126) { if (input.length < 4) return; len = input.readUInt16BE(2); offset = 4; }
      else if (len === 127) { finish(false, 'frame too large'); return; }
      if (input.length < offset + len) return;
      var op = input[0] & 0x0F, payload = input.slice(offset, offset + len);
      input = input.slice(offset + len);
      if (op === 1) handle(payload.toString('utf8'));
      else if (op === 8) { finish(false, 'channel closed'); return; }
    }
  }
  try {
    var req = http.request({ host: HOST, port: TV_PORT, method: 'GET',
      path: '/api/v2/channels/com.samsung.art-app?name=' + Buffer.from('CleanFrame').toString('base64'),
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') } });
    req.on('upgrade', function (res, socket, head) {
      sock = socket;
      socket.on('data', receive);
      socket.on('error', function () { finish(false, 'socket error'); });
      socket.on('close', function () { finish(false, 'socket closed, sent=' + sent); });
      if (head && head.length) receive(head);
    });
    req.on('response', function (res) { finish(false, 'no upgrade ' + res.statusCode); });
    req.on('error', function (e) { finish(false, 'request error ' + e.message); });
    req.end();
  } catch (e) { finish(false, 'threw ' + e.message); }
}

/* Checked on an LS03F (firmware 1301.0): in Art Mode the art channel reliably replies "on".
 * Outside Art Mode it replies "off" or stays silent, and org.tizen.art-app may stay resident
 * after Art Mode ends. So "on" blocks, "off" allows, and silence allows only when the art app
 * isn't running or a second query is silent too. */
function artModeOff(done) {
  function silent() { return /timeout/.test(state.artLast || ''); }
  artOff(function (off) {
    if (off) { done(true); return; }
    if (!silent()) { done(false); return; }
    try {
      tizen.application.getAppsContext(function (list) {
        var resident = list.some(function (c) { return c.appId === 'org.tizen.art-app'; });
        if (!resident) { done(true); return; }
        artOff(function (again) { done(again || silent()); });
      }, function () { done(false); });
    } catch (e) { done(false); }
  });
}

/* Installed third-party apps the local API reports on (system apps answer 404). */
function refreshInventory() {
  try {
    tizen.application.getAppsInfo(function (apps) {
      var ids = [];
      apps.forEach(function (a) {
        if (a.id !== SELF && /^[A-Za-z0-9]{10}\.[^.]+$/.test(a.id) && a.show !== false) ids.push(a.id);
      });
      inventory = ids.slice(0, 80);
    }, function () { /* keep previous inventory */ });
  } catch (e) { /* keep previous inventory */ }
}

/* Which inventory app, if any, reports itself on screen. */
function scan(done) {
  var result = { running: {}, visible: null }, left = inventory.length;
  if (!left) { done(result); return; }
  inventory.forEach(function (id) {
    appStatus(id, function (v) {
      if (v && v.running) result.running[id] = true;
      if (v && v.visible) result.visible = id;
      if (--left === 0) done(result);
    });
  });
}

function watch(id, why) {
  state.watched = { id: id, at: Date.now(), seen: false, hiddenSince: 0 };
  note('watching ' + id + ' (' + why + ')');
}

function relaunch(why) {
  var now = Date.now();
  if (now - state.lastLaunch < LAUNCH_COOLDOWN_MS || now < state.blockedUntil) { busy = false; return; }
  scan(function (result) {
    // An app the watcher didn't know about is on screen: follow it instead.
    if (result.visible) { watch(result.visible, 'visible'); busy = false; return; }
    // "Running" can't tell a newly opened app from a resident one: some apps (Stremio) flip
    // between running and stopped in the background. Apps opened outside CleanFrame that
    // don't report visibility are handled by the leave-again rule in tick() instead.
    powerOn(function (on) {
      if (!on) { state.blockedUntil = Date.now() + ART_BACKOFF_MS; busy = false; return; }
      artModeOff(function (off) {
        if (!off) { note('art check ' + state.artLast + ': wait'); state.blockedUntil = Date.now() + ART_BACKOFF_MS; busy = false; return; }
        appStatus(SELF, function (me) {
          if (!me || me.visible || state.paused) { busy = false; return; }
          state.lastLaunch = Date.now();
          note('reopen: ' + why);
          try {
            tizen.application.launch(SELF, function () { busy = false; }, function (e) {
              note('reopen failed: ' + (e && e.message)); busy = false;
            });
          } catch (e) { note('reopen threw: ' + e.message); busy = false; }
        });
      });
    });
  });
}

function tick() {
  if (busy || !SELF) return;
  busy = true;
  appStatus(SELF, function (me) {
    var now = Date.now();
    if (!me) { busy = false; return; }
    if (me.visible) {
      state.selfVisible = true; state.hiddenSince = 0; state.paused = false;
      if (state.watched && now - state.watched.at >= COVER_GRACE_MS) state.watched = null;
      busy = false;
      return;
    }
    if (state.selfVisible !== false) {
      state.hiddenSince = now;
      // Covered again right after a reopen: the viewer meant to leave (Home pressed twice, or
      // an app button for an app that never reports visibility). Step aside until CleanFrame
      // is back on screen.
      if (state.lastLaunch && now - state.lastLaunch < REPEAT_LEAVE_MS && !state.watched) {
        state.paused = true;
        note('left again right after reopen: stepping aside');
      }
    }
    state.selfVisible = false;
    if (state.paused || now - state.hiddenSince < HIDDEN_GRACE_MS) { busy = false; return; }
    var w = state.watched;
    if (!w) { relaunch('Samsung Home'); return; }
    appStatus(w.id, function (v) {
      if (!v || state.watched !== w) { busy = false; return; }
      if (v.visible) { w.seen = true; w.hiddenSince = 0; busy = false; return; }
      if (w.seen) {
        if (!w.hiddenSince) w.hiddenSince = Date.now();
        if (Date.now() - w.hiddenSince >= WATCH_HIDDEN_GRACE_MS) { state.watched = null; relaunch('Home in ' + w.id); return; }
        busy = false; return;
      }
      if (v.running) { busy = false; return; } // never reports visibility (e.g. YouTube): leave it be
      if (Date.now() - w.at >= COVER_GRACE_MS) { state.watched = null; relaunch(w.id + ' closed'); return; }
      busy = false;
    });
  });
}

function control(req, res) {
  var url = require('url').parse(req.url || '', true);
  res.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/contexts') {
    try {
      tizen.application.getAppsContext(function (list) {
        res.end(JSON.stringify(list.map(function (c) { return c.appId; })));
      }, function (e) { res.end(JSON.stringify({ error: e && e.message })); });
    } catch (e) { res.end(JSON.stringify({ error: e.message })); }
    return;
  } else if (url.pathname !== '/status') {
    res.statusCode = 404; res.end('{}'); return;
  }
  res.end(JSON.stringify({ self: SELF, art: state.artLast, paused: state.paused, watched: state.watched && state.watched.id,
    inventory: inventory.length, log: state.log }));
}

module.exports.onStart = function () {
  var pkg = ownPackage();
  note('service start, package ' + pkg);
  try {
    tizen.application.getAppsInfo(function (apps) {
      apps.forEach(function (a) { if (a.packageId === pkg && a.id.indexOf('Watcher') < 0 && !SELF) SELF = a.id; });
      if (!SELF) SELF = pkg + '.CleanFrame';
      note('launcher ' + SELF);
      refreshInventory();
    }, function () { SELF = pkg + '.CleanFrame'; refreshInventory(); });
  } catch (e) { SELF = pkg + '.CleanFrame'; }
  setInterval(refreshInventory, 60000);
  server = http.createServer(control);
  server.on('error', function (e) { note('server error ' + e.message); });
  server.listen(PORT, HOST);
  timer = setInterval(tick, POLL_MS);
};
/* Messages from the launcher arrive as service app controls: command=watch|pause|start, id. */
module.exports.onRequest = function () {
  try {
    var data = tizen.application.getCurrentApplication().getRequestedAppControl().appControl.data || [];
    var msg = {};
    data.forEach(function (d) { msg[d.key] = d.value && d.value[0]; });
    if (msg.command === 'watch' && /^[A-Za-z0-9._-]{3,80}$/.test(msg.id || '')) { state.paused = false; watch(msg.id, 'launcher'); }
    else if (msg.command === 'pause') { state.paused = true; state.watched = null; note('paused by launcher'); }
  } catch (e) { note('request error ' + e.message); }
};
module.exports.onExit = function () {
  clearInterval(timer);
  try { if (server) server.close(); } catch (e) { /* closed */ }
};
