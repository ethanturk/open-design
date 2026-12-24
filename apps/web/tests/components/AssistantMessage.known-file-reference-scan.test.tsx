// @vitest-environment jsdom

/**
 * 正文里被点名的项目文件 → 产物卡(`recoverLinkedProjectFilesFromContent` →
 * `extractKnownProjectFileRefs`)。
 *
 * 这条扫描原来对**每一行 × 每一个已知文件名**各构造一个 `new RegExp`。一个 14k
 * 文件的项目配一段回复就是几千万次构造:V8 靠源串缓存扛过去了,SpiderMonkey 在
 * GC 压力下反复重编译 —— Firefox 打开这个项目时主线程一卡就是 30s+
 * (真机 profile:`MainThreadLongTask 26,408ms`,栈落在
 * `useMemo → extractKnownProjectFileRefs → RegExp.test`)。
 *
 * 修法是切词查表:一个被点名的文件名必然是「不含边界字符的最大连续串」(这正是
 * 边界正则的语义),所以把每行按边界字符切开、直接查集合,和逐名正则**等价**。
 * 这组测试钉的就是那份等价性 —— 以前能找回来的必须还找得回来,以前找不到的
 * 不能因为换了算法就被找回来。
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AssistantMessage } from '../../src/components/AssistantMessage';
import { CollabProvider } from '../../src/collab/collab-context';
import type { ChatMessage, ProjectFile } from '../../src/types';
import { workspaceContextFixture } from '../helpers/workspace-context';

beforeAll(() => {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      clear: () => store.clear(),
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => store.delete(key),
      setItem: (key: string, value: string) => store.set(key, value),
    },
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const PROJECT_ID = 'proj-file-ref-scan';
const RUN_STARTED_AT = 1700000000;
const RUN_ENDED_AT = RUN_STARTED_AT + 5;
// 落在 run 窗口里 —— 「这一轮真写了它」,不需要工具行也算本轮产出
const MTIME_IN_RUN = RUN_STARTED_AT + 3;

function projectCollabValue() {
  return {
    workspaceContext: workspaceContextFixture({
      workspaceId: 'workspace-a',
      workspaceMemberId: 'member-a',
    }),
    workspaceContextLoading: false,
    enabled: false,
    member: null,
    present: [],
    publishedVersion: null,
    syncState: null,
    viewerOnly: false,
    writerAuthority: 'allowed' as const,
    isOwner: false,
    isEffectiveOwner: true,
    isSharedNonOwner: false,
    ownerDisplayName: null,
    ownerRole: null,
    downloadPending: false,
    reportChange: vi.fn(),
    requestPublish: vi.fn(),
    refreshPresence: vi.fn(),
    checkStatusNow: vi.fn(),
  };
}

function file(name: string, kind: ProjectFile['kind'] = 'html'): ProjectFile {
  return {
    name,
    path: name,
    size: 1024,
    mtime: MTIME_IN_RUN,
    kind,
    mime: kind === 'html' ? 'text/html' : 'text/plain',
  } as ProjectFile;
}

function turn(content: string, projectFiles: ProjectFile[]) {
  const message = {
    id: 'msg-file-ref-scan',
    role: 'assistant',
    content,
    runStatus: 'succeeded',
    startedAt: RUN_STARTED_AT,
    endedAt: RUN_ENDED_AT,
    createdAt: RUN_STARTED_AT,
    events: [
      { kind: 'text', text: content },
      { kind: 'artifact_focus', show: projectFiles.map((entry) => entry.name) },
    ] as unknown as ChatMessage['events'],
    producedFiles: [],
  } as unknown as ChatMessage;
  return render(
    <CollabProvider value={projectCollabValue()}>
      <AssistantMessage
        message={message}
        streaming={false}
        projectId={PROJECT_ID}
        projectFiles={projectFiles}
      />
    </CollabProvider>,
  );
}

const card = (name: string) => screen.queryByTestId(`artifact-card-${name}`);

describe('AssistantMessage · 正文点名的项目文件(切词查表)', () => {
  it('被边界字符包住的文件名照旧找得回来', () => {
    turn('Updated `index.html` and index.html，还有 (about.html)。', [
      file('index.html'),
      file('about.html'),
    ]);
    expect(card('index.html')).toBeTruthy();
    expect(card('about.html')).toBeTruthy();
  });

  it('中文标点也是边界', () => {
    turn('已完成：index.html。请查看', [file('index.html')]);
    expect(card('index.html')).toBeTruthy();
  });

  it('文件名被非边界字符接长就不算点名 —— 以前找不到,现在也不能找到', () => {
    // `index.htmlx` 不是 `index.html`;`pages/index.html` 也不是根目录那份。
    turn('See index.htmlx and pages/index.html for details.', [
      file('index.html'),
      file('pages/index.html'),
    ]);
    expect(card('index.html')).toBeNull();
    expect(card('pages/index.html')).toBeTruthy();
  });

  it('自己带空格的文件名走逐名正则那条路,照样找得回来', () => {
    turn('Wrote report (final).html today.', [file('report (final).html')]);
    expect(card('report (final).html')).toBeTruthy();
  });

  it('14k 个文件的项目也只按切词查表,结果不变', () => {
    const projectFiles: ProjectFile[] = [];
    for (let index = 0; index < 14_000; index += 1) {
      projectFiles.push(file(`src/mod-${index}.ts`, 'code'));
    }
    projectFiles.push(file('index.html'));
    // 正文里点了一个存在的和一个不存在的
    turn('Touched src/mod-13999.ts and src/mod-13999.tsx, then index.html.', projectFiles);
    expect(card('src/mod-13999.ts')).toBeTruthy();
    expect(card('src/mod-13999.tsx')).toBeNull();
    expect(card('index.html')).toBeTruthy();
  });
});
