// Rechtsklick-Menü (Wunsch des Auftraggebers, 2026-12-17). Gezeigt wird das Menü des Systems (Hauptprozess, IPC
// app:context-menu); welche Punkte erscheinen, entscheidet der Renderer nach der Stelle des Klicks:
// Textfeld → Ausschneiden/Kopieren/Einfügen, Seiten-Miniatur → Seite drehen/löschen, Kommentar → Löschen,
// ausgewählter Text → Kopieren und Markieren, sonst Blättern, Zoom und Ansicht.
// Befehlspunkte übernehmen Text, Kürzel und Freigabe aus dem Menüaufbau der Menüleiste (buildMenuTemplate).
import type { MenuItemConstructorOptions } from 'electron';
import { buildMenuTemplate } from '../../../main/menu-template';
import { READ_MODE_COMMANDS, type CommandId } from '../../../shared/commands';
import type { ContextMenuItem } from '../../../shared/ipc';
import { api } from '../../api';
import { computeMenuState, isEditableTarget } from '../../app/hooks';
import { getRuntime } from '../../engine/runtime';
import { executeCommand } from '../../engine/session';
import { t } from '../../i18n';
import { useAnnotations } from '../../state/annotations-store';
import { getActiveTab, type TabState } from '../../state/documents-store';
import { useUi } from '../../state/ui-store';
import { cachedGeometry, markupAt, markupSelection } from '../annotations/AnnotationLayer';
import { deleteAnnotation } from '../annotations/controller';
import { deletePages, rotatePages } from '../pages/actions';

const SEPARATOR: ContextMenuItem = { type: 'separator' };

// Befehle der Menüleiste mit ihrem aktuellen Zustand
function commandItems(): Map<string, MenuItemConstructorOptions> {
  const template = buildMenuTemplate({
    platform: document.documentElement.dataset.platform === 'mac' ? 'darwin' : 'win32',
    state: computeMenuState(),
    windowCount: 1,
    recent: [],
    devTools: false,
    sendCommand: () => undefined,
    openFileDialog: () => undefined,
    openRecent: () => undefined,
    clearRecent: () => undefined,
    setDefaultApp: () => undefined,
    chooseUpdateFolder: () => undefined,
    mergeWindows: () => undefined,
    showAbout: () => undefined,
  });
  const byId = new Map<string, MenuItemConstructorOptions>();
  const walk = (items: MenuItemConstructorOptions[]) => {
    for (const item of items) {
      if (item.id) byId.set(item.id, item);
      if (Array.isArray(item.submenu)) walk(item.submenu);
    }
  };
  walk(template);
  return byId;
}

// Eigene Texte, wo der Menütext ohne sein Untermenü unklar wäre („Im Uhrzeigersinn“ unter „Ansicht drehen“)
const OWN_LABELS: Partial<Record<CommandId, string>> = { 'view.rotateClockwise': 'contextMenu.rotateView' };

function commands(ids: CommandId[]): ContextMenuItem[] {
  const known = commandItems();
  const readMode = useUi.getState().readMode;
  const items: ContextMenuItem[] = [];
  for (const id of ids) {
    const item = known.get(id);
    if (!item?.label || (readMode && !READ_MODE_COMMANDS.includes(id))) continue;
    const accelerator = typeof item.accelerator === 'string' ? item.accelerator : undefined;
    const own = OWN_LABELS[id];
    items.push({ id, label: own ? t(own) : item.label.replaceAll('&&', '&'), enabled: item.enabled !== false, ...(accelerator ? { accelerator } : {}) });
  }
  return items;
}

// Gruppen mit Trennlinien dazwischen, leere Gruppen fallen weg
function grouped(groups: ContextMenuItem[][]): ContextMenuItem[] {
  return groups.filter((group) => group.length > 0).flatMap((group, index) => (index === 0 ? group : [SEPARATOR, ...group]));
}

const VIEW_COMMANDS: CommandId[][] = [
  ['nav.previousPage', 'nav.nextPage'],
  ['view.zoomIn', 'view.zoomOut', 'view.fitWidth', 'view.fitPage'],
  ['view.rotateClockwise'],
  ['tools.highlight', 'view.toggleCommentTools', 'view.readMode'],
  ['file.print'],
];

