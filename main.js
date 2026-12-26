// Teams KDE: Microsoft Teams web in una finestra Electron con contatore non lette in tray e sulla
// barra delle applicazioni, notifiche, e recupero automatico (watchdog memoria, crash, blocchi,
// ripresa dalla sospensione, cambio rete).
const {
  app, BrowserWindow, Tray, Menu, Notification, nativeImage, ipcMain, shell, session, dialog, powerMonitor, net,
  desktopCapturer,
} = require("electron");
const dbus = require("dbus-next");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const crypto = require("crypto");
const { trayImage } = require("./badge");

const START_URL = "https://teams.microsoft.com/v2/";
const PARTITION = "persist:teams";
const DESKTOP_ID = "teams-kde.desktop";
const BUNDLED_ICONS = path.join(__dirname, "icons");
const DEFAULT_ICON = path.join(BUNDLED_ICONS, "default.png");
// host che restano nella finestra (Teams e login Microsoft)
const TEAMS_HOSTS = ["teams.microsoft.com", "teams.cloud.microsoft", "teams.live.com"];
const IN_APP_HOSTS = [
  ...TEAMS_HOSTS, "microsoftonline.com", "login.microsoft.com", "login.live.com", "msauth.net",
  "msftauth.net", "microsoft.com", "office.com", "cloud.microsoft", "live.com", "msidentity.com",
];
const DEFAULT_CONFIG = {
  customIcon: false,
  iconSource: "",
  onlyNumber: false,
  closeAction: "minimize", // "minimize" | "tray"
  autostart: false,
  notifyFallback: true, // notifica generica se il contatore sale ma Teams non ha notificato
  hardwareAcceleration: true, // richiede il riavvio
  watchdog: {
    enabled: true,
    thresholdMB: 2048, // sopra questa soglia ricarica quando il PC è inattivo
    hardLimitMB: 3584, // sopra questo limite ricarica anche se il PC è in uso (finestra non attiva)
    idleMinutes: 5,
    reloadAfterSleepMinutes: 120, // dopo una sospensione più lunga ricarica sempre
  },
};

let win = null;
let settingsWin = null;
let tray = null;
let quitting = false;
let config = clone(DEFAULT_CONFIG);

function clone(o) { return JSON.parse(JSON.stringify(o)); }

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const userFile = (name) => path.join(app.getPath("userData"), name);
const LOG_FILE = () => userFile("teams-kde.log");

function log(...args) {
  fs.appendFile(LOG_FILE(), `${new Date().toISOString()} ${args.join(" ")}\n`, () => {});
}

function rotateLog() {
  try {
    if (fs.statSync(LOG_FILE()).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE(), LOG_FILE() + ".1");
  } catch { /* nessun log */ }
}

// ------------------------------------------------------------------ configurazione
function loadConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(userFile("config.json"), "utf8"));
    config = { ...clone(DEFAULT_CONFIG), ...saved, watchdog: { ...DEFAULT_CONFIG.watchdog, ...(saved.watchdog || {}) } };
  } catch {
    config = clone(DEFAULT_CONFIG);
  }
}

function saveConfig() {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  fs.writeFileSync(userFile("config.json"), JSON.stringify(config, null, 2));
}

// va letta prima di "ready": l'accelerazione hardware si disattiva solo all'avvio
loadConfig();
if (!config.hardwareAcceleration) app.disableHardwareAcceleration();
// Document Picture-in-Picture: quando esci dalla schermata della chiamata Teams sposta il riquadro
// della chiamata in una finestra PiP, ma in Electron quella finestra nasce 0x0 e invisibile: la
// chiamata continua ma non si vede più. Senza questa API Teams usa il riquadro dentro la pagina.
// (Il PiP dei soli video, requestPictureInPicture, resta attivo.)
app.commandLine.appendSwitch("disable-blink-features", "DocumentPictureInPictureAPI");

function iconPath() {
  const custom = userFile("icon.png");
  return config.customIcon && fs.existsSync(custom) ? custom : DEFAULT_ICON;
}

// Comando di avvio: pacchetto installato (/usr/bin/teams-kde) oppure sorgente (electron <cartella>)
function launchCommand() {
  if (app.isPackaged) return fs.existsSync("/usr/bin/teams-kde") ? "/usr/bin/teams-kde" : process.execPath;
  return `"${process.execPath}" "${app.getAppPath()}"`;
}

