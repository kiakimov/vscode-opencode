import type { ChildProcess } from 'child_process';
import { spawn } from 'child_process';
import type { Dirent } from 'fs';
import { readFile, readdir, readlink } from 'fs/promises';
import { connect } from 'net';
import { join } from 'path';
import { logger } from './logger';
import { ProcessInspectionTimeoutError, ServerNotListeningError } from './process-inspection-error';
import { WindowsProcessInspector } from './windows-process-inspector';

type CommandResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut?: boolean;
};

const PROCESS_COMMAND_TIMEOUT_MS = 2000;
const LISTENER_INSPECTION_RETRY_TIMEOUT_MS = 5000;
const PROCESS_COMMAND_KILL_GRACE_MS = 1000;
const WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS = 10_000;
const WINDOWS_PROCESS_INSPECTION_ATTEMPTS = 2;
const LOOPBACK_PROBE_TIMEOUT_MS = 500;
const PROCESS_STOP_TIMEOUT_MS = 5000;
const PROCESS_COMMAND_MAX_OUTPUT_CHARS = 1_000_000;
const windowsInspector = new WindowsProcessInspector();
const listenerInspections = new Map<string, Promise<number[]>>();

export function disposeProcessInspection(): void {
  windowsInspector.dispose();
}

/** Start compilation early; preparation neither reads nor authorizes a listener. */
export async function prepareProcessInspection(): Promise<void> {
  if (process.platform !== 'win32') return;
  await windowsInspector.prepare();
}

export type LocalServerAccount = {
  kind: 'same-user' | 'different-user' | 'unknown';
  identity?: string;
  pid?: number;
  birthIdentity?: string;
};

/** Inspect the listener in the extension host's namespace, not the desktop login. */
export async function inspectLocalServerAccount(port: number): Promise<LocalServerAccount> {
  try {
    const pids = await findListeningPids(port);
    // A stopped or restarting server leaves nothing to consent to. Process
    // inspection can also hide another user's listener, so only a refused
    // loopback connection proves the port is closed.
    if (pids.length === 0 && (await isLoopbackPortRefusing(port)))
      throw new ServerNotListeningError(`No OpenCode server is listening on port ${port}`);
    // Port-only discovery can include unrelated IPv4/IPv6 binds. Do not guess.
    if (pids.length !== 1) {
      logger.warn(`Cannot verify the account on port ${port}: found ${pids.length} listeners`);
      return { kind: 'unknown' };
    }
    const pid = pids[0]!;
    if (process.platform === 'win32') {
      const details = await readWindowsProcessDetails(pid, true);
      if (!details?.listenerSid || !details.hostSid) {
        logger.warn(
          `Cannot verify the account on port ${port}: Windows account evidence unavailable`
        );
        return { kind: 'unknown' };
      }
      return {
        kind: details.listenerSid === details.hostSid ? 'same-user' : 'different-user',
        identity: `${pid}:${details.birthIdentity}:${details.listenerSid}`,
        pid,
        birthIdentity: details.birthIdentity,
      };
    }
    const birth = await readProcessBirthIdentity(pid);
    if (!birth) return { kind: 'unknown' };
    let listenerAccount: string;
    const result = await runProcess('ps', ['-p', String(pid), '-o', 'uid=']);
    listenerAccount = result.stdout.trim();
    if (result.code !== 0 || !/^\d+$/.test(listenerAccount) || !process.geteuid)
      return { kind: 'unknown' };
    const hostAccount = String(process.geteuid());
    listenerAccount = String(Number(listenerAccount));
    // Inspect again to avoid consenting to a PID replaced while commands ran.
    if ((await readProcessBirthIdentity(pid)) !== birth) return { kind: 'unknown' };
    return {
      kind: listenerAccount === hostAccount ? 'same-user' : 'different-user',
      identity: `${pid}:${birth}:${listenerAccount}`,
      pid,
      birthIdentity: birth,
    };
  } catch (error) {
    // A timeout blocks traffic, but must not turn a quiet existing connection
    // into an unknown-account consent prompt. A later request inspects afresh.
    if (error instanceof ProcessInspectionTimeoutError || error instanceof ServerNotListeningError)
      throw error;
    // Restricted process visibility must never be interpreted as same-user.
    logger.warn(
      `Cannot verify the account on port ${port}: ${error instanceof Error ? error.message : String(error)}`
    );
    return { kind: 'unknown' };
  }
}

