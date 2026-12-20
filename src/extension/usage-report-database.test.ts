/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Mock VS Code and inspect worker options/replies while counting real SQLite work against isolated fixtures. */
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProgressOptions } from 'vscode';
import type { WorkerOptions } from 'node:worker_threads';
import type * as workerThreads from 'node:worker_threads';
import { asRecord } from '../shared/type-utils';
import {
  archiveSessionUsage,
  readAllTimeUsageCsv,
  UsageReportService,
} from './usage-report-service';
import { usageDatabasePaths } from './usage-database-paths';
import { OpenCodeV2SessionState } from './opencode/v2/session-state';

const mocks = vi.hoisted(() => ({ content: '' }));
const archiveWork = vi.hoisted(() => ({ metadataReads: 0, originalRoleReads: 0, jsonCalls: 0 }));
const reportWork = vi.hoisted(() => ({
  promptSetEntries: -1,
  promptRows: -1,
  promptInserts: -1,
  tempStore: -1,
  tempCache: -1,
}));
// Scaled row caps let cap-bypass tests prove the same branches with thousands of rows instead of
// a million. `passed` records the production caps the host sent before the override.
type WorkerCaps = {
  override:
    | { maxAssistantRows?: number; maxScannedAssistantRows?: number; maxCsvRows?: number }
    | undefined;
  passed: Array<{
    maxAssistantRows: unknown;
    maxScannedAssistantRows: unknown;
    maxCsvRows: unknown;
  }>;
};
const workerCaps = vi.hoisted((): WorkerCaps => ({ override: undefined, passed: [] }));
// When `observe` is set, each report or CSV worker reports how it ran the compact assistant usage
// projection (result columns sessionID, messageID and fields): the statement method (`iterate`
// streams, `all` materializes) and the bound trailing LIMIT (-1 means unbounded).
type AssistantScanLog = {
  observe: boolean;
  runs: Array<Array<{ method: unknown; limit: unknown }>>;
};
const assistantScans = vi.hoisted((): AssistantScanLog => ({ observe: false, runs: [] }));
// JSON extraction calls made before the first all-time prompt is stored for aggregation.
const aggregationStart = vi.hoisted(() => ({ jsonCalls: -1 }));
vi.mock('node:worker_threads', async (importOriginal) => {
  const original = await importOriginal<typeof workerThreads>();
  return {
    ...original,
    Worker: class extends original.Worker {
      constructor(filename: string | URL, requestedOptions?: WorkerOptions) {
        const data = asRecord(requestedOptions?.workerData);
        let options = requestedOptions;
        if (data && workerCaps.override) {
          workerCaps.passed.push({
            maxAssistantRows: data.maxAssistantRows,
            maxScannedAssistantRows: data.maxScannedAssistantRows,
            maxCsvRows: data.maxCsvRows,
          });
          options = { ...requestedOptions, workerData: { ...data, ...workerCaps.override } };
        }
        let source = filename;
        if (
          typeof source === 'string' &&
          options?.eval &&
          Array.isArray(asRecord(options.workerData)?.windows)
        ) {
          if (assistantScans.observe) {
            source = source.replace(
              "const { DatabaseSync } = require('node:sqlite');",
              String.raw`const { DatabaseSync, StatementSync } = require('node:sqlite');
            const usageScans = [];
            for (const method of ['iterate', 'all']) {
              const run = StatementSync.prototype[method];
              StatementSync.prototype[method] = function(...args) {
                const columns = new Set(this.columns().map((column) => column.name));
                if (['sessionID', 'messageID', 'fields'].every((name) => columns.has(name)) && /\blimit\s+\?\s*;?\s*$/i.test(this.sourceSQL)) usageScans.push({ method, limit: args.at(-1) });
                return run.apply(this, args);
              };
            }`
            );
          } else {
            source = source.replace(
              "const { DatabaseSync } = require('node:sqlite');",
              "const { DatabaseSync } = require('node:sqlite'); const usageScans = undefined;"
            );
          }
          source = source
            .replace(
              'parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });',
              'parentPort.postMessage({ error: error instanceof Error ? error.message : String(error), usageScans });'
            )
            .replace(
              "      database.exec('BEGIN');",
              String.raw`
            database.exec('BEGIN'); const probe = { metadataReads: 0, originalRoleReads: 0, jsonCalls: 0 };
            const builtins = new DatabaseSync(':memory:');
            const extracts = new Map();
            database.function('json_extract', { deterministic: true, varargs: true }, function(...args) {
              probe.jsonCalls++;
              if (args[1] === '$.varroLegacyImport.sourceSessionID') probe.metadataReads++;
              if (args[1] === '$.role') probe.originalRoleReads++;
              let extract = extracts.get(args.length);
              if (!extract) { extract = builtins.prepare('SELECT json_extract(' + args.map(() => '?').join(',') + ') AS value'); extracts.set(args.length, extract); }
              return extract.get(...args).value;
            });
          `
            )
            .replace(
              'parentPort.postMessage({ archived: archiveSessions.length });',
              'parentPort.postMessage({ archived: archiveSessions.length, probe });'
            )
            .replace(
              'rowCount: csvGroups.size });',
              'rowCount: csvGroups.size, probe, usageScans });'
            )
            .replace(
              'insertReportPrompt.run(index, promptID, route);',
              'probe.firstPromptJsonCalls ??= probe.jsonCalls; probe.promptInserts = (probe.promptInserts ?? 0) + 1; insertReportPrompt.run(index, promptID, route);'
            )
            .replace(
              'sessionCount: Number(sessionCount),',
              String.raw`probe: { ...probe,
                promptSetEntries: aggregates.reduce((count, window) => count + window.promptIDs.size + [...window.groups.values()].reduce((sum, group) => sum + group.promptIDs.size, 0), 0),
                promptRows: workerData.allTimeReport ? database.prepare('SELECT count(*) AS count FROM usage_report_prompt').get().count : 0,
                promptInserts: probe.promptInserts ?? 0,
                tempStore: database.prepare('PRAGMA temp_store').get().temp_store,
                tempCache: database.prepare('PRAGMA temp.cache_size').get().cache_size,
              }, usageScans, sessionCount: Number(sessionCount),`
            );
        }
        super(source, options);
        this.on('message', (value: unknown) => {
          const scans = asRecord(value)?.usageScans;
          if (Array.isArray(scans)) {
            assistantScans.runs.push(
              scans.map((scan) => ({
                method: asRecord(scan)?.method,
                limit: asRecord(scan)?.limit,
              }))
            );
          }
          const probe = asRecord(asRecord(value)?.probe);
          if (
            typeof probe?.metadataReads === 'number' &&
            typeof probe.originalRoleReads === 'number'
          ) {
            archiveWork.metadataReads = probe.metadataReads;
            archiveWork.originalRoleReads = probe.originalRoleReads;
            if (typeof probe.jsonCalls === 'number') archiveWork.jsonCalls = probe.jsonCalls;
            if (typeof probe.firstPromptJsonCalls === 'number')
              aggregationStart.jsonCalls = probe.firstPromptJsonCalls;
            for (const key of [
              'promptSetEntries',
              'promptRows',
              'promptInserts',
              'tempStore',
              'tempCache',
            ] as const) {
              if (typeof probe[key] === 'number') reportWork[key] = probe[key];
            }
          }
        });
      }
    },
  };
});
vi.mock('vscode', () => ({
  ProgressLocation: { Notification: 15 },
  commands: { executeCommand: vi.fn() },
  workspace: {
    // Keep the separate cache-write column so expected rows check every token bucket.
    getConfiguration: () => ({
      get: (key: string, defaultValue: boolean): boolean =>
        key === 'usageReports.showCacheWrite' || defaultValue,
    }),
    openTextDocument: async (options: { content: string }) => {
      mocks.content = options.content;
      return { uri: 'untitled:usage' };
    },
  },
  window: {
    withProgress: async (_options: ProgressOptions, task: () => Promise<string>) => task(),
    showTextDocument: vi.fn(),
    showErrorMessage: vi.fn(),
  },
}));