function desktopEntry(icon, extra = "") {
  return [
    "[Desktop Entry]", "Type=Application", "Name=Teams KDE",
    "Comment=Microsoft Teams con contatore, notifiche e recupero automatico",
    `Exec=${launchCommand()}${extra}`, `Icon=${icon}`,
    "Categories=Network;InstantMessaging;Chat;", "StartupWMClass=teams-kde", "StartupNotify=true",
    ...(extra.includes("--hidden") ? [] : ["Actions=settings;about;", "",
      "[Desktop Action settings]", "Name=Impostazioni", `Exec=${launchCommand()} --settings`, "",
      "[Desktop Action about]", "Name=Informazioni", `Exec=${launchCommand()} --about`]),
    "",
  ].join("\n");
}

function refreshKdeCache() {
  for (const cmd of ["kbuildsycoca6", "kbuildsycoca5"]) execFile(cmd, [], () => {});
  execFile("update-desktop-database", [path.join(os.homedir(), ".local/share/applications")], () => {});
}

// Il .desktop serve a KDE per associare finestra, icona e badge. Ne scriviamo uno personale
// quando l'icona è scelta dall'utente oppure quando l'app gira dal sorgente (nessun pacchetto).
const OVERRIDE_MARK = "X-TeamsKDE-Override=true";
function syncDesktopFile() {
  const file = path.join(os.homedir(), ".local/share/applications", DESKTOP_ID);
  const ours = !fs.existsSync(file) || fs.readFileSync(file, "utf8").includes(OVERRIDE_MARK);
  if (!ours) return; // file scritto dall'utente: non lo tocchiamo
  if (config.customIcon || !app.isPackaged) {
    const content = desktopEntry(iconPath(), " %U") + OVERRIDE_MARK + "\n";
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  } else if (fs.existsSync(file)) {
    fs.unlinkSync(file); // torna al .desktop del pacchetto
  } else {
    return;
  }
  refreshKdeCache();
}

function applyAutostart() {
  const file = path.join(os.homedir(), ".config/autostart", DESKTOP_ID);
  if (config.autostart) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, desktopEntry(app.isPackaged && !config.customIcon ? "teams-kde" : iconPath(), " --hidden"));
  } else if (fs.existsSync(file)) {
    fs.unlinkSync(file);
  }
}

// ------------------------------------------------------------------ tray e badge
// La tray funziona se c'è un "StatusNotifierWatcher": sempre su KDE, su GNOME solo con AppIndicator.
let bus = null;
let trayAvailable = true;
async function checkTray() {
  try {
    if (!bus) bus = dbus.sessionBus();
    const obj = await bus.getProxyObject("org.freedesktop.DBus", "/org/freedesktop/DBus");
    trayAvailable = await obj.getInterface("org.freedesktop.DBus").NameHasOwner("org.kde.StatusNotifierWatcher");
  } catch (err) {
    log("controllo tray fallito:", err.message);
    trayAvailable = true;
  }
  log("tray disponibile:", trayAvailable, "desktop:", process.env.XDG_CURRENT_DESKTOP || "?", process.env.XDG_SESSION_TYPE || "?");
}
const closeToTray = () => config.closeAction === "tray" && trayAvailable;

// Badge sulla barra: API Unity LauncherEntry (KDE Plasma, Ubuntu Dock). Il segnale deve partire da
// una connessione DBus che resta aperta: se il mittente si disconnette Plasma cancella il badge.
function setTaskbarBadge(count) {
  try {
    if (!bus) bus = dbus.sessionBus();
    bus.send(new dbus.Message({
      type: dbus.MessageType.SIGNAL,
      path: "/com/canonical/unity/launcherentry/teamskde",
      interface: "com.canonical.Unity.LauncherEntry",
      member: "Update",
      signature: "sa{sv}",
      body: [`application://${DESKTOP_ID}`, {
        "count": new dbus.Variant("x", count),
        "count-visible": new dbus.Variant("b", count > 0),
      }],
    }));
  } catch (err) {
    log("badge DBus fallito:", err.message);
    bus = null;
  }
}

let unread = 0;
const status = { lastRecovery: null, memMB: 0, inCall: false };

function updateCounters() {
  setTaskbarBadge(unread);
  if (tray) tray.setImage(trayImage(nativeImage.createFromPath(iconPath()), unread, { onlyNumber: config.onlyNumber }));
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  const rec = status.lastRecovery;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: unread > 0 ? `${unread} non lette` : "Nessuna non letta", enabled: false },
    { type: "separator" },
    { label: "Mostra Teams", click: showWindow },
    { label: "Ricarica Teams", click: () => reloadTeams("manuale dal menu") },
    { label: "Impostazioni…", click: openSettings },
    { type: "separator" },
    { label: `Memoria Teams: ${status.memMB} MB${status.inCall ? " · chiamata in corso" : ""}`, enabled: false },
    { label: rec ? `Ultimo recupero: ${rec.time} (${rec.reason})` : "Nessun recupero automatico", enabled: false },
    { label: "Apri il log", click: () => shell.openPath(LOG_FILE()) },
    { type: "separator" },
    { label: `Informazioni su Teams KDE (v${app.getVersion()})`, click: showAbout },
    { label: "Esci", click: () => { log("uscita dal menu della tray"); quitting = true; app.quit(); } },
  ]));
  tray.setToolTip(unread > 0 ? `Teams: ${unread} non lette` : "Teams");
}

