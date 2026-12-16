import BetterSqlite3 from 'better-sqlite3';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBackupManifest } from '../../src/core/backup.js';
import {
  createSessionReadContext,
  getGlobalSession,
  getSession as readSession,
  listGlobalSessions,
  listSessions as readSummaries,
  listWorkspaces,
} from '../../src/core/storage.js';
import {
  exportSessionToMarkdown,
  getSession,
  listSessionSummaries,
  listSessions,
  searchSessions,
} from '../../src/lib/index.js';
import { startUiServer } from '../../src/ui/server.js';
import { runBuiltCli } from '../helpers/run-cli.js';
import {
  createFixtureBackup,
  createSessionIntegrityFixtureRoot,
  writeComposerGlobalSessions,
  writeComposerWorkspaceSummary,
  writeStoreDb,
  writeStoreMeta,
  type SessionIntegrityFixtureRoot,
} from '../helpers/session-integrity-fixtures.js';

const id = '11111111-2222-4333-8444-555555555555';
const otherId = 'eeeeeeee-2222-4333-8444-555555555555';
const createdAt = 1736241134207;
const end = 1736241203800;
const title = 'Legacy inline fixture';
const conversation = [
  {
    type: 1,
    bubbleId: 'user-id',
    text: 'LEGACY_INLINE_SENTINEL: why does the height keep growing?',
  },
  {
    type: 2,
    bubbleId: 'reply-id',
    text: 'Inspect the ResizeObserver feedback loop.',
    timingInfo: { clientStartTime: 1736241161059, clientEndTime: end },
  },
];
const expected = {
  id,
  source: 'global',
  resolutionState: 'complete',
  resolution: { reasonCodes: [] },
  messageCount: 2,
  messages: [
    {
      id: 'user-id',
      identityOrigin: 'composer-native',
      role: 'user',
      content: conversation[0]!.text,
      timestamp: new Date(end).toISOString(),
      timestampSource: 'inferred-next',
    },
    {
      id: 'reply-id',
      role: 'assistant',
      content: conversation[1]!.text,
      timestamp: new Date(end).toISOString(),
      timestampSource: 'composer-timing',
    },
  ],
};

let fixture: SessionIntegrityFixtureRoot;
let dataPath: string;
let globalPath: string;

function insert(key: string, value: unknown) {
  const db = new BetterSqlite3(globalPath);
  try {
    db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)').run(key, JSON.stringify(value));
  } finally {
    db.close();
  }
}

