/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Usage endpoint payloads are decoded before aggregation. */
/* oxlint-disable anti-slop/no-known-value-widening -- Query and aggregate values intentionally use their named service contracts. */
import * as vscode from 'vscode';

import { asRecord } from '../shared/type-utils';
import { pauseCompletedAt, readSessionPauses } from '../shared/session-pauses';
import type { SessionPauseBoundary } from '../shared/session-pauses';
import type { OpenCodeServer } from './server';

type OpenCodeRequest = Pick<OpenCodeServer, 'request'>;

type Session = {
  id: string;
  directory: string;
  pauses?: SessionPauseBoundary[];
  nativeTokens?: Tokens;
};

type Tokens = {
  total: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

type Usage = {
  providerID: string;
  modelID: string;
  promptID: string | null;
  created: number | null;
  durationMs: number | null;
  tokens: Tokens;
  source?: AuxiliaryUsageSource;
};

type AuxiliaryUsageSource = 'generate' | 'title' | 'compaction' | 'unrecorded';

type Aggregate = Tokens & {
  promptIDs: Set<string>;
  durationMs: number;
  durationCount: number;
};

type ReportColumns = {
  /** Render cache write tokens in their own column instead of adding them to Input. */
  showCacheWrite: boolean;
};

type ReportWindow = {
  title: string;
  start: number | null;
  end?: number;
  undated?: boolean;
};

type SessionTreeNode = {
  session: Session;
  title: string;
  depth: number;
};

type ReportDocumentOpener = (content: string, title: string) => Promise<vscode.Uri>;
type WindowAggregates = {
  window: ReportWindow;
  groups: Map<string, Aggregate>;
};

const SESSION_PAGE_LIMIT = 1_000;
const SESSION_CONCURRENCY = 8;
const SESSION_HISTORY_MAX_BYTES = 256 * 1024 * 1024;
const SESSION_USAGE_MAX_BYTES = 16 * 1024 * 1024;
const SESSION_FALLBACK_MAX_SESSIONS = 250;
const SESSION_TREE_MAX_DEPTH = 64;
const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_NUMBER_FORMAT = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

export class UsageReportService {
  private reportOperation: { includeAllTime: boolean; promise: Promise<void> } | null = null;
  private readonly sessionReportOperations = new Map<string, Promise<void>>();

  constructor(
    private readonly server: OpenCodeRequest,
    private readonly ensureServerStarted: () => Promise<unknown>,
    private readonly openDocument: ReportDocumentOpener = openAnonymousReportDocument
  ) {}

  openReport(includeAllTime = false): Promise<void> {
    const current = this.reportOperation;
    if (current) {
      if (current.includeAllTime === includeAllTime) return current.promise;
      return current.promise.then(
        () => this.openReport(includeAllTime),
        () => this.openReport(includeAllTime)
      );
    }
    const promise = this.openReportNow(includeAllTime);
    this.reportOperation = { includeAllTime, promise };
    const finish = () => {
      if (this.reportOperation?.promise === promise) this.reportOperation = null;
    };
    void promise.then(finish, finish);
    return promise;
  }

  private async openReportNow(includeAllTime: boolean): Promise<void> {
    try {
      const content = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Building OpenCode usage report',
          cancellable: false,
        },
        () => this.buildReport(includeAllTime)
      );
      const uri = await this.openDocument(content, 'OpenCode Usage Report');
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch (error) {
      const message = errorMessage(error);
      await vscode.window.showErrorMessage(`Could not build OpenCode usage report: ${message}`);
      throw error;
    }
  }

  private async buildReport(includeAllTime: boolean): Promise<string> {
    const warnings: string[] = [];
    const now = Date.now();
    const columns = readReportColumns();
    await this.ensureServerStarted();
    const sessions = await this.listSessions(warnings);
    if (sessions.length > SESSION_FALLBACK_MAX_SESSIONS) {
      throw new Error(
        `Usage reports support up to ${SESSION_FALLBACK_MAX_SESSIONS} sessions through the OpenCode API. This server has more.`
      );
    }
    const aggregates = createWindowAggregates(now, includeAllTime);
    await mapConcurrent(sessions, SESSION_CONCURRENCY, async (session) => {
      addUsageToWindowAggregates(aggregates, await this.readSessionUsage(session, warnings));
    });
    return renderAggregatedReport(aggregates, sessions.length, warnings, now, columns);
  }

  private async listSessions(warnings: string[]): Promise<Session[]> {
    const sessions = new Map<string, Session>();
    const cursors = new Set<string>();
    let cursor: string | undefined;

    do {
      const query: Record<string, string> = {
        archived: 'true',
        limit: String(SESSION_PAGE_LIMIT),
      };
      // Native auxiliary usage does not advance the session's update time.
      if (cursor) query.cursor = cursor;
      const path = withQuery('/experimental/session', query);
      let response: unknown;
      try {
        response = await this.server.request('GET', path, undefined, {
          unscoped: true,
          captureNextCursor: true,
        });
      } catch (error) {
        throw new Error(`Failed to list retained OpenCode sessions: ${errorMessage(error)}`, {
          cause: error,
        });
      }
      const page = responsePage(response);
      if (!page) throw new Error('OpenCode returned a malformed global session list.');

      for (const value of page.data) {
        const session = this.decodeSession(value);
        if (!session) {
          warnings.push('Ignored a malformed session without an id or directory.');
          continue;
        }
        if (!sessions.has(session.id)) {
          sessions.set(session.id, session);
          if (sessions.size > SESSION_FALLBACK_MAX_SESSIONS) return [...sessions.values()];
        }
      }

      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) {
        warnings.push(`Stopped session pagination because OpenCode repeated cursor ${cursor}.`);
        break;
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);

    return [...sessions.values()];
  }

  private decodeSession(value: unknown): Session | null {
    const record = asRecord(value);
    const id = stringValue(record?.id);
    const directory = stringValue(record?.directory);
    if (!id || !directory) return null;
    return {
      id,
      directory,
      nativeTokens: nativeUsageTokens(record?.tokens),
      pauses: readSessionPauses(record?.metadata),
    };
  }

  openSessionReport(sessionId: string, directory?: string): Promise<void> {
    const current = this.sessionReportOperations.get(sessionId);
    if (current) return current;
    const promise = this.openSessionReportNow(sessionId, directory);
    this.sessionReportOperations.set(sessionId, promise);
    const finish = () => {
      if (this.sessionReportOperations.get(sessionId) === promise)
        this.sessionReportOperations.delete(sessionId);
    };
    void promise.then(finish, finish);
    return promise;
  }

  private async openSessionReportNow(sessionId: string, directory?: string): Promise<void> {
    try {
      const report = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Building OpenCode session usage report',
          cancellable: false,
        },
        () => this.buildSessionReport(sessionId, directory)
      );
      const uri = await this.openDocument(
        report.content,
        `OpenCode Session Usage - ${report.title}`
      );
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch (error) {
      await vscode.window.showErrorMessage(
        `Could not build OpenCode session usage report: ${errorMessage(error)}`
      );
      throw error;
    }
  }

  private async buildSessionReport(
    sessionId: string,
    directory?: string
  ): Promise<{ title: string; content: string }> {
    await this.ensureServerStarted();
    const warnings: string[] = [];
    const now = Date.now();
    const columns = readReportColumns();
    const root = await this.readSessionTreeRoot(sessionId, directory);
    const tree = await this.listSessionTree(root, warnings);
    const sessions = tree.map((node) => node.session);
    const usage = await mapConcurrent(sessions, SESSION_CONCURRENCY, (session) =>
      this.readSessionUsage(session, warnings)
    );
    return {
      title: root.title,
      content: renderSessionReport(tree, usage, warnings, now, columns),
    };
  }

  private async readSessionRecord(sessionId: string, directory?: string) {
    const path = `/session/${encodeURIComponent(sessionId)}`;
    const record = asRecord(
      await this.server.request('GET', directory ? scopedPath(path, directory) : path)
    );
    const session = this.decodeSession(record);
    if (!session || session.id !== sessionId)
      throw new Error(`OpenCode returned a malformed session ${sessionId}.`);
    return {
      session,
      title: stringValue(record?.title) ?? sessionId,
      parentID: stringValue(record?.parentID) ?? undefined,
    };
  }

  private async readSessionTreeRoot(
    sessionId: string,
    directory?: string
  ): Promise<SessionTreeNode> {
    let current = await this.readSessionRecord(sessionId, directory);
    const visited = new Set([current.session.id]);
    while (current.parentID) {
      if (visited.has(current.parentID) || visited.size > SESSION_TREE_MAX_DEPTH)
        throw new Error(`Could not resolve the root session of ${sessionId}.`);
      visited.add(current.parentID);
      current = await this.readSessionRecord(current.parentID, current.session.directory);
    }
    return { session: current.session, title: current.title, depth: 0 };
  }

  /** Depth-first so nested sessions render under the session that started them. */
  private async listSessionTree(
    root: SessionTreeNode,
    warnings: string[]
  ): Promise<SessionTreeNode[]> {
    const nodes: SessionTreeNode[] = [];
    const visited = new Set<string>();
    const pending = [root];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (visited.has(node.session.id)) continue;
      visited.add(node.session.id);
      nodes.push(node);
      if (nodes.length > SESSION_FALLBACK_MAX_SESSIONS)
        throw new Error(
          `Session usage reports support up to ${SESSION_FALLBACK_MAX_SESSIONS} nested sessions.`
        );
      let response: unknown;
      try {
        response = await this.server.request(
          'GET',
          scopedPath(
            `/session/${encodeURIComponent(node.session.id)}/children`,
            node.session.directory
          )
        );
      } catch (error) {
        warnings.push(
          `Could not list nested sessions of ${node.session.id}: ${errorMessage(error)}.`
        );
        continue;
      }
      const children = Array.isArray(response) ? response : asRecord(response)?.data;
      if (!Array.isArray(children)) {
        warnings.push(`Ignored a malformed nested session list for ${node.session.id}.`);
        continue;
      }
      const childNodes: Array<SessionTreeNode & { created: number }> = [];
      for (const value of children) {
        const session = this.decodeSession(value);
        if (!session) {
          warnings.push('Ignored a malformed nested session without an id or directory.');
          continue;
        }
        const record = asRecord(value);
        childNodes.push({
          session,
          title: stringValue(record?.title) ?? session.id,
          depth: node.depth + 1,
          created: numberValue(asRecord(record?.time)?.created) ?? 0,
        });
      }
      // The stack pops the last entry first, so push newest first to visit oldest first.
      childNodes.sort((left, right) => right.created - left.created);
      pending.push(...childNodes);
    }
    return nodes;
  }

  private async readSessionUsage(session: Session, warnings: string[]): Promise<Usage[]> {
    try {
      const path = scopedPath(
        `/session/${encodeURIComponent(session.id)}/message`,
        session.directory
      );
      const response = await this.server.request('GET', path, undefined, {
        maxResponseBytes: SESSION_HISTORY_MAX_BYTES,
        maxProjectedResponseBytes: SESSION_USAGE_MAX_BYTES,
        stripMessageParts: true,
      });
      const messages = Array.isArray(response) ? response : asRecord(response)?.data;
      if (!Array.isArray(messages)) {
        warnings.push(`Ignored malformed message history for session ${session.id}.`);
        return [];
      }

      const usage: Usage[] = [];
      const messageIDs = new Set<string>();
      for (const value of messages) {
        const entry = normalizeUsage(value, session, warnings);
        if (!entry || messageIDs.has(entry.id)) continue;
        messageIDs.add(entry.id);
        usage.push(entry.usage);
      }
      try {
        const log = await this.server.request(
          'GET',
          scopedPath(
            `/api/experimental/session/${encodeURIComponent(session.id)}/log?follow=false&after=0`,
            session.directory
          ),
          undefined,
          { maxResponseBytes: SESSION_USAGE_MAX_BYTES }
        );
        usage.push(...readAuxiliaryUsageLog(log, session.id));
      } catch (error) {
        warnings.push(
          `Could not read auxiliary usage for session ${session.id}: ${errorMessage(error)}.`
        );
      }
      if (session.nativeTokens) {
        const remaining = { ...session.nativeTokens };
        for (const entry of usage) {
          for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const)
            remaining[key] -= entry.tokens[key];
        }
        for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const)
          remaining[key] = Math.max(0, remaining[key]);
        remaining.total =
          remaining.input +
          remaining.output +
          remaining.reasoning +
          remaining.cacheRead +
          remaining.cacheWrite;
        if (remaining.total > 0)
          usage.push({
            providerID: 'unknown',
            modelID: 'unknown',
            source: 'unrecorded',
            created: null,
            promptID: null,
            durationMs: null,
            tokens: remaining,
          });
      }
      return usage;
    } catch (error) {
      warnings.push(`Could not read messages for session ${session.id}: ${errorMessage(error)}.`);
      return [];
    }
  }
}

