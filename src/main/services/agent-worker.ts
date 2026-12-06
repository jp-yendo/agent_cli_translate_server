import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import { AGENT_EXECUTION_TIMEOUT_MS, getAppRootDir } from '../../shared/constants';
import { getAgentCliDefinition, getOllamaIntegration, type AgentCliId } from '../../shared/agent-catalog';
import { cliEnvironment } from '../utils/cli-environment';
import { buildCliLaunchPlan } from '../utils/cli-spawn';
import { lookupCommand } from './agent-detector';
import { flattenChatMessages, runTranslationAttempts, type TranslationRequest } from './prompt-builder';

export type { TranslationRequest } from './prompt-builder';

// 翻訳を実行するエージェントワーカー
//
// プロンプト生成と結果解析は prompt-builder に共通化し、各ワーカーは経路固有の
// パイプライン (プロセス入出力) のみを dispatch として実装する。Agent CLI は
// system/user のロールを持たないため、flattenChatMessages で 1 本に結合して渡す。
//
// 起動オーバーヘッドを最小化するため、全ワーカーがプロセスを保持する:
// - claude-code: stream-json モードの常駐プロセスを維持し、複数の翻訳依頼で再利用する
// - grok / OpenCode (Ollama): ACP (JSON-RPC over stdio) の常駐プロセスを維持する
// - codex: app-server (JSONL over stdio) の常駐プロセスを維持する
// - pi (Ollama): pi の RPC モード (JSONL over stdio) の常駐プロセスを維持する
//
// コンテキスト肥大防止のため、利用回数が最大利用回数 (maxUses) に達すると会話履歴を破棄する
// (方式はカタログ定義の resetsSessionOnMaxUses で決まる):
// - pi (Ollama) / OpenCode (Ollama): 同一プロセスのまま新しいセッションへ切り替え、利用回数を 0 に戻す
//   (切り替えに失敗した場合はプロセスを作り直す)
// - claude-code / codex / grok: プロセスを作り直す
//
// プロセスの起動は、ワーカーの破棄 (dispose)・タイムアウト・プロセスの作り直しで放棄される。
// 各ワーカーは放棄のたびに起動の世代 (startGeneration) を進め、開始時から世代が変わった起動
// (放棄された起動) の子プロセスは保持せずにプロセスツリーごと終了させ、以降の初期化も行わない
//
// ワーカー (スロット) の終了は保持期間の経過・サーバー停止・アプリ終了時のみ

export interface TranslationWorker {
    readonly index: number;
    readonly alive: boolean;
    readonly processStartedAt: number;
    // 翻訳を実行し、抽出済みの訳文を返す
    run(request: TranslationRequest): Promise<string>;
    isReusable(): boolean;
    // プロセスを事前起動して待機状態にする
    warmUp(): Promise<void>;
    dispose(): void;
}

function getWorkerCwd(): string {
    const dir = getAppRootDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

// 子プロセスをプロセスツリーごと終了させる
// Windows では kill() が直接の子 (node ランチャー等) しか終了させないため、
// taskkill /T で孫プロセス (実体の CLI) まで確実に終了させる
function killProcessTree(child: ChildProcess): void {
    if (child.killed || child.exitCode !== null || !child.pid) {
        return;
    }
    if (process.platform === 'win32') {
        try {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            return;
        } catch {
            // taskkill が使えない場合は通常の kill にフォールバックする
        }
    }
    child.kill();
}

function withTimeout<T>(promise: Promise<T>, onTimeout: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            onTimeout();
            reject(new Error(`Agent execution timed out after ${AGENT_EXECUTION_TIMEOUT_MS / 1000}s`));
        }, AGENT_EXECUTION_TIMEOUT_MS);
        promise.then(
            value => {
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                clearTimeout(timer);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        );
    });
}

