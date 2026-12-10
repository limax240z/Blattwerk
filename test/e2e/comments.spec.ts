// Phase 2: Kommentieren. Alle Tests arbeiten auf Kopien der Test-PDFs in einem temporären Ordner.
import { expect, test, type Page } from '@playwright/test';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { COMMENTS_PDF, fixture, imageFixture, TEXT_PDF } from '../fixtures/expectations';
import { launchApp, menuClick, removeTempDir, waitForDocument, type AppHandle } from './app';
import { inspectWithPdfKit } from './pdfkit';

// Temporäre Ordner mit den Kopien; werden erst am Ende gelöscht, damit gespeicherte Dateien neu geöffnet werden können.
const tempDirs: string[] = [];
test.afterAll(() => {
  for (const dir of tempDirs) removeTempDir(dir);
});

// Startet die App mit einer Kopie des Test-PDFs und blendet Kommentarliste und Werkzeuge ein.
async function openCopy(name: string, pages: number): Promise<AppHandle & { file: string }> {
  const userData = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(userData);
  const file = path.join(userData, `kopie-${name}`);
  copyFileSync(fixture(name), file);
  const handle = await launchApp([file], { userData });
  await waitForDocument(handle.page, pages);
  await handle.page.getByTestId('sidebar-comments').click();
  await handle.page.getByTestId('comment-tools-button').click();
  await expect(handle.page.getByTestId('comment-toolbar')).toBeVisible();
  // Ganze Seite sichtbar, damit alle Stellen der Seite im Fenster liegen
  await menuClick(handle.app, 'view.fitPage');
  await expect(handle.page.getByTestId('zoom-select')).toHaveValue('page-fit');
  return { ...handle, file };
}

// Liefert eine Umrechnung von PDF-Punkten (A4, Ursprung oben links wie im Bild) in Fensterkoordinaten.
async function pageSpace(page: Page, pageIndex = 0) {
  const overlay = page.getByTestId(`annotation-overlay-${pageIndex}`);
  await expect(overlay).toBeVisible();
  const box = await overlay.boundingBox();
  if (!box) throw new Error('Kommentarebene ohne Größe');
  return (x: number, y: number) => ({ x: box.x + (x / 595.28) * box.width, y: box.y + (y / 841.89) * box.height });
}

