"use strict";

window.__academicTestMessages = [];
window.__academicPrintCalls = 0;
window.acquireVsCodeApi = () => ({
    postMessage(message) {
        window.__academicTestMessages.push(message);
        window.dispatchEvent(new CustomEvent("academic-test-message", { detail: message }));
    },
    getState() {
        return JSON.parse(sessionStorage.getItem("academic-test-reader-state") || "null") ?? undefined;
    },
    setState(state) {
        sessionStorage.setItem("academic-test-reader-state", JSON.stringify(state));
    }
});
window.print = () => {
    window.__academicPrintCalls++;
};
