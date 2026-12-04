export type Title = { id: string; name: string; threshold: number; earned: boolean; earnedAt?: string };
export type Progress = { xp: number; equippedTitle: string | null; titles: Title[]; nextTitle: Title | null; recent: { xp: number; reason: string; createdAt: string }[]; discoveredCells: number };
export type Resource = { id: 'wood' | 'water' | 'rock'; quantity: number; carryMs: number; creditedMs: number };
export type Inventory = { resources: Resource[] };
export type CraftSummary = { id: string; title: string; material: string; visibility: string; createdAt: string; ownerName: string; version: { id: string; shapeHash: string } };

export function formatDate(value: string | undefined | null) {
  if (!value) return '';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toLocaleUpperCase()).join('') || 'FA';
}
