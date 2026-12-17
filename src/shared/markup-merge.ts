// Markieren über schon Markiertes (Wunsch des Auftraggebers, 2026-12-10): Zwei durchscheinende Hervorhebungen
// übereinander ergeben eine dunklere Stelle. Deshalb verschmilzt eine neue Markierung mit berührten Markierungen
// derselben Art und Farbe zu einer einzigen. Eine Hervorhebung in anderer Farbe übermalt die alte: Dort, wo die neue
// liegt, fällt die alte weg (wie mit einem anderen Textmarker darüber).
// Alles in PDF-Punkten; nur waagrechte Zeilen (Vierecke als Rechtecke), andere bleiben unberührt.
import type { MarkupAnnotation, Quad, Rgb } from './annotations';

interface Span {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

// So nah dürfen zwei Stücke einer Zeile beieinanderliegen, um als berührend zu gelten (Punkt)
const TOUCH = 1;
// Kleinere Überlappungen zählen nicht (Rundung an Buchstabengrenzen)
const OVERLAP = 0.5;
const EPSILON = 0.01;

function spanOf(quad: Quad): Span | null {
  const [a, b, c, d] = quad;
  const level = Math.abs(a.y - b.y) < EPSILON && Math.abs(c.y - d.y) < EPSILON;
  const upright = Math.abs(a.x - c.x) < EPSILON && Math.abs(b.x - d.x) < EPSILON;
  if (!level || !upright) return null;
  return { left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), bottom: Math.min(a.y, c.y), top: Math.max(a.y, c.y) };
}

function quadOf({ left, right, bottom, top }: Span): Quad {
  return [
    { x: left, y: top },
    { x: right, y: top },
    { x: left, y: bottom },
    { x: right, y: bottom },
  ];
}

function sameLine(a: Span, b: Span): boolean {
  const overlap = Math.min(a.top, b.top) - Math.max(a.bottom, b.bottom);
  return overlap > 0.6 * Math.min(a.top - a.bottom, b.top - b.bottom);
}

const touching = (a: Span, b: Span) => sameLine(a, b) && a.left <= b.right + TOUCH && b.left <= a.right + TOUCH;
const overlapping = (a: Span, b: Span) => sameLine(a, b) && Math.min(a.right, b.right) - Math.max(a.left, b.left) > OVERLAP;

const sameColor = (a: Rgb, b: Rgb) => Math.abs(a.r - b.r) < 0.004 && Math.abs(a.g - b.g) < 0.004 && Math.abs(a.b - b.b) < 0.004;

// Stücke derselben Zeile, die sich berühren, zu einem verbinden
function union(spans: Span[]): Span[] {
  const result: Span[] = [];
  for (const span of [...spans].sort((a, b) => b.top - a.top || a.left - b.left)) {
    const hit = result.find((existing) => touching(existing, span));
    if (hit) {
      hit.left = Math.min(hit.left, span.left);
      hit.right = Math.max(hit.right, span.right);
      hit.bottom = Math.min(hit.bottom, span.bottom);
      hit.top = Math.max(hit.top, span.top);
    } else {
      result.push({ ...span });
    }
  }
  // Ein verlängertes Stück kann nun ein weiteres berühren
  return result.length < spans.length && result.length > 1 ? union(result) : result;
}

// span ohne die Bereiche aus cut (nur auf derselben Zeile)
function subtract(span: Span, cuts: Span[]): Span[] {
  let pieces = [span];
  for (const cut of cuts) {
    if (!sameLine(span, cut)) continue;
    pieces = pieces.flatMap((piece) => {
      if (!overlapping(piece, cut)) return [piece];
      const parts: Span[] = [];
      if (cut.left - piece.left > OVERLAP) parts.push({ ...piece, right: cut.left });
      if (piece.right - cut.right > OVERLAP) parts.push({ ...piece, left: cut.right });
      return parts;
    });
  }
  return pieces;
}

export interface MarkupPlan {
  // Vierecke der neuen Markierung (mit den verschmolzenen alten)
  quads: Quad[];
  // Alte Markierungen, die verschwinden (verschmolzen oder übermalt)
  remove: MarkupAnnotation[];
  // Übermalte alte Hervorhebungen mit dem Rest, der sichtbar bleibt (als neue Markierung in ihrer Farbe)
  keep: Array<{ from: MarkupAnnotation; quads: Quad[] }>;
}

// existing: Markierungen derselben Seite
export function planMarkup(existing: MarkupAnnotation[], kind: MarkupAnnotation['kind'], color: Rgb, opacity: number, quads: Quad[]): MarkupPlan {
  const added = quads.map(spanOf);
  if (added.some((span) => span === null)) return { quads, remove: [], keep: [] };
  const incoming = added as Span[];
  const merged = [...incoming];
  const remove: MarkupAnnotation[] = [];
  const keep: MarkupPlan['keep'] = [];
  for (const old of existing) {
    if (old.kind !== kind) continue;
    const spans = old.quads.map(spanOf);
    if (spans.some((span) => span === null)) continue;
    const own = spans as Span[];
    if (sameColor(old.color, color) && Math.abs(old.opacity - opacity) < 0.01) {
      if (!own.some((span) => incoming.some((other) => touching(span, other)))) continue;
      merged.push(...own);
      remove.push(old);
    } else if (kind === 'highlight' && own.some((span) => incoming.some((other) => overlapping(span, other)))) {
      remove.push(old);
      const rest = own.flatMap((span) => subtract(span, incoming));
      if (rest.length > 0) keep.push({ from: old, quads: rest.map(quadOf) });
    }
  }
  return { quads: remove.length === 0 ? quads : union(merged).map(quadOf), remove, keep };
}

// Notizen, Antworten und Status alter Markierungen gehen beim Verschmelzen oder Übermalen nicht verloren: Die neue
// Markierung übernimmt sie von den verschmolzenen und ganz übermalten, ein sichtbarer Rest behält seine eigenen.
// Antworten und Status werden neu angelegt (ref null), weil die alten mit ihrer Markierung aus der Datei verschwinden.
type Notes = Pick<MarkupAnnotation, 'contents' | 'replies' | 'statuses'>;

function detached(a: Notes): Notes {
  return {
    contents: a.contents,
    replies: a.replies.map((reply) => ({ ...reply, ref: null })),
    statuses: a.statuses.map((status) => ({ ...status, ref: null })),
  };
}

export function carryNotes(markup: Notes, plan: MarkupPlan): { merged: Notes; keep: Notes[] } {
  const keptIds = new Set(plan.keep.map(({ from }) => from.id));
  const sources = [markup, ...plan.remove.filter((old) => !keptIds.has(old.id)).map(detached)];
  const merged: Notes = {
    contents: sources
      .map((source) => source.contents.trim())
      .filter((text, index, all) => text !== '' && all.indexOf(text) === index)
      .join('\n\n'),
    replies: sources.flatMap((source) => source.replies),
    statuses: sources.flatMap((source) => source.statuses).sort((a, b) => a.modified.localeCompare(b.modified)),
  };
  return { merged, keep: plan.keep.map(({ from }) => detached(from)) };
}