beforeEach(() => {
  fixture = createSessionIntegrityFixtureRoot('ch-inline-');
  dataPath = fixture.workspaceStorage;
  vi.stubEnv('CURSOR_STORE_ROOT', fixture.storeRoot);
  writeComposerWorkspaceSummary(fixture, 'workspace-a', fixture.projectA, [
    { id, title, createdAt, workspacePath: fixture.projectA, messages: [] },
  ]);
  globalPath = writeComposerGlobalSessions(fixture, []);
  insert('composerData:' + id, {
    composerId: id,
    name: title,
    createdAt,
    lastUpdatedAt: end,
    conversation,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fixture.cleanup();
});

describe('legacy inline Composer conversations', () => {
  it.each([false, true])(
    'keeps list, detail, search and export consistent (scoped=%s)',
    async (scoped) => {
      const config = { dataPath, workspace: scoped ? fixture.projectA : undefined };
      const { data } = await listSessionSummaries(config);
      expect(data).toMatchObject([
        {
          id,
          title,
          source: 'global',
          messageCount: 2,
          preview: conversation[0]!.text,
          resolutionState: 'complete',
          sourceInstances: expect.arrayContaining([
            expect.objectContaining({ representation: 'composer-global', state: 'contributed' }),
          ]),
        },
      ]);
      expect(await getSession(id, config)).toMatchObject(expected);
      expect((await listSessions(config)).data).toMatchObject([expected]);
      expect(await searchSessions('LEGACY_INLINE_SENTINEL', config)).toMatchObject([
        { session: expected, messageIndex: 0 },
      ]);
      expect(await exportSessionToMarkdown(id, config)).toContain(conversation[1]!.text);
    }
  );

  it('exposes the same IDs in CLI show and makes the original prompt searchable', async () => {
    const args = ['--json', '--data-path', dataPath, '--workspace', fixture.projectA];
    const shown = await runBuiltCli([...args, 'show', id]);
    expect(shown.status, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject(expected);
    const found = await runBuiltCli([...args, 'search', 'LEGACY_INLINE_SENTINEL']);
    expect(found.status, found.stderr).toBe(0);
    expect(JSON.parse(found.stdout)).toMatchObject({
      count: 1,
      totalMatches: 1,
      results: [{ sessionId: id, snippets: [{ role: 'user' }] }],
    });
  });

  it('returns the recovered conversation through the UI list, detail, search and export routes', async () => {
    const server = await startUiServer({ dataPath, host: '127.0.0.1', port: 0 });
    const read = async (path: string) => {
      const response = await fetch(new URL(path, server.url));
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      expect(await read('/api/sessions')).toMatchObject({ sessions: [{ id, messageCount: 2 }] });
      expect(await read('/api/session?id=' + id)).toMatchObject({
        id,
        messages: expected.messages,
      });
      expect(await read('/api/search?q=LEGACY_INLINE_SENTINEL')).toMatchObject({
        count: 1,
        results: [{ sessionId: id, matchCount: 1 }],
      });
      expect(await read('/api/export?format=json&id=' + id)).toMatchObject({
        id,
        messages: expected.messages,
      });
    } finally {
      await server.close();
    }
  });

  it('does not promote a title if the inline payload disappears between listing and detail', async () => {
    const context = createSessionReadContext({ dataPath });
    try {
      expect(
        await readSummaries({ all: true, limit: 0 }, dataPath, undefined, context)
      ).toMatchObject([{ id, source: 'global', messageCount: 2 }]);
      insert('composerData:' + id, { conversation: [] });
      expect(await readSession(id, dataPath, undefined, context)).toMatchObject({
        source: 'workspace-fallback',
        resolutionState: 'partial',
        resolution: {
          failedSourceRoles: ['composer'],
          reasonCodes: expect.arrayContaining(['source-unavailable']),
        },
        sourceInstances: expect.arrayContaining([
          expect.objectContaining({ representation: 'composer-global', state: 'failed' }),
          expect.objectContaining({ representation: 'composer-workspace', state: 'contributed' }),
        ]),
        messages: [{ content: title }],
      });
    } finally {
      await context.dispose();
    }
  });

  it('recovers global-only conversations without assigning them to unrelated workspaces', async () => {
    insert('composerData:' + otherId, {
      conversation: [
        { type: 1, text: 'unassigned prompt' },
        { type: 2, text: 'unassigned answer', createdAt: end },
      ],
    });
    const summaries = await listGlobalSessions(dataPath);
    const summary = summaries.find((s) => s.id === otherId)!;
    expect(summary).toMatchObject({
      messageCount: 2,
      preview: 'unassigned prompt',
      createdAt: new Date(end),
      lastUpdatedAt: new Date(end),
      createdAtSource: 'direct-message',
    });
    expect(await getGlobalSession(summary.index, dataPath)).toMatchObject({
      messages: [{ id: 'msg:0', identityOrigin: 'composer-v0.16-index' }, { id: 'msg:1' }],
    });
    expect(await getSession(otherId, { dataPath })).toMatchObject({
      messageCount: 2,
      source: 'global',
    });
    expect(await searchSessions('unassigned', { dataPath, workspace: fixture.projectA })).toEqual(
      []
    );
  });

  it('prefers the separate bubble stream without appending duplicate or stale inline bubbles', async () => {
    insert('bubbleId:' + id + ':user-id', { type: 1, text: 'current prompt' });
    expect((await listSessionSummaries({ dataPath })).data).toMatchObject([
      { messageCount: 1, preview: 'current prompt' },
    ]);
    expect(await getSession(id, { dataPath })).toMatchObject({
      source: 'global',
      messageCount: 1,
      messages: [{ id: 'user-id', content: 'current prompt' }],
    });
    expect(await searchSessions('LEGACY_INLINE_SENTINEL', { dataPath })).toEqual([]);
  });

  it('preserves code, thinking, tools, interrupted turns and fallback times', async () => {
    insert('composerData:' + id, {
      contextTokensUsed: 80,
      conversation: [
        { type: 1, bubbleId: 'first', text: 'Show an example' },
        { type: 2, text: '', thinking: { text: 'Consider an example' } },
        { type: 2, text: '', codeBlocks: [{ content: '1 + 1' }] },
        { type: 2, text: '', bubbleId: 'tool', toolFormerData: { name: 'list_dir', params: '{}' } },
        { type: 2, text: '', bubbleId: 'interrupted' },
      ],
    });
    const session = await getSession(id, { dataPath });
    expect(session).toMatchObject({
      source: 'global',
      usage: { contextTokensUsed: 80 },
      messages: [
        { id: 'first', content: 'Show an example' },
        { id: 'msg:1', content: '[Thinking]\nConsider an example' },
        { id: 'msg:2', content: '1 + 1' },
        { id: 'tool', toolCalls: [{ name: 'list_dir' }] },
        { id: 'interrupted', content: '[empty message]' },
      ],
    });
    for (const message of session.messages) {
      expect(message.timestampSource).toBe('session-fallback');
      expect(message.timestamp).toBe(new Date(createdAt).toISOString());
    }
  });

  it('keeps a global-only inline counterpart outside strict Store workspace scope', async () => {
    insert('composerData:' + otherId, {
      workspaceIdentifier: { uri: { fsPath: fixture.projectA } },
      conversation: [{ type: 1, text: 'off-scope inline message' }],
    });
    const store = writeStoreDb(fixture, otherId, [{ role: 'assistant', content: 'visible reply' }]);
    writeStoreMeta(dirname(store), {
      cwd: fixture.projectB,
      hasConversation: true,
      createdAtMs: createdAt,
    });
    const config = { dataPath, workspace: fixture.projectB };
    const scoped = await getSession(otherId, config);
    expect(scoped.resolution).toMatchObject({
      state: 'partial',
      omittedSourceRoles: ['composer'],
      reasonCodes: expect.arrayContaining(['workspace-scope-omitted']),
    });
    expect(scoped.messages.map((m) => m.content)).toEqual(['visible reply']);
    const expanded = await getSession(otherId, { ...config, includeCrossWorkspaceSources: true });
    expect(expanded.messages.map((m) => m.content)).toEqual(
      expect.arrayContaining(['visible reply', 'off-scope inline message'])
    );
  });

  it.each(
    [
      undefined,
      null,
      [],
      'invalid',
      [null],
      [{}],
      [{ type: 1, bubbleId: 'header' }],
      [{ type: 2, text: '' }],
      [{ type: 42, text: 'unknown' }],
      [{ type: 1, text: {} }],
      [conversation[0], null],
      [conversation[0], conversation[0]],
      [{ type: 2, text: 'broken blocks', codeBlocks: [null] }],
      [{ type: 2, text: 'broken blocks', codeBlocks: 'invalid' }],
      [
        { type: 1, text: 'first' },
        { type: 2, bubbleId: 'msg:0', text: 'collision' },
      ],
    ].map((value) => ({ value }))
  )('keeps missing or malformed conversations partial ($value)', async ({ value }) => {
    insert('composerData:' + id, { conversation: value });
    for (const workspace of [undefined, fixture.projectA]) {
      const config = { dataPath, workspace };
      expect((await listSessionSummaries(config)).data).toMatchObject([
        { source: 'workspace-fallback', resolutionState: 'partial' },
      ]);
      expect(await getSession(id, config)).toMatchObject({
        source: 'workspace-fallback',
        resolutionState: 'partial',
        messages: [{ content: title }],
      });
    }
    expect(await listGlobalSessions(dataPath)).toEqual([]);
  });

  it('keeps the shared global backup outside a workspace-scoped read', async () => {
    const backupPath = await createFixtureBackup(fixture);
    expect(await readBackupManifest(backupPath)).toMatchObject({
      composerWorkspaceInventory: { workspaces: [{ globalCounterpartSessionIds: [id] }] },
    });
    expect(await getSession(id, { backupPath })).toMatchObject(expected);
    const scoped = { backupPath, workspace: fixture.projectA };
    expect(await getSession(id, scoped)).toMatchObject({
      source: 'workspace-fallback',
      resolutionState: 'partial',
      resolution: { reasonCodes: expect.arrayContaining(['workspace-scope-omitted']) },
      messages: [{ content: title }],
    });
    expect(await searchSessions('LEGACY_INLINE_SENTINEL', scoped)).toEqual([]);
  });

  it('only includes usable inline payloads in the metadata-only backup inventory', async () => {
    const cases = [
      [conversation[0], null],
      [conversation[0], conversation[0]],
      [conversation[0], { type: 2, bubbleId: 'header' }],
      [{ type: 2, text: ' ', thinking: { text: ' ' } }],
      [{ type: 2, text: 'broken blocks', codeBlocks: [null] }],
    ];
    const ids = cases.map((_, index) => otherId.slice(0, -1) + index);
    writeComposerWorkspaceSummary(
      fixture,
      'workspace-a',
      fixture.projectA,
      [id, ...ids].map((composerId) => ({
        id: composerId,
        title,
        createdAt,
        workspacePath: fixture.projectA,
        messages: [],
      }))
    );
    insert('composerData:' + id, {
      conversation: [{ type: 2, codeBlocks: [{}, { content: 'retained code' }] }],
    });
    cases.forEach((value, index) => insert('composerData:' + ids[index], { conversation: value }));
    const backupPath = await createFixtureBackup(fixture);
    expect(await readBackupManifest(backupPath)).toMatchObject({
      composerWorkspaceInventory: { workspaces: [{ globalCounterpartSessionIds: [id] }] },
    });
  });

  it('counts verified pointers and keeps them addressable in strict backup scope', async () => {
    const path = writeComposerWorkspaceSummary(fixture, 'workspace-b', fixture.projectB, []);
    const db = new BetterSqlite3(path);
    try {
      db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
        'workbench.panel.composerChatViewPane.pointer',
        JSON.stringify([otherId])
      );
    } finally {
      db.close();
    }
    insert('composerData:' + otherId, { conversation });
    expect(await listWorkspaces(dataPath)).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: fixture.projectB, sessionCount: 1 })])
    );
    expect(await getSession(otherId, { dataPath, workspace: fixture.projectB })).toMatchObject({
      ...expected,
      id: otherId,
    });
    const backupPath = await createFixtureBackup(fixture);
    expect(await getSession(otherId, { backupPath })).toMatchObject({ ...expected, id: otherId });
    expect(await getSession(otherId, { backupPath, workspace: fixture.projectB })).toMatchObject({
      messageCount: 0,
      messages: [],
      resolutionState: 'partial',
    });
  });

  it('enforces SQLite value limits and cancellation before using inline content', async () => {
    insert('composerData:' + id, { conversation: [{ type: 1, text: 'x'.repeat(2048) }] });
    await expect(
      getSession(id, { dataPath, sourceReadLimits: { sqliteValueBytes: 1024 } })
    ).rejects.toMatchObject({ name: 'SourceLimitExceededError' });
    await expect(getSession(id, { dataPath, signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
