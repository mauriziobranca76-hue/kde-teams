#!/usr/bin/env bash
# Costruisce dist/teams-kde_<versione>_amd64.deb
# Requisiti: Node.js >= 18 (npm), dpkg-deb, fakeroot. Nessun sudo richiesto.
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$PWD"
NAME=teams-kde
VERSION=$(node -p "require('./package.json').version")
ARCH=amd64
STAGE="$ROOT/build/${NAME}_${VERSION}_${ARCH}"
APPDIR="$STAGE/opt/$NAME"

command -v node >/dev/null || { echo "Serve Node.js >= 18 nel PATH" >&2; exit 1; }
[ -d node_modules/electron/dist ] || npm install
# alcune versioni di npm non scaricano il binario di Electron durante l'install
[ -d node_modules/electron/dist ] || node node_modules/electron/install.js

echo "==> Preparo $STAGE"
rm -rf "$ROOT/build"
mkdir -p "$APPDIR" "$STAGE/DEBIAN" "$STAGE/usr/bin" "$STAGE/usr/share/applications" \
  "$STAGE/usr/share/icons/hicolor/256x256/apps" "$STAGE/usr/share/doc/$NAME"

# runtime di Electron, con l'eseguibile rinominato
cp -a node_modules/electron/dist/. "$APPDIR/"
mv "$APPDIR/electron" "$APPDIR/$NAME"
rm -f "$APPDIR/resources/default_app.asar"

# codice dell'app + sole dipendenze di produzione
APP="$APPDIR/resources/app"
mkdir -p "$APP"
cp -a package.json package-lock.json main.js badge.js preload.js settings.html settings-preload.js picker.html picker-preload.js icons "$APP/"
(cd "$APP" && npm ci --omit=dev --no-audit --no-fund --loglevel=error && rm -f package-lock.json)

ln -s "/opt/$NAME/$NAME" "$STAGE/usr/bin/$NAME"
cp icons/default.png "$STAGE/usr/share/icons/hicolor/256x256/apps/$NAME.png"
cp README.md "$STAGE/usr/share/doc/$NAME/" 2>/dev/null || true

cat > "$STAGE/usr/share/applications/$NAME.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Teams KDE
Comment=Microsoft Teams con contatore, notifiche e recupero automatico
Exec=/usr/bin/$NAME %U
Icon=$NAME
Categories=Network;InstantMessaging;Chat;
StartupWMClass=$NAME
StartupNotify=true
Actions=settings;about;

[Desktop Action settings]
Name=Impostazioni
Exec=/usr/bin/$NAME --settings

[Desktop Action about]
Name=Informazioni
Exec=/usr/bin/$NAME --about
EOF

SIZE=$(du -sk "$STAGE" | cut -f1)
cat > "$STAGE/DEBIAN/control" <<EOF
Package: $NAME
Version: $VERSION
Architecture: $ARCH
Maintainer: Teams KDE <noreply@localhost>
Installed-Size: $SIZE
Depends: libgtk-3-0, libnss3, libnotify4, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0, libgbm1, libasound2 | libasound2t64
Suggests: gnome-shell-extension-appindicator
Section: net
Priority: optional
Description: Microsoft Teams web per KDE e GNOME con recupero automatico
 Apre Microsoft Teams web (Microsoft 365) in una finestra dedicata, mostra il
 numero di messaggi non letti nella tray e sulla barra delle applicazioni
 (KDE Plasma) o sul dock, mostra le notifiche di sistema e si riprende da
 sola: ricarica Teams se si blocca, se il processo termina, dopo la
 sospensione e quando la memoria supera una soglia (mai durante le chiamate).
EOF

cat > "$STAGE/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
# sandbox di Chromium: deve essere setuid root
chown root:root /opt/teams-kde/chrome-sandbox
chmod 4755 /opt/teams-kde/chrome-sandbox
command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
exit 0
EOF

cat > "$STAGE/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
exit 0
EOF
chmod 0755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/postrm"

mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/${NAME}_${VERSION}_${ARCH}.deb"
echo "==> Creo $OUT"
fakeroot dpkg-deb --build -Zxz "$STAGE" "$OUT" >/dev/null
rm -rf "$ROOT/build"
ls -lh "$OUT"
