// Texterkennung (Phase 6, ADR 0015): erkannte Wörter mit Lage im gezeichneten Seitenbild. Gemeinsam für Oberfläche
// und Worker.
import { isWinAnsi } from './content';

export interface OcrWord {
  text: string;
  // Umgebendes Rechteck im Bild (Bildpunkte, Ursprung oben links)
  box: [number, number, number, number];
  // Grundlinie unter dem Wort und Schriftgröße (Bildpunkte)
  baseline: number;
  size: number;
}

// Ausschnitt der Ergebnisse von tesseract.js (nur, was gebraucht wird)
export interface OcrLine {
  baseline: { x0: number; y0: number; x1: number; y1: number };
  bbox: { x0: number; y0: number; x1: number; y1: number };
  words: Array<{
    text: string;
    confidence: number;
    bbox: { x0: number; y0: number; x1: number; y1: number };
    // Einzelne Zeichen mit Lage (liefert tesseract.js mit „blocks“)
    symbols?: Array<{ text: string; bbox: { x0: number; x1: number } }>;
  }>;
}

export interface OcrBlock {
  paragraphs: Array<{ lines: OcrLine[] }>;
}

// Wörter unter dieser Sicherheit (0–100) sind meist Flecken oder Ränder
export const MIN_CONFIDENCE = 30;

// Seiten mit so vielen Zeichen haben schon Text und werden übersprungen
export const TEXT_PAGE_MIN_CHARS = 20;

export function hasTextLayer(text: string): boolean {
  return text.replace(/\s/g, '').length >= TEXT_PAGE_MIN_CHARS;
}

// Die unsichtbare Textebene nutzt eine Standardschrift (westeuropäischer Zeichensatz): Ligaturen auflösen, Unbekanntes
// weglassen
const LIGATURES: Record<string, string> = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };

export function ocrText(text: string): string {
  return [...text.normalize('NFC')]
    .map((char) => LIGATURES[char] ?? char)
    .join('')
    .split('')
    .filter((char) => isWinAnsi(char))
    .join('')
    .trim();
}

export function wordsFromBlocks(blocks: OcrBlock[] | null): OcrWord[] {
  const words: OcrWord[] = [];
  for (const block of blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        const { baseline, bbox } = line;
        const slope = baseline.x1 !== baseline.x0 ? (baseline.y1 - baseline.y0) / (baseline.x1 - baseline.x0) : 0;
        for (const word of line.words) {
          const text = ocrText(word.text);
          if (!text || word.confidence < MIN_CONFIDENCE) continue;
          const { x0, y0, x1, y1 } = word.bbox;
          if (x1 <= x0 || y1 <= y0) continue;
          // Grundlinie an der Wortmitte; Schriftgröße aus dem Abstand zur Oberkante der Zeile (Oberlänge etwa 0,75 em)
          const at = baseline.y0 + slope * ((x0 + x1) / 2 - baseline.x0);
          const base = Math.min(Math.max(at, y0 + 1), y1 + (y1 - y0));
          const size = Math.max(4, (base - Math.min(bbox.y0, y0)) / 0.75);
          words.push({ text, box: [x0, y0, x1, y1], baseline: base, size });
        }
      }
    }
  }
  return words;
}

// Graustufenbild im PGM-Format (P5) aus RGBA-Bildpunkten: liest die Erkennung ohne weitere Kodierung
export function rgbaToPgm(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const header = new TextEncoder().encode(`P5\n${width} ${height}\n255\n`);
  const out = new Uint8Array(header.length + width * height);
  out.set(header, 0);
  for (let i = 0, o = header.length; i < width * height; i++, o++) {
    const p = i * 4;
    out[o] = ((rgba[p] as number) * 299 + (rgba[p + 1] as number) * 587 + (rgba[p + 2] as number) * 114) / 1000;
  }
  return out;
}

// Zeilen für „Text im Bild bearbeitbar machen“: Text, umgebendes Rechteck, Grundlinie und Schriftgröße (Bildpunkte,
// Ursprung oben links). Unsichere Wörter fallen weg; Zeilen ohne verwertbares Wort ebenso.
export interface OcrTextLine {
  text: string;
  box: [number, number, number, number];
  baseline: number;
  size: number;
}

