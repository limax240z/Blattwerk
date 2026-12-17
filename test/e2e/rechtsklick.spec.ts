// Rechtsklick-Menü, Seitennamen aus dem PDF und Scrollstelle nach dem Speichern (Version 0.38.0).
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fixture, TEXT_PDF } from '../fixtures/expectations';
import { launchApp, menuClick, removeTempDir, waitForDocument } from './app';

const tempDirs: string[] = [];
test.afterAll(() => tempDirs.forEach(removeTempDir));

function tempCopy(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'blattwerk-e2e-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  copyFileSync(fixture(name), file);
  return file;
}

// Das Menü des Systems lässt sich unsichtbar nicht anklicken: popup ersetzen, die Punkte merken und einen wählen.
async function answerMenu(app: ElectronApplication, choose: string | null): Promise<void> {
  await app.evaluate(({ Menu }, label) => {
    const store = globalThis as unknown as { shownMenus: string[][] };
    store.shownMenus = [];
    Menu.prototype.popup = function popup(this: Electron.Menu, options?: Electron.PopupOptions) {
      store.shownMenus.push(this.items.map((item) => (item.type === 'separator' ? '-' : `${item.label}${item.enabled ? '' : ' (aus)'}`)));
      const item = label ? this.items.find((candidate) => candidate.label === label) : undefined;
      (item?.click as (() => void) | undefined)?.();
      options?.callback?.();
    };
  }, choose);
}

const shownMenus = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { shownMenus: string[][] }).shownMenus);

async function selectText(page: Page, text: string): Promise<{ x: number; y: number }> {
  return page.locator('[data-page-number="1"] .textLayer span', { hasText: text }).first().evaluate((span, target) => {
    const node = span.firstChild as Text;
    const start = node.data.indexOf(target);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + target.length);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, text);
}

test('Rechtsklick auf ausgewählten Text: Kopieren und Markieren, danach Kommentar löschen', async () => {
  const { app, page, close } = await launchApp([tempCopy('text.pdf')]);
  await waitForDocument(page, TEXT_PDF.pages);
  await answerMenu(app, 'Hervorheben');
  const at = await selectText(page, 'Testdokument');
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await expect(page.getByTestId('tab-dirty')).toHaveCount(1);
  const [menu] = await shownMenus(app);
  expect(menu?.slice(0, 5)).toEqual(['Kopieren', '-', 'Hervorheben', 'Unterstreichen', 'Durchstreichen']);
  expect(menu).toContain('Nächste Seite');
  await expect.poll(() => page.evaluate(() => window.getSelection()?.isCollapsed)).toBe(true);

  // Rechtsklick auf die neue Markierung bietet Löschen an
  await answerMenu(app, 'Kommentar löschen');
  await page.mouse.click(at.x, at.y, { button: 'right' });
  const [second] = await shownMenus(app);
  expect(second?.[0]).toBe('Kommentar löschen');
  // Gelöscht: an derselben Stelle gibt es nichts mehr zu löschen
  // Die Wahl kommt über IPC zurück; erst danach ist gelöscht. Deshalb jedes Mal neu klicken und nachsehen.
  await expect
    .poll(async () => {
      await answerMenu(app, null);
      await page.mouse.click(at.x, at.y, { button: 'right' });
      await page.waitForTimeout(100);
      return (await shownMenus(app))[0]?.[0];
    })
    .toBe('Vorherige Seite');
  await close();
});

test('Rechtsklick auf leere Seitenfläche und auf eine Miniatur', async () => {
  const { app, page, close } = await launchApp([tempCopy('text.pdf')]);
  await waitForDocument(page, TEXT_PDF.pages);
  await answerMenu(app, 'Nächste Seite');
  const box = await page.locator('[data-page-number="1"]').boundingBox();
  if (!box) throw new Error('Seite fehlt');
  await page.mouse.click(box.x + box.width / 2, box.y + 30, { button: 'right' });
  await expect(page.getByTestId('page-input')).toHaveValue('2');
  const [menu] = await shownMenus(app);
  expect(menu).toEqual(expect.arrayContaining(['Vorherige Seite', 'Nächste Seite', 'Vergrößern', 'Verkleinern', 'Ansicht drehen', 'Drucken …']));
  expect(menu).not.toContain('Kopieren');

  await answerMenu(app, 'Seite im Uhrzeigersinn drehen');
  await page.getByTestId('thumbnail').nth(2).click({ button: 'right' });
  await waitForDocument(page, TEXT_PDF.pages);
  await expect.poll(() => page.locator('[data-page-number="3"]').evaluate((el) => el.getBoundingClientRect().width > el.getBoundingClientRect().height)).toBe(true);
  const [thumbMenu] = await shownMenus(app);
  expect(thumbMenu).toEqual(['Seite im Uhrzeigersinn drehen', 'Seite gegen den Uhrzeigersinn drehen', '-', 'Seite löschen', '-', 'Seiten organisieren']);
  await close();
});

