import { isExtensionToWebviewMessage } from "../shared/protocol.js";
export const vscodeApi = acquireVsCodeApi();
const listeners = new Set();
window.addEventListener("message", (event) => {
    if (isExtensionToWebviewMessage(event.data)) {
        for (const receive of listeners) {
            try {
                receive(event.data);
            }
            catch (error) {
                window.reportError(error);
            }
        }
    }
});
export function subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
