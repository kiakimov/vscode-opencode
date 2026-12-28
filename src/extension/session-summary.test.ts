import { describe, expect, it } from 'vitest';
import { sessionSummary } from './session-summary';

describe('paused session duration', () => {
  const metadata = { opencode: { pauses: [{ messageId: 'paused', pausedAt: 11_000 }] } };
  const prompt = { info: { id: 'prompt', role: 'user', time: { created: 1_000 } }, parts: [] };
  const paused = { info: { id: 'paused', role: 'assistant', time: { created: 2_000 } }, parts: [] };

  it('retains work before a pause and closes the live duration', async () => {
    const messages = [prompt, paused];
    expect(
      await sessionSummary.fromRemote([], messages, [], async () => [], metadata)
    ).toMatchObject({
      durationMs: 10_000,
      activeStartedAt: null,
    });
    expect(paused.info.time).toEqual({ created: 2_000 });
  });

  it.each([true, false])(
    'excludes an hour paused before resuming with a new prompt: %s',
    async (newPrompt) => {
      const messages = [
        prompt,
        paused,
        ...(newPrompt
          ? [{ info: { id: 'resume', role: 'user', time: { created: 3_611_000 } }, parts: [] }]
          : []),
        {
          info: {
            id: 'answer',
            role: 'assistant',
            time: { created: 3_611_000, completed: 3_616_000 },
          },
          parts: [],
        },
      ];
      expect(
        await sessionSummary.fromRemote([], messages, [], async () => [], metadata)
      ).toMatchObject({
        durationMs: 15_000,
        activeStartedAt: null,
      });
    }
  );

  it('starts the resumed live timer at the new work period and clamps late completions', async () => {
    const messages = [
      prompt,
      { ...paused, info: { ...paused.info, time: { created: 2_000, completed: 3_600_000 } } },
      { info: { id: 'resume', role: 'user', time: { created: 3_611_000 } }, parts: [] },
      { info: { id: 'answer', role: 'assistant', time: { created: 3_612_000 } }, parts: [] },
    ];
    expect(
      await sessionSummary.fromRemote([], messages, [], async () => [], metadata)
    ).toMatchObject({
      durationMs: 10_000,
      activeStartedAt: 3_611_000,
    });
  });
});

describe('session summary costs', () => {
  it('preserves fractional costs from full histories with descendant token snapshots', async () => {
    const messages = [{ info: { role: 'assistant', cost: 0.004, tokens: { input: 100 } } }];
    const descendants = [
      {
        id: 'child',
        tokens: { input: 900 },
        messages: [{ info: { role: 'assistant', cost: 0.066, tokens: { input: 800 } } }],
      },
    ];
    const summary = await sessionSummary.fromRemote([], messages, descendants, async () =>
      descendants.map((child) => child.messages)
    );
    expect(summary.tokenBreakdown?.session.cost).toBe(0.004);
    expect(summary.tokenBreakdown?.subagents.cost).toBe(0.066);
    expect(summary.tokenBreakdown?.subagents.input).toBe(900);
  });
});