// CLI を検出時と同じ環境 (cliEnvironment) に extraEnv を加えて起動する
async function spawnCli(resolvedPath: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<ChildProcess> {
    const plan = buildCliLaunchPlan(resolvedPath, args, await cliEnvironment());
    const child = spawn(plan.file, plan.args, {
        cwd: getWorkerCwd(),
        env: { ...plan.env, ...extraEnv },
        shell: plan.useShell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    // EPIPE 等の stdin エラーでメインプロセスが落ちないようにする
    // (失敗自体は close / error イベント経由で報告される)
    child.stdin?.on('error', () => {});
    return child;
}

// 起動が無効 (ワーカーが破棄済み、または起動が放棄済み) の場合、その起動の子プロセスを
// プロセスツリーごと終了させ、例外で起動を中断する
// (無効になった起動の子プロセスはワーカーが終了させる対象から外れ、取り残されるため)
function discardIfStale(child: ChildProcess, disposed: boolean, abandoned: boolean): void {
    if (!disposed && !abandoned) return;
    // 起動失敗等の error イベントでメインプロセスが落ちないよう、受け口を付けてから終了させる
    child.on('error', () => {});
    killProcessTree(child);
    throw new Error(disposed ? 'Worker is already disposed' : 'Agent process start was abandoned');
}

function waitForSpawn(child: ChildProcess): Promise<void> {
    return new Promise((resolve, reject) => {
        const cleanup = (): void => {
            child.off('spawn', handleSpawn);
            child.off('error', handleError);
            child.off('close', handleClose);
        };
        const handleSpawn = (): void => {
            cleanup();
            resolve();
        };
        const handleError = (error: Error): void => {
            cleanup();
            reject(error);
        };
        const handleClose = (code: number | null): void => {
            cleanup();
            reject(new Error(`Agent process exited during startup with code ${String(code)}`));
        };
        child.once('spawn', handleSpawn);
        child.once('error', handleError);
        child.once('close', handleClose);
    });
}

type RpcPending = {
    resolve(value: unknown): void;
    reject(error: Error): void;
};

// Codex app-server の常駐プロセスを維持し、同一スレッドへ複数の翻訳依頼を送る
class PersistentCodexWorker implements TranslationWorker {
    private disposed = false;
    // プロセス起動の世代 (起動を放棄するたびに進め、開始時から変わった起動を中断させる)
    private startGeneration = 0;
    private child: ChildProcess | null = null;
    private stdoutBuffer = '';
    private stderrTail = '';
    private nextRequestId = 1;
    private readonly pendingById = new Map<number, RpcPending>();
    private ready: Promise<string> | null = null;
    private processStartedAtValue = 0;
    private useCount = 0;
    private messageChunks = '';
    private promptInFlight = false;
    private pendingTurn: { threadId: string; resolve(value: string): void; reject(error: Error): void } | null = null;

    constructor(
        readonly index: number,
        private readonly resolvedPath: string,
        private readonly maxUses: number,
        private readonly model: string
    ) {}

    get alive(): boolean {
        return !this.disposed;
    }

    get processStartedAt(): number {
        return this.processStartedAtValue;
    }

    isReusable(): boolean {
        return (
            !this.disposed &&
            this.ready !== null &&
            this.child !== null &&
            this.child.exitCode === null &&
            !this.child.killed
        );
    }

    async warmUp(): Promise<void> {
        if (this.disposed) {
            throw new Error('Worker is already disposed');
        }
        const ready = this.ready ?? this.startSession();
        this.ready = ready;
        try {
            await withTimeout(ready, () => this.abandonStart());
        } catch (error) {
            if (this.ready === ready) this.ready = null;
            throw error;
        }
    }

    // 進行中の起動と現在のプロセスを放棄する
    // 終了させたプロセスは参照を残し、待機中の要求の後始末をプロセスの終了イベントに委ねる
    private abandonStart(): void {
        this.startGeneration += 1;
        this.ready = null;
        if (this.child) killProcessTree(this.child);
    }

    private send(payload: Record<string, unknown>): void {
        if (!this.child?.stdin?.writable) {
            throw new Error('codex app-server stdin is not writable');
        }
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    private request(method: string, params: Record<string, unknown>): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const id = this.nextRequestId++;
            this.pendingById.set(id, { resolve, reject });
            try {
                this.send({ id, method, params });
            } catch (error) {
                this.pendingById.delete(id);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    private async startSession(): Promise<string> {
        const generation = this.startGeneration;
        const child = await spawnCli(this.resolvedPath, ['app-server', '--stdio']);
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        this.stdoutBuffer = '';
        this.stderrTail = '';
        this.useCount = 0;
        child.stdout?.on('data', (chunk: string) => this.handleStdout(chunk));
        child.stderr?.on('data', (chunk: string) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-2000);
        });
        child.on('error', error => this.handleExit(child, error));
        child.on('close', code =>
            this.handleExit(
                child,
                new Error(`codex app-server exited with code ${String(code)}: ${this.stderrTail.slice(-300)}`)
            )
        );
        this.child = child;
        this.processStartedAtValue = Date.now();
        await waitForSpawn(child);
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        await this.request('initialize', {
            clientInfo: {
                name: 'agent_cli_translate_server',
                title: 'Agent CLI Translate Server',
                version: '0.1.0',
            },
        });
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        this.send({ method: 'initialized' });
        const response = (await this.request('thread/start', {
            cwd: getWorkerCwd(),
            approvalPolicy: 'never',
            sandbox: 'read-only',
            ephemeral: true,
            serviceName: 'agent_cli_translate_server',
        })) as { thread?: { id?: string } };
        const threadId = response.thread?.id;
        if (!threadId) {
            throw new Error('codex app-server did not return a thread id');
        }
        return threadId;
    }

    private handleStdout(chunk: string): void {
        this.stdoutBuffer += chunk;
        let newlineIndex = this.stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0) {
            const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
            if (line) this.handleLine(line);
            newlineIndex = this.stdoutBuffer.indexOf('\n');
        }
    }

    private handleLine(line: string): void {
        let message: {
            id?: number;
            method?: string;
            result?: unknown;
            error?: { message?: string };
            params?: {
                threadId?: string;
                delta?: string;
                turn?: { status?: string; error?: { message?: string } | null };
            };
        };
        try {
            message = JSON.parse(line) as typeof message;
        } catch {
            return;
        }

        if (message.id !== undefined && this.pendingById.has(message.id) && message.method === undefined) {
            const pending = this.pendingById.get(message.id);
            this.pendingById.delete(message.id);
            if (message.error) {
                pending?.reject(
                    new Error(`codex app-server returned an error: ${message.error.message ?? line.slice(0, 300)}`)
                );
            } else {
                pending?.resolve(message.result);
            }
            return;
        }

        if (
            message.method === 'item/agentMessage/delta' &&
            this.promptInFlight &&
            typeof message.params?.delta === 'string'
        ) {
            this.messageChunks += message.params.delta;
            return;
        }

        if (message.method === 'turn/completed' && this.pendingTurn) {
            const pending = this.pendingTurn;
            if (message.params?.threadId !== pending.threadId) return;
            this.pendingTurn = null;
            if (message.params.turn?.status === 'completed') {
                pending.resolve(this.messageChunks);
            } else {
                pending.reject(
                    new Error(
                        message.params.turn?.error?.message ?? 'codex app-server turn did not complete successfully'
                    )
                );
            }
            return;
        }

        if (message.method !== undefined && message.id !== undefined) {
            this.send({ id: message.id, error: { code: -32601, message: 'not supported' } });
        }
    }

    private handleExit(child: ChildProcess, error: Error): void {
        if (this.child !== child) return;
        this.child = null;
        this.ready = null;
        const pendings = [...this.pendingById.values()];
        this.pendingById.clear();
        for (const pending of pendings) pending.reject(error);
        if (this.pendingTurn) {
            const pending = this.pendingTurn;
            this.pendingTurn = null;
            pending.reject(error);
        }
    }

    private async recycleProcess(): Promise<void> {
        // 進行中の起動があれば、新しいプロセスと競合しないよう放棄する
        this.startGeneration += 1;
        if (this.child) {
            const child = this.child;
            this.child = null;
            this.ready = null;
            killProcessTree(child);
        }
        await this.warmUp();
    }

    run(request: TranslationRequest): Promise<string> {
        return runTranslationAttempts(request, this.model, messages => this.dispatch(flattenChatMessages(messages)));
    }

    private async dispatch(prompt: string): Promise<string> {
        if (this.disposed) throw new Error('Worker is already disposed');
        if (this.promptInFlight) throw new Error('Worker is busy');

        const execution = (async () => {
            await this.warmUp();
            const threadId = await this.ready;
            if (!threadId) throw new Error('codex app-server is not ready');
            this.messageChunks = '';
            this.promptInFlight = true;
            const completion = new Promise<string>((resolve, reject) => {
                this.pendingTurn = { threadId, resolve, reject };
            });
            try {
                await this.request('turn/start', {
                    threadId,
                    input: [{ type: 'text', text: prompt }],
                });
                const response = await completion;
                this.useCount += 1;
                if (this.useCount >= this.maxUses) {
                    await this.recycleProcess();
                }
                return response;
            } finally {
                this.promptInFlight = false;
                if (this.pendingTurn?.threadId === threadId) this.pendingTurn = null;
            }
        })();

        return withTimeout(execution, () => this.abandonStart());
    }

    dispose(): void {
        this.disposed = true;
        const error = new Error('Worker disposed');
        const pendings = [...this.pendingById.values()];
        this.pendingById.clear();
        for (const pending of pendings) pending.reject(error);
        if (this.pendingTurn) {
            const pending = this.pendingTurn;
            this.pendingTurn = null;
            pending.reject(error);
        }
        this.abandonStart();
        this.child = null;
    }
}

// claude-code 用の常駐ワーカー
// stream-json の入出力で1プロセスに複数の翻訳依頼を処理させる
class PersistentClaudeWorker implements TranslationWorker {
    private disposed = false;
    // プロセス起動の世代 (起動を放棄するたびに進め、開始時から変わった起動を中断させる)
    private startGeneration = 0;
    private child: ChildProcess | null = null;
    private ready: Promise<ChildProcess> | null = null;
    private processStartedAtValue = 0;
    private stdoutBuffer = '';
    private stderrTail = '';
    private useCount = 0;
    private pending: { resolve(value: string): void; reject(error: Error): void } | null = null;

    constructor(
        readonly index: number,
        private readonly resolvedPath: string,
        private readonly maxUses: number,
        private readonly model: string
    ) {}

    get alive(): boolean {
        return !this.disposed;
    }

    get processStartedAt(): number {
        return this.processStartedAtValue;
    }

    isReusable(): boolean {
        return (
            !this.disposed &&
            this.ready !== null &&
            this.child !== null &&
            this.child.exitCode === null &&
            !this.child.killed
        );
    }

    async warmUp(): Promise<void> {
        if (this.disposed) throw new Error('Worker is already disposed');
        const ready = this.ready ?? this.startProcess();
        this.ready = ready;
        try {
            await withTimeout(ready, () => this.abandonStart());
        } catch (error) {
            if (this.ready === ready) this.ready = null;
            throw error;
        }
    }

    // 進行中の起動と現在のプロセスを放棄する
    // 終了させたプロセスは参照を残し、待機中の依頼の後始末をプロセスの終了イベントに委ねる
    private abandonStart(): void {
        this.startGeneration += 1;
        this.ready = null;
        if (this.child) killProcessTree(this.child);
    }

    private async startProcess(): Promise<ChildProcess> {
        const generation = this.startGeneration;
        const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
        const child = await spawnCli(this.resolvedPath, args);
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        this.stdoutBuffer = '';
        this.stderrTail = '';
        this.useCount = 0;
        child.stdout?.on('data', (chunk: string) => this.handleStdout(chunk));
        // stderr を消費しないとパイプバッファが詰まりプロセスがブロックするため、
        // 常に読み捨てつつ診断用に末尾のみ保持する
        child.stderr?.on('data', (chunk: string) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-2000);
        });
        child.on('error', error => this.handleExit(child, error));
        child.on('close', code =>
            this.handleExit(
                child,
                new Error(`claude process exited with code ${String(code)}: ${this.stderrTail.slice(-300)}`)
            )
        );
        this.child = child;
        this.processStartedAtValue = Date.now();
        await waitForSpawn(child);
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        return child;
    }

    private handleStdout(chunk: string): void {
        this.stdoutBuffer += chunk;
        let newlineIndex = this.stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0) {
            const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
            if (line) {
                this.handleLine(line);
            }
            newlineIndex = this.stdoutBuffer.indexOf('\n');
        }
    }

    private handleLine(line: string): void {
        let message: { type?: string; subtype?: string; is_error?: boolean; result?: unknown };
        try {
            message = JSON.parse(line) as typeof message;
        } catch {
            return;
        }
        if (message.type !== 'result' || !this.pending) {
            return;
        }
        const pending = this.pending;
        this.pending = null;
        if (message.is_error || message.subtype !== 'success' || typeof message.result !== 'string') {
            pending.reject(new Error(`claude returned an error result: ${line.slice(0, 300)}`));
            return;
        }
        pending.resolve(message.result);
    }

    // プロセス終了時の処理。スロット自体は維持し、次の依頼で起動し直す
    // 作り直し等で既に置き換えたプロセスの終了は、現在のプロセスの依頼に影響させない
    private handleExit(child: ChildProcess, error: Error): void {
        if (this.child !== child) {
            return;
        }
        this.child = null;
        this.ready = null;
        if (this.pending) {
            const pending = this.pending;
            this.pending = null;
            pending.reject(error);
        }
    }

    // コンテキスト肥大防止のため、利用回数超過時はプロセスのみ作り直す
    private async recycleProcess(): Promise<void> {
        // 進行中の起動があれば、新しいプロセスと競合しないよう放棄する
        this.startGeneration += 1;
        if (this.child) {
            const child = this.child;
            this.child = null;
            this.ready = null;
            try {
                child.stdin?.end();
            } catch {
                // 無視: プロセスが既に終了している場合がある
            }
            killProcessTree(child);
        }
        await this.warmUp();
    }

    run(request: TranslationRequest): Promise<string> {
        return runTranslationAttempts(request, this.model, messages => this.dispatch(flattenChatMessages(messages)));
    }

    private async dispatch(prompt: string): Promise<string> {
        if (this.disposed) throw new Error('Worker is already disposed');
        if (this.pending) throw new Error('Worker is busy');

        const execution = (async () => {
            await this.warmUp();
            const child = await this.ready;
            if (!child) throw new Error('claude process is not ready');
            const response = await new Promise<string>((resolve, reject) => {
                this.pending = { resolve, reject };
                const message = {
                    type: 'user',
                    message: {
                        role: 'user',
                        content: [{ type: 'text', text: prompt }],
                    },
                };
                child.stdin?.write(`${JSON.stringify(message)}\n`);
                this.useCount += 1;
            });
            if (this.useCount >= this.maxUses) {
                await this.recycleProcess();
            }
            return response;
        })();

        return withTimeout(execution, () => this.abandonStart());
    }

    dispose(): void {
        this.disposed = true;
        if (this.pending) {
            const pending = this.pending;
            this.pending = null;
            pending.reject(new Error('Worker disposed'));
        }
        try {
            this.child?.stdin?.end();
        } catch {
            // 無視: プロセスが既に終了している場合がある
        }
        this.abandonStart();
        this.child = null;
    }
}

