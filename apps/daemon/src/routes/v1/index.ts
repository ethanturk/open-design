import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  deletePreviewComment,
  ensureWorkspaceProject,
  getConversation,
  getProject,
  getRoutine,
  insertConversation,
  insertProject,
  listConversations,
  listMessages,
  listPreviewComments,
  listProjects,
  listRoutines,
  markFileCommentsSeen,
  markProjectCommentsRead,
  updatePreviewCommentStatus,
  updateRoutine,
  upsertPreviewComment,
  updateProject,
} from '../../db.js';
import { projectChatArtifactRefs } from '../../chat-artifacts/refs.js';
import {
  AUDIO_MODELS_BY_KIND,
  IMAGE_MODELS,
  MEDIA_PROVIDERS,
  VIDEO_MODELS,
} from '../../media/models.js';
import { listMediaTasksByProject } from '../../media/tasks.js';
import { listBrandSummaries, readBrandDetail } from '../../brands/index.js';
import { getLibraryAsset, listLibraryAssets } from '../../library-store.js';
import { resolveAssetBytesPath } from '../../library.js';
import { buildMemoryTree } from '../../memory.js';
import { listLiveArtifacts } from '../../live-artifacts/store.js';
import { refreshLiveArtifact } from '../../live-artifacts/refresh-service.js';
import { readAppConfig, writeAppConfig } from '../../app-config.js';
import {
  listProjectFileVersions,
  readProjectFileVersion,
} from '../../project-file-versions.js';
import {
  createExportJob,
  deleteExportJob,
  getExportJob,
  updateExportJob,
} from '../../services/export-jobs.js';
import type { ProjectPreviewScopeDeps } from '../../server-context.js';
import {
  buildProjectArchive,
  deleteProjectFile,
  ensureProject,
  ensureProjectSubdir,
  listFiles,
  mimeFor,
  renameProjectFile,
  resolveProjectFilePath,
  searchProjectFiles,
  writeProjectFile,
} from '../../projects.js';
import type { V1Grant } from '@open-design/contracts';
import {
  bearerToken,
  createRequireDeviceToken,
  isLoopbackPeer,
  mobileOidcConfigFromEnv,
  requireHostApproval,
  verifyOidcOwner,
  type MobileOidcConfig,
} from '../../http/mobile-auth.js';
import {
  apiTokenAuthorizationMatches,
  apiTokenFromEnv,
} from '../../api-token-auth.js';
import {
  approveMobileDevice,
  createMobileDeviceEnrollment,
  getMobileDevice,
  issueMobileDeviceToken,
  listMobileDevices,
  revokeMobileDevice,
  type MobileDeviceRow,
} from '../../services/mobile-devices.js';
import {
  createMobileApiKey,
  listMobileApiKeys,
  publicApiKey,
  revokeMobileApiKey,
} from '../../services/mobile-api-keys.js';

export interface MobileV1Deps {
  db: any;
  design: { runs: any; getAppVersion(): string };
  paths: { PROJECTS_DIR: string };
  http: {
    sendApiError: (res: Response, status: number, code: string, message: string, details?: Record<string, unknown>) => void;
    isLocalSameOrigin?: (req: Request, port: number | string | null | undefined) => boolean;
    resolvedPortRef?: { current: number | string | null | undefined };
  };
  createRun?: (req: Request, res: Response) => Promise<unknown>;
  oidc?: MobileOidcConfig | null;
  instanceId?: string;
  verifyOwner?: (token: string) => Promise<{ sub: string } | null>;
  previewScopes?: ProjectPreviewScopeDeps;
  exportDir?: string;
  renderPdf?: (input: { projectId: string; fileName: string; metadata: any }) => Promise<Buffer>;
  brandsRoot?: string;
  generationJobs?: {
    start: (input: Record<string, unknown>) => any;
    get: (id: string) => any | null;
  };
  routineService?: {
    runNow: (routineId: string) => Promise<any>;
    rescheduleOne: (routineId: string) => void;
  };
  dataDir?: string;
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
  'files:read', 'files:write', 'comments:write', 'exports:create',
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
  return row?.visibility === 'personal';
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