test('Rechtsklick in ein Textfeld: Ausschneiden, Kopieren, Einsetzen', async () => {
  const { app, page, close } = await launchApp([tempCopy('text.pdf')]);
  await waitForDocument(page, TEXT_PDF.pages);
  await answerMenu(app, null);
  await page.getByTestId('page-input').click({ button: 'right' });
  await expect.poll(async () => (await shownMenus(app))[0]).toEqual(['Ausschneiden', 'Kopieren', 'Einsetzen', '-', 'Alles auswählen']);
  await close();
});

test('Seitennamen aus dem PDF: Anzeige, Eingabe und Miniaturen', async () => {
  const { PDFDocument, PDFName } = await import('@cantoo/pdf-lib');
  const file = tempCopy('text.pdf');
  const doc = await PDFDocument.load(readFileSync(file));
  // Vorwort i, ii; danach 1, 2, …
  doc.catalog.set(
    PDFName.of('PageLabels'),
    doc.context.obj({ Nums: [0, { S: PDFName.of('r') }, 2, { S: PDFName.of('D') }] }),
  );
  writeFileSync(file, await doc.save());

  const { page, close } = await launchApp([file]);
  await waitForDocument(page, TEXT_PDF.pages);
  await expect(page.getByTestId('page-input')).toHaveValue('i');
  await expect(page.getByTestId('page-count')).toHaveText(`(1 von ${TEXT_PDF.pages})`);
  await expect(page.getByTestId('thumbnail').nth(1)).toContainText('ii');
  await expect(page.getByTestId('thumbnail').nth(2)).toContainText('1');

  // Seitenname „1“ ist die dritte Seite
  await page.getByTestId('page-input').fill('1');
  await page.getByTestId('page-input').press('Enter');
  await expect(page.getByTestId('page-count')).toHaveText(`(3 von ${TEXT_PDF.pages})`);
  await expect(page.getByTestId('page-input')).toHaveValue('1');
  await page.getByTestId('page-input').fill('ii');
  await page.getByTestId('page-input').press('Enter');
  await expect(page.getByTestId('page-count')).toHaveText(`(2 von ${TEXT_PDF.pages})`);
  await close();
});

test('Ohne eigene Seitennamen bleibt die Anzeige „von 12“', async () => {
  const { page, close } = await launchApp([fixture('text.pdf')]);
  await waitForDocument(page, TEXT_PDF.pages);
  await expect(page.getByTestId('page-input')).toHaveValue('1');
  await expect(page.getByTestId('page-count')).toHaveText(`von ${TEXT_PDF.pages}`);
  await close();
});

test('Nach dem Speichern bleibt die Ansicht an derselben Stelle', async () => {
  const { app, page, close } = await launchApp([tempCopy('text.pdf')]);
  await waitForDocument(page, TEXT_PDF.pages);
  const container = page.locator('[data-testid="active-pane"] [data-testid="viewer-container"]');
  // Mitten in Seite 3 scrollen, etwas markieren (sonst gibt es nichts zu speichern), speichern
  await container.evaluate((el) => {
    const third = el.querySelector<HTMLElement>('[data-page-number="3"]');
    if (third) el.scrollTop = third.offsetTop + 120;
  });
  const before = await container.evaluate((el) => el.scrollTop);
  await answerMenu(app, 'Hervorheben');
  // Die Textebene von Seite 3 entsteht erst nach dem Scrollen
  const line = page.locator('[data-page-number="3"] .textLayer span').nth(2);
  await expect(line).toBeVisible();
  const at = await line.evaluate((span) => {
    const range = document.createRange();
    range.selectNodeContents(span);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await expect(page.getByTestId('tab-dirty')).toHaveCount(1);
  await menuClick(app, 'file.save');
  await expect(page.getByTestId('tab-dirty')).toHaveCount(0);
  await waitForDocument(page, TEXT_PDF.pages);
  await expect.poll(() => container.evaluate((el) => el.scrollTop)).toBeGreaterThan(before - 5);
  expect(Math.abs((await container.evaluate((el) => el.scrollTop)) - before)).toBeLessThan(5);
  await close();
});