// ollama launch は連携先 (opencode / pi) が無いと --yes により自動インストールへ進むため、
// プロセスの再起動ごとに連携先が PATH 上にあることを確認してから起動する
async function ensureOllamaIntegrationInstalled(integration: string): Promise<void> {
    if (!(await lookupCommand(integration))) {
        throw new Error(`Agent CLI command not found: ${integration}. Install it before starting`);
    }
}

// ollama launch に接続先の Ollama を指定する環境変数 (未指定時は ollama の既定値を使う)
function ollamaLaunchEnv(ollamaHost: string | null): NodeJS.ProcessEnv {
    return ollamaHost ? { OLLAMA_HOST: ollamaHost } : {};
}

// OpenCode (Ollama) の起動時に ollama launch を経由して opencode へ渡す環境変数
const OPENCODE_LAUNCH_ENV: NodeJS.ProcessEnv = {
    // SQLite DB をメモリ上に置き、翻訳のセッションをディスクへ保存しない
    OPENCODE_DB: ':memory:',
    // ログはエラーのみ出力する (--log-level と異なり、内部で起動する serve --stdio の子プロセスにも適用される)
    OPENCODE_LOG_LEVEL: 'error',
    // 翻訳では不要なファイル監視 (設定ディレクトリ、/ と /etc) を行わない
    OPENCODE_DISABLE_FILEWATCHER: '1',
    // 起動ごとの models.opencode.ai からのモデル情報取得を行わない
    OPENCODE_DISABLE_MODELS_FETCH: '1',
};

