// Live-Text: Bildanteil einer Seite, Zeilen aus der Erkennung und Abgleich mit echtem Text.
import { describe, expect, it } from 'vitest';
import { charStops, selectableLines, type OcrBlock } from '../../src/shared/ocr';
import { imageCoverage, mostlyInside, type OpCodes } from '../../src/renderer/features/live-text/coverage';

const OPS: OpCodes = { save: 10, restore: 11, transform: 12, paintFormXObjectBegin: 74, paintFormXObjectEnd: 75, paintImageXObject: 85, paintInlineImageXObject: 86, paintImageMaskXObject: 83 };
const A4 = [0, 0, 595, 842];

describe('Bildanteil einer Seite', () => {
  it('ganzseitiger Scan bedeckt die Seite', () => {
    const fn = [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore];
    const args = [null, [595, 0, 0, 842, 0, 0], ['img1', 595, 842], null];
    expect(imageCoverage(fn, args, OPS, A4)).toBeCloseTo(1);
  });

  it('kleines Logo zählt kaum, und nach restore gilt die alte Matrix', () => {
    const fn = [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.paintImageXObject];
    const args = [null, [60, 0, 0, 30, 20, 780], ['logo'], null, ['punkt']];
    const share = imageCoverage(fn, args, OPS, A4);
    expect(share).toBeGreaterThan(0);
    expect(share).toBeLessThan(0.01);
  });

  it('Bild in einem Formular-Objekt wird mit dessen Matrix gerechnet und auf die Seite beschnitten', () => {
    const fn = [OPS.paintFormXObjectBegin, OPS.transform, OPS.paintImageXObject, OPS.paintFormXObjectEnd];
    const args = [[[2, 0, 0, 2, 0, 0], [0, 0, 1, 1]], [400, 0, 0, 600, 0, 0], ['foto'], null];
    expect(imageCoverage(fn, args, OPS, A4)).toBeCloseTo(1);
  });
});

describe('Zeilen aus der Erkennung', () => {
  it('gleiche Höhe je Zeile, unsichere Wörter fallen weg, Reihenfolge von links nach rechts', () => {
    const bbox = (x0: number, y0: number, x1: number, y1: number) => ({ x0, y0, x1, y1 });
    const blocks: OcrBlock[] = [
      {
        paragraphs: [
          {
            lines: [
              {
                baseline: { x0: 0, y0: 40, x1: 300, y1: 40 },
                bbox: bbox(0, 10, 300, 45),
                words: [
                  { text: 'Welt', confidence: 90, bbox: bbox(120, 12, 200, 40) },
                  { text: 'Hallo', confidence: 95, bbox: bbox(10, 10, 100, 45) },
                  { text: '~', confidence: 5, bbox: bbox(220, 20, 230, 30) },
                  { text: 'ﬁnal', confidence: 80, bbox: bbox(240, 15, 300, 40) },
                ],
              },
            ],
          },
        ],
      },
    ];
    const [line] = selectableLines(blocks);
    expect(line?.top).toBe(10);
    expect(line?.bottom).toBe(45);
    expect(line?.words.map((w) => w.text)).toEqual(['Hallo', 'Welt', 'final']);
  });
});

describe('Papierkante und Lochung sind keine Wörter', () => {
  const bbox = (x0: number, x1: number, y0 = 10, y1 = 40) => ({ x0, y0, x1, y1 });
  const line = (...words: Array<[string, number, number]>): OcrBlock[] => [
    { paragraphs: [{ lines: [{ baseline: { x0: 0, y0: 40, x1: 900, y1: 40 }, bbox: bbox(0, 900), words: words.map(([text, x0, x1]) => ({ text, confidence: 90, bbox: bbox(x0, x1) })) }] }] },
  ];
  const texts = (blocks: OcrBlock[]) => selectableLines(blocks).flatMap((l) => l.words.map((w) => w.text));

  it('entfernt allein stehende Zeichen links und rechts der Zeile', () => {
    expect(texts(line(['>', 10, 40], ['Ich', 300, 360], ['bin', 375, 430], ['|', 800, 804]))).toEqual(['Ich', 'bin']);
    expect(texts(line(['{', 800, 806]))).toEqual([]);
  });

  it('lässt Satzzeichen und kurze Wörter im Text stehen', () => {
    expect(texts(line(['Wort', 100, 180], ['–', 195, 215], ['a', 230, 245], ['Ende', 260, 340]))).toEqual(['Wort', '–', 'a', 'Ende']);
  });

  it('einzelne Ziffern bleiben (Seitenzahl), einzelne Buchstaben ohne Nachbarn nicht', () => {
    expect(texts(line(['7', 400, 420]))).toEqual(['7']);
    expect(texts(line(['l', 800, 804]))).toEqual([]);
  });
});

