export function showSectionPicker(app: PdfJsApplication): void {
    const pdf = app.pdfDocument;
    if (!pdf || document.querySelector("dialog[open]")) {
        return;
    }
    const dialog = document.createElement("dialog");
    dialog.className = "academic-section-picker";
    dialog.setAttribute("aria-label", "Go to PDF section");
    const input = document.createElement("input");
    input.type = "search";
    input.placeholder = "Search document outline";
    input.setAttribute("aria-label", input.placeholder);
    const list = document.createElement("select");
    list.size = 8;
    list.setAttribute("aria-label", "Matching sections");
    const status = document.createElement("div");
    status.setAttribute("role", "status");
    status.textContent = "Loading outline…";
    const dismiss = document.createElement("button");
    dismiss.textContent = "Close";
    dismiss.addEventListener("click", () => dialog.close());
    dialog.append(input, list, status, dismiss);
    document.body.append(dialog);
    dialog.showModal();
    input.focus();

    const entries: { label: string; dest: PdfJsDestination }[] = [];
    function filter(): void {
        const query = input.value.trim().toLowerCase();
        const options = document.createDocumentFragment();
        let matches = 0;
        for (const [index, entry] of entries.entries()) {
            if (entry.label.toLowerCase().includes(query)) {
                if (++matches <= 100) {
                    options.append(new Option(entry.label, String(index)));
                }
            }
        }
        list.replaceChildren(options);
        list.selectedIndex = matches ? 0 : -1;
        status.textContent = matches > 100 ? "Showing the first 100 matches. Type to narrow the list."
            : matches ? "" : entries.length ? "No matching sections" : "This PDF has no document outline";
    }
    function choose(): void {
        if (list.selectedIndex < 0 || app.pdfDocument !== pdf) {
            return;
        }
        const { dest } = entries[Number(list.value)];
        dialog.close();
        app.pdfLinkService.goToDestination(dest);
    }
    const close = () => dialog.close();
    app.eventBus.on("pagesdestroy", close);
    dialog.addEventListener("close", () => {
        app.eventBus.off("pagesdestroy", close);
        dialog.remove();
        app.pdfViewer.container.focus({ preventScroll: true });
    }, { once: true });
    input.addEventListener("input", filter);
    dialog.addEventListener("keydown", event => {
        // PDF.js handles Find and zoom on window even when a text field has focus.
        event.stopPropagation();
        if (event.key === "Enter" && event.target !== dismiss && !event.isComposing) {
            event.preventDefault();
            choose();
        } else if (event.key === "ArrowDown" && event.target === input) {
            event.preventDefault();
            list.focus();
        }
    });
    list.addEventListener("click", event => {
        if (event.target instanceof HTMLOptionElement) {
            choose();
        }
    });
    void pdf.getOutline().then(items => {
        if (!dialog.open || app.pdfDocument !== pdf) {
            return;
        }
        const pending = (items ?? []).map(item => ({ item, parent: "" })).reverse();
        while (pending.length) {
            const { item, parent } = pending.pop()!;
            const label = parent ? parent + " › " + item.title : item.title;
            if (item.dest) {
                entries.push({ label, dest: item.dest });
            }
            for (let i = item.items.length - 1; i >= 0; i--) {
                pending.push({ item: item.items[i], parent: label });
            }
        }
        filter();
    }).catch(() => { status.textContent = "Could not load the document outline"; });
}