export function linesFromBlocks(blocks: OcrBlock[] | null): OcrTextLine[] {
  const lines: OcrTextLine[] = [];
  for (const block of blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        const words = line.words.filter((word) => word.confidence >= MIN_CONFIDENCE && ocrText(word.text) !== '' && word.bbox.x1 > word.bbox.x0);
        if (words.length === 0) continue;
        const text = words.map((word) => ocrText(word.text)).join(' ');
        const x0 = Math.min(...words.map((word) => word.bbox.x0));
        const x1 = Math.max(...words.map((word) => word.bbox.x1));
        const y0 = Math.min(...words.map((word) => word.bbox.y0));
        const y1 = Math.max(...words.map((word) => word.bbox.y1));
        const { baseline } = line;
        const slope = baseline.x1 !== baseline.x0 ? (baseline.y1 - baseline.y0) / (baseline.x1 - baseline.x0) : 0;
        const base = Math.min(Math.max(baseline.y0 + slope * ((x0 + x1) / 2 - baseline.x0), y0 + 1), y1 + (y1 - y0));
        // Oberlänge etwa 0,75 em (wie bei der unsichtbaren Textebene)
        lines.push({ text, box: [x0, y0, x1, y1], baseline: base, size: Math.max(4, (base - y0) / 0.75) });
      }
    }
  }
  return lines;
}

// Fett sind Zeilen, deren Striche deutlich dicker sind als üblich in diesem Bild (unscharfe Scans machen alle Striche
// breiter, deshalb kein fester Wert); mit weniger als drei Zeilen nur sehr dicke
export function boldLines(strokes: number[]): boolean[] {
  const sorted = [...strokes].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return strokes.map((stroke) => (strokes.length >= 3 ? stroke > median * 1.3 : stroke > 0.16));
}

// Zeilen zum Auswählen und Markieren (Live-Text, ohne die Datei zu ändern). Alle Wörter einer Zeile bekommen dieselbe
// Ober- und Unterkante, damit Markierungen gleichmäßig hoch werden. Bildpunkte, Ursprung oben links. Anders als bei
// der Textebene im PDF bleibt jedes Zeichen erhalten (keine Standardschrift nötig).
export interface SelectableLine {
  top: number;
  bottom: number;
  // stops: Grenzen zwischen den Zeichen (Bildpunkte, Länge = Zeichen + 1), wenn die Erkennung sie geliefert hat
  words: Array<{ text: string; left: number; right: number; stops?: number[] }>;
}

// Grenzen zwischen den Zeichen eines Wortes aus den Zeichen der Erkennung: in der Mitte zwischen zwei Zeichen, außen die
// Kanten des Wortes. Nur, wenn die Zeichen genau zum (bereinigten) Text passen.
export function charStops(
  text: string,
  left: number,
  right: number,
  symbols: Array<{ text: string; bbox: { x0: number; x1: number } }> | undefined,
): number[] | undefined {
  const chars = [...text];
  if (!symbols || symbols.length !== chars.length || symbols.map((symbol) => symbol.text).join('') !== text) return undefined;
  const stops = [left];
  for (let i = 1; i < symbols.length; i++) {
    const before = symbols[i - 1] as (typeof symbols)[number];
    const after = symbols[i] as (typeof symbols)[number];
    stops.push(Math.min(right, Math.max(left, (before.bbox.x1 + after.bbox.x0) / 2)));
  }
  stops.push(right);
  // Zeichen in Leserichtung von links nach rechts; sonst lieber ohne Grenzen
  return stops.every((stop, i) => i === 0 || stop >= (stops[i - 1] as number)) ? stops : undefined;
}

// So weit (in Zeilenhöhen) darf ein Zeichen ohne Buchstaben von den übrigen Wörtern der Zeile entfernt sein
const NEIGHBOUR_REACH = 2.5;
// Ab dieser Lücke (in Zeilenhöhen) zwischen zwei Wörtern beginnt ein neues Stück (andere Spalte oder Buchseite)
const COLUMN_GAP = 2.5;

// Papierkanten, Lochungen und Flecken liest die Erkennung als einzelne Zeichen („|“, „{“, „>“), oft in fast jeder Zeile.
// Als Wörter ließen sie Auswahl und Markierung bis an den Rand der Seite reichen. Solche Stücke stehen allein: ohne
// Buchstaben oder Ziffern, oder ein einzelner Buchstabe, und weit weg von allem anderen in der Zeile.
function isDebris(text: string, left: number | null, right: number | null, reach: number): boolean {
  const near = (left !== null && left <= reach) || (right !== null && right <= reach);
  if (near) return false;
  if (!/[\p{L}\p{N}]/u.test(text)) return true;
  return text.length === 1 && !/\p{N}/u.test(text);
}

