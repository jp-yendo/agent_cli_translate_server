// Ollama のモデル名の照合
//
// Ollama はタグ省略時に ":latest" を補うため、"name" と "name:latest" を同一のモデルとして扱う。
// 戻り値は一覧上の正式名 (見つからない場合は null)。

export function findOllamaModel(models: string[], name: string): string | null {
    const target = name.trim();
    if (!target) return null;
    const candidates = target.includes(':') ? [target] : [target, `${target}:latest`];
    return models.find(model => candidates.includes(model)) ?? null;
}