function applyIcon() {
  if (win) win.setIcon(nativeImage.createFromPath(iconPath()));
  updateCounters();
}

// ------------------------------------------------------------------ finestra principale
function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}
const matchHost = (host, list) => list.some((h) => host === h || host.endsWith("." + h));
const isInAppUrl = (url) => matchHost(hostOf(url), IN_APP_HOSTS);
const isTeamsUrl = (url) => matchHost(hostOf(url), TEAMS_HOSTS);

// "Togli di mezzo" la finestra: stessa scelta della X (nascondi nella tray oppure riduci a icona)
function stowWindow() {
  if (!win) return;
  if (closeToTray()) win.hide();
  else win.minimize(); // resta nella barra con badge e lampeggio
}

// Su KDE il clic sulla tray sposta il focus sul pannello prima che arrivi a noi:
// la finestra conta come "in primo piano" anche se l'ha perso da meno di un secondo.
let lastBlur = 0;
const isForeground = () => win && win.isVisible() && !win.isMinimized() && (win.isFocused() || Date.now() - lastBlur < 1000);

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  const startHidden = process.argv.includes("--hidden");
  const ses = session.fromPartition(PARTITION);
  // User agent di Chrome "pulito": Teams tratta male i browser che non riconosce.
  ses.setUserAgent(ses.getUserAgent().replace(/\s*Electron\/\S+/, "").replace(/\s*teams-kde\/\S+/i, ""));
  ses.setSpellCheckerLanguages(["it-IT", "en-US"]);
  setupPermissions(ses);

  win = new BrowserWindow({
    width: config.windowWidth || 1400,
    height: config.windowHeight || 900,
    icon: iconPath(),
    title: "Teams",
    show: !startHidden,
    autoHideMenuBar: true,
    webPreferences: {
      partition: PARTITION,
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false, // minimizzata deve continuare a ricevere messaggi e notifiche
    },
  });
  if (startHidden && !closeToTray()) { win.showInactive(); win.minimize(); }
  const wc = win.webContents;

  wc.setWindowOpenHandler(({ url }) => {
    // link profondi di Teams (riunioni, chat): nella finestra principale
    if (isTeamsUrl(url) && /^\/l\//.test(new URL(url).pathname)) {
      wc.loadURL(url);
      return { action: "deny" };
    }
    // login Microsoft, finestre di Teams (anche about:blank per le finestre staccate)
    if (url === "about:blank" || url === "" || isInAppUrl(url)) {
      return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: iconPath() } };
    }
    if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  wc.on("will-navigate", (e, url) => {
    if (!isInAppUrl(url) && /^https?:/i.test(url)) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });
  wc.on("page-title-updated", (e, title) => {
    e.preventDefault();
    win.setTitle(title.replace(/\s*\|\s*Microsoft Teams\s*$/, "") + " – Teams");
    onTitle(title);
  });
  wc.on("context-menu", (_e, p) => showContextMenu(wc, p));
  wc.on("did-create-window", (child, d) => {
    log("finestra aperta da Teams:", hostOf(d.url) || d.url, d.disposition || "");
    child.on("closed", () => log("finestra aperta da Teams chiusa"));
  });
  setupRecovery(wc);
  wc.loadURL(START_URL);

  win.on("resized", () => {
    const [w, h] = win.getSize();
    config.windowWidth = w;
    config.windowHeight = h;
    saveConfig();
  });
  win.on("focus", () => win.flashFrame(false));
  win.on("blur", () => { lastBlur = Date.now(); });
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    stowWindow();
  });
}