// Wie pageSpace, aber erst, wenn die Seite ruhig steht (nach einer Werkzeugwahl kann die Leiste umbrechen und die
// Seite neu eingepasst werden)
async function stablePageSpace(page: Page) {
  const overlay = page.getByTestId('annotation-overlay-0');
  let last = '';
  for (let i = 0; i < 50; i++) {
    const key = JSON.stringify(await overlay.boundingBox());
    if (key === last) return pageSpace(page);
    last = key;
    await page.waitForTimeout(150);
  }
  throw new Error('Seite kommt nicht zur Ruhe');
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

// Wählt den Text eines Textebenen-Abschnitts mit der Maus aus.
async function selectText(page: Page, text: string) {
  const span = page.locator('[data-page-number="1"] .textLayer span', { hasText: text }).first();
  const box = await span.boundingBox();
  if (!box) throw new Error(`Text „${text}“ nicht gefunden`);
  await drag(page, { x: box.x + 1, y: box.y + box.height / 2 }, { x: box.x + box.width - 1, y: box.y + box.height / 2 });
}

const cards = (page: Page) => page.getByTestId('comment-card');

async function save(page: Page, app: AppHandle['app']) {
  await menuClick(app, 'file.save');
  await expect(page.getByTestId('tab-dirty')).toHaveCount(0);
  await expect(page.getByTestId('comments-panel')).toBeVisible();
}

// Farbe eines Pixels im Seitenbild von pdf.js an einer Stelle in PDF-Punkten (ungedrehte A4-Seite).
async function canvasPixel(page: Page, pageNumber: number, pdfX: number, pdfY: number): Promise<number[]> {
  return page.evaluate(
    ({ pageNumber, pdfX, pdfY }) => {
      const canvas = document.querySelector<HTMLCanvasElement>(`[data-testid="active-pane"] .page[data-page-number="${pageNumber}"] canvas`);
      if (!canvas) return [];
      const x = Math.round((pdfX / 595.28) * canvas.width);
      const y = Math.round(((841.89 - pdfY) / 841.89) * canvas.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      return Array.from(context?.getImageData(x, y, 1, 1).data ?? []);
    },
    { pageNumber, pdfX, pdfY },
  );
}

test.describe('Kommentieren', () => {
  test('zeigt vorhandene Kommentare mit Antworten und Prüfstatus', async () => {
    const { page, close } = await launchApp([fixture(COMMENTS_PDF.file)]);
    await waitForDocument(page, COMMENTS_PDF.pages);
    await page.getByTestId('sidebar-comments').click();
    await expect(cards(page)).toHaveCount(COMMENTS_PDF.comments);
    const note = cards(page).filter({ hasText: COMMENTS_PDF.noteText });
    await expect(note.getByTestId('comment-reply')).toHaveCount(1);
    await expect(note.getByTestId('comment-reply')).toContainText(COMMENTS_PDF.replyText);
    await expect(note.getByTestId('comment-status-badge')).toHaveText(COMMENTS_PDF.status);
    // Klick in der Liste springt zur Seite des Kommentars
    await cards(page).last().click();
    await expect(page.getByTestId('page-input')).toHaveValue('2');
    await close();
  });

  test('legt alle Kommentararten an, speichert inkrementell und öffnet sie wieder', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app, file } = handle;
    const original = readFileSync(file);
    const at = await pageSpace(page);

    // Textmarkierungen aus der Textauswahl
    await page.getByTestId('tool-highlight').click();
    await selectText(page, 'Testdokument für Blattwerk');
    await page.getByTestId('tool-underline').click();
    await selectText(page, 'Die Umlaute');
    // Erst Text auswählen, dann Werkzeug wählen: markiert sofort
    await page.getByTestId('tool-select').click();
    await selectText(page, 'Ein PDF besteht');
    await page.getByTestId('tool-strikeout').click();
    await expect(cards(page)).toHaveCount(3);

    await page.getByTestId('tool-note').click();
    await page.mouse.click(at(540, 100).x, at(540, 100).y);
    await expect(page.getByTestId('comment-text')).toBeFocused();
    await page.keyboard.type('Meine Notiz mit Umlauten: äöü');
    await page.getByTestId('tool-freetext').click();
    await drag(page, at(60, 480), at(300, 520));
    await expect(page.getByTestId('freetext-editor')).toBeFocused();
    await page.keyboard.type('Hallo Textfeld');
    await page.keyboard.press('Escape');

    await page.getByTestId('tool-ink').click();
    await page.mouse.move(at(60, 560).x, at(60, 560).y);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(at(60 + i * 15, 560 + (i % 2) * 20).x, at(60 + i * 15, 560 + (i % 2) * 20).y);
    await page.mouse.up();

    await page.getByTestId('tool-square').click();
    await drag(page, at(330, 480), at(440, 560));
    await page.getByTestId('tool-circle').click();
    await drag(page, at(460, 480), at(560, 560));
    await page.getByTestId('tool-line').click();
    await drag(page, at(60, 620), at(250, 620));
    await page.getByTestId('tool-arrow').click();
    await drag(page, at(280, 660), at(450, 610));
    await page.getByTestId('tool-stamp').click();
    await page.getByTestId('stamp-select').selectOption('final');
    await page.mouse.click(at(450, 720).x, at(450, 720).y);

    await expect(cards(page)).toHaveCount(11);
    await expect(cards(page).filter({ hasText: 'ENDGÜLTIG' })).toHaveCount(1);
    await expect(page.getByTestId('tab-dirty')).toHaveCount(1);
    await save(page, app);
    await expect(cards(page)).toHaveCount(11);

    // Inkrementell gespeichert: Die alte Datei steht unverändert am Anfang der neuen.
    const saved = readFileSync(file);
    expect(saved.length).toBeGreaterThan(original.length);
    expect(saved.subarray(0, original.length).equals(original)).toBe(true);
    await handle.close();

    // Apple PDFKit (Vorschau) erkennt alle Kommentare
    if (process.platform === 'darwin') {
      const result = inspectWithPdfKit(file);
      expect(result.ok).toBe(true);
      const types = (result.pages[0] ?? []).filter((type) => type !== 'Link').sort();
      expect(types).toEqual(
        ['Circle', 'FreeText', 'Highlight', 'Ink', 'Line', 'Line', 'Square', 'Stamp', 'StrikeOut', 'Text', 'Underline'].sort(),
      );
    }

    // Frisch geöffnet: alle Kommentare mit Text und Verfasser
    const again = await launchApp([file]);
    await waitForDocument(again.page, TEXT_PDF.pages);
    await again.page.getByTestId('sidebar-comments').click();
    await expect(cards(again.page)).toHaveCount(11);
    await expect(cards(again.page).filter({ hasText: 'Meine Notiz mit Umlauten: äöü' })).toHaveCount(1);
    await expect(cards(again.page).filter({ hasText: 'Hallo Textfeld' })).toHaveCount(1);
    await expect(cards(again.page).filter({ hasText: 'Stempel' })).toHaveCount(1);
    await again.close();
  });

  test('Widerrufen und Wiederholen', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app } = handle;
    const at = await pageSpace(page);
    await page.getByTestId('tool-square').click();
    await drag(page, at(80, 600), at(200, 680));
    await expect(cards(page)).toHaveCount(1);
    await menuClick(app, 'edit.undo');
    await expect(cards(page)).toHaveCount(0);
    await expect(page.getByTestId('tab-dirty')).toHaveCount(0);
    await menuClick(app, 'edit.redo');
    await expect(cards(page)).toHaveCount(1);
    await expect(page.getByTestId('tab-dirty')).toHaveCount(1);
    // Löschen per Taste und wieder zurückholen
    await cards(page).first().click();
    await page.getByTestId('viewer-container').focus();
    await page.keyboard.press('Backspace');
    await expect(cards(page)).toHaveCount(0);
    await page.getByTestId('comment-undo').click();
    await expect(cards(page)).toHaveCount(1);
    await handle.close();
  });

  test('Stift: Punkt per Klick, Linienart und Linienstärke, auch nachträglich ändern', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page } = handle;
    const at = await pageSpace(page);
    const shapes = page.getByTestId('annotation-overlay-0').locator('g[stroke-linecap="round"]');
    await page.getByTestId('tool-ink').click();

    // Ein Klick ohne Ziehen setzt einen Punkt
    await page.getByTestId('width-select').selectOption('12');
    const spot = at(150, 500);
    await page.mouse.click(spot.x, spot.y);
    await expect(cards(page)).toHaveCount(1);
    await expect(shapes.first()).toHaveAttribute('stroke-width', '12');
    await expect(shapes.first()).not.toHaveAttribute('stroke-dasharray', /.+/);

    // Gepunktete und gestrichelte Linie. Die frisch gezeichnete Zeichnung ist ausgewählt und würde die Einstellung
    // übernehmen; darum vorher die Auswahl aufheben (Auswahlwerkzeug, dann wieder Stift).
    const deselect = async () => {
      await page.getByTestId('tool-select').click();
      await page.getByTestId('tool-ink').click();
    };
    await deselect();
    await page.getByTestId('width-select').selectOption('2');
    await page.getByTestId('dash-select').selectOption('dotted');
    await drag(page, at(100, 600), at(400, 600));
    await expect(cards(page)).toHaveCount(2);
    await expect(shapes.nth(1)).toHaveAttribute('stroke-dasharray', /^0\.001 4$/);
    await deselect();
    await page.getByTestId('dash-select').selectOption('dashed');
    await drag(page, at(100, 650), at(400, 650));
    await expect(cards(page)).toHaveCount(3);
    await expect(shapes.nth(2)).toHaveAttribute('stroke-dasharray', '6 6');

    // Die frisch gezeichnete (ausgewählte) Zeichnung nachträglich umstellen
    await page.getByTestId('dash-select').selectOption('solid');
    await expect(shapes.nth(2)).not.toHaveAttribute('stroke-dasharray', /.+/);
    await handle.close();
  });

  test('Stift: Kreis halten rastet ein, Weiterziehen macht ihn größer', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page } = handle;
    const at = await pageSpace(page);
    await page.getByTestId('tool-ink').click();
    // Wackeliger Kreis um (300, 500) mit Radius 60, am Ende stillhalten
    const steps = 40;
    const point = (i: number, radius: number) => at(300 + radius * Math.cos((i / steps) * Math.PI * 2), 500 + radius * Math.sin((i / steps) * Math.PI * 2));
    const start = point(0, 60);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let i = 1; i <= steps; i++) {
      const p = point(i, 60 + (i % 3) - 1);
      await page.mouse.move(p.x, p.y);
    }
    await page.waitForTimeout(900);
    // Weiter nach außen ziehen: doppelter Abstand von der Mitte
    const far = point(steps, 120);
    await page.mouse.move(far.x, far.y, { steps: 6 });
    await page.mouse.up();
    await expect(cards(page)).toHaveCount(1);
    const stroke = page.getByTestId('annotation-overlay-0').locator('polyline').first();
    // Sauber: die gezeichnete Ellipse hat viele gleichmäßige Punkte und ist geschlossen
    const points = (await stroke.getAttribute('points'))?.trim().split(/\s+/) ?? [];
    expect(points.length).toBeGreaterThan(40);
    expect(points[0]).toBe(points.at(-1));
    const box = await stroke.boundingBox();
    const small = await page.getByTestId('annotation-overlay-0').boundingBox();
    if (!box || !small) throw new Error('ohne Größe');
    // Durchmesser etwa 240 statt 120 Punkte (Seite 595 Punkte breit)
    const diameter = (box.width / small.width) * 595.28;
    expect(diameter).toBeGreaterThan(200);
    expect(diameter).toBeLessThan(280);
    await handle.close();
  });

  test('Stift und Textmarker enden am Seitenrand, auch wenn man darüber hinaus zieht', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page } = handle;
    const at = await pageSpace(page);
    const overlay = page.getByTestId('annotation-overlay-0');
    const page0 = await overlay.boundingBox();
    if (!page0) throw new Error('Seite ohne Größe');
    await page.getByTestId('tool-ink').click();
    const start = at(300, 500);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // Weit nach rechts über die Seite hinaus
    await page.mouse.move(page0.x + page0.width + 150, start.y, { steps: 10 });
    await expect(overlay.locator('polyline').first()).toBeAttached();
    await page.mouse.up();
    await expect(cards(page)).toHaveCount(1);
    const stroke = await overlay.locator('polyline').first().boundingBox();
    if (!stroke) throw new Error('Strich ohne Größe');
    expect(stroke.x + stroke.width).toBeLessThanOrEqual(page0.x + page0.width + 1);
    await handle.close();
  });

  test('Kommentare bleiben auf der Seite: Textfeld am Rand wächst mit, Verschieben und Größe enden an der Kante', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app } = handle;
    // Schmales Fenster wie unter Windows: Je nach Werkzeug bricht die Leiste um und die Seite rückt. Deshalb vor jedem
    // Schritt warten, bis die Seite ruht, und gegen ihre aktuelle Lage prüfen.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 900));
    await menuClick(app, 'view.fitPage');
    const pageBox = async () => {
      await stablePageSpace(page);
      const box = await page.getByTestId('annotation-overlay-0').boundingBox();
      if (!box) throw new Error('Seite ohne Größe');
      return box;
    };
    const inside = async (box: { x: number; y: number; width: number; height: number } | null) => {
      if (!box) throw new Error('ohne Größe');
      const page0 = await pageBox();
      // Klickflächen von Rahmen sind etwas breiter als der Strich (halbe Breite ragt hinaus)
      expect(box.x).toBeGreaterThanOrEqual(page0.x - 6);
      expect(box.y).toBeGreaterThanOrEqual(page0.y - 6);
      expect(box.x + box.width).toBeLessThanOrEqual(page0.x + page0.width + 6);
      expect(box.y + box.height).toBeLessThanOrEqual(page0.y + page0.height + 6);
    };
    // Klick ohne Ziehen dicht an der rechten unteren Ecke: Textfeld in Standardgröße ganz auf der Seite
    await page.getByTestId('tool-freetext').click();
    let at = await stablePageSpace(page);
    await page.mouse.click(at(585, 830).x, at(585, 830).y);
    const editor = page.getByTestId('freetext-editor');
    await expect(editor).toBeFocused();
    const empty = await editor.boundingBox();
    await inside(empty);
    // Viel Text: das Feld wächst (am unteren Rand nach oben), statt über die Seite hinauszulaufen
    await page.keyboard.type('Ein langer Text, der deutlich mehr Platz braucht als das kleine Feld in seiner Standardgröße bietet. '.repeat(3));
    await expect.poll(async () => (await editor.boundingBox())?.height ?? 0).toBeGreaterThan((empty?.height ?? 0) * 2);
    await inside(await editor.boundingBox());
    await page.keyboard.press('Escape');
    await expect(cards(page)).toHaveCount(1);
    const box = page.locator('[data-annotation-hit]').first();
    await pageBox();
    expect((await box.boundingBox())?.height ?? 0).toBeGreaterThan((empty?.height ?? 0) * 2);
    await inside(await box.boundingBox());

    // Rechteck weit über den Rand hinaus verschieben: es bleibt an der Kante stehen
    await page.getByTestId('tool-square').click();
    at = await stablePageSpace(page);
    await drag(page, at(80, 300), at(200, 380));
    await expect(cards(page)).toHaveCount(2);
    const square = page.locator('[data-annotation-hit]').nth(1);
    let page0 = await pageBox();
    const before = await square.boundingBox();
    if (!before) throw new Error('Kein Rechteck');
    await drag(page, { x: before.x + 2, y: before.y + before.height / 2 }, { x: page0.x - 300, y: page0.y - 300 });
    await expect.poll(async () => Math.round((await square.boundingBox())?.x ?? 0) - Math.round((await pageBox()).x)).toBeLessThanOrEqual(6);
    await inside(await square.boundingBox());
    // Größe über den Griff unten rechts weit hinaus ziehen: endet an der Seitenkante
    page0 = await pageBox();
    const grip = await page.locator('[data-handle="corner-1"]').boundingBox();
    if (!grip) throw new Error('Kein Griff');
    await drag(page, { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 }, { x: page0.x + page0.width + 200, y: page0.y + page0.height + 200 });
    await expect.poll(async () => ((await square.boundingBox())?.width ?? 0) / (await pageBox()).width).toBeGreaterThan(0.9);
    await inside(await square.boundingBox());

    // Stempel dicht am Rand: ganz auf der Seite
    await page.getByTestId('tool-stamp').click();
    at = await stablePageSpace(page);
    await page.mouse.click(at(590, 10).x, at(590, 10).y);
    await expect(cards(page)).toHaveCount(3);
    await inside(await page.locator('[data-annotation-hit]').nth(2).boundingBox());
    await handle.close();
  });

  test('Textfeld mit Aufzählung, Nummerierung und Einzug', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app, file } = handle;
    // Schmales Fenster: Erschienen die Knöpfe erst mit dem Textfeld, bräche die Leiste um, die Seite würde neu
    // eingepasst und das neue Textfeld ginge verloren (so unter Windows aufgetreten)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 900));
    await menuClick(app, 'view.fitPage');
    await expect(page.getByTestId('list-controls')).toHaveCount(0);
    await page.getByTestId('tool-freetext').click();
    // Mit dem Werkzeug stehen die Knöpfe schon da, wirken aber erst im Textfeld
    await expect(page.getByTestId('list-bullets')).toBeDisabled();
    const at = await stablePageSpace(page);
    await drag(page, at(60, 500), at(400, 560));
    const editor = page.getByTestId('freetext-editor');
    await expect(editor).toBeFocused();
    // Knöpfe erscheinen nur, solange ein Textfeld bearbeitet wird; ein Klick lässt den Fokus im Feld
    await page.getByTestId('list-bullets').click();
    await expect(editor).toBeFocused();
    await page.keyboard.type('Äpfel');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Sorten');
    await page.keyboard.press('Tab');
    await expect(editor).toHaveValue('• Äpfel\n    • Sorten');
    // Leerer Eintrag + Eingabetaste: eine Stufe zurück
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Birnen');
    await expect(editor).toHaveValue('• Äpfel\n    • Sorten\n• Birnen');
    // Alles nummerieren, Art aus der Liste wählen
    await page.keyboard.press('ControlOrMeta+A');
    await page.getByTestId('list-numbers-menu').click();
    await page.locator('[data-list-kind="lowerParen"]').click();
    await expect(editor).toHaveValue('a) Äpfel\n    a) Sorten\nb) Birnen');
    // Umschalt+Tab rückt aus, die Buchstaben zählen weiter
    await editor.evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(15, 15));
    await page.keyboard.press('Shift+Tab');
    await expect(editor).toHaveValue('a) Äpfel\nb) Sorten\nc) Birnen');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('list-bullets')).toBeDisabled();
    await expect(cards(page)).toContainText('b) Sorten');
    await save(page, app);
    const raw = readFileSync(file).toString('latin1');
    expect(raw).toContain('FreeText');
    await handle.close();
  });

  test('Lasche am Rand blendet die Seitenleiste ein und aus', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page } = handle;
    await expect(page.getByTestId('left-sidebar')).toBeVisible();
    await page.getByTestId('sidebar-toggle').click();
    await expect(page.getByTestId('left-sidebar')).toHaveCount(0);
    // Eingeklappt: ein gut sichtbarer Knopf mit Abstand zum Fensterrand (dort greift macOS zum Größe ändern)
    const open = await page.getByTestId('sidebar-toggle').boundingBox();
    expect(open?.x ?? 0).toBeGreaterThanOrEqual(8);
    expect(open?.width ?? 0).toBeGreaterThanOrEqual(30);
    await page.getByTestId('sidebar-toggle').click();
    await expect(page.getByTestId('left-sidebar')).toBeVisible();
    await handle.close();
  });

  test('Datei im Finder umbenennen: Tab folgt, Speichern schreibt in die umbenannte Datei; Umbenennen in der App', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app, file } = handle;
    const tab = page.getByTestId('tab').first();
    await expect(tab).toContainText(path.basename(file));
    // Wie im Finder: von außen umbenennen
    const moved = path.join(path.dirname(file), 'im Finder umbenannt.pdf');
    renameSync(file, moved);
    await expect(tab).toContainText('im Finder umbenannt.pdf');
    await expect.poll(() => page.title()).toContain('im Finder umbenannt.pdf');
    // Eine Änderung speichern: landet in der umbenannten Datei, ohne Rückfrage
    const before = statSync(moved).size;
    const at = await pageSpace(page);
    await page.getByTestId('tool-ink').click();
    await drag(page, at(100, 600), at(300, 620));
    await expect(cards(page)).toHaveCount(1);
    await save(page, app);
    await expect(page.getByTestId('prompt-changed')).toHaveCount(0);
    expect(statSync(moved).size).toBeGreaterThan(before);
    expect(existsSync(file)).toBe(false);

    // Umbenennen in der App (Menü), vergebene Namen werden abgelehnt
    writeFileSync(path.join(path.dirname(file), 'vergeben.pdf'), 'x');
    await menuClick(app, 'file.rename');
    const input = page.getByTestId('rename-input');
    await expect(input).toHaveValue('im Finder umbenannt');
    await input.fill('vergeben');
    await page.getByTestId('rename-ok').click();
    await expect(page.getByTestId('rename-error')).toBeVisible();
    await input.fill('Bewerbung');
    await page.getByTestId('rename-ok').click();
    await expect(page.getByTestId('rename-dialog')).toHaveCount(0);
    await expect(tab).toContainText('Bewerbung.pdf');
    expect(existsSync(path.join(path.dirname(file), 'Bewerbung.pdf'))).toBe(true);
    expect(existsSync(moved)).toBe(false);
    await handle.close();
  });

  test('Radierer: Strich, Pixel und Textmarker, jeweils ein Schritt zum Widerrufen', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page } = handle;
    const at = await pageSpace(page);
    const strokes = page.getByTestId('annotation-overlay-0').locator('polyline');
    // Waagerechter Strich mit dem Stift
    await page.getByTestId('tool-ink').click();
    await drag(page, at(100, 600), at(400, 600));
    await expect(cards(page)).toHaveCount(1);
    const single = await strokes.count();

    // Strich-Radierer: einmal darüber, der ganze Strich ist weg; Widerrufen holt ihn zurück
    await page.getByTestId('tool-eraser').click();
    await page.getByTestId('eraser-stroke').click();
    await drag(page, at(250, 560), at(250, 640));
    await expect(cards(page)).toHaveCount(0);
    await page.getByTestId('comment-undo').click();
    await expect(cards(page)).toHaveCount(1);

    // Pixel-Radierer: quer durch die Mitte teilt den Strich in zwei, der Kommentar bleibt
    await page.getByTestId('eraser-pixel').click();
    await drag(page, at(250, 560), at(250, 640));
    await expect(cards(page)).toHaveCount(1);
    await expect(strokes).toHaveCount(single * 2);
    await page.getByTestId('comment-undo').click();
    await expect(strokes).toHaveCount(single);

    // Textmarker-Radierer lässt deckende Striche stehen
    await page.getByTestId('eraser-highlighter').click();
    await drag(page, at(250, 560), at(250, 640));
    await expect(cards(page)).toHaveCount(1);
    await handle.close();
  });

  test('verschiebt Kommentare und ändert ihre Größe', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page } = handle;
    const at = await pageSpace(page);
    await page.getByTestId('tool-square').click();
    await drag(page, at(80, 600), at(200, 680));
    const hit = page.locator('[data-annotation-hit]').first();
    const before = await hit.boundingBox();
    if (!before) throw new Error('Kein Rechteck');
    // Am Rand anfassen (Rahmen ohne Füllung reagiert nur auf den Strich)
    await drag(page, { x: before.x + 2, y: before.y + before.height / 2 }, { x: before.x + 102, y: before.y + before.height / 2 + 50 });
    await expect.poll(async () => (await hit.boundingBox())?.x).toBeCloseTo(before.x + 100, 0);
    const moved = await hit.boundingBox();
    if (!moved) throw new Error('Rechteck verschwunden');
    expect(moved.y).toBeCloseTo(before.y + 50, 0);
    // Größe ändern über den Griff unten rechts
    const handleBox = await page.locator('[data-handle="corner-1"]').boundingBox();
    if (!handleBox) throw new Error('Kein Griff');
    const grip = { x: handleBox.x + handleBox.width / 2, y: handleBox.y + handleBox.height / 2 };
    await drag(page, grip, { x: grip.x + 60, y: grip.y + 40 });
    await expect.poll(async () => (await hit.boundingBox())?.width).toBeCloseTo(moved.width + 60, 0);
    await page.getByTestId('comment-undo').click();
    await expect.poll(async () => (await hit.boundingBox())?.width).toBeCloseTo(moved.width, 0);
    await handle.close();
  });

  test('Textfeld per Doppelklick weiter bearbeiten', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page } = handle;
    const at = await pageSpace(page);
    await page.getByTestId('tool-freetext').click();
    await drag(page, at(60, 600), at(300, 640));
    await page.keyboard.type('Erster Teil');
    await page.keyboard.press('Escape');
    await expect(cards(page)).toContainText('Erster Teil');
    await page.mouse.dblclick(at(120, 615).x, at(120, 615).y);
    await expect(page.getByTestId('freetext-editor')).toBeFocused();
    await page.keyboard.type(', zweiter Teil');
    await page.keyboard.press('Escape');
    await expect(cards(page)).toContainText('Erster Teil, zweiter Teil');
    // Ein neues Textfeld ohne Text verschwindet wieder
    await page.getByTestId('tool-freetext').click();
    await drag(page, at(320, 600), at(500, 640));
    await page.keyboard.press('Escape');
    await expect(cards(page)).toHaveCount(1);
    await handle.close();
  });

  test('gesperrte Dokumente: Kommentieren ist nicht möglich', async () => {
    const { page, close } = await launchApp([fixture('eingeschraenkt.pdf')]);
    await waitForDocument(page, TEXT_PDF.pages);
    await page.getByTestId('comment-tools-button').click();
    await expect(page.getByTestId('comments-not-allowed')).toBeVisible();
    await expect(page.getByTestId('tool-square')).toBeDisabled();
    await expect(page.getByTestId('tool-select')).toBeEnabled();
    await close();
  });

  test('Antworten, Status und Löschen vorhandener Kommentare werden gespeichert', async () => {
    const handle = await openCopy(COMMENTS_PDF.file, COMMENTS_PDF.pages);
    const { page, app, file } = handle;
    await expect(cards(page)).toHaveCount(COMMENTS_PDF.comments);

    const note = cards(page).filter({ hasText: COMMENTS_PDF.noteText });
    await note.click();
    await note.getByTestId('comment-reply-input').fill('Neue Antwort');
    await note.getByTestId('comment-reply-input').press('Enter');
    await expect(note.getByTestId('comment-reply')).toHaveCount(2);
    await note.getByTestId('comment-status').selectOption('Completed');
    await expect(note.getByTestId('comment-status-badge')).toHaveText('Erledigt');

    // Vorhandenes Rechteck löschen: pdf.js zeichnet es danach nicht mehr.
    const { x, y } = COMMENTS_PDF.squareTopLeft;
    await expect.poll(async () => (await canvasPixel(page, 1, x + 30, y))[1]).toBeLessThan(100);
    const square = cards(page).filter({ hasText: COMMENTS_PDF.squareText });
    await square.click();
    await square.getByTestId('comment-card-delete').click();
    await expect(cards(page)).toHaveCount(COMMENTS_PDF.comments - 1);
    await expect.poll(async () => (await canvasPixel(page, 1, x + 30, y))[1]).toBeGreaterThan(200);

    await save(page, app);
    await handle.close();

    const again = await launchApp([file]);
    await waitForDocument(again.page, COMMENTS_PDF.pages);
    await again.page.getByTestId('sidebar-comments').click();
    await expect(cards(again.page)).toHaveCount(COMMENTS_PDF.comments - 1);
    const reopened = cards(again.page).filter({ hasText: COMMENTS_PDF.noteText });
    await expect(reopened.getByTestId('comment-reply')).toHaveCount(2);
    await expect(reopened.getByTestId('comment-reply').last()).toContainText('Neue Antwort');
    await expect(reopened.getByTestId('comment-status-badge')).toHaveText('Erledigt');
    await expect(cards(again.page).filter({ hasText: COMMENTS_PDF.squareText })).toHaveCount(0);
    await again.close();
  });

  test('fragt beim Schließen nach ungespeicherten Änderungen', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app, file } = handle;
    const size = statSync(file).size;
    const at = await pageSpace(page);
    await page.getByTestId('tool-circle').click();
    await drag(page, at(80, 600), at(200, 680));

    await menuClick(app, 'file.close');
    await expect(page.getByTestId('prompt-unsaved')).toBeVisible();
    await page.getByTestId('prompt-cancel').click();
    await expect(page.getByTestId('tab')).toHaveCount(1);
    expect(statSync(file).size).toBe(size);

    await menuClick(app, 'file.close');
    await page.getByTestId('prompt-save').click();
    await expect(page.getByTestId('tab')).toHaveCount(0);
    expect(statSync(file).size).toBeGreaterThan(size);
    await handle.close();
  });

  test('fragt nach, wenn die Datei inzwischen von außen geändert wurde', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app, file } = handle;
    const at = await pageSpace(page);
    await page.getByTestId('tool-square').click();
    await drag(page, at(80, 600), at(200, 680));
    // Ein anderes Programm hängt etwas an die Datei an
    const bytes = readFileSync(file);
    writeFileSync(file, Buffer.concat([bytes, Buffer.from('\n% von außen geändert\n')]));
    await menuClick(app, 'file.save');
    await expect(page.getByTestId('prompt-changed')).toBeVisible();
    await page.getByTestId('prompt-overwrite').click();
    await expect(page.getByTestId('tab-dirty')).toHaveCount(0);
    expect(readFileSync(file).toString('latin1')).toMatch(/\/Subtype\s*\/Square/);
    await handle.close();
  });

  test('Speichern unter legt eine neue Datei an und lässt das Original unverändert', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app, file } = handle;
    const original = readFileSync(file);
    const target = path.join(path.dirname(file), 'neu');
    // Den Sichern-Dialog des Systems im Hauptprozess ersetzen
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog;
    }, target);
    const at = await pageSpace(page);
    await page.getByTestId('tool-square').click();
    await drag(page, at(80, 600), at(200, 680));
    await menuClick(app, 'file.saveAs');
    await expect(page.getByTestId('tab')).toContainText('neu.pdf');
    await expect(page.getByTestId('tab-dirty')).toHaveCount(0);
    expect(readFileSync(file).equals(original)).toBe(true);
    expect(readFileSync(`${target}.pdf`).toString('latin1')).toMatch(/\/Subtype\s*\/Square/);
    await handle.close();
  });

  test('Drucken mit ungespeicherten Kommentaren ändert die Datei nicht', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, file, printDir } = handle;
    const original = readFileSync(file);
    const at = await pageSpace(page);
    await page.getByTestId('tool-square').click();
    await drag(page, at(80, 600), at(200, 680));
    await page.getByTestId('print-button').click();
    await expect.poll(() => (existsSync(printDir) ? readdirSync(printDir).length : 0), { timeout: 60_000 }).toBe(1);
    await expect(page.getByTestId('print-progress')).toHaveCount(0);
    await expect(page.getByTestId('tab-dirty')).toHaveCount(1);
    expect(readFileSync(file).equals(original)).toBe(true);
    await handle.close();
  });

  test('Name für Kommentare in den Einstellungen', async () => {
    const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
    const { page, app } = handle;
    await menuClick(app, 'app.settings');
    await expect(page.getByTestId('settings-dialog')).toBeVisible();
    await page.getByTestId('settings-author').fill('Testperson Zwei');
    await page.getByTestId('settings-save').click();
    const at = await pageSpace(page);
    await page.getByTestId('tool-note').click();
    await page.mouse.click(at(400, 600).x, at(400, 600).y);
    await expect(cards(page).first()).toContainText('Testperson Zwei');
    await handle.close();
  });
});