export function isLoopbackPortRefusing(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (refused: boolean) => {
      socket.destroy();
      resolve(refused);
    };
    // An accepted, slow, or otherwise failed probe keeps the listener's account unknown.
    socket.setTimeout(LOOPBACK_PROBE_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED'));
  });
}

function parsePids(text: string) {
  const pids = new Set<number>();
  for (const match of text.matchAll(/\b\d+\b/g)) {
    const pid = Number.parseInt(match[0], 10);
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
      pids.add(pid);
    }
  }
  return [...pids];
}

function parseWindowsNetstatListeningPids(text: string, port: number) {
  const pids = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 5 || fields[0]?.toUpperCase() !== 'TCP') continue;
    const remoteAddress = fields[2];
    if (remoteAddress?.slice(remoteAddress.lastIndexOf(':') + 1) !== '0') continue;
    const localAddress = fields[1];
    const localPort = localAddress?.slice(localAddress.lastIndexOf(':') + 1);
    if (localPort !== String(port)) continue;
    const pid = Number.parseInt(fields[4] ?? '', 10);
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
  }
  return [...pids];
}

export function runProcess(
  command: string,
  args: string[],
  timeoutMs = PROCESS_COMMAND_TIMEOUT_MS
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let proc: ChildProcess | null = null;

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    timer = setTimeout(() => {
      const timedOutProcess = proc;
      timedOutProcess?.kill();
      // These are short-lived inspection commands (lsof, ps, powershell). If one
      // ignores SIGTERM it would otherwise outlive the extension host, so
      // escalate. The escalation must outlive `finish`, which only resolves the
      // promise and leaves the child running.
      if (timedOutProcess && timedOutProcess.exitCode === null) {
        const killTimer = setTimeout(() => {
          if (timedOutProcess.exitCode === null) timedOutProcess.kill('SIGKILL');
        }, PROCESS_COMMAND_KILL_GRACE_MS);
        killTimer.unref?.();
      }
      finish({
        stdout,
        stderr: `${command} timed out after ${timeoutMs}ms${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
        code: null,
        timedOut: true,
      });
    }, timeoutMs);

    try {
      proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      finish({ stdout: '', stderr: err instanceof Error ? err.message : String(err), code: null });
      return;
    }

    proc.stdout?.on('data', (data) => {
      if (stdout.length < PROCESS_COMMAND_MAX_OUTPUT_CHARS) {
        stdout = (stdout + data.toString()).slice(0, PROCESS_COMMAND_MAX_OUTPUT_CHARS);
      }
    });
    proc.stderr?.on('data', (data) => {
      if (stderr.length < PROCESS_COMMAND_MAX_OUTPUT_CHARS) {
        stderr = (stderr + data.toString()).slice(0, PROCESS_COMMAND_MAX_OUTPUT_CHARS);
      }
    });
    proc.on('error', (err) => finish({ stdout, stderr: err.message, code: null }));
    proc.on('close', (code) => finish({ stdout, stderr, code }));
  });
}

export async function terminateCliProcessTree(proc: ChildProcess): Promise<void> {
  if (process.platform === 'win32' && proc.pid) {
    const taskkill = await runProcess(
      'taskkill.exe',
      ['/PID', String(proc.pid), '/T', '/F'],
      PROCESS_STOP_TIMEOUT_MS
    );
    if (taskkill.code === 0) return;

    const script = [
      `$root = ${String(proc.pid)}`,
      '$ids = @($root)',
      'do { $children = @(Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | Select-Object -ExpandProperty ProcessId); $ids += $children } while ($children.Count -gt 0)',
      'Stop-Process -Id ($ids | Sort-Object -Descending) -Force -ErrorAction Stop',
    ].join('; ');
    const powershell = await runProcess(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      PROCESS_STOP_TIMEOUT_MS
    );
    if (powershell.code === 0) return;

    logger.warn(
      `Failed to terminate timed-out Windows CLI process tree ${proc.pid}: taskkill ${taskkill.stderr.trim() || `exit code ${String(taskkill.code)}`}; PowerShell ${powershell.stderr.trim() || `exit code ${String(powershell.code)}`}`
    );
  }

  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
}

async function findLinuxListeningPids(port: number, procRoot: string) {
  const socketInodes = new Set<string>();
  let readableTables = 0;
  await Promise.all(
    [join(procRoot, 'net/tcp'), join(procRoot, 'net/tcp6')].map(async (path) => {
      let table: string;
      try {
        table = await readFile(path, 'utf-8');
        readableTables += 1;
      } catch {
        return;
      }
      for (const line of table.split(/\r?\n/)) {
        const fields = line.trim().split(/\s+/);
        const localAddress = fields[1];
        const state = fields[3];
        const inode = fields[9];
        const encodedPort = localAddress?.slice(localAddress.lastIndexOf(':') + 1);
        if (
          state === '0A' &&
          encodedPort &&
          Number.parseInt(encodedPort, 16) === port &&
          inode &&
          /^\d+$/.test(inode)
        ) {
          socketInodes.add(inode);
        }
      }
    })
  );
  if (readableTables === 0)
    throw new Error(
      `Cannot inspect the listener on port ${port}: Linux socket tables are unavailable`
    );
  if (socketInodes.size === 0) return [];

  let processes: Dirent[];
  try {
    processes = await readdir(procRoot, { withFileTypes: true });
  } catch (cause) {
    throw new Error(`Cannot inspect processes for the listener on port ${port}`, { cause });
  }

  const pids = new Set<number>();
  const candidates = processes.filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name));
  for (let offset = 0; offset < candidates.length; offset += 32) {
    await Promise.all(
      candidates.slice(offset, offset + 32).map(async (entry) => {
        const pid = Number.parseInt(entry.name, 10);
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
        let descriptors: string[];
        try {
          descriptors = await readdir(join(procRoot, String(pid), 'fd'));
        } catch {
          return;
        }
        for (const descriptor of descriptors) {
          try {
            const target = await readlink(join(procRoot, String(pid), 'fd', descriptor));
            const match = /^socket:\[(\d+)\]$/.exec(target);
            if (match?.[1] && socketInodes.has(match[1])) {
              pids.add(pid);
              return;
            }
          } catch {}
        }
      })
    );
  }
  if (pids.size === 0) throw new Error(`Cannot identify the process listening on port ${port}`);
  return [...pids];
}

export async function findListeningPids(port: number, procRoot = '/proc') {
  const key = `${process.platform}:${procRoot}:${port}`;
  const pending = listenerInspections.get(key);
  if (pending) return pending;
  // Ownership and account admission can inspect the same port concurrently.
  // Share only the in-flight observation, never a completed PID-only snapshot.
  const inspection = findListeningPidsOnce(port, procRoot);
  listenerInspections.set(key, inspection);
  try {
    return await inspection;
  } finally {
    if (listenerInspections.get(key) === inspection) listenerInspections.delete(key);
  }
}

async function findListeningPidsOnce(port: number, procRoot: string): Promise<number[]> {
  if (process.platform === 'win32') {
    try {
      return (await windowsInspector.readListeners(port)).filter((pid) => pid !== process.pid);
    } catch {
      // Native failure is not proof of absence or ownership. Inspect afresh below.
    }
    // Avoid loading PowerShell's networking module on every admission/ownership check.
    const netstat = await runProcess(
      'netstat.exe',
      ['-ano'],
      WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS
    );
    if (netstat.code === 0) return parseWindowsNetstatListeningPids(netstat.stdout, port);
    logger.warn(
      `Windows listener inspection with netstat failed: ${netstat.stderr.trim() || `exit code ${String(netstat.code)}`}`
    );
    const script = `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique`;
    const result = await runProcess(
      'powershell.exe',
      ['-NoProfile', '-Command', script],
      WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS
    );
    if (result.timedOut)
      throw new ProcessInspectionTimeoutError(
        `Cannot inspect the listener on port ${port}: ${result.stderr}. Retry when local process inspection recovers; the server was left untouched.`
      );
    if (result.code !== 0) {
      throw new Error(
        `Cannot inspect the listener on port ${port}: Windows PowerShell failed (${result.stderr.trim() || `exit code ${String(result.code)}`})`
      );
    }
    return parsePids(result.stdout);
  }

  const args = ['-nP', `-tiTCP:${port}`, '-sTCP:LISTEN'];
  let result = await runProcess('lsof', args);
  if (process.platform === 'darwin' && result.timedOut) {
    logger.warn(`Listener inspection on port ${port}: ${result.stderr}; retrying fresh evidence`);
    result = await runProcess('lsof', args, LISTENER_INSPECTION_RETRY_TIMEOUT_MS);
    if (result.timedOut)
      throw new ProcessInspectionTimeoutError(
        `Cannot inspect the listener on port ${port}: ${result.stderr}. Retry when local process inspection recovers; the server was left untouched.`
      );
  }
  // Partial output from a failed/timed-out command is not a complete listener set.
  const pids = result.code === 0 ? parsePids(result.stdout) : [];
  if (
    process.platform !== 'linux' &&
    pids.length === 0 &&
    result.code !== 0 &&
    (result.code !== 1 || result.stderr.trim())
  ) {
    throw new Error(
      `Cannot inspect the listener on port ${port}: ${result.stderr.trim() || 'lsof failed'}`
    );
  }
  if (
    pids.length > 0 ||
    process.platform !== 'linux' ||
    (result.code === 0 && !isCommandUnavailable(result))
  ) {
    return pids;
  }

  const fallback = await runProcess('ss', ['-ltnp']);
  const portPattern = new RegExp(`(?:\\]|:|\\*)${port}(?:\\s|$)`);
  const fallbackPids = new Set<number>();
  for (const line of (fallback.code === 0 && !fallback.timedOut ? fallback.stdout : '').split(
    /\r?\n/
  )) {
    if (!portPattern.test(line)) continue;
    for (const match of line.matchAll(/\bpid=(\d+)\b/g)) {
      const pid = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) fallbackPids.add(pid);
    }
  }
  return fallbackPids.size > 0 ? [...fallbackPids] : findLinuxListeningPids(port, procRoot);
}

function isCommandUnavailable(result: CommandResult) {
  return result.code === null && /(?:ENOENT|not found|not recognized)/i.test(result.stderr);
}

async function readWindowsProcessDetails(pid: number, includeAccount = false) {
  try {
    const details = await windowsInspector.read(pid);
    if (
      !includeAccount ||
      (/^S-\d+(?:-\d+)+$/.test(details.listenerSid) && /^S-\d+(?:-\d+)+$/.test(details.hostSid))
    )
      return details;
  } catch {
    // Restricted native APIs/helper startup can fail. Inspect a fresh CIM
    // snapshot instead; never substitute a cached or partially observed identity.
  }
  // A transient CIM/PowerShell failure must not immediately interrupt a live
  // connection. Retry a fresh snapshot, never the last successful identity.
  for (let attempt = 0; attempt < WINDOWS_PROCESS_INSPECTION_ATTEMPTS; attempt += 1) {
    const details = await readWindowsProcessDetailsOnce(pid, includeAccount);
    if (details) return details;
  }
  return null;
}

async function readWindowsProcessDetailsOnce(pid: number, includeAccount: boolean) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$listener = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
    'if (-not $listener -or -not $listener.CreationDate) { throw "Process identity unavailable" }',
    '$birth = $listener.CreationDate.ToUniversalTime().Ticks',
    ...(includeAccount
      ? [
          `$hostProcess = Get-CimInstance Win32_Process -Filter "ProcessId = ${process.pid}"`,
          '$listenerOwner = Invoke-CimMethod -InputObject $listener -MethodName GetOwnerSid',
          '$hostOwner = Invoke-CimMethod -InputObject $hostProcess -MethodName GetOwnerSid',
          'if ($listenerOwner.ReturnValue -ne 0 -or $hostOwner.ReturnValue -ne 0) { throw "Process account unavailable" }',
        ]
      : []),
    // Keep the PID-reuse check in the same invocation as the account/executable read.
    `$verified = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
    'if (-not $verified -or -not $verified.CreationDate -or $verified.CreationDate.ToUniversalTime().Ticks -ne $birth) { throw "Process identity changed during inspection" }',
    '[Console]::Out.WriteLine("OC_VSCODE_EXECUTABLE=" + $listener.ExecutablePath)',
    '[Console]::Out.WriteLine("OC_VSCODE_BIRTH=" + $birth)',
    ...(includeAccount
      ? [
          '[Console]::Out.WriteLine("OC_VSCODE_LISTENER_SID=" + $listenerOwner.Sid)',
          '[Console]::Out.WriteLine("OC_VSCODE_HOST_SID=" + $hostOwner.Sid)',
        ]
      : []),
  ].join('; ');
  const result = await runProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS
  );
  if (result.code !== 0) {
    const failure =
      result.stderr.trim() ||
      (result.code === null
        ? `PowerShell timed out after ${WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS}ms or failed to launch`
        : `exit code ${String(result.code)}`);
    logger.warn(
      `Windows process ${includeAccount ? 'account' : 'executable'} inspection failed for PID ${pid}: ${failure}`
    );
    return null;
  }
  const values = new Map<string, string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator > 0) values.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  const birth = values.get('OC_VSCODE_BIRTH');
  const executable = values.get('OC_VSCODE_EXECUTABLE') ?? '';
  if (!birth || !/^\d+$/.test(birth) || (!includeAccount && !executable)) {
    logger.warn(`Windows process identity inspection returned incomplete output for PID ${pid}`);
    return null;
  }
  const listenerSid = values.get('OC_VSCODE_LISTENER_SID');
  const hostSid = values.get('OC_VSCODE_HOST_SID');
  if (
    includeAccount &&
    (!listenerSid ||
      !hostSid ||
      !/^S-\d+(?:-\d+)+$/.test(listenerSid) ||
      !/^S-\d+(?:-\d+)+$/.test(hostSid))
  ) {
    logger.warn(`Windows process account inspection returned incomplete output for PID ${pid}`);
    return null;
  }
  return {
    executable,
    birthIdentity: `win32:${birth}`,
    listenerSid,
    hostSid,
  };
}

