import type { Engine } from './engine';
import type { HugeHook } from '../huge/session';
import type { DiffMenu } from './store';

let current: Engine | null = null;

export const setEngine = (e: Engine | null) => {
  current = e;
};
export const getEngine = () => current;

/** Runs an action against the live engine (no-op until it has mounted). */
export const act = (fn: (e: Engine) => unknown) => {
  if (current) fn(current);
};

/**
 * A large file left open when the tool was left (Next.js keeps the page, then makes the tool again): its session
 * takes the next engine as its host (lib/huge/session.ts leave), as the editor keeps its document.
 */
let hugeKeep: ((e: Engine) => HugeHook | null) | null = null;
export const setHugeKeep = (f: typeof hugeKeep) => {
  hugeKeep = f;
};
export const takeHuge = (e: Engine) => hugeKeep?.(e) ?? null;

/** Compare's differences panel, while it is mounted: its part of the right-click menu for a right click at `el` (null: from the keyboard). */
let diffMenu: ((el: Element | null) => DiffMenu | null) | null = null;
export const setDiffMenu = (f: typeof diffMenu) => {
  diffMenu = f;
};
export const getDiffMenu = (el: Element | null) => diffMenu?.(el) ?? null;