test.describe('Farbauswahl beim Kommentieren', () => {
  test('eigene Favoriten (Markerfarben) und große Auswahl', async () => {
    const handle = await launchApp([fixture('text.pdf')]);
    const { page, app } = handle;
    await waitForDocument(page, TEXT_PDF.pages);
    await menuClick(app, 'view.toggleCommentTools');
    await page.getByTestId('tool-ink').click();
    // Markerfarben als Favoriten, nicht die Textfarben
    await expect(page.getByTestId('color-yellow')).toHaveCount(1);
    await expect(page.getByTestId('color-gray')).toHaveCount(0);
    await page.getByTestId('color-more').click();
    const panel = page.getByTestId('color-panel');
    await expect(panel.getByTestId('color-palette')).toHaveCount(96);
    await panel.getByTestId('color-palette').nth(12 * 3 + 6).click();
    await panel.getByTestId('color-add').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('color-fav-7')).toHaveAttribute('aria-checked', 'true');
    await handle.close();
  });
});

test('Live-Text: Text im Scan auswählen und markieren, ohne die Datei zu ändern', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(userData);
  const file = path.join(userData, 'kopie-scan.pdf');
  copyFileSync(fixture('scan.pdf'), file);
  const before = readFileSync(file);
  const { page, close } = await launchApp([file], { userData });
  await waitForDocument(page, 1);
  await page.getByTestId('sidebar-comments').click();

  // Die Seite ist nur ein Bild; der erkannte Text erscheint im Hintergrund als eigene Textebene
  const word = page.locator('[data-page-number="1"] .textLayer[data-live-text] span', { hasText: 'Testdokument' }).first();
  await expect(word).toBeAttached({ timeout: 60_000 });
  // Die Erkennung liefert die Lage jedes Zeichens; Markieren und Auswahl nutzen sie statt der Ersatzschrift
  const stops = (await word.getAttribute('data-stops'))?.split(',').map(Number) ?? [];
  expect(stops).toHaveLength('Testdokument'.length + 1);
  expect(stops[0]).toBeCloseTo(0, 3);
  expect(stops.at(-1)).toBeCloseTo(1, 3);

  // Normales Auswählen und Kopieren
  await selectText(page, 'Testdokument');
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain('Testdokument');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());

  // Auswahl als durchgehender Streifen je Zeile, nicht Wort für Wort
  const lines = page.locator('[data-page-number="1"] .textLayer[data-live-text] span');
  const firstLine = await word.boundingBox();
  const lastWord = await lines.last().boundingBox();
  if (!firstLine || !lastWord) throw new Error('Text ohne Größe');
  await drag(page, { x: firstLine.x + 1, y: firstLine.y + firstLine.height / 2 }, { x: lastWord.x + lastWord.width - 1, y: lastWord.y + lastWord.height / 2 });
  await expect.poll(() => page.locator('.liveSelection').count()).toBeGreaterThan(1);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await expect(page.locator('.liveSelection')).toHaveCount(0);
  // Die lange Auswahl hat die Seite mitgescrollt
  await page.getByTestId('viewer-container').evaluate((element) => {
    element.scrollTop = 0;
  });

  // Markieren: Hervorhebung genau über dem Wort
  await page.getByTestId('highlight-button').click();
  await expect(page.getByTestId('mark-toolbar')).toBeVisible();
  await selectText(page, 'Testdokument');
  await expect(cards(page)).toHaveCount(1);
  const mark = page.getByTestId('annotation-overlay-0').locator('polygon').first();
  await expect(mark).toBeAttached();
  const wordBox = await word.boundingBox();
  const markBox = await mark.boundingBox();
  if (!wordBox || !markBox) throw new Error('Wort oder Markierung ohne Größe');
  expect(Math.abs(markBox.y - wordBox.y)).toBeLessThan(wordBox.height / 2);
  expect(Math.abs(markBox.x - wordBox.x)).toBeLessThan(wordBox.height);
  // Live-Text ändert die Datei nicht; die Markierung ist bis zum Speichern nur im Speicher
  expect(readFileSync(file).equals(before)).toBe(true);
  await close();
});

