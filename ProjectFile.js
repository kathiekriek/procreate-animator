// ============================================================
//  ProjectFile.js — Procreate Animator
//  Project save / load / auto-save system.
//  Zero dependencies. Works in browser and React Native
//  (swap the storage adapter for your platform).
// ============================================================

// ─────────────────────────────────────────
//  PROJECT FILE FORMAT  (.procanim)
//
//  On disk: a ZIP containing:
//    manifest.json   — metadata + version
//    state.json      — full app state (no binary)
//    assets/         — PNG frames (copied in on save)
//    thumbnails/     — 200px previews for quick display
//    audio/          — bound audio files
//
//  In memory: a plain JS object (see DEFAULT_PROJECT)
// ─────────────────────────────────────────

export const FORMAT_VERSION = '1.0.0';

export const DEFAULT_PROJECT = {
  meta: {
    id:          null,       // uuid — assigned on first save
    name:        'Untitled project',
    version:     FORMAT_VERSION,
    createdAt:   null,
    updatedAt:   null,
    appVersion:  '1.0.0',
    thumbnailRef: null,      // assetRef of first frame thumbnail
  },

  frames: [
    // { id, name, assetRef, width, height, order }
  ],

  rigs: {
    // frameId → { points: [{x, y}], pairs: [[idxA, idxB]] }
  },

  phonemeMap: {
    // frameId → phonemeKey  e.g. 'mouth_open' → 'Ah'
  },

  timeline: {
    duration: 0,
    fps:      24,
    segments: [
      // { id, frameId, start, duration, tweenIn, tweenOut }
    ],
    audioTracks: [
      // { id, assetRef, start, volume }
    ],
  },

  background: null,
  // { assetRef, type: 'static'|'video'|'color', value }

  layers: [
    // { id, name, type, assetRef, blendMode, opacity, parallax }
  ],

  renderSettings: {
    resolution: '1080p',
    fps:        24,
    format:     'mp4',
    bitrate:    24,
    includeAudio:   true,
    alphaChannel:   false,
    gpuAccelerated: true,
  },

  assets: {
    // assetRef → { mimeType, size, sha256, localUri, cloudUri }
    // Never store raw bytes here — only references
  },
};

// ─────────────────────────────────────────
//  STORAGE ADAPTERS
//  Swap these out per platform without
//  touching any other code.
// ─────────────────────────────────────────

// Browser / web (IndexedDB via localStorage fallback)
export const WebStorageAdapter = {
  async read(key) {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  },

  async write(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  },

  async remove(key) {
    localStorage.removeItem(key);
  },

  async listKeys(prefix) {
    return Object.keys(localStorage).filter(k => k.startsWith(prefix));
  },
};

// React Native (AsyncStorage drop-in)
export const AsyncStorageAdapter = {
  _store: null, // inject AsyncStorage from @react-native-async-storage/async-storage

  init(AsyncStorage) { this._store = AsyncStorage; },

  async read(key) {
    const raw = await this._store.getItem(key);
    return raw ? JSON.parse(raw) : null;
  },

  async write(key, value) {
    await this._store.setItem(key, JSON.stringify(value));
  },

  async remove(key) {
    await this._store.removeItem(key);
  },

  async listKeys(prefix) {
    const all = await this._store.getAllKeys();
    return all.filter(k => k.startsWith(prefix));
  },
};

// ─────────────────────────────────────────
//  PROJECT VALIDATOR
//  Separated for clarity and testability
// ─────────────────────────────────────────

export class ProjectValidator {
  static validate(project) {
    const errors = [];

    if (!project.meta?.id)        errors.push('missing meta.id');
    if (!project.meta?.name)      errors.push('missing meta.name');
    if (!Array.isArray(project.frames))   errors.push('frames must be an array');
    if (!Array.isArray(project.layers))   errors.push('layers must be an array');
    if (typeof project.rigs !== 'object') errors.push('rigs must be an object');

    project.frames?.forEach((f, i) => {
      if (!f.id)       errors.push(`frames[${i}] missing id`);
      if (!f.assetRef) errors.push(`frames[${i}] missing assetRef`);
    });

    return { ok: errors.length === 0, errors };
  }
}

// ─────────────────────────────────────────
//  PROJECT MANAGER
// ─────────────────────────────────────────

