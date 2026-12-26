import { z } from 'zod';

export const ROLES = ['owner', 'admin', 'editor', 'viewer'];
export const ASSIGNABLE_ROLES = ['admin', 'editor', 'viewer'];

export const PERMISSIONS = {
  EDIT_CODE: 'EDIT_CODE',
  CREATE_FILE: 'CREATE_FILE',
  DELETE_FILE: 'DELETE_FILE',
  RESTORE_VERSION: 'RESTORE_VERSION',
  MANAGE_MEMBERS: 'MANAGE_MEMBERS',
  CHANGE_ROLES: 'CHANGE_ROLES',
  MANAGE_SETTINGS: 'MANAGE_SETTINGS',
  SEND_CHAT: 'SEND_CHAT',
  USE_AI: 'USE_AI',
  ADD_COMMENTS: 'ADD_COMMENTS'
};

export const ROLE_PERMISSIONS = {
  owner: [
    PERMISSIONS.EDIT_CODE,
    PERMISSIONS.CREATE_FILE,
    PERMISSIONS.DELETE_FILE,
    PERMISSIONS.RESTORE_VERSION,
    PERMISSIONS.MANAGE_MEMBERS,
    PERMISSIONS.CHANGE_ROLES,
    PERMISSIONS.MANAGE_SETTINGS,
    PERMISSIONS.SEND_CHAT,
    PERMISSIONS.USE_AI,
    PERMISSIONS.ADD_COMMENTS
  ],
  admin: [
    PERMISSIONS.EDIT_CODE,
    PERMISSIONS.CREATE_FILE,
    PERMISSIONS.DELETE_FILE,
    PERMISSIONS.RESTORE_VERSION,
    PERMISSIONS.MANAGE_MEMBERS,
    PERMISSIONS.CHANGE_ROLES,
    PERMISSIONS.SEND_CHAT,
    PERMISSIONS.USE_AI,
    PERMISSIONS.ADD_COMMENTS
  ],
  editor: [
    PERMISSIONS.EDIT_CODE,
    PERMISSIONS.CREATE_FILE,
    PERMISSIONS.RESTORE_VERSION,
    PERMISSIONS.SEND_CHAT,
    PERMISSIONS.USE_AI,
    PERMISSIONS.ADD_COMMENTS
  ],
  viewer: [
    PERMISSIONS.SEND_CHAT,
    PERMISSIONS.ADD_COMMENTS
  ]
};

export function hasPermission(role, permission) {
  if (!role || !Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role)) {
    return false;
  }
  return ROLE_PERMISSIONS[role].includes(permission);
}

export const ALLOWED_LANGUAGES = [
  'javascript',
  'typescript',
  'python',
  'html',
  'css',
  'json',
  'markdown',
  'go',
  'cpp',
  'bash',
  'plaintext'
];

const safeItemName = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(120, 'Name must be 120 characters or fewer')
  .refine((val) => !val.includes('/') && !val.includes('\\'), 'Name cannot contain slashes')
  .refine((val) => !val.includes('\0'), 'Name contains invalid characters')
  .refine((val) => val !== '.' && val !== '..' && !val.includes('..'), 'Invalid relative path segment');

export const loginSchema = z.object({
  email: z.string().trim().email('Valid email is required').max(254),
  password: z.string().min(1, 'Password is required').max(128)
});

export const registerSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80, 'Name must be 80 characters or fewer'),
  email: z.string().trim().email('Valid email is required').max(254),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be 128 characters or fewer')
    .regex(/[A-Za-z]/, 'Password must contain at least one letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
  inviteCode: z.string().trim().max(64).optional()
});

export const joinWorkspaceSchema = z.object({
  inviteCode: z.string().trim().min(1, 'Invite code is required').max(64)
});

export const changeRoleSchema = z.object({
  newRole: z.enum(ASSIGNABLE_ROLES)
});

export const createItemSchema = z.object({
  name: safeItemName,
  isFolder: z.boolean().optional().default(false),
  parentId: z.string().trim().max(120).nullable().optional(),
  language: z.enum(ALLOWED_LANGUAGES).optional(),
  content: z.string().max(500_000, 'File content exceeds 500KB limit').optional()
});

export const renameItemSchema = z.object({
  newName: safeItemName
});

export const updateFileSchema = z.object({
  content: z.string().max(500_000, 'File content exceeds 500KB limit'),
  language: z.enum(ALLOWED_LANGUAGES).optional(),
  commitMessage: z.string().trim().max(200).optional()
});

export const restoreVersionSchema = z.object({
  versionId: z.string().trim().min(1, 'versionId is required').max(120)
});

export const executeSchema = z.object({
  code: z.string().max(100_000, 'Code exceeds 100KB execution limit'),
  language: z.string().trim().max(32).optional(),
  filename: z.string().trim().max(120).optional()
});

export const chatSchema = z.object({
  text: z.string().trim().min(1, 'Message cannot be empty').max(2000, 'Message exceeds 2000 characters'),
  codeSnippet: z.string().max(1000, 'Code snippet exceeds 1000 characters').nullable().optional()
});

export const commentSchema = z.object({
  line: z.coerce.number().int().min(1).max(100_000).default(1),
  text: z.string().trim().min(1, 'Comment cannot be empty').max(1000, 'Comment exceeds 1000 characters')
});

export const updateCommentSchema = z.object({
  resolved: z.boolean().optional(),
  text: z.string().trim().min(1).max(1000).optional()
}).refine((val) => val.resolved !== undefined || val.text !== undefined, 'Provide resolved or text to update');

export const aiExplainSchema = z.object({
  code: z.string().min(1, 'Code is required').max(50_000),
  language: z.string().trim().max(32).optional()
});

export const aiGenerateSchema = z.object({
  prompt: z.string().trim().min(1, 'Prompt is required').max(4000),
  language: z.string().trim().max(32).optional()
});

export const aiRefactorSchema = z.object({
  code: z.string().min(1, 'Code is required').max(50_000),
  language: z.string().trim().max(32).optional()
});

export const aiChatSchema = z.object({
  message: z.string().trim().min(1, 'Message is required').max(4000),
  activeFile: z.string().trim().max(200).optional(),
  code: z.string().max(50_000).optional()
});

export function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const firstIssue = result.error.issues[0];
      return res.status(400).json({
        error: firstIssue?.message || 'Invalid request payload',
        details: result.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }))
      });
    }
    req.validatedBody = result.data;
    next();
  };
}
