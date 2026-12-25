/**
 * Stable mobile API v1 contracts.
 *
 * These are deliberately narrow projections of daemon state. They must not
 * expose runtime diagnostics, provider credentials, workspace membership
 * headers, or unfiltered legacy payloads.
 */

export type V1Grant =
  | 'projects:read'
  | 'projects:write'
  | 'runs:read'
  | 'runs:start'
  | 'runs:control'
  | 'files:read'
  | 'files:write'
  | 'comments:write'
  | 'exports:create';

export interface V1Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface V1BootstrapResponse {
  apiVersion: 'v1';
  instanceId: string;
  serverTime: number;
  ownerConfigured: boolean;
  grants: V1Grant[];
  features: {
    generation: boolean;
    uploads: boolean;
    previews: boolean;
    exports: boolean;
    projects: boolean;
    runs: boolean;
    files: boolean;
    preview: boolean;
  };
  uploadConstraints: {
    maxFilesPerRequest: number;
    maxFileBytes: number;
  };
}

export interface V1WorkspaceSummary {
  id: string;
  kind: 'personal' | 'team';
}

export interface V1ProjectSummary {
  id: string;
  name: string;
  kind: string | null;
  updatedAt: number;
  revision: number;
  defaultConversationId: string | null;
  activeRun: { id: string; status: string } | null;
}

export interface V1ProjectDetail extends V1ProjectSummary {
  createdAt: number;
  skillId: string | null;
  designSystemId: string | null;
  pendingPrompt: string | null;
  entryFile: string | null;
}

export interface V1ConversationSummary {
  id: string;
  projectId: string;
  title: string | null;
  sessionMode: 'design' | 'chat' | 'plan';
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface V1Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  agentId: string | null;
  runId: string | null;
  runStatus: string | null;
  resultDeliveryState: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  position: number;
}

export interface V1FileMetadata {
  id: string;
  path: string;
  name: string;
  mime: string;
  size: number;
  mtime: number;
  revision: number;
}

export interface V1RunStatus {
  id: string;
  projectId: string | null;
  conversationId: string | null;
  assistantMessageId: string | null;
  clientRequestId: string | null;
  agentId: string | null;
  status: string;
  lastEventId: number | null;
  resultDeliveryState: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface V1CreateRunRequest {
  projectId: string;
  conversationId: string;
  clientRequestId: string;
  agentId?: string;
  sessionMode?: 'design' | 'chat' | 'plan';
  message: string;
  attachmentIds?: string[];
  skillIds?: string[];
  locale?: string;
}

export interface V1CreateRunResponse {
  runId: string;
  conversationId: string | null;
  assistantMessageId: string | null;
  clientRequestId: string | null;
  reused: boolean;
  eventsUrl: string;
}

export interface V1DevicePublic {
  id: string;
  label: string;
  status: 'pending' | 'approved' | 'revoked' | 'expired';
  comparisonCode: string | null;
  createdAt: number;
  approvedAt: number | null;
  expiresAt: number;
  lastSeenAt: number | null;
}

export interface V1DeviceEnrollmentResponse extends V1DevicePublic {
  deviceToken?: string;
}

export interface V1CreateProjectRequest {
  name: string;
  kind?: 'prototype' | 'deck' | 'template' | 'other' | 'brand' | 'image' | 'video' | 'audio';
  sessionMode?: 'design' | 'chat' | 'plan';
  skillId?: string | null;
  designSystemId?: string | null;
  pendingPrompt?: string;
}

export interface V1CreateProjectResponse extends V1ProjectDetail {
  conversationId: string;
}

// ---------- Phase 2: catalogs, previews ----------

export type V1CatalogKind =
  | 'skills' | 'design-templates' | 'design-systems' | 'prompt-templates' | 'plugins';

export interface V1AgentSummary {
  id: string;
  label: string;
  available: boolean;
  version?: string | null;
}

export interface V1PreviewGrant {
  url: string;
  scope: string;
  file?: string;
  revision?: number;
  expiresAt: number | null;
  opaqueOrigin: boolean;
}

// ---------- Phase 3: search, files, comments, exports ----------

export interface V1FileDescriptor {
  path: string;
  name: string;
  size: number;
  mime: string;
  mtime: number;
  revision: number;
  kind: string;
}

export interface V1SearchHit {
  path: string;
  line: number;
  snippet: string;
}

export interface V1PreviewComment {
  id: string;
  conversationId: string;
  filePath: string;
  note: string;
  status: 'open' | 'attached' | 'resolved' | string;
  createdAt: number;
  updatedAt: number;
}

export type V1ExportFormat = 'zip' | 'pdf';

export interface V1ExportJob {
  id: string;
  projectId: string;
  format: V1ExportFormat;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  filename?: string;
  mime?: string;
  size?: number;
  error?: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

// ---------- Phase 4: media, brands, library, routines, memory, preferences ----------

export interface V1MediaTask {
  id: string;
  projectId: string;
  surface: string;
  model: string;
  status: string;
  startedAt: number | null;
  endedAt: number | null;
  error: string | null;
}

export interface V1BrandSummary {
  id: string;
  status: string | null;
  designSystemId: string | null;
  sourceUrl: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  name: string | null;
  tagline: string | null;
  colors: unknown;
  typography: unknown;
}

export interface V1DesignSystemGenerationJob {
  id: string;
  kind: 'generation' | 'revision' | 'token-contract-rebuild';
  status: string;
  progress: number;
  designSystemId?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface V1LibraryAsset {
  id: string;
  kind: string;
  mime: string;
  width: number | null;
  height: number | null;
  size: number | null;
  caption: string | null;
  tags: string[];
  createdAt: string;
}

export interface V1Routine {
  id: string;
  name: string;
  prompt: string;
  scheduleKind: string;
  scheduleValue: string;
  projectId: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface V1Preferences {
  onboardingCompleted: boolean | null;
  agentId: string | null;
  agentModels: Record<string, unknown> | null;
  skillId: string | null;
  designSystemId: string | null;
  disabledSkills: string[] | null;
  disabledDesignSystems: string[] | null;
  telemetry: unknown;
  customInstructions: string | null;
}