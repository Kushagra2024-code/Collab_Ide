import React, { useRef, useState, useEffect } from 'react';
import MonacoEditor from '@monaco-editor/react';
import { useWorkspace } from '../../context/WorkspaceContext';
import { useAuth } from '../../context/AuthContext';
import { PERMISSIONS } from '../../utils/rbacPermissions';
import { FileCode, Eye } from 'lucide-react';

export default function CodeEditor() {
  const {
    activeFile,
    updateFileContent,
    updateFileLanguage,
    remoteCursors,
    broadcastCursor
  } = useWorkspace();

  const { can, currentUser } = useAuth();
  const editorRef = useRef(null);
  const cursorListenerRef = useRef(null);
  const broadcastCursorRef = useRef(broadcastCursor);
  const [editorTheme, setEditorTheme] = useState('vs-dark');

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

  const isReadOnly = !can(PERMISSIONS.EDIT_CODE);

  const handleLanguageChange = (newLang) => {
    if (!activeFile || isReadOnly) return;
    updateFileLanguage(activeFile.id, newLang);
  };

  const handleEditorDidMount = (editor, monaco) => {
    editorRef.current = editor;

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

  const handleEditorChange = (value) => {
    if (activeFile && !isReadOnly) {
      updateFileContent(activeFile.id, value || '');
    }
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

          {isReadOnly && (
            <span className="flex items-center space-x-1 text-amber-400 font-semibold bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/20">
              <Eye className="w-3 h-3" />
              <span>Viewer (Read-Only)</span>
            </span>
          )}
        </div>

        <div className="flex items-center space-x-3">
          {/* Live Collaborator Cursors Summary for active file */}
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

          {/* Theme switcher */}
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
          height="100%"
          language={activeFile.language || 'plaintext'}
          theme={editorTheme}
          value={activeFile.content}
          onChange={handleEditorChange}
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