const directories: string[] = [];
afterEach(async () => {
  workerCaps.override = undefined;
  workerCaps.passed = [];
  assistantScans.observe = false;
  assistantScans.runs = [];
  aggregationStart.jsonCalls = -1;
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

async function fixture() {
  const parent = resolve('artifacts/ai-test-data');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'usage-'));
  directories.push(directory);
  const path = join(directory, 'opencode.db');
  vi.stubEnv('OPENCODE_DB', path);
  vi.stubEnv('XDG_STATE_HOME', directory);
  vi.stubEnv('VARRO_TEST_STATE_ROOT', join(directory, 'varro-state'));
  const database = new DatabaseSync(path);
  // Seed rows commit one by one. Flushing each commit let a busy Windows disk use up the test
  // deadline before the report started. These settings apply only to this fixture connection.
  database.exec('PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY;');
  database.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER, metadata TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
      CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id, seq);`);
  const now = Date.now();
  function add(count: number, id: string, updated: number, model: string, sourceID?: string) {
    const data = {
      model: { providerID: 'provider', id: model },
      time: { created: now - 2_000, completed: now },
      tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
    };
    database
      .prepare('INSERT INTO session_v2 VALUES (?, ?, ?)')
      .run(
        id,
        updated,
        sourceID ? JSON.stringify({ varroLegacyImport: { sourceSessionID: sourceID } }) : null
      );
    const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    insert.run(`${id}-prompt`, id, 'user', 1, '{}');
    insert.run(`${id}-reply`, id, 'assistant', 2, JSON.stringify(data));
    if (count === 2) insert.run(`${id}-reply-2`, id, 'assistant', 3, JSON.stringify(data));
  }
  async function report(allTime = false) {
    const before = database.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all();
    database.close();
    const request = vi.fn();
    const start = vi.fn();
    await new UsageReportService({ request }, start).openReport(allTime);
    expect(request).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    const check = new DatabaseSync(path, { readOnly: true });
    expect(check.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()).toEqual(
      before
    );
    check.close();
    return mocks.content;
  }
  function auxiliary(
    sessionID: string,
    id: string,
    created: number,
    source = 'generate',
    overrides: {
      cost?: number | null;
      private?: string;
      providerID?: string;
      modelID?: string;
      variant?: string;
    } = {}
  ) {
    database.exec(`CREATE TABLE IF NOT EXISTS event (id TEXT PRIMARY KEY, aggregate_id TEXT, seq INTEGER, created INTEGER, type TEXT, data TEXT);
      CREATE INDEX IF NOT EXISTS event_aggregate_type_seq_idx ON event(aggregate_id, type, seq);`);
    database.prepare('INSERT INTO event VALUES (?, ?, ?, ?, ?, ?)').run(
      id,
      sessionID,
      1,
      created,
      'session.usage.recorded.1',
      JSON.stringify({
        sessionID,
        source,
        cost: 0.125,
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
        ...overrides,
      })
    );
  }
  return { add, auxiliary, report, now, database, path };
}

/** An auxiliary usage log that finished syncing without any generation records. */
function syncedEmptyLog(sessionID: string) {
  return `data: ${JSON.stringify({ type: 'log.synced', aggregateID: sessionID })}\n\n`;
}

describe('local usage database versions', () => {
  it('retains saved V2 message timing in reports, CSV and archived usage', async () => {
    const { add, database, report, now } = await fixture();
    add(1, 'seed', now, 'seed');
    await archiveSessionUsage([{ id: 'seed', directory: '/project', updated: now }]);
    add(1, 'live', now, 'saved-model');
    const started = Date.UTC(2025, 1, 2, 23, 59, 55);
    database
      .prepare(
        "UPDATE session_message SET data=json_set(data,'$.time.created',?,'$.time.completed',?) WHERE id='live-reply'"
      )
      .run(started, started + 30_000);
    const archive = new DatabaseSync(usageDatabasePaths().archivePath);
    try {
      archive.exec(`CREATE TABLE usage_original_timing (
        session_id TEXT, message_id TEXT, source_session_id TEXT, source_message_id TEXT,
        time_created INTEGER, provider_id TEXT, model_id TEXT, time_completed INTEGER,
        provenance TEXT, PRIMARY KEY(session_id,message_id)); PRAGMA user_version=1;`);
      archive
        .prepare('INSERT INTO usage_original_timing VALUES (?,?,?,?,?,?,?,?,?)')
        .run(
          'live',
          'live-reply',
          'live',
          'live-reply',
          started,
          'provider',
          'saved-model',
          started + 2000,
          'v1-message'
        );
    } finally {
      archive.close();
    }
    const csv = await readAllTimeUsageCsv();
    expect(csv.csv).toContain('2025-02-02,provider,saved-model');
    expect(await report(true)).toContain('| provider | saved-model | 1 | 21 | 2s |');
    await archiveSessionUsage([{ id: 'live', directory: '/project', updated: now }]);
    await rm(usageDatabasePaths().databasePath);
    expect(await readAllTimeUsageCsv()).toEqual(csv);
  });

  it('reports Yesterday between local midnights in both SQLite and API reports', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 2, 12).getTime());
    try {
      const { database, report, now } = await fixture();
      const today = new Date(2026, 10, 2).getTime();
      const yesterday = new Date(2026, 10, 1).getTime();
      const messages = [
        { model: 'before-yesterday', completed: yesterday - 1 },
        { model: 'start-of-yesterday', completed: yesterday },
        { model: 'end-of-yesterday', completed: today - 1 },
        { model: 'start-of-today', completed: today },
      ].map(({ model, completed }) => ({
        id: model,
        role: 'assistant',
        parentID: `prompt-${model}`,
        providerID: 'provider',
        modelID: model,
        time: { created: completed - 2000, completed },
        tokens: { input: 10, output: 5 },
      }));
      database.prepare('INSERT INTO session_v2 VALUES (?, ?, NULL)').run('one', now);
      const insert = database.prepare(
        "INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?)"
      );
      for (const [index, message] of messages.entries())
        insert.run(message.id, 'one', index, JSON.stringify(message));
      const localContent = await report();
      const request = vi.fn(async (_method: string, path: string) => {
        if (path.startsWith('/experimental/session'))
          return [{ id: 'one', directory: '/project', time: { updated: now } }];
        // The session has no auxiliary generation usage.
        if (path.includes('/log?')) return syncedEmptyLog('one');
        return messages.map((info) => ({ info }));
      });
      await new UsageReportService({ request, isAttachOnly: true }, vi.fn()).openReport();

      expect(mocks.content).toEqual(localContent);
      expect(localContent.match(/^## .+$/gm)).toEqual([
        '## Today',
        '## Yesterday',
        '## Last 7 rolling days',
        '## Last 30 rolling days',
      ]);
      const section = localContent.split('## Yesterday\n')[1]?.split('\n## ')[0];
      expect(section).toContain('| provider | start-of-yesterday | 1 | 15 | 2s |');
      expect(section).toContain('| provider | end-of-yesterday | 1 | 15 | 2s |');
      expect(section).toContain('| **Total** |  | 2 | 30 | 4s |');
    } finally {
      clock.mockRestore();
    }
  });

  it.each([false, true])(
    'includes generation usage for old idle sessions without adding prompts or duration, allTime=%s',
    async (allTime) => {
      const { add, auxiliary, database, report, now, path } = await fixture();
      const old = now - 60 * 86400000;
      add(2, 'idle', old, 'old-model');
      database
        .prepare(
          "UPDATE session_message SET data=json_set(data,'$.time.created',?,'$.time.completed',?) WHERE type='assistant'"
        )
        .run(old, old + 2000);
      auxiliary('idle', 'side-question', now - 1000);
      auxiliary('idle', 'warming', now);
      auxiliary('foreign-session', 'foreign', now);
      const before = database.prepare('SELECT * FROM event ORDER BY id').all();
      const content = await report(allTime);
      const today = content.split('## Today\n')[1]?.split('\n## ')[0];
      expect(today).toContain(
        '| Unattributed | Session generation | 0 | 42 | - | 20 | 10 | 4 | 6 | 2 | 21.4% |'
      );
      expect(today).toContain('| **Total** |  | 0 | 42 | - |');
      expect(today).not.toContain('old-model');
      expect(content).toContain('from 1 sessions scanned');
      const check = new DatabaseSync(path, { readOnly: true });
      expect(check.prepare('SELECT * FROM event ORDER BY id').all()).toEqual(before);
      check.close();
    }
  );

  it('exports and archives auxiliary tokens and reported cost exactly once without inventing model identity', async () => {
    const { add, auxiliary, database, now } = await fixture();
    add(2, 'copy', now, 'selected-model', 'original');
    const date = Date.UTC(2025, 0, 2);
    auxiliary('copy', 'side-question', date);
    auxiliary('copy', 'warming', date + 1, 'generate', { cost: 0 });
    auxiliary('copy', 'title', date + 2, 'title', { cost: null });
    auxiliary('copy', 'compact', date + 3, 'compaction');
    auxiliary('original', 'discard-legacy-auxiliary', date);
    auxiliary('copy', 'not-auxiliary', date, 'other');
    database.prepare("UPDATE event SET type='session.step.ended.1' WHERE id='not-auxiliary'").run();
    const before = database.prepare('SELECT * FROM event ORDER BY id').all();
    const live = await readAllTimeUsageCsv();
    expect(live.rowCount).toBe(4);
    expect(live.csv).toContain(
      '2025-01-02,unknown,unknown,unknown,0,20,10,4,6,2,42,0.125,0,generate,2,2\r\n'
    );
    expect(live.csv).toContain(
      '2025-01-02,unknown,unknown,unknown,0,10,5,2,3,1,21,,0,title,1,0\r\n'
    );
    expect(live.csv).toContain(
      '2025-01-02,unknown,unknown,unknown,0,10,5,2,3,1,21,0.125,0,compaction,1,1\r\n'
    );
    expect(live.csv).not.toContain('discard-legacy');
    await archiveSessionUsage([{ id: 'copy', directory: '/project', updated: now }]);
    await archiveSessionUsage([{ id: 'copy', directory: '/project', updated: now }]);
    expect(await readAllTimeUsageCsv()).toEqual(live);
    expect(database.prepare('SELECT * FROM event ORDER BY id').all()).toEqual(before);
    const archive = new DatabaseSync(usageDatabasePaths().archivePath, { readOnly: true });
    expect(archive.prepare('SELECT count(*) AS count FROM usage_auxiliary').get()?.count).toBe(4);
    expect(archive.prepare('SELECT count(*) AS count FROM usage_message').get()?.count).toBe(2);
    archive.close();
    database.exec('DELETE FROM event; DELETE FROM session_message; DELETE FROM session_v2;');
    database.close();
    await rm(usageDatabasePaths().databasePath);
    expect(await readAllTimeUsageCsv()).toEqual(live);
  });

  it('reads old archives without auxiliary tables without migrating them during reports', async () => {
    const { add, database, now } = await fixture();
    add(2, 'old', now, 'old-model');
    await archiveSessionUsage([{ id: 'old', directory: '/project', updated: now }]);
    const archive = new DatabaseSync(usageDatabasePaths().archivePath);
    archive.exec('DROP TABLE usage_auxiliary');
    const before = archive.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
    await readAllTimeUsageCsv();
    expect(archive.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all()).toEqual(
      before
    );
    archive.close();
    database.close();
  });

  it('retains recent auxiliary-only activity after archival even when the session timestamp is old', async () => {
    const { add, auxiliary, database, now } = await fixture();
    const old = now - 60 * 86400000;
    add(2, 'idle', old, 'old-model');
    database
      .prepare(
        "UPDATE session_message SET data=json_set(data,'$.time.created',?,'$.time.completed',?) WHERE type='assistant'"
      )
      .run(old, old + 2000);
    auxiliary('idle', 'warming', now);
    await archiveSessionUsage([{ id: 'idle', directory: '/project', updated: old }]);
    database.close();
    await rm(usageDatabasePaths().databasePath);
    await new UsageReportService({ request: vi.fn() }, vi.fn()).openReport();
    const today = mocks.content.split('## Today\n')[1]?.split('\n## ')[0];
    expect(today).toContain('| Unattributed | Session generation | 0 | 21 | - |');
    expect(today).not.toContain('old-model');
  });

  it('does not decode unrelated event bodies and archives only scalar auxiliary usage', async () => {
    const { add, auxiliary, database, now } = await fixture();
    add(2, 'one', now, 'model');
    auxiliary('one', 'generation', now, 'generate', {
      private: 'PRIVATE_RESPONSE',
      providerID: 'wrong',
      modelID: 'wrong',
      variant: 'high',
    });
    database
      .prepare('INSERT INTO event VALUES (?,?,?,?,?,?)')
      .run('tool', 'one', 2, now, 'session.tool.called.1', 'not valid JSON');
    const csv = await readAllTimeUsageCsv();
    expect(csv.csv).not.toContain('PRIVATE_RESPONSE');
    expect(csv.csv).not.toContain('wrong');
    await archiveSessionUsage([{ id: 'one', directory: '/project', updated: now }]);
    const archive = new DatabaseSync(usageDatabasePaths().archivePath, { readOnly: true });
    const data = archive.prepare('SELECT data FROM usage_auxiliary').get()?.data;
    expect(data).not.toContain('PRIVATE_RESPONSE');
    expect(data).not.toContain('wrong');
    archive.close();
    database.close();
  });

  it('refuses cleanup archival when a selected auxiliary event has malformed JSON', async () => {
    const { add, auxiliary, database, now } = await fixture();
    add(2, 'one', now, 'model');
    auxiliary('one', 'generation', now);
    database.prepare("UPDATE event SET data='not valid JSON'").run();
    await expect(
      archiveSessionUsage([{ id: 'one', directory: '/project', updated: now }])
    ).rejects.toThrow();
    expect(database.prepare('SELECT count(*) AS count FROM session_v2').get()?.count).toBe(1);
    database.close();
  });

  it('reconciles native totals against messages and retained events, preserving only the undated remainder', async () => {
    const { add, auxiliary, database, now } = await fixture();
    add(2, 'one', now, 'model');
    database
      .prepare("UPDATE session_message SET data=json_set(data,'$.cost',0.1) WHERE type='assistant'")
      .run();
    auxiliary('one', 'recorded', now);
    database.exec(`ALTER TABLE session_v2 ADD COLUMN cost REAL DEFAULT 0.45;
      ALTER TABLE session_v2 ADD COLUMN tokens_input INTEGER DEFAULT 40;
      ALTER TABLE session_v2 ADD COLUMN tokens_output INTEGER DEFAULT 20;
      ALTER TABLE session_v2 ADD COLUMN tokens_reasoning INTEGER DEFAULT 8;
      ALTER TABLE session_v2 ADD COLUMN tokens_cache_read INTEGER DEFAULT 12;
      ALTER TABLE session_v2 ADD COLUMN tokens_cache_write INTEGER DEFAULT 4;`);
    const csv = await readAllTimeUsageCsv();
    expect(csv.csv).toContain(
      'unknown,unknown,unknown,unknown,0,10,5,2,3,1,21,0.125,0,unrecorded,,\r\n'
    );
    await new UsageReportService({ request: vi.fn() }, vi.fn()).openReport(true);
    const section = (name: string) => mocks.content.split(`## ${name}\n`)[1]?.split('\n## ')[0];
    expect(section('Today')).toContain('| **Total** |  | 1 | 63 | 4s |');
    expect(section('All time')).toContain('| **Total** |  | 1 | 84 | 4s |');
    expect(section('Undated session usage')).toContain(
      '| Unattributed | Other session usage | 0 | 21 | - |'
    );
    await archiveSessionUsage([{ id: 'one', directory: '/project', updated: now }]);
    database.close();
    await rm(usageDatabasePaths().databasePath);
    expect(await readAllTimeUsageCsv()).toEqual(csv);
    await new UsageReportService({ request: vi.fn() }, vi.fn()).openReport(true);
    expect(section('All time')).toContain('| **Total** |  | 1 | 84 | 4s |');
  });

  it('does not invent residual cost from floating-point subtraction of fully accounted records', async () => {
    const { add, auxiliary, database, now } = await fixture();
    add(2, 'one', now, 'model');
    database
      .prepare("UPDATE session_message SET data=json_set(data,'$.cost',0.1) WHERE type='assistant'")
      .run();
    auxiliary('one', 'recorded', now, 'generate', { cost: 0.3 });
    database.exec(`ALTER TABLE session_v2 ADD COLUMN cost REAL DEFAULT 0.5000000000000001;
      ALTER TABLE session_v2 ADD COLUMN tokens_input INTEGER DEFAULT 30;
      ALTER TABLE session_v2 ADD COLUMN tokens_output INTEGER DEFAULT 15;
      ALTER TABLE session_v2 ADD COLUMN tokens_reasoning INTEGER DEFAULT 6;
      ALTER TABLE session_v2 ADD COLUMN tokens_cache_read INTEGER DEFAULT 9;
      ALTER TABLE session_v2 ADD COLUMN tokens_cache_write INTEGER DEFAULT 3;`);
    expect((await readAllTimeUsageCsv()).csv).not.toContain('unrecorded');
    database.close();
  });

  it.each([false, true])(
    'matches API compact token counts and weighted cache rates, allTime=%s',
    async (allTime) => {
      const { add, database, report, now } = await fixture();
      const sessions = [
        { id: 'cached', replies: 1, model: 'model-a', input: 0, read: 100, write: 0 },
        { id: 'uncached', replies: 2, model: 'model-a', input: 450, read: 0, write: 0 },
        { id: 'other-model', replies: 1, model: 'model-b', input: 0, read: 800, write: 200 },
      ];
      for (const session of sessions) {
        add(session.replies, session.id, now, session.model);
        const table = 'session_message';
        database
          .prepare(
            `UPDATE ${table} SET data = json_set(data, '$.tokens.input', ?, '$.tokens.output', 1000, '$.tokens.reasoning', 10, '$.tokens.cache.read', ?, '$.tokens.cache.write', ?) WHERE session_id = ?`
          )
          .run(session.input, session.read, session.write, session.id);
      }
      const localContent = await report(allTime);
      const request = vi.fn(async (_method: string, path: string) => {
        if (path.startsWith('/experimental/session'))
          return sessions.map(({ id }) => ({ id, directory: '/project', time: { updated: now } }));
        // The sessions have no auxiliary generation usage.
        if (path.includes('/log?'))
          return syncedEmptyLog(decodeURIComponent(path.split('/')[4] ?? ''));
        const session = sessions.find(({ id }) => path.startsWith(`/session/${id}/message`));
        if (!session) throw new Error(`Unexpected request ${path}`);
        return Array.from({ length: session.replies }, (_, index) => ({
          info: {
            id: `${session.id}-reply-${index}`,
            role: 'assistant',
            parentID: `${session.id}-prompt`,
            providerID: 'provider',
            modelID: session.model,
            time: { created: now - 2000, completed: now },
            tokens: {
              input: session.input,
              output: 1000,
              reasoning: 10,
              cache: { read: session.read, write: session.write },
            },
          },
        }));
      });

      await new UsageReportService({ request, isAttachOnly: true }, vi.fn()).openReport(allTime);

      expect(mocks.content.split('\n').filter((line) => line.startsWith('|'))).toEqual(
        localContent.split('\n').filter((line) => line.startsWith('|'))
      );
      expect(localContent).toContain(
        '| provider | model-a | 2 | 4K | 6s | 900 | 3K | 30 | 100 | 0 | 10.0% |'
      );
      expect(localContent).toContain(
        '| provider | model-b | 1 | 2K | 2s | 0 | 1K | 10 | 800 | 200 | 80.0% |'
      );
      expect(localContent).toContain(
        '| **Total** |  | 3 | 6K | 8s | 900 | 4K | 40 | 900 | 200 | 45.0% |'
      );
      expect(localContent).not.toMatch(/tok\/s|TTFT/i);
      expect(mocks.content).not.toMatch(/tok\/s|TTFT/i);
      // One catalog request, then the messages and auxiliary log of each session.
      expect(request).toHaveBeenCalledTimes(7);
    }
  );

  it('reports all-time history beyond the recent-report aggregation and scan caps', async () => {
    const { database, report, now } = await fixture();
    workerCaps.override = { maxAssistantRows: 10, maxScannedAssistantRows: 40 };
    assistantScans.observe = true;
    // Two rows past the scan cap also catch an all-time query that keeps the cap + 1 SQL limit.
    const count = 42;
    database.prepare("INSERT INTO session_v2 VALUES ('all-history',?,NULL)").run(now);
    database.exec("INSERT INTO session_message VALUES ('prompt','all-history','user',0,'{}');");
    const body = JSON.stringify({
      model: { providerID: 'provider', id: 'model' },
      time: { created: now, completed: now },
      tokens: { input: 10, output: 5 },
    });
    database
      .prepare(
        "WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM n WHERE value < ?) INSERT INTO session_message SELECT 'reply-'||value,'all-history','assistant',value,? FROM n"
      )
      .run(count, body);
    await expect(
      new UsageReportService({ request: vi.fn() }, vi.fn()).openReport()
    ).rejects.toThrow('10-message local aggregation limit');
    const content = await report(true);
    for (const title of ['Today', 'Last 7 rolling days', 'Last 30 rolling days', 'All time']) {
      expect(content.split(`## ${title}\n`)[1]?.split('\n## ')[0]).toContain(
        '| provider | model | 1 | 630 | <1s | 420 | 210 |'
      );
    }
    const productionCaps = {
      maxAssistantRows: 250_000,
      maxScannedAssistantRows: 1_000_000,
      maxCsvRows: 100_000,
    };
    expect(workerCaps.passed).toEqual([productionCaps, productionCaps]);
    // The recent report binds the configured scan cap + 1; the all-time report binds no limit at
    // all (a fixed literal would also show here) and streams rows instead of materializing them.
    expect(assistantScans.runs).toEqual([
      [{ method: 'iterate', limit: 41 }],
      [{ method: 'iterate', limit: -1 }],
    ]);
    // Aggregation starts before every row has been projected, so rows are consumed as they
    // stream rather than collected first.
    expect(aggregationStart.jsonCalls).toBeGreaterThanOrEqual(0);
    expect(aggregationStart.jsonCalls).toBeLessThan(count);
    // The counter must observe the projection: the completed scan called it at least per row.
    expect(archiveWork.jsonCalls).toBeGreaterThanOrEqual(count);
    expect(reportWork).toEqual({
      promptSetEntries: 0,
      promptRows: 4,
      promptInserts: 4,
      tempStore: 1,
      tempCache: -8192,
    });
  });

  it('deduplicates all-time prompts across models, nonconsecutive replies, sessions, and windows', async () => {
    const { database, report, now } = await fixture();
    database.exec("INSERT INTO session_v2 VALUES ('first',1,NULL),('second',1,NULL);");
    const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    for (const sessionID of ['first', 'second']) {
      for (let index = 0; index < 12; index++) {
        insert.run(
          `${sessionID}-${index}`,
          sessionID,
          'assistant',
          index,
          JSON.stringify({
            parentID: `prompt-${index % 3}`,
            model: { providerID: 'provider', id: `model-${index % 2}` },
            time: { created: now - 2000, completed: now - 1000 },
            tokens: { input: 1, output: 1 },
          })
        );
      }
    }
    const older = now - 40 * 24 * 60 * 60 * 1000;
    insert.run(
      'older',
      'first',
      'assistant',
      12,
      JSON.stringify({
        parentID: 'old-prompt',
        model: { providerID: 'provider', id: 'model-0' },
        time: { created: older, completed: older + 1000 },
        tokens: { input: 1, output: 1 },
      })
    );
    const content = await report(true);
    for (const title of ['Today', 'Last 7 rolling days', 'Last 30 rolling days']) {
      const section = content.split(`## ${title}\n`)[1]?.split('\n## ')[0];
      expect(section).toContain('| provider | model-0 | 6 | 24 | 12s |');
      expect(section).toContain('| provider | model-1 | 6 | 24 | 12s |');
      expect(section).toContain('| **Total** |  | 6 | 48 | 24s |');
    }
    const allTime = content.split('## All time\n')[1];
    expect(allTime).toContain('| provider | model-0 | 7 | 26 | 13s |');
    expect(allTime).toContain('| provider | model-1 | 6 | 24 | 12s |');
    expect(allTime).toContain('| **Total** |  | 7 | 50 | 25s |');
    expect(reportWork.promptSetEntries).toBe(0);
    expect(reportWork.promptRows).toBe(49);
  });

  it('retains the provider/model route bound for all-time reports', async () => {
    const { database, report, now } = await fixture();
    database.exec("INSERT INTO session_v2 VALUES ('many-models',1,NULL);");
    const body = JSON.stringify({
      model: { providerID: 'provider', id: 'model' },
      time: { created: now, completed: now },
      tokens: { input: 1, output: 1 },
    });
    database
      .prepare(
        "WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM n WHERE value < 4097) INSERT INTO session_message SELECT 'reply-'||value,'many-models','assistant',value,json_set(?,'$.model.id','model-'||value) FROM n"
      )
      .run(body);
    await expect(report(true)).rejects.toThrow('4,096-route local aggregation limit');
  });

  it.each([false, true])(
    'bounds JSON extraction with long assistant runs, allTime=%s',
    async (allTime) => {
      const { database, report, now } = await fixture();
      const count = 2_001;
      database.prepare("INSERT INTO session_v2 VALUES ('long-history',?,NULL)").run(now);
      database.exec("INSERT INTO session_message VALUES ('prompt','long-history','user',0,'{}');");
      const body = JSON.stringify({
        model: { providerID: 'provider', id: 'model' },
        time: { created: now - 1000, completed: now },
        tokens: { input: 10, output: 5 },
        // Most rows stay small to keep seeding cheap (8 KiB on every row cost about 80 ms).
        content: 'x'.repeat(1024),
      });
      database
        .prepare(
          "WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM n WHERE value < ?) INSERT INTO session_message SELECT 'reply-'||value,'long-history','assistant',value,? FROM n"
        )
        .run(count, body);
      // One ordinary 8 KiB message must still count; a per-message size cap set far below the
      // 1 MiB limit would drop it and change the total duration below.
      database
        .prepare(
          "UPDATE session_message SET data = json_set(data, '$.content', ?) WHERE id = 'reply-1'"
        )
        .run('x'.repeat(8 * 1024));
      archiveWork.jsonCalls = 0;
      const content = await report(allTime);
      expect(content).toContain('| provider | model | 1 | 30K | 33m 21s |');
      expect(archiveWork.jsonCalls).toBeLessThanOrEqual(2 * count + 10);
    },
    30_000
  );

  it('cancels a real CSV scan without changing the source history', async () => {
    const { database } = await fixture();
    database.exec("INSERT INTO session_v2 VALUES ('cancel-history',1,NULL);");
    const body = JSON.stringify({
      model: { providerID: 'provider', id: 'model' },
      time: { created: 1, completed: 2 },
      tokens: { input: 1, output: 1 },
    });
    database
      .prepare(
        "WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM n WHERE value < 20000) INSERT INTO session_message SELECT 'reply-'||value,'cancel-history','assistant',value,? FROM n"
      )
      .run(body);
    const controller = new AbortController();
    await expect(
      readAllTimeUsageCsv((message) => {
        if (message.startsWith('Read ')) controller.abort();
      }, controller.signal)
    ).rejects.toThrow('cancelled');
    expect(database.prepare('SELECT count(*) AS count FROM session_message').get()?.count).toBe(
      20_000
    );
    database.close();
  });

  it('exports more assistant records than the report aggregation cap with one compact JSON projection per record', async () => {
    const { database } = await fixture();
    // Input records exceed the scaled report aggregation cap and daily output-row cap, but not
    // the scan cap, which is the only input bound CSV export applies.
    assistantScans.observe = true;
    workerCaps.override = {
      maxAssistantRows: 1_000,
      maxCsvRows: 1_000,
      maxScannedAssistantRows: 30_000,
    };
    // Two 10,000-row progress intervals.
    const count = 20_001;
    database.exec(
      "INSERT INTO session_v2 VALUES ('large-history',1,NULL); INSERT INTO session_message VALUES ('prompt','large-history','user',0,'{}');"
    );
    const body = JSON.stringify({
      model: { providerID: 'provider', id: 'model', variant: 'high' },
      time: { created: Date.UTC(2025, 0, 1), completed: Date.UTC(2025, 0, 1) + 1000 },
      tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
    });
    database
      .prepare(
        "WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM n WHERE value < ?) INSERT INTO session_message SELECT 'reply-'||value,'large-history','assistant',value,? FROM n"
      )
      .run(count, body);
    const progress: string[] = [];
    archiveWork.jsonCalls = 0;
    const result = await readAllTimeUsageCsv((message) => progress.push(message));
    expect(result.rowCount).toBe(1);
    expect(result.csv).toContain(
      '2025-01-01,provider,model,high,20001,200010,100005,40002,60003,20001,420021,,0,assistant,0,0\r\n'
    );
    expect(archiveWork.jsonCalls).toBeLessThanOrEqual(count + 5);
    // Row progress keeps arriving through the scan; time-based messages may be interleaved.
    const reads = progress.filter((message) => message.startsWith('Read '));
    const first = reads.indexOf(`Read ${(10_000).toLocaleString()} assistant messages`);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(reads.indexOf(`Read ${(20_000).toLocaleString()} assistant messages`)).toBeGreaterThan(
      first
    );
    expect(progress.at(-1)).toBe('Formatting daily CSV');
    expect(workerCaps.passed).toEqual([
      { maxAssistantRows: 250_000, maxScannedAssistantRows: 1_000_000, maxCsvRows: 100_000 },
    ]);
    expect(assistantScans.runs).toEqual([[{ method: 'iterate', limit: 30_001 }]]);
    database.close();
  });

  it('exports all-time UTC day/model/reasoning rows with separate token and cost columns', async () => {
    const { add, database, now } = await fixture();
    add(1, 'legacy', 1, 'legacy-model');
    add(2, 'native', 2, 'native-model');
    const beforeMidnight = Date.UTC(2025, 0, 1, 23, 59, 59);
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.time.created', ?, '$.time.completed', ?) WHERE type='assistant' AND session_id='legacy'"
      )
      .run(beforeMidnight - 1000, beforeMidnight);
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.time.created', ?, '$.time.completed', ?, '$.model.variant', 'high', '$.cost', 0.125) WHERE type = 'assistant' AND session_id = 'native'"
      )
      .run(beforeMidnight - 1000, beforeMidnight);
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.time.created', ?, '$.time.completed', ?, '$.model.variant', 'low') WHERE id = 'native-reply-2'"
      )
      .run(beforeMidnight, beforeMidnight + 1000);
    const before = database.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all();
    const result = await readAllTimeUsageCsv();
    expect(result.rowCount).toBe(3);
    expect(result.csv).toBe(
      '\uFEFFday_utc,provider,model,reasoning_setting,messages,input_tokens,output_tokens,reasoning_tokens,cache_read_tokens,cache_write_tokens,total_tokens,reported_cost_usd,costed_messages,usage_source,auxiliary_requests,costed_auxiliary_requests\r\n' +
        '2025-01-01,provider,legacy-model,unknown,1,10,5,2,3,1,21,,0,assistant,0,0\r\n' +
        '2025-01-01,provider,native-model,high,1,10,5,2,3,1,21,0.125,1,assistant,0,0\r\n' +
        '2025-01-02,provider,native-model,low,1,10,5,2,3,1,21,0.125,1,assistant,0,0\r\n'
    );
    expect(database.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()).toEqual(
      before
    );
    expect(now).toBeGreaterThan(beforeMidnight);
    database.close();
  });

  it('deduplicates migrated/live/archive copies and preserves CSV reasoning settings after deletion', async () => {
    const { add, database, now } = await fixture();
    add(2, 'copy', now, 'current', 'original');
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.model.variant', 'high') WHERE type = 'assistant'"
      )
      .run();
    await archiveSessionUsage([{ id: 'copy', directory: '/project', updated: now }]);
    const live = await readAllTimeUsageCsv();
    expect(live.rowCount).toBe(1);
    expect(live.csv).toContain(',current,high,2,20,10,4,6,2,42,,0,assistant,0,0\r\n');
    expect(live.csv).not.toContain('discard-legacy');
    database.exec('DELETE FROM session_message; DELETE FROM session_v2;');
    database.close();
    await rm(usageDatabasePaths().databasePath);
    expect(await readAllTimeUsageCsv()).toEqual(live);
  });

  it('quotes CSV delimiters and neutralizes spreadsheet formulas in identifiers', async () => {
    const { add, database, now } = await fixture();
    add(2, 'csv', now, 'model,"quoted"\nnext line');
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.model.providerID', '=1+1', '$.model.variant', '@SUM(A1)') WHERE type = 'assistant'"
      )
      .run();
    const result = await readAllTimeUsageCsv();
    expect(result.csv).toContain(`,'=1+1,"model,""quoted""\nnext line",'@SUM(A1),2,`);
    database.close();
  });

  it('exports large assistant envelopes without the interactive report body-size filter', async () => {
    const { add, database, now } = await fixture();
    add(2, 'large-csv', now, 'large-model');
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.content', ?) WHERE type = 'assistant'"
      )
      .run('PRIVATE_PAYLOAD'.repeat(100_000));
    const result = await readAllTimeUsageCsv();
    expect(result.csv).toContain(',large-model,unknown,2,20,10,4,6,2,42,,0,assistant,0,0\r\n');
    expect(result.csv).not.toContain('PRIVATE_PAYLOAD');
    database.close();
  });

  it('marks old archive reasoning settings unknown without changing archived records', async () => {
    const { add, database, now } = await fixture();
    add(2, 'archived-csv', now, 'old-model');
    await archiveSessionUsage([{ id: 'archived-csv', directory: '/project', updated: now }]);
    database.exec('DELETE FROM session_message; DELETE FROM session_v2;');
    database.close();
    const archive = new DatabaseSync(usageDatabasePaths().archivePath);
    archive.exec("UPDATE usage_message SET data = json_remove(data, '$.variant')");
    const before = archive.prepare('SELECT * FROM usage_message ORDER BY id').all();
    const result = await readAllTimeUsageCsv();
    expect(result.csv).toContain(',old-model,unknown,2,20,10,4,6,2,42,,0,assistant,0,0\r\n');
    expect(archive.prepare('SELECT * FROM usage_message ORDER BY id').all()).toEqual(before);
    archive.close();
  });

  it('returns a header-only CSV for empty supported history', async () => {
    const { database } = await fixture();
    const result = await readAllTimeUsageCsv();
    expect(result.rowCount).toBe(0);
    expect(result.csv.split('\r\n')).toHaveLength(2);
    database.close();
  });

  it('uses explicit token totals and exposes partial reported-cost coverage', async () => {
    const { add, database, now } = await fixture();
    add(2, 'total-csv', now, 'model');
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.tokens.total', 99) WHERE type = 'assistant'"
      )
      .run();
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.cost', 0.25) WHERE id = 'total-csv-reply'"
      )
      .run();
    const result = await readAllTimeUsageCsv();
    expect(result.csv).toContain(',model,unknown,2,20,10,4,6,2,198,0.25,1,assistant,0,0\r\n');
    database.close();
  });

  it('fails rather than silently dropping usage with an invalid date', async () => {
    const { add, database, now } = await fixture();
    add(2, 'bad-csv', now, 'model');
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.time.created', 1e30, '$.time.completed', 1e30) WHERE type = 'assistant'"
      )
      .run();
    await expect(readAllTimeUsageCsv()).rejects.toThrow('invalid message timestamp');
    database.close();
  });

  it('archives the newest identity when deleting a superseded imported copy and never downgrades an archive', async () => {
    const { add, report, now, database } = await fixture();
    add(2, 'older-copy', now - 1, 'discard-older', 'source');
    add(2, 'newest-copy', now, 'newest', 'source');
    await archiveSessionUsage([{ id: 'older-copy', directory: '/project', updated: now - 1 }]);
    database.prepare("DELETE FROM session_message WHERE session_id = 'newest-copy'").run();
    database.prepare("DELETE FROM session_v2 WHERE id = 'newest-copy'").run();
    // The newest copy can already be gone after a prior completed deletion unit.
    await archiveSessionUsage([{ id: 'older-copy', directory: '/project', updated: now - 1 }]);
    database.exec('DELETE FROM session_message; DELETE FROM session_v2;');
    const content = await report(true);
    expect(content).toContain('from 1 sessions scanned');
    expect(content).toContain('| provider | newest | 1 | 42 |');
    expect(content).not.toContain('discard-older');
    expect(content).not.toContain('| provider | legacy |');
  });

  it('archives usage from large image/tool messages without copying their payloads', async () => {
    const { add, report, now, database } = await fixture();
    add(2, 'large', now, 'large-model');
    // Above the 1 MiB per-message bound that interactive reports apply but archival must not.
    const payloadBytes = 1024 * 1024 + 64 * 1024;
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.content', ?) WHERE type = 'assistant'"
      )
      .run('x'.repeat(payloadBytes));
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.files', json(?)) WHERE type = 'user'"
      )
      .run(JSON.stringify([{ url: `data:image/png;base64,${'A'.repeat(payloadBytes)}` }]));
    await archiveSessionUsage([{ id: 'large', directory: '/project', updated: now }]);
    database.exec('DELETE FROM session_message; DELETE FROM session_v2;');
    const content = await report(true);
    expect(content).toContain('| provider | large-model | 1 | 42 | 4s |');
    expect((await readFile(usageDatabasePaths().archivePath)).byteLength).toBeLessThan(100_000);
  });

  it('does not double count an unchanged live V2 session beside its archive', async () => {
    const { add, report, now } = await fixture();
    add(2, 'interrupted', now, 'unchanged');
    await archiveSessionUsage([{ id: 'interrupted', directory: '/project', updated: now }]);
    const content = await report(true);
    expect(content).toContain('from 1 sessions scanned');
    expect(content).toContain(`| provider | unchanged | 1 | 42 | 4s |`);
  });

  it('preserves V2 usage after deletion without retaining conversation content', async () => {
    const { add, report, now, database } = await fixture();
    add(2, 'deleted', now, 'archived-model');
    const table = 'session_message';
    database
      .prepare(
        `UPDATE ${table} SET data = json_set(data, '$.text', 'private conversation', '$.cost', 0.25)`
      )
      .run();
    await archiveSessionUsage([{ id: 'deleted', directory: '/project', updated: now }]);
    database.prepare(`DELETE FROM ${table}`).run();
    database.exec('DELETE FROM session_v2');
    const content = await report(true);
    expect(content).toContain('from 1 sessions scanned');
    expect(content).toContain(`| provider | archived-model | 1 | 42 | 4s |`);
    const archive = new DatabaseSync(usageDatabasePaths().archivePath, { readOnly: true });
    try {
      expect(archive.prepare('SELECT data FROM usage_message LIMIT 1').get()?.data).toContain(
        '"cost":0.25'
      );
    } finally {
      archive.close();
    }
    expect(
      (await readFile(usageDatabasePaths().archivePath)).includes(
        Buffer.from('private conversation')
      )
    ).toBe(false);
  });

  it('does not double count a committed archive before server deletion and prefers newer live usage', async () => {
    const { add, report, now, database } = await fixture();
    add(2, 'imported', now, 'original', 'source');
    await archiveSessionUsage([{ id: 'imported', directory: '/project', updated: now }]);
    // A restart can repeat an already committed archive without duplicating usage.
    await archiveSessionUsage([{ id: 'imported', directory: '/project', updated: now }]);
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.model.id', 'new-live') WHERE type = 'assistant'"
      )
      .run();
    database.prepare('UPDATE session_v2 SET time_updated = ?').run(now + 1);
    const content = await report(true);
    expect(content).toContain('from 1 sessions scanned');
    expect(content).toContain('| provider | new-live | 1 | 42 |');
    expect(content).not.toContain('| provider | original |');
    expect(content).not.toContain('| provider | legacy |');
  });

  it('refuses changed sessions and rolls back malformed artifact history before deletion', async () => {
    const { add, now, database } = await fixture();
    add(2, 'old', now, 'model');
    await expect(
      archiveSessionUsage([{ id: 'old', directory: '/project', updated: now - 1 }])
    ).rejects.toThrow('Sessions changed');
    database.exec('CREATE TABLE session_part (session_id TEXT, data TEXT);');
    database.prepare('INSERT INTO session_part VALUES (?, ?)').run('old', 'malformed');
    await expect(
      archiveSessionUsage([{ id: 'old', directory: '/project', updated: now }])
    ).rejects.toThrow('malformed JSON');
    const archive = new DatabaseSync(usageDatabasePaths().archivePath, { readOnly: true });
    expect(
      archive.prepare("SELECT name FROM sqlite_master WHERE name = 'usage_session'").get()
    ).toBeUndefined();
    expect(archive.prepare('PRAGMA user_version').get()?.user_version).toBe(0);
    archive.close();
    database.close();
  });

  it('caps an interrupted response at its pause marker and excludes the gap before a new prompt', async () => {
    const { add, report, now, database } = await fixture();
    add(2, 'paused-session', now, 'luna');
    database.prepare("DELETE FROM session_message WHERE id = 'paused-session-reply-2'").run();
    database
      .prepare(
        "UPDATE session_message SET data = json_set(data, '$.time.created', ?, '$.time.completed', ?) WHERE id = 'paused-session-reply'"
      )
      .run(now - 3_610_000, now);
    await new OpenCodeV2SessionState().update('paused-session', {
      metadata: {
        varro: { pauses: [{ messageId: 'paused-session-reply', pausedAt: now - 3_600_000 }] },
      },
    });
    const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    insert.run('resume-prompt', 'paused-session', 'user', 3, '{}');
    insert.run(
      'resumed-answer',
      'paused-session',
      'assistant',
      4,
      JSON.stringify({
        model: { providerID: 'provider', id: 'luna' },
        time: { created: now - 5_000, completed: now },
        tokens: { input: 10, output: 5 },
      })
    );
    const content = await report();
    expect(content).toContain('| provider | luna | 2 | 36 | 15s |');
  });

  it('reads a V2-only database', async () => {
    const { add, report, now } = await fixture();
    add(2, 'only', now, 'only-model');
    const content = await report();
    expect(content).toContain('from 1 sessions scanned');
    expect(content).toContain('| provider | only-model | 1 | 42 | 4s | 20 | 10 | 4 | 6 | 2 |');
  });

  it('filters old sessions after resolving migrated identities', async () => {
    const { add, report, now } = await fixture();
    const old = now - 40 * 24 * 60 * 60 * 1_000;
    add(2, 'old', old + 1, 'discard-old-v2');
    add(2, 'active', now, 'active-v2');
    const content = await report();
    expect(content).toContain('from 1 sessions scanned');
    expect(content).not.toContain('discard');
    expect(content).toContain('| provider | active-v2 | 1 | 42 |');
  });

  it('does not decode message bodies from old or superseded sessions', async () => {
    const { add, report, now, database } = await fixture();
    add(1, 'old', 0, 'old-model');
    add(2, 'migrated', now, 'current-model');
    // Invalid bodies make an accidental full-history JSON scan fail deterministically.
    database
      .prepare("UPDATE session_message SET data = ? WHERE session_id='old'")
      .run('unreadable excluded message');
    const content = await report();
    expect(content).toContain('from 1 sessions scanned');
    expect(content).toContain('| provider | current-model | 1 | 42 |');
  });
});
