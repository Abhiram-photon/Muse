export type ShortcutAction =
  | { kind: 'focus-search' }
  | { kind: 'fit-graph' }
  | { kind: 'close-drawer' }
  | { kind: 'panel'; index: number }
  | null;

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = (el.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

export function shortcutForKey(
  e: { key: string; target?: EventTarget | null; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean },
): ShortcutAction {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === 'Escape') return { kind: 'close-drawer' };
  if (isTypingTarget(e.target ?? null)) return null;
  if (e.key === '/') return { kind: 'focus-search' };
  if (e.key === 'f' || e.key === 'F') return { kind: 'fit-graph' };
  if (['1', '2', '3', '4', '5'].includes(e.key)) return { kind: 'panel', index: Number(e.key) - 1 };
  return null;
}