  // Key management: host approval (loopback/API token) or a same-origin
  // browser request from the daemon-served UI.
  const requireHostOrLocal: express.RequestHandler = (req, res, next) => {
    if (isLoopbackPeer(req as { socket?: { remoteAddress?: string } })) return next();
    const token = apiTokenFromEnv();
    const header = req.headers.authorization;
    if (token && typeof header === 'string' && apiTokenAuthorizationMatches(header, token)) {
      return next();
    }
    if (deps.http.isLocalSameOrigin?.(req, deps.http.resolvedPortRef?.current)) return next();
    res.status(403).json({
      error: { code: 'HOST_APPROVAL_REQUIRED', message: 'API key management requires the local host or the web UI' },
    });
  };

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
        '/api/v1/api-keys': { post: { security: [{ hostApproval: [] }], responses: { '201': { description: 'Create API key (raw key returned once)' } } }, get: { security: [{ hostApproval: [] }], responses: { '200': { description: 'List API keys (hashes never exposed)' } } } },
        '/api/v1/api-keys/{id}': { delete: { security: [{ hostApproval: [] }], responses: { '200': { description: 'Revoke API key' } } } },
        '/api/v1/projects': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Paged personal projects' } } }, post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Create project' } } } },
        '/api/v1/projects/{id}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Project detail' } } }, patch: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Rename or set pendingPrompt only' } } } },
        '/api/v1/projects/{id}/conversations': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Conversations' } } }, post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Create an empty conversation' } } } },
        '/api/v1/projects/{id}/conversations/{cid}/messages': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Conversation transcript' } } } },
        '/api/v1/projects/{id}/files': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Project files' } } }, post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Upload files' } } } },
        '/api/v1/projects/{id}/files/{path}/content': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'File bytes with Range support' } } }, put: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Replace file bytes (If-Match for existing files)' } } } },
        '/api/v1/projects/{id}/runs': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Project runs' } } } },
        '/api/v1/agents': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Detected agents (host paths omitted)' } } } },
        '/api/v1/catalog/{kind}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Catalog list: skills, design-templates, design-systems, prompt-templates, plugins' } } } },
        '/api/v1/projects/{id}/conversations/{cid}/messages/{mid}/artifacts': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Message artifact refs' } } } },
        '/api/v1/projects/{id}/preview': { post: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Mint an isolated preview scope' } } } },
        '/api/v1/projects/{id}/preview/{scope}/renew': { post: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Renew a preview scope' } } } },
        '/api/v1/projects/{id}/search': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Bounded project file search' } } } },
        '/api/v1/projects/{id}/files/{path}': { patch: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Rename file (If-Match required)' } } }, delete: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Delete file (If-Match required)' } } } },
        '/api/v1/projects/{id}/files/{path}/versions': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'HTML version history' } } } },
        '/api/v1/projects/{id}/files/{path}/versions/{versionId}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Version content' } } } },
        '/api/v1/projects/{id}/conversations/{cid}/comments': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'List comments' } } }, post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Create or edit comment' } } } },
        '/api/v1/projects/{id}/conversations/{cid}/comments/{commentId}': { patch: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Set comment status (open|resolved)' } } }, delete: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Delete comment' } } } },
        '/api/v1/projects/{id}/comments/read': { put: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Mark comments read' } } } },
        '/api/v1/projects/{id}/conversations/{cid}/comments/revise': { post: { security: [{ deviceToken: [] }], responses: { '202': { description: 'Start a revision run from selected comments' } } } },
        '/api/v1/projects/{id}/exports': { post: { security: [{ deviceToken: [] }], responses: { '202': { description: 'Start a PDF/ZIP export job' } } } },
        '/api/v1/exports/{id}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Export job status' } } } },
        '/api/v1/exports/{id}/download': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Download completed export' } } } },
        '/api/v1/media/models': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Media model registry' } } } },
        '/api/v1/projects/{id}/media/tasks': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Project media tasks' } } } },
        '/api/v1/brands': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Brand summaries' } } } },
        '/api/v1/brands/{id}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Brand detail (whitelisted)' } } } },
        '/api/v1/design-systems/generation-jobs': { post: { security: [{ deviceToken: [] }], responses: { '202': { description: 'Start design-system generation' } } } },
        '/api/v1/design-systems/generation-jobs/{id}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Generation job status' } } } },
        '/api/v1/library/assets': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Library assets' } } } },
        '/api/v1/projects/{id}/library/assets/{assetId}/apply': { post: { security: [{ deviceToken: [] }], responses: { '201': { description: 'Apply library asset into project' } } } },
        '/api/v1/routines': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Routines' } } } },
        '/api/v1/routines/{id}': { patch: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Pause/resume routine (enabled only)' } } } },
        '/api/v1/routines/{id}/run': { post: { security: [{ deviceToken: [] }], responses: { '202': { description: 'Run routine now' } } } },
        '/api/v1/memory/tree': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Memory tree (read-only)' } } } },
        '/api/v1/projects/{id}/live-artifacts': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Live artifacts' } } } },
        '/api/v1/projects/{id}/live-artifacts/{artifactId}/refresh': { post: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Refresh live artifact' } } } },
        '/api/v1/preferences': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Allowlisted preferences' } } }, patch: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Update allowlisted preferences' } } } },
        '/api/v1/runs': { post: { security: [{ deviceToken: [] }], responses: { '202': { description: 'Start a run' } } } },
        '/api/v1/runs/{id}': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Run status' } } } },
        '/api/v1/runs/{id}/events': { get: { security: [{ deviceToken: [] }], responses: { '200': { description: 'SSE run events' } } } },
        '/api/v1/runs/{id}/cancel': { post: { security: [{ deviceToken: [] }], responses: { '200': { description: 'Cancel run' } } } },
      },
      components: {
        securitySchemes: {
          deviceToken: { type: 'http', scheme: 'bearer', description: 'Revocable approved device grant token (odm_...) or personal API key (odk_...)' },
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

  // API keys: host-managed alternative to device enrollment. The raw key is
  // returned exactly once at creation; only its hash is stored.
  app.post('/api/v1/api-keys', requireHostOrLocal, (req, res) => {
    const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
    if (!label) return err(deps, res, 400, 'BAD_REQUEST', 'label is required');
    const expiresAt = typeof req.body?.expiresAt === 'number' && req.body.expiresAt > Date.now()
      ? req.body.expiresAt : null;
    const { key, apiKey } = createMobileApiKey(deps.db, { label, expiresAt });
    res.status(201).json({ ...publicApiKey(key), apiKey });
  });

  app.get('/api/v1/api-keys', requireHostOrLocal, (_req, res) => {
    res.json({ items: listMobileApiKeys(deps.db).map(publicApiKey) });
  });

  app.delete('/api/v1/api-keys/:id', requireHostOrLocal, (req, res) => {
    const key = revokeMobileApiKey(deps.db, String(req.params.id));
    if (!key) return err(deps, res, 404, 'API_KEY_NOT_FOUND', 'api key not found');
    res.json(publicApiKey(key));
  });

  app.get('/api/v1/bootstrap', requireDevice, (_req, res) => {
    res.json({
      apiVersion: 'v1',
      instanceId,
      serverTime: Date.now(),
      ownerConfigured: Boolean(oidc),
      grants: GRANTS,
      features: {
        generation: Boolean(deps.createRun),
        uploads: true,
        previews: Boolean(deps.previewScopes),
        exports: Boolean(deps.exportDir),
        projects: true,
        runs: Boolean(deps.createRun),
        files: true,
        preview: Boolean(deps.previewScopes),
      },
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
      scope,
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
    ensureWorkspaceProject(deps.db, { projectId: id, workspaceId: 'personal', visibility: 'personal' });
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
    if (match && (match[1] || match[2])) {
      let start: number;
      let end: number;
      if (!match[1] && match[2]) {
        // Suffix range: last N bytes.
        const suffix = Number(match[2]);
        if (suffix <= 0) {
          res.setHeader('Content-Range', `bytes */${info.size}`);
          return res.status(416).end();
        }
        start = Math.max(info.size - suffix, 0);
        end = info.size - 1;
      } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
      }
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

  // ---------- Phase 3: search, file edits, versions ----------

  app.get('/api/v1/projects/:id/search', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) return err(deps, res, 400, 'BAD_REQUEST', 'q is required');
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
    const offset = Math.max(Number(req.query.cursor) || 0, 0);
    const pattern = typeof req.query.pattern === 'string' && req.query.pattern ? req.query.pattern : undefined;
    const matches = await searchProjectFiles(deps.paths.PROJECTS_DIR, project.id, q, {
      max: offset + limit + 1,
      pattern,
      metadata: project.metadata,
    }).catch(() => []);
    const page = matches.slice(offset, offset + limit);
    res.json({
      items: page.map((match: any) => ({
        path: match.file ?? match.path,
        line: Number(match.line),
        snippet: String(match.snippet ?? ''),
      })),
      nextCursor: matches.length > offset + limit ? String(offset + limit) : null,
      hasMore: matches.length > offset + limit,
    });
  });

  async function requireIfMatch(req: Request, res: Response, project: any, file: string): Promise<boolean> {
    const ifMatch = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : null;
    if (!ifMatch) {
      err(deps, res, 428, 'PRECONDITION_REQUIRED', 'If-Match with the current file ETag is required');
      return false;
    }
    let resolved: Awaited<ReturnType<typeof resolveProjectFilePath>>;
    try {
      resolved = await resolveProjectFilePath(deps.paths.PROJECTS_DIR, project.id, file, project.metadata);
    } catch {
      err(deps, res, 404, 'FILE_NOT_FOUND', 'file not found');
      return false;
    }
    if (ifMatch.replace(/^"|"$/g, '') !== `${resolved.mtime}-${resolved.size}`) {
      err(deps, res, 412, 'REVISION_CONFLICT', 'file changed since the requested revision');
      return false;
    }
    return true;
  }

  function fileDescriptor(file: any) {
    return {
      id: file.path ?? file.name,
      path: file.path ?? file.name,
      name: file.name,
      mime: file.mime ?? mimeFor(file.path ?? file.name),
      size: Number(file.size ?? 0),
      mtime: Number(file.mtime),
      revision: Number(file.mtime),
    };
  }

  app.patch(/^\/api\/v1\/projects\/([^/]+)\/files\/(.+)$/, requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, decodeURIComponent(req.params[0] ?? ''));
    if (!project) return;
    const file = decodeURIComponent(req.params[1] ?? '');
    if (file.split('/').includes('.file-versions') || file.endsWith('.artifact.json')) {
      return err(deps, res, 400, 'BAD_REQUEST', 'internal file paths are not editable');
    }
    if (!(await requireIfMatch(req, res, project, file))) return;
    const target = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    if (!target) return err(deps, res, 400, 'BAD_REQUEST', 'path is required');
    if (target.split('/').includes('.file-versions')) return err(deps, res, 400, 'BAD_REQUEST', 'invalid target path');
    try {
      const result = await renameProjectFile(deps.paths.PROJECTS_DIR, project.id, file, target, project.metadata);
      res.json({ oldName: file, newName: target, file: fileDescriptor(result.file) });
    } catch (error: any) {
      if (error?.code === 'EEXIST') return err(deps, res, 409, 'FILE_EXISTS', 'target file already exists');
      if (error?.code === 'ENOENT') return err(deps, res, 404, 'FILE_NOT_FOUND', 'file not found');
      err(deps, res, 400, 'BAD_REQUEST', error?.message ?? 'rename failed');
    }
  });

  app.delete(/^\/api\/v1\/projects\/([^/]+)\/files\/(.+)$/, requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, decodeURIComponent(req.params[0] ?? ''));
    if (!project) return;
    const file = decodeURIComponent(req.params[1] ?? '');
    if (file.split('/').includes('.file-versions') || file.endsWith('.artifact.json')) {
      return err(deps, res, 400, 'BAD_REQUEST', 'internal file paths are not deletable');
    }
    if (!(await requireIfMatch(req, res, project, file))) return;
    try {
      await deleteProjectFile(deps.paths.PROJECTS_DIR, project.id, file, project.metadata);
      res.json({ ok: true });
    } catch (error: any) {
      if (error?.code === 'ENOENT') return err(deps, res, 404, 'FILE_NOT_FOUND', 'file not found');
      err(deps, res, 400, 'BAD_REQUEST', error?.message ?? 'delete failed');
    }
  });

  app.put(/^\/api\/v1\/projects\/([^/]+)\/files\/(.+)\/content$/, requireDevice, express.raw({ type: '*/*', limit: '25mb' }), async (req, res) => {
    const project = requirePersonalProject(deps, res, decodeURIComponent(req.params[0] ?? ''));
    if (!project) return;
    const file = decodeURIComponent(req.params[1] ?? '');
    if (file.split('/').includes('.file-versions') || file.endsWith('.artifact.json')) {
      return err(deps, res, 400, 'BAD_REQUEST', 'internal file paths are not editable');
    }
    const exists = await resolveProjectFilePath(deps.paths.PROJECTS_DIR, project.id, file, project.metadata).then(() => true).catch(() => false);
    if (exists && !(await requireIfMatch(req, res, project, file))) return;
    const body = req.body;
    if (!Buffer.isBuffer(body) && typeof body !== 'string') {
      return err(deps, res, 400, 'BAD_REQUEST', 'raw bytes or text body required');
    }
    try {
      const written = await writeProjectFile(deps.paths.PROJECTS_DIR, project.id, file, body, { overwrite: exists }, project.metadata);
      res.json(fileDescriptor(written));
    } catch (error: any) {
      if (error?.code === 'EEXIST') return err(deps, res, 409, 'FILE_EXISTS', 'file already exists');
      err(deps, res, 400, 'BAD_REQUEST', error?.message ?? 'write failed');
    }
  });

  app.get(/^\/api\/v1\/projects\/([^/]+)\/files\/(.+)\/versions$/, requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, decodeURIComponent(req.params[0] ?? ''));
    if (!project) return;
    const file = decodeURIComponent(req.params[1] ?? '');
    if (!file.toLowerCase().endsWith('.html')) return err(deps, res, 400, 'BAD_REQUEST', 'version history is available for HTML files only');
    try {
      const versions = await listProjectFileVersions(deps.paths.PROJECTS_DIR, project.id, file, project.metadata);
      res.json({ items: versions.map((version: any) => ({
        id: version.id,
        version: version.version,
        createdAt: version.createdAt,
        current: Boolean(version.current),
      })), nextCursor: null, hasMore: false });
    } catch {
      err(deps, res, 404, 'FILE_NOT_FOUND', 'file not found');
    }
  });

  app.get(/^\/api\/v1\/projects\/([^/]+)\/files\/(.+)\/versions\/([^/]+)$/, requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, decodeURIComponent(req.params[0] ?? ''));
    if (!project) return;
    const file = decodeURIComponent(req.params[1] ?? '');
    if (!file.toLowerCase().endsWith('.html')) return err(deps, res, 400, 'BAD_REQUEST', 'version history is available for HTML files only');
    try {
      const { version, content } = await readProjectFileVersion(deps.paths.PROJECTS_DIR, project.id, file, decodeURIComponent(req.params[2] ?? ''), project.metadata);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.json({ id: version.id, version: version.version, createdAt: version.createdAt, current: Boolean(version.current), content });
    } catch {
      err(deps, res, 404, 'VERSION_NOT_FOUND', 'version not found');
    }
  });

  // ---------- Phase 3: comments ----------

  const COMMENT_SAFE_FIELDS = [
    'id', 'projectId', 'conversationId', 'filePath', 'elementId', 'selector', 'label',
    'text', 'position', 'htmlHint', 'note', 'attachments', 'status', 'createdAt',
    'updatedAt', 'pinSeq', 'anchoredVersion', 'slideIndex', 'selectionKind', 'memberCount', 'authorDisplayName',
  ] as const;

  function commentProjection(comment: any) {
    const out: Record<string, unknown> = {};
    for (const field of COMMENT_SAFE_FIELDS) {
      if (comment[field] !== undefined) out[field] = comment[field];
    }
    return out;
  }

  function requireConversation(req: Request, res: Response, project: any) {
    const conversation = getConversation(deps.db, String(req.params.cid));
    if (!conversation || conversation.projectId !== project.id) {
      err(deps, res, 404, 'CONVERSATION_NOT_FOUND', 'conversation not found for project');
      return null;
    }
    return conversation;
  }

  app.get('/api/v1/projects/:id/conversations/:cid/comments', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const conversation = requireConversation(req, res, project);
    if (!conversation) return;
    const comments = listPreviewComments(deps.db, project.id, conversation.id, { includeProjectAnchor: true });
    res.json({ items: comments.map(commentProjection), nextCursor: null, hasMore: false });
  });

  app.post('/api/v1/projects/:id/conversations/:cid/comments', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const conversation = requireConversation(req, res, project);
    if (!conversation) return;
    const body = req.body ?? {};
    if (JSON.stringify(body).length > 64 * 1024) return err(deps, res, 413, 'PAYLOAD_TOO_LARGE', 'comment is too large');
    const { target, note, attachments, id } = body;
    if (!target || typeof note !== 'string' && !attachments) {
      return err(deps, res, 400, 'BAD_REQUEST', 'target and note (or attachments) are required');
    }
    try {
      const comment = upsertPreviewComment(deps.db, project.id, conversation.id, {
        ...(typeof id === 'string' ? { id } : {}),
        target, note: typeof note === 'string' ? note : '', ...(attachments ? { attachments } : {}),
      });
      res.status(id ? 200 : 201).json(commentProjection(comment));
    } catch (error: any) {
      err(deps, res, 400, 'BAD_REQUEST', error?.message ?? 'invalid comment');
    }
  });

  app.patch('/api/v1/projects/:id/conversations/:cid/comments/:commentId', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const conversation = requireConversation(req, res, project);
    if (!conversation) return;
    if (!['open', 'resolved'].includes(req.body?.status)) {
      return err(deps, res, 400, 'BAD_REQUEST', 'status must be open or resolved');
    }
    const updated = updatePreviewCommentStatus(deps.db, project.id, conversation.id, String(req.params.commentId), req.body.status);
    if (!updated) return err(deps, res, 404, 'COMMENT_NOT_FOUND', 'comment not found');
    res.json(commentProjection(updated));
  });

  app.delete('/api/v1/projects/:id/conversations/:cid/comments/:commentId', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const conversation = requireConversation(req, res, project);
    if (!conversation) return;
    const deleted = deletePreviewComment(deps.db, project.id, conversation.id, String(req.params.commentId));
    if (!deleted) return err(deps, res, 404, 'COMMENT_NOT_FOUND', 'comment not found');
    res.json({ ok: true });
  });

  app.put('/api/v1/projects/:id/comments/read', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const body = req.body ?? {};
    if (typeof body.filePath === 'string' && Array.isArray(body.ids)) {
      markFileCommentsSeen(deps.db, project.id, 'local', body.filePath, body.ids.slice(0, 500).map(String));
    } else {
      markProjectCommentsRead(deps.db, project.id, 'local', Date.now());
    }
    res.json({ ok: true });
  });

  app.post('/api/v1/projects/:id/conversations/:cid/comments/revise', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const conversation = requireConversation(req, res, project);
    if (!conversation) return;
    if (!deps.createRun) return err(deps, res, 503, 'RUN_CREATION_UNAVAILABLE', 'run creation is not wired');
    const ids = Array.isArray(req.body?.commentIds) ? req.body.commentIds.filter((id: unknown) => typeof id === 'string') : [];
    if (!ids.length) return err(deps, res, 400, 'BAD_REQUEST', 'commentIds is required');
    if (typeof req.body?.clientRequestId !== 'string' || !req.body.clientRequestId) {
      return err(deps, res, 400, 'BAD_REQUEST', 'clientRequestId is required');
    }
    const comments = listPreviewComments(deps.db, project.id, conversation.id, { includeProjectAnchor: true })
      .filter((comment: any) => ids.includes(comment.id));
    if (!comments.length) return err(deps, res, 404, 'COMMENT_NOT_FOUND', 'no selected comments found');
    const commentAttachments = comments.map((comment: any) => ({
      filePath: comment.filePath,
      elementId: comment.elementId,
      selector: comment.selector,
      label: comment.label,
      comment: comment.note ?? comment.text ?? '',
      position: comment.position,
      selectionKind: comment.selectionKind,
    }));
    req.body = {
      projectId: project.id,
      conversationId: conversation.id,
      clientRequestId: req.body.clientRequestId,
      message: typeof req.body.message === 'string' && req.body.message.trim()
        ? req.body.message.trim()
        : 'Apply the attached review comments.',
      ...(typeof req.body.agentId === 'string' ? { agentId: req.body.agentId } : {}),
      commentAttachments,
    };
    await deps.createRun(req, res);
    if (res.statusCode >= 200 && res.statusCode < 300) {
      for (const comment of comments) {
        updatePreviewCommentStatus(deps.db, project.id, conversation.id, comment.id, 'attached');
      }
    }
  });

  // ---------- Phase 3: export jobs ----------

  const EXPORT_TTL_MS = 24 * 60 * 60 * 1000;

  function exportJobPublic(job: any) {
    return {
      id: job.id,
      projectId: job.projectId,
      format: job.format,
      status: job.status,
      filename: job.filename,
      mime: job.mime,
      sizeBytes: job.sizeBytes,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      expiresAt: job.expiresAt,
      downloadUrl: job.status === 'succeeded' ? `/api/v1/exports/${job.id}/download` : null,
    };
  }

  async function runExportJob(jobId: string) {
    const job = getExportJob(deps.db, jobId);
    if (!job || job.status !== 'queued') return;
    updateExportJob(deps.db, jobId, { status: 'running' });
    try {
      const project = getProject(deps.db, job.projectId);
      if (!project) throw new Error('project not found');
      const dir = path.join(deps.exportDir!, jobId);
      await mkdir(dir, { recursive: true });
      if (job.format === 'zip') {
        const { buffer, baseName } = await buildProjectArchive(deps.paths.PROJECTS_DIR, job.projectId, undefined, project.metadata);
        const filePath = path.join(dir, `${baseName}.zip`);
        await writeFile(filePath, buffer);
        updateExportJob(deps.db, jobId, {
          status: 'succeeded', filePath, filename: `${baseName}.zip`,
          mime: 'application/zip', sizeBytes: buffer.length, expiresAt: Date.now() + EXPORT_TTL_MS,
        });
      } else if (deps.renderPdf) {
        const buffer = await deps.renderPdf({ projectId: job.projectId, fileName: job.fileName!, metadata: project.metadata });
        const filePath = path.join(dir, `${job.fileName!.replace(/\.[^.]+$/, '')}.pdf`);
        await writeFile(filePath, buffer);
        updateExportJob(deps.db, jobId, {
          status: 'succeeded', filePath, filename: path.basename(filePath),
          mime: 'application/pdf', sizeBytes: buffer.length, expiresAt: Date.now() + EXPORT_TTL_MS,
        });
      } else {
        throw new Error('PDF renderer unavailable');
      }
    } catch (error: any) {
      updateExportJob(deps.db, jobId, { status: 'failed', error: error?.message ?? 'export failed' });
    }
  }

  app.post('/api/v1/projects/:id/exports', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    if (!deps.exportDir) return err(deps, res, 503, 'EXPORTS_UNAVAILABLE', 'exports are not wired');
    const format = req.body?.format;
    if (!['pdf', 'zip'].includes(format)) return err(deps, res, 400, 'BAD_REQUEST', 'format must be pdf or zip');
    let fileName: string | null = null;
    if (format === 'pdf') {
      if (!deps.renderPdf) return err(deps, res, 501, 'RENDERER_UNAVAILABLE', 'PDF export requires a desktop renderer');
      fileName = typeof req.body?.fileName === 'string' && req.body.fileName ? req.body.fileName : 'index.html';
      try {
        await resolveProjectFilePath(deps.paths.PROJECTS_DIR, project.id, fileName, project.metadata);
      } catch {
        return err(deps, res, 404, 'FILE_NOT_FOUND', 'entry file not found');
      }
    }
    const job = createExportJob(deps.db, { id: `exp_${randomUUID()}`, projectId: project.id, format, fileName });
    res.status(202).json(exportJobPublic(job));
    void runExportJob(job.id);
  });

  app.get('/api/v1/exports/:id', requireDevice, (req, res) => {
    const job = getExportJob(deps.db, String(req.params.id));
    if (!job || !isPersonalProject(deps.db, job.projectId)) return err(deps, res, 404, 'JOB_NOT_FOUND', 'export job not found');
    res.json(exportJobPublic(job));
  });

  app.get('/api/v1/exports/:id/download', requireDevice, async (req, res) => {
    const job = getExportJob(deps.db, String(req.params.id));
    if (!job || !isPersonalProject(deps.db, job.projectId)) return err(deps, res, 404, 'JOB_NOT_FOUND', 'export job not found');
    if (job.status !== 'succeeded' || !job.filePath) return err(deps, res, 409, 'JOB_NOT_READY', 'export is not ready');
    if (job.expiresAt && job.expiresAt <= Date.now()) {
      await unlink(job.filePath).catch(() => {});
      deleteExportJob(deps.db, job.id);
      return err(deps, res, 410, 'JOB_EXPIRED', 'export expired');
    }
    const info = await stat(job.filePath).catch(() => null);
    if (!info) return err(deps, res, 410, 'JOB_EXPIRED', 'export file is gone');
    res.setHeader('Content-Type', job.mime ?? 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${String(job.filename ?? 'export').replace(/["\\\r\n]/g, '_')}"`);
    res.setHeader('Content-Length', String(info.size));
    createReadStream(job.filePath).pipe(res);
  });

  // ---------- Phase 4: media, brands, design systems, library ----------

  app.get('/api/v1/media/models', requireDevice, (_req, res) => {
    res.json({
      providers: MEDIA_PROVIDERS,
      image: IMAGE_MODELS,
      video: VIDEO_MODELS,
      audio: AUDIO_MODELS_BY_KIND,
    });
  });

  app.get('/api/v1/projects/:id/media/tasks', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    res.json({
      items: listMediaTasksByProject(deps.db, project.id, { includeTerminal: true }).map((task: any) => ({
        id: task.id,
        projectId: task.projectId,
        surface: task.surface,
        model: task.model,
        status: task.status,
        startedAt: task.startedAt,
        endedAt: task.endedAt,
        error: task.error ?? null,
      })),
      nextCursor: null,
      hasMore: false,
    });
  });

  function brandProjection(brand: any) {
    const meta = brand?.meta ?? {};
    const detail = brand?.brand ?? {};
    return {
      id: meta.id ?? brand?.id,
      status: meta.status ?? null,
      designSystemId: meta.designSystemId ?? null,
      sourceUrl: meta.sourceUrl ?? null,
      createdAt: meta.createdAt ?? null,
      updatedAt: meta.updatedAt ?? null,
      name: detail.name ?? null,
      tagline: detail.tagline ?? null,
      colors: detail.colors ?? null,
      typography: detail.typography ?? null,
    };
  }

  app.get('/api/v1/brands', requireDevice, (_req, res) => {
    if (!deps.brandsRoot) return err(deps, res, 503, 'BRANDS_UNAVAILABLE', 'brands are not wired');
    res.json({ items: listBrandSummaries(deps.brandsRoot).map(brandProjection), nextCursor: null, hasMore: false });
  });

  app.get('/api/v1/brands/:id', requireDevice, (req, res) => {
    if (!deps.brandsRoot) return err(deps, res, 503, 'BRANDS_UNAVAILABLE', 'brands are not wired');
    const detail = readBrandDetail(deps.brandsRoot, String(req.params.id));
    if (!detail) return err(deps, res, 404, 'BRAND_NOT_FOUND', 'brand not found');
    res.json(brandProjection(detail));
  });

  app.post('/api/v1/design-systems/generation-jobs', requireDevice, (req, res) => {
    if (!deps.generationJobs) return err(deps, res, 503, 'GENERATION_UNAVAILABLE', 'design-system generation is not wired');
    const body = req.body ?? {};
    if (typeof body.title !== 'string' || !body.title.trim()) {
      return err(deps, res, 400, 'BAD_REQUEST', 'title is required');
    }
    const input: Record<string, unknown> = { title: body.title.trim() };
    for (const key of ['summary', 'body', 'sourceNotes']) {
      if (typeof body[key] === 'string') input[key] = body[key];
    }
    res.status(202).json({ job: deps.generationJobs.start(input) });
  });

  app.get('/api/v1/design-systems/generation-jobs/:id', requireDevice, (req, res) => {
    if (!deps.generationJobs) return err(deps, res, 503, 'GENERATION_UNAVAILABLE', 'design-system generation is not wired');
    const job = deps.generationJobs.get(String(req.params.id));
    if (!job) return err(deps, res, 404, 'JOB_NOT_FOUND', 'generation job not found');
    res.json({ job });
  });

  app.get('/api/v1/library/assets', requireDevice, (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const filter: Record<string, unknown> = { limit };
    if (typeof req.query.q === 'string' && req.query.q) filter.q = req.query.q;
    const assets = listLibraryAssets(deps.db, filter as any);
    res.json({
      items: assets.map((asset: any) => ({
        id: asset.id,
        kind: asset.kind,
        mime: asset.mime,
        width: asset.width,
        height: asset.height,
        size: asset.size,
        caption: asset.caption ?? null,
        tags: asset.tags ?? [],
        createdAt: asset.createdAt,
      })),
      nextCursor: null,
      hasMore: false,
    });
  });

  app.post('/api/v1/projects/:id/library/assets/:assetId/apply', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const asset = getLibraryAsset(deps.db, String(req.params.assetId));
    if (!asset) return err(deps, res, 404, 'ASSET_NOT_FOUND', 'library asset not found');
    const bytesPath = resolveAssetBytesPath(asset, deps.paths.PROJECTS_DIR);
    if (!bytesPath) return err(deps, res, 409, 'ASSET_BYTES_UNAVAILABLE', 'asset bytes are not available');
    try {
      const { absDir, relDir } = await ensureProjectSubdir(deps.paths.PROJECTS_DIR, project.id, 'library', project.metadata);
      const extension = (asset.mime ?? '').includes('/') ? `.${(asset.mime ?? '').split('/')[1]?.split('+')[0] ?? ''}` : '';
      const name = `${String(asset.contentHash ?? asset.id).slice(0, 12)}${extension}`;
      await copyFile(bytesPath, path.join(absDir, name));
      res.status(201).json({ relPath: relDir ? `${relDir}/${name}` : name });
    } catch (error: any) {
      err(deps, res, 400, 'BAD_REQUEST', error?.message ?? 'apply failed');
    }
  });

  // ---------- Phase 4: routines, memory, live artifacts, preferences ----------

  function routineProjection(routine: any) {
    const { contextJson, ...safe } = routine;
    return safe;
  }

  function routineVisible(deps: MobileV1Deps, routine: any): boolean {
    return !routine.projectId || isPersonalProject(deps.db, routine.projectId);
  }

  app.get('/api/v1/routines', requireDevice, (_req, res) => {
    res.json({ items: listRoutines(deps.db).filter((r: any) => routineVisible(deps, r)).map(routineProjection), nextCursor: null, hasMore: false });
  });

  app.patch('/api/v1/routines/:id', requireDevice, (req, res) => {
    const routine = getRoutine(deps.db, String(req.params.id));
    if (!routine || !routineVisible(deps, routine)) return err(deps, res, 404, 'ROUTINE_NOT_FOUND', 'routine not found');
    if (typeof req.body?.enabled !== 'boolean') {
      return err(deps, res, 400, 'BAD_REQUEST', 'enabled (boolean) is the only mutable field');
    }
    const updated = updateRoutine(deps.db, routine.id, { enabled: req.body.enabled });
    deps.routineService?.rescheduleOne(routine.id);
    res.json(routineProjection(updated));
  });

  app.post('/api/v1/routines/:id/run', requireDevice, async (req, res) => {
    const routine = getRoutine(deps.db, String(req.params.id));
    if (!routine || !routineVisible(deps, routine)) return err(deps, res, 404, 'ROUTINE_NOT_FOUND', 'routine not found');
    if (!deps.routineService) return err(deps, res, 503, 'ROUTINE_RUN_UNAVAILABLE', 'routine runs are not wired');
    try {
      const started = await deps.routineService.runNow(routine.id);
      res.status(202).json(started);
    } catch (error: any) {
      err(deps, res, 409, 'ROUTINE_RUN_FAILED', error?.message ?? 'routine run failed');
    }
  });

  app.get('/api/v1/memory/tree', requireDevice, async (_req, res) => {
    if (!deps.dataDir) return err(deps, res, 503, 'MEMORY_UNAVAILABLE', 'memory is not wired');
    try {
      res.json(await buildMemoryTree(deps.dataDir));
    } catch {
      err(deps, res, 500, 'INTERNAL_ERROR', 'memory tree unavailable');
    }
  });

  app.get('/api/v1/projects/:id/live-artifacts', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    try {
      const artifacts = await listLiveArtifacts({ projectsRoot: deps.paths.PROJECTS_DIR, projectId: project.id });
      res.json({ items: artifacts, nextCursor: null, hasMore: false });
    } catch {
      err(deps, res, 500, 'INTERNAL_ERROR', 'live artifacts unavailable');
    }
  });

  app.post('/api/v1/projects/:id/live-artifacts/:artifactId/refresh', requireDevice, async (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    try {
      const result = await refreshLiveArtifact({
        projectsRoot: deps.paths.PROJECTS_DIR,
        projectId: project.id,
        artifactId: String(req.params.artifactId),
      });
      res.json({ artifact: result.artifact, refresh: result.refresh });
    } catch (error: any) {
      err(deps, res, 400, 'BAD_REQUEST', error?.message ?? 'refresh failed');
    }
  });

  const PREFERENCE_KEYS = [
    'onboardingCompleted', 'agentId', 'agentModels', 'skillId', 'designSystemId',
    'disabledSkills', 'disabledDesignSystems', 'telemetry', 'customInstructions',
  ] as const;

  app.get('/api/v1/preferences', requireDevice, async (_req, res) => {
    if (!deps.dataDir) return err(deps, res, 503, 'PREFERENCES_UNAVAILABLE', 'preferences are not wired');
    try {
      const config = await readAppConfig(deps.dataDir);
      const out: Record<string, unknown> = {};
      for (const key of PREFERENCE_KEYS) out[key] = (config as any)[key] ?? null;
      res.json(out);
    } catch {
      err(deps, res, 500, 'INTERNAL_ERROR', 'preferences unavailable');
    }
  });

  app.patch('/api/v1/preferences', requireDevice, async (req, res) => {
    if (!deps.dataDir) return err(deps, res, 503, 'PREFERENCES_UNAVAILABLE', 'preferences are not wired');
    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};
    for (const key of PREFERENCE_KEYS) {
      if (key in body) patch[key] = body[key];
    }
    if (!Object.keys(patch).length) return err(deps, res, 400, 'BAD_REQUEST', 'no allowlisted preference keys supplied');
    try {
      await writeAppConfig(deps.dataDir, patch);
      const config = await readAppConfig(deps.dataDir);
      const out: Record<string, unknown> = {};
      for (const key of PREFERENCE_KEYS) out[key] = (config as any)[key] ?? null;
      res.json(out);
    } catch {
      err(deps, res, 500, 'INTERNAL_ERROR', 'preferences update failed');
    }
  });

  // Host-only run diagnostics (childPid, processGroupId, eventsLogPath, ...) stay
  // out of the mobile contract; project only the stable status fields.
  function projectRunStatus(raw: any) {
    const out: Record<string, unknown> = {};
    for (const key of [
      'id', 'projectId', 'conversationId', 'assistantMessageId', 'clientRequestId',
      'agentId', 'designSystemId', 'status', 'createdAt', 'updatedAt', 'startedAt',
      'terminalAt', 'cancelRequested', 'error', 'errorCode',
    ]) {
      if (raw[key] !== undefined) out[key] = raw[key];
    }
    return out;
  }

  app.get('/api/v1/projects/:id/runs', requireDevice, (req, res) => {
    const project = requirePersonalProject(deps, res, String(req.params.id));
    if (!project) return;
    const runs = deps.design.runs.list({ projectId: project.id });
    res.json({ items: runs.map((run: any) => projectRunStatus(deps.design.runs.statusBody(run))), nextCursor: null, hasMore: false });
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
    const validatedClientRequestId = body.clientRequestId;
    // Wrap the response writer so the accepted-run 202 echoes the client's
    // correlation key and advertises the events/resume pointer, whether the
    // handler writes { runId, reused } or the full shared-handler shape.
    const originalJson = res.json.bind(res);
    (res as any).json = (payload: any) => {
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && (payload.runId || payload.reused !== undefined)) {
        if (!payload.clientRequestId && validatedClientRequestId) {
          payload.clientRequestId = validatedClientRequestId;
        }
        if (payload.runId && !payload.eventsUrl && !payload.events_url && !payload.resumeUrl && !payload.resume_url) {
          payload.eventsUrl = `/api/v1/runs/${payload.runId}/events`;
        }
      }
      return originalJson(payload);
    };
    try {
      await deps.createRun(req, res);
    } finally {
      (res as any).json = originalJson;
    }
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
    if (run) res.json(projectRunStatus(deps.design.runs.statusBody(run)));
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