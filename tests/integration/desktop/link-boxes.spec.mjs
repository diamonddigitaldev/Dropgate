// The desktop app's two boxes that only show a link, an upload's on its card
// and a new invite's in Invite Ready, show the link's start, focused or not.
import { ACCOUNTS_ON, newAccount } from '../helpers/accounts.mjs';
import { accountBox, launchWith, signIn } from '../helpers/desktop-accounts.mjs';
import { cardButton, expect, test, uploadCard, uploadLink } from '../helpers/desktop.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { expectStartInView } from '../helpers/link-box.mjs';

/** Upload one made-up file, and return its link. */
async function uploaded(desktop, window) {
    const file = madeUpFile('notes.txt', 20_000, 219);
    desktop.secrets.addFiles([file]);
    await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
    const card = uploadCard(window);
    await cardButton(card, 'Upload').click();
    await expect(card.locator('.kit-card-status')).toHaveText('Uploaded · End-to-End Encrypted', { timeout: 30_000 });
    const link = await uploadLink(window).inputValue();
    desktop.secrets.addLink(link);
    return link;
}

test('an upload\'s link shows its start on its card', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    const link = await uploaded(desktop, window);
    await expectStartInView(window, uploadLink(window), link);
});

test.describe('with accounts', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test('a new invite\'s link shows its start in Invite Ready', async ({ desktop, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { name: 'Will', role: 'admin' });
        const { window } = await launchWith(desktop);
        await signIn(window, accountBox(window, desktop.serverUrl), number);
        await accountBox(window, desktop.serverUrl).getByRole('button', { name: 'Manage Accounts' }).click();
        await window.getByRole('dialog', { name: 'Manage Accounts' }).getByRole('button', { name: 'New Invite' }).click();
        await window.getByRole('dialog', { name: 'New Invite' }).getByRole('button', { name: 'Make Invite' }).click();
        const box = window.getByRole('dialog', { name: 'Invite Ready' }).getByRole('textbox', { name: 'Invite link' });
        const link = await box.inputValue();
        secrets.addInvite(link);
        await expectStartInView(window, box, link);
    });
});