describe('session summary context', () => {
  type HistoryTokens = {
    input?: number | string;
    output?: number;
    reasoning?: number;
    cache?: { read: number; write: number };
  };
  type HistoryRoute = {
    mode?: string;
    providerID?: string;
    modelID?: string;
    credentialID?: string;
  };
  const assistant = (id: string, tokens: HistoryTokens | undefined, route: HistoryRoute = {}) => ({
    info: { id, role: 'assistant', providerID: 'openai', modelID: 'gpt', tokens, ...route },
    parts: [],
  });
  const compaction = (status: 'running' | 'completed') => ({
    info: { id: 'compact', role: 'user', time: { created: 1 } },
    parts: [{ type: 'compaction', status }],
  });
  const summarize = (messages: unknown[]) =>
    sessionSummary.fromRemote([], messages, [], async () => []);

  it('measures the latest response with the composer token sum', async () => {
    const summary = await summarize([
      assistant('old', { input: 1, output: 1 }),
      assistant('latest', {
        input: 100,
        output: 20,
        reasoning: 5,
        cache: { read: 1_000, write: 50 },
      }),
      assistant('failed', { input: 0, output: 0 }),
    ]);
    expect(summary.context).toEqual({ used: 1_175, providerID: 'openai', modelID: 'gpt' });
  });

  it('includes subagent-mode responses in the session', async () => {
    const summary = await summarize([
      assistant('primary', { input: 10 }),
      assistant('subagent', { input: 40 }, { mode: 'subagent', modelID: 'mini' }),
    ]);
    expect(summary.context).toEqual({ used: 40, providerID: 'openai', modelID: 'mini' });
  });

  it('omits the context after a settled compaction until a response measures it', async () => {
    const before = assistant('before', { input: 500 });
    expect((await summarize([before, compaction('completed')])).context).toBeUndefined();
    expect((await summarize([before, compaction('running')])).context).toEqual({
      used: 500,
      providerID: 'openai',
      modelID: 'gpt',
    });
    expect(
      (await summarize([before, compaction('completed'), assistant('after', { input: 30 })]))
        .context
    ).toEqual({ used: 30, providerID: 'openai', modelID: 'gpt' });
  });

  it('names the sign-in that served the latest response', async () => {
    const summary = await summarize([
      assistant('first', { input: 5 }, { credentialID: 'cred_work' }),
      assistant('latest', { input: 6 }, { credentialID: 'cred_personal' }),
    ]);
    expect(summary.model).toEqual({
      providerID: 'openai',
      modelID: 'gpt',
      credentialID: 'cred_personal',
    });
  });

  it('keeps the latest real route when a later status record has no model', async () => {
    // V2 projects an interrupted or failed turn without a known model with empty IDs.
    const summary = await summarize([
      assistant('served', { input: 5 }),
      assistant('interrupted', undefined, { providerID: '', modelID: '' }),
    ]);
    expect(summary.model).toEqual({ providerID: 'openai', modelID: 'gpt' });
  });

  it('reads a nested model route', async () => {
    const summary = await summarize([
      {
        info: {
          id: 'v2',
          role: 'assistant',
          model: { providerID: 'local', modelID: 'v2' },
          tokens: { input: 7 },
        },
        parts: [],
      },
    ]);
    expect(summary.context).toEqual({ used: 7, providerID: 'local', modelID: 'v2' });
  });

  it.each([
    ['missing tokens', [assistant('none', undefined)]],
    ['malformed tokens', [assistant('bad', { input: '5' })]],
    ['no model route', [assistant('route', { input: 5 }, { providerID: undefined })]],
    ['incomplete history', [sessionSummary.omittedHistory()[0], assistant('a', { input: 5 })]],
  ])('omits the context with %s', async (_label, messages) => {
    expect((await summarize(messages)).context).toBeUndefined();
  });
});

describe('session summary models', () => {
  it('lists distinct models with usage across the session and its descendants', async () => {
    const assistant = (providerID: string, modelID: string, input: number) => ({
      info: { role: 'assistant', providerID, modelID, tokens: { input } },
    });
    const messages = [assistant('openai', 'gpt', 10), assistant('openai', 'gpt', 20)];
    const descendants = [
      {
        id: 'child',
        tokens: undefined,
        messages: [
          assistant('anthropic', 'opus', 5),
          assistant('google', 'failed-before-usage', 0),
          {
            info: {
              role: 'assistant',
              model: { providerID: 'local', modelID: 'v2' },
              tokens: { output: 3 },
            },
          },
        ],
      },
    ];
    const summary = await sessionSummary.fromRemote([], messages, descendants, async () =>
      descendants.map((child) => child.messages)
    );
    expect(summary.models).toEqual([
      { providerID: 'openai', modelID: 'gpt' },
      { providerID: 'anthropic', modelID: 'opus' },
      { providerID: 'local', modelID: 'v2' },
    ]);
  });
});