async function readLinuxProcessStat(pid: number, procRoot: string) {
  try {
    const stat = await readFile(join(procRoot, String(pid), 'stat'), 'utf-8');
    const commandEnd = stat.lastIndexOf(') ');
    if (commandEnd < 0) return null;
    return stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/);
  } catch {
    return null;
  }
}

export async function readProcessBirthIdentity(pid: number, procRoot = '/proc') {
  if (process.platform === 'win32') {
    try {
      return (await windowsInspector.read(pid)).birthIdentity;
    } catch {
      // Birth identity can remain visible even when executable access is denied.
    }
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().Ticks }`;
    const value = (
      await runProcess(
        'powershell.exe',
        ['-NoProfile', '-Command', script],
        WINDOWS_PROCESS_INSPECTION_TIMEOUT_MS
      )
    ).stdout.trim();
    return value ? `win32:${value}` : '';
  }

  if (process.platform === 'linux') {
    const startTime = (await readLinuxProcessStat(pid, procRoot))?.[19];
    if (startTime && /^\d+$/.test(startTime)) {
      try {
        const bootId = (
          await readFile(join(procRoot, 'sys/kernel/random/boot_id'), 'utf-8')
        ).trim();
        if (/^[a-f0-9-]{36}$/i.test(bootId)) return `linux:${bootId}:${startTime}`;
      } catch {
        // Restricted proc mounts may expose process start ticks without the boot ID.
      }
      return `linux:${startTime}`;
    }
  }

  const value = (await runProcess('ps', ['-p', String(pid), '-o', 'lstart='])).stdout
    .trim()
    .replace(/\s+/g, ' ');
  return value ? `${process.platform}:${value}` : '';
}

export function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // SAFETY: Node.js process errors expose their errno name as an optional code field.
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}
