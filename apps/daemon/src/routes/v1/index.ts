import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Express, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import {
  getConversation,
  getProject,
  insertConversation,
  insertProject,
  listConversations,
  listMessages,
  listProjects,
  updateProject,
} from '../../db.js';
import { projectChatArtifactRefs } from '../../chat-artifacts/refs.js';
import type { ProjectPreviewScopeDeps } from '../../server-context.js';
import { ensureProject, listFiles, mimeFor, resolveProjectFilePath, writeProjectFile } from '../../projects.js';
import type { V1Grant } from '@open-design/contracts';
import {
  bearerToken,
  createRequireDeviceToken,
  mobileOidcConfigFromEnv,
  requireHostApproval,
  verifyOidcOwner,
  type MobileOidcConfig,
} from '../../http/mobile-auth.js';
import {
  approveMobileDevice,
  createMobileDeviceEnrollment,
  getMobileDevice,
  issueMobileDeviceToken,
  listMobileDevices,
  revokeMobileDevice,
  type MobileDeviceRow,
} from '../../services/mobile-devices.js';

export interface MobileV1Deps {
  db: any;
  design: { runs: any; getAppVersion(): string };
  paths: { PROJECTS_DIR: string };
  http: { sendApiError: (res: Response, status: number, code: string, message: string, details?: Record<string, unknown>) => void };
  createRun?: (req: Request, res: Response) => Promise<unknown>;
  oidc?: MobileOidcConfig | null;
  instanceId?: string;
  verifyOwner?: (token: string) => Promise<{ sub: string } | null>;
  previewScopes?: ProjectPreviewScopeDeps;
  catalogs?: {
    detectAgents?: () => Promise<any[]>;
    listAllSkills?: () => Promise<any[]>;
    listAllDesignTemplates?: () => Promise<any[]>;
    listAllDesignSystems?: () => Promise<any[]>;
    listPromptTemplates?: () => Promise<any[]>;
    listInstalledPlugins?: () => any[];
  };
}

const GRANTS: V1Grant[] = [
  'projects:read', 'projects:write', 'runs:read', 'runs:start', 'runs:control',
  'files:read', 'files:write',
];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 8, fileSize: 25 * 1024 * 1024, fields: 4 },
});

function err(deps: MobileV1Deps, res: Response, status: number, code: string, message: string) {
  deps.http.sendApiError(res, status, code, message);
}

function isPersonalProject(db: any, projectId: string): boolean {
  const row = db.prepare(`SELECT visibility FROM workspace_projects WHERE project_id = ?`).get(projectId);
  return !row || row.visibility === 'personal';
}

