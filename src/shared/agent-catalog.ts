// 対応する Agent CLI のカタログ定義 (静的メタデータ)

export type AgentCliId = 'claude-code' | 'codex' | 'grok' | 'opencode-ollama' | 'pi-ollama';

export type AgentCliDefinition = {
    id: AgentCliId;
    // 画面表示名
    displayName: string;
    // 実行コマンド名 (PATH 検出と起動に使う実行ファイル)
    command: string;
    // ollama launch で起動する連携先 (ollama launch <連携先>)。Ollama 経由で起動する Agent CLI のみ指定する
    ollamaIntegration?: string;
    // 提供パッケージ等の補足
    packageName: string;
    // 開始前にモデル名 (Ollama モデル名) の保存が必要か
    requiresModel: boolean;
    // 最大利用回数 (maxUses) への到達時に、プロセスを作り直さず同一プロセスで新しいセッションへ切り替えるか
    // true の場合、maxUses はプロセスではなくセッションあたりの利用回数を表す
    resetsSessionOnMaxUses: boolean;
};

export const AGENT_CLI_DEFINITIONS: AgentCliDefinition[] = [
    {
        id: 'claude-code',
        displayName: 'Claude Code',
        command: 'claude',
        packageName: '@anthropic-ai/claude-code',
        requiresModel: false,
        resetsSessionOnMaxUses: false,
    },
    {
        id: 'codex',
        displayName: 'Codex CLI',
        command: 'codex',
        packageName: '@openai/codex',
        requiresModel: false,
        resetsSessionOnMaxUses: false,
    },
    {
        id: 'grok',
        displayName: 'Grok CLI',
        command: 'grok',
        packageName: '@xai-official/grok',
        requiresModel: false,
        resetsSessionOnMaxUses: false,
    },
    {
        id: 'opencode-ollama',
        displayName: 'OpenCode (Ollama)',
        command: 'ollama',
        ollamaIntegration: 'opencode',
        packageName: 'Ollama + opencode',
        requiresModel: true,
        resetsSessionOnMaxUses: true,
    },
    {
        id: 'pi-ollama',
        displayName: 'pi (Ollama)',
        command: 'ollama',
        ollamaIntegration: 'pi',
        packageName: 'Ollama + pi',
        requiresModel: true,
        resetsSessionOnMaxUses: true,
    },
];

export const AGENT_CLI_IDS: AgentCliId[] = AGENT_CLI_DEFINITIONS.map(def => def.id);

export function getAgentCliDefinition(id: AgentCliId): AgentCliDefinition {
    const def = AGENT_CLI_DEFINITIONS.find(d => d.id === id);
    if (!def) {
        throw new Error(`Unknown agent CLI id: ${id}`);
    }
    return def;
}

// 画面でエージェントを識別するためのコマンド表記 (例: "claude", "ollama / pi")
export function formatAgentCommandLabel(def: AgentCliDefinition): string {
    return def.ollamaIntegration ? `${def.command} / ${def.ollamaIntegration}` : def.command;
}

// 起動に必要な PATH 上のコマンド (Ollama 経由の Agent CLI は ollama と連携先の両方)
export function getRequiredCommands(def: AgentCliDefinition): string[] {
    return def.ollamaIntegration ? [def.command, def.ollamaIntegration] : [def.command];
}

// ollama launch の連携先 (Ollama 経由で起動しない Agent CLI では例外)
export function getOllamaIntegration(id: AgentCliId): string {
    const integration = getAgentCliDefinition(id).ollamaIntegration;
    if (!integration) {
        throw new Error(`Agent CLI is not launched through Ollama: ${id}`);
    }
    return integration;
}
