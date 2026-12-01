import browser from 'webextension-polyfill';
import { MAX_NOTE_REPOS, MAX_NOTES_PER_REPO } from '../diff/types';
import type { OpenJmlRepoConfig, ReviewNote } from '../diff/types';
import {
  DEFAULT_OPENJML_CONFIG,
  openJmlConfigKey,
  validateOpenJmlRepoConfig,
  validateReviewNote,
  validateReviewSessionState,
} from './storage-model';
import type { ReviewSessionState } from './storage-model';

export * from './storage-model';

export async function loadReviewSessionState(key: string): Promise<ReviewSessionState | null> {
  try {
    const raw = (await browser.storage.local.get(key))[key];
    return validateReviewSessionState(raw);
  } catch {
    return null;
  }
}

export async function saveReviewSessionState(key: string, state: ReviewSessionState): Promise<void> {
  try {
    const valid = validateReviewSessionState(state);
    if (!valid) return;
    await browser.storage.local.set({ [key]: { ...valid, updatedAt: Date.now() } });
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith('review-state:'));
    keys.sort((a, b) => Number((all[b] as { updatedAt?: number })?.updatedAt ?? 0) - Number((all[a] as { updatedAt?: number })?.updatedAt ?? 0));
    if (keys.length > MAX_NOTE_REPOS) await browser.storage.local.remove(keys.slice(MAX_NOTE_REPOS));
  } catch {
    /* ignore storage errors */
  }
}

export async function loadReviewNotes(key: string): Promise<ReviewNote[]> {
  try {
    const raw = (await browser.storage.local.get(key))[key] as { notes?: unknown } | undefined;
    if (!raw || !Array.isArray(raw.notes)) return [];
    return raw.notes.map(validateReviewNote).filter((n): n is ReviewNote => n !== null).slice(0, MAX_NOTES_PER_REPO);
  } catch {
    return [];
  }
}

export async function saveReviewNotes(key: string, notes: readonly ReviewNote[]): Promise<void> {
  try {
    const valid = notes.map(validateReviewNote).filter((n): n is ReviewNote => n !== null).slice(0, MAX_NOTES_PER_REPO);
    await browser.storage.local.set({ [key]: { notes: valid, updatedAt: Date.now() } });
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith('review-notes:'));
    keys.sort((a, b) => Number((all[b] as { updatedAt?: number })?.updatedAt ?? 0) - Number((all[a] as { updatedAt?: number })?.updatedAt ?? 0));
    if (keys.length > MAX_NOTE_REPOS) await browser.storage.local.remove(keys.slice(MAX_NOTE_REPOS));
  } catch {
    /* ignore storage errors */
  }
}

export async function clearReviewNotes(key: string): Promise<void> {
  try {
    await browser.storage.local.remove(key);
  } catch {
    /* ignore */
  }
}

export async function loadOpenJmlRepoConfig(repoRoot: string): Promise<OpenJmlRepoConfig> {
  try {
    const key = openJmlConfigKey(repoRoot);
    return validateOpenJmlRepoConfig((await browser.storage.local.get(key))[key]);
  } catch {
    return { ...DEFAULT_OPENJML_CONFIG };
  }
}

export async function saveOpenJmlRepoConfig(repoRoot: string, config: OpenJmlRepoConfig): Promise<void> {
  try {
    await browser.storage.local.set({ [openJmlConfigKey(repoRoot)]: validateOpenJmlRepoConfig(config) });
  } catch {
    /* ignore */
  }
}