export function selectableLines(blocks: OcrBlock[] | null): SelectableLine[] {
  const lines: SelectableLine[] = [];
  for (const block of blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        const words = line.words
          .map((word) => ({ ...word, text: [...word.text.normalize('NFC')].map((char) => LIGATURES[char] ?? char).join('').trim() }))
          .filter((word) => word.text !== '' && word.confidence >= MIN_CONFIDENCE && word.bbox.x1 > word.bbox.x0 && word.bbox.y1 > word.bbox.y0)
          .sort((a, b) => a.bbox.x0 - b.bbox.x0);
        const heights = words.map((word) => word.bbox.y1 - word.bbox.y0).sort((a, b) => a - b);
        const reach = (heights[Math.floor(heights.length / 2)] ?? 0) * NEIGHBOUR_REACH;
        const kept = words.filter((word, i) => {
          const before = words[i - 1];
          const after = words[i + 1];
          return !isDebris(word.text, before ? word.bbox.x0 - before.bbox.x1 : null, after ? after.bbox.x0 - word.bbox.x1 : null, reach);
        });
        if (kept.length === 0) continue;
        // An großen Lücken teilen: Die Erkennung liest Doppelseiten (Buchscans) und Spalten oft als eine Zeile über die
        // ganze Breite. Jedes Stück bekommt seine eigene Höhe (schräge Scans) und seine Spalte (Reihenfolge unten).
        const gap = (heights[Math.floor(heights.length / 2)] ?? 0) * COLUMN_GAP;
        let piece: typeof kept = [];
        const flush = () => {
          if (piece.length === 0) return;
          lines.push({
            top: Math.min(...piece.map((word) => word.bbox.y0)),
            bottom: Math.max(...piece.map((word) => word.bbox.y1)),
            words: piece.map((word) => {
              const stops = charStops(word.text, word.bbox.x0, word.bbox.x1, word.symbols);
              return { text: word.text, left: word.bbox.x0, right: word.bbox.x1, ...(stops ? { stops } : {}) };
            }),
          });
          piece = [];
        };
        kept.forEach((word, i) => {
          const before = kept[i - 1];
          if (before && word.bbox.x0 - before.bbox.x1 > gap) flush();
          piece.push(word);
        });
        flush();
      }
    }
  }
  return inColumns(lines);
}

// Lesereihenfolge (rekursive Zerlegung wie beim Seitensatz): Lässt sich der Bereich senkrecht teilen (eine Lücke, die
// kein Stück überquert), sind das Spalten oder Buchseiten: erst links, dann rechts. Sonst waagrecht an der größten Lücke:
// erst oben, dann unten. Früher galt alles, was sich waagrecht überlappt, als eine Spalte; eine Zeile über die ganze
// Breite (Liedtext unter Noten, Überschrift) verband dann zwei Strophenspalten, und eine Auswahl lief quer durch beide.
interface Piece {
  line: SelectableLine;
  order: number;
  left: number;
  right: number;
}

function largestGap<T>(items: T[], start: (item: T) => number, end: (item: T) => number): { at: number; size: number } | null {
  const sorted = [...items].sort((a, b) => start(a) - start(b));
  let reach = end(sorted[0] as T);
  let best: { at: number; size: number } | null = null;
  for (const item of sorted.slice(1)) {
    const from = start(item);
    if (from > reach && (!best || from - reach > best.size)) best = { at: (from + reach) / 2, size: from - reach };
    reach = Math.max(reach, end(item));
  }
  return best;
}

// Eine Spalte enthält echte Textzeilen: mindestens ein Stück so breit wie so viele Zeilenhöhen. Einzelne Wörter weit
// rechts (Liedtext: „und“ am Zeilenende unter den Noten) bilden keine eigene Spalte.
const COLUMN_LINE_WIDTH = 4;

function xyCut(pieces: Piece[], lineHeight: number): Piece[] {
  if (pieces.length <= 1) return pieces;
  const across = largestGap(pieces, (piece) => piece.left, (piece) => piece.right);
  if (across && across.size >= lineHeight) {
    const left = pieces.filter((piece) => piece.right <= across.at);
    const right = pieces.filter((piece) => piece.right > across.at);
    const isColumn = (side: Piece[]) => side.some((piece) => piece.right - piece.left >= lineHeight * COLUMN_LINE_WIDTH);
    if (isColumn(left) && isColumn(right)) return [...xyCut(left, lineHeight), ...xyCut(right, lineHeight)];
  }
  const down = largestGap(pieces, (piece) => piece.line.top, (piece) => piece.line.bottom);
  if (down) {
    return [
      ...xyCut(pieces.filter((piece) => piece.line.bottom <= down.at), lineHeight),
      ...xyCut(pieces.filter((piece) => piece.line.bottom > down.at), lineHeight),
    ];
  }
  // Nicht teilbar (Stücke überlappen in beide Richtungen): Reihenfolge der Erkennung
  return [...pieces].sort((a, b) => a.order - b.order);
}

function inColumns(lines: SelectableLine[]): SelectableLine[] {
  if (lines.length <= 1) return lines;
  const heights = lines.map((line) => line.bottom - line.top).sort((a, b) => a - b);
  // Eine Spaltenlücke ist mindestens eine Zeilenhöhe breit (Abstände zwischen Wörtern sind kleiner)
  const lineHeight = heights[Math.floor(heights.length / 2)] ?? 1;
  const pieces = lines.map((line, order) => ({ line, order, left: line.words[0]?.left ?? 0, right: line.words[line.words.length - 1]?.right ?? 0 }));
  return xyCut(pieces, lineHeight).map((piece) => piece.line);
}
