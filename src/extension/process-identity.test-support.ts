import { existsSync } from 'node:fs';
import { readFile, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { findListeningPids, runProcess } from './process-inspection';

/**
 * Process identity reads for test fixtures that stop the processes they launched. Production
 * the extension never stops OpenCode, so these helpers live with the fixtures that need them.
 */

const WINDOWS_INSPECTION_TIMEOUT_MS = 10_000;

function readKeyValues(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator > 0) values.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  return values;
}

/** Reads executable and birth identity from one Windows snapshot, with a PID-reuse check. */
export async function readWindowsProcessIdentity(
  pid: number
): Promise<{ executable: string; birthIdentity: string }> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
    'if (-not $p -or -not $p.CreationDate) { exit 0 }',
    '$birth = $p.CreationDate.ToUniversalTime().Ticks',
    `$verified = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
    'if (-not $verified -or $verified.CreationDate.ToUniversalTime().Ticks -ne $birth) { exit 0 }',
    '[Console]::Out.WriteLine("OC_VSCODE_EXECUTABLE=" + $p.ExecutablePath)',
    '[Console]::Out.WriteLine("OC_VSCODE_BIRTH=" + $birth)',
  ].join('; ');
  const result = await runProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    WINDOWS_INSPECTION_TIMEOUT_MS
  );
  const values = readKeyValues(result.code === 0 ? result.stdout : '');
  const birth = values.get('OC_VSCODE_BIRTH') ?? '';
  return {
    executable: values.get('OC_VSCODE_EXECUTABLE') ?? '',
    birthIdentity: /^\d+$/.test(birth) ? `win32:${birth}` : '',
  };
}

/** Finds the single Windows listener on a port that descends from `ancestorPid`. */
export async function inspectWindowsListenerUnder(
  port: number,
  ancestorPid: number
): Promise<{ pid: number; executable: string; birthIdentity: string } | null> {
  const listeners = await findListeningPids(port);
  // Never select one side of an ambiguous IPv4/IPv6 listener set.
  if (listeners.length !== 1) return null;
  const script = [
    '$byId = @{}',
    'foreach ($process in @(Get-CimInstance Win32_Process)) { $byId[[int]$process.ProcessId] = $process }',
    `$listener = $byId[${listeners[0]}]`,
    `$currentPid = ${listeners[0]}`,
    '$owned = $false',
    'for ($depth = 0; $currentPid -gt 0 -and $depth -lt 32; $depth++) {',
    `  if ($currentPid -eq ${ancestorPid}) { $owned = $true; break }`,
    '  $current = $byId[$currentPid]',
    '  if (-not $current) { break }',
    '  $currentPid = [int]$current.ParentProcessId',
    '}',
    'if ($owned -and $listener -and $listener.ExecutablePath -and $listener.CreationDate) {',
    '  [Console]::Out.WriteLine("OC_VSCODE_PID=" + $listener.ProcessId)',
    '  [Console]::Out.WriteLine("OC_VSCODE_EXECUTABLE=" + $listener.ExecutablePath)',
    '  [Console]::Out.WriteLine("OC_VSCODE_BIRTH=" + $listener.CreationDate.ToUniversalTime().Ticks)',
    '}',
  ].join('; ');
  const result = await runProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    WINDOWS_INSPECTION_TIMEOUT_MS
  );
  if (result.code !== 0) return null;
  const values = readKeyValues(result.stdout);
  const pid = Number.parseInt(values.get('OC_VSCODE_PID') ?? '', 10);
  const executable = values.get('OC_VSCODE_EXECUTABLE') ?? '';
  const birth = values.get('OC_VSCODE_BIRTH') ?? '';
  if (!Number.isSafeInteger(pid) || pid <= 0 || !executable || !/^\d+$/.test(birth)) return null;
  return { pid, executable, birthIdentity: `win32:${birth}` };
}

export async function readProcessExecutable(pid: number): Promise<string> {
  if (process.platform === 'linux') {
    try {
      const executable = (await readlink(join('/proc', String(pid), 'exe'))).trim();
      if (executable) return executable;
    } catch {
      // Fall back to lsof below.
    }
  }
  const executable = (
    await runProcess('lsof', ['-nP', '-a', '-p', String(pid), '-d', 'txt', '-Fn'])
  ).stdout
    .split(/\r?\n/)
    .find((line) => line.startsWith('n'))
    ?.slice(1)
    .trim();
  if (executable && (process.platform !== 'darwin' || existsSync(executable))) return executable;
  // macOS lsof can report a synthetic path for an unlinked executable. ps keeps the launch path.
  const command = (await runProcess('ps', ['-p', String(pid), '-o', 'comm='])).stdout.trim();
  if (process.platform !== 'darwin' || !command) return command;
  return realpath(command).catch(() => command);
}

async function readParentPid(pid: number): Promise<number | null> {
  if (process.platform === 'linux') {
    try {
      const stat = await readFile(join('/proc', String(pid), 'stat'), 'utf-8');
      const parentPid = Number.parseInt(
        stat.slice(stat.lastIndexOf(') ') + 2).split(/\s+/)[1] ?? '',
        10
      );
      if (Number.isSafeInteger(parentPid) && parentPid > 0) return parentPid;
    } catch {
      // Fall back to ps below.
    }
  }
  const parentPid = Number.parseInt(
    (await runProcess('ps', ['-p', String(pid), '-o', 'ppid='])).stdout.trim(),
    10
  );
  return Number.isSafeInteger(parentPid) && parentPid > 0 ? parentPid : null;
}

export async function isProcessOrDescendant(pid: number, ancestorPid: number): Promise<boolean> {
  let currentPid: number | null = pid;
  for (let depth = 0; currentPid && depth < 32; depth += 1) {
    if (currentPid === ancestorPid) return true;
    currentPid = await readParentPid(currentPid);
  }
  return false;
}

export async function readProcessGroupId(pid: number): Promise<number | null> {
  if (process.platform === 'win32') return null;
  const value = (await runProcess('ps', ['-p', String(pid), '-o', 'pgid='])).stdout.trim();
  const processGroupId = Number.parseInt(value, 10);
  return Number.isSafeInteger(processGroupId) && processGroupId > 0 ? processGroupId : null;
}
