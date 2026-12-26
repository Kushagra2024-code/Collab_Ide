import * as Y from 'yjs';
import logger from './logger.js';

const PERSIST_DEBOUNCE_MS = 600;
const MAX_UPDATE_BYTES = 1_000_000;
const DEFAULT_IDLE_EVICT_MS = Number(process.env.YJS_IDLE_EVICT_MS) || 10 * 60 * 1000;

function toUint8Array(rawUpdate) {
  if (rawUpdate instanceof Uint8Array) return rawUpdate;
  if (Buffer.isBuffer(rawUpdate)) return new Uint8Array(rawUpdate);
  if (ArrayBuffer.isView(rawUpdate)) {
    return new Uint8Array(rawUpdate.buffer, rawUpdate.byteOffset, rawUpdate.byteLength);
  }
  if (rawUpdate instanceof ArrayBuffer) return new Uint8Array(rawUpdate);
  return null;
}

export function createYjsManager({ getFileById, persistFileContent }) {
  /** @type {Map<string, { doc: Y.Doc, timer: NodeJS.Timeout | null, lastAccess: number }>} */
  const docs = new Map();

  async function ensureEntry(fileId) {
    const existing = docs.get(fileId);
    if (existing) {
      existing.lastAccess = Date.now();
      return existing;
    }

    const file = await getFileById(fileId);
    if (!file || file.type === 'folder') return null;

    const doc = new Y.Doc();
    const yText = doc.getText('monaco');
    if (file.content) {
      yText.insert(0, file.content);
    }

    const entry = { doc, timer: null, lastAccess: Date.now() };
    docs.set(fileId, entry);
    return entry;
  }

  function schedulePersist(fileId, entry) {
    if (entry.timer) return;
    entry.timer = setTimeout(async () => {
      entry.timer = null;
      try {
        const content = entry.doc.getText('monaco').toString();
        await persistFileContent(fileId, content);
      } catch (err) {
        logger.error({ err, fileId }, 'Failed to persist debounced Yjs document update');
      }
    }, PERSIST_DEBOUNCE_MS);
  }

  async function getStateUpdate(fileId) {
    const entry = await ensureEntry(fileId);
    if (!entry) return null;
    return Buffer.from(Y.encodeStateAsUpdate(entry.doc));
  }

  async function applyClientUpdate(fileId, rawUpdate) {
    const entry = await ensureEntry(fileId);
    if (!entry) return null;

    const bytes = toUint8Array(rawUpdate);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_UPDATE_BYTES) {
      return null;
    }

    try {
      Y.applyUpdate(entry.doc, bytes, 'remote');
    } catch (err) {
      logger.warn({ err, fileId, byteLength: bytes.byteLength }, 'Rejected malformed Yjs binary update');
      return null;
    }

    entry.lastAccess = Date.now();
    schedulePersist(fileId, entry);
    return Buffer.from(bytes);
  }

  function applyReplicaUpdate(fileId, rawUpdate) {
    const entry = docs.get(fileId);
    if (!entry) return;
    const bytes = toUint8Array(rawUpdate);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_UPDATE_BYTES) return;
    try {
      Y.applyUpdate(entry.doc, bytes, 'replica');
      entry.lastAccess = Date.now();
    } catch (err) {
      logger.warn({ err, fileId }, 'Ignored malformed Yjs replica update');
    }
  }

  function syncFromContent(fileId, newContent) {
    const entry = docs.get(fileId);
    if (!entry) return null;
    entry.lastAccess = Date.now();

    const yText = entry.doc.getText('monaco');
    const current = yText.toString();
    if (current === newContent) return null;

    let capturedUpdate = null;
    const onUpdate = (update) => {
      capturedUpdate = Buffer.from(update);
    };
    entry.doc.once('update', onUpdate);
    entry.doc.transact(() => {
      if (yText.length > 0) yText.delete(0, yText.length);
      if (newContent) yText.insert(0, newContent);
    }, 'server-sync');
    entry.doc.off('update', onUpdate);
    return capturedUpdate;
  }

  function destroyDoc(fileId) {
    const entry = docs.get(fileId);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.doc.destroy();
    docs.delete(fileId);
  }

  async function evictIdleDocs({ isRoomEmpty, idleMs = DEFAULT_IDLE_EVICT_MS } = {}) {
    const now = Date.now();
    let evicted = 0;
    for (const [fileId, entry] of docs.entries()) {
      if (now - entry.lastAccess < idleMs) continue;
      if (typeof isRoomEmpty === 'function' && !(await isRoomEmpty(fileId))) continue;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
        try {
          const content = entry.doc.getText('monaco').toString();
          await persistFileContent(fileId, content);
        } catch (err) {
          logger.error({ err, fileId }, 'Error flushing idle Yjs doc before eviction');
          continue;
        }
      }
      entry.doc.destroy();
      docs.delete(fileId);
      evicted += 1;
    }
    if (evicted > 0) {
      logger.info({ evicted, remaining: docs.size }, 'Evicted idle Yjs documents from memory');
    }
    return evicted;
  }

  async function flushAll() {
    const tasks = [];
    for (const [fileId, entry] of docs.entries()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
        const content = entry.doc.getText('monaco').toString();
        tasks.push(
          persistFileContent(fileId, content).catch((err) => {
            logger.error({ err, fileId }, 'Error flushing Yjs doc during shutdown');
          })
        );
      }
    }
    await Promise.all(tasks);
  }

  function getDocCount() {
    return docs.size;
  }

  return {
    getStateUpdate,
    applyClientUpdate,
    applyReplicaUpdate,
    syncFromContent,
    destroyDoc,
    evictIdleDocs,
    flushAll,
    getDocCount
  };
}