const MARKS = ['highlight', 'underline', 'strikeout'] as const;

function selectionIn(container: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.toString().trim() === '') return false;
  const node = selection.getRangeAt(0).commonAncestorContainer;
  return container.contains(node);
}

async function documentMenu(tab: TabState, container: HTMLElement, event: MouseEvent): Promise<void> {
  const target = event.target as Element;
  const ui = useUi.getState();
  const editable = tab.canAnnotate && !ui.readMode && tab.mode === 'view';
  const hitId = target.closest('[data-annotation-hit]')?.getAttribute('data-annotation-hit') ?? (editable ? markupAt(tab.id, container, event.clientX, event.clientY) : null);
  const annotationId = editable ? hitId : null;
  const hasSelection = selectionIn(container);
  if (annotationId) useAnnotations.getState().select(tab.id, annotationId);

  const items = grouped([
    annotationId ? [{ id: 'annotation.delete', label: t('contextMenu.deleteComment') }] : [],
    hasSelection ? [{ role: 'copy', label: t('contextMenu.copy') }] : [],
    hasSelection && editable ? MARKS.map((kind) => ({ id: `mark.${kind}`, label: t(`contextMenu.${kind}`) })) : [],
    ...VIEW_COMMANDS.map(commands),
  ]);
  const chosen = await api.contextMenu(items);
  if (!chosen) return;
  if (chosen === 'annotation.delete' && annotationId) deleteAnnotation(tab.id, annotationId);
  else if (chosen.startsWith('mark.')) markupSelection(tab.id, chosen.slice(5) as (typeof MARKS)[number], (page) => cachedGeometry(tab.id, page));
  else executeCommand(chosen as CommandId);
}

async function thumbnailMenu(tab: TabState, pageNumber: number): Promise<void> {
  const page = pageNumber - 1;
  const allowed = tab.canAssemble && !useUi.getState().readMode;
  const items = grouped([
    [
      { id: 'page.rotateClockwise', label: t('contextMenu.rotatePageClockwise'), enabled: allowed },
      { id: 'page.rotateCounterClockwise', label: t('contextMenu.rotatePageCounterClockwise'), enabled: allowed },
    ],
    [{ id: 'page.delete', label: t('contextMenu.deletePage'), enabled: allowed && tab.pageCount > 1 }],
    commands(['pages.organize']),
  ]);
  const chosen = await api.contextMenu(items);
  if (chosen === 'page.rotateClockwise') void rotatePages(tab, [page], 90);
  else if (chosen === 'page.rotateCounterClockwise') void rotatePages(tab, [page], 270);
  else if (chosen === 'page.delete') void deletePages(tab, [page]);
  else if (chosen) executeCommand(chosen as CommandId);
}

function editMenu(): void {
  void api.contextMenu([
    { role: 'cut', label: t('contextMenu.cut') },
    { role: 'copy', label: t('contextMenu.copy') },
    { role: 'paste', label: t('contextMenu.paste') },
    SEPARATOR,
    { role: 'selectAll', label: t('contextMenu.selectAll') },
  ]);
}

export function installContextMenu(): () => void {
  const onContextMenu = (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (isEditableTarget(target)) {
      event.preventDefault();
      editMenu();
      return;
    }
    if (!(target instanceof Element) || target.closest('dialog[open]')) return;
    const tab = getActiveTab();
    if (!tab || tab.status !== 'ready') return;
    const thumb = target.closest<HTMLElement>('[data-testid="thumbnail"]');
    if (thumb) {
      event.preventDefault();
      void thumbnailMenu(tab, Number(thumb.dataset.page));
      return;
    }
    const container = getRuntime(tab.id)?.container;
    if (container?.contains(target) && tab.mode === 'view') {
      event.preventDefault();
      void documentMenu(tab, container, event);
    }
  };
  window.addEventListener('contextmenu', onContextMenu);
  return () => window.removeEventListener('contextmenu', onContextMenu);
}