function requirePersonalProject(deps: MobileV1Deps, res: Response, projectId: string) {
  const project = getProject(deps.db, projectId);
  if (!project || !isPersonalProject(deps.db, projectId)) {
    err(deps, res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    return null;
  }
  return project;
}

function activeRunFor(deps: MobileV1Deps, projectId: string) {
  try {
    const runs = deps.design.runs.list({ projectId });
    const active = runs.filter((run: any) => !deps.design.runs.isTerminal(run.status));
    if (!active.length) return null;
    active.sort((a: any, b: any) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return { id: active[0].id, status: active[0].status };
  } catch {
    return null;
  }
}

function summary(deps: MobileV1Deps, project: any) {
  const conversations = listConversations(deps.db, project.id);
  return {
    id: project.id,
    name: project.name,
    kind: project.metadata?.kind ?? null,
    updatedAt: Number(project.updatedAt),
    revision: Number(project.updatedAt),
    defaultConversationId: conversations[0]?.id ?? null,
    activeRun: activeRunFor(deps, project.id),
  };
}

function encodeCursor(updatedAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(raw: string | undefined): { updatedAt: number; id: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as any;
    if (typeof parsed.updatedAt !== 'number' || typeof parsed.id !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function devicePublic(device: MobileDeviceRow) {
  return {
    id: device.id,
    label: device.label,
    status: device.expiresAt <= Date.now() && device.status === 'pending' ? 'expired' as const : device.status,
    comparisonCode: device.status === 'pending' ? device.comparisonCode : null,
    createdAt: device.createdAt,
    approvedAt: device.approvedAt,
    expiresAt: device.expiresAt,
    lastSeenAt: device.lastSeenAt,
  };
}

export function registerMobileV1Routes(app: Express, deps: MobileV1Deps): void {
  const oidc = deps.oidc === undefined ? mobileOidcConfigFromEnv() : deps.oidc;
  const verifyOwner = deps.verifyOwner ?? ((token: string) =>
    oidc ? verifyOidcOwner(oidc, token) : Promise.resolve(null));
  const requireDevice = createRequireDeviceToken(deps.db);
  const instanceId = deps.instanceId ?? 'open-design-local';

  async function authenticateEnrollment(req: Request, res: Response): Promise<string | null> {
    if (!oidc) {
      err(deps, res, 503, 'MOBILE_AUTH_NOT_CONFIGURED', 'mobile device enrollment is not configured');
      return null;
    }
    const owner = await verifyOwner(bearerToken(req) ?? '');
    if (!owner) {
      err(deps, res, 401, 'OIDC_TOKEN_INVALID', 'a valid owner access token is required');
      return null;
    }
    return owner.sub;
  }

  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json({
      openapi: '3.1.0',
      info: { title: 'OpenDesign Mobile API', version: '1.0.0' },
      servers: [{ url: '/' }],
      paths: {
        '/api/v1/bootstrap': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Instance bootstrap' } } } },
        '/api/v1/workspaces': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Personal workspaces' } } } },
        '/api/v1/devices': {
          post: { security: [{ oidcToken: [] }], responses: { '201': { description: 'Pending device enrollment' } } },
          get: { security: [{ hostApproval: [] }], responses: { '200': { description: 'Device grants' } } },
        },
        '/api/v1/devices/{id}': { get: { security: [{ oidcToken: [] }], responses: { '200': { description: 'Enrollment status; issues the device token once after approval' } } }, delete: { security: [{ hostApproval: [] }], responses: { '200': { description: 'Revoke device' } } } },
        '/api/v1/devices/{id}/approve': { post: { security: [{ hostApproval: [] }], responses: { '200': { description: 'Approve pending device' } } } },
        '/api/v1/projects': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Paged personal projects' } } }, post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Create project' } } } },
        '/api/v1/projects/{id}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Project detail' } } }, patch: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Rename or set pendingPrompt only' } } } },
        '/api/v1/projects/{id}/conversations': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Conversations' } } }, post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Create an empty conversation' } } } },
        '/api/v1/projects/{id}/conversations/{cid}/messages': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Conversation transcript' } } } },
        '/api/v1/projects/{id}/files': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Project files' } } }, post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Upload files' } } } },
        '/api/v1/projects/{id}/files/{path}/content': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'File bytes with Range support' } } } },
        '/api/v1/projects/{id}/runs': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Project runs' } } } },
        '/api/v1/agents': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Detected agents (host paths omitted)' } } } },
        '/api/v1/catalog/{kind}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Catalog list: skills, design-templates, design-systems, prompt-templates, plugins' } } } },
        '/api/v1/projects/{id}/conversations/{cid}/messages/{mid}/artifacts': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Message artifact refs' } } } },
        '/api/v1/projects/{id}/preview': { post: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Mint an isolated preview scope' } } } },
        '/api/v1/projects/{id}/preview/{scope}/renew': { post: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Renew a preview scope' } } } },
        '/api/v1/runs': { post: { security: [{ deviceToken: [] }], responses: { '202': { description: 'Start a run' } } } },
        '/api/v1/runs/{id}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Run status' } } } },
        '/api/v1/runs/{id}/events': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'SSE run events' } } } },
        '/api/v1/runs/{id}/cancel': { post: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Cancel run' } } } },
      },
      components: {
        securitySchemes: {
          deviceToken: { type: 'http', scheme: 'bearer', description: 'Revocable approved device grant token (odm_...)' },
          oidcToken: { type: 'http', scheme: 'bearer', description: 'Authentik owner access token, used only during enrollment' },
          hostApproval: { type: 'http', scheme: 'bearer', description: 'Loopback peer or daemon API token' },
        },
      },
    });
  });

  // Device enrollment: OIDC owner token in, revocable device grant out.
  app.post('/api/v1/devices', async (req, res) => {
    const ownerSub = await authenticateEnrollment(req, res);
    if (!ownerSub) return;
    const label = typeof req.body?.label === 'string' && req.body.label.trim() ? req.body.label.trim() : 'Unnamed device';
    const device = createMobileDeviceEnrollment(deps.db, { ownerSub, label });
    res.status(201).json(devicePublic(device));
  });

  app.get('/api/v1/devices/:id', async (req, res) => {
    const ownerSub = await authenticateEnrollment(req, res);
    if (!ownerSub) return;
    const device = getMobileDevice(deps.db, String(req.params.id));
    if (!device || device.ownerSub !== ownerSub) {
      return err(deps, res, 404, 'DEVICE_NOT_FOUND', 'device not found');
    }
    if (device.status === 'approved' && device.tokenIssuedAt == null) {
      const issued = issueMobileDeviceToken(deps.db, device.id);
      if (issued) return res.json({ ...devicePublic(issued.device), deviceToken: issued.deviceToken });
    }
    res.json(devicePublic(device));
  });

  app.post('/api/v1/devices/:id/approve', requireHostApproval, (req, res) => {
    const device = approveMobileDevice(deps.db, String(req.params.id));
    if (!device) return err(deps, res, 404, 'DEVICE_NOT_FOUND', 'pending device not found');
    res.json(devicePublic(device));
  });

  app.get('/api/v1/devices', requireHostApproval, (req, res) => {
    if (!oidc) return err(deps, res, 503, 'MOBILE_AUTH_NOT_CONFIGURED', 'mobile device enrollment is not configured');
    res.json({ items: listMobileDevices(deps.db, oidc.ownerSub).map(devicePublic) });
  });

  app.delete('/api/v1/devices/:id', requireHostApproval, (req, res) => {
    const device = revokeMobileDevice(deps.db, String(req.params.id));
    if (!device) return err(deps, res, 404, 'DEVICE_NOT_FOUND', 'device not found');
    res.json(devicePublic(device));
  });

  app.get('/api/v1/bootstrap', requireDevice, (_req, res) => {
    res.json({
      apiVersion: 'v1',
      instanceId,
      serverTime: Date.now(),
      ownerConfigured: Boolean(oidc),
      grants: GRANTS,
      features: { generation: Boolean(deps.createRun), uploads: true, previews: Boolean(deps.previewScopes), exports: false },
      uploadConstraints: { maxFilesPerRequest: 8, maxFileBytes: 25 * 1024 * 1024 },
    });
  });

  app.get('/api/v1/workspaces', requireDevice, (_req, res) => {
    res.json({ items: [{ id: 'personal', kind: 'personal' }] });
  });

  app.get('/api/v1/agents', requireDevice, async (_req, res) => {
    if (!deps.catalogs?.detectAgents) return err(deps, res, 503, 'CATALOG_UNAVAILABLE', 'agent catalog is not wired');
    const agents = await deps.catalogs.detectAgents().catch(() => []);
    const items = agents.map((agent: any) => {
      const { path: _path, diagnostics: _diagnostics, ...safe } = agent;
      return safe;
    });
    res.json({ items, nextCursor: null, hasMore: false });
  });

  app.get('/api/v1/catalog/:kind', requireDevice, async (req, res) => {
    const kind = String(req.params.kind);
    const catalogs = deps.catalogs;
    const stripBodyAndDir = (entry: any) => {
      const { body, dir, ...safe } = entry;
      return { ...safe, hasBody: Boolean(body) };
    };
    let items: any[] | null = null;
    if (kind === 'skills' && catalogs?.listAllSkills) items = (await catalogs.listAllSkills()).map(stripBodyAndDir);
    else if (kind === 'design-templates' && catalogs?.listAllDesignTemplates) items = (await catalogs.listAllDesignTemplates()).map(stripBodyAndDir);
    else if (kind === 'design-systems' && catalogs?.listAllDesignSystems) {
      items = (await catalogs.listAllDesignSystems()).map((entry: any) => {
        const { body, workspaceId, provenance, ...safe } = entry;
        return safe;
      });
    } else if (kind === 'prompt-templates' && catalogs?.listPromptTemplates) {
      items = (await catalogs.listPromptTemplates()).map(({ prompt, ...safe }: any) => safe);
    } else if (kind === 'plugins' && catalogs?.listInstalledPlugins) {
      items = catalogs.listInstalledPlugins().map((entry: any) => {
        const { fsPath, resolvedSource, resolvedRef, ...safe } = entry;
        return safe;
      });
    } else if (['skills', 'design-templates', 'design-systems', 'prompt-templates', 'plugins'].includes(kind)) {
      return err(deps, res, 503, 'CATALOG_UNAVAILABLE', 'catalog is not wired');
    } else {
      return err(deps, res, 400, 'BAD_REQUEST', 'unknown catalog kind');
    }
    res.json({ items, nextCursor: null, hasMore: false });
  });

  app.patch('/api/v1/projects/:id', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const body = req.body ?? {};
    const allowed = ['name', 'pendingPrompt'];
    const rejected = Object.keys(body).filter((key) => !allowed.includes(key));
    if (rejected.length) return err(deps, res, 400, 'BAD_REQUEST', `only ${allowed.join(' and ')} may be changed via v1`);
    const patch: Record<string, unknown> = { updatedAt: Date.now() };
    if ('name' in body) {
      if (typeof body.name !== 'string' || !body.name.trim()) return err(deps, res, 400, 'BAD_REQUEST', 'name must be a non-empty string');
      patch.name = body.name.trim();
    }
    if ('pendingPrompt' in body) {
      if (body.pendingPrompt !== null && typeof body.pendingPrompt !== 'string') {
        return err(deps, res, 400, 'BAD_REQUEST', 'pendingPrompt must be a string or null');
      }
      patch.pendingPrompt = body.pendingPrompt;
    }
    if (!('name' in patch) && !('pendingPrompt' in patch)) return err(deps, res, 400, 'BAD_REQUEST', 'nothing to update');
    const updated = updateProject(deps.db, project.id, patch);
    if (!updated) return err(deps, res, 500, 'INTERNAL_ERROR', 'failed to update project');
    res.json({
      ...summary(deps, updated),
      createdAt: Number(updated.createdAt),
      skillId: updated.skillId ?? null,
      designSystemId: updated.designSystemId ?? null,
      pendingPrompt: updated.pendingPrompt ?? null,
      entryFile: null,
    });
  });

  app.post('/api/v1/projects/:id/conversations', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const body = req.body ?? {};
    if ('seedFromConversationId' in body || 'forkAfterMessageId' in body || 'seedMessages' in body) {
      return err(deps, res, 400, 'BAD_REQUEST', 'v1 conversation creation creates an empty conversation only');
    }
    if (body.sessionMode && !['design', 'chat', 'plan'].includes(body.sessionMode)) {
      return err(deps, res, 400, 'BAD_REQUEST', 'sessionMode must be design, chat or plan');
    }
    const now = Date.now();
    const conversation = insertConversation(deps.db, {
      id: `conv_${randomUUID()}`,
      projectId: project.id,
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : null,
      sessionMode: body.sessionMode ?? 'design',
      createdAt: now,
      updatedAt: now,
    });
    if (!conversation) return err(deps, res, 500, 'INTERNAL_ERROR', 'failed to create conversation');
    res.status(201).json({
      id: conversation.id,
      projectId: conversation.projectId,
      title: conversation.title ?? null,
      sessionMode: conversation.sessionMode ?? 'design',
      messageCount: 0,
      createdAt: Number(conversation.createdAt),
      updatedAt: Number(conversation.updatedAt),
    });
  });

  app.get('/api/v1/projects/:id/conversations/:cid/messages/:mid/artifacts', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const conversation = getConversation(deps.db, String(req.params.cid));
    if (!conversation || conversation.projectId !== project.id) {
      return err(deps, res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
    }
    const message = deps.db.prepare(`SELECT id FROM messages WHERE id = ? AND conversation_id = ?`)
      .get(String(req.params.mid), conversation.id);
    if (!message) return err(deps, res, 404, 'MESSAGE_NOT_FOUND', 'message not found');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items: projectChatArtifactRefs(deps.db, project.id, String(req.params.mid)) });
  });

  app.post('/api/v1/projects/:id/preview', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    if (!deps.previewScopes) return err(deps, res, 503, 'PREVIEWS_UNAVAILABLE', 'previews are not wired');
    const file = typeof req.body?.file === 'string' ? req.body.file : '';
    if (!file) return err(deps, res, 400, 'BAD_REQUEST', 'file is required');
    let resolved: Awaited<ReturnType<typeof resolveProjectFilePath>>;
    try {
      resolved = await resolveProjectFilePath(deps.paths.PROJECTS_DIR, project.id, file, project.metadata);
    } catch {
      return err(deps, res, 404, 'FILE_NOT_FOUND', 'file not found');
    }
    if (req.body?.revision != null && Number(req.body.revision) !== Number(resolved.mtime)) {
      return err(deps, res, 409, 'REVISION_CONFLICT', 'file changed since the requested revision');
    }
    const scope = deps.previewScopes.mint(project.id, null);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      url: `/api/projects/${encodeURIComponent(project.id)}/preview/${scope}/${encodeURIComponent(resolved.name)}`,
      file: resolved.name,
      revision: Number(resolved.mtime),
      expiresAt: deps.previewScopes.expiresAt(project.id, scope) ?? null,
      opaqueOrigin: true,
    });
  });

  app.post('/api/v1/projects/:id/preview/:scope/renew', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    if (!deps.previewScopes) return err(deps, res, 503, 'PREVIEWS_UNAVAILABLE', 'previews are not wired');
    const scope = String(req.params.scope);
    if (!deps.previewScopes.validate(project.id, scope)) {
      return err(deps, res, 410, 'PREVIEW_EXPIRED', 'preview scope is expired or unknown');
    }
    const expiresAt = deps.previewScopes.renew(project.id, scope);
    res.json({ expiresAt: expiresAt ?? null });
  });

  app.get('/api/v1/projects', requireDevice, (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    const cursor = decodeCursor(typeof req.query.cursor === 'string' ? req.query.cursor : undefined);
    if (typeof req.query.cursor === 'string' && !cursor) {
      return err(deps, res, 400, 'BAD_REQUEST', 'invalid cursor');
    }
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const personal = listProjects(deps.db)
      .filter((project: any) => isPersonalProject(deps.db, project.id))
      .filter((project: any) => !q || String(project.name ?? '').toLowerCase().includes(q));
    const after = cursor
      ? personal.filter((project: any) =>
          Number(project.updatedAt) < cursor.updatedAt ||
          (Number(project.updatedAt) === cursor.updatedAt && String(project.id) > cursor.id))
      : personal;
    const page = after.slice(0, limit);
    const last = page[page.length - 1];
    res.json({
      items: page.map((project: any) => summary(deps, project)),
      nextCursor: after.length > limit && last ? encodeCursor(Number(last.updatedAt), String(last.id)) : null,
      hasMore: after.length > limit,
    });
  });

  app.post('/api/v1/projects', requireDevice, async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return err(deps, res, 400, 'BAD_REQUEST', 'name is required');
    const kinds = ['prototype', 'deck', 'template', 'other', 'brand', 'image', 'video', 'audio'];
    const kind = kinds.includes(req.body?.kind) ? req.body.kind : 'other';
    const now = Date.now();
    const id = `proj_${randomUUID()}`;
    const project = insertProject(deps.db, {
      id,
      name,
      skillId: typeof req.body?.skillId === 'string' ? req.body.skillId : null,
      designSystemId: typeof req.body?.designSystemId === 'string' ? req.body.designSystemId : null,
      pendingPrompt: typeof req.body?.pendingPrompt === 'string' ? req.body.pendingPrompt : null,
      metadata: { kind },
      customInstructions: null,
      createdAt: now,
      updatedAt: now,
    });
    if (!project) return err(deps, res, 500, 'INTERNAL_ERROR', 'failed to create project');
    await ensureProject(deps.paths.PROJECTS_DIR, id, { kind });
    const conversation = insertConversation(deps.db, {
      id: `conv_${randomUUID()}`,
      projectId: id,
      title: null,
      sessionMode: ['chat', 'plan'].includes(req.body?.sessionMode) ? req.body.sessionMode : 'design',
      createdAt: now,
      updatedAt: now,
    });
    res.status(201).json({
      ...summary(deps, project),
      createdAt: Number(project.createdAt),
      skillId: project.skillId ?? null,
      designSystemId: project.designSystemId ?? null,
      pendingPrompt: project.pendingPrompt ?? null,
      entryFile: null,
      conversationId: conversation?.id ?? null,
    });
  });

  app.get('/api/v1/projects/:id', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    res.json({
      ...summary(deps, project),
      createdAt: Number(project.createdAt),
      skillId: project.skillId ?? null,
      designSystemId: project.designSystemId ?? null,
      pendingPrompt: project.pendingPrompt ?? null,
      entryFile: null,
    });
  });

  app.get('/api/v1/projects/:id/conversations', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const items = listConversations(deps.db, project.id).map((conversation: any) => ({
      id: conversation.id,
      projectId: conversation.projectId,
      title: conversation.title ?? null,
      sessionMode: conversation.sessionMode ?? 'design',
      messageCount: Number(conversation.messageCount ?? 0),
      createdAt: Number(conversation.createdAt),
      updatedAt: Number(conversation.updatedAt),
    }));
    res.json({ items, nextCursor: null, hasMore: false });
  });

  app.get('/api/v1/projects/:id/conversations/:cid/messages', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const conversation = getConversation(deps.db, String(req.params.cid));
    if (!conversation || conversation.projectId !== project.id) {
      return err(deps, res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
    }
    const items = listMessages(deps.db, conversation.id).map((message: any) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      agentId: message.agentId ?? null,
      runId: message.runId ?? null,
      runStatus: message.runStatus ?? null,
      resultDeliveryState: message.resultDeliveryState ?? null,
      createdAt: Number(message.createdAt),
      startedAt: message.startedAt == null ? null : Number(message.startedAt),
      endedAt: message.endedAt == null ? null : Number(message.endedAt),
      position: Number(message.position),
    }));
    res.json({ items, nextCursor: null, hasMore: false });
  });

  app.get('/api/v1/projects/:id/files', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const files = await listFiles(deps.paths.PROJECTS_DIR, project.id, { metadata: project.metadata });
    res.json({
      items: files.map((file: any) => ({
        id: file.path ?? file.name,
        path: file.path ?? file.name,
        name: file.name,
        mime: mimeFor(file.path ?? file.name),
        size: Number(file.size ?? 0),
        mtime: Number(file.mtime),
        revision: Number(file.mtime),
      })),
      nextCursor: null,
      hasMore: false,
    });
  });

  app.post('/api/v1/projects/:id/files', requireDevice, upload.array('files', 8), async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const files = (req as any).files as Express.Multer.File[] | undefined;
    if (!files?.length) return err(deps, res, 400, 'BAD_REQUEST', 'no files uploaded');
    const folder = typeof (req.body as any)?.folder === 'string' ? (req.body as any).folder.replace(/^\/+|\/+$/g, '') : '';
    const items: any[] = [];
    const failures: any[] = [];
    for (const file of files) {
      const safeName = file.originalname.replace(/\\/g, '/').split('/').pop() || 'upload';
      const rel = folder ? `${folder}/${safeName}` : safeName;
      try {
        const written = await writeProjectFile(deps.paths.PROJECTS_DIR, project.id, rel, file.buffer, { overwrite: true }, project.metadata);
        items.push({
          id: rel,
          path: rel,
          name: safeName,
          mime: file.mimetype || mimeFor(rel),
          size: file.size,
          mtime: Number(written?.mtime ?? Date.now()),
          revision: Number(written?.mtime ?? Date.now()),
          attachmentId: rel,
        });
      } catch (error: any) {
        failures.push({ name: file.originalname, error: error?.message ?? 'upload failed' });
      }
    }
    res.status(items.length ? 201 : 400).json({ items, failures });
  });

  app.get(/^\/api\/v1\/projects\/([^/]+)\/files\/(.+)\/content$/, requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, decodeURIComponent(req.params[0] ?? ''));
    if (!project) return;
    const rawPath = decodeURIComponent(req.params[1] ?? '');
    let resolved: Awaited<ReturnType<typeof resolveProjectFilePath>>;
    try {
      resolved = await resolveProjectFilePath(deps.paths.PROJECTS_DIR, project.id, rawPath, project.metadata);
    } catch {
      return err(deps, res, 404, 'FILE_NOT_FOUND', 'file not found');
    }
    const info = await stat(resolved.filePath).catch(() => null);
    if (!info) return err(deps, res, 404, 'FILE_NOT_FOUND', 'file not found');
    res.setHeader('Content-Type', resolved.mime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', `"${resolved.mtime}-${resolved.size}"`);
    const range = typeof req.headers.range === 'string' ? req.headers.range : null;
    const match = range?.match(/^bytes=(\d*)-(\d*)$/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Number(match[2]) : info.size - 1;
      if (start >= info.size || end < start) {
        res.setHeader('Content-Range', `bytes */${info.size}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${info.size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      return createReadStream(resolved.filePath, { start, end }).pipe(res);
    }
    res.setHeader('Content-Length', String(info.size));
    createReadStream(resolved.filePath).pipe(res);
  });

  app.get('/api/v1/projects/:id/runs', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const runs = deps.design.runs.list({ projectId: project.id });
    res.json({ items: runs.map((run: any) => deps.design.runs.statusBody(run)), nextCursor: null, hasMore: false });
  });

  app.post('/api/v1/runs', requireDevice, async (req, res) => {
    if (!deps.createRun) return err(deps, res, 503, 'RUN_CREATION_UNAVAILABLE', 'run creation is not wired');
    const body = req.body ?? {};
    const required = ['projectId', 'conversationId', 'clientRequestId', 'message'];
    if (required.some((key) => typeof body[key] !== 'string' || !body[key])) {
      return err(deps, res, 400, 'BAD_REQUEST', 'projectId, conversationId, clientRequestId and message are required');
    }
    const project = requirePersonalProject(deps, res, body.projectId);
    if (!project) return;
    const conversation = getConversation(deps.db, body.conversationId);
    if (!conversation || conversation.projectId !== project.id) {
      return err(deps, res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
    }
    req.body = {
      projectId: body.projectId,
      conversationId: body.conversationId,
      clientRequestId: body.clientRequestId,
      message: body.message,
      ...(typeof body.agentId === 'string' ? { agentId: body.agentId } : {}),
      ...(body.sessionMode ? { sessionMode: body.sessionMode } : {}),
      ...(Array.isArray(body.skillIds) ? { skillIds: body.skillIds } : {}),
      ...(Array.isArray(body.attachmentIds) ? { attachments: body.attachmentIds } : {}),
      ...(typeof body.locale === 'string' ? { locale: body.locale } : {}),
    };
    await deps.createRun(req, res);
  });

  function loadAuthorizedRun(req: Request, res: Response) {
    const run = deps.design.runs.get(String(req.params.id));
    if (!run) {
      err(deps, res, 404, 'RUN_NOT_FOUND', 'run not found');
      return null;
    }
    if (run.projectId && !isPersonalProject(deps.db, run.projectId)) {
      err(deps, res, 404, 'RUN_NOT_FOUND', 'run not found');
      return null;
    }
    return run;
  }

  app.get('/api/v1/runs/:id', requireDevice, (req, res) => {
    const run = loadAuthorizedRun(req, res);
    if (run) res.json(deps.design.runs.statusBody(run));
  });

  app.get('/api/v1/runs/:id/events', requireDevice, (req, res) => {
    const run = loadAuthorizedRun(req, res);
    if (run) deps.design.runs.stream(run, req, res);
  });

  app.post('/api/v1/runs/:id/cancel', requireDevice, async (req, res) => {
    const run = loadAuthorizedRun(req, res);
    if (!run) return;
    res.json(await deps.design.runs.cancel(run, 'user_stop'));
  });

  void (null as unknown as NextFunction);
}