// Permessi: notifiche, appunti, schermo intero; microfono, webcam e condivisione dello schermo
// per chiamate e riunioni; schermo sempre acceso durante le riunioni.
const ALLOWED_PERMISSIONS = new Set([
  "notifications", "clipboard-read", "clipboard-sanitized-write", "fullscreen", "media",
  "display-capture", "screen-wake-lock",
  "speaker-selection", "pointerLock", "window-management", "idle-detection", "background-sync",
]);
function setupPermissions(ses) {
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const ok = ALLOWED_PERMISSIONS.has(permission) && isInAppUrl(details.requestingUrl || wc.getURL());
    if (!ok) log("permesso negato:", permission, hostOf(details.requestingUrl || ""));
    callback(ok);
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => ALLOWED_PERMISSIONS.has(permission) && isInAppUrl(origin));
  // condivisione dello schermo: Electron non ha una finestra di scelta, la mostriamo noi
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (!isInAppUrl(request.securityOrigin || (request.frame && request.frame.url) || "")) {
      log("condivisione schermo rifiutata:", hostOf(request.securityOrigin || ""));
      callback({});
      return;
    }
    openPicker(callback);
  });
}

// ------------------------------------------------------------------ scelta schermo/finestra da condividere
// Su X11 elenca schermi e finestre; su Wayland desktopCapturer passa dal portale (PipeWire),
// che mostra già la sua finestra di scelta e restituisce una sola sorgente.
let picker = null; // { win, sources, finish }
async function openPicker(callback) {
  if (picker) { // una richiesta alla volta
    picker.win.focus();
    callback({});
    return;
  }
  let done = false;
  const finish = (source) => {
    if (done) return;
    done = true;
    log(source ? `condivisione schermo avviata: ${source.id.split(":")[0]}` : "condivisione schermo annullata");
    try { callback(source ? { video: source } : {}); } catch (err) { log("condivisione schermo: errore", err.message); }
  };
  let sources;
  try {
    sources = await desktopCapturer.getSources({
      types: ["screen", "window"], thumbnailSize: { width: 320, height: 200 }, fetchWindowIcons: true,
    });
  } catch (err) {
    log("elenco schermi/finestre fallito:", err.message);
    finish(null);
    return;
  }
  if (sources.length === 1 && process.env.XDG_SESSION_TYPE === "wayland") { finish(sources[0]); return; }
  const pwin = new BrowserWindow({
    width: 900, height: 640, title: "Condividi schermo – Teams KDE", icon: iconPath(), autoHideMenuBar: true,
    parent: win || undefined, modal: false,
    webPreferences: { preload: path.join(__dirname, "picker-preload.js"), contextIsolation: true, sandbox: true },
  });
  picker = { win: pwin, sources, finish };
  pwin.loadFile(path.join(__dirname, "picker.html"));
  pwin.webContents.once("did-finish-load", () => {
    pwin.webContents.send("sources", sources.map((s) => ({
      id: s.id,
      name: s.name,
      thumbnail: s.thumbnail.isEmpty() ? "" : s.thumbnail.toDataURL(),
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.resize({ width: 16, height: 16 }).toDataURL() : null,
    })));
  });
  pwin.on("closed", () => {
    picker = null;
    finish(null);
  });
}

ipcMain.on("picker:choose", (e, id) => {
  if (!picker || e.sender !== picker.win.webContents) return;
  const p = picker;
  p.finish(p.sources.find((s) => s.id === id) || null);
  p.win.close();
});

