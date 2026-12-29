// Zohri IPTV pour ordinateur : une fenêtre qui affiche l'app Zohri hébergée sur le serveur.
// Les mises à jour de l'app arrivent donc toutes seules, sans réinstaller.
const { app, BrowserWindow, ipcMain, session, shell, powerSaveBlocker, Menu, dialog, net } = require('electron');
const path = require('path');
const os = require('os');
const { machineIdSync } = require('node-machine-id');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const APP_URL = process.env.ZOHRI_URL || 'https://tivora-api.onrender.com/app/';
const APP_HOST = new URL(APP_URL).host;
// Les fournisseurs IPTV refusent souvent les navigateurs : on se présente comme un lecteur courant
const PLAYER_UA = 'VLC/3.0.20 LibVLC/3.0.20';

let win = null;
let blocker = null;

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

// Lecture automatique du son sans clic, et décodage matériel
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let machineId = '';
try { machineId = machineIdSync(); } catch { machineId = os.hostname() + '-' + os.userInfo().username; }
ipcMain.on('zohri:info', (e) => {
  e.returnValue = { machineId, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux', version: app.getVersion() };
});
ipcMain.on('zohri:fullscreen', () => { if (win) win.setFullScreen(!win.isFullScreen()); });
ipcMain.on('zohri:playing', (_e, on) => {
  if (on && blocker === null) blocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!on && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
});

// ---------- Films que le navigateur ne sait pas lire (MKV, son AC3/E-AC3/DTS, HEVC...) ----------
// ffmpeg, fourni avec l'app, convertit à la volée en MP4 lisible : la vidéo est recopiée telle quelle
// (ou réencodée en H.264 si l'ordinateur ne la lit pas), le son passe en AAC stéréo.
// Servi seulement à l'app, sur 127.0.0.1, avec une clé secrète tirée à chaque lancement.
let FFMPEG = '';
try { FFMPEG = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked'); } catch {}
const MEDIA_KEY = crypto.randomBytes(16).toString('hex');
let mediaPort = 0;
let filmAt = { ss: 0, start: 0 }; // début réel du film converti (vidéo recopiée : elle repart de l'image clé d'avant)
let current = null; // un seul film à la fois : beaucoup d'abonnements n'acceptent qu'une connexion
// ffmpeg n'ouvre que des adresses réseau : une playlist HLS piégée ne peut pas lui faire lire un fichier de l'ordinateur
const NET_ONLY = 'http,https,tcp,tls,crypto,httpproxy';
const okUrl = (u) => { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } };
// Sous-titres texte du film (SRT, ASS...) convertis en WebVTT dans un fichier temporaire, lu par l'app au fil de la lecture
const fs = require('fs');
const SUBS_FILE = path.join(os.tmpdir(), `zohri-subs-${process.pid}.vtt`);
const TEXT_SUBS = /^(subrip|srt|ass|ssa|mov_text|webvtt|text|microdvd|subviewer|mpl2|jacosub|sami|realtext|stl)$/;
const clearSubs = () => { try { fs.writeFileSync(SUBS_FILE, ''); } catch {} };
const killCurrent = () => { if (current) { try { current.kill('SIGKILL'); } catch {} current = null; } };

function probe(url, ua) {
  return new Promise((resolve) => {
    if (!FFMPEG) return resolve(null);
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-protocol_whitelist', NET_ONLY, '-user_agent', ua || PLAYER_UA, '-rw_timeout', '15000000', '-i', url], { windowsHide: true });
    let err = '';
    const done = () => {
      clearTimeout(t);
      const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      const duration = d ? (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]) : 0;
      const v = /Stream #0:\d+[^:]*: Video: (\w+)/.exec(err);
      const audio = [];
      const re = /Stream #0:\d+(?:\[[^\]]*\])?(?:\((\w+)\))?[^:]*: Audio: (\w+)/g;
      let m; while ((m = re.exec(err))) audio.push({ lang: m[1] || '', codec: m[2] });
      const subs = [];
      const rs = /Stream #0:\d+(?:\[[^\]]*\])?(?:\((\w+)\))?[^:]*: Subtitle: (\w+)([^\n]*)/g;
      let i = 0;
      while ((m = rs.exec(err))) {
        if (TEXT_SUBS.test(m[2])) subs.push({ index: i, lang: m[1] || '', codec: m[2], forced: /forced/i.test(m[3]) });
        i++;
      }
      resolve(v || audio.length ? { duration, video: v ? v[1] : '', audio, subs } : null);
    };
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 20000);
    p.stderr.on('data', (b) => { err += b.toString(); if (err.length > 200000) err = err.slice(-200000); });
    p.on('close', done);
    p.on('error', () => { clearTimeout(t); resolve(null); });
  });
}