async function openAnonymousReportDocument(content: string): Promise<vscode.Uri> {
  const document = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content,
  });
  await vscode.window.showTextDocument(document, { preview: false });
  return document.uri;
}

function auxiliaryUsageSource(value: unknown): AuxiliaryUsageSource | undefined {
  return value === 'generate' ||
    value === 'title' ||
    value === 'compaction' ||
    value === 'unrecorded'
    ? value
    : undefined;
}

function nativeUsageTokens(value: unknown): Tokens | undefined {
  const tokens = asRecord(value);
  const cache = asRecord(tokens?.cache);
  if (
    [tokens?.input, tokens?.output, tokens?.reasoning, cache?.read, cache?.write].some(
      (count) => optionalNonnegativeNumber(count) === null
    )
  )
    return undefined;
  const input = nonnegativeNumber(tokens?.input),
    output = nonnegativeNumber(tokens?.output),
    reasoning = nonnegativeNumber(tokens?.reasoning),
    cacheRead = nonnegativeNumber(cache?.read),
    cacheWrite = nonnegativeNumber(cache?.write);
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
  };
}

/** Finite native logs are the only API source for usage without assistant messages. */
function readAuxiliaryUsageLog(value: unknown, sessionID: string): Usage[] {
  if (typeof value !== 'string') throw new Error('Invalid auxiliary usage log.');
  const usage: Usage[] = [];
  const seen = new Set<string>();
  let synced = false;
  for (const frame of value.replaceAll('\r\n', '\n').split('\n\n')) {
    const text = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!text) continue;
    const event = asRecord(JSON.parse(text));
    if (!event || synced) throw new Error('Invalid auxiliary usage log frame.');
    if (event.type === 'log.synced') {
      if (event.aggregateID !== sessionID) throw new Error('Auxiliary usage log session mismatch.');
      synced = true;
      continue;
    }
    if (event.type !== 'session.usage.recorded') continue;
    const data = asRecord(event.data);
    const source = auxiliaryUsageSource(data?.source);
    const id = stringValue(event.id);
    const created = nonnegativeInteger(event.created);
    const tokens = nativeUsageTokens(data?.tokens);
    if (
      !source ||
      source === 'unrecorded' ||
      !id ||
      created === null ||
      data?.sessionID !== sessionID ||
      asRecord(event.durable)?.aggregateID !== sessionID ||
      !tokens
    )
      throw new Error('Malformed auxiliary usage record.');
    if (seen.has(id)) continue;
    seen.add(id);
    if (seen.size > 50_000)
      throw new Error('Auxiliary usage exceeds the per-session record limit.');
    usage.push({
      providerID: 'unknown',
      modelID: 'unknown',
      source,
      created,
      promptID: null,
      durationMs: null,
      tokens,
    });
  }
  if (!synced) throw new Error('Incomplete auxiliary usage log.');
  return usage;
}