function showContextMenu(wc, p) {
  const items = [];
  for (const s of p.dictionarySuggestions || []) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
  if (p.misspelledWord) {
    items.push({ label: "Aggiungi al dizionario", click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
    items.push({ type: "separator" });
  }
  if (p.linkURL && /^https?:/.test(p.linkURL)) {
    items.push({ label: "Apri link nel browser", click: () => shell.openExternal(p.linkURL) });
    items.push({ label: "Copia indirizzo link", click: () => require("electron").clipboard.writeText(p.linkURL) });
    items.push({ type: "separator" });
  }
  if (p.isEditable) {
    items.push({ label: "Taglia", role: "cut", enabled: p.editFlags.canCut });
    items.push({ label: "Copia", role: "copy", enabled: p.editFlags.canCopy });
    items.push({ label: "Incolla", role: "paste", enabled: p.editFlags.canPaste });
    items.push({ label: "Seleziona tutto", role: "selectAll" });
  } else if (p.selectionText) {
    items.push({ label: "Copia", role: "copy" });
  }
  while (items.length && items[items.length - 1].type === "separator") items.pop();
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

// ------------------------------------------------------------------ contatore e notifiche
// Teams scrive le non lette nel titolo: "(3) Chat | Microsoft Teams".
let lastWebNotification = 0;
let fallbackTimer = null;
let titleFormatLogged = false;
let loadStartedAt = Date.now(); // dopo un caricamento il contatore riparte: niente notifiche per 60 s
function onTitle(title) {
  const m = String(title).match(/^\((\d{1,5})\)\s/);
  const n = m ? parseInt(m[1], 10) : 0;
  if (!titleFormatLogged && m) {
    // solo la struttura, non il testo (può contenere nomi di chat o persone)
    titleFormatLogged = true;
    log("formato titolo:", title.replace(/[^|()\d\s]/g, "x").replace(/x+/g, "…"));
  }
  if (n === unread) return;
  const before = unread;
  unread = n;
  log("non lette:", n);
  updateCounters();
  if (n > before && win && !win.isFocused() && Date.now() - loadStartedAt > 60000) {
    win.flashFrame(true);
    // Se Teams non ha mandato una sua notifica (o non lo fa), ne mostriamo una generica.
    if (config.notifyFallback) {
      clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(() => {
        if (Date.now() - lastWebNotification < 15000 || unread <= before) return;
        log("notifica di riserva mostrata (Teams non ha notificato)");
        showNotification("Teams", `${unread} ${unread === 1 ? "messaggio non letto" : "messaggi non letti"}`);
      }, 5000);
    }
  }
}

function showNotification(title, body) {
  if (!Notification.isSupported()) return;
  const notif = new Notification({ title, body, icon: iconPath() });
  notif.on("click", showWindow);
  notif.show();
}

// la pagina ha mostrato una notifica web (Electron la passa già al sistema): solo un segnale, niente contenuti
ipcMain.on("web-notification", (e) => {
  if (!win || e.sender !== win.webContents) return;
  lastWebNotification = Date.now();
  log("notifica di Teams mostrata");
  if (!win.isFocused()) win.flashFrame(true);
});
ipcMain.on("focus-window", (e) => {
  if (win && e.sender === win.webContents) showWindow();
});
// tracce audio/video attive (microfono, webcam): servono a capire se c'è una chiamata in corso
let liveMedia = 0;
ipcMain.on("media-state", (e, n) => {
  if (!win || e.sender !== win.webContents || !Number.isInteger(n)) return;
  if ((n > 0) !== (liveMedia > 0)) log(n > 0 ? "chiamata/media attivi" : "chiamata/media terminati");
  liveMedia = n;
});

// ------------------------------------------------------------------ recupero automatico
// In questo blocco: ricarica dopo crash e blocchi, watchdog memoria, sospensione, rete.
const recovery = {
  crashes: [], // istanti degli ultimi crash
  unresponsiveTimer: null,
  failRetry: 0, // tentativi dopo un errore di caricamento
  failTimer: null,
  lastReload: 0,
  overLogged: false,
  suspendedAt: 0,
  online: true,
};

function inCall() {
  if (!win) return false;
  return liveMedia > 0 || win.webContents.isCurrentlyAudible();
}

function reloadTeams(reason) {
  if (!win) return;
  const wc = win.webContents;
  log("RICARICA:", reason, `(memoria ${status.memMB} MB)`);
  status.lastRecovery = { time: new Date().toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" }), reason };
  recovery.lastReload = Date.now();
  recovery.overLogged = false;
  liveMedia = 0;
  const url = wc.getURL();
  if (!url || /^(about|chrome-error|data):/.test(url) || !isInAppUrl(url)) wc.loadURL(START_URL);
  else wc.reload();
  updateTrayMenu();
}

function setupRecovery(wc) {
  wc.on("render-process-gone", (_e, details) => {
    log("renderer terminato:", details.reason, "codice", details.exitCode);
    if (quitting || details.reason === "clean-exit") return;
    const now = Date.now();
    recovery.crashes = recovery.crashes.filter((t) => now - t < 10 * 60000).concat(now);
    if (recovery.crashes.length > 3) {
      log("troppi crash in 10 minuti: ricarica automatica sospesa");
      showNotification("Teams KDE", "Teams si è bloccato più volte. Ricaricalo dal menu della tray; se continua prova a disattivare l'accelerazione hardware nelle Impostazioni.");
      return;
    }
    setTimeout(() => reloadTeams(`renderer ${details.reason}`), 2000);
  });

  wc.on("unresponsive", () => {
    log("pagina non risponde");
    clearTimeout(recovery.unresponsiveTimer);
    // durante una chiamata si aspetta di più prima di intervenire
    recovery.unresponsiveTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      log("pagina bloccata da troppo tempo: riavvio il renderer");
      wc.forcefullyCrashRenderer(); // "render-process-gone" farà la ricarica
    }, inCall() ? 90000 : 30000);
  });
  wc.on("responsive", () => {
    if (recovery.unresponsiveTimer) log("pagina di nuovo reattiva");
    clearTimeout(recovery.unresponsiveTimer);
    recovery.unresponsiveTimer = null;
  });

  wc.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = caricamento annullato (normale)
    const delay = Math.min(120, 5 * 2 ** recovery.failRetry);
    recovery.failRetry++;
    log("caricamento fallito:", code, desc, hostOf(url), `nuovo tentativo tra ${delay}s`);
    clearTimeout(recovery.failTimer);
    recovery.failTimer = setTimeout(() => reloadTeams(`errore di caricamento ${code}`), delay * 1000);
  });
  wc.on("did-start-loading", () => {
    if (!wc.getURL() || wc.isLoadingMainFrame()) loadStartedAt = Date.now();
  });
  wc.on("did-finish-load", () => {
    recovery.failRetry = 0;
    clearTimeout(recovery.failTimer);
    recovery.failTimer = null;
  });
}