function startMediaServer() {
  const srv = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://127.0.0.1');
    if (q.searchParams.get('k') !== MEDIA_KEY) { res.writeHead(404); return res.end(); }
    if (q.pathname === '/subs') {
      let txt = '';
      try { txt = fs.readFileSync(SUBS_FILE, 'utf8'); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      return res.end(JSON.stringify({ ss: filmAt.ss, start: filmAt.start, known: !!filmAt.known, vtt: txt }));
    }
    if (q.pathname !== '/film') { res.writeHead(404); return res.end(); }
    const url = q.searchParams.get('u') || '';
    if (!okUrl(url) || !FFMPEG) { res.writeHead(400); return res.end(); }
    const ss = Math.max(0, Number(q.searchParams.get('ss')) || 0);
    const a = Math.max(0, Math.floor(Number(q.searchParams.get('a')) || 0));
    const full = q.searchParams.get('v') === 'h264';
    const hevc = q.searchParams.get('vc') === 'hevc';
    const ua = q.searchParams.get('ua') || PLAYER_UA;
    const sub = q.searchParams.get('s');
    const subIndex = sub !== null && sub !== '' ? Math.floor(Number(sub)) : -1;
    killCurrent();
    clearSubs();
    filmAt = { ss, start: ss, known: full || ss === 0 };
    const args = ['-hide_banner', '-nostdin', '-loglevel', full || ss === 0 ? 'error' : 'info', ...(full || ss === 0 ? [] : ['-debug_ts']), '-user_agent', ua,
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5', '-rw_timeout', '20000000'];
    if (ss > 0) args.push('-ss', String(ss));
    args.push('-protocol_whitelist', NET_ONLY, '-i', url, '-map', '0:v:0?', '-map', `0:a:${a}?`, '-sn', '-dn');
    if (full) args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-g', '96');
    else { args.push('-c:v', 'copy'); if (hevc) args.push('-tag:v', 'hvc1'); }
    args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');
    // Deuxième sortie : les sous-titres choisis, en texte, au même rythme que le film
    if (subIndex >= 0) args.push('-map', `0:s:${subIndex}?`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', '-y', SUBS_FILE);
    const p = spawn(FFMPEG, args, { windowsHide: true });
    current = p;
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    p.stdout.pipe(res);
    let errBuf = '';
    const at = filmAt;
    p.stderr.on('data', (b) => {
      if (at.known) return;
      errBuf = (errBuf + b.toString()).slice(-4000);
      const m = /demuxer -> ist_index:[\d:]+ type:video pkt_pts:\S+ pkt_pts_time:(-?[\d.]+)/.exec(errBuf);
      if (m) { at.start = Math.max(0, Number(m[1])); at.known = true; errBuf = ''; }
    });
    const stop = () => { try { p.kill('SIGKILL'); } catch {} if (current === p) current = null; };
    req.on('close', stop);
    p.on('close', () => { if (current === p) current = null; try { res.end(); } catch {} });
    p.on('error', () => { try { res.end(); } catch {} });
  });
  srv.listen(0, '127.0.0.1', () => { mediaPort = srv.address().port; });
}

ipcMain.handle('zohri:film', async (_e, { url, ua }) => {
  if (!FFMPEG || !mediaPort || !okUrl(url)) return null;
  killCurrent();
  const info = await probe(url, ua);
  if (!info) return null;
  return { base: `http://127.0.0.1:${mediaPort}/film?k=${MEDIA_KEY}`, ...info };
});
ipcMain.on('zohri:filmstop', () => killCurrent());

// ---------- Mises à jour automatiques ----------
// Windows : la nouvelle version se télécharge en arrière-plan, puis s'installe (tout de suite si rien ne joue, sinon à la fermeture).
// Mac (app non signée par Apple, pas d'installation automatique possible) : on propose le téléchargement.
const UPDATE_URL = 'https://github.com/mounirzayn/zohri-desktop/releases/download/desktop';
const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
let macAsked = false;
function setupUpdates() {
  if (!app.isPackaged) return;
  if (process.platform === 'win32') {
    let autoUpdater;
    try { ({ autoUpdater } = require('electron-updater')); } catch { return; }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('error', () => {});
    autoUpdater.on('update-downloaded', async (info) => {
      if (blocker !== null || !win) return; // un film ou une chaîne en cours : installation à la fermeture
      const r = await dialog.showMessageBox(win, {
        type: 'info', buttons: ['Redémarrer maintenant', 'Plus tard'], defaultId: 0, cancelId: 1,
        title: 'Zohri IPTV', message: `La nouvelle version de Zohri (${info.version}) est prête.`,
        detail: 'Zohri redémarre en quelques secondes. Sinon, elle s\'installera à la prochaine fermeture.'
      });
      if (r.response === 0) autoUpdater.quitAndInstall(true, true);
    });
    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    setTimeout(check, 15000);
    setInterval(check, 6 * 3600 * 1000);
  } else if (process.platform === 'darwin') {
    const check = () => {
      if (macAsked) return;
      const req = net.request(UPDATE_URL + '/latest-mac.yml');
      let body = '';
      req.on('response', (res) => {
        res.on('data', (b) => { body += b; });
        res.on('end', async () => {
          const m = /^version:\s*['"]?([\d.]+)/m.exec(body);
          if (!m || !newer(m[1], app.getVersion()) || !win) return;
          macAsked = true;
          const r = await dialog.showMessageBox(win, {
            type: 'info', buttons: ['Télécharger', 'Plus tard'], defaultId: 0, cancelId: 1,
            title: 'Zohri IPTV', message: `Une nouvelle version de Zohri (${m[1]}) est disponible.`,
            detail: 'Télécharge-la, puis glisse Zohri dans Applications pour remplacer l\'ancienne.'
          });
          if (r.response === 0) shell.openExternal('https://zohriplayer.com/telecharger');
        });
      });
      req.on('error', () => {});
      req.end();
    };
    setTimeout(check, 15000);
    setInterval(check, 6 * 3600 * 1000);
  }
}

function setupNetwork() {
  const ses = session.defaultSession;
  // Aucune lecture de fichiers de l'ordinateur depuis l'app (sauf la page « pas de connexion » fournie avec l'app)
  const OFFLINE = 'file://' + path.join(__dirname, 'offline.html').replace(/\\/g, '/');
  ses.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (d, cb) => {
    const ok = decodeURI(d.url).split('?')[0].replace(/^file:\/\/\/?/, 'file:///').toLowerCase() === OFFLINE.replace(/^file:\/\/\/?/, 'file:///').toLowerCase();
    cb({ cancel: !ok });
  });
  // Pas d'accès caméra, micro, position... demandés par une page
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'fullscreen'));
  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    const h = d.requestHeaders;
    let host = '';
    try { host = new URL(d.url).host; } catch {}
    const custom = h['X-Zohri-UA'] || h['x-zohri-ua'];
    delete h['X-Zohri-UA']; delete h['x-zohri-ua'];
    // Serveurs IPTV : user-agent de lecteur, et pas d'en-têtes de site web qui les font refuser
    if (host && host !== APP_HOST && !/^127\.0\.0\.1(:|$)/.test(host) && !/(^|\.)(googleapis|gstatic|stripe)\.com$/.test(host)) {
      h['User-Agent'] = custom || PLAYER_UA;
      delete h['Origin']; delete h['origin']; delete h['Referer']; delete h['referer'];
      delete h['Sec-Fetch-Site']; delete h['Sec-Fetch-Mode']; delete h['Sec-Fetch-Dest'];
    }
    cb({ requestHeaders: h });
  });
  // Réponses des fournisseurs : on autorise leur lecture par l'app
  ses.webRequest.onHeadersReceived((d, cb) => {
    const h = d.responseHeaders || {};
    let host = '';
    try { host = new URL(d.url).host; } catch {}
    if (host !== APP_HOST) {
      for (const k of Object.keys(h)) if (/^access-control-allow-/i.test(k)) delete h[k];
      h['Access-Control-Allow-Origin'] = ['*'];
      h['Access-Control-Allow-Headers'] = ['*'];
    }
    cb({ responseHeaders: h });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 900, minHeight: 600,
    backgroundColor: '#05060F', title: 'Zohri IPTV', show: false,
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      // Les playlists IPTV sont souvent en http et sur d'autres domaines : on lève ces blocages du navigateur
      webSecurity: false,
      allowRunningInsecureContent: true,
      backgroundThrottling: false
    }
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL(APP_URL);
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (isMain && code !== -3) win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: APP_URL } });
  });
  // Liens externes (paiement, site) : dans le navigateur de l'ordinateur, seulement http(s) et e-mail
  const openOutside = (url) => { try { if (/^(https?|mailto):$/.test(new URL(url).protocol)) shell.openExternal(url); } catch {} };
  win.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    try {
      const u = new URL(url);
      if ((u.protocol === 'file:' && u.pathname.endsWith('/offline.html')) || (u.protocol === 'https:' && u.host === APP_HOST && u.pathname.startsWith('/app'))) return;
    } catch {}
    e.preventDefault(); openOutside(url);
  });
  // F11 ou Alt+Entrée : plein écran ; Ctrl+R : recharger
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11' || (input.alt && input.key === 'Enter')) { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    if ((input.control || input.meta) && input.key.toLowerCase() === 'r') { win.webContents.reloadIgnoringCache(); e.preventDefault(); }
  });
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  setupNetwork();
  startMediaServer();
  createWindow();
  setupUpdates();
  app.on('activate', () => { if (!win) createWindow(); });
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { killCurrent(); try { fs.unlinkSync(SUBS_FILE); } catch {} });
