// Genaue Lage einzelner Zeichen in der Textebene von pdf.js. Die Textebene setzt jedes Textstück in einer Ersatzschrift
// und streckt es als Ganzes auf die Breite im PDF. Innerhalb des Stücks liegen die Zeichen deshalb falsch: andere
// Buchstabenbreiten, und bei Blocksatz (Wortabstand im PDF) werden Buchstaben statt Leerzeichen gestreckt. Eine Markierung
// endete dann mitten im Buchstaben. Hier wird die Lage mit der echten Schrift des PDFs (wenn pdf.js sie geladen hat,
// sonst mit der Schrift der Textebene) und dem Abstandsmodell des PDFs nachgerechnet.
import type { PDFPageProxy } from 'pdfjs-dist';

// Schrift (pdf.js-Name, z. B. „g_d0_f2“) je Textstück der Textebene
const spanFonts = new WeakMap<Element, string>();
// Schriftnamen der Textstücke je Seite (Reihenfolge wie die Textebene)
const pageFonts = new WeakMap<PDFPageProxy, Promise<string[]>>();

interface TextLayerSource {
  pdfPage?: PDFPageProxy;
  _textHighlighter?: { textDivs?: HTMLElement[] | null };
}

// Nach dem Aufbau einer Textebene (Ereignis textlayerrendered): jedem Textstück seine Schrift zuordnen. Die Textebene legt
// je Textelement mit Inhalt (ohne Kennzeichnungen für Barrierefreiheit) genau ein Stück an, in derselben Reihenfolge.
export function rememberTextFonts(source: TextLayerSource): void {
  const page = source.pdfPage;
  const divs = source._textHighlighter?.textDivs;
  if (!page || !divs) return;
  let fonts = pageFonts.get(page);
  if (!fonts) {
    fonts = page
      .getTextContent()
      .then((content) => content.items.filter((item) => 'str' in item).map((item) => ('fontName' in item ? String(item.fontName) : '')))
      .catch(() => []);
    pageFonts.set(page, fonts);
  }
  void fonts.then((names) => {
    if (names.length !== divs.length) return;
    divs.forEach((div, index) => {
      const name = names[index];
      if (name) spanFonts.set(div, name);
    });
  });
}

let context: CanvasRenderingContext2D | null = null;
let families: Set<string> | null = null;
let familiesSize = -1;

// Schriften, die pdf.js im Dokument angemeldet hat (zum Zeichnen der Seiten)
function loadedFamilies(): Set<string> {
  if (!families || familiesSize !== document.fonts.size) {
    families = new Set();
    document.fonts.forEach((face) => {
      if (face.status === 'loaded') families?.add(face.family.replace(/^["']|["']$/g, ''));
    });
    familiesSize = document.fonts.size;
  }
  return families;
}

const MEASURE_SIZE = 100;

// Lage der Zeichengrenzen (Anteil 0–1 an der Breite des Textstücks) für die Grenzen offsets. null: nicht nachrechenbar
// (gedreht, kein Text, kein Zeichenkontext); dann gilt die Lage des Browsers.
export function glyphFractions(span: HTMLElement, text: string, offsets: number[]): number[] | null {
  if (text.length < 2 || offsets.length === 0) return null;
  // Gedrehte Textstücke (pdf.js 6 setzt die Drehung als --rotate) bleiben, wie der Browser sie misst
  const rotate = span.style.getPropertyValue('--rotate').trim();
  if (rotate && rotate !== '0deg') return null;
  context ??= document.createElement('canvas').getContext('2d');
  if (!context) return null;
  const style = getComputedStyle(span);
  const fontSize = parseFloat(style.fontSize);
  if (!Number.isFinite(fontSize) || fontSize <= 0) return null;
  const name = spanFonts.get(span);
  const family = name && loadedFamilies().has(name) ? `"${name}"` : style.fontFamily;
  context.font = `${MEASURE_SIZE}px ${family}`;
  const scale = fontSize / MEASURE_SIZE;
  const advance = (end: number) => context!.measureText(text.slice(0, end)).width * scale;

  const natural = advance(text.length);
  if (natural <= 0) return null;
  // Die Textebene streckt das Stück auf seine Breite im PDF: Das ist die gezeichnete Breite
  const target = span.getBoundingClientRect().width;
  if (target <= 0) return null;
  const spaces = [...text].filter((char) => char === ' ').length;
  const extra = target - natural;
  // Mehr Breite als die Schrift ergibt und Leerzeichen im Stück: Wortabstand (Blocksatz) wie im PDF nur an den
  // Leerzeichen. Sonst gleichmäßig je Zeichen (Zeichenabstand).
  const perSpace = extra > 0 && spaces > 0 ? extra / spaces : 0;
  const perChar = perSpace > 0 ? 0 : extra / text.length;
  return offsets.map((offset) => {
    const end = Math.max(0, Math.min(text.length, offset));
    const spacesBefore = perSpace > 0 ? [...text.slice(0, end)].filter((char) => char === ' ').length : 0;
    const x = advance(end) + perSpace * spacesBefore + perChar * end;
    return Math.max(0, Math.min(1, x / target));
  });
}

// Grenzen aus der Erkennung (Live-Text: data-stops am Wort), umgerechnet auf Stellen im Text (UTF-16)
function recognizedFractions(span: HTMLElement, text: string, offsets: number[]): number[] | null {
  const stops = span.dataset.stops?.split(',').map(Number);
  const chars = [...text];
  if (!stops || stops.length !== chars.length + 1 || stops.some((stop) => !Number.isFinite(stop))) return null;
  return offsets.map((offset) => {
    // Stelle im Text in Zeichen zählen (Zeichen außerhalb der Grundebene sind zwei UTF-16-Einheiten)
    const index = [...text.slice(0, Math.max(0, Math.min(text.length, offset)))].length;
    return stops[index] as number;
  });
}

// Genaues Rechteck (Bildschirm) eines Teils eines Textstücks: Zeichen von start bis end. Für die Textebene von pdf.js
// und für Live-Text; null, wenn nicht genauer als der Browser (dann gilt fallback).
export function exactTextRect(node: Text, start: number, end: number, fallback: DOMRect): DOMRect | null {
  const span = node.parentElement;
  if (!span || span.childNodes.length !== 1) return null;
  const layer = span.parentElement;
  if (!layer?.classList.contains('textLayer')) return null;
  let fractions: number[] | null;
  if (layer.hasAttribute('data-live-text')) {
    // Leicht schiefe Scans sind üblich; bis 2° liegt das Wort praktisch waagrecht
    const angle = Number(/rotate\((-?[\d.e+-]+)deg\)/.exec(span.style.transform)?.[1] ?? NaN);
    if (!Number.isFinite(angle) || Math.abs(angle) > 2) return null;
    fractions = recognizedFractions(span, node.data, [start, end]);
  } else {
    fractions = glyphFractions(span, node.data, [start, end]);
  }
  if (!fractions) return null;
  const [from = 0, to = 1] = fractions;
  const whole = span.getBoundingClientRect();
  return new DOMRect(whole.left + from * whole.width, fallback.top, Math.max(0, (to - from) * whole.width), fallback.height);
}
