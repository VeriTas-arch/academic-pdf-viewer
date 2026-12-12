import { copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const projectRoot = resolve(import.meta.dirname, '..');
const buildRoot = join(projectRoot, 'tmp', 'webview-build');
const webviewBuildRoot = join(buildRoot, 'webview');
const outputRoot = join(projectRoot, 'assets', 'academic');
const sharedOutputRoot = join(projectRoot, 'assets', 'shared');

switch (process.argv[2]) {
    case 'clean':
        await clean();
        break;
    case 'copy':
        await copyWebviewBuild();
        break;
    default:
        throw new Error('Usage: buildAssets.mts <clean|copy>');
}

async function clean(): Promise<void> {
    const entries = await readdir(outputRoot, { withFileTypes: true }).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return [];
        }
        throw error;
    });

    await Promise.all([
        rm(join(projectRoot, 'out'), { force: true, recursive: true }),
        rm(buildRoot, { force: true, recursive: true }),
        rm(join(sharedOutputRoot, 'protocol.js'), { force: true }),
        ...entries.filter(entry => entry.isFile() && /\.(?:m?js|css)$/.test(entry.name))
            .map(entry => rm(join(outputRoot, entry.name), { force: true })),
    ]);
}

async function copyWebviewBuild(): Promise<void> {
    await mkdir(outputRoot, { recursive: true });
    await mkdir(sharedOutputRoot, { recursive: true });
    await copyFile(join(buildRoot, 'shared', 'protocol.js'), join(sharedOutputRoot, 'protocol.js'));
    for (const entry of await readdir(webviewBuildRoot, { withFileTypes: true })) {
        if (entry.isFile() && /\.m?js$/.test(entry.name)) {
            await copyFile(join(webviewBuildRoot, entry.name), join(outputRoot, entry.name));
        }
    }
    for (const stylesheet of ['reader.css', 'citationPreview.css']) {
        await copyFile(join(projectRoot, 'src', 'webview', stylesheet), join(outputRoot, stylesheet));
    }
    await rm(buildRoot, { recursive: true, force: true });
}