test('Zoomen mit Markierungen: Überblendung ruht während des Zoomens und kommt danach zurück', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(userData);
  const file = path.join(userData, 'kopie-zoom.pdf');
  copyFileSync(fixture('text.pdf'), file);
  const { page, close } = await launchApp([file], { userData });
  await waitForDocument(page, TEXT_PDF.pages);
  await page.getByTestId('sidebar-comments').click();
  await page.getByTestId('highlight-button').click();
  await expect(page.getByTestId('mark-toolbar')).toBeVisible();
  await selectText(page, 'Testdokument für Blattwerk');
  await expect(cards(page)).toHaveCount(1);
  const mark = page.getByTestId('annotation-overlay-0').locator('[data-blend]').first();
  const blend = () => mark.evaluate((element) => getComputedStyle(element).mixBlendMode);
  await expect.poll(blend).toBe('multiply');
  // Trackpad: viele Ereignisse hintereinander
  const zooming = await page.getByTestId('viewer-container').evaluate(async (element) => {
    const box = element.getBoundingClientRect();
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      element.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -2, deltaMode: 0, clientX: box.left + 200, clientY: box.top + 200, bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 8));
      seen.push(getComputedStyle(element.querySelector('[data-blend]') as Element).mixBlendMode);
    }
    return seen;
  });
  expect(new Set(zooming)).toEqual(new Set(['normal']));
  await expect.poll(blend).toBe('multiply');
  await close();
});