export class ProjectManager {
  constructor(options = {}) {
    this.storage           = options.storage           ?? WebStorageAdapter;
    this.onSaveStart       = options.onSaveStart       ?? null;
    this.onSaveEnd         = options.onSaveEnd         ?? null; // (project) => void
    this.onLoadEnd         = options.onLoadEnd         ?? null; // (project) => void
    this.onDirty           = options.onDirty           ?? null; // () => void — project changed
    this.onError           = options.onError           ?? console.error;
    this.onProgress        = options.onProgress        ?? null; // (progress: 0-1, message: string) => void

    this._current            = null;   // active project object
    this._isDirty            = false;  // unsaved changes?
    this._autoSaveTimer      = null;
    this._recoveryDebounceTimer = null;
    this._autoSaveMs         = options.autoSaveMs ?? 30_000; // 30 seconds
    this._recoveryDebounceMs = options.recoveryDebounceMs ?? 5_000; // 5 seconds
    this._saveInProgress     = false;
    this._recoveryKey        = 'procanim:recovery';
    this._projectsKey        = 'procanim:projects';
  }

  // ── Create a new blank project ─────────
  newProject(name = 'Untitled project') {
    const now = new Date().toISOString();
    this._current = this._deepClone(DEFAULT_PROJECT);
    this._current.meta.id        = this._generateUUID();
    this._current.meta.name      = name;
    this._current.meta.createdAt = now;
    this._current.meta.updatedAt = now;
    this._isDirty = false;
    this._startAutoSave();
    this.onLoadEnd?.(this._current);
    return this._current;
  }

  // ── Mark project as changed ────────────
  // Call this from UndoStack's onUpdate callback
  markDirty() {
    this._isDirty = true;
    this.onDirty?.();
    this._debounceRecoveryWrite(); // debounced — doesn't write on every keystroke
  }

  // ── Manual save ────────────────────────
  async save(project = this._current, onProgress = null) {
    if (!project) throw new Error('No project to save');
    if (this._saveInProgress) return;

    this._saveInProgress = true;
    const progressCallback = onProgress ?? this.onProgress;

    try {
      progressCallback?.(0.1, 'validating project...');
      project.meta.updatedAt = new Date().toISOString();
      const key = this._projectKey(project.meta.id);

      // Validate before writing — never corrupt the saved file
      const validated = ProjectValidator.validate(project);
      if (!validated.ok) throw new Error('Validation failed: ' + validated.errors.join(', '));

      progressCallback?.(0.4, 'writing to storage...');
      await this.storage.write(key, project);

      progressCallback?.(0.7, 'updating project index...');
      await this._updateProjectIndex(project);

      progressCallback?.(0.9, 'clearing recovery...');
      await this._clearRecovery();

      this._isDirty = false;
      progressCallback?.(1, 'done');
      this.onSaveEnd?.(project);
      return { ok: true, project };
    } catch (err) {
      this.onError('Save failed:', err);
      return { ok: false, error: err.message };
    } finally {
      this._saveInProgress = false;
    }
  }

  // ── Load a project by id ───────────────
  async load(projectId) {
    try {
      const key     = this._projectKey(projectId);
      const project = await this.storage.read(key);
      if (!project) throw new Error(`Project "${projectId}" not found`);

      const migrated = this._migrate(project);
      this._current  = migrated;
      this._isDirty  = false;
      this._startAutoSave();
      this.onLoadEnd?.(migrated);
      return { ok: true, project: migrated };
    } catch (err) {
      this.onError('Load failed:', err);
      return { ok: false, error: err.message };
    }
  }

  // ── Delete a project ───────────────────
  async delete(projectId) {
    try {
      const key = this._projectKey(projectId);
      await this.storage.remove(key);
      await this._removeFromProjectIndex(projectId);
      if (this._current?.meta.id === projectId) {
        this._current = null;
        this._stopAutoSave();
      }
      return { ok: true };
    } catch (err) {
      this.onError('Delete failed:', err);
      return { ok: false, error: err.message };
    }
  }

  // ── List all saved projects ────────────
  async list() {
    try {
      const index = await this.storage.read(this._projectsKey) ?? [];
      return { ok: true, projects: index };
    } catch (err) {
      this.onError('List failed:', err);
      return { ok: false, projects: [] };
    }
  }

