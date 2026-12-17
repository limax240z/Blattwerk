// Markieren über schon Markiertes: verschmelzen statt übereinanderlegen (keine dunkleren Stellen)
import { describe, expect, it } from 'vitest';
import type { MarkupAnnotation, Quad, Rgb } from '../../src/shared/annotations';
import { carryNotes, planMarkup } from '../../src/shared/markup-merge';

const YELLOW: Rgb = { r: 1, g: 0.86, b: 0.2 };
const GREEN: Rgb = { r: 0.4, g: 0.9, b: 0.4 };

const quad = (left: number, right: number, bottom = 700, top = 712): Quad => [
  { x: left, y: top },
  { x: right, y: top },
  { x: left, y: bottom },
  { x: right, y: bottom },
];

const markup = (id: string, quads: Quad[], color: Rgb = YELLOW, kind: MarkupAnnotation['kind'] = 'highlight'): MarkupAnnotation =>
  ({ id, ref: null, pageIndex: 0, kind, quads, color, opacity: 1, rect: [0, 0, 0, 0], author: '', created: '', modified: '', contents: '', replies: [], statuses: [] }) as MarkupAnnotation;

const spans = (quads: Quad[]) => quads.map((q) => [Math.round(q[0].x), Math.round(q[1].x)]);

describe('Markieren über schon Markiertes', () => {
  it('gleiche Farbe: eine Markierung über beide Bereiche, keine doppelte Stelle', () => {
    const old = markup('a', [quad(100, 160)]);
    const plan = planMarkup([old], 'highlight', YELLOW, 1, [quad(140, 220)]);
    expect(plan.remove).toEqual([old]);
    expect(spans(plan.quads)).toEqual([[100, 220]]);
  });

  it('gleiche Farbe, mehrere Zeilen: je Zeile ein Stück', () => {
    const old = markup('a', [quad(100, 300), quad(100, 200, 680, 692)]);
    const plan = planMarkup([old], 'highlight', YELLOW, 1, [quad(150, 250, 680, 692)]);
    expect(spans(plan.quads)).toEqual([
      [100, 300],
      [100, 250],
    ]);
  });

  it('andere Farbe übermalt: die alte bleibt nur außerhalb der neuen', () => {
    const old = markup('a', [quad(100, 300)]);
    const plan = planMarkup([old], 'highlight', GREEN, 1, [quad(150, 200)]);
    expect(plan.remove).toEqual([old]);
    expect(spans(plan.quads)).toEqual([[150, 200]]);
    expect(plan.keep).toHaveLength(1);
    expect(spans(plan.keep[0]?.quads ?? [])).toEqual([
      [100, 150],
      [200, 300],
    ]);
  });

  it('unberührte Markierungen und andere Arten bleiben, wie sie sind', () => {
    const elsewhere = markup('a', [quad(100, 160, 600, 612)]);
    const underline = markup('b', [quad(100, 300)], YELLOW, 'underline');
    const plan = planMarkup([elsewhere, underline], 'highlight', YELLOW, 1, [quad(120, 200)]);
    expect(plan.remove).toEqual([]);
    expect(plan.keep).toEqual([]);
    expect(spans(plan.quads)).toEqual([[120, 200]]);
  });
});

describe('Notizen beim Verschmelzen', () => {
  const reply = { id: 'r1', ref: '12R', author: 'A', contents: 'Antwort', modified: 'D:2' };
  const status = { id: 's1', ref: '13R', author: 'A', status: 'Accepted', modified: 'D:1' } as MarkupAnnotation['statuses'][number];

  it('gleiche Farbe: Notiz, Antworten und Status gehen auf die neue Markierung über', () => {
    const old = { ...markup('a', [quad(100, 160)]), contents: 'Wichtig', replies: [reply], statuses: [status] };
    const plan = planMarkup([old], 'highlight', YELLOW, 1, [quad(140, 220)]);
    const { merged } = carryNotes(markup('neu', []), plan);
    expect(merged.contents).toBe('Wichtig');
    expect(merged.replies).toEqual([{ ...reply, ref: null }]);
    expect(merged.statuses).toEqual([{ ...status, ref: null }]);
  });

  it('mehrere Notizen werden verbunden, gleiche nur einmal', () => {
    const a = { ...markup('a', [quad(100, 160)]), contents: 'Eins' };
    const b = { ...markup('b', [quad(200, 260)]), contents: 'Eins' };
    const c = { ...markup('c', [quad(300, 360)]), contents: 'Zwei' };
    const plan = planMarkup([a, b, c], 'highlight', YELLOW, 1, [quad(150, 310)]);
    expect(carryNotes(markup('neu', []), plan).merged.contents).toBe('Eins\n\nZwei');
  });

  it('andere Farbe: der sichtbare Rest behält seine Notiz, die neue bekommt sie nicht', () => {
    const old = { ...markup('a', [quad(100, 300)]), contents: 'Rest', replies: [reply] };
    const plan = planMarkup([old], 'highlight', GREEN, 1, [quad(150, 200)]);
    const notes = carryNotes(markup('neu', []), plan);
    expect(notes.merged.contents).toBe('');
    expect(notes.keep).toEqual([{ contents: 'Rest', replies: [{ ...reply, ref: null }], statuses: [] }]);
  });

  it('andere Farbe, ganz übermalt: die Notiz wandert zur neuen Markierung', () => {
    const old = { ...markup('a', [quad(150, 200)]), contents: 'Weg?' };
    const plan = planMarkup([old], 'highlight', GREEN, 1, [quad(140, 210)]);
    expect(plan.keep).toEqual([]);
    expect(carryNotes(markup('neu', []), plan).merged.contents).toBe('Weg?');
  });
});
