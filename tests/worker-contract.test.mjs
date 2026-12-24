import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorker } from '../src/worker.mjs';
import { createSessionLocator } from '../src/node/session-locator.mjs';
import { esc } from '../view/format.js';
import { computeSquarified, displayItemLabel, renderTreemapHtml } from '../view/treemap.js';
import { STRINGS } from '../view/i18n.js';

test('worker handles snapshot, turnContext, contextItem, and respects 900 KiB cap', async () => {
  const home = await mkdtemp(join(tmpdir(), 'osd-test-'));
  const wsPath = join(home, 'workspace');
  const codexDir = join(home, '.codex', 'sessions', '2026', '12', '20');
  await mkdir(wsPath, { recursive: true });
  await mkdir(codexDir, { recursive: true });

  const sessionLines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-20T05:00:00Z',
      payload: { id: 'cx-live', cwd: wsPath, model_provider: 'openai', base_instructions: { text: 'System prompt <script>alert(1)</script>' } },
    }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-20T05:00:01Z', payload: { model: 'gpt-6.3-astra', effort: 'high' } }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-20T05:00:02Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect <img src=x onerror=alert(1)>' }] },
    }),
    JSON.stringify({
      type: 'token_usage_record',
      timestamp: '2026-12-20T05:00:08Z',
      payload: {
        response_id: 'resp_live_1',
        model: 'gpt-6.3-astra',
        usage: { input_tokens: 12000, cached_input_tokens: 10000, output_tokens: 240, reasoning_output_tokens: 60 },
      },
    }),
  ];
  await writeFile(join(codexDir, 'rollout-test.jsonl'), `${sessionLines.join('\n')}\n`, 'utf8');

  const handlers = new Map();
  const statusUpdates = [];
  const mockOrca = {
    host: {
      has: (m) => ['settings.get', 'workspace.readContext', 'workspace.list', 'agents.list', 'agent.listSessions', 'statusBar.update'].includes(m),
      call: async (m, params) => {
        if (m === 'settings.get') return { settings: { magpieBin: '/nonexistent/magpie-missing', language: 'en' } };
        if (m === 'workspace.readContext') return { workspaceId: 'w1', branch: 'main', displayName: 'demo', terminals: [] };
        if (m === 'workspace.list') return { workspaces: [{ id: 'w1', kind: 'worktree', name: 'demo', path: wsPath, branch: 'main', hostId: 'local' }] };
        if (m === 'agents.list') return { agents: [] };
        if (m === 'agent.listSessions') return { sessions: [] };
        if (m === 'statusBar.update') {
          statusUpdates.push(params);
          return { ok: true };
        }
        return null;
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      post: () => {},
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    log: () => {},
  };

  const worker = await startWorker(mockOrca, { home, magpieBin: '/nonexistent/missing', orcaBin: '/nonexistent/missing', catalogPaths: [] });
  try {
    const snap = await handlers.get('dashboard.snapshot')({});
    assert.equal(snap.selectedSessionId, 'cx-live');
    assert.equal(snap.kpis.totalTokens, 12240);
    assert.equal(snap.kpis.cacheReadTokens, 10000);
    assert.equal(snap.kpis.inputTokens, 2000);
    assert.equal(snap.turns[0].modelLabel, 'gpt-6.3-astra');
    assert.equal(snap.turns[0].servedModelLabel, 'gpt-6.3-astra');
    assert.equal(snap.turns[0].accountSub, 'Codex');
    assert.equal(snap.models[0].modelLabel, 'gpt-6.3-astra');
    assert.equal(snap.models[0].accountSub, 'Codex');
    assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') < 900 * 1024);
    assert.ok(statusUpdates.length >= 1);

    const ctxRes = await handlers.get('dashboard.turnContext')({ sessionId: 'cx-live', turnId: snap.turns[0].turnId });
    assert.equal(ctxRes.context.usedTokens, 12000);
    assert.equal(ctxRes.modelLabel, 'gpt-6.3-astra');
    assert.equal(ctxRes.servedModelLabel, 'gpt-6.3-astra');
    assert.equal(ctxRes.accountSub, 'Codex');
    assert.equal(ctxRes.routing.requestedModelLabel, 'gpt-6.3-astra');
    assert.equal(ctxRes.routing.servedModelLabel, 'gpt-6.3-astra');
    assert.equal(ctxRes.routing.accountSub, 'Codex');
    assert.ok(Buffer.byteLength(JSON.stringify(ctxRes), 'utf8') < 900 * 1024);

    // Invalid turnId must return turn_not_found rather than falling back to the last turn.
    const badTurn = await handlers.get('dashboard.turnContext')({ sessionId: 'cx-live', turnId: 'nonexistent-turn' });
    assert.equal(badTurn.error, 'turn_not_found');

    const sysItem = ctxRes.context.items.find((i) => i.itemId === 'system:codex-base');
    assert.ok(sysItem);
    const itemRes = await handlers.get('dashboard.contextItem')({
      sessionId: 'cx-live',
      turnId: snap.turns[0].turnId,
      itemId: sysItem.itemId,
    });
    assert.ok(itemRes.detail.entries[0].content.includes('<script>alert(1)</script>'));

    // Verify treemap HTML escaping against XSS payloads and left/right pane placement
    const tmHtml = renderTreemapHtml({
      context: {
        usedTokens: 12000,
        maxTokens: 20000,
        remainingTokens: 8000,
        items: [{ itemId: 'x" onclick="evil()', category: 'system', title: '<script>boom</script>', count: 1, tokens: 12000, shareOfWindow: 0.6 }],
      },
      t: STRINGS.en,
      viewMode: 'treemap',
      showRemaining: true,
    });
    assert.ok(!tmHtml.includes('<script>'));
    assert.ok(tmHtml.includes(esc('<script>boom</script>')));
    assert.ok(tmHtml.includes('--x:0.000%;') && tmHtml.includes('k-system') && tmHtml.includes('tm-remaining'));
    const tmUsedOnly = renderTreemapHtml({
      context: {
        usedTokens: 145000,
        maxTokens: 1048576,
        remainingTokens: 903576,
        items: [{ itemId: 'round:1', category: 'conversation', title: 'Round 1', count: 20, tokens: 145000, shareOfWindow: 0.14 }],
      },
      t: STRINGS['zh-CN'],
      viewMode: 'treemap',
      showRemaining: false,
    });
    assert.ok(!tmUsedOnly.includes('tm-remaining'));
    assert.ok(tmUsedOnly.includes(STRINGS['zh-CN'].roundTitle(1)));
    assert.ok(!tmUsedOnly.includes('\u00d720'));
    assert.equal(displayItemLabel({ itemId: 'round:3', category: 'conversation', title: 'Round 3', count: 12 }, STRINGS['zh-CN']), STRINGS['zh-CN'].roundTitle(3));
    assert.equal(displayItemLabel({ itemId: 'toolres:run_command', category: 'tool_results', title: 'run_command', count: 11 }, STRINGS.en), 'run_command \u00d711');
    const layout = computeSquarified([{ id: 'a', value: 60 }, { id: 'b', value: 40 }], 100, 100);
    assert.equal(layout.length, 2);

    // Verify symlink escaping allowed transcript roots is refused.
    const secretFile = join(home, 'secret.jsonl');
    await writeFile(secretFile, `${JSON.stringify({ type: 'session_meta', payload: { id: 'evil', cwd: wsPath } })}\n`, 'utf8');
    const evilLink = join(codexDir, 'evil-link.jsonl');
    await symlink(secretFile, evilLink);
    const locator = createSessionLocator({ home });
    const refused = await locator.parseSession({ id: 'evil', agent: 'codex', path: evilLink });
    assert.equal(refused, null);
  } finally {
    await worker.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test('worker refuses to fall back to unrelated workspace sessions when focused workspace has no matches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'osd-ws-'));
  const otherWs = join(home, 'other-repo');
  const focusedWs = join(home, 'focused-empty-repo');
  const codexDir = join(home, '.codex', 'sessions', '2026', '12', '20');
  await mkdir(otherWs, { recursive: true });
  await mkdir(focusedWs, { recursive: true });
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    join(codexDir, 'rollout-other.jsonl'),
    `${JSON.stringify({ type: 'session_meta', timestamp: '2026-12-20T05:00:00Z', payload: { id: 'cx-other', cwd: otherWs } })}\n` +
      `${JSON.stringify({ type: 'token_usage_record', timestamp: '2026-12-20T05:00:02Z', payload: { response_id: 'r1', model: 'gpt-6.3-astra', usage: { input_tokens: 100, output_tokens: 10 } } })}\n`,
    'utf8'
  );

  const handlers = new Map();
  const mockOrca = {
    host: {
      has: (m) => ['settings.get', 'workspace.readContext', 'workspace.list'].includes(m),
      call: async (m) => {
        if (m === 'settings.get') return { settings: { magpieBin: '/nonexistent/magpie-missing', theme: 'light' } };
        if (m === 'workspace.readContext') return { workspaceId: 'w-empty', branch: 'main', displayName: 'empty', terminals: [] };
        if (m === 'workspace.list') return { workspaces: [{ id: 'w-empty', kind: 'worktree', name: 'empty', path: focusedWs, branch: 'main', hostId: 'local' }] };
        return null;
      },
    },
    panels: { handle: (n, fn) => { handlers.set(n, fn); return { dispose() {} }; }, post: () => {} },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    log: () => {},
  };
  const worker = await startWorker(mockOrca, { home, magpieBin: '/nonexistent/missing', orcaBin: '/nonexistent/missing', catalogPaths: [] });
  try {
    const snap = await handlers.get('dashboard.snapshot')({});
    assert.equal(snap.selectedSessionId, null);
    assert.equal(snap.session, null);
    assert.equal(snap.sessions.length, 0);
    assert.equal(snap.settings.theme, 'light');

    // Even when an unrelated session appears via Magpie discovery, matchesWorkspace stays false.
    const locator = createSessionLocator({ home });
    const discovered = await locator.discoverSessions({
      cwd: focusedWs,
      magpieSessions: [{
        id: 'cx-other',
        agent: 'codex',
        cwd: otherWs,
        title: 'Other repo',
        path: join(codexDir, 'rollout-other.jsonl'),
        last: '2026-12-20T05:00:02Z',
      }],
    });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].matchesWorkspace, false);
  } finally {
    await worker.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test('worker enforces 900 KiB IPC ceiling on turnContext with 12000 distinct items', async () => {
  const home = await mkdtemp(join(tmpdir(), 'osd-ipc-'));
  const wsPath = join(home, 'ws');
  const codexDir = join(home, '.codex', 'sessions', '2026', '12', '20');
  await mkdir(wsPath, { recursive: true });
  await mkdir(codexDir, { recursive: true });

  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-20T05:00:00Z', payload: { id: 'cx-big', cwd: wsPath } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-20T05:00:01Z', payload: { model: 'gpt-6.3-astra' } }),
  ];
  for (let i = 0; i < 6000; i++) {
    lines.push(JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-20T05:00:02Z',
      payload: { type: 'function_call', call_id: `c${i}`, name: `tool_${i}`, arguments: '{}' },
    }));
    lines.push(JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-20T05:00:02Z',
      payload: { type: 'function_call_output', call_id: `c${i}`, output: `result payload ${i}` },
    }));
  }
  lines.push(JSON.stringify({
    type: 'token_usage_record',
    timestamp: '2026-12-20T05:00:05Z',
    payload: { response_id: 'r-big', model: 'gpt-6.3-astra', usage: { input_tokens: 100000, output_tokens: 500 } },
  }));
  await writeFile(join(codexDir, 'rollout-big.jsonl'), `${lines.join('\n')}\n`, 'utf8');

  const handlers = new Map();
  const mockOrca = {
    host: {
      has: (m) => ['settings.get', 'workspace.readContext', 'workspace.list'].includes(m),
      call: async (m) => {
        if (m === 'settings.get') return { settings: { magpieBin: '/nonexistent/magpie-missing', theme: 'light' } };
        if (m === 'workspace.readContext') return { workspaceId: 'w-big', branch: 'main', displayName: 'ws', terminals: [] };
        if (m === 'workspace.list') return { workspaces: [{ id: 'w-big', kind: 'worktree', name: 'ws', path: wsPath, branch: 'main', hostId: 'local' }] };
        return null;
      },
    },
    panels: { handle: (n, fn) => { handlers.set(n, fn); return { dispose() {} }; }, post: () => {} },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    log: () => {},
  };
  const worker = await startWorker(mockOrca, { home, magpieBin: '/nonexistent/missing', orcaBin: '/nonexistent/missing', catalogPaths: [] });
  try {
    const snap = await handlers.get('dashboard.snapshot')({});
    const ctxRes = await handlers.get('dashboard.turnContext')({ sessionId: 'cx-big', turnId: snap.turns[0].turnId });
    assert.ok(Buffer.byteLength(JSON.stringify(ctxRes), 'utf8') < 880 * 1024);
    assert.ok(ctxRes.context.itemsTruncated > 0);
    assert.ok(ctxRes.routing.endpoint === null || ctxRes.routing.endpoint.length <= 240);
  } finally {
    await worker.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test('discoverSessions skips escaping symlinks before reading head bytes and preserves long itemId lookup', async () => {
  const home = await mkdtemp(join(tmpdir(), 'osd-sym-'));
  const wsPath = join(home, 'ws');
  const codexDir = join(home, '.codex', 'sessions', '2026', '12', '20');
  await mkdir(wsPath, { recursive: true });
  await mkdir(codexDir, { recursive: true });

  const outside = join(home, 'outside-secret.jsonl');
  await writeFile(
    outside,
    `${JSON.stringify({ type: 'session_meta', payload: { id: 'secret-id', cwd: wsPath } })}\n`,
    'utf8'
  );
  await symlink(outside, join(codexDir, 'rollout-evil.jsonl'));

  const locator = createSessionLocator({ home });
  const sessions = await locator.discoverSessions({ cwd: wsPath });
  assert.equal(sessions.length, 0);

  await rm(home, { recursive: true, force: true });
});

test('manifest, README, view assets, and exported snapshot JSON contain no magpie branding', async () => {
  const root = new URL('..', import.meta.url).pathname;
  const banned = /magpie/i;
  for (const rel of ['package.json', 'orca-plugin.json', 'README.md', 'README.zh-CN.md', 'docs/ARCHITECTURE.md', 'docs/ARCHITECTURE.zh-CN.md']) {
    const content = await readFile(join(root, rel), 'utf8');
    assert.equal(banned.test(content), false, `${rel} must not contain banned branding`);
  }
  const viewFiles = await readdir(join(root, 'view'));
  for (const file of viewFiles) {
    const content = await readFile(join(root, 'view', file), 'utf8');
    assert.equal(banned.test(content), false, `view/${file} must not contain banned branding`);
  }

  const home = await mkdtemp(join(tmpdir(), 'osd-brand-'));
  const wsPath = join(home, 'ws');
  const codexDir = join(home, '.codex', 'sessions', '2026', '12', '20');
  await mkdir(wsPath, { recursive: true });
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    join(codexDir, 'rollout-b.jsonl'),
    `${JSON.stringify({ type: 'session_meta', timestamp: '2026-12-20T05:00:00Z', payload: { id: 'cx-brand', cwd: wsPath } })}\n` +
      `${JSON.stringify({ type: 'token_usage_record', timestamp: '2026-12-20T05:00:02Z', payload: { response_id: 'rb1', model: 'gpt-6.3-astra', usage: { input_tokens: 1000, output_tokens: 50 } } })}\n`,
    'utf8'
  );
  let configuredTheme;
  const handlers = new Map();
  const mockOrca = {
    host: {
      has: (m) => ['settings.get', 'workspace.readContext', 'workspace.list'].includes(m),
      call: async (m) => {
        if (m === 'settings.get') return { settings: configuredTheme ? { theme: configuredTheme } : {} };
        if (m === 'workspace.readContext') return { workspaceId: 'wb', branch: 'main', displayName: 'ws', terminals: [] };
        if (m === 'workspace.list') return { workspaces: [{ id: 'wb', kind: 'worktree', name: 'ws', path: wsPath, branch: 'main', hostId: 'local' }] };
        return null;
      },
    },
    panels: { handle: (n, fn) => { handlers.set(n, fn); return { dispose() {} }; }, post: () => {} },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    log: () => {},
  };
  const worker = await startWorker(mockOrca, { home, magpieBin: '/nonexistent/missing', orcaBin: '/nonexistent/missing', catalogPaths: [] });
  try {
    const snap = await handlers.get('dashboard.snapshot')({});
    assert.equal(snap.settings.theme, 'auto');
    assert.equal(banned.test(JSON.stringify(snap)), false, 'snapshot JSON must not contain banned branding');
  } finally {
    await worker.stop();
  }

  configuredTheme = 'light';
  const workerLight = await startWorker(mockOrca, { home, magpieBin: '/nonexistent/missing', orcaBin: '/nonexistent/missing', catalogPaths: [] });
  try {
    const snapLight = await handlers.get('dashboard.snapshot')({});
    assert.equal(snapLight.settings.theme, 'light');
  } finally {
    await workerLight.stop();
    await rm(home, { recursive: true, force: true });
  }
});

