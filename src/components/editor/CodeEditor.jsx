import React, { useRef, useState, useEffect } from 'react';
import MonacoEditor from '@monaco-editor/react';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import { MonacoBinding } from 'y-monaco';
import { useWorkspace } from '../../context/WorkspaceContext';
import { useAuth } from '../../context/AuthContext';
import { PERMISSIONS } from '../../utils/rbacPermissions';
import { FileCode, Eye } from 'lucide-react';

export default function CodeEditor() {
  const {
    activeFile,
    setFiles,
    updateFileLanguage,
    remoteCursors,
    broadcastCursor,
    socket
  } = useWorkspace();

  const { can, currentUser } = useAuth();
  const editorRef = useRef(null);
  const monacoRef = useRef(null);
  const cursorListenerRef = useRef(null);
  const broadcastCursorRef = useRef(broadcastCursor);
  const [editorTheme, setEditorTheme] = useState('vs-dark');
  const [mountedFileId, setMountedFileId] = useState(null);

  const isReadOnly = !can(PERMISSIONS.EDIT_CODE);
  const activeFileId = activeFile?.id || null;

  useEffect(() => {
    broadcastCursorRef.current = broadcastCursor;
  }, [broadcastCursor]);

  useEffect(() => {
    return () => {
      if (cursorListenerRef.current) {
        cursorListenerRef.current.dispose();
        cursorListenerRef.current = null;
      }
    };
  }, []);

  // Bind Yjs CRDT + Awareness + y-monaco for the active file
  useEffect(() => {
    if (!mountedFileId || mountedFileId !== activeFileId || !editorRef.current || !socket || !activeFileId) return;

    const editor = editorRef.current;
    const model = editor.getModel();
    if (!model) return;

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('monaco');
    const awareness = new Awareness(ydoc);
    let binding = null;
    let disposed = false;

    awareness.setLocalStateField('user', {
      name: currentUser.name,
      color: currentUser.avatarColor || '#8B5CF6',
      role: currentUser.role
    });

    const mirrorContentToState = () => {
      if (disposed) return;
      const latest = ytext.toString();
      setFiles((prev) => prev.map((f) => (f.id === activeFileId && f.content !== latest ? { ...f, content: latest } : f)));
    };

    const onSyncState = ({ fileId, state }) => {
      if (disposed || fileId !== activeFileId || !state) return;
      const bytes = state instanceof Uint8Array ? state : new Uint8Array(state);
      Y.applyUpdate(ydoc, bytes, 'remote');
      if (!binding && editorRef.current?.getModel()) {
        binding = new MonacoBinding(ytext, editorRef.current.getModel(), new Set([editorRef.current]), awareness);
      }
      mirrorContentToState();
    };

    const onRemoteUpdate = ({ fileId, update }) => {
      if (disposed || fileId !== activeFileId || !update) return;
      const bytes = update instanceof Uint8Array ? update : new Uint8Array(update);
      Y.applyUpdate(ydoc, bytes, 'remote');
      mirrorContentToState();
    };

    const onRemoteAwareness = ({ fileId, update }) => {
      if (disposed || fileId !== activeFileId || !update) return;
      const bytes = update instanceof Uint8Array ? update : new Uint8Array(update);
      applyAwarenessUpdate(awareness, bytes, 'remote');
    };

    const onLocalDocUpdate = (update, origin) => {
      if (origin === 'remote') return;
      mirrorContentToState();
      if (!isReadOnly) {
        socket.emit('yjs_update', { fileId: activeFileId, update });
      }
    };

    const onLocalAwarenessUpdate = ({ added, updated, removed }, origin) => {
      if (origin === 'remote') return;
      const changed = added.concat(updated).concat(removed);
      if (changed.length === 0) return;
      const encoded = encodeAwarenessUpdate(awareness, changed);
      socket.emit('yjs_awareness', { fileId: activeFileId, update: encoded });
    };

    ydoc.on('update', onLocalDocUpdate);
    awareness.on('update', onLocalAwarenessUpdate);
    socket.on('yjs_sync_state', onSyncState);
    socket.on('yjs_update', onRemoteUpdate);
    socket.on('yjs_awareness', onRemoteAwareness);

    socket.emit('yjs_join', { fileId: activeFileId });

    return () => {
      disposed = true;
      removeAwarenessStates(awareness, [ydoc.clientID], 'local');
      socket.emit('yjs_leave', { fileId: activeFileId });
      socket.off('yjs_sync_state', onSyncState);
      socket.off('yjs_update', onRemoteUpdate);
      socket.off('yjs_awareness', onRemoteAwareness);
      ydoc.off('update', onLocalDocUpdate);
      awareness.off('update', onLocalAwarenessUpdate);
      if (binding) binding.destroy();
      awareness.destroy();
      ydoc.destroy();
    };
  }, [mountedFileId, socket, activeFileId, isReadOnly, currentUser.name, currentUser.avatarColor, currentUser.role, setFiles]);

  const handleLanguageChange = (newLang) => {
    if (!activeFile || isReadOnly) return;
    updateFileLanguage(activeFile.id, newLang);
  };

  const handleEditorDidMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    setMountedFileId(activeFileId);

    if (cursorListenerRef.current) {
      cursorListenerRef.current.dispose();
    }
    cursorListenerRef.current = editor.onDidChangeCursorPosition((e) => {
      broadcastCursorRef.current({
        line: e.position.lineNumber,
        column: e.position.column
      });
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const saveBtn = document.getElementById('save-file-btn');
      if (saveBtn) saveBtn.click();
    });
  };

  if (!activeFile) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-dark-900 text-gray-500 p-8">
        <div className="w-16 h-16 rounded-2xl bg-dark-800 border border-gray-800 flex items-center justify-center mb-4 text-brand-400">
          <FileCode className="w-8 h-8" />
        </div>
        <h3 className="text-base font-semibold text-gray-300 mb-1">No Active File</h3>
        <p className="text-xs text-gray-500 text-center max-w-sm">
          Select a file from the explorer on the left or create a new file to start real-time collaborative editing.
        </p>
      </div>
    );
  }

  const visibleCursors = Object.values(remoteCursors).filter(
    (c) => c && c.fileId === activeFile.id && c.userId !== currentUser.id
  );

  return (
    <div className="flex-1 flex flex-col h-full relative bg-dark-900 overflow-hidden">
      {/* Editor Subheader & Controls Bar */}
      <div className="h-7 bg-dark-800/80 border-b border-gray-800/80 px-3 flex items-center justify-between text-[11px] text-gray-400 font-mono select-none">
        <div className="flex items-center space-x-3">
          <span className="text-gray-300 font-medium">{activeFile.path}</span>

          {/* Interactive Language Selector Dropdown */}
          <select
            value={activeFile.language || 'javascript'}
            disabled={isReadOnly}
            onChange={(e) => handleLanguageChange(e.target.value)}
            className="uppercase text-[10px] px-1.5 py-0.5 rounded bg-gray-800 border border-gray-700 text-brand-400 focus:outline-none focus:border-brand-500 cursor-pointer font-bold disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <option value="javascript">JavaScript</option>
            <option value="python">Python</option>
            <option value="typescript">TypeScript</option>
            <option value="html">HTML</option>
            <option value="css">CSS</option>
            <option value="json">JSON</option>
            <option value="markdown">Markdown</option>
            <option value="go">Go</option>
            <option value="cpp">C/C++</option>
            <option value="bash">Bash</option>
            <option value="plaintext">Plain Text</option>
          </select>

          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-semibold">
            CRDT Sync
          </span>

          {isReadOnly && (
            <span className="flex items-center space-x-1 text-amber-400 font-semibold bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/20">
              <Eye className="w-3 h-3" />
              <span>Viewer (Read-Only)</span>
            </span>
          )}
        </div>

        <div className="flex items-center space-x-3">
          {visibleCursors.length > 0 && (
            <div className="flex items-center space-x-1">
              <span className="text-gray-500">Live Cursors:</span>
              {visibleCursors.map((c) => (
                <span
                  key={c.userId}
                  className="px-1.5 py-0.2 rounded text-[10px] text-white font-bold"
                  style={{ backgroundColor: c.userAvatarColor || '#ec4899' }}
                >
                  {c.userName} (L{c.cursor?.line})
                </span>
              ))}
            </div>
          )}

          <select
            value={editorTheme}
            onChange={(e) => setEditorTheme(e.target.value)}
            className="bg-gray-800 text-gray-300 text-[10px] px-1.5 py-0.5 rounded border border-gray-700 focus:outline-none"
          >
            <option value="vs-dark">Dark Theme</option>
            <option value="hc-black">High Contrast</option>
            <option value="light">Light Theme</option>
          </select>
        </div>
      </div>

      {/* Monaco Editor Container */}
      <div className="flex-1 relative">
        <MonacoEditor
          key={activeFile.id}
          height="100%"
          language={activeFile.language || 'plaintext'}
          theme={editorTheme}
          defaultValue=""
          onMount={handleEditorDidMount}
          options={{
            readOnly: isReadOnly,
            fontSize: 13,
            fontFamily: "'Fira Code', 'Consolas', monospace",
            minimap: { enabled: true },
            scrollBeyondLastLine: false,
            automaticLayout: true,
            tabSize: 2,
            padding: { top: 12 },
            lineNumbersMinChars: 3,
            smoothScrolling: true,
            cursorBlinking: 'smooth',
            cursorSmoothCaretAnimation: 'on'
          }}
        />
      </div>
    </div>
  );
}
