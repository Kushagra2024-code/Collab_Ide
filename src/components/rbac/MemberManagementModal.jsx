import { API_URL } from '../../config';
import React, { useState, useEffect } from 'react';
import { X, Shield, Users, AlertCircle, UserMinus } from 'lucide-react';
import { useWorkspace } from '../../context/WorkspaceContext';
import { useAuth } from '../../context/AuthContext';
import { ROLES, ROLE_BADGES } from '../../utils/rbacPermissions';

export default function MemberManagementModal() {
  const { activeModal, setActiveModal, workspace, setWorkspace, setWorkspaceNotice } = useWorkspace();
  const { currentUser, authFetch } = useAuth();
  const [members, setMembers] = useState([]);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (activeModal !== 'members') return;
    setError(null);
    authFetch(`${API_URL}/api/workspace`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Failed to load members');
        return data;
      })
      .then((data) => {
        setMembers(Array.isArray(data.members) ? data.members : []);
        setWorkspace(data);
      })
      .catch((err) => setError(err.message));
  }, [activeModal, authFetch, setWorkspace]);

  // Keep synced with live workspace updates
  useEffect(() => {
    if (Array.isArray(workspace?.members)) {
      setMembers(workspace.members);
    }
  }, [workspace?.members]);

  if (activeModal !== 'members') return null;

  const isOwner = currentUser.role === ROLES.OWNER;
  const isOwnerOrAdmin = isOwner || currentUser.role === ROLES.ADMIN;

  const canModifyTarget = (target) => {
    if (!isOwnerOrAdmin) return false;
    if ((target.userId || target.id) === currentUser.id) return false;
    if (target.role === ROLES.OWNER) return false;
    if (!isOwner && target.role === ROLES.ADMIN) return false;
    return true;
  };

  const handleRoleChange = async (userId, newRole) => {
    setError(null);
    try {
      const res = await authFetch(`${API_URL}/api/workspace/members/${userId}/role`, {
        method: 'PUT',
        body: JSON.stringify({ newRole })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setMembers((prev) => prev.map((m) => (m.userId === userId ? { ...m, role: newRole } : m)));
        setWorkspaceNotice({ type: 'success', text: `Updated role to ${newRole.toUpperCase()}.` });
      } else {
        setError(data.error || 'Failed to update role');
      }
    } catch {
      setError('Network error while updating role.');
    }
  };

  const handleRemoveMember = async (target) => {
    const targetId = target.userId || target.id;
    if (!confirm(`Remove ${target.name} from this workspace?`)) return;
    setError(null);
    try {
      const res = await authFetch(`${API_URL}/api/workspace/members/${targetId}`, {
        method: 'DELETE'
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setMembers((prev) => prev.filter((m) => (m.userId || m.id) !== targetId));
        if (data.inviteCode) {
          setWorkspace((prev) => (prev ? { ...prev, inviteCode: data.inviteCode } : prev));
        }
        setWorkspaceNotice({ type: 'success', text: `Removed ${target.name} and rotated the invite code.` });
      } else {
        setError(data.error || 'Failed to remove member');
      }
    } catch {
      setError('Network error while removing member.');
    }
  };

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-md flex items-center justify-center z-50 p-4 animate-in fade-in duration-150">
      <div className="bg-dark-800 border border-gray-700 rounded-2xl w-full max-w-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        {/* Header */}
        <div className="p-4 border-b border-gray-800 flex items-center justify-between bg-dark-900/60">
          <div className="flex items-center space-x-2">
            <Users className="w-5 h-5 text-brand-400" />
            <h2 className="text-base font-bold text-gray-100">Team Members & Role-Based Access (RBAC)</h2>
          </div>
          <button
            onClick={() => setActiveModal(null)}
            className="p-1 rounded hover:bg-gray-800 text-gray-400 hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 overflow-y-auto space-y-4 flex-1">
          {error && (
            <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-xs text-red-400">
              {error}
            </div>
          )}

          {!isOwnerOrAdmin && (
            <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl flex items-center space-x-2 text-xs text-amber-300">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
              <span>You are viewing member list with {currentUser.role.toUpperCase()} permissions. Only Owners and Admins can modify roles.</span>
            </div>
          )}

          {/* Members List Table */}
          <div className="bg-dark-900 rounded-xl border border-gray-800 overflow-hidden">
            <div className="px-4 py-2.5 bg-dark-900/80 border-b border-gray-800 flex justify-between items-center">
              <span className="text-xs font-bold uppercase tracking-wider text-gray-400">Workspace Collaborators</span>
              <span className="text-xs text-gray-500">{members.length} Members</span>
            </div>

            <div className="divide-y divide-gray-800/80">
              {members.length === 0 ? (
                <div className="p-4 text-center text-xs text-gray-500">No members found in workspace.</div>
              ) : (
                members.map((user) => {
                  const targetId = user.userId || user.id;
                  const badge = ROLE_BADGES[user.role] || ROLE_BADGES.viewer;
                  const modifiable = canModifyTarget(user);

                  return (
                    <div key={targetId} className="p-3 flex items-center justify-between hover:bg-gray-800/40 transition-colors">
                      <div className="flex items-center space-x-3">
                        <div
                          className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold text-white shadow-md"
                          style={{ backgroundColor: user.avatarColor || '#8B5CF6' }}
                        >
                          {user.initials || 'US'}
                        </div>
                        <div>
                          <div className="flex items-center space-x-2">
                            <span className="text-sm font-semibold text-gray-200">{user.name}</span>
                            {targetId === currentUser.id && (
                              <span className="text-[10px] bg-brand-500/20 text-brand-400 px-1.5 py-0.2 rounded font-mono">You</span>
                            )}
                          </div>
                          <span className="text-xs text-gray-500">{user.email}</span>
                        </div>
                      </div>

                      <div className="flex items-center space-x-2">
                        {modifiable ? (
                          <>
                            <select
                              value={user.role}
                              onChange={(e) => handleRoleChange(targetId, e.target.value)}
                              className="bg-gray-800 text-xs text-gray-200 px-2 py-1 rounded-lg border border-gray-700 focus:outline-none focus:border-brand-500 font-medium"
                            >
                              {isOwner && <option value="admin">Admin</option>}
                              <option value="editor">Editor</option>
                              <option value="viewer">Viewer</option>
                            </select>
                            <button
                              onClick={() => handleRemoveMember(user)}
                              title="Remove member"
                              className="p-1.5 text-gray-500 hover:text-red-400 hover:bg-red-500/10 rounded-lg transition-colors"
                            >
                              <UserMinus className="w-4 h-4" />
                            </button>
                          </>
                        ) : (
                          <span className={`px-2.5 py-1 rounded-full text-xs font-bold uppercase border ${badge.bg} ${badge.text} ${badge.border}`}>
                            {badge.label}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* RBAC Permissions Matrix Reference */}
          <div className="bg-dark-900 rounded-xl border border-gray-800 p-4 space-y-3">
            <h3 className="text-xs font-bold uppercase tracking-wider text-gray-300 flex items-center space-x-2">
              <Shield className="w-4 h-4 text-brand-400" />
              <span>Role Permissions Matrix</span>
            </h3>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-gray-300">
                <thead className="bg-dark-800 text-gray-400 text-[10px] uppercase font-mono">
                  <tr>
                    <th className="p-2">Permission Capability</th>
                    <th className="p-2 text-center text-pink-400">Owner</th>
                    <th className="p-2 text-center text-purple-400">Admin</th>
                    <th className="p-2 text-center text-emerald-400">Editor</th>
                    <th className="p-2 text-center text-amber-400">Viewer</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-800/80">
                  <tr>
                    <td className="p-2">Edit Code, Run Sandbox & Use AI</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                  </tr>
                  <tr>
                    <td className="p-2">Create & Rename Files/Folders</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                  </tr>
                  <tr>
                    <td className="p-2">Delete Workspace Items</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                  </tr>
                  <tr>
                    <td className="p-2">Manage Editor/Viewer Roles & Remove</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                  </tr>
                  <tr>
                    <td className="p-2">Assign / Modify Admin Role</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                  </tr>
                  <tr>
                    <td className="p-2">Restore File Version Snapshots</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-emerald-400">✓</td>
                    <td className="p-2 text-center text-gray-600">✕</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