function normalizeUsage(
  value: unknown,
  session: Session,
  warnings: string[]
): { id: string; usage: Usage } | null {
  const record = asRecord(value);
  const info = asRecord(record?.info);
  if (info?.role !== 'assistant') return null;

  const id = stringValue(info.id);
  const providerID = stringValue(info.providerID) || stringValue(asRecord(info.model)?.providerID);
  const modelID = stringValue(info.modelID) || stringValue(asRecord(info.model)?.modelID);
  const parentID = stringValue(info.parentID);
  const time = asRecord(info.time);
  const startedAt = numberValue(time?.created);
  const pausedAt = session.pauses?.find((pause) => pause.messageId === id)?.pausedAt;
  const recordedCompleted = numberValue(time?.completed);
  const completedAt =
    pausedAt !== undefined && startedAt !== null
      ? pauseCompletedAt(startedAt, recordedCompleted ?? undefined, pausedAt)
      : recordedCompleted;
  const created = completedAt ?? startedAt;
  if (!id || !providerID || !modelID || created === null) {
    warnings.push(`Ignored malformed assistant usage in session ${session.id}.`);
    return null;
  }

  const rawTokens = asRecord(info.tokens);
  const cache = asRecord(rawTokens?.cache);
  const input = nonnegativeNumber(rawTokens?.input);
  const output = nonnegativeNumber(rawTokens?.output);
  const reasoning = nonnegativeNumber(rawTokens?.reasoning);
  const cacheRead = nonnegativeNumber(cache?.read);
  const cacheWrite = nonnegativeNumber(cache?.write);
  const suppliedTotal = optionalNonnegativeNumber(rawTokens?.total);

  return {
    id,
    usage: {
      providerID,
      modelID,
      promptID: parentID ? `${session.id}\u0000${parentID}` : null,
      created,
      durationMs: assistantDuration(startedAt, completedAt),
      tokens: {
        input,
        output,
        reasoning,
        cacheRead,
        cacheWrite,
        total: suppliedTotal ?? input + output + reasoning + cacheRead + cacheWrite,
      },
    },
  };
}

