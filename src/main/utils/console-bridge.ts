import { BrowserWindow } from 'electron';
import { getSendableWebContents } from './renderer-ipc';

let mainWindow: BrowserWindow | null = null;

export function setMainWindow(window: BrowserWindow | null) {
    mainWindow = window;
}

function sendToRenderer(level: 'log' | 'error' | 'warn' | 'info' | 'debug', ...args: any[]) {
    // Send to renderer process for DevTools output
    // レンダラーが落ちている間に送信すると、送信失敗の警告がこの関数へ戻って無限ループになるため、
    // 送信できる状態か判定してから送る (詳細は renderer-ipc.ts を参照)
    const webContents = getSendableWebContents(mainWindow);
    if (webContents) {
        try {
            // Serialize arguments for IPC (handle objects, errors, etc.)
            const serializedArgs = args.map(arg => {
                if (arg instanceof Error) {
                    return {
                        type: 'error',
                        message: arg.message,
                        stack: arg.stack,
                        name: arg.name,
                    };
                } else if (typeof arg === 'object' && arg !== null) {
                    try {
                        return {
                            type: 'object',
                            value: JSON.stringify(arg, null, 2),
                        };
                    } catch {
                        return {
                            type: 'object',
                            value: String(arg),
                        };
                    }
                } else {
                    return {
                        type: 'primitive',
                        value: String(arg),
                    };
                }
            });
            webContents.send('main:console', { level, args: serializedArgs });
        } catch (error) {
            // Ignore errors when sending to renderer
        }
    }
}

const originalConsole = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
};

export function setupConsoleBridge() {
    // Override console methods to also send to renderer
    console.log = (...args: any[]) => {
        originalConsole.log(...args);
        sendToRenderer('log', ...args);
    };

    console.error = (...args: any[]) => {
        originalConsole.error(...args);
        sendToRenderer('error', ...args);
    };

    console.warn = (...args: any[]) => {
        originalConsole.warn(...args);
        sendToRenderer('warn', ...args);
    };

    console.info = (...args: any[]) => {
        originalConsole.info(...args);
        sendToRenderer('info', ...args);
    };

    console.debug = (...args: any[]) => {
        originalConsole.debug(...args);
        sendToRenderer('debug', ...args);
    };
}