test('Hervorheben ohne Text darunter malt wie ein Textmarker', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(userData);
  const file = path.join(userData, 'kopie-marker.pdf');
  copyFileSync(fixture('text.pdf'), file);
  const { page, app, close } = await launchApp([file], { userData });
  await waitForDocument(page, TEXT_PDF.pages);
  await page.getByTestId('sidebar-comments').click();
  await menuClick(app, 'view.fitPage');
  await page.getByTestId('highlight-button').click();
  await expect(page.getByTestId('mark-toolbar')).toBeVisible();
  // Unten auf der Seite steht kein Text
  const at = await pageSpace(page);
  await drag(page, at(100, 760), at(400, 770));
  await expect(cards(page)).toHaveCount(1);
  const stroke = page.getByTestId('annotation-overlay-0').locator('g[stroke-linecap="round"]').first();
  await expect(stroke).toHaveAttribute('opacity', '0.4');
  await expect(stroke).toHaveAttribute('stroke-width', '12');
  await close();
});

test('Markieren: eigener Modus, Markierung auswählen, Farbe ändern, kürzen und löschen', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(userData);
  const file = path.join(userData, 'kopie-markieren.pdf');
  copyFileSync(fixture('text.pdf'), file);
  const { page, app, close } = await launchApp([file], { userData });
  await waitForDocument(page, TEXT_PDF.pages);
  await page.getByTestId('sidebar-comments').click();

  // Ohne den Modus bleibt Auswählen ein normales Auswählen
  await selectText(page, 'Testdokument für Blattwerk');
  await page.waitForTimeout(200);
  await expect(cards(page)).toHaveCount(0);

  // Modus „Markieren“: die schon ausgewählte Stelle wird gleich hervorgehoben, jede weitere Auswahl ebenso
  await page.getByTestId('highlight-button').click();
  await expect(page.getByTestId('mark-toolbar')).toBeVisible();
  await expect(page.getByTestId('mark-highlight')).toHaveAttribute('aria-pressed', 'true');
  await expect(cards(page)).toHaveCount(1);
  await expect(page.getByTestId('annotation-selection')).toHaveCount(0);
  await page.getByTestId('mark-underline').click();
  await selectText(page, 'Die Umlaute');
  await expect(cards(page)).toHaveCount(2);

  // Klick auf die erste Markierung wählt sie aus: andere Farbe, Anfasser an den Enden
  const span = page.locator('[data-page-number="1"] .textLayer span', { hasText: 'Testdokument für Blattwerk' }).first();
  const box = await span.boundingBox();
  if (!box) throw new Error('Text fehlt');
  await page.mouse.click(box.x + 20, box.y + box.height / 2);
  const frame = page.getByTestId('annotation-selection');
  await expect(frame).toBeVisible();
  await expect(cards(page)).toHaveCount(2);
  await expect(page.getByTestId('mark-delete')).toBeEnabled();
  await page.getByTestId('mark-color-more').click();
  await page.getByTestId('mark-color-palette').nth(30).click();
  await page.keyboard.press('Escape');
  await expect(cards(page)).toHaveCount(2);
  await expect(frame).toBeVisible();

  // Ende nach links ziehen: Markierung wird kürzer
  const before = await frame.locator('rect').first().boundingBox();
  const end = await page.locator('[data-handle="markup-end"]').boundingBox();
  if (!before || !end) throw new Error('Anfasser fehlt');
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(frame).toBeVisible();
  await expect.poll(async () => (await frame.locator('rect').first().boundingBox())?.width ?? before.width).toBeLessThan(before.width * 0.7);
  await page.waitForTimeout(300);
  await expect(cards(page)).toHaveCount(2);

  // Löschen
  await page.getByTestId('mark-delete').click();
  await expect(cards(page)).toHaveCount(1);
  await expect(frame).toHaveCount(0);

  await page.getByTestId('mark-done').click();
  await expect(page.getByTestId('mark-toolbar')).toHaveCount(0);
  await save(page, app);
  const saved = readFileSync(file).toString('latin1');
  expect((saved.match(/\/Subtype\s*\/Highlight/g) ?? []).length).toBe(0);
  expect((saved.match(/\/Subtype\s*\/Underline/g) ?? []).length).toBe(1);
  await close();
});