// grok / OpenCode (Ollama) 用の常駐ワーカー
// ACP (Agent Client Protocol) の stdio モードで JSON-RPC により対話する
class AcpWorker implements TranslationWorker {
    private disposed = false;
    // プロセス起動の世代 (起動を放棄するたびに進め、開始時から変わった起動を中断させる)
    private startGeneration = 0;
    private child: ChildProcess | null = null;
    private stdoutBuffer = '';
    private stderrTail = '';
    private nextRequestId = 1;
    private readonly pendingById = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    private ready: Promise<void> | null = null;
    // 翻訳に使う現在のセッション (起動完了時に設定し、セッションの切り替えで置き換える)
    private sessionId: string | null = null;
    private processStartedAtValue = 0;
    private useCount = 0;
    private messageChunks = '';
    private promptInFlight = false;
    // 最大利用回数への到達時に、プロセスを作り直さず新しいセッションへ切り替えるか
    private readonly resetsSessionOnMaxUses: boolean;

    constructor(
        readonly index: number,
        private readonly agentId: 'grok' | 'opencode-ollama',
        private readonly resolvedPath: string,
        private readonly maxUses: number,
        private readonly modelName: string | null,
        private readonly ollamaHost: string | null
    ) {
        this.resetsSessionOnMaxUses = getAgentCliDefinition(agentId).resetsSessionOnMaxUses;
    }

