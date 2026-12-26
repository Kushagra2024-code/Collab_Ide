import { API_URL, SOCKET_URL } from '../config';
import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { io } from 'socket.io-client';
import { useAuth } from './AuthContext';
import { PERMISSIONS } from '../utils/rbacPermissions';

const WorkspaceContext = createContext();

export function WorkspaceProvider({ children }) {
  const { currentUser, isAuthenticated, isMember, authFetch, can, markMemberStatus, updateCurrentUserRole, clearSession } = useAuth();

  const [socket, setSocket] = useState(null);
  const [workspace, setWorkspace] = useState(null);
  const [files, setFiles] = useState([]);
  const [activeFileId, setActiveFileId] = useState(null);
  const [openTabIds, setOpenTabIds] = useState([]);

  // Collaborator presence & cursor states
  const [onlineCollaborators, setOnlineCollaborators] = useState([]);
  const [remoteCursors, setRemoteCursors] = useState({});

  // Feature drawers & modals state
  const [chatMessages, setChatMessages] = useState([]);
  const [activityLogs, setActivityLogs] = useState([]);
  const [activeModal, setActiveModal] = useState(null); // 'members', 'activity', 'versions', 'diff'
  const [isAiOpen, setIsAiOpen] = useState(false);
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [diffTarget, setDiffTarget] = useState(null);
  const [workspaceNotice, setWorkspaceNotice] = useState(null);

  // Capture ?invite= query parameter on mount
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const invite = params.get('invite');
      if (invite) {
        sessionStorage.setItem('pending_invite_code', invite.trim());
      }
    } catch {
      // ignore URL parsing errors
    }
  }, []);

  const joinWorkspace = useCallback(async (inviteCode) => {
    const trimmed = (inviteCode || '').trim();
    if (!trimmed) {
      return { ok: false, error: 'Invite code is required.' };
    }
    try {
      const res = await authFetch(`${API_URL}/api/workspace/join`, {
        method: 'POST',
        body: JSON.stringify({ inviteCode: trimmed })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.workspace) setWorkspace(data.workspace);
        if (data.user?.role) updateCurrentUserRole(data.user.role);
        markMemberStatus(true);
        setWorkspaceNotice({ type: 'success', text: 'Joined workspace via invite code.' });
        const cleanUrl = `${window.location.pathname}${window.location.hash}`;
        window.history.replaceState({}, '', cleanUrl);
        return { ok: true };
      }
      return { ok: false, error: data.error || 'Invite code is invalid or expired.' };
    } catch {
      return { ok: false, error: 'Could not reach server to join workspace.' };
    }
  }, [authFetch, markMemberStatus, updateCurrentUserRole]);

  // Process pending invite code after authenticating
  useEffect(() => {
    if (!isAuthenticated || isMember) return;
    const pendingInvite = sessionStorage.getItem('pending_invite_code');
    if (!pendingInvite) return;

    sessionStorage.removeItem('pending_invite_code');
    joinWorkspace(pendingInvite).then((res) => {
      if (!res.ok) {
        setWorkspaceNotice({ type: 'error', text: res.error });
      }
    });
  }, [isAuthenticated, isMember, joinWorkspace]);

  // Fetch initial workspace data only when authenticated AND a workspace member
  useEffect(() => {
    if (!isAuthenticated || !isMember) {
      setWorkspace(null);
      setFiles([]);
      setActiveFileId(null);
      setOpenTabIds([]);
      setOnlineCollaborators([]);
      setRemoteCursors({});
      setChatMessages([]);
      setActivityLogs([]);
      return;
    }

    let cancelled = false;

    const loadJson = async (url) => {
      const res = await authFetch(url);
      if (res.status === 401) {
        clearSession();
        return null;
      }
      if (res.status === 403) {
        markMemberStatus(false);
        return null;
      }
      if (!res.ok) {
        return null;
      }
      return res.json();
    };

    Promise.all([
      loadJson(`${API_URL}/api/workspace`),
      loadJson(`${API_URL}/api/files`),
      loadJson(`${API_URL}/api/chat`),
      loadJson(`${API_URL}/api/activity?limit=100`)
    ])
      .then(([wsData, filesData, chatData, activityData]) => {
        if (cancelled) return;
        if (wsData) setWorkspace(wsData);
        if (Array.isArray(filesData)) {
          setFiles(filesData);
          const firstFile = filesData.find((f) => f.type !== 'folder');
          if (firstFile) {
            setActiveFileId((prev) => prev || firstFile.id);
            setOpenTabIds((prev) => (prev.length > 0 ? prev : [firstFile.id]));
          }
        }
        if (Array.isArray(chatData)) setChatMessages(chatData);
        if (Array.isArray(activityData)) setActivityLogs(activityData);
      })
      .catch((err) => console.error('Error fetching workspace data:', err));

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, isMember, authFetch, clearSession, markMemberStatus]);

  // Initialize Authenticated Socket Connection (HttpOnly cookies sent via withCredentials)
  useEffect(() => {
    if (!isAuthenticated || !isMember) {
      setSocket(null);
      return;
    }

    const newSocket = io(SOCKET_URL, {
      withCredentials: true,
      transports: ['websocket', 'polling']
    });

    setSocket(newSocket);

    newSocket.on('connect', () => {
      newSocket.emit('join_workspace');
    });

    newSocket.on('connect_error', (err) => {
      console.error('WebSocket connection error:', err.message);
      if (/unauthorized|forbidden/i.test(err.message || '')) {
        clearSession();
      }
    });

    newSocket.on('presence_update', (users) => {
      setOnlineCollaborators(Array.isArray(users) ? users : []);
    });

    newSocket.on('workspace_updated', (updatedWorkspace) => {
      if (!updatedWorkspace) return;
      setWorkspace((prev) => ({
        ...updatedWorkspace,
        // Preserve inviteCode locally for owners/admins since broadcasts omit it
        inviteCode: updatedWorkspace.inviteCode ?? prev?.inviteCode
      }));
      const me = updatedWorkspace.members?.find((m) => m.userId === currentUser.id);
      if (me?.role) {
        updateCurrentUserRole(me.role);
      }
    });

    newSocket.on('role_updated', ({ userId, newRole }) => {
      if (userId === currentUser.id && newRole) {
        updateCurrentUserRole(newRole);
      }
    });

    newSocket.on('member_removed', ({ userId }) => {
      if (userId === currentUser.id) {
        clearSession();
        setWorkspaceNotice({ type: 'error', text: 'You were removed from this workspace.' });
      }
    });

    newSocket.on('code_sync', ({ fileId, content }) => {
      setFiles((prev) => prev.map((f) => (f.id === fileId ? { ...f, content, updatedAt: new Date().toISOString() } : f)));
    });

    newSocket.on('cursor_sync', (cursorData) => {
      if (!cursorData?.userId || cursorData.userId === currentUser.id) return;
      setRemoteCursors((prev) => ({
        ...prev,
        [cursorData.userId]: cursorData
      }));
    });

    newSocket.on('cursor_removed', ({ userId }) => {
      if (!userId) return;
      setRemoteCursors((prev) => {
        if (!prev[userId]) return prev;
        const next = { ...prev };
        delete next[userId];
        return next;
      });
    });

    newSocket.on('chat_message', (msg) => {
      setChatMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
    });

    newSocket.on('activity_logged', (log) => {
      setActivityLogs((prev) => (prev.some((l) => l.id === log.id) ? prev : [log, ...prev].slice(0, 500)));
    });

    newSocket.on('file_created', (newItem) => {
      setFiles((prev) => (prev.some((f) => f.id === newItem.id) ? prev : [...prev, newItem]));
    });

    newSocket.on('file_updated', (updatedFile) => {
      setFiles((prev) => prev.map((f) => (f.id === updatedFile.id ? updatedFile : f)));
    });

    newSocket.on('files_reordered', (updatedFilesList) => {
      if (!Array.isArray(updatedFilesList)) return;
      setFiles(updatedFilesList);
      const validIds = new Set(updatedFilesList.map((f) => f.id));
      setOpenTabIds((prev) => prev.filter((id) => validIds.has(id)));
      setActiveFileId((prev) => (prev && validIds.has(prev) ? prev : null));
    });

    newSocket.on('file_deleted', ({ id }) => {
      setFiles((prev) => prev.filter((f) => f.id !== id));
      setOpenTabIds((prev) => prev.filter((tabId) => tabId !== id));
      setActiveFileId((prev) => (prev === id ? null : prev));
    });

    newSocket.on('error_event', ({ error }) => {
      if (error) {
        setWorkspaceNotice({ type: 'error', text: error });
      }
    });

    return () => {
      newSocket.disconnect();
    };
  }, [isAuthenticated, isMember, currentUser.id, updateCurrentUserRole, clearSession]);

  // Tab & File actions
  const openFile = useCallback((fileId) => {
    setFiles((currentFiles) => {
      const item = currentFiles.find((f) => f.id === fileId);
      if (item && item.type !== 'folder') {
        setActiveFileId(fileId);
        setOpenTabIds((prev) => (prev.includes(fileId) ? prev : [...prev, fileId]));
      }
      return currentFiles;
    });
  }, []);

  const closeTab = useCallback((fileId) => {
    setOpenTabIds((prev) => {
      const newTabs = prev.filter((id) => id !== fileId);
      setActiveFileId((active) => (active === fileId ? (newTabs.length > 0 ? newTabs[newTabs.length - 1] : null) : active));
      return newTabs;
    });
  }, []);

  const updateFileContent = useCallback((fileId, newContent) => {
    if (!can(PERMISSIONS.EDIT_CODE)) return;
    setFiles((prev) => prev.map((f) => (f.id === fileId ? { ...f, content: newContent } : f)));
    if (socket) {
      socket.emit('code_change', { fileId, content: newContent });
    }
  }, [can, socket]);

  const updateFileLanguage = useCallback(async (fileId, newLanguage) => {
    if (!can(PERMISSIONS.EDIT_CODE)) return;
    const file = files.find((f) => f.id === fileId);
    if (!file) return;

    setFiles((prev) => prev.map((f) => (f.id === fileId ? { ...f, language: newLanguage } : f)));
    try {
      const res = await authFetch(`${API_URL}/api/files/${fileId}`, {
        method: 'PUT',
        body: JSON.stringify({ content: file.content, language: newLanguage, commitMessage: `Changed language to ${newLanguage}` })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setWorkspaceNotice({ type: 'error', text: err.error || 'Failed to update file language' });
      }
    } catch (err) {
      console.error('Update language error:', err);
    }
  }, [can, files, authFetch]);

  const saveFile = useCallback(async (fileId, commitMessage = '') => {
    const file = files.find((f) => f.id === fileId);
    if (!file) return;

    try {
      const res = await authFetch(`${API_URL}/api/files/${fileId}`, {
        method: 'PUT',
        body: JSON.stringify({
          content: file.content,
          language: file.language,
          commitMessage
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setWorkspaceNotice({ type: 'error', text: err.error || 'Failed to save file' });
      } else {
        setWorkspaceNotice({ type: 'success', text: `Saved ${file.name}` });
      }
    } catch (err) {
      console.error('Save file error:', err);
      setWorkspaceNotice({ type: 'error', text: 'Failed to save file' });
    }
  }, [files, authFetch]);

  const createFile = useCallback(async (name, parentId = null) => {
    try {
      const res = await authFetch(`${API_URL}/api/files`, {
        method: 'POST',
        body: JSON.stringify({
          name,
          isFolder: false,
          parentId
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.id) {
        // Add immediately (deduped against file_created socket event) and auto-open
        setFiles((prev) => (prev.some((f) => f.id === data.id) ? prev : [...prev, data]));
        setActiveFileId(data.id);
        setOpenTabIds((prev) => (prev.includes(data.id) ? prev : [...prev, data.id]));
      } else {
        setWorkspaceNotice({ type: 'error', text: data.error || 'Failed to create file' });
      }
    } catch (err) {
      console.error('Create file error:', err);
    }
  }, [authFetch]);

  const createFolder = useCallback(async (name, parentId = null) => {
    try {
      const res = await authFetch(`${API_URL}/api/files`, {
        method: 'POST',
        body: JSON.stringify({
          name,
          isFolder: true,
          parentId
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.id) {
        setFiles((prev) => (prev.some((f) => f.id === data.id) ? prev : [...prev, data]));
      } else {
        setWorkspaceNotice({ type: 'error', text: data.error || 'Failed to create folder' });
      }
    } catch (err) {
      console.error('Create folder error:', err);
    }
  }, [authFetch]);

  const renameItem = useCallback(async (id, newName) => {
    try {
      const res = await authFetch(`${API_URL}/api/files/${id}/rename`, {
        method: 'PUT',
        body: JSON.stringify({ newName })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.files)) {
        setFiles(data.files);
      } else {
        setWorkspaceNotice({ type: 'error', text: data.error || 'Failed to rename item' });
      }
    } catch (err) {
      console.error('Rename item error:', err);
    }
  }, [authFetch]);

  const deleteItem = useCallback(async (id) => {
    try {
      const res = await authFetch(`${API_URL}/api/files/${id}`, {
        method: 'DELETE'
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (Array.isArray(data.deletedIds)) {
          const deletedSet = new Set(data.deletedIds);
          setFiles((prev) => prev.filter((f) => !deletedSet.has(f.id)));
          setOpenTabIds((prev) => {
            const next = prev.filter((tabId) => !deletedSet.has(tabId));
            setActiveFileId((active) => (active && deletedSet.has(active) ? (next[next.length - 1] || null) : active));
            return next;
          });
        }
      } else {
        setWorkspaceNotice({ type: 'error', text: data.error || 'Failed to delete item' });
      }
    } catch (err) {
      console.error('Delete item error:', err);
    }
  }, [authFetch]);

  const sendChatMessage = useCallback(async (text, codeSnippet) => {
    if (!text.trim()) return { ok: false, error: 'Message cannot be empty' };
    try {
      const res = await authFetch(`${API_URL}/api/chat`, {
        method: 'POST',
        body: JSON.stringify({ text, codeSnippet })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error || 'Failed to send message';
        setWorkspaceNotice({ type: 'error', text: msg });
        return { ok: false, error: msg };
      }
      return { ok: true, message: data };
    } catch {
      const msg = 'Network error while sending chat message.';
      setWorkspaceNotice({ type: 'error', text: msg });
      return { ok: false, error: msg };
    }
  }, [authFetch]);

  const broadcastCursor = useCallback((cursor) => {
    if (socket && activeFileId) {
      socket.emit('cursor_move', {
        fileId: activeFileId,
        cursor
      });
    }
  }, [socket, activeFileId]);

  const activeFile = files.find((f) => f.id === activeFileId && f.type !== 'folder') || null;

  return (
    <WorkspaceContext.Provider value={{
      socket,
      workspace,
      setWorkspace,
      files,
      setFiles,
      activeFileId,
      activeFile,
      openTabIds,
      onlineCollaborators,
      remoteCursors,
      chatMessages,
      activityLogs,
      activeModal,
      setActiveModal,
      isAiOpen,
      setIsAiOpen,
      isChatOpen,
      setIsChatOpen,
      diffTarget,
      setDiffTarget,
      workspaceNotice,
      setWorkspaceNotice,
      openFile,
      closeTab,
      updateFileContent,
      updateFileLanguage,
      saveFile,
      createFile,
      createFolder,
      renameItem,
      deleteItem,
      sendChatMessage,
      broadcastCursor,
      joinWorkspace
    }}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace() {
  return useContext(WorkspaceContext);
}