test('Rechteck mit Füllfarbe und halber Deckkraft: Leiste, Speichern und Datei', async () => {
  const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
  const { page, app } = handle;
  const at = await pageSpace(page);
  await page.getByTestId('tool-square').click();
  // Füllfarbe und Deckkraft gelten für das nächste Rechteck
  await page.getByTestId('fill-more').click();
  await page.getByTestId('fill-palette').nth(12 * 4 + 2).click();
  await page.keyboard.press('Escape');
  await page.getByTestId('opacity-select').selectOption('0.5');
  await drag(page, at(80, 600), at(220, 690));
  const hit = page.locator('[data-annotation-hit]').first();
  await hit.click({ position: { x: 3, y: 10 } });
  await expect(page.getByTestId('opacity-select')).toHaveValue('0.5');
  await expect(page.getByTestId('fill-none')).toHaveAttribute('aria-pressed', 'false');
  // Am ausgewählten Rechteck: Deckkraft ändern
  await page.getByTestId('opacity-select').selectOption('0.75');
  await save(page, app);
  const { PDFDocument, PDFName, PDFArray, PDFNumber } = await import('@cantoo/pdf-lib');
  type Dict = { get: (name: unknown) => unknown };
  const doc = await PDFDocument.load(readFileSync(handle.file));
  const annots = doc.getPage(0).node.Annots();
  const square = annots
    ?.asArray()
    .map((ref) => doc.context.lookup(ref))
    .find((a) => (a as Partial<Dict>).get?.(PDFName.of('Subtype'))?.toString() === '/Square') as Dict | undefined;
  if (!square) throw new Error('Rechteck nicht gespeichert');
  const opacity = square.get(PDFName.of('CA'));
  const interior = square.get(PDFName.of('IC'));
  expect(opacity instanceof PDFNumber && opacity.asNumber()).toBeCloseTo(0.75, 2);
  expect(interior instanceof PDFArray && interior.size()).toBe(3);
  await handle.close();
});