    get alive(): boolean {
        return !this.disposed;
    }

    get processStartedAt(): number {
        return this.processStartedAtValue;
    }

    isReusable(): boolean {
        return (
            !this.disposed &&
            this.ready !== null &&
            this.child !== null &&
            this.child.exitCode === null &&
            !this.child.killed
        );
    }

    async warmUp(): Promise<void> {
        if (this.disposed) throw new Error('Worker is already disposed');
        const ready = this.ready ?? this.startSession();
        this.ready = ready;
        try {
            await withTimeout(ready, () => this.abandonStart());
        } catch (error) {
            if (this.ready === ready) this.ready = null;
            throw error;
        }
    }

    // 進行中の起動と現在のプロセスを放棄する
    // 終了させたプロセスは参照を残し、待機中の要求とセッションの後始末をプロセスの終了イベントに委ねる
    private abandonStart(): void {
        this.startGeneration += 1;
        this.ready = null;
        if (this.child) killProcessTree(this.child);
    }

    private send(payload: Record<string, unknown>): void {
        if (!this.child?.stdin?.writable) {
            throw new Error(`${this.agentId} ACP stdin is not writable`);
        }
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    private request(method: string, params: Record<string, unknown>): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const id = this.nextRequestId++;
            this.pendingById.set(id, { resolve, reject });
            try {
                this.send({ jsonrpc: '2.0', id, method, params });
            } catch (error) {
                this.pendingById.delete(id);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    // プロセスを起動し、ACP の初期化とセッション作成を行う
    private async startSession(): Promise<void> {
        const generation = this.startGeneration;
        let args: string[];
        if (this.agentId === 'grok') {
            args = ['agent', 'stdio'];
        } else {
            if (!this.modelName) throw new Error('Ollama model name is required');
            const integration = getOllamaIntegration(this.agentId);
            await ensureOllamaIntegrationInstalled(integration);
            // opencode acp は --cwd オプションを持たないため、作業ディレクトリはプロセスの cwd で指定する
            args = ['launch', integration, '--model', this.modelName, '--yes', '--', 'acp'];
        }
        const env =
            this.agentId === 'opencode-ollama' ? { ...ollamaLaunchEnv(this.ollamaHost), ...OPENCODE_LAUNCH_ENV } : {};
        const child = await spawnCli(this.resolvedPath, args, env);
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        this.stdoutBuffer = '';
        this.stderrTail = '';
        this.sessionId = null;
        this.useCount = 0;
        child.stdout?.on('data', (chunk: string) => this.handleStdout(chunk));
        child.stderr?.on('data', (chunk: string) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-2000);
        });
        child.on('error', error => this.handleExit(child, error));
        child.on('close', code =>
            this.handleExit(
                child,
                new Error(`${this.agentId} process exited with code ${String(code)}: ${this.stderrTail.slice(-300)}`)
            )
        );
        this.child = child;
        this.processStartedAtValue = Date.now();
        await waitForSpawn(child);
        discardIfStale(child, this.disposed, generation !== this.startGeneration);

        await this.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        });
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        const sessionId = await this.createSession();
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        this.sessionId = sessionId;
    }

    // 起動中のプロセスに会話履歴を持たない新しいセッションを作成し、その ID を返す
    private async createSession(): Promise<string> {
        const session = (await this.request('session/new', {
            cwd: getWorkerCwd(),
            mcpServers: [],
        })) as { sessionId?: string } | undefined;
        if (!session?.sessionId) {
            throw new Error(`${this.agentId} did not return a session id`);
        }
        return session.sessionId;
    }

    private handleStdout(chunk: string): void {
        this.stdoutBuffer += chunk;
        let newlineIndex = this.stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0) {
            const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
            if (line) {
                this.handleLine(line);
            }
            newlineIndex = this.stdoutBuffer.indexOf('\n');
        }
    }

    private handleLine(line: string): void {
        let message: {
            id?: number;
            method?: string;
            result?: unknown;
            error?: { message?: string };
            params?: { update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } };
        };
        try {
            message = JSON.parse(line) as typeof message;
        } catch {
            return;
        }

        // 自分の要求への応答
        if (message.id !== undefined && this.pendingById.has(message.id) && message.method === undefined) {
            const pending = this.pendingById.get(message.id);
            this.pendingById.delete(message.id);
            if (message.error) {
                pending?.reject(
                    new Error(`${this.agentId} returned an error: ${message.error.message ?? line.slice(0, 300)}`)
                );
            } else {
                pending?.resolve(message.result);
            }
            return;
        }

        // 応答本文のストリーミング (思考チャンクは含めない)
        if (message.method === 'session/update') {
            const update = message.params?.update;
            if (
                this.promptInFlight &&
                update?.sessionUpdate === 'agent_message_chunk' &&
                update.content?.type === 'text' &&
                typeof update.content.text === 'string'
            ) {
                this.messageChunks += update.content.text;
            }
            return;
        }

        // エージェントからの要求 (ツール実行の許可等) は翻訳では不要のため拒否する
        if (message.method !== undefined && message.id !== undefined) {
            this.send({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32601, message: 'not supported' },
            });
        }
    }

    // プロセス終了時の処理。スロット自体は維持し、次の依頼で起動し直す
    private handleExit(child: ChildProcess, error: Error): void {
        if (this.child !== child) {
            return;
        }
        this.child = null;
        this.ready = null;
        this.sessionId = null;
        const pendings = [...this.pendingById.values()];
        this.pendingById.clear();
        for (const pending of pendings) {
            pending.reject(error);
        }
    }

    // プロセスのみ作り直し、新しいプロセスの起動完了を待つ (スロットは維持する)
    private async recycleProcess(): Promise<void> {
        // 進行中の起動があれば、新しいプロセスと競合しないよう放棄する
        this.startGeneration += 1;
        if (this.child) {
            const child = this.child;
            this.child = null;
            killProcessTree(child);
        }
        this.ready = null;
        this.sessionId = null;
        await this.warmUp();
    }

    // 同一プロセスで新しいセッションを作成して切り替え、利用回数を 0 に戻す
    // 古いセッションは session/close で解放し、session/delete で保存先から削除する
    // いずれかの要求が失敗した場合はプロセスを作り直す
    private async resetSession(previousSessionId: string): Promise<void> {
        let nextSessionId: string;
        try {
            nextSessionId = await this.createSession();
            await this.request('session/close', { sessionId: previousSessionId });
            await this.request('session/delete', { sessionId: previousSessionId });
        } catch {
            await this.recycleProcess();
            return;
        }
        this.sessionId = nextSessionId;
        this.useCount = 0;
    }

    run(request: TranslationRequest): Promise<string> {
        return runTranslationAttempts(request, this.modelName ?? '', messages =>
            this.dispatch(flattenChatMessages(messages))
        );
    }

    private async dispatch(prompt: string): Promise<string> {
        if (this.disposed) {
            throw new Error('Worker is already disposed');
        }
        if (this.promptInFlight) {
            throw new Error('Worker is busy');
        }
        const execution = (async () => {
            await this.warmUp();
            const sessionId = this.sessionId;
            if (!sessionId) throw new Error(`${this.agentId} ACP session is not ready`);
            this.messageChunks = '';
            this.promptInFlight = true;
            try {
                await this.request('session/prompt', {
                    sessionId,
                    prompt: [{ type: 'text', text: prompt }],
                });
                this.useCount += 1;
                const response = this.messageChunks;
                if (this.useCount >= this.maxUses) {
                    if (this.resetsSessionOnMaxUses) {
                        await this.resetSession(sessionId);
                    } else {
                        await this.recycleProcess();
                    }
                }
                return response;
            } finally {
                this.promptInFlight = false;
            }
        })();

        return withTimeout(execution, () => this.abandonStart());
    }

    dispose(): void {
        this.disposed = true;
        const error = new Error('Worker disposed');
        const pendings = [...this.pendingById.values()];
        this.pendingById.clear();
        for (const pending of pendings) {
            pending.reject(error);
        }
        this.abandonStart();
        this.child = null;
        this.sessionId = null;
    }
}