function createWindowAggregates(now: number, includeAllTime: boolean): WindowAggregates[] {
  return createReportWindows(now, includeAllTime).map((window) => ({
    window,
    groups: new Map(),
  }));
}

function createReportWindows(now: number, includeAllTime: boolean): ReportWindow[] {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const yesterday = new Date(midnight.getFullYear(), midnight.getMonth(), midnight.getDate() - 1);
  return [
    { title: 'Today', start: midnight.getTime() },
    { title: 'Yesterday', start: yesterday.getTime(), end: midnight.getTime() },
    { title: 'Last 7 rolling days', start: now - 7 * DAY_MS },
    { title: 'Last 30 rolling days', start: now - 30 * DAY_MS },
    ...(includeAllTime ? [{ title: 'All time', start: null }] : []),
    { title: 'Undated session usage', start: null, undated: true },
  ];
}

function addUsageToWindowAggregates(aggregates: WindowAggregates[], usage: Usage[]): void {
  for (const entry of usage) {
    if (entry.tokens.total <= 0) continue;
    for (const aggregate of aggregates) {
      const { start, end, undated } = aggregate.window;
      if (
        undated
          ? entry.created !== null
          : entry.created === null
            ? start !== null
            : (start !== null && entry.created < start) ||
              (end !== undefined && entry.created >= end)
      )
        continue;
      addUsageToAggregateGroup(aggregate.groups, entry);
    }
  }
}

