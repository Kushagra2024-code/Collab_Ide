import React, { useState, useEffect } from 'react';
import { Lock, LogIn, KeyRound, X } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { WorkspaceProvider, useWorkspace } from './context/WorkspaceContext';

import Navbar from './components/layout/Navbar';
import Sidebar from './components/layout/Sidebar';
import TabBar from './components/editor/TabBar';
import CodeEditor from './components/editor/CodeEditor';
import TerminalPanel from './components/terminal/TerminalPanel';
import AIAssistantPanel from './components/ai/AIAssistantPanel';
import TeamChatPanel from './components/chat/TeamChatPanel';

import MemberManagementModal from './components/rbac/MemberManagementModal';
import ActivityLogModal from './components/audit/ActivityLogModal';
import VersionHistoryModal from './components/versioning/VersionHistoryModal';
import DiffViewerModal from './components/editor/DiffViewerModal';

import AuthModal from './components/auth/AuthModal';
import InlineCommentsModal from './components/comments/InlineCommentsModal';
import QuickSearchModal from './components/search/QuickSearchModal';
import InviteModal from './components/invite/InviteModal';

function WorkspaceShell() {
  const { isAuthenticated, isMember, isAuthChecking, authError } = useAuth();
  const { workspaceNotice, setWorkspaceNotice, joinWorkspace } = useWorkspace();

  const [isAuthOpen, setIsAuthOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isInviteOpen, setIsInviteOpen] = useState(false);
  const [isCommentsOpen, setIsCommentsOpen] = useState(false);
  const [inviteInput, setInviteInput] = useState('');
  const [inviteError, setInviteError] = useState(null);
  const [joining, setJoining] = useState(false);

  // Auto-clear workspace toast notices
  useEffect(() => {
    if (!workspaceNotice) return;
    const timer = setTimeout(() => setWorkspaceNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [workspaceNotice, setWorkspaceNotice]);

  // Keyboard shortcut for Ctrl+K global search
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (isAuthenticated && isMember) setIsSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAuthenticated, isMember]);

  const handleJoinSubmit = async (e) => {
    e.preventDefault();
    setInviteError(null);
    setJoining(true);
    const result = await joinWorkspace(inviteInput);
    setJoining(false);
    if (result.ok) {
      setInviteInput('');
    } else {
      setInviteError(result.error);
    }
  };

  return (
    <div className="h-screen w-screen flex flex-col bg-dark-900 text-gray-100 font-sans overflow-hidden">
      {/* Top Navigation Bar */}
      <Navbar
        onOpenAuth={() => setIsAuthOpen(true)}
        onOpenSearch={() => setIsSearchOpen(true)}
        onOpenInvite={() => setIsInviteOpen(true)}
        onOpenComments={() => setIsCommentsOpen(true)}
      />

      {/* Toast Notice */}
      {workspaceNotice && (
        <div
          className={`fixed bottom-4 right-4 z-50 px-4 py-2.5 rounded-xl border text-xs font-medium shadow-2xl flex items-center space-x-2 ${
            workspaceNotice.type === 'error'
              ? 'bg-red-950/90 border-red-500/40 text-red-200'
              : 'bg-emerald-950/90 border-emerald-500/40 text-emerald-200'
          }`}
        >
          <span>{workspaceNotice.text}</span>
          <button
            onClick={() => setWorkspaceNotice(null)}
            className="p-0.5 hover:text-white rounded"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {isAuthChecking ? (
        <div className="flex-1 flex items-center justify-center text-xs text-gray-400">
          Verifying session...
        </div>
      ) : !isAuthenticated ? (
        <div className="flex-1 flex items-center justify-center p-6 bg-dark-900">
          <div className="max-w-md w-full bg-dark-800 border border-gray-700 rounded-2xl p-6 text-center space-y-4 shadow-2xl">
            <div className="w-12 h-12 rounded-2xl bg-brand-600/20 border border-brand-500/30 mx-auto flex items-center justify-center text-brand-400">
              <Lock className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-lg font-bold text-white">Authentication Required</h2>
              <p className="text-xs text-gray-400 leading-relaxed">
                Sign in or create an account to access the workspace files, real-time editor, sandboxed terminal, and team collaboration tools.
              </p>
            </div>
            {authError && (
              <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-300">
                {authError}
              </div>
            )}
            <button
              onClick={() => setIsAuthOpen(true)}
              className="w-full py-2.5 bg-brand-600 hover:bg-brand-500 text-white rounded-xl text-xs font-bold flex items-center justify-center space-x-2 transition-colors shadow-lg shadow-brand-500/20"
            >
              <LogIn className="w-4 h-4" />
              <span>Sign In / Register</span>
            </button>
          </div>
        </div>
      ) : !isMember ? (
        <div className="flex-1 flex items-center justify-center p-6 bg-dark-900">
          <div className="max-w-md w-full bg-dark-800 border border-gray-700 rounded-2xl p-6 space-y-4 shadow-2xl">
            <div className="text-center space-y-2">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 mx-auto flex items-center justify-center text-amber-400">
                <KeyRound className="w-6 h-6" />
              </div>
              <h2 className="text-lg font-bold text-white">Workspace Invite Required</h2>
              <p className="text-xs text-gray-400 leading-relaxed">
                Your account is signed in, but you have not joined this private workspace yet. Enter an invite code from an Owner or Admin to continue.
              </p>
            </div>

            {inviteError && (
              <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-300">
                {inviteError}
              </div>
            )}

            <form onSubmit={handleJoinSubmit} className="space-y-3">
              <input
                type="text"
                required
                value={inviteInput}
                onChange={(e) => setInviteInput(e.target.value)}
                placeholder="COLLAB-XXXXXXXXXXXX"
                className="w-full px-3 py-2.5 bg-dark-900 border border-gray-700 rounded-xl text-xs text-white font-mono uppercase tracking-wider focus:outline-none focus:border-brand-500"
              />
              <button
                type="submit"
                disabled={joining || !inviteInput.trim()}
                className="w-full py-2.5 bg-brand-600 hover:bg-brand-500 text-white rounded-xl text-xs font-bold transition-colors disabled:opacity-60"
              >
                {joining ? 'Joining Workspace...' : 'Join Workspace'}
              </button>
            </form>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex overflow-hidden relative">
          {/* Left Sidebar */}
          <Sidebar />

          {/* Central Editor & Interactive Terminal Area */}
          <main className="flex-1 flex flex-col overflow-hidden bg-dark-900">
            <TabBar />
            <div className="flex-1 flex flex-col overflow-hidden relative">
              <CodeEditor />
              <TerminalPanel />
            </div>
          </main>

          {/* Right Drawers */}
          <AIAssistantPanel />
          <TeamChatPanel />
        </div>
      )}

      {/* Modals */}
      {isAuthenticated && isMember && (
        <>
          <MemberManagementModal />
          <ActivityLogModal />
          <VersionHistoryModal />
          <DiffViewerModal />
          <InlineCommentsModal isOpen={isCommentsOpen} onClose={() => setIsCommentsOpen(false)} />
          <QuickSearchModal isOpen={isSearchOpen} onClose={() => setIsSearchOpen(false)} />
          <InviteModal isOpen={isInviteOpen} onClose={() => setIsInviteOpen(false)} />
        </>
      )}

      <AuthModal isOpen={isAuthOpen} onClose={() => setIsAuthOpen(false)} />
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <WorkspaceProvider>
        <WorkspaceShell />
      </WorkspaceProvider>
    </AuthProvider>
  );
}
