// Disegna il numero delle non lette sopra l'icona della tray, senza processi in più
// (niente canvas/renderer): pillola colorata e cifre bitmap con antialiasing per sottocampionamento.
const { nativeImage } = require("electron");

const SIZE = 64;
const SUB = 4; // sottocampioni per lato
const GLYPHS = {
  "0": ["01110", "11011", "11011", "11011", "11011", "11011", "01110"],
  "1": ["00110", "01110", "00110", "00110", "00110", "00110", "01111"],
  "2": ["01110", "11011", "00011", "00110", "01100", "11000", "11111"],
  "3": ["11110", "00011", "00011", "01110", "00011", "00011", "11110"],
  "4": ["00011", "00111", "01011", "11011", "11111", "00011", "00011"],
  "5": ["11111", "11000", "11110", "00011", "00011", "11011", "01110"],
  "6": ["01110", "11000", "11110", "11011", "11011", "11011", "01110"],
  "7": ["11111", "00011", "00110", "00110", "01100", "01100", "01100"],
  "8": ["01110", "11011", "11011", "01110", "11011", "11011", "01110"],
  "9": ["01110", "11011", "11011", "01111", "00011", "00011", "01110"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
};

// copertura [0..1] del pixel (px, py) per una forma definita da inside(x, y)
function coverage(px, py, inside) {
  let hit = 0;
  for (let i = 0; i < SUB; i++) {
    for (let j = 0; j < SUB; j++) if (inside(px + (i + 0.5) / SUB, py + (j + 0.5) / SUB)) hit++;
  }
  return hit / (SUB * SUB);
}

function roundRect(x, y, w, h) {
  const r = h / 2;
  return (px, py) => {
    if (px < x || px > x + w || py < y || py > y + h) return false;
    const cx = Math.min(Math.max(px, x + r), x + w - r);
    const cy = y + r;
    return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
  };
}

// buf è BGRA (formato di nativeImage su Linux), premoltiplicato
function blend(buf, px, py, a, [r, g, b]) {
  if (a <= 0) return;
  const i = (py * SIZE + px) * 4;
  const inv = 1 - a;
  buf[i] = Math.round(b * a + buf[i] * inv);
  buf[i + 1] = Math.round(g * a + buf[i + 1] * inv);
  buf[i + 2] = Math.round(r * a + buf[i + 2] * inv);
  buf[i + 3] = Math.round(255 * a + buf[i + 3] * inv);
}

function drawShape(buf, box, inside, color) {
  const [x0, y0, x1, y1] = box.map((v, k) => (k < 2 ? Math.max(0, Math.floor(v)) : Math.min(SIZE, Math.ceil(v))));
  for (let py = y0; py < y1; py++) for (let px = x0; px < x1; px++) blend(buf, px, py, coverage(px, py, inside), color);
}

function pill(buf, n, color, cx, cy, h) {
  const text = n > 99 ? "99+" : String(n);
  const w = Math.min(SIZE, text.length === 1 ? h : text.length === 2 ? h * 1.3 : h * 1.7);
  const x = Math.max(0, Math.min(SIZE - w, cx - w / 2));
  const y = Math.max(0, Math.min(SIZE - h, cy - h / 2));
  const border = 2.5;
  drawShape(buf, [x, y, x + w, y + h], roundRect(x, y, w, h), [255, 255, 255]);
  drawShape(buf, [x, y, x + w, y + h], roundRect(x + border, y + border, w - 2 * border, h - 2 * border), color);
  // cifre: 5x7 unità, 1 unità di spazio tra una cifra e l'altra
  const unit = Math.min((h * 0.56) / 7, (w - 2 * border - 6) / (text.length * 6 - 1));
  const tw = unit * (text.length * 6 - 1);
  const tx = x + (w - tw) / 2;
  const ty = y + (h - unit * 7) / 2;
  const inside = (px, py) => {
    const col = Math.floor((px - tx) / unit);
    const row = Math.floor((py - ty) / unit);
    if (row < 0 || row > 6 || col < 0) return false;
    const ch = Math.floor(col / 6);
    const c = col % 6;
    if (ch >= text.length || c === 5) return false;
    return GLYPHS[text[ch]][row][c] === "1";
  };
  drawShape(buf, [tx, ty, tx + tw, ty + unit * 7], inside, [255, 255, 255]);
}

// base: nativeImage dell'icona; restituisce un nativeImage 64x64
function trayImage(base, count, { onlyNumber = false, color = [229, 57, 53] } = {}) {
  const img = base.resize({ width: SIZE, height: SIZE, quality: "best" });
  if (!(count > 0)) return img;
  const buf = onlyNumber ? Buffer.alloc(SIZE * SIZE * 4) : Buffer.from(img.toBitmap());
  if (onlyNumber) pill(buf, count, color, 32, 32, 52);
  else pill(buf, count, color, 46, 46, 38);
  return nativeImage.createFromBitmap(buf, { width: SIZE, height: SIZE });
}

module.exports = { trayImage };