function addUsageToAggregateGroup(groups: Map<string, Aggregate>, entry: Usage): void {
  const key = routeKey(entry.providerID, entry.modelID, entry.source);
  const aggregate = groups.get(key) || emptyAggregate();
  if (entry.promptID) aggregate.promptIDs.add(entry.promptID);
  if (entry.durationMs !== null) {
    aggregate.durationMs += entry.durationMs;
    aggregate.durationCount += 1;
  }
  addTokens(aggregate, entry.tokens);
  groups.set(key, aggregate);
}

function renderAggregatedReport(
  aggregates: WindowAggregates[],
  sessionCount: number,
  warnings: string[],
  now: number,
  columns: ReportColumns
): string {
  const lines = [
    '# OpenCode Usage Report',
    '',
    `Generated ${new Date(now).toLocaleString()} from ${sessionCount.toLocaleString()} sessions scanned.`,
  ];

  for (const aggregate of aggregates) {
    if (aggregate.window.undated && aggregate.groups.size === 0) continue;
    lines.push('', `## ${aggregate.window.title}`, '');
    if (aggregate.groups.size === 0) {
      lines.push('_No token usage._');
      continue;
    }
    renderAggregateTable(lines, aggregate.groups, columns);
  }

  if (warnings.length > 0) {
    lines.push('', '## Warnings', '');
    for (const warning of new Set(warnings)) lines.push(`- ${escapeMarkdown(warning)}`);
  }
  lines.push('');
  return lines.join('\n');
}

