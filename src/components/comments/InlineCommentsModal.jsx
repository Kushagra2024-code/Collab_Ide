import { API_URL } from '../../config';
import React, { useState, useEffect } from 'react';
import { X, MessageSquare, Send, CheckCircle2, RotateCcw, Trash2 } from 'lucide-react';
import { useWorkspace } from '../../context/WorkspaceContext';
import { useAuth } from '../../context/AuthContext';
import { PERMISSIONS, ROLES } from '../../utils/rbacPermissions';

export default function InlineCommentsModal({ isOpen, onClose }) {
  const { activeFile, socket } = useWorkspace();
  const { currentUser, can, authFetch } = useAuth();

  const [comments, setComments] = useState([]);
  const [targetLine, setTargetLine] = useState(1);
  const [newCommentText, setNewCommentText] = useState('');
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!isOpen || !activeFile) return;

    setError(null);
    authFetch(`${API_URL}/api/comments/${activeFile.id}`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Failed to load comments');
        return data;
      })
      .then((data) => setComments(Array.isArray(data) ? data : []))
      .catch((err) => setError(err.message));
  }, [isOpen, activeFile, authFetch]);

  // Real-time comment sync
  useEffect(() => {
    if (!socket || !activeFile) return;

    const onAdded = ({ fileId, comment }) => {
      if (fileId !== activeFile.id || !comment) return;
      setComments((prev) => (prev.some((c) => c.id === comment.id) ? prev : [...prev, comment]));
    };

    const onUpdated = ({ fileId, comment }) => {
      if (fileId !== activeFile.id || !comment) return;
      setComments((prev) => prev.map((c) => (c.id === comment.id ? comment : c)));
    };

    const onDeleted = ({ fileId, commentId }) => {
      if (fileId !== activeFile.id || !commentId) return;
      setComments((prev) => prev.filter((c) => c.id !== commentId));
    };

    socket.on('comment_added', onAdded);
    socket.on('comment_updated', onUpdated);
    socket.on('comment_deleted', onDeleted);

    return () => {
      socket.off('comment_added', onAdded);
      socket.off('comment_updated', onUpdated);
      socket.off('comment_deleted', onDeleted);
    };
  }, [socket, activeFile]);

  if (!isOpen || !activeFile) return null;

  const handleAddComment = async (e) => {
    e.preventDefault();
    if (!newCommentText.trim()) return;
    setError(null);

    try {
      const res = await authFetch(`${API_URL}/api/comments/${activeFile.id}`, {
        method: 'POST',
        body: JSON.stringify({
          line: Number(targetLine) || 1,
          text: newCommentText.trim()
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.id) {
        setComments((prev) => (prev.some((c) => c.id === data.id) ? prev : [...prev, data]));
        setNewCommentText('');
      } else {
        setError(data.error || 'Failed to add comment');
      }
    } catch {
      setError('Network error while posting comment.');
    }
  };

  const handleToggleResolve = async (comment) => {
    setError(null);
    try {
      const res = await authFetch(`${API_URL}/api/comments/${activeFile.id}/${comment.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ resolved: !comment.resolved })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.id) {
        setComments((prev) => prev.map((c) => (c.id === data.id ? data : c)));
      } else {
        setError(data.error || 'Failed to update comment');
      }
    } catch {
      setError('Network error while updating comment.');
    }
  };

  const handleDeleteComment = async (commentId) => {
    setError(null);
    try {
      const res = await authFetch(`${API_URL}/api/comments/${activeFile.id}/${commentId}`, {
        method: 'DELETE'
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setComments((prev) => prev.filter((c) => c.id !== commentId));
      } else {
        setError(data.error || 'Failed to delete comment');
      }
    } catch {
      setError('Network error while deleting comment.');
    }
  };

  const isPrivileged = currentUser.role === ROLES.OWNER || currentUser.role === ROLES.ADMIN;

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-md flex items-center justify-center z-50 p-4 animate-in fade-in duration-150">
      <div className="bg-dark-800 border border-gray-700 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        {/* Header */}
        <div className="p-4 border-b border-gray-800 flex items-center justify-between bg-dark-900/80">
          <div className="flex items-center space-x-2">
            <MessageSquare className="w-5 h-5 text-brand-400" />
            <h2 className="text-sm font-bold text-white">
              Inline Code Discussions — <span className="font-mono text-brand-400">{activeFile.name}</span>
            </h2>
          </div>
          <button onClick={onClose} className="p-1 text-gray-400 hover:text-white rounded hover:bg-gray-800">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Comment Stream */}
        <div className="p-4 overflow-y-auto space-y-3 flex-1">
          {error && (
            <div className="p-2.5 bg-red-500/10 border border-red-500/20 rounded-xl text-xs text-red-400">
              {error}
            </div>
          )}

          {comments.length === 0 ? (
            <div className="text-center py-8 text-xs text-gray-500">
              No inline comments on {activeFile.name} yet. Add a comment to start a line-level code review!
            </div>
          ) : (
            comments.map((c) => {
              const canDelete = isPrivileged || (c.authorId && c.authorId === currentUser.id);
              return (
                <div
                  key={c.id}
                  className={`p-3 bg-dark-900 border rounded-xl space-y-1.5 ${c.resolved ? 'border-emerald-500/30 opacity-75' : 'border-gray-800'}`}
                >
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center space-x-2">
                      <span className="px-1.5 py-0.5 rounded bg-brand-500/20 text-brand-300 font-mono font-bold text-[10px] border border-brand-500/30">
                        Line {c.line}
                      </span>
                      <span className="font-semibold text-gray-200">{c.author}</span>
                      <span className="text-[10px] uppercase text-gray-500">({c.authorRole})</span>
                      {c.resolved && (
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-400 font-semibold">
                          Resolved
                        </span>
                      )}
                    </div>
                    <div className="flex items-center space-x-1.5">
                      <span className="text-[10px] text-gray-500">
                        {new Date(c.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                      {can(PERMISSIONS.ADD_COMMENTS) && (
                        <button
                          onClick={() => handleToggleResolve(c)}
                          title={c.resolved ? 'Reopen comment' : 'Resolve comment'}
                          className="p-0.5 text-gray-500 hover:text-emerald-400 transition-colors"
                        >
                          {c.resolved ? <RotateCcw className="w-3.5 h-3.5" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                        </button>
                      )}
                      {canDelete && (
                        <button
                          onClick={() => handleDeleteComment(c.id)}
                          title="Delete comment"
                          className="p-0.5 text-gray-500 hover:text-red-400 transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <p className={`text-xs pl-2 border-l-2 ${c.resolved ? 'text-gray-400 line-through border-emerald-500' : 'text-gray-300 border-brand-500'}`}>
                    {c.text}
                  </p>
                </div>
              );
            })
          )}
        </div>

        {/* New Comment Input Form */}
        {can(PERMISSIONS.ADD_COMMENTS) && (
          <form onSubmit={handleAddComment} className="p-3 border-t border-gray-800 bg-dark-900 space-y-2">
            <div className="flex items-center space-x-2 text-xs">
              <span className="text-gray-400 font-medium">Attach to Line #:</span>
              <input
                type="number"
                min="1"
                max="100000"
                value={targetLine}
                onChange={(e) => setTargetLine(e.target.value)}
                className="w-16 px-2 py-1 bg-gray-800 border border-gray-700 rounded text-xs text-white font-mono"
              />
            </div>
            <div className="flex space-x-1.5">
              <input
                type="text"
                required
                maxLength={1000}
                value={newCommentText}
                onChange={(e) => setNewCommentText(e.target.value)}
                placeholder="Write inline comment..."
                className="flex-1 px-3 py-2 bg-gray-800 border border-gray-700 rounded-xl text-xs text-white focus:outline-none focus:border-brand-500"
              />
              <button
                type="submit"
                className="px-3 py-2 bg-brand-600 hover:bg-brand-500 text-white rounded-xl transition-colors"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