// memoria (MB) dei processi della pagina di Teams: renderer principale + eventuali iframe isolati
function teamsMemoryMB() {
  const exclude = new Set();
  for (const w of [settingsWin, picker && picker.win]) {
    if (w && !w.isDestroyed()) exclude.add(w.webContents.getOSProcessId());
  }
  let kb = 0;
  for (const p of app.getAppMetrics()) {
    if (p.type === "Tab" && !exclude.has(p.pid)) kb += p.memory.workingSetSize;
  }
  return Math.round(kb / 1024);
}

let memSamples = 0;
function watchdogTick() {
  if (!win) return;
  status.memMB = teamsMemoryMB();
  status.inCall = inCall();
  updateTrayMenu();
  // una riga ogni 30 minuti per vedere l'andamento della memoria nel log
  if (memSamples++ % 30 === 0) log(`memoria Teams: ${status.memMB} MB`, status.inCall ? "(in chiamata)" : "");
  const wd = config.watchdog;
  if (!wd.enabled || Date.now() - recovery.lastReload < 10 * 60000) return;
  if (status.memMB < wd.thresholdMB) return;
  if (status.inCall) {
    if (!recovery.overLogged) log(`memoria ${status.memMB} MB sopra soglia, ma c'è una chiamata in corso: aspetto`);
    recovery.overLogged = true;
    return;
  }
  const idle = powerMonitor.getSystemIdleState(Math.max(1, wd.idleMinutes) * 60);
  if (idle === "idle" || idle === "locked") {
    reloadTeams(`memoria ${status.memMB} MB oltre ${wd.thresholdMB} MB, PC inattivo`);
  } else if (status.memMB >= wd.hardLimitMB && !win.isFocused()) {
    reloadTeams(`memoria ${status.memMB} MB oltre il limite massimo ${wd.hardLimitMB} MB`);
  } else if (!recovery.overLogged) {
    log(`memoria ${status.memMB} MB sopra soglia: ricarico appena il PC è inattivo`);
    recovery.overLogged = true;
  }
}

// la pagina risponde? (esegue un'istruzione banale con un timeout)
function pingPage(timeoutMs = 15000) {
  if (!win) return Promise.resolve(false);
  return Promise.race([
    win.webContents.executeJavaScript("document.readyState", true).then(() => true, () => false),
    new Promise((res) => setTimeout(() => res(false), timeoutMs)),
  ]);
}

function setupSystemEvents() {
  powerMonitor.on("suspend", () => {
    recovery.suspendedAt = Date.now();
    log("sospensione");
  });
  powerMonitor.on("resume", () => {
    const mins = recovery.suspendedAt ? Math.round((Date.now() - recovery.suspendedAt) / 60000) : 0;
    log(`ripresa dopo ${mins} minuti`);
    recovery.suspendedAt = 0;
    setTimeout(async () => {
      if (mins >= config.watchdog.reloadAfterSleepMinutes && !inCall()) {
        reloadTeams(`ripresa dopo ${mins} minuti di sospensione`);
      } else if (!(await pingPage())) {
        reloadTeams("pagina bloccata dopo la ripresa");
      }
    }, 15000);
  });
  powerMonitor.on("unlock-screen", () => log("schermo sbloccato"));

  // rete: Electron non ha un evento, controllo ogni 15 secondi
  recovery.online = net.isOnline();
  setInterval(async () => {
    const online = net.isOnline();
    if (online === recovery.online) return;
    recovery.online = online;
    log(online ? "rete di nuovo disponibile" : "rete assente");
    if (!online || !win) return;
    if (recovery.failTimer) {
      clearTimeout(recovery.failTimer);
      recovery.failTimer = null;
      setTimeout(() => reloadTeams("rete tornata dopo un errore di caricamento"), 3000);
    } else if (!(await pingPage())) {
      reloadTeams("pagina bloccata al ritorno della rete");
    }
  }, 15000);

  setInterval(watchdogTick, 60000);
  setTimeout(watchdogTick, 20000);
}

