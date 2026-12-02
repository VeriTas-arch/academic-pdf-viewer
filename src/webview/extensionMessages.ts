import { isExtensionToWebviewMessage, type ExtensionToWebviewMessage } from "../shared/protocol.js";

export const vscodeApi = acquireVsCodeApi();
const listeners = new Set<(message: ExtensionToWebviewMessage) => void>();

window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (isExtensionToWebviewMessage(event.data)) {
        for (const receive of listeners) {
            try {
                receive(event.data);
            } catch (error) {
                window.reportError(error);
            }
        }
    }
});

export function subscribe(listener: (message: ExtensionToWebviewMessage) => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
