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