import { BrowserWindow, type WebContents } from 'electron';

// メインプロセスからレンダラーへの IPC 送信
//
// ウィンドウが生きていてもレンダラープロセスだけが落ちている (クラッシュ・強制終了) 場合や
// メインフレームが破棄されている場合、webContents.send() は例外を投げずに Electron の警告を
// 出力する。console-bridge は console 出力をレンダラーへ転送するため、その状態で送信すると
// 「送信失敗 -> 警告 (console.error) -> 転送 -> 送信失敗」の無限ループになる。
// そのため送信前に必ずレンダラーへ届く状態かを判定する。

// レンダラーへ送信できる状態の WebContents を返す (送信できない場合は null)
export function getSendableWebContents(win: BrowserWindow | null): WebContents | null {
    if (!win || win.isDestroyed()) return null;
    const webContents = win.webContents;
    if (webContents.isDestroyed() || webContents.isCrashed()) return null;
    try {
        const frame = webContents.mainFrame;
        if (!frame || frame.isDestroyed() || frame.detached) return null;
    } catch {
        // メインフレームの参照自体が失敗する場合も送信不可として扱う
        return null;
    }
    return webContents;
}

// 指定ウィンドウへ送信する。送信できない状態の場合は何もせず false を返す
export function sendToWindow(win: BrowserWindow | null, channel: string, ...args: unknown[]): boolean {
    const webContents = getSendableWebContents(win);
    if (!webContents) return false;
    webContents.send(channel, ...args);
    return true;
}

// 送信できる状態の全ウィンドウへ送信する
export function broadcastToRenderers(channel: string, ...args: unknown[]): void {
    for (const win of BrowserWindow.getAllWindows()) {
        sendToWindow(win, channel, ...args);
    }
}
