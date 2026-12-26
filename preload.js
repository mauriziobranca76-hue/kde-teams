// Gira dentro la pagina di Teams web (mondo isolato).
// 1) intercetta le notifiche web per far lampeggiare la finestra e tornare a Teams al clic
//    (la notifica la mostra già Electron come notifica di sistema)
// 2) conta le tracce audio/video attive (microfono, webcam, schermo) per sapere se c'è una
//    chiamata in corso: il watchdog non ricarica mai durante una chiamata.
// Al processo principale arrivano solo segnali e numeri, mai il testo dei messaggi.
const { ipcRenderer, webFrame } = require("electron");

if (window.top === window && /(^|\.)teams\.(microsoft\.com|cloud\.microsoft|live\.com)$/i.test(location.hostname)) {
  const HOOK = `(() => {
    if (window.__tkde) return;
    window.__tkde = true;
    const post = (m) => window.postMessage(Object.assign({ __tkde: true }, m), location.origin);

    const Orig = window.Notification;
    if (Orig) {
      class N extends Orig {
        constructor(title, opts) {
          if (opts && opts.requireInteraction) opts = Object.assign({}, opts, { requireInteraction: false });
          super(title, opts);
          post({ type: "notify" });
          this.addEventListener("click", () => post({ type: "focus" }));
        }
      }
      window.Notification = N;
    }
    const SWR = window.ServiceWorkerRegistration;
    if (SWR && SWR.prototype.showNotification) {
      const orig = SWR.prototype.showNotification;
      SWR.prototype.showNotification = function (title, opts) {
        if (opts && opts.requireInteraction) opts = Object.assign({}, opts, { requireInteraction: false });
        post({ type: "notify" });
        return orig.call(this, title, opts);
      };
    }

    const live = new Set();
    const report = () => post({ type: "media", n: live.size });
    const track = (stream) => {
      try {
        for (const t of stream.getTracks()) {
          if (t.readyState !== "live" || live.has(t)) continue;
          live.add(t);
          const done = () => { if (live.delete(t)) report(); };
          t.addEventListener("ended", done);
          const stop = t.stop;
          t.stop = function () { stop.call(this); done(); };
        }
        report();
      } catch (e) { /* ignora */ }
      return stream;
    };
    const md = navigator.mediaDevices;
    if (md) {
      for (const name of ["getUserMedia", "getDisplayMedia"]) {
        const fn = md[name];
        if (typeof fn === "function") md[name] = function (...args) { return fn.apply(this, args).then(track); };
      }
    }
  })();`;
  webFrame.executeJavaScript(HOOK).catch(() => {});

  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || e.data.__tkde !== true) return;
    if (e.data.type === "notify") ipcRenderer.send("web-notification");
    else if (e.data.type === "focus") ipcRenderer.send("focus-window");
    else if (e.data.type === "media" && Number.isInteger(e.data.n)) ipcRenderer.send("media-state", e.data.n);
  });
}