test('eigener Stempel mit Datum und Name sowie ein Bild als Stempel', async () => {
  const handle = await openCopy(TEXT_PDF.file, TEXT_PDF.pages);
  const { page, app } = handle;
  const at = await pageSpace(page);
  await page.getByTestId('tool-stamp').click();
  await page.getByTestId('stamp-select').selectOption('custom');
  const dialog = page.getByTestId('custom-stamp-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('custom-stamp-ok')).toBeDisabled();
  await page.getByTestId('custom-stamp-text').fill('ERLEDIGT');
  await page.getByTestId('custom-stamp-color-red').click();
  await page.getByTestId('custom-stamp-ok').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('stamp-select')).toHaveValue('custom');
  await page.mouse.click(at(200, 300).x, at(200, 300).y);
  // Zwei Zeilen: Text und darunter Name · Datum
  const lines = page.getByTestId('annotation-overlay-0').locator('text');
  await expect(lines.first()).toHaveText('ERLEDIGT');
  await expect(lines.nth(1)).toContainText(String(new Date().getFullYear()));

  // Bild als Stempel: Datei wählen, dann an die Klickstelle setzen
  await app.evaluate(({ dialog: d }, file) => {
    d.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as typeof d.showOpenDialog;
  }, imageFixture('transparent.png'));
  await page.getByTestId('tool-stamp').click();
  await page.getByTestId('stamp-select').selectOption('image');
  await expect(page.getByTestId('signature-hint')).toBeVisible();
  await page.mouse.click(at(300, 500).x, at(300, 500).y);
  await expect(page.getByTestId('annotation-overlay-0').locator('image')).toHaveCount(1);

  await save(page, app);
  const { PDFDocument, PDFName } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.load(readFileSync(handle.file));
  const subtypes = (doc.getPage(0).node.Annots()?.asArray() ?? []).map((ref) => (doc.context.lookup(ref) as unknown as { get: (n: unknown) => unknown }).get(PDFName.of('Subtype'))?.toString());
  expect(subtypes.filter((s) => s === '/Stamp')).toHaveLength(2);
  await handle.close();
});

test('Kommentarliste filtern, sortieren und als Zusammenfassung sichern', async () => {
  const handle = await openCopy(COMMENTS_PDF.file, COMMENTS_PDF.pages);
  const { page, app } = handle;
  await expect(cards(page)).toHaveCount(COMMENTS_PDF.comments);
  // Nur angenommene: der Kommentar mit Prüfstatus
  await page.getByTestId('comments-filter').selectOption('status:Accepted');
  await expect(cards(page)).toHaveCount(1);
  await expect(page.getByTestId('comments-panel')).toContainText(`1 von ${COMMENTS_PDF.comments} Kommentaren`);
  // Filter ohne Treffer
  await page.getByTestId('comments-filter').selectOption('kind:redact');
  await expect(cards(page)).toHaveCount(0);
  await expect(page.getByTestId('comments-panel')).toContainText('Kein Kommentar passt zum Filter.');
  await page.getByTestId('comments-filter').selectOption('all');
  await expect(cards(page)).toHaveCount(COMMENTS_PDF.comments);
  // Neueste zuerst: ohne Seitenüberschriften
  await page.getByTestId('comments-sort').selectOption('date');
  await expect(page.getByTestId('comments-panel').locator('h3')).toHaveCount(0);
  await page.getByTestId('comments-sort').selectOption('page');
  await expect(page.getByTestId('comments-panel').locator('h3')).toHaveCount(COMMENTS_PDF.pages);

  const target = path.join(path.dirname(handle.file), 'zusammenfassung.txt');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog;
  }, target);
  await page.getByTestId('comments-export').click();
  await expect.poll(() => existsSync(target)).toBe(true);
  const text = readFileSync(target, 'utf8');
  expect(text).toContain(`Kommentare in kopie-${COMMENTS_PDF.file}`);
  expect(text).toContain(COMMENTS_PDF.noteText);
  expect(text).toContain(COMMENTS_PDF.replyText);
  expect(text).toContain(COMMENTS_PDF.status);
  await handle.close();
});

// Zieht langsam von der ersten bis zur letzten Textzeile und liefert den größten Rückfall der Auswahl (Zeichen) und
// die Länge am Ende. dx: Abstand des Anfangs vom Beginn der ersten Zeile.
async function dragAcrossLines(page: Page, layer: string, dx: number) {
  const boxes = await page.locator(`[data-page-number="1"] ${layer} span`).evaluateAll((spans) => spans.map((span) => span.getBoundingClientRect()).filter((box) => box.width > 5).map(({ x, y, width, height }) => ({ x, y, width, height })));
  boxes.sort((a, b) => a.y - b.y);
  const first = boxes[0];
  const last = boxes.at(-1);
  if (!first || !last) throw new Error('Kein Text');
  const from = { x: first.x + dx, y: first.y + first.height / 2 };
  const to = { x: last.x + last.width / 2, y: last.y + last.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  let previous = 0;
  let setback = 0;
  for (let i = 1; i <= 100; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / 100, from.y + ((to.y - from.y) * i) / 100);
    const length = await page.evaluate(() => window.getSelection()?.toString().length ?? 0);
    setback = Math.max(setback, previous - length);
    previous = length;
  }
  await page.mouse.up();
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  return { setback, length: previous };
}

