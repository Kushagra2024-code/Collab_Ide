import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'collab_ide.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function generateInviteCode() {
  return `COLLAB-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

export function createDefaultDb() {
  return {
    users: [],
    workspace: {
      id: 'ws_prod',
      name: 'Production Engineering Workspace',
      description: 'AI-Powered Collaborative Platform',
      inviteCode: generateInviteCode(),
      createdAt: new Date().toISOString(),
      members: []
    },
    files: [
      {
        id: 'f_readme',
        name: 'README.md',
        path: '/README.md',
        type: 'file',
        parentId: null,
        language: 'markdown',
        content: `# ⚡ Collab IDE — Production Workspace\n\nWelcome to your collaborative workspace!\n\n## Getting Started\n- Create files and folders using the Explorer sidebar.\n- Run Python and JavaScript code inside an isolated Docker sandbox.\n- Invite collaborators using your Workspace Invite Link.`,
        updatedAt: new Date().toISOString()
      }
    ],
    versions: {
      f_readme: [
        {
          id: 'v_init',
          versionNumber: 1,
          timestamp: new Date().toISOString(),
          authorName: 'System',
          commitMessage: 'Initial Production Workspace creation',
          content: `# ⚡ Collab IDE — Production Workspace\n\nWelcome to your collaborative workspace!`
        }
      ]
    },
    chat: [],
    activity: [
      {
        id: `act_${Date.now()}`,
        timestamp: new Date().toISOString(),
        userId: 'system',
        userName: 'System Engine',
        userRole: 'owner',
        action: 'SYSTEM_BOOT',
        details: 'Initialized Production Workspace Environment'
      }
    ],
    comments: {}
  };
}

export { generateInviteCode };

export function loadDb() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      const initial = createDefaultDb();
      saveDb(initial);
      return initial;
    }
    const data = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(data);
    // Ensure required collections exist even on older JSON snapshots
    parsed.users = Array.isArray(parsed.users) ? parsed.users : [];
    parsed.files = Array.isArray(parsed.files) ? parsed.files : [];
    parsed.versions = parsed.versions && typeof parsed.versions === 'object' ? parsed.versions : {};
    parsed.chat = Array.isArray(parsed.chat) ? parsed.chat : [];
    parsed.activity = Array.isArray(parsed.activity) ? parsed.activity : [];
    parsed.comments = parsed.comments && typeof parsed.comments === 'object' ? parsed.comments : {};
    if (!parsed.workspace) {
      parsed.workspace = createDefaultDb().workspace;
    }
    if (!Array.isArray(parsed.workspace.members)) {
      parsed.workspace.members = [];
    }
    return parsed;
  } catch (err) {
    console.error('Error loading DB file:', err);
    throw new Error(`Failed to load database file at ${DB_FILE}: ${err.message}`);
  }
}

export function saveDb(dbData) {
  const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(dbData, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpFile, DB_FILE);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch (_) {
      // ignore cleanup error
    }
    console.error('Error saving DB file atomically:', err);
  }
}