// pi の RPC モードで翻訳に不要な機能を無効化する起動オプション
// ツール・拡張・スキル・プロンプトテンプレート・テーマ・AGENTS.md 等の読み込みを止め、
// セッションはディスクへ保存しない
const PI_RPC_ARGS = [
    '--mode',
    'rpc',
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-approve',
];

type PiRpcRecord = {
    id?: string;
    type?: string;
    command?: string;
    success?: boolean;
    error?: string;
    data?: { disposition?: string; model?: unknown; cancelled?: boolean };
    assistantMessageEvent?: { type?: string; delta?: string };
    message?: {
        role?: string;
        content?: unknown;
        stopReason?: string;
        errorMessage?: string;
    };
};

// pi の AssistantMessage から text ブロックのみを連結する (思考ブロック等は含めない)
function extractPiAssistantText(content: unknown): string {
    if (!Array.isArray(content)) return '';
    return content
        .map(block => {
            const item = block as { type?: string; text?: unknown };
            return item.type === 'text' && typeof item.text === 'string' ? item.text : '';
        })
        .join('');
}

// pi (Ollama) 用の常駐ワーカー
// RPC モード (JSONL over stdio) で、コマンドへの response と実行イベントを受け取る
class PiRpcWorker implements TranslationWorker {
    private disposed = false;
    // プロセス起動の世代 (起動を放棄するたびに進め、開始時から変わった起動を中断させる)
    private startGeneration = 0;
    private child: ChildProcess | null = null;
    private stdoutBuffer = '';
    private stderrTail = '';
    private nextRequestId = 1;
    private readonly pendingById = new Map<string, RpcPending>();
    private ready: Promise<void> | null = null;
    private processStartedAtValue = 0;
    private useCount = 0;
    // 実行中のプロンプト (agent_settled で確定する)
    private activeRun: {
        text: string;
        error: string | null;
        resolve(text: string): void;
        reject(error: Error): void;
    } | null = null;
    // 最大利用回数への到達時に、プロセスを作り直さず新しいセッションへ切り替えるか
    private readonly resetsSessionOnMaxUses: boolean;