  // ── Duplicate a project ────────────────
  async duplicate(projectId, newName) {
    const { ok, project, error } = await this.load(projectId);
    if (!ok) return { ok: false, error };

    const copy        = this._deepClone(project);
    copy.meta.id      = this._generateUUID();
    copy.meta.name    = newName ?? project.meta.name + ' (copy)';
    copy.meta.createdAt = new Date().toISOString();
    copy.meta.updatedAt = new Date().toISOString();

    this._current = copy;
    return await this.save(copy);
  }

  // ── Crash recovery ────────────────────
  // Call on app launch — if a recovery snapshot
  // exists, the last session crashed mid-edit.
  async checkRecovery() {
    try {
      const snap = await this.storage.read(this._recoveryKey);
      if (!snap) return { hasRecovery: false };
      return {
        hasRecovery: true,
        projectName: snap.meta?.name ?? 'Unknown project',
        savedAt:     snap._recovery?.savedAt ?? snap.meta?.updatedAt,
        recover:     () => this._restoreRecovery(snap),
        discard:     () => this._clearRecovery(),
      };
    } catch {
      return { hasRecovery: false };
    }
  }

  // ── Export project as JSON string ──────
  // For sharing or cloud backup
  exportJSON(project = this._current) {
    if (!project) throw new Error('No project loaded');
    return JSON.stringify(project, null, 2);
  }

  // ── Import from JSON string ────────────
  async importJSON(jsonString) {
    try {
      const parsed  = JSON.parse(jsonString);
      const migrated = this._migrate(parsed);
      const validated = ProjectValidator.validate(migrated);
      if (!validated.ok) throw new Error('Invalid project: ' + validated.errors.join(', '));

      // Give it a new id so it doesn't overwrite the original
      migrated.meta.id = this._generateUUID();
      migrated.meta.name = migrated.meta.name + ' (imported)';
      this._current = migrated;
      await this.save(migrated);
      return { ok: true, project: migrated };
    } catch (err) {
      this.onError('Import failed:', err);
      return { ok: false, error: err.message };
    }
  }

