import { execFile } from 'child_process';
import path from 'path';

// Windows のレジストリからシステム Path とユーザー Path を読み込む
//
// Explorer はシステム Path とユーザー Path の合計が長いとユーザー Path を欠いた環境を持つことがあり、
// Explorer から起動したアプリはその環境を受け継ぐ。CLI の導入先はレジストリの値を基準にする

// システム Path、ユーザー Path の順に、環境変数を展開して 1 行ずつ UTF-8 で出力する
// (reg.exe はコンソールのコードページで出力するため、ASCII 以外のフォルダー名を正しく受け取れない)
const READ_SCRIPT =
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
    "foreach ($scope in 'Machine', 'User') { " +
    "[Environment]::ExpandEnvironmentVariables([string][Environment]::GetEnvironmentVariable('Path', $scope)) }";
const READ_TIMEOUT_MS = 15_000;

let entries: Promise<string[]> | null = null;

function powershellPath(): string {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function readRegistryPath(): Promise<string[]> {
    return new Promise(resolve => {
        execFile(
            powershellPath(),
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', READ_SCRIPT],
            { windowsHide: true, timeout: READ_TIMEOUT_MS, encoding: 'utf8' },
            (error, stdout) => {
                if (error) {
                    resolve([]);
                    return;
                }
                resolve(
                    stdout
                        .split(/\r?\n/)
                        .flatMap(line => line.split(';'))
                        .map(entry => entry.trim())
                        .filter(entry => entry.length > 0)
                );
            }
        );
    });
}

// レジストリのシステム Path とユーザー Path の読み込みを始める (Windows のみ。読み込みは 1 回だけ)
export function loadWindowsRegistryPath(): void {
    if (process.platform !== 'win32' || entries !== null) return;
    entries = readRegistryPath();
}

// loadWindowsRegistryPath で読み込んだ Path の項目 (システム Path が先)
// 読み込みを始めていない・失敗した・Windows 以外の場合は空
export function windowsRegistryPathEntries(): Promise<string[]> {
    return entries ?? Promise.resolve([]);
}