    constructor(
        readonly index: number,
        private readonly agentId: 'pi-ollama',
        private readonly resolvedPath: string,
        private readonly maxUses: number,
        private readonly modelName: string | null,
        private readonly ollamaHost: string | null
    ) {
        this.resetsSessionOnMaxUses = getAgentCliDefinition(agentId).resetsSessionOnMaxUses;
    }

    get alive(): boolean {
        return !this.disposed;
    }

    get processStartedAt(): number {
        return this.processStartedAtValue;
    }

    isReusable(): boolean {
        return (
            !this.disposed &&
            this.ready !== null &&
            this.child !== null &&
            this.child.exitCode === null &&
            !this.child.killed
        );
    }

    async warmUp(): Promise<void> {
        if (this.disposed) throw new Error('Worker is already disposed');
        const ready = this.ready ?? this.startProcess();
        this.ready = ready;
        try {
            await withTimeout(ready, () => this.abandonStart());
        } catch (error) {
            if (this.ready === ready) this.ready = null;
            throw error;
        }
    }

    // 進行中の起動と現在のプロセスを放棄する
    // 終了させたプロセスは参照を残し、待機中の要求と実行中のプロンプトの後始末をプロセスの終了イベントに委ねる
    private abandonStart(): void {
        this.startGeneration += 1;
        this.ready = null;
        if (this.child) killProcessTree(this.child);
    }

    private send(payload: Record<string, unknown>): void {
        if (!this.child?.stdin?.writable) {
            throw new Error(`${this.agentId} RPC stdin is not writable`);
        }
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    private request(type: string, params: Record<string, unknown> = {}): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const id = `req-${this.nextRequestId++}`;
            this.pendingById.set(id, { resolve, reject });
            try {
                this.send({ id, type, ...params });
            } catch (error) {
                this.pendingById.delete(id);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    // プロセスを起動し、get_state の成功とモデル選択済みであることを起動完了条件とする
    private async startProcess(): Promise<void> {
        const generation = this.startGeneration;
        if (!this.modelName) throw new Error('Ollama model name is required');
        const integration = getOllamaIntegration(this.agentId);
        await ensureOllamaIntegrationInstalled(integration);
        // ollama launch pi が --provider ollama --model <モデル名> を付加して pi を起動する
        const args = ['launch', integration, '--model', this.modelName, '--yes', '--', ...PI_RPC_ARGS];
        const child = await spawnCli(this.resolvedPath, args, ollamaLaunchEnv(this.ollamaHost));
        discardIfStale(child, this.disposed, generation !== this.startGeneration);
        this.stdoutBuffer = '';
        this.stderrTail = '';
        this.useCount = 0;
        child.stdout?.on('data', (chunk: string) => this.handleStdout(chunk));
        child.stderr?.on('data', (chunk: string) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-2000);
        });
        child.on('error', error => this.handleExit(child, error));
        child.on('close', code =>
            this.handleExit(
                child,
                new Error(`${this.agentId} process exited with code ${String(code)}: ${this.stderrTail.slice(-300)}`)
            )
        );
        this.child = child;
        this.processStartedAtValue = Date.now();
        await waitForSpawn(child);
        discardIfStale(child, this.disposed, generation !== this.startGeneration);

        const state = (await this.request('get_state')) as { model?: unknown } | undefined;
        if (!state?.model) {
            throw new Error(`${this.agentId} has no model selected. Configure a default model in pi first`);
        }
    }