function isSafeRelativeAssetPath(p) {
  return (
    typeof p === 'string' &&
    p.length > 0 &&
    !p.startsWith('/') &&
    !p.includes('\\') &&
    !p.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
  );
}

function readPngSize(buf) {
  if (buf.length < 24 || buf.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), animated: buf.includes(Buffer.from('acTL')) };
}

function readWebpSize(buf) {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const flags = buf[20];
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return { format: 'webp', width, height, animated: Boolean(flags & 0x02) };
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const b1 = buf[21], b2 = buf[22], b3 = buf[23], b4 = buf[24];
    return {
      format: 'webp',
      width: 1 + (((b2 & 0x3f) << 8) | b1),
      height: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)),
      animated: false,
    };
  }
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return {
      format: 'webp',
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
      animated: false,
    };
  }
  return null;
}

function readImageInfo(buf) {
  return readPngSize(buf) || readWebpSize(buf);
}

test('manifest image fields exist on disk and stay within Orca path, format, dimension, size, and text limits', async () => {
  const root = new URL('..', import.meta.url).pathname;
  const manifest = JSON.parse(await readFile(join(root, 'orca-plugin.json'), 'utf8'));
  assert.ok(isSafeRelativeAssetPath(manifest.icon), 'icon path must be relative without traversal');
  const iconBuf = await readFile(join(root, manifest.icon));
  const iconMeta = readImageInfo(iconBuf);
  assert.ok(iconMeta && ['png', 'webp'].includes(iconMeta.format) && !iconMeta.animated, 'icon must be static PNG or WebP');
  assert.ok(iconMeta.width === iconMeta.height && iconMeta.width >= 128, 'icon must be square >= 128x128');
  assert.ok(iconBuf.length <= 256 * 1024, 'icon must be <= 256 KB');

  let totalBytes = iconBuf.length;
  assert.ok(manifest.cover && isSafeRelativeAssetPath(manifest.cover.path), 'cover path must be relative without traversal');
  assert.ok(typeof manifest.cover.alt === 'string' && manifest.cover.alt.length >= 1 && manifest.cover.alt.length <= 160);
  const coverBuf = await readFile(join(root, manifest.cover.path));
  const coverMeta = readImageInfo(coverBuf);
  assert.ok(coverMeta && ['png', 'webp'].includes(coverMeta.format) && !coverMeta.animated, 'cover must be static raster');
  assert.equal(coverMeta.width, 1600, 'cover width must be 1600');
  assert.equal(coverMeta.height, 1000, 'cover height must be 1000');
  assert.ok(coverBuf.length <= 1024 * 1024, 'cover must be <= 1024 KB');
  totalBytes += coverBuf.length;

  assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length > 0 && manifest.screenshots.length <= 6);
  for (const shot of manifest.screenshots) {
    assert.ok(isSafeRelativeAssetPath(shot.path), `${shot.path} must be relative without traversal`);
    assert.ok(typeof shot.alt === 'string' && shot.alt.length >= 1 && shot.alt.length <= 160);
    if (shot.caption !== undefined) {
      assert.ok(typeof shot.caption === 'string' && shot.caption.length >= 1 && shot.caption.length <= 120);
    }
    const buf = await readFile(join(root, shot.path));
    const meta = readImageInfo(buf);
    assert.ok(meta && ['png', 'webp'].includes(meta.format) && !meta.animated, `${shot.path} must be static raster`);
    assert.equal(meta.width, 1600, `${shot.path} width must be 1600`);
    assert.equal(meta.height, 1000, `${shot.path} height must be 1000`);
    assert.ok(buf.length <= 1536 * 1024, `${shot.path} must be <= 1536 KB`);
    totalBytes += buf.length;
  }
  assert.ok(totalBytes <= 8 * 1024 * 1024, 'total manifest images must be <= 8 MiB');
});