// ------------------------------------------------------------------ icone installate (impostazioni)
const ICON_NAME_RE = /(teams|chat|kopete|konversation|telegram|message|skype|empathy|pidgin|user-group|people|irc|talk)/i;
function scanInstalledIcons() {
  const roots = ["/usr/share/icons", path.join(os.homedir(), ".local/share/icons"), path.join(os.homedir(), ".icons")];
  const best = new Map();
  const sizeScore = (p) => {
    if (/scalable/.test(p)) return 1000;
    const m = p.match(/\/(\d{2,3})(x\d{2,3})?(@2x)?\//);
    return m ? parseInt(m[1], 10) * (m[3] ? 2 : 1) : 48;
  };
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!/cursors|symbolic|actions|status|emblems|mimetypes|devices|animations|categories|stock/i.test(e.name)) walk(p, depth + 1);
      } else if (/\.(png|svg)$/i.test(e.name) && ICON_NAME_RE.test(e.name) && !/symbolic|-panel/i.test(e.name)) {
        if (!/\/(apps|places|applications)\//.test(p) && !p.includes("/hicolor/")) continue;
        const theme = path.relative(roots.find((r) => p.startsWith(r)) || "/", p).split(path.sep)[0];
        const key = `${theme}/${e.name.replace(/\.(png|svg)$/i, "")}`;
        const score = sizeScore(p);
        if (score >= 32 && (!best.has(key) || best.get(key).score < score)) best.set(key, { file: p, score });
      }
    }
  };
  roots.forEach((r) => walk(r, 0));
  for (const f of fs.existsSync("/usr/share/pixmaps") ? fs.readdirSync("/usr/share/pixmaps") : []) {
    if (/\.(png|svg)$/i.test(f) && ICON_NAME_RE.test(f)) best.set(`pixmaps/${f}`, { file: path.join("/usr/share/pixmaps", f), score: 1 });
  }
  const seen = new Set();
  const out = [];
  for (const [key, { file }] of [...best].sort(([a], [b]) => a.localeCompare(b))) {
    let hash;
    try { hash = crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex"); } catch { continue; }
    if (seen.has(hash)) continue;
    seen.add(hash);
    const [theme, ...rest] = key.split("/");
    out.push({ label: rest.join("/"), theme, file });
    if (out.length >= 400) break;
  }
  return out.sort((a, b) => a.label.localeCompare(b.label) || a.theme.localeCompare(b.theme));
}

function bundledIcons() {
  const names = { "default.png": "Teams KDE (predefinita)", "viola-tondo.png": "Viola tonda", "scuro.png": "Scura" };
  return Object.entries(names)
    .filter(([f]) => fs.existsSync(path.join(BUNDLED_ICONS, f)))
    .map(([f, label]) => ({ label, file: path.join(BUNDLED_ICONS, f), bundled: true }));
}

// ------------------------------------------------------------------ impostazioni e informazioni
function openSettings() {
  if (settingsWin) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 820,
    height: 780,
    title: "Impostazioni – Teams KDE",
    icon: iconPath(),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "settings-preload.js"), contextIsolation: true, sandbox: true },
  });
  settingsWin.loadFile(path.join(__dirname, "settings.html"));
  settingsWin.on("closed", () => { settingsWin = null; });
}
const fromSettings = (e) => settingsWin && e.sender === settingsWin.webContents;

ipcMain.handle("settings:get", (e) => {
  if (!fromSettings(e)) return null;
  return {
    config,
    trayAvailable,
    memMB: status.memMB,
    logFile: LOG_FILE(),
    current: iconPath(),
    bundled: bundledIcons(),
    installed: scanInstalledIcons(),
  };
});

const clampInt = (v, min, max, def) => (Number.isFinite(+v) ? Math.min(max, Math.max(min, Math.round(+v))) : def);