    // 改行 (LF) のみでレコードを区切る (U+2028/U+2029 は JSON 文字列中に現れ得るため区切りにしない)
    private handleStdout(chunk: string): void {
        this.stdoutBuffer += chunk;
        let newlineIndex = this.stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0) {
            const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
            if (line) {
                this.handleLine(line);
            }
            newlineIndex = this.stdoutBuffer.indexOf('\n');
        }
    }

    private handleLine(line: string): void {
        let record: PiRpcRecord;
        try {
            record = JSON.parse(line) as PiRpcRecord;
        } catch {
            return;
        }

        // 自分のコマンドへの応答
        if (record.type === 'response') {
            const pending = record.id !== undefined ? this.pendingById.get(record.id) : undefined;
            if (!pending || record.id === undefined) return;
            this.pendingById.delete(record.id);
            if (record.success === false) {
                pending.reject(new Error(`${this.agentId} returned an error: ${record.error ?? line.slice(0, 300)}`));
            } else {
                pending.resolve(record.data);
            }
            return;
        }

        const run = this.activeRun;
        if (!run) return;

        // 応答本文のストリーミング (思考チャンクは含めない)
        if (record.type === 'message_update' && record.assistantMessageEvent?.type === 'text_delta') {
            run.text += record.assistantMessageEvent.delta ?? '';
            return;
        }

        // 確定したアシスタントメッセージで本文を置き換える (再試行時は最後のメッセージを採用する)
        if (record.type === 'message_end' && record.message?.role === 'assistant') {
            const stopReason = record.message.stopReason;
            if (stopReason === 'error' || stopReason === 'aborted') {
                run.error = record.message.errorMessage ?? `assistant message ended with ${stopReason}`;
                run.text = '';
            } else {
                run.error = null;
                run.text = extractPiAssistantText(record.message.content);
            }
            return;
        }

        // pi が自動で継続する処理 (再試行等) をすべて終えた時点で応答を確定する
        if (record.type === 'agent_settled') {
            this.activeRun = null;
            if (run.error && !run.text) {
                run.reject(new Error(`${this.agentId} returned an error: ${run.error}`));
            } else {
                run.resolve(run.text);
            }
        }
    }

    // プロセス終了時の処理。スロット自体は維持し、次の依頼で起動し直す
    private handleExit(child: ChildProcess, error: Error): void {
        if (this.child !== child) {
            return;
        }
        this.child = null;
        this.ready = null;
        this.rejectAll(error);
    }

    private rejectAll(error: Error): void {
        const pendings = [...this.pendingById.values()];
        this.pendingById.clear();
        for (const pending of pendings) {
            pending.reject(error);
        }
        const run = this.activeRun;
        this.activeRun = null;
        run?.reject(error);
    }

    // プロセスのみ作り直し、新しいプロセスの起動完了を待つ (スロットは維持する)
    private async recycleProcess(): Promise<void> {
        // 進行中の起動があれば、新しいプロセスと競合しないよう放棄する
        this.startGeneration += 1;
        if (this.child) {
            const child = this.child;
            this.child = null;
            killProcessTree(child);
        }
        this.ready = null;
        await this.warmUp();
    }

    // 同一プロセスのまま new_session で会話履歴を破棄し、利用回数を 0 に戻す
    // 要求が失敗した場合、または切り替えが取り消された (cancelled) 場合はプロセスを作り直す
    private async resetSession(): Promise<void> {
        const reset = await this.request('new_session').then(
            data => (data as PiRpcRecord['data'])?.cancelled !== true,
            () => false
        );
        if (!reset) {
            await this.recycleProcess();
            return;
        }
        this.useCount = 0;
    }

    run(request: TranslationRequest): Promise<string> {
        return runTranslationAttempts(request, this.modelName ?? '', messages =>
            this.dispatch(flattenChatMessages(messages))
        );
    }

    private async dispatch(prompt: string): Promise<string> {
        if (this.disposed) {
            throw new Error('Worker is already disposed');
        }
        if (this.activeRun) {
            throw new Error('Worker is busy');
        }
        const execution = (async () => {
            await this.warmUp();
            // イベントの取りこぼしを防ぐため、prompt 送信前に受け口を用意する
            const settled = new Promise<string>((resolve, reject) => {
                this.activeRun = { text: '', error: null, resolve, reject };
            });
            // 受け口が使われずに終わった場合の未処理 rejection を防ぐ
            settled.catch(() => {});
            let response: { disposition?: string } | undefined;
            try {
                response = (await this.request('prompt', { message: prompt })) as { disposition?: string } | undefined;
            } catch (error) {
                this.activeRun = null;
                throw error;
            }
            // 拡張コマンド等が処理した場合は実行が始まらないため、空応答として扱う
            if (response?.disposition === 'handled') {
                this.activeRun = null;
                return '';
            }
            const text = await settled;
            this.useCount += 1;
            if (this.useCount >= this.maxUses) {
                if (this.resetsSessionOnMaxUses) {
                    await this.resetSession();
                } else {
                    await this.recycleProcess();
                }
            }
            return text;
        })();

        // 実行中の受け口はプロセス終了 (handleExit) で reject される
        return withTimeout(execution, () => this.abandonStart());
    }

    dispose(): void {
        this.disposed = true;
        this.rejectAll(new Error('Worker disposed'));
        this.abandonStart();
        this.child = null;
    }
}

export function createTranslationWorker(
    agentId: AgentCliId,
    resolvedPath: string,
    index: number,
    maxUses: number,
    modelName: string | null,
    ollamaHost: string | null = null
): TranslationWorker {
    switch (agentId) {
        case 'claude-code':
            return new PersistentClaudeWorker(index, resolvedPath, maxUses, modelName ?? '');
        case 'codex':
            return new PersistentCodexWorker(index, resolvedPath, maxUses, modelName ?? '');
        case 'grok':
        case 'opencode-ollama':
            return new AcpWorker(index, agentId, resolvedPath, maxUses, modelName, ollamaHost);
        case 'pi-ollama':
            return new PiRpcWorker(index, agentId, resolvedPath, maxUses, modelName, ollamaHost);
        default:
            throw new Error(`Unsupported agent: ${agentId}`);
    }
}