function renderSessionReport(
  tree: SessionTreeNode[],
  usageBySession: Usage[][],
  warnings: string[],
  now: number,
  columns: ReportColumns
): string {
  const root = tree[0];
  const nested = tree.length - 1;
  const models = new Map<string, Aggregate>();
  const sessionRows: Array<{ node: SessionTreeNode; models: string[]; aggregate: Aggregate }> = [];
  for (let index = 0; index < tree.length; index += 1) {
    const usage = usageBySession[index] ?? [];
    const groups = new Map<string, Aggregate>();
    const sessionModels = new Set<string>();
    for (const entry of usage) {
      if (entry.tokens.total <= 0) continue;
      addUsageToAggregateGroup(models, entry);
      addUsageToAggregateGroup(groups, entry);
      if (!entry.source)
        sessionModels.add(`${formatProviderID(entry.providerID)}/${entry.modelID}`);
    }
    sessionRows.push({
      node: tree[index]!,
      models: [...sessionModels],
      aggregate: sumAggregates(groups.values()),
    });
  }

  const lines = [
    '# OpenCode Session Usage Report',
    '',
    `Session: **${escapeMarkdown(root?.title ?? 'Unknown session')}**${root ? ` (\`${escapeMarkdown(root.session.id)}\`)` : ''}`,
    '',
    `Generated ${new Date(now).toLocaleString()} from ${tree.length.toLocaleString()} ${tree.length === 1 ? 'session' : 'sessions'} (main session and ${nested.toLocaleString()} nested ${nested === 1 ? 'session' : 'sessions'}).`,
    '',
    '## By model',
    '',
  ];
  if (models.size === 0) lines.push('_No token usage._');
  else renderAggregateTable(lines, models, columns);

  lines.push('', '## By session', '', ...renderAggregateHeader('Session', 'Models', columns));
  for (const row of sessionRows) {
    const indent = row.node.depth > 0 ? `${'&nbsp;&nbsp;'.repeat(row.node.depth - 1)}↳ ` : '';
    lines.push(
      renderAggregateRow(
        `${indent}${row.node.title}`,
        row.models.length ? row.models.join(', ') : '-',
        row.aggregate,
        columns
      )
    );
  }
  lines.push(
    renderAggregateRow(
      '**Total**',
      '',
      sumAggregates(sessionRows.map((row) => row.aggregate)),
      columns
    )
  );

  if (warnings.length > 0) {
    lines.push('', '## Warnings', '');
    for (const warning of new Set(warnings)) lines.push(`- ${escapeMarkdown(warning)}`);
  }
  lines.push('');
  return lines.join('\n');
}

function renderAggregateTable(
  lines: string[],
  groups: Map<string, Aggregate>,
  columns: ReportColumns
): void {
  lines.push(...renderAggregateHeader('Provider', 'Model', columns));
  for (const [route, aggregate] of [...groups].toSorted(
    ([leftRoute, left], [rightRoute, right]) =>
      aggregatePromptCount(right) - aggregatePromptCount(left) ||
      right.total - left.total ||
      leftRoute.localeCompare(rightRoute)
  )) {
    const [providerID = '', modelID = '', source] = route.split('\u0000');
    lines.push(
      renderAggregateRow(
        source ? 'Unattributed' : formatProviderID(providerID),
        source === 'generate'
          ? 'Session generation'
          : source === 'title'
            ? 'Session titles'
            : source === 'compaction'
              ? 'Compaction'
              : source === 'unrecorded'
                ? 'Other session usage'
                : modelID,
        aggregate,
        columns
      )
    );
  }
  lines.push(renderAggregateRow('**Total**', '', sumAggregates(groups.values()), columns));
}

function sumAggregates(values: Iterable<Aggregate>): Aggregate {
  const total = emptyAggregate();
  for (const value of values) {
    for (const promptID of value.promptIDs) total.promptIDs.add(promptID);
    total.durationMs += value.durationMs;
    total.durationCount += value.durationCount;
    addTokens(total, value);
  }
  return total;
}

function emptyAggregate(): Aggregate {
  return {
    promptIDs: new Set(),
    durationMs: 0,
    durationCount: 0,
    total: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

function addTokens(target: Tokens, tokens: Tokens): void {
  target.total += tokens.total;
  target.input += tokens.input;
  target.output += tokens.output;
  target.reasoning += tokens.reasoning;
  target.cacheRead += tokens.cacheRead;
  target.cacheWrite += tokens.cacheWrite;
}

function renderAggregateHeader(first: string, second: string, columns: ReportColumns): string[] {
  const labels = [
    first,
    second,
    'Prompts',
    'Total',
    'Duration',
    'Input',
    'Output',
    'Reasoning',
    'Cache read',
    ...(columns.showCacheWrite ? ['Cache write'] : []),
    'Cache rate',
  ];
  return [
    `| ${labels.join(' | ')} |`,
    `| ${labels.map((_, index) => (index < 2 ? '---' : '---:')).join(' | ')} |`,
  ];
}

function renderAggregateRow(
  first: string,
  second: string,
  aggregate: Aggregate,
  columns: ReportColumns
): string {
  const cells = [
    escapeMarkdown(first),
    escapeMarkdown(second),
    integer(aggregatePromptCount(aggregate)),
    formatTokenCount(aggregate.total),
    formatAggregateDuration(aggregate),
    formatTokenCount(
      columns.showCacheWrite ? aggregate.input : aggregate.input + aggregate.cacheWrite
    ),
    formatTokenCount(aggregate.output),
    formatTokenCount(aggregate.reasoning),
    formatTokenCount(aggregate.cacheRead),
    ...(columns.showCacheWrite ? [formatTokenCount(aggregate.cacheWrite)] : []),
    formatCacheRate(aggregate),
  ];
  return `| ${cells.join(' | ')} |`;
}

/** Cache write is folded into Input unless the user opts into a separate column. */
function readReportColumns(): ReportColumns {
  return {
    showCacheWrite:
      vscode.workspace
        .getConfiguration('opencode')
        .get<boolean>('usageReports.showCacheWrite', false) === true,
  };
}

/** Report label for a provider; OpenCode's Claude subscription provider shows as plain Claude. */
function formatProviderID(providerID: string): string {
  return providerID === 'claude-agent' ? 'claude' : providerID;
}

function formatTokenCount(value: number): string {
  return TOKEN_NUMBER_FORMAT.format(Math.round(value));
}

function formatCacheRate(aggregate: Aggregate): string {
  const input = aggregate.input + aggregate.cacheRead + aggregate.cacheWrite;
  return input > 0 ? `${((aggregate.cacheRead / input) * 100).toFixed(1)}%` : '-';
}

function aggregatePromptCount(aggregate: Aggregate): number {
  return aggregate.promptIDs.size;
}

interface ResponsePage {
  data: unknown[];
  nextCursor?: string;
}

function responsePage(value: unknown): ResponsePage | null {
  if (Array.isArray(value)) return { data: value };
  const record = asRecord(value);
  if (!Array.isArray(record?.data)) return null;
  const nextCursor = stringValue(record.nextCursor);
  const page: ResponsePage = { data: record.data };
  if (nextCursor) page.nextCursor = nextCursor;
  return page;
}

async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  callback: (value: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        results[index] = await callback(values[index]!);
      }
    })
  );
  return results;
}

function withQuery(path: string, values: Record<string, string>): string {
  const query = new URLSearchParams(values);
  return `${path}?${query.toString()}`;
}

function scopedPath(path: string, directory: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}directory=${encodeURIComponent(directory)}`;
}

function routeKey(providerID: string, modelID: string, source?: AuxiliaryUsageSource): string {
  return `${providerID}\u0000${modelID}${source ? `\u0000${source}` : ''}`;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function optionalNonnegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonnegativeNumber(value: unknown): number {
  return optionalNonnegativeNumber(value) ?? 0;
}

function nonnegativeInteger(value: unknown): number | null {
  const parsed = optionalNonnegativeNumber(value);
  return parsed !== null && Number.isSafeInteger(parsed) ? parsed : null;
}

function assistantDuration(created: unknown, completed: unknown): number | null {
  const start = numberValue(created);
  const end = numberValue(completed);
  return start !== null && end !== null && end >= start ? end - start : null;
}

function formatAggregateDuration(aggregate: Aggregate): string {
  if (aggregate.durationCount === 0) return '-';
  if (aggregate.durationMs < 1_000) return '<1s';

  const totalSeconds = Math.round(aggregate.durationMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;

  const minutes = totalMinutes % 60;
  const totalHours = Math.floor(totalMinutes / 60);
  return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
}

function integer(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function escapeMarkdown(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Unknown error';
}
