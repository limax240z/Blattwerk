// Seitennamen aus dem PDF (/PageLabels, z. B. „i“, „ii“ im Vorwort, „A-1“ im Anhang). Wie in Acrobat zeigt die App den
// Namen und dahinter die laufende Nummer; eingegeben werden darf beides.

// null, wenn das PDF keine eigenen Namen hat oder sie nur die Seiten 1, 2, 3 … zählen
export function usefulLabels(labels: readonly string[] | null | undefined, pageCount: number): string[] | null {
  if (!labels || labels.length !== pageCount) return null;
  const trimmed = labels.map((label) => label.trim());
  return trimmed.every((label, index) => label === String(index + 1)) ? null : trimmed;
}

// Anzeigename einer Seite (1-basiert)
export function pageLabel(labels: readonly string[] | null, pageNumber: number): string {
  const label = labels?.[pageNumber - 1];
  return label ? label : String(pageNumber);
}

// Eingabe → Seite (1-basiert). Ein passender Seitenname gilt zuerst (wie Acrobat), sonst die laufende Nummer.
export function pageFromInput(input: string, labels: readonly string[] | null, pageCount: number): number | null {
  const text = input.trim();
  if (text === '') return null;
  if (labels) {
    const exact = labels.indexOf(text);
    if (exact >= 0) return exact + 1;
    const lower = text.toLowerCase();
    const loose = labels.findIndex((label) => label.toLowerCase() === lower);
    if (loose >= 0) return loose + 1;
  }
  if (!/^\d+$/.test(text)) return null;
  const page = Number.parseInt(text, 10);
  return page >= 1 && page <= pageCount ? page : null;
}