describe('Abgleich mit echtem Text', () => {
  const word = { topLeft: { x: 100, y: 520 }, topRight: { x: 160, y: 520 }, bottomLeft: { x: 100, y: 500 } };
  it('Wort über echtem Text gilt als vorhanden', () => {
    expect(mostlyInside(word, [95, 498, 170, 522])).toBe(true);
  });
  it('Wort daneben oder nur angeschnitten wird erkannt', () => {
    expect(mostlyInside(word, [300, 498, 400, 522])).toBe(false);
    expect(mostlyInside(word, [150, 498, 400, 522])).toBe(false);
  });
});

describe('Doppelseiten und Spalten', () => {
  // Die Erkennung liest eine Buchdoppelseite als Zeilen über die ganze Breite; die rechte Seite steht etwas höher
  const bbox = (x0: number, x1: number, y0: number, y1: number) => ({ x0, y0, x1, y1 });
  const row = (y: number, left: string, right: string): OcrBlock['paragraphs'][number]['lines'][number] => ({
    baseline: { x0: 0, y0: y + 30, x1: 2000, y1: y + 30 },
    bbox: bbox(100, 1900, y - 20, y + 30),
    words: [
      { text: left, confidence: 90, bbox: bbox(100, 600, y, y + 30) },
      { text: right, confidence: 90, bbox: bbox(1100, 1600, y - 20, y + 10) },
    ],
  });
  const blocks: OcrBlock[] = [{ paragraphs: [{ lines: [row(100, 'links 1', 'rechts 1'), row(150, 'links 2', 'rechts 2'), row(200, 'links 3', 'rechts 3')] }] }];

  it('teilt an großen Lücken, jedes Stück mit eigener Höhe, erst die linke Spalte, dann die rechte', () => {
    const lines = selectableLines(blocks);
    expect(lines.map((line) => line.words.map((word) => word.text).join(' '))).toEqual(['links 1', 'links 2', 'links 3', 'rechts 1', 'rechts 2', 'rechts 3']);
    expect(lines[1]).toMatchObject({ top: 150, bottom: 180 });
    expect(lines[4]).toMatchObject({ top: 130, bottom: 160 });
  });
});

describe('Liedzettel: Liedtext über die ganze Breite, darunter Strophen in zwei Spalten', () => {
  const bbox = (x0: number, x1: number, y0: number, y1: number) => ({ x0, y0, x1, y1 });
  type Line = OcrBlock['paragraphs'][number]['lines'][number];
  const line = (y: number, words: Array<[string, number, number]>): Line => ({
    baseline: { x0: 0, y0: y + 30, x1: 2000, y1: y + 30 },
    bbox: bbox(words[0]?.[1] ?? 0, words[words.length - 1]?.[2] ?? 0, y, y + 30),
    words: words.map(([text, x0, x1]) => ({ text, confidence: 90, bbox: bbox(x0, x1, y, y + 30) })),
  });
  // Die Erkennung liefert Zeile für Zeile von oben nach unten, linke und rechte Strophe in einer Zeile
  const blocks: OcrBlock[] = [
    {
      paragraphs: [
        {
          lines: [
            line(100, [['Komm lieber Mai und mache', 300, 1500], ['und', 1700, 1760]]),
            line(300, [['lass uns an dem Bache', 300, 1500], ['Wie', 1700, 1760]]),
            line(600, [['Zwar Wintertage haben', 300, 900], ['Ach wenns doch erst', 1300, 1900]]),
            line(650, [['wohl auch der Freuden', 300, 900], ['und gruener draussen', 1300, 1900]]),
            line(700, [['man kann im Schnee', 300, 900], ['Komm lieber Mai wir', 1300, 1900]]),
            line(800, [['Doch wenn die Voeglein', 300, 900]]),
          ],
        },
      ],
    },
  ];

  it('liest erst den Liedtext, dann die linke Spalte ganz, dann die rechte', () => {
    expect(selectableLines(blocks).map((entry) => entry.words.map((word) => word.text).join(' '))).toEqual([
      'Komm lieber Mai und mache',
      'und',
      'lass uns an dem Bache',
      'Wie',
      'Zwar Wintertage haben',
      'wohl auch der Freuden',
      'man kann im Schnee',
      'Doch wenn die Voeglein',
      'Ach wenns doch erst',
      'und gruener draussen',
      'Komm lieber Mai wir',
    ]);
  });
});

describe('Grenzen zwischen erkannten Zeichen', () => {
  const symbol = (text: string, x0: number, x1: number) => ({ text, bbox: { x0, x1 } });

  it('in der Mitte zwischen zwei Zeichen, außen die Wortkanten', () => {
    expect(charStops('abc', 100, 160, [symbol('a', 100, 118), symbol('b', 122, 140), symbol('c', 144, 160)])).toEqual([100, 120, 142, 160]);
  });

  it('ohne passende Zeichen keine Grenzen (Ligaturen aufgelöst, Text bereinigt)', () => {
    expect(charStops('fi', 0, 20, [symbol('ﬁ', 0, 20)])).toBeUndefined();
    expect(charStops('ab', 0, 20, undefined)).toBeUndefined();
  });
});