  // ── Get storage info (browser only) ────
  // Returns { usedMB, quotaMB, percentUsed }
  async getStorageInfo() {
    try {
      if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
        const { usage, quota } = await navigator.storage.estimate();
        return {
          usedMB: usage / 1024 / 1024,
          quotaMB: quota / 1024 / 1024,
          percentUsed: (usage / quota) * 100,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  // ── Getters ────────────────────────────
  get current()   { return this._current; }
  get isDirty()   { return this._isDirty; }
  get hasProject(){ return this._current !== null; }

  // ─────────────────────────────────────
  //  PRIVATE
  // ─────────────────────────────────────

  _projectKey(id)  { return `procanim:project:${id}`; }

  _startAutoSave() {
    this._stopAutoSave();
    this._autoSaveTimer = setInterval(async () => {
      // Guard against null or in-progress saves
      if (this._isDirty && this._current && !this._saveInProgress) {
        await this.save(this._current);
      }
    }, this._autoSaveMs);
  }

  _stopAutoSave() {
    if (this._autoSaveTimer) {
      clearInterval(this._autoSaveTimer);
      this._autoSaveTimer = null;
    }
  }

  // ── Debounced recovery writes ──────────
  // Prevents hammering storage on every keystroke
  _debounceRecoveryWrite() {
    this._stopRecoveryDebounce();
    this._recoveryDebounceTimer = setTimeout(async () => {
      if (this._isDirty && this._current) {
        await this._writeRecovery();
      }
    }, this._recoveryDebounceMs);
  }

  _stopRecoveryDebounce() {
    if (this._recoveryDebounceTimer) {
      clearTimeout(this._recoveryDebounceTimer);
      this._recoveryDebounceTimer = null;
    }
  }

  async _writeRecovery() {
    if (!this._current) return;
    try {
      const snap = {
        ...this._current,
        meta: { ...this._current.meta, updatedAt: new Date().toISOString() },
        _recovery: {
          savedAt: new Date().toISOString(),
          appVersion: this._current.meta.appVersion,
        },
      };
      await this.storage.write(this._recoveryKey, snap);
    } catch { /* non-fatal */ }
  }

  async _clearRecovery() {
    try { await this.storage.remove(this._recoveryKey); } catch { /* non-fatal */ }
  }

  async _restoreRecovery(snap) {
    this._current = snap;
    this._isDirty = true;
    this._startAutoSave();
    this.onLoadEnd?.(snap);
    return snap;
  }

  async _updateProjectIndex(project) {
    const index = await this.storage.read(this._projectsKey) ?? [];
    const entry = {
      id:           project.meta.id,
      name:         project.meta.name,
      createdAt:    project.meta.createdAt,
      updatedAt:    project.meta.updatedAt,
      thumbnailRef: project.meta.thumbnailRef,
      frameCount:   project.frames.length,
      duration:     project.timeline.duration,
    };
    const existing = index.findIndex(p => p.id === project.meta.id);
    if (existing >= 0) index[existing] = entry;
    else index.unshift(entry);
    await this.storage.write(this._projectsKey, index);
  }

  async _removeFromProjectIndex(projectId) {
    const index = await this.storage.read(this._projectsKey) ?? [];
    const filtered = index.filter(p => p.id !== projectId);
    await this.storage.write(this._projectsKey, filtered);
  }

  // ── Schema migration ───────────────────
  // Add a new case here every time the format changes.
  // Never mutate old saves — always return a new object.
  _migrate(project) {
    let p = this._deepClone(project);

    // v0 → v1.0.0: add layers array if missing
    if (!p.layers)          p.layers = [];
    // v0 → v1.0.0: add renderSettings if missing
    if (!p.renderSettings)  p.renderSettings = { ...DEFAULT_PROJECT.renderSettings };
    // v0 → v1.0.0: add assets map if missing
    if (!p.assets)          p.assets = {};

    p.meta.version = FORMAT_VERSION;
    return p;
  }

  // ── Deep clone with fallback ───────────
  // Uses structuredClone if available, falls back to JSON parse/stringify
  _deepClone(obj) {
    try {
      // Node.js 17+, modern browsers
      if (typeof structuredClone !== 'undefined') {
        return structuredClone(obj);
      }
    } catch {
      // fallthrough to JSON method
    }
    // Fallback for older environments
    return JSON.parse(JSON.stringify(obj));
  }

  // ── UUID generation ────────────────────
  // Tries crypto.randomUUID first (secure), falls back to v4-like UUID
  _generateUUID() {
    // Modern browser/Node.js with crypto support
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      try {
        return crypto.randomUUID();
      } catch {
        // fallthrough to v4 implementation
      }
    }

    // Fallback: v4-like UUID (not cryptographically secure, but works everywhere)
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }
}

// ─────────────────────────────────────────
//  WIRING: CONNECT TO UNDOSTACK
//
//  Every time the user performs an action,
//  call projectManager.markDirty() so the
//  auto-save and recovery snapshot stay fresh.
// ─────────────────────────────────────────
//
//  const history = new UndoStack({
//    onUpdate: (snap) => {
//      updateHistoryPanel(snap);
//      projectManager.markDirty();   // ← this line
//    },
//  });
//
// ─────────────────────────────────────────
//  USAGE EXAMPLE
// ─────────────────────────────────────────
//
//  import { ProjectManager, WebStorageAdapter } from './ProjectFile.js';
//
//  const projectManager = new ProjectManager({
//    storage:                WebStorageAdapter,
//    autoSaveMs:             30_000,
//    recoveryDebounceMs:     5_000,
//    onSaveStart:            () => showSavingIndicator(),
//    onSaveEnd:              () => hideSavingIndicator(),
//    onProgress:             (progress, msg) => updateProgressBar(progress, msg),
//    onDirty:                () => showUnsavedDot(),
//    onError:                (msg, err) => showErrorToast(msg),
//  });
//
//  // App launch — check for crash recovery
//  const recovery = await projectManager.checkRecovery();
//  if (recovery.hasRecovery) {
//    const choice = await showRecoveryDialog(recovery.projectName, recovery.savedAt);
//    if (choice === 'recover') await recovery.recover();
//    else                      await recovery.discard();
//  }
//
//  // Check storage quota
//  const storageInfo = await projectManager.getStorageInfo();
//  if (storageInfo && storageInfo.percentUsed > 90) {
//    showWarning(`Storage usage at ${storageInfo.percentUsed.toFixed(1)}%`);
//  }
//
//  // New project
//  projectManager.newProject('My first animation');
//
//  // Load existing
//  await projectManager.load('some-uuid');
//
//  // Manual save with progress callback
//  await projectManager.save(null, (progress, msg) => {
//    console.log(`${(progress * 100).toFixed(0)}% — ${msg}`);
//  });
//
//  // Project browser screen
//  const { projects } = await projectManager.list();