test('Text über mehrere Zeilen ziehen: Die Auswahl springt nicht, auch mit Fußzeile und im Scan', async () => {
  const text = await launchApp([fixture('text.pdf')]);
  await waitForDocument(text.page, TEXT_PDF.pages);
  await menuClick(text.app, 'view.fitPage');
  await expect(text.page.getByTestId('zoom-select')).toHaveValue('page-fit');
  // Die Fußzeile steht im PDF vorn; sie gehört ans Ende, sonst klappt die Auswahl unten nach oben um
  const lastSpan = text.page.locator('[data-page-number="1"] .textLayer span').last();
  await expect(lastSpan).toContainText('Seite 1');
  const onText = await dragAcrossLines(text.page, '.textLayer', 2);
  expect(onText.setback).toBeLessThan(20);
  expect(onText.length).toBeGreaterThan(400);
  await text.close();

  const scan = await launchApp([fixture('scan.pdf')]);
  await waitForDocument(scan.page, 1);
  await menuClick(scan.app, 'view.fitPage');
  await expect(scan.page.locator('.textLayer[data-live-text] span').first()).toBeAttached({ timeout: 60_000 });
  const inScan = await dragAcrossLines(scan.page, '.textLayer[data-live-text]', 2);
  expect(inScan.setback).toBeLessThan(20);
  expect(inScan.length).toBeGreaterThan(300);
  // Anfang in der Lücke links neben dem Text
  const fromGap = await dragAcrossLines(scan.page, '.textLayer[data-live-text]', -15);
  expect(fromGap.length).toBeGreaterThan(300);
  await scan.close();
});

// Wählt mit der Maus genau text innerhalb eines Textstücks aus, so wie die Textebene die Buchstaben zeigt
async function dragOverText(page: Page, text: string) {
  const box = await page.locator('[data-page-number="1"] .textLayer span', { hasText: text }).first().evaluate((span, target) => {
    const node = span.firstChild as Text;
    const start = node.data.indexOf(target);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + target.length);
    const rect = range.getBoundingClientRect();
    return { left: rect.left, right: rect.right, y: rect.top + rect.height / 2 };
  }, text);
  await drag(page, { x: box.left + 1, y: box.y }, { x: box.right - 1, y: box.y });
}

// Waagrechte Ausdehnung der ersten Hervorhebung einer gespeicherten Datei (PDF-Punkte)
async function highlightSpan(file: string): Promise<[number, number]> {
  const { PDFDocument, PDFName, PDFArray, PDFDict } = await import('@cantoo/pdf-lib');
  const saved = await PDFDocument.load(readFileSync(file));
  const highlight = saved.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).lookup(0, PDFDict);
  const xs = highlight
    .lookup(PDFName.of('QuadPoints'), PDFArray)
    .asArray()
    .map((value) => Number(value.toString()))
    .filter((_, index) => index % 2 === 0);
  return [Math.min(...xs), Math.max(...xs)];
}

const EMBEDDED_FONT = '/System/Library/Fonts/Supplemental/Verdana.ttf';

test('Markieren deckt ganze Buchstaben ab, auch in eingebetteten Schriften', async () => {
  test.skip(!existsSync(EMBEDDED_FONT), 'braucht die Schrift Verdana (macOS)');
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  const fontkit = (await import('@cantoo/fontkit')).default;
  const dir = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'schriften.pdf');
  // Eingebettete Schrift mit anderen Buchstabenbreiten als die Ersatzschrift der Textebene
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(readFileSync(EMBEDDED_FONT), { subset: true });
  const pdfPage = doc.addPage([595.28, 841.89]);
  const line = 'Das ist richtig. Der Fachkraeftemangel werde in Jahren groesser';
  pdfPage.drawText(line, { x: 30, y: 700, size: 14, font });
  writeFileSync(file, await doc.save());

  const { page, app, close } = await launchApp([file], { userData: dir });
  await waitForDocument(page, 1);
  await page.getByTestId('sidebar-comments').click();
  await page.getByTestId('highlight-button').click();
  await expect(page.getByTestId('mark-toolbar')).toBeVisible();
  // Beim Ziehen bleibt der Textzeiger, auch über der Abdeckung, die pdf.js dann über die Seite legt
  const cursor = await page.locator('[data-page-number="1"] .textLayer').first().evaluate((layer) => {
    layer.classList.add('selecting');
    const value = getComputedStyle(layer.querySelector('.endOfContent') as Element).cursor;
    layer.classList.remove('selecting');
    return value;
  });
  expect(cursor).toBe('text');
  // Ein Wort weit hinten im Textstück: Dort hat sich die Abweichung der Ersatzschrift aufsummiert
  await dragOverText(page, 'Jahren');
  await expect(cards(page)).toHaveCount(1);
  await save(page, app);
  const [start, end] = await highlightSpan(file);
  const before = line.slice(0, line.indexOf('Jahren'));
  expect(Math.abs(start - (30 + font.widthOfTextAtSize(before, 14)))).toBeLessThan(1);
  expect(Math.abs(end - (30 + font.widthOfTextAtSize(before + 'Jahren', 14)))).toBeLessThan(1);

  await close();
});

test('Zweimal über dieselbe Stelle markieren ergibt eine Markierung, gespeichert ohne Kommentarfenster', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'doppelt.pdf');
  copyFileSync(fixture('text.pdf'), file);
  const { page, app, close } = await launchApp([file], { userData: dir });
  await waitForDocument(page, TEXT_PDF.pages);
  await page.getByTestId('sidebar-comments').click();
  await page.getByTestId('highlight-button').click();
  await expect(page.getByTestId('mark-toolbar')).toBeVisible();
  // Die App hebt die Auswahl auf, sobald die Markierung angelegt ist: erst dann weiter (langsame Rechner in CI)
  const marked = () => expect.poll(() => page.evaluate(() => window.getSelection()?.isCollapsed ?? true)).toBe(true);
  // Beide Male in derselben Zeile des Fließtexts („Testdokument“ steht auch in der Überschrift)
  await dragOverText(page, 'Testdokument für');
  await marked();
  await expect(cards(page)).toHaveCount(1);
  // Teilweise über die erste: verschmilzt statt einer zweiten, dunkleren Lage
  await dragOverText(page, 'für Blattwerk');
  await marked();
  await expect(cards(page)).toHaveCount(1);
  // Ein Schritt für Rückgängig: die erste Markierung ist wieder da, Wiederholen verschmilzt erneut
  await menuClick(app, 'edit.undo');
  await expect(cards(page)).toHaveCount(1);
  await menuClick(app, 'edit.redo');
  await expect(cards(page)).toHaveCount(1);
  await save(page, app);
  await close();

  const { PDFDocument, PDFName, PDFArray, PDFDict, PDFNumber } = await import('@cantoo/pdf-lib');
  const saved = await PDFDocument.load(readFileSync(file));
  const annots = saved.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
  const highlights = Array.from({ length: annots.size() }, (_, index) => annots.lookup(index, PDFDict)).filter(
    (annot) => annot.get(PDFName.of('Subtype'))?.toString() === '/Highlight',
  );
  expect(highlights).toHaveLength(1);
  // Nur Farbe auf dem Text: drucken (4) und keine Reaktion auf Klicks (64), also kein Kommentarfenster in anderen Programmen
  expect(highlights[0]?.lookup(PDFName.of('F'), PDFNumber).asNumber()).toBe(4 | 64);
});
