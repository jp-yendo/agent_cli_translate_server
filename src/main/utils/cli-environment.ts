import path from 'path';
import { windowsRegistryPathEntries } from './windows-registry-path';

// Agent CLI の検出と起動に使う環境変数

// Windows の Path の項目の同一性 (大文字・小文字と末尾の \ を区別しない)
function windowsPathId(entry: string): string {
    return entry.replace(/\\+$/, '').toLowerCase();
}

// 継承した Path に無いレジストリの Path の項目を、継承した Path の末尾へ加える (優先順位は変えない)
// Windows の環境変数名は大文字・小文字を区別せず、別の綴りを加えると子プロセスには一方しか渡らないため、
// 継承した変数名 (Path など) をそのまま使う
async function windowsCliEnvironment(): Promise<NodeJS.ProcessEnv> {
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'Path';
    const directories = (process.env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
    const seen = new Set(directories.map(windowsPathId));
    for (const entry of await windowsRegistryPathEntries()) {
        const id = windowsPathId(entry);
        if (seen.has(id)) continue;
        seen.add(id);
        directories.push(entry);
    }
    return { ...process.env, [pathKey]: directories.join(path.delimiter) };
}

// CLI の検出と起動に使う環境変数の写しを返す
// Windows はレジストリのシステム Path とユーザー Path を継承した Path の末尾に補い、それ以外は継承した環境のまま
export async function cliEnvironment(): Promise<NodeJS.ProcessEnv> {
    if (process.platform === 'win32') return windowsCliEnvironment();
    return { ...process.env };
}
