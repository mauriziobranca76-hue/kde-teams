# Teams KDE

Microsoft Teams web in una finestra dedicata per KDE Plasma (e GNOME), pensata per sostituire
teams-for-linux con un'app minimale che **si riprende da sola**:

- numero di messaggi non letti nella tray e sulla barra delle applicazioni (badge);
- notifiche di sistema e lampeggio della finestra;
- recupero automatico: ricarica se la pagina si blocca o il suo processo termina, dopo la sospensione,
  al ritorno della rete e quando la memoria supera una soglia (**mai durante una chiamata**);
- chiamate e riunioni con microfono e webcam e **condivisione dello schermo** con finestra di scelta schermo/finestra;
- finestra **Impostazioni** (menu della tray): soglie del watchdog, accelerazione hardware, notifica di riserva,
  icona, comportamento della X, avvio automatico.

Il login è quello web di Microsoft (con MFA): non serve nessuna registrazione su Azure.
La sessione resta salvata (partizione `persist:teams`).

Un'app Electron non consuma molto meno di teams-for-linux: la memoria la usa Teams web.
Il vantaggio è il controllo: quando Teams cresce troppo o si pianta, l'app se ne accorge e lo ricarica
da sola nel momento meno fastidioso, e tutto finisce nel log.

## Provare dal sorgente

Serve Node.js >= 18:

```bash
npm install
npm start
```

Dal sorgente l'app scrive `~/.local/share/applications/teams-kde.desktop` (marcato
`X-TeamsKDE-Override=true`) perché KDE associ finestra, icona e badge. Il pacchetto installato lo rimuove
da solo se non serve (cioè se non hai scelto un'icona personalizzata).

## Recupero automatico (watchdog)

Ogni minuto l'app misura la memoria dei processi della pagina di Teams (`app.getAppMetrics()`, processi
di tipo `Tab` escluse le Impostazioni) e controlla se c'è una chiamata in corso.

| Evento | Cosa fa |
|---|---|
| Memoria oltre la **soglia** (predefinita 2048 MB) | ricarica quando il PC è inattivo da *N* minuti (predefinito 5) o lo schermo è bloccato (`powerMonitor.getSystemIdleState`) |
| Memoria oltre il **limite massimo** (predefinito 3584 MB) | ricarica anche se stai usando il PC, purché Teams non sia la finestra attiva |
| Chiamata o riunione in corso | nessuna ricarica per memoria; si aspetta la fine |
| Pagina che non risponde (`unresponsive`) | dopo 30 s (90 s in chiamata) termina il renderer, che viene ricaricato |
| Processo della pagina terminato (`render-process-gone`) | ricarica dopo 2 s; oltre 3 crash in 10 minuti si ferma e avvisa con una notifica |
| Caricamento fallito | nuovo tentativo con attesa crescente (5 s, 10 s, 20 s … fino a 2 min) |
| Ripresa dalla sospensione (`resume`) | dopo 15 s: se la sospensione è durata più di 120 minuti ricarica, altrimenti controlla che la pagina risponda |
| Rete tornata disponibile | se c'era un errore di caricamento ricarica subito, altrimenti controlla che la pagina risponda |

Dopo una ricarica il watchdog della memoria aspetta 10 minuti prima di poterne fare un'altra.

**Chiamata in corso** = c'è almeno una traccia attiva di microfono, webcam o schermo
(`getUserMedia`/`getDisplayMedia` intercettati nella pagina) oppure la pagina sta riproducendo audio.

Il menu della tray mostra la memoria attuale e l'ultimo recupero; "Ricarica Teams" ricarica a mano.

### Log

`~/.config/Teams KDE/teams-kde.log` (menu tray → "Apri il log"). Ruota oltre 2 MB (`teams-kde.log.1`).
Contiene: avvio, non lette, memoria ogni 30 minuti, ricariche con il motivo, crash, blocchi, sospensioni,
rete, permessi negati. **Non contiene mai il testo dei messaggi** né i titoli delle chat: del titolo
della finestra viene registrata solo la struttura, una volta.

## Contatore e notifiche

- Teams scrive le non lette nel titolo della pagina, es. `(3) Chat | Microsoft Teams`: il numero tra
  parentesi va nella tray (pillola rossa sull'icona, disegnata in `badge.js` senza processi aggiuntivi)
  e sulla barra (API Unity LauncherEntry via DBus, su una connessione che resta aperta: se il mittente
  si disconnette, Plasma cancella il badge).
- Le notifiche web di Teams vengono mostrate da Electron come notifiche di sistema; `preload.js` le
  intercetta solo per far lampeggiare la finestra e riportarla in primo piano al clic.
- Notifica di riserva (attivabile): se il numero sale e Teams non ha notificato entro 5 s, compare
  "N messaggi non letti" (senza testo).

## Costruire il pacchetto

Serve Node.js >= 18 (con npm), `dpkg-deb` e `fakeroot`:

```bash
./build-deb.sh
```

Il risultato è in `dist/teams-kde_<versione>_amd64.deb`; si installa con
`sudo apt install ./dist/teams-kde_<versione>_amd64.deb` e si avvia dal menu ("Teams KDE") o con `teams-kde`.
Dati utente (login, configurazione, log): `~/.config/Teams KDE/`.

## File

- `main.js`: finestra, tray, badge, permessi, notifiche, watchdog e recupero automatico, impostazioni.
- `badge.js`: disegna il numero sull'icona della tray.
- `preload.js`: nella pagina di Teams; segnala notifiche e tracce audio/video attive (mai contenuti).
- `settings.html` + `settings-preload.js`: finestra Impostazioni.
- `picker.html` + `picker-preload.js`: scelta dello schermo o della finestra da condividere.
- `build-deb.sh`: pacchetto `.deb` (Electron rinominato in `teams-kde`, `chrome-sandbox` 4755 nel postinst).

## Chiamate e condivisione dello schermo

- Microfono, webcam, condivisione schermo (`display-capture`) e schermo sempre acceso durante le
  riunioni (`screen-wake-lock`) sono consentiti solo alle pagine Microsoft; ogni altro permesso negato
  finisce nel log.
- Quando in Teams premi "Condividi", Electron non ha una finestra di scelta propria: `main.js` la apre
  (`session.setDisplayMediaRequestHandler` + `desktopCapturer.getSources`) con le anteprime di schermi e
  finestre. Doppio clic o "Condividi" per avviare, Esc o "Annulla" per rinunciare.
- Su X11 (questo PC) l'elenco è completo. Su Wayland la cattura passa dal portale di sistema (PipeWire),
  che mostra la sua finestra di scelta.
- L'audio del PC non viene condiviso: su Linux Chromium non lo supporta.
- Durante la condivisione la traccia dello schermo conta come "chiamata in corso", quindi il watchdog non ricarica.
- Il riquadro della chiamata resta dentro la finestra di Teams anche quando torni alle chat. Teams lo
  sposterebbe in una finestra Picture-in-Picture (Document Picture-in-Picture), ma in Electron quella finestra
  nasce invisibile (0x0) e la chiamata non si vedrebbe più: l'API è disattivata con
  `--disable-blink-features=DocumentPictureInPictureAPI`. Il PiP dei soli video resta disponibile.
