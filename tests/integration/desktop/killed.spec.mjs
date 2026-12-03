// What a crash leaves of a transfer: nothing that could carry it on. The app
// is killed mid-upload and mid-download, every process of it at once as a
// crash would end it, then started again. Nothing under its profile, or under
// the temp folder it was given (TMP, TEMP and TMPDIR pointed at one of its
// own for the test), holds the file's name, folder or bytes, the upload's ID,
// the link or its key, or a manage token; the partial download is gone; and
// nothing is offered to carry either on. Both run in memory only, for one run
// of the app.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { madeUpFile } from '../helpers/files.mjs';
import { addLink, cardButton, downloadCard, downloadCards, downloadStatus, expect, test, uploadButton, uploadCard, uploadCards } from '../helpers/desktop.mjs';
import { stallAfter, uploadWithCore } from '../helpers/hosted.mjs';
import { heldIn, secretHashedIn } from '../helpers/profile.mjs';

const partialsOf = (desktop) => path.join(desktop.profile, 'Partial Downloads');
const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/** The app killed, every process of it at once: nothing of it gets to clean up. */
async function kill(app) {
    const { pid } = app.app.process();
    if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
    else app.app.process().kill('SIGKILL');
    await app.exited();
}

/** A temp folder of the app's own while the test runs: the app's environment is the test's, read as it launches. */
function ownTemp(desktop) {
    const dir = path.join(desktop.root, 'temp');
    fs.mkdirSync(dir, { recursive: true });
    const names = ['TMP', 'TEMP', 'TMPDIR'];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    for (const name of names) process.env[name] = dir;
    return {
        dir,
        restore() {
            for (const name of names) {
                if (saved[name] === undefined) delete process.env[name];
                else process.env[name] = saved[name];
            }
        },
    };
}

/** What the scan finds in the profile and the app's temp folder: each file holding any of the texts or the bytes. */
const found = (desktop, temp, what) => [
    ...heldIn(desktop.profile, what).map((line) => `profile: ${line}`),
    ...heldIn(temp.dir, what).map((line) => `temp: ${line}`),
];

test.describe('an upload, on a server with HTTPS', () => {
    test.use({ tlsProxy: true, serverEnv: { UPLOAD_CHUNK_SIZE_BYTES: '65536' } });

    test('killed mid-upload, then started again: nothing in its profile or temp holds the file, the upload\'s ID or its manage token, and nothing is offered to carry it on', async ({ desktop, server }) => {
        const temp = ownTemp(desktop);
        try {
            const file = madeUpFile('Killed upload é.bin', 1_000_000, 121);
            desktop.secrets.addFiles([file]);
            const app = await desktop.launch(desktop.addFile(file));
            const window = await app.window();
            await desktop.setUp(window);
            await expect(uploadCard(window).locator('.kit-card-name')).toHaveText([file.name]);
            // The first chunk goes; every one after it is held, so the upload is part-way when the app is killed.
            const sent = [];
            await (await app.transferWindow()).route('**/api/v4/upload/chunks/*', (route) => {
                const index = Number(new URL(route.request().url()).pathname.split('/').pop());
                sent.push(index);
                return index === 0 ? route.continue() : undefined;
            });
            await uploadButton(window).click();
            await expect.poll(() => sent.length, { message: 'the second chunk on its way' }).toBe(2);
            await expect.poll(() => server.requests().some((r) => r.url.endsWith('/upload/chunks/0') && r.answer), { message: 'the first chunk taken' }).toBe(true);
            await kill(app);

            const again = await desktop.launch();
            const afresh = await again.window();
            await expect(afresh.locator('#file-input')).toBeAttached();
            await afresh.waitForTimeout(1000);
            await expect(uploadCards(afresh), 'uploads offered after the crash').toHaveCount(0);
            await again.quit();

            const requests = server.requests();
            const started = requests.find((r) => r.method === 'POST' && r.url === '/api/v4/uploads');
            const uploadId = requests.find((r) => r.headers['dropgate-upload'])?.headers['dropgate-upload'];
            expect(uploadId, "the upload's ID, from its chunks").toMatch(/\S{8,}/);
            const texts = [file.name, uploadId, desktop.folder, path.basename(desktop.folder)];
            expect(found(desktop, temp, { texts, bytes: [file.buffer] }), 'what a crash mid-upload left').toEqual([]);
            const tokenHash = JSON.parse(started.body.toString('utf8')).manageTokenHash;
            expect([...secretHashedIn(desktop.profile, tokenHash), ...secretHashedIn(temp.dir, tokenHash)], 'its manage token').toEqual([]);
        } finally {
            temp.restore();
        }
    });
});

test.describe('a download', () => {
    test.use({ serverEnv: { UPLOAD_CHUNK_SIZE_BYTES: '65536' } });

    test('killed mid-download, then started again: the partial is gone, nothing in its profile or temp holds the link, its key, the upload\'s ID or the file, and nothing is offered to carry it on', async ({ desktop, server }) => {
        const temp = ownTemp(desktop);
        try {
            const file = madeUpFile('Killed download é.bin', 4_000_000, 122);
            desktop.secrets.addFiles([file]);
            const { link } = await uploadWithCore(server, [file]);
            desktop.secrets.addLink(link);

            const app = await desktop.launch();
            const window = await app.window();
            await addLink(window, link);
            await expect(downloadStatus(window)).toHaveText('Ready');
            await stallAfter(await app.transferWindow(), 200_000);
            await cardButton(downloadCard(window), 'Download').click();
            await expect.poll(() => listing(partialsOf(desktop)).length, { message: 'part-way, in the partial folder', timeout: 20_000 }).toBe(1);
            await kill(app);

            const again = await desktop.launch();
            const afresh = await again.window();
            await expect(afresh.locator('#file-input')).toBeAttached();
            expect(listing(partialsOf(desktop)), 'the partial folder, at the next start').toEqual([]);
            await afresh.waitForTimeout(1000);
            await expect(downloadCards(afresh), 'downloads offered after the crash').toHaveCount(0);
            await again.quit();

            const url = new URL(link);
            const texts = [link, url.hash.slice(1), url.pathname.slice(1), file.name];
            expect(found(desktop, temp, { texts, bytes: [file.buffer] }), 'what a crash mid-download left').toEqual([]);
            expect(listing(desktop.downloads), 'nothing reached Downloads').toEqual([]);
        } finally {
            temp.restore();
        }
    });
});
