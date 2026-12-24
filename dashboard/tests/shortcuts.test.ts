import { describe, expect, it } from 'vitest';
import { isTypingTarget, shortcutForKey } from '../src/shortcuts';

describe('keyboard shortcuts', () => {
  it('maps / f Esc 1-5', () => {
    expect(shortcutForKey({ key: '/' })).toEqual({ kind: 'focus-search' });
    expect(shortcutForKey({ key: 'f' })).toEqual({ kind: 'fit-graph' });
    expect(shortcutForKey({ key: 'Escape' })).toEqual({ kind: 'close-drawer' });
    expect(shortcutForKey({ key: '1' })).toEqual({ kind: 'panel', index: 0 });
    expect(shortcutForKey({ key: '4' })).toEqual({ kind: 'panel', index: 3 });
    expect(shortcutForKey({ key: '5' })).toEqual({ kind: 'panel', index: 4 });
    expect(shortcutForKey({ key: '6' })).toBeNull();
    expect(shortcutForKey({ key: 'x' })).toBeNull();
  });

  it('ignores shortcuts while typing in inputs, except Escape', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    expect(isTypingTarget(input)).toBe(true);
    expect(shortcutForKey({ key: '/', target: input })).toBeNull();
    expect(shortcutForKey({ key: '2', target: textarea })).toBeNull();
    expect(shortcutForKey({ key: 'Escape', target: input })).toEqual({ kind: 'close-drawer' });
  });

  it('ignores modified keys', () => {
    expect(shortcutForKey({ key: 'f', metaKey: true })).toBeNull();
    expect(shortcutForKey({ key: '1', ctrlKey: true })).toBeNull();
  });
});