ipcMain.handle("settings:save", (e, c, iconDataUrl) => {
  if (!fromSettings(e) || !c || typeof c !== "object") return false;
  const next = { ...clone(DEFAULT_CONFIG), ...config, watchdog: { ...config.watchdog } };
  next.onlyNumber = !!c.onlyNumber;
  next.autostart = !!c.autostart;
  next.notifyFallback = !!c.notifyFallback;
  next.closeAction = c.closeAction === "tray" ? "tray" : "minimize";
  const hwChanged = !!c.hardwareAcceleration !== config.hardwareAcceleration;
  next.hardwareAcceleration = !!c.hardwareAcceleration;
  const w = c.watchdog || {};
  next.watchdog.enabled = !!w.enabled;
  next.watchdog.thresholdMB = clampInt(w.thresholdMB, 512, 16384, DEFAULT_CONFIG.watchdog.thresholdMB);
  next.watchdog.hardLimitMB = Math.max(next.watchdog.thresholdMB, clampInt(w.hardLimitMB, 512, 32768, DEFAULT_CONFIG.watchdog.hardLimitMB));
  next.watchdog.idleMinutes = clampInt(w.idleMinutes, 1, 240, DEFAULT_CONFIG.watchdog.idleMinutes);
  next.watchdog.reloadAfterSleepMinutes = clampInt(w.reloadAfterSleepMinutes, 1, 10080, DEFAULT_CONFIG.watchdog.reloadAfterSleepMinutes);
  if (iconDataUrl === null) {
    next.customIcon = false;
  } else if (typeof iconDataUrl === "string" && iconDataUrl.startsWith("data:image/png;base64,")) {
    fs.writeFileSync(userFile("icon.png"), Buffer.from(iconDataUrl.split(",")[1], "base64"));
    next.customIcon = true;
    if (typeof c.iconSource === "string") next.iconSource = c.iconSource;
  }
  config = next;
  saveConfig();
  applyIcon();
  syncDesktopFile();
  applyAutostart();
  log("impostazioni salvate:", JSON.stringify(config.watchdog), hwChanged ? "(accelerazione hardware cambiata: serve riavvio)" : "");
  return { restartNeeded: hwChanged };
});

ipcMain.handle("settings:icon-data", (e, file) => {
  if (!fromSettings(e) || typeof file !== "string" || !/\.(png|svg)$/i.test(file) || !fs.existsSync(file)) return null;
  const mime = file.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "image/png";
  return `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
});
ipcMain.on("settings:open-log", (e) => { if (fromSettings(e)) shell.openPath(LOG_FILE()); });
ipcMain.on("settings:restart", (e) => {
  if (!fromSettings(e)) return;
  log("riavvio richiesto dalle impostazioni");
  app.relaunch();
  quitting = true;
  app.quit();
});

function showAbout() {
  const opts = {
    type: "info",
    title: "Informazioni su Teams KDE",
    icon: nativeImage.createFromPath(iconPath()).resize({ width: 64, height: 64 }),
    message: `Teams KDE ${app.getVersion()}`,
    detail: [
      "Microsoft Teams web con contatore, tray, notifiche e recupero automatico per KDE e GNOME.",
      "",
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
      `Desktop: ${process.env.XDG_CURRENT_DESKTOP || "?"} (${process.env.XDG_SESSION_TYPE || "?"}) · Tray: ${trayAvailable ? "sì" : "no"}`,
      `Memoria Teams: ${status.memMB} MB · watchdog ${config.watchdog.enabled ? `attivo (soglia ${config.watchdog.thresholdMB} MB)` : "disattivato"}`,
      `Accelerazione hardware: ${config.hardwareAcceleration ? "sì" : "no"}`,
      `Dati utente e log: ${app.getPath("userData")}`,
    ].join("\n"),
    buttons: ["Chiudi"],
  };
  return win && win.isVisible() && !win.isMinimized() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts);
}

// ------------------------------------------------------------------ avvio
app.on("second-instance", (_e, argv) => {
  if (argv.includes("--settings")) openSettings();
  else if (argv.includes("--about")) showAbout();
  else showWindow();
});
app.on("before-quit", () => { quitting = true; });
app.on("will-quit", () => {
  try { fs.appendFileSync(LOG_FILE(), `${new Date().toISOString()} uscita\n`); } catch { /* ignora */ }
});
app.on("window-all-closed", () => {}); // resta attiva nella tray

app.whenReady().then(async () => {
  rotateLog();
  log(`avvio Teams KDE ${app.getVersion()} (Electron ${process.versions.electron})${app.isPackaged ? "" : " dal sorgente"}`);
  await checkTray();
  tray = new Tray(trayImage(nativeImage.createFromPath(iconPath()), 0));
  // clic sulla tray: se Teams è in primo piano fa come la X, altrimenti lo mostra
  tray.on("click", () => (isForeground() ? stowWindow() : showWindow()));
  createWindow();
  updateCounters();
  syncDesktopFile();
  setupSystemEvents();
  if (process.argv.includes("--settings")) openSettings();
  if (process.argv.includes("--about")) showAbout();
});
